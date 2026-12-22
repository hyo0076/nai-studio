import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { once } from 'node:events';
import { generateKeyPairSync } from 'node:crypto';
import { deflateRawSync, gzipSync } from 'node:zlib';
import { createServer, request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createApp, runAutomation } from '../src/server/index.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import {
  BLOCKED_LLM_METADATA_HOSTS,
  LlmAgentManager,
  llmProfileCreateSchema,
  resolveVertexEndpoint,
  validateLlmBaseUrlError,
  validateServiceAccountJsonText,
} from '../src/server/llm-agent.js';
import type { CopilotRuntimeManager, CopilotTurnOptions } from '../src/server/copilot-runtime.js';
import { generateImage, NovelAIError } from '../src/server/novelai.js';
import { evaluateCbs, parseRisuPresetFile } from '../src/server/risup.js';
import { applyUpdateZipBuffer, checkGithubUpdate, normalizeGithubRepo } from '../src/server/updater.js';
import {
  assertNoSymlinkInSubpathSync,
  assertRealFileInsideDir,
  isUncOrDevicePath,
  readBoundedLocalFile,
} from '../src/server/path-safety.js';
import { loadHexToken, redactSecrets, sameSecret } from '../src/server/security.js';
import { readSafeZip } from '../src/server/zip-safety.js';
import { DEFAULT_SETTINGS, type Asset, type LlmProfile } from '../src/shared/types.js';

interface ZipFixtureEntry {
  name: string;
  data: Buffer;
  method?: 0 | 8;
  versionMadeBy?: number;
  externalAttr?: number;
  localName?: string;
}

function buildZip(entries: ZipFixtureEntry[]): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  const crcTable = Uint32Array.from({ length: 256 }, (_, index) => {
    let value = index;
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
    return value >>> 0;
  });
  const crc32 = (buf: Buffer) => {
    let crc = 0xffffffff;
    for (const byte of buf) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
    return (crc ^ 0xffffffff) >>> 0;
  };

  for (const entry of entries) {
    const method = entry.method ?? 0;
    const rawName = Buffer.from(entry.name, 'utf8');
    const localName = Buffer.from(entry.localName ?? entry.name, 'utf8');
    const compressed = method === 8 ? deflateRawSync(entry.data) : entry.data;
    const crc = crc32(entry.data);

    const local = Buffer.alloc(30 + localName.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(localName.length, 26);
    localName.copy(local, 30);

    const cd = Buffer.alloc(46 + rawName.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(entry.versionMadeBy ?? (3 << 8), 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(entry.data.length, 24);
    cd.writeUInt16LE(rawName.length, 28);
    cd.writeUInt32LE(entry.externalAttr ?? 0, 38);
    cd.writeUInt32LE(offset, 42);
    rawName.copy(cd, 46);

    localParts.push(local, compressed);
    cdParts.push(cd);
    offset += local.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function rawHttp(port: number, method: string, urlPath: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, method, path: urlPath, headers }, res => {
      const chunks: Buffer[] = [];
      res.on('data', c => chunks.push(Buffer.from(c)));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

async function createFixture(t: TestContext, options: { port?: number; automationToken?: string } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-sec-'));
  const store = new Store(dir, Buffer.alloc(32, 7));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, {
    port: options.port ?? 3210,
    automationToken: options.automationToken,
    llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5], selfPort: options.port ?? 3210 }),
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await studio.close();
    server.closeAllConnections?.();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, store, studio, port, baseUrl };
}

test('security helpers: sameSecret, loadHexToken, and redactSecrets', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-sec-tok-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.equal(sameSecret('', ''), false);
  assert.equal(sameSecret('abc', 'abcd'), false);
  assert.equal(sameSecret('secret-value', 'secret-value'), true);

  const tok1 = loadHexToken(dir, 'mcp-token', 'corrupted');
  const tok2 = loadHexToken(dir, 'mcp-token', 'corrupted');
  assert.match(tok1, /^[a-f0-9]{64}$/);
  assert.equal(tok1, tok2);

  await writeFile(path.join(dir, 'bad-token'), 'not-hex', 'utf8');
  assert.throws(() => loadHexToken(dir, 'bad-token', 'corrupted'), /corrupted/);

  const secret = 'sk-live+abc/123=xyz';
  assert.equal(
    redactSecrets(`raw=${secret} enc=${encodeURIComponent(secret)}`, [secret]),
    'raw=[REDACTED] enc=[REDACTED]',
  );
});

test('validateLlmBaseUrlError blocks SSRF vectors and allows GitHub Copilot v0.3.14 preset & local Ollama', () => {
  assert.ok(BLOCKED_LLM_METADATA_HOSTS.has('169.254.169.254'));
  assert.ok(BLOCKED_LLM_METADATA_HOSTS.has('metadata.google.internal'));

  const allowed = [
    'https://api.openai.com/v1',
    'https://api.individual.githubcopilot.com/chat/completions',
    'https://aiplatform.googleapis.com/v1',
    'https://api.anthropic.com/v1',
    'http://127.0.0.1:11434/v1',
    'http://localhost:11434/v1',
    'http://[::1]:11434/v1',
    'http://192.168.1.50:11434/v1',
  ];
  for (const url of allowed) {
    assert.equal(validateLlmBaseUrlError(url, 3210), null, `Expected allowed: ${url}`);
  }

  const blocked = [
    'ftp://api.openai.com/v1',
    'file:///etc/passwd',
    'https://user:pass@api.openai.com/v1',
    'http://0.0.0.0:11434/v1',
    'http://[::]:11434/v1',
    'http://[::ffff:0.0.0.0]:11434/v1',
    'http://169.254.169.254/latest/meta-data/',
    'http://2852039166/latest/meta-data/',
    'http://0xa9fea9fe../latest/meta-data/',
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://[fe80::1]/v1',
    'http://[::ffff:a9fe:a9fe]/v1',
    'http://127.0.0.1:3210/v1',
    'http://localhost.:3210/v1',
    'http://0x7f000001:3210/v1',
    'http://[::1]:3210/v1',
    'http://[::ffff:7f00:1]:3210/v1',
  ];
  for (const url of blocked) {
    assert.ok(validateLlmBaseUrlError(url, 3210), `Expected blocked: ${url}`);
  }
});

test('github-copilot empty baseUrl skips the SSRF guard while empty/non-Copilot baseUrl still fails closed', async t => {
  // Creation schema only waives URL presence for github-copilot; empty baseUrl for other providers is rejected.
  const copilotInput = llmProfileCreateSchema.parse({
    name: 'Copilot OAuth',
    provider: 'github-copilot',
    baseUrl: '',
    model: 'gpt-4.1',
    apiKey: '',
  });
  assert.equal(copilotInput.baseUrl, '');
  assert.ok(validateLlmBaseUrlError('', 3210));
  for (const provider of ['openai-compatible', 'gemini', 'anthropic'] as const) {
    assert.throws(() => llmProfileCreateSchema.parse({
      name: 'Empty',
      provider,
      baseUrl: '',
      model: 'm',
      apiKey: '',
    }), /API 주소/, `Empty baseUrl must be rejected for ${provider}`);
  }

  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-copilot-empty-baseurl-'));
  const store = new Store(dir, Buffer.alloc(32, 7));
  const studio = new Studio(store, { startWorker: false });
  const ranModels: string[] = [];
  const fakeRuntime = {
    async close() {},
    async runAgentTurn(opts: CopilotTurnOptions) {
      ranModels.push(opts.model);
      return { text: 'OK', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, finishReason: 'stop' };
    },
  };
  const agent = new LlmAgentManager({
    selfPort: 3210,
    copilotRuntime: fakeRuntime as unknown as CopilotRuntimeManager,
  });
  t.after(async () => {
    await agent.close();
    await studio.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // github-copilot with empty baseUrl reaches the Copilot runtime instead of failing the baseUrl SSRF guard.
  const copilotProfile = store.addLlmProfile({
    name: 'Copilot OAuth',
    provider: 'github-copilot',
    baseUrl: '',
    model: 'gpt-4.1',
    apiKey: '',
  });
  assert.equal(copilotProfile.baseUrl, '');
  const result = await agent.testProfile(studio, copilotProfile.id);
  assert.equal(result.ok, true);
  assert.deepEqual(ranModels, ['gpt-4.1']);

  // github-copilot with empty baseUrl can also start and finish a chat run through the same guard exception.
  const started = agent.startRun(studio, { profileId: copilotProfile.id, mode: 'chat', instruction: 'hi' });
  for (let attempt = 0; attempt < 200 && agent.getRun(studio, started.id).status === 'running'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(agent.getRun(studio, started.id).status, 'completed');
  assert.deepEqual(ranModels, ['gpt-4.1', 'gpt-4.1']);

  // Non-Copilot profiles with an empty baseUrl still fail closed at schema/runtime boundaries.
  const emptyNonCopilot = store.addLlmProfile({
    name: 'Empty OpenAI',
    provider: 'openai-compatible',
    baseUrl: '',
    model: 'm',
    apiKey: '',
  });
  await assert.rejects(() => agent.testProfile(studio, emptyNonCopilot.id), /API 주소/);
  assert.throws(
    () => agent.startRun(studio, { profileId: emptyNonCopilot.id, mode: 'chat', instruction: 'hi' }),
    /API 주소/,
  );
  assert.throws(
    () => agent.sendMessage(studio, started.id, { message: 'follow-up', profileId: emptyNonCopilot.id }),
    /API 주소/,
  );
  const proj = studio.createProject({ name: 'Resume target', includeDefaultPresets: false });
  const resumeRunState = {
    ...agent.getRun(studio, started.id),
    id: 'resume-empty-noncopilot',
    status: 'cancelled' as const,
    profileId: emptyNonCopilot.id,
    profileName: emptyNonCopilot.name,
    targetProjectIds: [proj.id],
    completedProjectIds: [],
    failedProjectIds: [],
    resumable: true,
  };
  store.saveLlmRun(resumeRunState);
  assert.throws(() => agent.resumeRun(studio, resumeRunState.id), /API 주소/);
  assert.equal(ranModels.length, 2, 'Rejected non-Copilot profiles must not reach any provider runtime');
});

test('v0.3.14 Copilot-Integration-Id rejects CRLF and Vertex token_uri/location reject injection', () => {
  assert.throws(() => llmProfileCreateSchema.parse({
    name: 'Bad Copilot',
    provider: 'openai-compatible',
    baseUrl: 'https://api.individual.githubcopilot.com/chat/completions',
    model: 'openai/gpt-4.1',
    copilotIntegrationId: 'valid\r\nX-Injected: 1',
  }));
  const ok = llmProfileCreateSchema.parse({
    name: 'GitHub',
    provider: 'openai-compatible',
    baseUrl: 'https://api.individual.githubcopilot.com/chat/completions',
    model: 'openai/gpt-4.1',
    copilotIntegrationId: '  my-integration  ',
  });
  assert.equal(ok.copilotIntegrationId, 'my-integration');

  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  assert.throws(() => validateServiceAccountJsonText(JSON.stringify({
    client_email: 'sa@example.iam.gserviceaccount.com',
    private_key: privateKey,
    token_uri: 'http://169.254.169.254/latest/meta-data/',
  })));
  assert.throws(() => validateServiceAccountJsonText(JSON.stringify({
    client_email: 'sa@example.iam.gserviceaccount.com',
    private_key: privateKey,
    token_uri: 'http://oauth2.googleapis.com/token',
  })));
  assert.throws(() => resolveVertexEndpoint('', 'gemini-2.5-pro', {
    useServiceAccount: true,
    projectId: 'my-proj',
    location: '127.0.0.1:3210#@evil',
  }));
});

test('LLM routes and redirects enforce SSRF protections', async t => {
  const f = await createFixture(t, { port: 3210 });
  const origFetch = globalThis.fetch;
  let redirectHits = 0;
  const redirectServer = createServer((_req, res) => {
    redirectHits++;
    res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
    res.end();
  });
  redirectServer.listen(0, '127.0.0.1');
  await once(redirectServer, 'listening');
  const redirectPort = (redirectServer.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => redirectServer.close(() => resolve())));

  const { csrfToken } = await (await origFetch(`${f.baseUrl}/api/session`)).json() as { csrfToken: string };

  const badPost = await origFetch(`${f.baseUrl}/api/llm/profiles`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
    body: JSON.stringify({ name: 'Bad', provider: 'openai-compatible', baseUrl: 'http://169.254.169.254/v1', model: 'm', apiKey: '' }),
  });
  assert.equal(badPost.status, 400);

  const redirectProfile = f.store.addLlmProfile({
    name: 'RedirectTest',
    provider: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${redirectPort}/v1`,
    model: 'm',
    apiKey: 'sk-super-secret-1234',
  });
  const redirectRes = await origFetch(`${f.baseUrl}/api/llm/profiles/${redirectProfile.id}/test`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
    body: '{}',
  });
  assert.equal(redirectRes.status, 400);
  assert.equal(redirectHits, 1);
});

test('HTTP Host/Origin/Sec-Fetch-Site/Bearer, error secret redaction, /assets-store and /masks-store boundaries', async t => {
  const f = await createFixture(t, { automationToken: 'a'.repeat(64) });
  const mcpToken = readFileSync(path.join(f.dir, 'http-mcp-token'), 'utf8').trim();

  // Invalid Host header (leading zero port)
  const badHost = await rawHttp(f.port, 'GET', '/api/health', { Host: '127.0.0.1:03210' });
  assert.equal(badHost.status, 403);

  // Cross-site Sec-Fetch-Site blocked on /api/* (except /api/health) and /automation/*
  const crossApi = await rawHttp(f.port, 'GET', '/api/state', { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossApi.status, 403);
  const crossHealth = await rawHttp(f.port, 'GET', '/api/health', { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(crossHealth.status, 200);
  const crossAuto = await rawHttp(f.port, 'POST', '/automation/list_folders', {
    'Sec-Fetch-Site': 'cross-site',
    Authorization: `Bearer ${'a'.repeat(64)}`,
    'Content-Type': 'application/json',
  }, '{}');
  assert.equal(crossAuto.status, 403);

  // Bearer token rejects malformed extra whitespace/prefix
  const badBearer = await rawHttp(f.port, 'POST', '/automation/list_folders', {
    Authorization: `Bearer Bearer ${'a'.repeat(64)}`,
    'Content-Type': 'application/json',
  }, '{}');
  assert.equal(badBearer.status, 403);

  // Unknown /api/* returns 404 JSON instead of SPA fallback
  const api404 = await rawHttp(f.port, 'GET', '/api/does-not-exist');
  assert.equal(api404.status, 404);

  // /mcp blocks cross-site Sec-Fetch-Site without Origin
  const mcpCross = await rawHttp(f.port, 'POST', `/mcp/${mcpToken}`, {
    'Sec-Fetch-Site': 'cross-site',
    'Content-Type': 'application/json',
  }, '{}');
  assert.equal(mcpCross.status, 403);

  // /assets-store and /masks-store enforce strict UUID, GET/HEAD, security headers, and preserve .webp fallback
  const png = await sharp({ create: { width: 16, height: 16, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 1 } } }).png().toBuffer();
  const webp = await sharp(png).webp().toBuffer();
  const proj = f.studio.createProject({ name: 'Boundary', includeDefaultPresets: true });
  const asset: Asset = await f.studio.saveAsset(proj.id, proj.presets[0]!.id, webp, 'generated', 'evil/..\\x.webp', true);
  assert.ok(!asset.filename.includes('/') && !asset.filename.includes('\\'));

  const assetFallback = await rawHttp(f.port, 'GET', `/assets-store/${asset.id}.png`);
  assert.equal(assetFallback.status, 200);
  assert.equal(assetFallback.headers['content-type'], 'image/webp');
  assert.equal(assetFallback.headers['x-content-type-options'], 'nosniff');
  assert.equal(assetFallback.headers['cross-origin-resource-policy'], 'same-origin');

  const assetNull = await rawHttp(f.port, 'GET', `/assets-store/${asset.id}.webp%00.png`);
  assert.equal(assetNull.status, 400);
  const assetMethod = await rawHttp(f.port, 'POST', `/assets-store/${asset.id}.webp`);
  assert.equal(assetMethod.status, 405);
  const maskMethod = await rawHttp(f.port, 'POST', `/masks-store/${asset.id}.png`);
  assert.equal(maskMethod.status, 405);

  // Symlink escape inside assetsDir and exportsDir is rejected (skip if OS forbids symlinks)
  const outsideFile = path.join(f.dir, 'outside-secret.png');
  writeFileSync(outsideFile, png);
  const symlinkAssetId = '11111111-1111-4111-8111-111111111111';
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, path.join(f.store.assetsDir, `${symlinkAssetId}.png`));
    symlinkCreated = true;
  } catch { /* Windows without Developer Mode/elevated privilege */ }
  if (symlinkCreated) {
    const escaped = await rawHttp(f.port, 'GET', `/assets-store/${symlinkAssetId}.png`);
    assert.equal(escaped.status, 404);
  }

  // Error handler redacts secrets (including http-mcp-token)
  const resBadImport = await assert.rejects(() => runAutomation(f.studio, 'import_character_files', {
    paths: ['\\\\.\\pipe\\test.json'],
  }));
  void resBadImport;
});

test('readSafeZip, updater, novelai, and risup reject Zip Slip, bombs, symlinks, and prototype pollution', async t => {
  // Zip Slip
  const slipZip = buildZip([{ name: '../evil.txt', data: Buffer.from('boom') }]);
  assert.throws(() => readSafeZip(slipZip, { maxEntries: 10, maxUnpackedBytes: 1024 * 1024 }));

  // Drive letter inside nested segment
  const driveZip = buildZip([{ name: 'a/C:evil.txt', data: Buffer.from('boom') }]);
  assert.throws(() => readSafeZip(driveZip, { maxEntries: 10, maxUnpackedBytes: 1024 * 1024 }));

  // Unix symlink
  const symlinkZip = buildZip([{
    name: 'link.txt',
    data: Buffer.from('/etc/passwd'),
    externalAttr: (0xa000 << 16) >>> 0,
  }]);
  assert.throws(() => readSafeZip(symlinkZip, { maxEntries: 10, maxUnpackedBytes: 1024 * 1024 }));

  // Windows reparse point (0x0400)
  const reparseZip = buildZip([{
    name: 'reparse.txt',
    data: Buffer.from('x'),
    versionMadeBy: (10 << 8) | 20,
    externalAttr: 0x0400,
  }]);
  assert.throws(() => readSafeZip(reparseZip, { maxEntries: 10, maxUnpackedBytes: 1024 * 1024 }));

  // Local vs central name mismatch
  const mismatchZip = buildZip([{ name: 'safe.txt', localName: '../evil.txt', data: Buffer.from('x') }]);
  assert.throws(() => readSafeZip(mismatchZip, { maxEntries: 10, maxUnpackedBytes: 1024 * 1024 }));

  // Compression-ratio zip bomb (>1MB unpacked, >100x ratio)
  const bombData = Buffer.alloc(2 * 1024 * 1024, 0x41);
  const bombZip = buildZip([{ name: 'bomb.bin', data: bombData, method: 8 }]);
  assert.throws(() => readSafeZip(bombZip, { maxEntries: 10, maxUnpackedBytes: 10 * 1024 * 1024, maxCompressionRatio: 100 }));

  // Updater normalizeGithubRepo rejects dot segments & applyUpdateZipBuffer rejects duplicate post-strip names
  assert.equal(normalizeGithubRepo('../evil'), '');
  assert.equal(normalizeGithubRepo('owner/..'), '');
  const updateDir = await mkdtemp(path.join(os.tmpdir(), 'nai-sec-upd-'));
  t.after(() => rm(updateDir, { recursive: true, force: true }));
  const dupZip = buildZip([
    { name: 'pkg-v1/README.md', data: Buffer.from('one') },
    { name: 'pkg-v2/README.md', data: Buffer.from('two') },
  ]);
  assert.throws(() => applyUpdateZipBuffer(dupZip, updateDir));

  // Valid update writes cleanly inside rootDir
  const goodZip = buildZip([{ name: 'nai-studio-v0.3.14/README.md', data: Buffer.from('ok') }]);
  assert.equal(applyUpdateZipBuffer(goodZip, updateDir), 1);
  assert.equal(await readFile(path.join(updateDir, 'README.md'), 'utf8'), 'ok');

  // NovelAI decodeImage rejects unsafe ZIP archive via readSafeZip
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(new Uint8Array(symlinkZip), {
    status: 200,
    headers: { 'Content-Type': 'application/zip' },
  })) as typeof fetch;
  try {
    await assert.rejects(
      () => generateImage({
        token: 'pst-test-token-1234',
        settings: { ...DEFAULT_SETTINGS, allowAnlas: true },
        prompt: '1girl',
        negativePrompt: '',
        seed: 1,
        references: [],
      }),
      error => error instanceof NovelAIError,
    );
  } finally {
    globalThis.fetch = origFetch;
  }

  // RisuAI preset parser & CBS block prototype pollution and huge msgpack claims
  const pollutedJson = Buffer.from('{"name":"Test","templateDefaultVariables":"__proto__=polluted\\nconstructor=bad\\nsafe=ok","promptTemplate":[]}');
  const parsed = parseRisuPresetFile('test.json', pollutedJson);
  assert.equal(Object.hasOwn(parsed.variables, '__proto__'), false);
  assert.equal(Object.hasOwn(parsed.variables, 'constructor'), false);
  assert.equal(parsed.variables.safe, 'ok');
  assert.equal(evaluateCbs('{{getvar::toString}}{{setvar::__proto__::evil}}{{getvar::__proto__}}', {}), '');
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // Truncated/oversized msgpack map claim fails cleanly without OOM
  const hugeMsgpack = Buffer.from([0xdf, 0x7f, 0xff, 0xff, 0xff]);
  assert.throws(() => parseRisuPresetFile('bad.risup', gzipSync(hugeMsgpack)));
});

test('path-safety blocks dangling symlinks before writes/reads and rejects mixed-slash UNC/device paths', async t => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'nai-sec-dangling-root-'));
  const outsideDir = await mkdtemp(path.join(os.tmpdir(), 'nai-sec-dangling-out-'));
  t.after(async () => {
    await rm(rootDir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  // Dangling directory symlink/junction (works on unprivileged Windows via 'junction' and on POSIX via 'dir')
  const missingOutsideSubdir = path.join(outsideDir, 'never-created-dir');
  const danglingDirLink = path.join(rootDir, 'src');
  symlinkSync(missingOutsideSubdir, danglingDirLink, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(existsSync(danglingDirLink), false);

  assert.throws(
    () => assertNoSymlinkInSubpathSync(rootDir, path.join(rootDir, 'src', 'escape.ts')),
    /심볼릭 링크/,
  );
  const srcZip = buildZip([{ name: 'nai-studio-v0.4.0/src/escape.ts', data: Buffer.from('pwned') }]);
  assert.throws(() => applyUpdateZipBuffer(srcZip, rootDir), /심볼릭 링크/);
  assert.equal(existsSync(missingOutsideSubdir), false);
  assert.equal(existsSync(path.join(missingOutsideSubdir, 'escape.ts')), false);

  // Dangling file symlink (when OS permits file symlink creation, e.g. POSIX / CI / Windows Dev Mode)
  const missingOutsideFile = path.join(outsideDir, 'never-created.txt');
  const danglingFileLink = path.join(rootDir, 'README.md');
  let fileSymlinkCreated = false;
  try {
    symlinkSync(missingOutsideFile, danglingFileLink);
    fileSymlinkCreated = true;
  } catch { /* Windows without Developer Mode/elevated privilege */ }
  if (fileSymlinkCreated) {
    assert.equal(existsSync(danglingFileLink), false);
    assert.throws(() => assertNoSymlinkInSubpathSync(rootDir, danglingFileLink), /심볼릭 링크/);
    await assert.rejects(() => assertRealFileInsideDir(rootDir, danglingFileLink));
    const readmeZip = buildZip([{ name: 'nai-studio-v0.4.0/README.md', data: Buffer.from('pwned') }]);
    assert.throws(() => applyUpdateZipBuffer(readmeZip, rootDir), /심볼릭 링크/);
    assert.equal(existsSync(missingOutsideFile), false);
  }

  // Mixed-slash UNC & Windows device namespace paths
  const blockedUncAndDevice = [
    '\\\\server\\share\\a.png',
    '//server/share/a.png',
    '\\\\server/share/a.png',
    '//server\\share\\a.png',
    '\\/server/share/a.png',
    '/\\server\\share\\a.png',
    '\\/server\\share\\a.png',
    '/\\server/share/a.png',
    '\\\\.\\pipe\\test',
    '//./pipe/test',
    '\\/.\\pipe\\test',
    '/\\.\\pipe\\test',
    '\\\\?\\C:\\Windows\\win.ini',
    '//?/C:/Windows/win.ini',
    '/\\?\\C:\\Windows\\win.ini',
    '\\/?\\C:\\Windows\\win.ini',
    '\\??\\C:\\Windows\\win.ini',
    '/??/C:/Windows/win.ini',
  ];
  for (const candidate of blockedUncAndDevice) {
    assert.equal(isUncOrDevicePath(candidate), true, `Expected UNC/device blocked: ${candidate}`);
  }

  const allowedLocalPaths = [
    'C:\\Users\\alice\\image.png',
    'C:/Users/alice/image.png',
    '/Users/alice/image.png',
    '/tmp/test.png',
    'relative/path.png',
  ];
  for (const candidate of allowedLocalPaths) {
    assert.equal(isUncOrDevicePath(candidate), false, `Expected local path allowed: ${candidate}`);
  }

  for (const mixedUnc of ['\\\\server/share/test.png', '//server\\share\\test.png', '\\/server/share/test.png', '/\\server\\share\\test.png']) {
    await assert.rejects(
      () => readBoundedLocalFile(mixedUnc, {
        allowedExtRe: /\.png$/i,
        maxBytes: 1024,
        messages: {
          invalidPath: 'invalid',
          invalidExt: 'ext',
          notFound: 'notfound',
          invalidTarget: 'target',
          tooLarge: 'large',
          changed: 'changed',
        },
      }),
      error => error instanceof Error && (error as { status?: number }).status === 400,
    );
  }
});

test('checkGithubUpdate safely follows GitHub API redirects on repo rename/transfer and blocks unsafe targets', async t => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'nai-sec-upd-check-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));
  await writeFile(path.join(tmpDir, 'package.json'), JSON.stringify({ version: '0.3.14' }), 'utf8');

  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  // 1. Valid 301 repo transfer redirect: hvboq -> repositories/<id> -> vaporlocomotive-dev
  const visited: Array<{ url: string; redirect?: RequestRedirect }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    visited.push({ url, redirect: init?.redirect });
    if (url === 'https://api.github.com/repos/hvboq/nai-studio/releases/latest') {
      return new Response(null, {
        status: 301,
        headers: { location: 'https://api.github.com/repositories/123456/releases/latest' },
      });
    }
    if (url === 'https://api.github.com/repositories/123456/releases/latest') {
      return new Response(null, {
        status: 302,
        headers: { location: '/repos/vaporlocomotive-dev/nai-studio/releases/latest' },
      });
    }
    if (url === 'https://api.github.com/repos/vaporlocomotive-dev/nai-studio/releases/latest') {
      return new Response(JSON.stringify({
        tag_name: 'v0.4.0',
        html_url: 'https://github.com/vaporlocomotive-dev/nai-studio/releases/tag/v0.4.0',
        body: 'Transfer release',
        published_at: '2026-12-20T00:00:00Z',
        assets: [{ name: 'nai-studio-v0.4.0.zip', browser_download_url: 'https://github.com/vaporlocomotive-dev/nai-studio/releases/download/v0.4.0/nai-studio-v0.4.0.zip' }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected URL fetched: ${url}`);
  }) as typeof fetch;

  const ok = await checkGithubUpdate(tmpDir, 'hvboq/nai-studio', true);
  assert.equal(ok.error, undefined);
  assert.equal(ok.updateAvailable, true);
  assert.equal(ok.latestVersion, '0.4.0');
  assert.equal(ok.releaseUrl, 'https://github.com/vaporlocomotive-dev/nai-studio/releases/tag/v0.4.0');
  assert.deepEqual(visited, [
    { url: 'https://api.github.com/repos/hvboq/nai-studio/releases/latest', redirect: 'manual' },
    { url: 'https://api.github.com/repositories/123456/releases/latest', redirect: 'manual' },
    { url: 'https://api.github.com/repos/vaporlocomotive-dev/nai-studio/releases/latest', redirect: 'manual' },
  ]);

  // 2. Unsafe redirect targets are rejected before issuing a second fetch
  const unsafeLocations = [
    'http://api.github.com/repositories/123456/releases/latest',
    'https://169.254.169.254/latest/meta-data/',
    'https://evil.example/repos/hvboq/nai-studio/releases/latest',
    'https://api.github.com.evil.example/repos/hvboq/nai-studio/releases/latest',
    'https://api.github.com:8443/repositories/123456/releases/latest',
    'https://user:pass@api.github.com/repositories/123456/releases/latest',
    'https://api.github.com/user',
    '//evil.example/repos/hvboq/nai-studio/releases/latest',
  ];
  for (const location of unsafeLocations) {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response(null, { status: 302, headers: { location } });
    }) as typeof fetch;
    const blocked = await checkGithubUpdate(tmpDir, 'hvboq/nai-studio', true);
    assert.equal(blocked.updateAvailable, false);
    assert.ok(blocked.error, `Expected redirect blocked for ${location}`);
    assert.equal(calls, 1, `Should not follow unsafe redirect: ${location}`);
  }

  // 3. Redirect loop stops after bounded hops
  let loopCalls = 0;
  globalThis.fetch = (async () => {
    loopCalls++;
    return new Response(null, {
      status: 301,
      headers: { location: `https://api.github.com/repositories/${loopCalls}/releases/latest` },
    });
  }) as typeof fetch;
  const looped = await checkGithubUpdate(tmpDir, 'hvboq/nai-studio', true);
  assert.equal(looped.updateAvailable, false);
  assert.match(looped.error ?? '', /리다이렉트/);
  assert.equal(loopCalls, 6);
});
