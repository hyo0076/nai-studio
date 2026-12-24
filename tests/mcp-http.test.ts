import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createApp } from '../src/server/index.js';
import { Studio } from '../src/server/studio.js';
import { Store } from '../src/server/store.js';
import type { Project, ProjectFolder } from '../src/shared/types.js';
import { mechanicalPlan } from './helpers.js';
import { BUILTIN_PRESET_CATALOG_MODULE_ID, PRESET_CATALOG_MODULE } from '../src/server/preset-catalog.js';

const automationToken = 'isolated-http-mcp-automation-secret';
type ToolResult = { content: Array<{ type: string; text?: string }>; isError?: boolean };
type RpcResult = { result?: ToolResult & Record<string, any>; error?: { code: number; message: string }; id?: unknown };
const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

test('HTTP MCP blank packs require the UI module opt-in and reset returns to OFF', async t => {
  const f = await fixture(t);
  const project = await f.tool<Project>('create_character', { name: 'Blank slots', includeDefaultPresets: true });
  assert.equal(project.presets.length, 16);
  const args = { projectId: project.id, packId: 'action_basic', sourceRevision: project.revision };
  assert.equal((await f.rpc('tools/call', { name: 'add_preset_pack', arguments: args })).result?.isError, true);
  const apiHeaders = { ...headers, 'X-Studio-Csrf': f.csrfToken };
  const enabled = await fetch(`${f.base}/api/modules/${BUILTIN_PRESET_CATALOG_MODULE_ID}`, { method: 'PATCH', headers: apiHeaders, body: JSON.stringify({ enabled: true }) });
  assert.equal(enabled.status, 200);
  const read = await f.tool<{ content: string }>('read_module', { moduleId: BUILTIN_PRESET_CATALOG_MODULE_ID });
  assert.equal(read.content, PRESET_CATALOG_MODULE.content);
  const added = await f.tool<{ added: number; sourceRevision: number }>('add_preset_pack', args);
  assert.equal(added.added, 14);
  const presets = f.studio.project(project.id).presets;
  assert.equal(presets.length, 30);
  assert.ok(presets.every(p => p.prompt === '' && !p.resultAssetId));
  assert.ok(!presets.some(p => ['choking_calm', 'chin_hold'].includes(p.key)));
  const reset = await fetch(`${f.base}/api/modules/${BUILTIN_PRESET_CATALOG_MODULE_ID}/reset`, { method: 'POST', headers: apiHeaders, body: '{}' });
  assert.equal(reset.status, 200);
  assert.equal((await reset.json() as { enabled: boolean }).enabled, false);
  assert.equal((await f.rpc('tools/call', { name: 'add_preset_pack', arguments: { ...args, sourceRevision: added.sourceRevision } })).result?.isError, true);
  assert.deepEqual(f.studio.project(project.id).presets, presets);
  assert.deepEqual(f.store.list('jobs'), []);
});

test('MCP wire schemas declare folder selectors as strings and inline every nested plan field', async t => {
  const f = await fixture(t);
  const { result } = await f.rpc('tools/list');
  const tools = result!.tools as Array<{ name: string; inputSchema: Record<string, any> }>;
  for (const name of ['list_characters', 'create_character', 'move_characters', 'import_character_files']) {
    const schema = tools.find(tool => tool.name === name)!.inputSchema;
    assert.equal(schema.properties.folderId.type, 'string', `${name}.folderId must survive primitive-only host schema conversion`);
  }
  for (const tool of tools) {
    const wireJson = JSON.stringify(tool.inputSchema);
    assert.ok(!wireJson.includes('"$ref"'), `${tool.name} cannot rely on host reference resolution`);
    for (const forbidden of ['"$schema"', '"additionalProperties"', '"exclusiveMinimum"', '"multipleOf"', '"pattern"']) {
      assert.ok(!wireJson.includes(forbidden), `${tool.name} must strip Vertex-incompatible ${forbidden}`);
    }
  }
  const plan = tools.find(tool => tool.name === 'apply_character_plan')!.inputSchema;
  for (const part of ['body', 'face', 'hair', 'eyes', 'skin', 'outfit', 'accessories']) {
    const schema = plan.properties.design.properties.identity.properties[part];
    assert.equal(schema.type, 'object');
    assert.equal(schema.properties.description.type, 'string');
    assert.equal(schema.properties.tags.type, 'string');
  }
  for (const field of ['prompt', 'naturalLanguage', 'interpretation']) assert.equal(plan.properties.presets.items.properties[field].type, 'string');
});

test('a 69-character MCP directory includes the last folder without a 50KB response or preset expansion', async t => {
  const f = await fixture(t);
  const earlier = f.studio.createFolder({ name: 'Earlier 61' });
  const later = f.studio.createFolder({ name: 'Later 8' });
  for (let i = 0; i < 69; i++) f.studio.createProject({ name: `Character ${i}`, folderId: i < 61 ? earlier.id : later.id });
  const response = await f.rpc('tools/call', { name: 'list_characters', arguments: {} });
  const text = response.result!.content[0]!.text!;
  assert.ok(Buffer.byteLength(text, 'utf8') < 50_000, `Directory was ${Buffer.byteLength(text, 'utf8')} bytes`);
  const characters = JSON.parse(text) as Array<{ folderId: string; presets?: unknown }>;
  assert.equal(characters.length, 69);
  assert.equal(characters.filter(p => p.folderId === later.id).length, 8);
  assert.ok(characters.every(p => p.presets === undefined), 'Full preset details belong in read_character/get_design_brief');
});

test('string unfiled selectors work without widening scope and legacy null callers keep working', async t => {
  const f = await fixture(t);
  const folder = f.studio.createFolder({ name: 'Keep folder scope' });
  const kept = f.studio.createProject({ name: 'In folder', folderId: folder.id });
  const loose = await f.tool<Project>('create_character', { name: 'Unfiled', folderId: 'unfiled' });
  assert.equal(loose.folderId, null);
  const legacy = await f.tool<Project>('create_character', { name: 'Legacy null', folderId: null });
  const list = await f.tool<Project[]>('list_characters', { folderId: 'unfiled' });
  assert.deepEqual(list.map(p => p.id), [loose.id, legacy.id]);
  assert.deepEqual(await f.tool('list_characters', { folderId: null }), list);
  await f.tool('move_characters', { projectIds: [loose.id], folderId: folder.id });
  await f.tool('move_characters', { projectIds: [loose.id], folderId: 'unfiled' });
  assert.equal(f.studio.project(kept.id).folderId, folder.id);
  for (const value of ['', 'missing', 5]) {
    const invalid = await f.rpc('tools/call', { name: 'list_characters', arguments: { folderId: value } });
    assert.ok(invalid.error || invalid.result?.isError);
  }
});

test('oversized compact directories request pagination instead of silently dropping characters', async t => {
  const f = await fixture(t);
  const folder = f.studio.createFolder({ name: '가'.repeat(160) });
  const expected = Array.from({ length: 55 }, (_, i) => f.studio.createProject({ name: `${'나'.repeat(150)}${i}`, exportName: '다'.repeat(160), folderId: folder.id }).id);
  f.studio.createProject({ name: 'Must not enter the filtered pages' });
  const before = structuredClone(f.store.state());
  const oversized = await f.rpc('tools/call', { name: 'list_characters', arguments: { folderId: folder.id } });
  assert.equal(oversized.result?.isError, true);
  assert.match(oversized.result!.content[0]!.text!, /limit:10/);
  const collected: string[] = [];
  for (let offset = 0; offset <= 60; offset += 10) {
    const page = await f.tool<Project[]>('list_characters', { folderId: folder.id, limit: 10, offset });
    assert.ok(Buffer.byteLength(JSON.stringify(page)) < 40_000);
    assert.ok(page.every(p => p.folderId === folder.id));
    collected.push(...page.map(p => p.id));
  }
  assert.deepEqual(collected, expected);
  const detail = await f.tool<Project>('read_character', { projectId: expected[0] });
  assert.equal(detail.presets.length, 16);
  assert.equal(detail.name, f.studio.project(expected[0]!).name, 'Names are not shortened to fit');
  assert.deepEqual(f.store.state(), before);
});

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-http-mcp-'));
  const store = new Store(dir, Buffer.alloc(32, 38));
  let providerCalls = 0;
  const studio = new Studio(store, {
    startWorker: false,
    generate: async () => { providerCalls++; throw new Error('Provider use forbidden in MCP tests'); },
    subscription: async () => { providerCalls++; throw new Error('Provider use forbidden in MCP tests'); },
  });
  const servers: ReturnType<ReturnType<typeof createApp>['listen']>[] = [];
  async function start() {
    const server = createApp(studio, { automationToken }).listen(0, '127.0.0.1'); servers.push(server);
    await once(server, 'listening');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { csrfToken } = await fetch(`${base}/api/session`).then(r => r.json()) as { csrfToken: string };
    const response = await fetch(`${base}/api/integration/risuai`, { method: 'POST', headers: { ...headers, 'X-Studio-Csrf': csrfToken }, body: '{}' });
    assert.equal(response.status, 200, 'The local UI can obtain its protected integration URL');
    const integration = await response.json() as { url: string; transport: string };
    assert.equal(new URL(integration.url).origin, base, 'The integration URL uses the listening port');
    assert.equal(integration.transport, 'streamable-http');
    return { base, csrfToken, url: integration.url };
  }
  t.after(async () => {
    for (const server of servers) await new Promise<void>((resolve, reject) => { server.close(e => e ? reject(e) : resolve()); server.closeAllConnections(); });
    await studio.close(); store.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('nai-http-mcp-'));
    await rm(dir, { recursive: true, force: true });
    assert.equal(providerCalls, 0);
  });
  const connection = await start();
  let serial = 0;
  async function rpc(method: string, params?: unknown, extra: Record<string, string> = {}) {
    const response = await fetch(connection.url, { method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ jsonrpc: '2.0', id: ++serial, method, ...(params === undefined ? {} : { params }) }) });
    assert.equal(response.status, 200, `${method} returns an MCP JSON response`);
    assert.match(response.headers.get('content-type') ?? '', /application\/json/);
    return await response.json() as RpcResult;
  }
  async function tool<T>(name: string, args: unknown = {}) {
    const body = await rpc('tools/call', { name, arguments: args });
    assert.equal(body.error, undefined, `${name} has no protocol error`);
    assert.notEqual(body.result?.isError, true, `${name} succeeds`);
    assert.equal(body.result?.content[0]?.type, 'text');
    return JSON.parse(body.result!.content[0]!.text!) as T;
  }
  return { ...connection, dir, store, studio, start, rpc, tool };
}

test('HTTP MCP speaks the RisuAI JSON handshake without a protocol header and advertises the existing tools', async t => {
  const f = await fixture(t);
  const handshake = await f.rpc('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'RS-MCP-CLIENT', version: '1.0.0' } });
  assert.equal(handshake.result?.protocolVersion, '2025-03-26');
  assert.equal(handshake.result?.serverInfo.name, 'nai-studio');
  assert.ok(handshake.result?.capabilities.tools);
  const initialized = await fetch(f.url, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(initialized.status, 202);
  const list = await f.rpc('tools/list');
  const names = list.result?.tools.map((tool: { name: string }) => tool.name) as string[];
  assert.equal(names.length, 29);
  for (const name of ['list_folders', 'get_design_brief', 'apply_character_plan', 'patch_presets', 'preview_compiled_prompts', 'inspect_generated_assets', 'rename_presets', 'manage_references', 'import_preset_image', 'queue_generation', 'export_assets']) assert.ok(names.includes(name), name);
  assert.ok(!names.includes('get_asset_for_edit'));
  assert.ok(!names.includes('import_edited_asset'));
  assert.equal((await fetch(f.url, { method: 'GET', headers: { Accept: 'text/event-stream' } })).status, 405);
  assert.equal((await fetch(f.url, { method: 'DELETE' })).status, 405);
});

test('HTTP MCP creates scoped characters, saves complete plans, and preserves user settings', async t => {
  const f = await fixture(t);
  f.studio.saveSettings({ model: 'v5-full', stylePrompt: '  locked artist  ', qualityPrompt: '{{quality}}', framing: 'cowboy_shot' });
  const locked = structuredClone(f.store.settings);
  const folder = await f.tool<ProjectFolder>('create_folder', { name: 'HTTP 테스트 폴더' });
  const project = await f.tool<Project>('create_character', { name: '테스트 인물', exportName: 'Test Character', sheet: '분홍 단발머리의 차분한 성인 여성.', folderId: folder.id, includeDefaultPresets: true });
  const listed = await f.tool<Array<{ id: string }>>('list_characters', { folderId: folder.id });
  assert.deepEqual(listed.map(p => p.id), [project.id]);
  assert.deepEqual(await f.tool('list_characters', { folderId: null }), []);
  assert.equal((await f.tool<Project>('read_character', { projectId: project.id })).sheet, project.sheet);
  assert.equal((await f.tool<{ sheet: string }>('get_design_brief', { projectId: project.id })).sheet, project.sheet);
  const saved = await f.tool<{ ok: boolean; projectId: string; presetCount: number; savedPresetKeys: string[]; sourceRevision: number }>('apply_character_plan', mechanicalPlan(project, locked));
  assert.equal(saved.ok, true);
  assert.equal(saved.projectId, project.id);
  assert.equal(saved.presetCount, project.presets.length);
  const stored = f.studio.project(project.id);
  assert.ok(stored.design);
  assert.ok(stored.presets.every(p => p.prompt && p.interpretation));
  assert.ok(stored.presets.every(p => p.naturalLanguage));
  assert.deepEqual(f.store.settings, locked);
  assert.equal(f.store.list('jobs').length, 0);
});

test('HTTP MCP works with the SDK client and reports invalid tools or arguments without mutation', async t => {
  const f = await fixture(t);
  const client = new Client({ name: 'nai-http-mcp-test', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url)));
  assert.equal((await client.listTools()).tools.length, 29);
  const result = await client.callTool({ name: 'list_folders', arguments: {} });
  assert.notEqual(result.isError, true);
  assert.deepEqual(JSON.parse((result.content as Array<{ text: string }>)[0].text), []);
  const invalid = await f.rpc('tools/call', { name: 'create_character', arguments: { name: 'bad', stylePrompt: 'hijack' } });
  assert.ok(invalid.error || invalid.result?.isError);
  const unknown = await f.rpc('tools/call', { name: 'save_settings', arguments: { qualityPrompt: 'hijack' } });
  assert.ok(unknown.error || unknown.result?.isError);
  const missing = await f.rpc('tools/call', { name: 'read_character', arguments: { projectId: 'missing' } });
  assert.equal(missing.result?.isError, true);
  assert.equal(f.store.list('projects').length, 0);
});

test('HTTP MCP capability token persists separately and is not disclosed by public integration/state routes', async t => {
  const f = await fixture(t);
  const token = new URL(f.url).pathname.split('/').at(-1)!;
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.notEqual(token, automationToken);
  assert.equal((await readFile(path.join(f.dir, 'http-mcp-token'), 'utf8')).trim(), token);
  const second = await f.start();
  assert.equal(new URL(second.url).pathname, new URL(f.url).pathname);
  for (const route of ['/api/integration', '/api/state', '/api/health']) {
    const response = await fetch(f.base + route);
    assert.equal(response.status, 200);
    const body = await response.text(); assert.ok(!body.includes(token)); assert.ok(!body.includes(automationToken));
  }
  assert.equal((await fetch(`${f.base}/api/integration/risuai`, { method: 'POST', headers, body: '{}' })).status, 403);
  for (const tokenPath of ['/mcp', '/mcp/wrong', `/mcp/${'0'.repeat(64)}`, `/mcp/${automationToken}`]) {
    const response = await fetch(f.base + tokenPath, { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.ok(response.status >= 400 && response.status < 500);
    assert.ok(!(await response.text()).includes(token));
  }
});

test('HTTP MCP allows named RisuAI origins and authenticated private-network preflight only on its own route', async t => {
  const f = await fixture(t);
  for (const origin of ['https://risuai.net', 'http://localhost:6001', 'tauri://localhost', 'http://tauri.localhost', 'https://tauri.localhost']) {
    const response = await fetch(f.url, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type,mcp-protocol-version', 'Access-Control-Request-Private-Network': 'true' } });
    assert.equal(response.status, 204, origin);
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('access-control-allow-private-network'), 'true');
    assert.match(response.headers.get('access-control-allow-methods') ?? '', /POST/);
    assert.match(response.headers.get('access-control-allow-headers') ?? '', /content-type/i);
  }
  const result = await f.rpc('tools/list', undefined, { Origin: 'https://risuai.net' });
  assert.equal(result.result?.tools.length, 29);
  for (const route of ['/api/session', '/api/integration', '/api/state']) assert.equal((await fetch(f.base + route, { headers: { Origin: 'https://risuai.net' } })).status, 403);
});

test('HTTP MCP rejects hostile origins and Host headers even when the capability URL is known', async t => {
  const f = await fixture(t);
  for (const origin of ['https://attacker.example', 'https://risuai.net.attacker.example', 'null']) {
    for (const method of ['POST', 'OPTIONS']) {
      const response = await fetch(f.url, { method, headers: { ...headers, Origin: origin }, ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) } : {}) });
      assert.equal(response.status, 403);
      assert.equal(response.headers.get('access-control-allow-origin'), null);
    }
  }
  for (const host of ['attacker.example', '[attacker.example]']) {
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(f.url, { method: 'POST', headers: { ...headers, Host: host } }, response => { response.resume(); resolve(response.statusCode); });
      request.on('error', reject); request.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }));
    });
    assert.equal(status, 403);
  }
  assert.equal((await fetch(f.base + '/mcp/wrong', { method: 'OPTIONS', headers: { Origin: 'https://risuai.net' } })).status, 403);
});

test('HTTP MCP imports host-generated preset images via import_preset_image without altering user settings', async t => {
  const f = await fixture(t);
  const locked = structuredClone(f.store.settings);
  const project = f.studio.createProject({ name: 'Preset image import test' });
  const pixels = await sharp({ create: { width: 24, height: 32, channels: 4, background: '#dd88aa' } }).png().toBuffer();
  const imported = await f.tool<{ asset: { id: string; width: number; height: number }; selected: boolean }>('import_preset_image', {
    projectId: project.id,
    presetId: project.presets[0]!.id,
    imageBase64: pixels.toString('base64'),
  });
  assert.equal(imported.selected, true);
  assert.equal(imported.asset.width, 24);
  assert.equal(imported.asset.height, 32);
  assert.equal(f.studio.project(project.id).presets[0]!.resultAssetId, imported.asset.id);
  assert.deepEqual(f.store.settings, locked);

  // inspect_generated_assets returns both JSON metadata and a real MCP image block (contact sheet)
  const inspectRes = await f.rpc('tools/call', { name: 'inspect_generated_assets', arguments: { projectId: project.id } });
  assert.equal(inspectRes.result?.isError, undefined);
  const blocks = inspectRes.result!.content as Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0]!.type, 'text');
  assert.equal(JSON.parse(blocks[0]!.text!).mode, 'contact_sheet');
  assert.equal(blocks[1]!.type, 'image');
  assert.equal(blocks[1]!.mimeType, 'image/webp');
  const meta = await sharp(Buffer.from(blocks[1]!.data!, 'base64')).metadata();
  assert.equal(meta.format, 'webp');
});

test('HTTP MCP returns bounded protocol errors for malformed or oversized bodies', async t => {
  const f = await fixture(t);
  for (const [body, status] of [['{"jsonrpc":', 400], [JSON.stringify({ padding: 'x'.repeat(12 * 1024 * 1024) }), 413]] as const) {
    const response = await fetch(f.url, { method: 'POST', headers, body });
    assert.equal(response.status, status);
    const text = await response.text();
    assert.ok(text.length < 1000);
    assert.equal(JSON.parse(text).error.code, -32700);
    assert.ok(!text.includes(new URL(f.url).pathname.split('/').at(-1)!));
  }
  assert.equal(f.store.list('projects').length, 0);
});
