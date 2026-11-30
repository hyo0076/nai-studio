/**
 * Replay an actual RisuAI mcplib.ts client against an isolated built NAI Studio.
 * Usage: npm run build; node scripts/check-risu-mcp.mjs <absolute path to mcplib.ts> [absolute path to util.ts]
 * This does not launch RisuAI, access its profile, or use any AI provider.
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const sourcePath = process.argv[2];
if (!sourcePath || !path.isAbsolute(sourcePath)) throw new Error('Pass an absolute path to RisuAI src/ts/process/mcp/mcplib.ts.');
const source = await readFile(sourcePath, 'utf8');
let simplifySchema, converterSha256;
if (process.argv[3]) {
  assert.ok(path.isAbsolute(process.argv[3]), 'Schema converter source must be an absolute path');
  const utilitySource = await readFile(process.argv[3], 'utf8');
  const ast = ts.createSourceFile('util.ts', utilitySource, ts.ScriptTarget.Latest, true);
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'simplifySchema');
  assert.ok(declaration, 'The supplied source must export simplifySchema');
  const compiled = ts.transpileModule(declaration.getText(ast), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  new Function('exports', 'console', compiled)(exports, { log() {}, warn() {}, error() {} });
  simplifySchema = exports.simplifySchema;
  assert.equal(typeof simplifySchema, 'function');
  converterSha256 = createHash('sha256').update(declaration.getText(ast)).digest('hex');
}
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const [{ createApp }, { Studio }, { Store }] = await Promise.all([
  import(pathToFileURL(path.join(root, 'dist/server/index.js')).href),
  import(pathToFileURL(path.join(root, 'dist/server/studio.js')).href),
  import(pathToFileURL(path.join(root, 'dist/server/store.js')).href),
]);
const temp = await mkdtemp(path.join(os.tmpdir(), 'nai-risu-client-'));
let store, studio, server, client;
let providerCalls = 0;
const calls = [];
try {
  store = new Store(temp, Buffer.alloc(32, 59));
  studio = new Studio(store, {
    startWorker: false,
    generate: async () => { providerCalls++; throw new Error('No generation provider in this check'); },
    subscription: async () => { providerCalls++; throw new Error('No subscription provider in this check'); },
  });
  const folder = studio.createFolder({ name: 'Risu client check' });
  const project = studio.createProject({ name: 'HTTP character', sheet: 'A quiet adult with pink hair.', folderId: folder.id });
  const before = structuredClone(store.state());
  server = createApp(studio).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const { csrfToken } = await fetch(base + '/api/session').then(r => r.json());
  const response = await fetch(base + '/api/integration/risuai', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrfToken }, body: '{}' });
  assert.equal(response.status, 200);
  const { url } = await response.json();
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports = {};
  const forbidden = () => { throw new Error('OAuth or browser interaction is forbidden in this isolated check'); };
  const fetchNative = async (target, init) => {
    assert.ok(target === url, 'Risu client sends requests only to the temporary capability endpoint');
    const message = init?.body ? JSON.parse(init.body) : {};
    const response = await fetch(target, { ...init, headers: { ...init?.headers, Origin: 'https://risuai.net' }, signal: AbortSignal.timeout(15000) });
    calls.push({ method: message.method, status: response.status, hasProtocolHeader: new Headers(init?.headers).has('MCP-Protocol-Version') });
    return response;
  };
  const requireAdapter = name => {
    if (name === 'uuid') return { v4: randomUUID };
    if (name === '../../globalApi.svelte') return { fetchNative, openURL: forbidden };
    if (name === '../../alert') return { alertInput: forbidden };
    throw new Error('Unexpected dependency in the supplied Risu client source');
  };
  // Risu logs its full connection URL. Silence only the loaded client, never log its secret.
  new Function('require', 'exports', 'console', compiled)(requireAdapter, exports, { log() {}, warn() {}, error() {}, debug() {} });
  assert.equal(typeof exports.MCPClient, 'function');
  client = new exports.MCPClient(url);
  const info = await client.checkHandshake();
  assert.equal(info.protocolVersion, '2025-03-26');
  assert.equal(info.serverInfo.name, 'nai-studio');
  const tools = await client.getToolList();
  assert.equal(tools.length, 23);
  if (simplifySchema) {
    const converted = tools.map(tool => ({ ...tool, inputSchema: simplifySchema(structuredClone(tool.inputSchema)) }));
    const plan = converted.find(tool => tool.name === 'apply_character_plan').inputSchema;
    for (const part of ['body', 'face', 'hair', 'eyes', 'skin', 'outfit', 'accessories']) {
      assert.equal(plan.properties.design.properties.identity.properties[part].type, 'object', `${part} survives actual Risu schema conversion`);
      assert.equal(plan.properties.design.properties.identity.properties[part].properties.tags.type, 'string');
    }
    for (const field of ['prompt', 'naturalLanguage', 'interpretation']) assert.equal(plan.properties.presets.items.properties[field].type, 'string', `${field} survives actual Risu schema conversion`);
    for (const name of ['list_characters', 'create_character', 'move_characters', 'import_character_files']) assert.equal(converted.find(tool => tool.name === name).inputSchema.properties.folderId.type, 'string');
  }
  async function call(name, args = {}) {
    const content = await client.callTool(name, args);
    assert.equal(content?.[0]?.type, 'text');
    return JSON.parse(content[0].text);
  }
  const folders = await call('list_folders');
  assert.deepEqual(folders.map(item => item.id), [folder.id]);
  const characters = await call('list_characters', { folderId: folder.id });
  assert.deepEqual(characters.map(item => item.id), [project.id]);
  const brief = await call('get_design_brief', { projectId: project.id });
  assert.equal(brief.sheet, project.sheet);
  assert.deepEqual(store.state(), before);
  assert.ok(calls.some(call => call.method === 'notifications/initialized' && call.status === 202));
  assert.ok(calls.every(call => !call.hasProtocolHeader));
  assert.equal(providerCalls, 0);
  console.log(JSON.stringify({ ok: true, sourceSha256: createHash('sha256').update(source).digest('hex'), converterSha256, schemaConversionVerified: !!simplifySchema, protocol: info.protocolVersion, toolCount: tools.length, calls, providerCalls, scope: 'Actual RisuAI source with dependency adapters; installed RisuAI UI/model not exercised.' }, null, 2));
} finally {
  client?.destroy();
  if (server) await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
  await studio?.close(); store?.close();
  assert.equal(path.dirname(path.resolve(temp)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(temp).startsWith('nai-risu-client-'));
  await rm(temp, { recursive: true, force: true });
}
