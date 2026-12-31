import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp, runAutomation } from '../src/server/index.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import { mechanicalPlan } from './helpers.js';
import type { GuideModule, LlmProfile, LlmRunState } from '../src/shared/types.js';
import { BUILTIN_PRESET_CATALOG_MODULE_ID } from '../src/server/preset-catalog.js';

async function listenServer(app: Express) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = (server.address() as AddressInfo).port;
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
}

async function waitForRunDone(baseUrl: string, runId: string, timeoutMs = 5000): Promise<LlmRunState> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/llm/runs/${runId}`);
    assert.equal(res.status, 200);
    const run = await res.json() as LlmRunState;
    if (run.status !== 'running') return run;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for LLM run to finish');
}

test('built-in agent exposes blank pack creation only when its module is ON and calls it without a design plan', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-pack-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const { server, baseUrl } = await listenServer(createApp(studio));
  const originalFetch = globalThis.fetch;
  try {
    const { csrfToken } = await originalFetch(`${baseUrl}/api/session`).then(r => r.json()) as { csrfToken: string };
    const project = studio.createProject({ name: 'Pack test', includeDefaultPresets: false });
    const profile = store.addLlmProfile({ name: 'Mock', provider: 'openai-compatible', baseUrl: 'https://mock.packs.local/v1', model: 'mock', apiKey: 'mock-key-123456' });
    let enabled = false;
    let turn = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return originalFetch(input, init);
      assert.ok(url.startsWith('https://mock.packs.local/'), 'No external provider request');
      const body = JSON.parse(String(init?.body));
      assert.equal(body.tools.some((tool: { function: { name: string } }) => tool.function.name === 'add_preset_pack'), enabled);
      if (enabled && turn++ === 0) {
        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '', tool_calls: [{
          id: 'pack-call', type: 'function', function: { name: 'add_preset_pack', arguments: JSON.stringify({ projectId: project.id, packId: 'emotion_basic', sourceRevision: project.revision }) },
        }] } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (enabled) {
        const result = body.messages.find((m: { role: string; tool_call_id?: string }) => m.role === 'tool' && m.tool_call_id === 'pack-call');
        assert.ok(result?.content.includes('"added":16'));
      }
      return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '빈 묶음 확인 완료' } }] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    for (const on of [false, true]) {
      enabled = on;
      const mod = store.get<GuideModule>('modules', BUILTIN_PRESET_CATALOG_MODULE_ID)!;
      store.put('modules', { ...mod, enabled });
      const res = await originalFetch(`${baseUrl}/api/llm/runs`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrfToken }, body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '기본 감정의 빈 슬롯만 추가' }) });
      assert.equal(res.status, 201);
      const started = await res.json() as LlmRunState;
      assert.equal((await waitForRunDone(baseUrl, started.id)).status, 'completed');
      assert.equal(studio.project(project.id).presets.length, on ? 16 : 0);
    }
    assert.ok(studio.project(project.id).presets.every(p => p.prompt === ''));
    assert.deepEqual(store.list('jobs'), []);
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await studio.close(); store.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test('LLM API keys are encrypted at rest, never leaked, CSRF-guarded, and strictly isolated from MCP', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-sec-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const { server, port, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const secretKey = 'sk-super-secret-llm-key-987654321';

    // 1. CSRF check blocks mutating /api/llm/* without token
    const noCsrf = await origFetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'NoCsrf', provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: secretKey,
      }),
    });
    assert.equal(noCsrf.status, 403);

    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    // 2. Create profile with CSRF succeeds and masks key
    const createdRes = await origFetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({
        name: 'My OpenAI', provider: 'openai-compatible', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: secretKey,
      }),
    });
    assert.equal(createdRes.status, 201);
    const profile = await createdRes.json() as LlmProfile;
    assert.equal(profile.keyHint, '••••4321');
    assert.equal(JSON.stringify(profile).includes(secretKey), false);

    // 3. /api/state and /api/llm/profiles never leak the raw key
    const stateText = await (await origFetch(`${baseUrl}/api/state`)).text();
    assert.equal(stateText.includes(secretKey), false);
    assert.equal(stateText.includes('llm_profiles'), false);
    const profilesText = await (await origFetch(`${baseUrl}/api/llm/profiles`)).text();
    assert.equal(profilesText.includes(secretKey), false);

    // 4. SQLite file on disk never stores plaintext API key
    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const sqliteRaw = readFileSync(path.join(dir, 'studio.sqlite'));
    assert.equal(sqliteRaw.includes(Buffer.from(secretKey, 'utf8')), false);

    // 5. External MCP has ZERO LLM profile/key management tools and blocks run_studio_agent by default
    const risuInfo = await (await origFetch(`${baseUrl}/api/integration/risuai`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken }, body: '{}',
    })).json() as { url: string };
    const mcpUrl = risuInfo.url.replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${port}`);
    const mcpListRes = await origFetch(mcpUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const mcpListText = await mcpListRes.text();
    assert.equal(/api_key|llm_profile/i.test(mcpListText), false);
    await assert.rejects(() => runAutomation(studio, 'list_llm_profiles', {}), /허용되지 않습니다/);
    await assert.rejects(() => runAutomation(studio, 'run_llm_agent', {}), /허용되지 않습니다/);
    await assert.rejects(() => runAutomation(studio, 'run_studio_agent', { mode: 'single', projectId: 'any', instruction: 'test' }), /잠겨 있습니다/);

    // 6. Error messages echoing upstream API key are redacted
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      return new Response(`Invalid API key: ${secretKey}`, { status: 401 });
    }) as typeof fetch;

    const testRes = await origFetch(`${baseUrl}/api/llm/profiles/${profile.id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(testRes.status, 400);
    const errBody = await testRes.json() as { error: string };
    assert.equal(errBody.error.includes(secretKey), false);
    assert.ok(errBody.error.includes('[REDACTED]'));
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('OpenAI-compatible agent enforces ON/OFF modules, blocks unauthorized queue_generation, and applies character plan', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-openai-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    const ts = new Date().toISOString();
    store.put<GuideModule>('modules', {
      id: 'mod-on', name: '순애 모듈', description: '달달한 표정 가이드', content: 'Use warm_smile, gentle_gaze.', enabled: true, builtin: false, createdAt: ts, updatedAt: ts,
    });
    store.put<GuideModule>('modules', {
      id: 'mod-off', name: '비활성 비밀 모듈', description: '꺼짐', content: 'TOP_SECRET_OFF_MODULE', enabled: false, builtin: false, createdAt: ts, updatedAt: ts,
    });

    const project = studio.createProject({ name: '유나', sheet: '분홍 머리의 다정한 선배 캐릭터' });
    const plan = mechanicalPlan(studio.project(project.id), store.settings);

    const profile = store.addLlmProfile({
      name: 'OpenAI Fast', provider: 'openai-compatible', baseUrl: 'https://mock.openai.local/v1', model: 'gpt-fast', apiKey: 'sk-test-openai-1234',
    });

    let turn = 0;
    const toolMessagesSeen: Array<{ tool_call_id?: string; content?: string }> = [];
    let lastOpenAiBody: Record<string, unknown> = {};
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      turn++;
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; tool_call_id?: string; content?: string }>; tools?: Array<{ function: { name: string } }> } & Record<string, unknown>;
      lastOpenAiBody = reqBody;
      assert.equal(reqBody.tools?.some(t => t.function.name === 'queue_generation'), false);
      if (turn === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'read_module', arguments: JSON.stringify({ moduleId: 'mod-on' }) } },
                { id: 'c2', type: 'function', function: { name: 'read_module', arguments: JSON.stringify({ moduleId: 'mod-off' }) } },
                { id: 'c3', type: 'function', function: { name: 'queue_generation', arguments: JSON.stringify({ projectIds: [project.id] }) } },
                { id: 'c4', type: 'function', function: { name: 'apply_character_plan', arguments: JSON.stringify(plan) } },
              ],
            },
          }],
          usage: { prompt_tokens: 400, completion_tokens: 150, total_tokens: 550 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      for (const m of reqBody.messages) if (m.role === 'tool') toolMessagesSeen.push(m);
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '유나 캐릭터와 16개 감정 프리셋 설계를 완료했어요!' } }],
        usage: { prompt_tokens: 600, completion_tokens: 50, total_tokens: 650 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const startRes = await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'single', projectId: project.id, instruction: '시트를 읽고 설계해 줘.', serviceTier: 'flex', temperature: 0.7, reasoningEffort: 'high' }),
    });
    assert.equal(startRes.status, 201);
    const started = await startRes.json() as LlmRunState;
    const finished = await waitForRunDone(baseUrl, started.id);

    assert.equal(finished.status, 'completed');
    assert.equal(lastOpenAiBody.service_tier, 'flex');
    assert.equal(lastOpenAiBody.temperature, 0.7);
    assert.equal(lastOpenAiBody.reasoning_effort, 'high');
    assert.equal(finished.completedProjects, 1);
    assert.equal(finished.usage.totalTokens, 1200);
    assert.ok(finished.reply.includes('완료'));

    // Verify tool results sent back on turn 2
    assert.ok(toolMessagesSeen.find(m => m.tool_call_id === 'c1')?.content?.includes('warm_smile'));
    assert.equal(toolMessagesSeen.find(m => m.tool_call_id === 'c2')?.content?.includes('TOP_SECRET_OFF_MODULE'), false);
    assert.ok(toolMessagesSeen.find(m => m.tool_call_id === 'c2')?.content?.includes('비활성화'));
    assert.ok(toolMessagesSeen.find(m => m.tool_call_id === 'c3')?.content?.includes('허용하지 않았습니다'));

    // Verify plan actually persisted and rollback snapshot was created
    const updated = studio.project(project.id);
    assert.equal(updated.characterTags.length > 0, true);
    assert.ok(updated.design);
    assert.ok(studio.listProjectSnapshots(project.id).length >= 1);

    // When allowMcpAgentCall is enabled by user, MCP run_studio_agent delegates to the built-in agent
    studio.saveSettings({ allowMcpAgentCall: true });
    turn = 0;
    const mcpDelegated = await runAutomation(studio, 'run_studio_agent', {
      mode: 'single',
      projectId: project.id,
      instruction: 'MCP에서 내장 에이전트 호출 테스트',
    }, new LlmAgentManager({ retryDelaysMs: [5, 5] })) as { status: string; completedProjects: number; reply: string };
    assert.equal(mcpDelegated.status, 'completed');
    assert.equal(mcpDelegated.completedProjects, 1);
    assert.ok(mcpDelegated.reply.includes('완료'));
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Gemini and Anthropic adapters clean schemas, send header keys, and complete tool loops', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-providers-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const project = studio.createProject({ name: '하루', sheet: '파란 눈, 은발' });
    const plan = mechanicalPlan(studio.project(project.id), store.settings);

    const gemProfile = store.addLlmProfile({
      name: 'Gemini', provider: 'gemini', baseUrl: 'https://mock.gemini.local/v1beta', model: 'gemini-2.5-pro', apiKey: 'AIza-gem-secret-9999',
    });
    const antProfile = store.addLlmProfile({
      name: 'Claude', provider: 'anthropic', baseUrl: 'https://mock.anthropic.local/v1', model: 'claude-sonnet-4', apiKey: 'sk-ant-secret-8888',
    });

    let gemTurn = 0;
    let antTurn = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const headers = new Headers(init?.headers);
      const bodyStr = String(init?.body ?? '{}');

      if (url.includes('mock.gemini.local')) {
        // Key must be in header, never in URL query string
        assert.equal(url.includes('AIza-gem-secret-9999'), false);
        assert.equal(headers.get('x-goog-api-key'), 'AIza-gem-secret-9999');
        // Gemini schema must strip additionalProperties
        assert.equal(bodyStr.includes('additionalProperties'), false);
        gemTurn++;
        if (gemTurn === 1) {
          return new Response(JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'apply_character_plan', args: plan } }] } }],
            usageMetadata: { promptTokenCount: 300, candidatesTokenCount: 120, totalTokenCount: 420 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini 설계 완료!' }] } }],
          usageMetadata: { promptTokenCount: 350, candidatesTokenCount: 30, totalTokenCount: 380 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url.includes('mock.anthropic.local')) {
        assert.equal(headers.get('x-api-key'), 'sk-ant-secret-8888');
        assert.equal(headers.get('anthropic-version'), '2023-06-01');
        antTurn++;
        if (antTurn === 1) {
          return new Response(JSON.stringify({
            content: [{ type: 'tool_use', id: 'tu_1', name: 'list_characters', input: {} }],
            usage: { input_tokens: 200, output_tokens: 40 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: 'Claude 확인 완료!' }],
          usage: { input_tokens: 240, output_tokens: 25 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    const gemStart = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: gemProfile.id, mode: 'single', projectId: project.id, instruction: '설계해 줘' }),
    })).json() as LlmRunState;
    const gemDone = await waitForRunDone(baseUrl, gemStart.id);
    assert.equal(gemDone.status, 'completed');
    assert.equal(gemDone.usage.totalTokens, 800);
    assert.ok(gemDone.reply.includes('Gemini 설계 완료'));

    const antStart = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: antProfile.id, mode: 'single', projectId: project.id, instruction: '캐릭터 목록 확인해 줘' }),
    })).json() as LlmRunState;
    const antDone = await waitForRunDone(baseUrl, antStart.id);
    assert.equal(antDone.status, 'completed');
    assert.equal(antDone.usage.totalTokens, 505);
    assert.ok(antDone.reply.includes('Claude 확인 완료'));
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Sleep/wake auto-retries mid-turn network drops AND SQLite checkpoint resumes interrupted folder runs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-sleep-'));
  const key = randomBytes(32);
  let store = new Store(dir, key);
  let studio = new Studio(store, { startWorker: false });
  let app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5, 5], sleepDetectGapMs: 60_000 }) });
  let { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    let { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    const charA = studio.createProject({ name: '세라', sheet: '차분한 마법사' });
    const charB = studio.createProject({ name: '리나', sheet: '활발한 기사' });
    const profile = store.addLlmProfile({
      name: 'SleepSafe', provider: 'openai-compatible', baseUrl: 'https://mock.sleep.local/v1', model: 'gpt-sleep', apiKey: 'sk-sleep-1234',
    });

    // Part 1: Network drops twice (simulating lid close/wake) then recovers automatically on attempt 3
    let attempts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      attempts++;
      if (attempts === 1) throw new TypeError('fetch failed');
      if (attempts === 2) return new Response('gateway timeout', { status: 504 });
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '절전 후 자동 복구 완료!' } }],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const retryRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'single', projectId: charA.id, instruction: '자동 복구 테스트' }),
    })).json() as LlmRunState;
    const retryDone = await waitForRunDone(baseUrl, retryRun.id);
    assert.equal(retryDone.status, 'completed');
    assert.equal(attempts, 3);
    assert.ok(retryDone.steps.some(s => s.summary.includes('복구 중')));

    // Part 2: Persist a mid-batch 'running' run (charA done, charB remaining) and simulate server restart/hibernation
    const interruptedId = 'run-interrupted-test';
    store.saveLlmRun({
      id: interruptedId,
      mode: 'folder',
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'running',
      startedAt: new Date().toISOString(),
      instruction: '폴더 전체 설계',
      allowQueueGeneration: false,
      concurrency: 1,
      targetProjectIds: [charA.id, charB.id],
      completedProjectIds: [charA.id],
      failedProjectIds: [],
      resumable: false,
      totalProjects: 2,
      completedProjects: 1,
      failedProjects: 0,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      steps: [{ at: new Date().toISOString(), kind: 'info', projectId: charA.id, projectName: charA.name, summary: '세라 완료' }],
      reply: '[세라]\n완료',
    });

    // Restart server & reopen SQLite store
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    store = new Store(dir, key);
    studio = new Studio(store, { startWorker: false });
    app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
    ({ server, baseUrl } = await listenServer(app));
    ({ csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string });

    // On restart, interrupted run is marked 'interrupted' and resumable: true
    const afterRestart = await (await origFetch(`${baseUrl}/api/llm/runs/${interruptedId}`)).json() as LlmRunState;
    assert.equal(afterRestart.status, 'interrupted');
    assert.equal(afterRestart.resumable, true);
    assert.deepEqual(afterRestart.completedProjectIds, [charA.id]);

    // Resume should ONLY process charB (never re-run charA!)
    const processedNames: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const bodyStr = String(init?.body ?? '');
      if (bodyStr.includes('세라')) processedNames.push('세라');
      if (bodyStr.includes('리나')) processedNames.push('리나');
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '리나 이어서 완료!' } }],
        usage: { prompt_tokens: 110, completion_tokens: 25, total_tokens: 135 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const resumeRes = await origFetch(`${baseUrl}/api/llm/runs/${interruptedId}/resume`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(resumeRes.status, 200);
    const resumedDone = await waitForRunDone(baseUrl, interruptedId);
    assert.equal(resumedDone.status, 'completed');
    assert.equal(resumedDone.resumable, false);
    assert.equal(resumedDone.completedProjects, 2);
    assert.deepEqual(processedNames, ['리나']);
    assert.equal(resumedDone.usage.totalTokens, 255);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Background modes: white, transparent, custom user tags, and AI per-preset background', async () => {
  const { composePrompt } = await import('../src/server/studio.js');
  const { buildPayload } = await import('../src/server/novelai.js');
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-bg-modes-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  try {
    const project = studio.createProject({ name: '배경테스트', sheet: '차분한 마법사' });

    // 1. Custom background mode appends exact user backgroundPrompt and blocks AI background override
    studio.saveSettings({ background: 'custom', backgroundPrompt: 'gradient background, night sky, stars' });
    const customPlan = mechanicalPlan(studio.project(project.id), store.settings);
    const badCustomPlan = structuredClone(customPlan);
    badCustomPlan.presets[0] = { ...badCustomPlan.presets[0]!, background: 'pink background' };
    assert.throws(() => studio.saveAgentPlan(badCustomPlan), /AI 지정/);

    const savedCustom = studio.saveAgentPlan(customPlan);
    const composedCustom = composePrompt(store.settings, savedCustom, savedCustom.presets[0]!);
    assert.ok(composedCustom.prompt.includes('gradient background, night sky, stars'));
    assert.equal(composedCustom.prompt.includes('white background'), false);
    const customPayload = await buildPayload({ settings: store.settings, prompt: composedCustom.prompt, negativePrompt: composedCustom.negativePrompt, seed: 1, references: [] });
    assert.ok(customPayload.input.includes('gradient background, night sky, stars'));

    // 2. AI background mode allows AI to pick per-preset background color/scene tags while still blocking style/quality
    studio.saveSettings({ background: 'ai' });
    const aiPlan = mechanicalPlan(studio.project(project.id), store.settings);
    aiPlan.presets[0] = { ...aiPlan.presets[0]!, background: 'pastel blue background, soft sunlight' };
    aiPlan.presets[1] = { ...aiPlan.presets[1]!, background: 'warm pink background, bokeh' };
    const savedAi = studio.saveAgentPlan(aiPlan);
    const composedAi0 = composePrompt(store.settings, savedAi, savedAi.presets[0]!);
    const composedAi1 = composePrompt(store.settings, savedAi, savedAi.presets[1]!);
    assert.ok(composedAi0.prompt.includes('pastel blue background, soft sunlight'));
    assert.ok(composedAi1.prompt.includes('warm pink background, bokeh'));
    assert.equal(composedAi0.prompt.includes('white background'), false);

    // AI still cannot sneak artist/style/quality into preset.background
    const badStyleBg = mechanicalPlan(studio.project(project.id), store.settings);
    badStyleBg.presets[0] = { ...badStyleBg.presets[0]!, background: 'masterpiece, watercolor style' };
    assert.throws(() => studio.saveAgentPlan(badStyleBg), /화풍·품질/);

    const aiPayload = await buildPayload({ settings: store.settings, prompt: composedAi0.prompt, negativePrompt: composedAi0.negativePrompt, seed: 2, references: [] });
    assert.ok(aiPayload.input.includes('pastel blue background, soft sunlight'));

    // 3. Existing presets with generated images are automatically backfilled with 'white background' on migration
    const projWithImg = studio.createProject({ name: '기존이미지캐릭', sheet: '기존 캐릭' });
    const rawProj = store.get<typeof projWithImg>('projects', projWithImg.id)!;
    rawProj.presets[0]!.resultAssetId = 'existing-asset-1';
    delete rawProj.presets[0]!.background;
    delete rawProj.presets[1]!.background;
    store.put('projects', rawProj);
    store.db.prepare("DELETE FROM meta WHERE key='migratedExistingImageBackgroundsV1'").run();
    store.close();

    const reopened = new Store(dir, key);
    try {
      const migrated = reopened.get<typeof projWithImg>('projects', projWithImg.id)!;
      assert.equal(migrated.presets[0]!.background, 'white background');
      assert.equal(migrated.presets[1]!.background, undefined);
    } finally {
      reopened.close();
    }
    return;
  } finally {
    try { store.close(); } catch {}
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('A-to-Z chat mode prepends custom top system prompt, runs full Studio tools, continues multi-turn, and deletes runs', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-chat-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio, { llmAgent: new LlmAgentManager({ retryDelaysMs: [5, 5] }) });
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    studio.saveSettings({ agentSystemPrompt: 'TOP_CUSTOM_DIRECTIVE: Always prioritize Nyoru rules.' });
    const profile = store.addLlmProfile({
      name: 'ChatGPT', provider: 'openai-compatible', baseUrl: 'https://mock.chat.local/v1', model: 'gpt-chat', apiKey: 'sk-chat-1234',
    });

    let callCount = 0;
    const seenSystems: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      callCount++;
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content?: string }> };
      seenSystems.push(body.messages[0]?.content ?? '');

      if (callCount === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{ id: 'f1', type: 'function', function: { name: 'create_folder', arguments: JSON.stringify({ name: 'AtoZ 폴더' }) } }],
            },
          }],
          usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (callCount === 2) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'AtoZ 폴더를 만들었어요!' } }],
          usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '후속 요청도 확인했어요!' } }],
        usage: { prompt_tokens: 150, completion_tokens: 20, total_tokens: 170 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    // 1. Start A-to-Z chat run
    const started = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '새 폴더 만들어 줘' }),
    })).json() as LlmRunState;
    const firstDone = await waitForRunDone(baseUrl, started.id);
    assert.equal(firstDone.status, 'completed');
    assert.ok(seenSystems[0]?.startsWith('TOP_CUSTOM_DIRECTIVE: Always prioritize Nyoru rules.'));
    assert.ok(studio.listFolders().some(f => f.name === 'AtoZ 폴더'));
    assert.equal(firstDone.messages?.length, 2);

    // 2. Follow-up message continues the same conversation
    const followRes = await origFetch(`${baseUrl}/api/llm/runs/${started.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ message: '고마워, 다음 단계 진행해 줘' }),
    });
    assert.equal(followRes.status, 200);
    const secondDone = await waitForRunDone(baseUrl, started.id);
    assert.equal(secondDone.status, 'completed');
    assert.equal(secondDone.messages?.length, 4);
    assert.ok(secondDone.reply.includes('후속 요청'));

    // 3. Delete run removes it from memory and SQLite
    const delRes = await origFetch(`${baseUrl}/api/llm/runs/${started.id}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(delRes.status, 200);
    const listAfter = await (await origFetch(`${baseUrl}/api/llm/runs`)).json() as LlmRunState[];
    assert.equal(listAfter.some(r => r.id === started.id), false);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Chat agent undo rewinds to previous response, restores prompt, and excludes undone turns from next LLM call', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-undo-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const profile = store.addLlmProfile({
      name: 'UndoBot', provider: 'openai-compatible', baseUrl: 'https://mock.undo.local/v1', model: 'gpt-undo', apiKey: 'sk-undo-1234',
    });

    const sentHistories: Array<Array<{ role: string; content: string }>> = [];
    let turn = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content: string }> };
      sentHistories.push((body.messages ?? []).filter(m => m.role !== 'system'));
      turn++;
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: `응답 #${turn}` } }],
        usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    // 3 chat turns -> 6 messages
    const started = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '첫 번째 질문' }),
    })).json() as LlmRunState;
    await waitForRunDone(baseUrl, started.id);

    await origFetch(`${baseUrl}/api/llm/runs/${started.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ message: '두 번째 질문' }),
    });
    await waitForRunDone(baseUrl, started.id);

    await origFetch(`${baseUrl}/api/llm/runs/${started.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ message: '세 번째 질문' }),
    });
    const turn3Done = await waitForRunDone(baseUrl, started.id);
    assert.equal(turn3Done.messages?.length, 6);

    // 1. Default 1-click Undo -> rewinds turn 3 (back to 응답 #2) and restores '세 번째 질문'
    const undo1Res = await origFetch(`${baseUrl}/api/llm/runs/${started.id}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({}),
    });
    assert.equal(undo1Res.status, 200);
    const undo1 = await undo1Res.json() as { run: LlmRunState; restoredInput: string };
    assert.equal(undo1.restoredInput, '세 번째 질문');
    assert.equal(undo1.run.messages?.length, 4);
    assert.equal(undo1.run.reply, '응답 #2');

    // Sending a replacement turn 3 must NOT contain the undone turn 3 in LLM history
    await origFetch(`${baseUrl}/api/llm/runs/${started.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ message: '수정된 세 번째 질문' }),
    });
    const turn3Alt = await waitForRunDone(baseUrl, started.id);
    assert.equal(turn3Alt.messages?.length, 6);
    const lastSent = sentHistories[sentHistories.length - 1]!;
    assert.deepEqual(
      lastSent.slice(0, 4).map(m => m.content),
      ['첫 번째 질문', '응답 #1', '두 번째 질문', '응답 #2'],
    );
    assert.ok(lastSent[4]!.content.startsWith('수정된 세 번째 질문'), 'Latest user message carries replacement prompt + dynamic studio context');
    assert.ok(!lastSent.some(m => m.content === '세 번째 질문'), 'Undone turn must not appear in next LLM history');

    // 2. Targeted rewind to messageIndex 1 ('응답 #1') -> drops turns 2 and 3, restores '두 번째 질문'
    const undoToFirst = await (await origFetch(`${baseUrl}/api/llm/runs/${started.id}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ messageIndex: 1 }),
    })).json() as { run: LlmRunState; restoredInput: string };
    assert.equal(undoToFirst.run.messages?.length, 2);
    assert.equal(undoToFirst.run.reply, '응답 #1');
    assert.equal(undoToFirst.restoredInput, '두 번째 질문');

    // 3. Undo final remaining turn -> empties messages cleanly and allows sending fresh message without phantom empty user turn
    const undoAll = await (await origFetch(`${baseUrl}/api/llm/runs/${started.id}/undo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({}),
    })).json() as { run: LlmRunState; restoredInput: string };
    assert.equal(undoAll.run.messages?.length, 0);
    assert.equal(undoAll.restoredInput, '첫 번째 질문');

    await origFetch(`${baseUrl}/api/llm/runs/${started.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ message: '새로 시작하는 첫 질문' }),
    });
    const freshDone = await waitForRunDone(baseUrl, started.id);
    assert.equal(freshDone.messages?.length, 2);
    const freshSent = sentHistories[sentHistories.length - 1]!;
    assert.equal(freshSent.length, 1);
    assert.ok(freshSent[0]!.content.startsWith('새로 시작하는 첫 질문'));
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Vertex AI supports both API-key (Express) and Service Account JSON (RS256 JWT) with Vertex-strict tool schemas', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-vertex-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const { privateKey } = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
    const saJson = JSON.stringify({
      type: 'service_account',
      project_id: 'nyoru-gcp-test-proj',
      private_key_id: 'kid-test-1',
      private_key: privateKey,
      client_email: 'nyoru-vertex@nyoru-gcp-test-proj.iam.gserviceaccount.com',
      token_uri: 'https://mock.oauth.vertex.local/token',
    });

    // 1. Register Vertex API-key profile (Express Mode)
    const apiProfileRes = await origFetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({
        name: 'Vertex Express',
        provider: 'vertex',
        baseUrl: 'https://aiplatform.googleapis.com/v1',
        model: 'gemini-2.5-pro',
        apiKey: 'AQ.test-vertex-express-key-9999',
        vertexAuthMode: 'api-key',
        vertexLocation: 'global',
      }),
    });
    assert.equal(apiProfileRes.status, 201);
    const apiProfile = await apiProfileRes.json() as LlmProfile;
    assert.equal(apiProfile.provider, 'vertex');
    assert.equal(apiProfile.vertexAuthMode, 'api-key');

    // 2. Register Vertex Service Account JSON profile (auto-extracts project_id & SA keyHint)
    const saProfileRes = await origFetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({
        name: 'Vertex SA',
        provider: 'vertex',
        baseUrl: 'https://aiplatform.googleapis.com/v1',
        model: 'gemini-2.5-pro',
        apiKey: saJson,
        vertexAuthMode: 'service-account',
        vertexLocation: 'us-central1',
      }),
    });
    assert.equal(saProfileRes.status, 201);
    const saProfile = await saProfileRes.json() as LlmProfile;
    assert.equal(saProfile.vertexAuthMode, 'service-account');
    assert.equal(saProfile.vertexProjectId, 'nyoru-gcp-test-proj');
    assert.equal(saProfile.keyHint, 'SA: nyoru-vertex@nyoru-gcp-test-proj.iam.gserviceaccount.com');
    assert.ok(!JSON.stringify(saProfile).includes('PRIVATE KEY'));

    // Mock Vertex Express, OAuth token exchange, and Vertex Regional SA endpoints
    let expressTurn = 0;
    let oauthCalled = 0;
    let saEndpointSeen = '';
    let saAuthHeaderSeen = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const reqHeaders = new Headers(init?.headers);
      const bodyStr = String(init?.body ?? '');

      if (url === 'https://mock.oauth.vertex.local/token') {
        oauthCalled++;
        assert.ok(bodyStr.includes('grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer'));
        assert.ok(bodyStr.includes('assertion='));
        return new Response(JSON.stringify({ access_token: 'ya29.mock-vertex-bearer-token', expires_in: 3600 }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url === 'https://aiplatform.googleapis.com/v1/publishers/google/models/gemini-2.5-pro:generateContent') {
        assert.equal(reqHeaders.get('x-goog-api-key'), 'AQ.test-vertex-express-key-9999');
        const payload = JSON.parse(bodyStr) as {
          systemInstruction?: unknown;
          contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
          tools?: Array<{ functionDeclarations: Array<{ name: string; parameters?: Record<string, unknown> }> }>;
        };
        assert.ok(payload.systemInstruction, 'Vertex payload must use camelCase systemInstruction');
        // Verify zero-arg tools omit parameters and NO forbidden schema keys exist anywhere in tools
        const toolsJson = JSON.stringify(payload.tools ?? []);
        for (const bad of ['additionalProperties', '$schema', 'exclusiveMinimum', 'multipleOf', 'pattern', 'minLength', 'maxLength']) {
          assert.equal(toolsJson.includes(bad), false, `Vertex tools must not contain ${bad}`);
        }
        const decls = payload.tools?.[0]?.functionDeclarations ?? [];
        const inspectDecl = decls.find(d => d.name === 'inspect_studio');
        assert.ok(inspectDecl);
        assert.equal(decls.some(d => d.name === 'list_folders'), false, 'Built-in agent merges list_folders into inspect_studio');

        expressTurn++;
        if (expressTurn === 1) {
          return new Response(JSON.stringify({
            candidates: [{
              content: {
                role: 'model',
                parts: [
                  { text: 'internal reasoning hidden', thought: true },
                  { functionCall: { name: 'list_folders', args: {} }, thoughtSignature: 'sig_abc_123' },
                ],
              },
            }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        // Turn 2: verify thoughtSignature was echoed back AND functionResponse turn does NOT mix text parts
        const modelTurn = payload.contents.find(c => c.role === 'model');
        assert.ok(JSON.stringify(modelTurn).includes('sig_abc_123'), 'thoughtSignature must be preserved');
        const fnRespTurn = payload.contents[payload.contents.length - 1]!;
        assert.equal(fnRespTurn.role, 'user');
        assert.ok(fnRespTurn.parts.every(p => 'functionResponse' in p), 'functionResponse turn must not mix text parts');
        return new Response(JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'Vertex Express 도구 호출 성공!' }] } }],
          usageMetadata: { promptTokenCount: 130, candidatesTokenCount: 15, totalTokenCount: 145 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url.includes('us-central1-aiplatform.googleapis.com')) {
        saEndpointSeen = url;
        saAuthHeaderSeen = reqHeaders.get('authorization') ?? '';
        return new Response(JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    // Run chat tool-call loop against Vertex Express
    const expressRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: apiProfile.id, mode: 'chat', instruction: '폴더 목록 조회해 줘' }),
    })).json() as LlmRunState;
    const expressDone = await waitForRunDone(baseUrl, expressRun.id);
    assert.equal(expressDone.status, 'completed');
    assert.equal(expressDone.reply, 'Vertex Express 도구 호출 성공!');
    assert.ok(!expressDone.reply.includes('internal reasoning hidden'));

    // Test connectivity against Vertex Service Account JSON profile
    const saTestRes = await origFetch(`${baseUrl}/api/llm/profiles/${saProfile.id}/test`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(saTestRes.status, 200);
    const saTest = await saTestRes.json() as { ok: boolean; reply: string };
    assert.equal(saTest.ok, true);
    assert.equal(oauthCalled, 1);
    assert.equal(saEndpointSeen, 'https://us-central1-aiplatform.googleapis.com/v1/projects/nyoru-gcp-test-proj/locations/us-central1/publishers/google/models/gemini-2.5-pro:generateContent');
    assert.equal(saAuthHeaderSeen, 'Bearer ya29.mock-vertex-bearer-token');
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('MCP import_preset_image attaches images to empty presets (with optional fitTargetSize)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-ext-img-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });

  try {
    const project = studio.createProject({ name: '이미지생성캐', characterTags: '1girl, pink hair, red eyes' });
    const p0 = studio.updatePreset(project.id, project.presets[0]!.id, { prompt: 'smile' });
    const p1 = studio.updatePreset(project.id, project.presets[1]!.id, { prompt: 'laughing' });

    const squarePng = await sharp({ create: { width: 1024, height: 1024, channels: 4, background: { r: 230, g: 140, b: 180, alpha: 1 } } }).png().toBuffer();

    // 1. fitTargetSize: true archives 1024x1024 original in history + selects 832x1216 cropped copy
    const mcpImported = await runAutomation(studio, 'import_preset_image', {
      projectId: project.id,
      presetKey: p0.key,
      imageBase64: squarePng.toString('base64'),
      fitTargetSize: true,
    }) as { asset: { id: string; width: number; height: number }; originalAsset?: { id: string; width: number; height: number }; fitted: boolean };
    assert.equal(mcpImported.fitted, true);
    assert.equal(mcpImported.asset.width, 832);
    assert.equal(mcpImported.asset.height, 1216);
    assert.equal(mcpImported.originalAsset?.width, 1024);
    assert.equal(studio.project(project.id).presets[0]!.resultAssetId, mcpImported.asset.id);

    // 2. fitTargetSize: false keeps original dimensions
    const rawImported = await runAutomation(studio, 'import_preset_image', {
      projectId: project.id,
      presetId: p1.id,
      imageBase64: squarePng.toString('base64'),
      fitTargetSize: false,
    }) as { asset: { id: string; width: number; height: number }; fitted: boolean };
    assert.equal(rawImported.fitted, false);
    assert.equal(rawImported.asset.width, 1024);
    assert.equal(studio.project(project.id).presets[1]!.resultAssetId, rawImported.asset.id);
  } finally {
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('apply_character_plan avoids false 409 after image ops, delete_presets, or hash typos while still guarding real user edits', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-stale-fix-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const project = studio.createProject({ name: '충돌방지캐', sheet: '명랑한 소녀.' });
    const planBeforeImage = mechanicalPlan(project, store.settings);

    // 1. Image import / selection / deletion must NOT invalidate sourceFingerprint
    const imgBytes = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 200, g: 120, b: 180, alpha: 1 } } }).png().toBuffer();
    const savedImg = await studio.saveAsset(project.id, project.presets[0]!.id, imgBytes, 'imported', 'a.png', true);
    studio.selectAsset(savedImg.id);
    await studio.deleteAsset(savedImg.id);
    const savedAfterImgOps = studio.saveAgentPlan(planBeforeImage);
    assert.equal(savedAfterImgOps.revision, project.revision + 1);

    // 2. Built-in AI agent: delete_presets followed by apply_character_plan with stale revision & mistyped hash succeeds
    const profile = store.addLlmProfile({
      name: 'AutoSyncBot', provider: 'openai-compatible', baseUrl: 'https://mock.autosync.local/v1', model: 'gpt-4.1', apiKey: 'sk-autosync-1234',
    });
    const stalePlan = mechanicalPlan(savedAfterImgOps, store.settings);
    const victimPresetId = savedAfterImgOps.presets[savedAfterImgOps.presets.length - 1]!.id;
    stalePlan.presets = stalePlan.presets.filter(p => p.key !== savedAfterImgOps.presets[savedAfterImgOps.presets.length - 1]!.key);
    // Deliberately stale revision & typo'd fingerprint
    stalePlan.sourceRevision = 1;
    stalePlan.sourceFingerprint = '0'.repeat(64);

    let callNum = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      callNum++;
      if (callNum === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 't1', type: 'function', function: { name: 'delete_presets', arguments: JSON.stringify({ projectId: project.id, presetIds: [victimPresetId] }) } }],
            },
          }],
          usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (callNum === 2) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{ id: 't2', type: 'function', function: { name: 'apply_character_plan', arguments: JSON.stringify(stalePlan) } }],
            },
          }],
          usage: { prompt_tokens: 60, completion_tokens: 50, total_tokens: 110 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '충돌 없이 깔끔하게 저장했어요!' } }],
        usage: { prompt_tokens: 70, completion_tokens: 15, total_tokens: 85 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const run = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '마지막 프리셋 삭제하고 다시 저장해 줘' }),
    })).json() as LlmRunState;
    const done = await waitForRunDone(baseUrl, run.id);
    assert.equal(done.status, 'completed');
    assert.equal(done.steps.some(s => s.kind === 'error'), false, 'No 409 error should occur after agent self-mutation');
    assert.equal(studio.project(project.id).presets.length, 15);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('manage_references works via MCP and built-in AI agent (copy_from_character, add_from_preset, add_from_files, update, remove, rollback)', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-manage-refs-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const folder = studio.createFolder({ name: '레퍼런스 테스트 폴더' });
    const src = studio.createProject({ name: '기준캐', folderId: folder.id, sheet: '분홍 단발 소녀.' });
    const dst1 = studio.createProject({ name: '대상캐1', folderId: folder.id, sheet: '파란 머리 소년.' });
    const dst2 = studio.createProject({ name: '대상캐2', folderId: folder.id, sheet: '은발 기사.' });

    const imgA = await sharp({ create: { width: 128, height: 128, channels: 4, background: { r: 240, g: 130, b: 190, alpha: 1 } } }).png().toBuffer();
    const imgB = await sharp({ create: { width: 128, height: 128, channels: 4, background: { r: 100, g: 170, b: 240, alpha: 1 } } }).png().toBuffer();
    const localFile = path.join(dir, 'style-ref.png');
    writeFileSync(localFile, imgA);

    // 1. add_from_files via MCP runAutomation
    const addedFile = await runAutomation(studio, 'manage_references', {
      projectIds: [src.id],
      action: 'add_from_files',
      imagePaths: [localFile],
      mode: 'character&style',
      strength: 0.85,
      fidelity: 0.9,
      preferSameOutfit: true,
    }) as { ok: boolean; updated: number; targets: Array<{ projectId: string; referenceCount: number; activeCount: number }> };
    assert.equal(addedFile.ok, true);
    assert.equal(addedFile.updated, 1);
    assert.equal(studio.project(src.id).references.length, 1);
    assert.equal(studio.project(src.id).references[0]!.mode, 'character&style');
    assert.equal(studio.project(src.id).references[0]!.strength, 0.85);
    assert.equal(studio.project(src.id).references[0]!.preferSameOutfit, true);

    // 2. add_from_preset (self preset)
    const neutralPreset = studio.project(src.id).presets.find(p => p.key === 'neutral')!;
    const savedPresetAsset = await studio.saveAsset(src.id, neutralPreset.id, imgB, 'generated', 'neutral.png', true);
    const addedPreset = await runAutomation(studio, 'manage_references', {
      projectIds: [src.id],
      action: 'add_from_preset',
      sourcePresetKey: 'neutral',
      mode: 'character',
    }) as { ok: boolean; updated: number };
    assert.equal(addedPreset.updated, 1);
    assert.equal(studio.project(src.id).references.length, 2);

    // 3. copy_from_character across the entire folder via Built-in AI Agent (verifies self-skip + list/read_character visibility)
    const profile = store.addLlmProfile({
      name: 'RefAgent', provider: 'openai-compatible', baseUrl: 'https://mock.refagent.local/v1', model: 'gpt-4.1', apiKey: 'sk-ref-1234',
    });
    let stepNum = 0;
    let sawListRefCounts = false;
    let sawReadRefs = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const reqBody = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content?: string }> };
      stepNum++;
      if (stepNum === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [
            { id: 'c1', type: 'function', function: { name: 'list_characters', arguments: JSON.stringify({ folderId: folder.id }) } },
            { id: 'c2', type: 'function', function: { name: 'read_character', arguments: JSON.stringify({ projectId: src.id }) } },
          ] } }],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (stepNum === 2) {
        const toolMsgs = reqBody.messages.filter(m => m.role === 'tool').map(m => String(m.content ?? ''));
        sawListRefCounts = toolMsgs.some(t => t.includes('"referenceCount":2') && t.includes('"activeReferenceCount":2'));
        sawReadRefs = toolMsgs.some(t => t.includes('"mode":"character&style"') && t.includes('"filename":"style-ref.png"'));
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [
            { id: 'c3', type: 'function', function: { name: 'manage_references', arguments: JSON.stringify({ folderId: folder.id, action: 'copy_from_character', sourceProjectId: src.id, replace: true }) } },
          ] } }],
          usage: { prompt_tokens: 60, completion_tokens: 25, total_tokens: 85 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '기준캐 레퍼런스를 폴더 전체에 그대로 복사했어요!' } }],
        usage: { prompt_tokens: 70, completion_tokens: 15, total_tokens: 85 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const run = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', folderId: folder.id, instruction: '기준캐 레퍼런스를 이 폴더 다른 캐릭터들한테 그대로 넣어줘' }),
    })).json() as LlmRunState;
    const done = await waitForRunDone(baseUrl, run.id);
    assert.equal(done.status, 'completed');
    assert.equal(sawListRefCounts, true, 'list_characters should report referenceCount & activeReferenceCount');
    assert.equal(sawReadRefs, true, 'read_character should report reference details');
    // Source untouched (still 2), both targets now have 2 copied references with preserved settings
    assert.equal(studio.project(src.id).references.length, 2);
    for (const tid of [dst1.id, dst2.id]) {
      const p = studio.project(tid);
      assert.equal(p.references.length, 2);
      assert.equal(p.references[0]!.mode, 'character&style');
      assert.equal(p.references[0]!.strength, 0.85);
      assert.equal(p.references[0]!.preferSameOutfit, true);
      assert.notEqual(p.references[0]!.assetId, studio.project(src.id).references[0]!.assetId, 'Copied references must create independent target assets');
    }

    // 4. update & add_from_assets & remove (clearAll) + rollback verification
    await runAutomation(studio, 'manage_references', {
      projectIds: [dst1.id],
      action: 'update',
      strength: 0.6,
      enabled: false,
    });
    assert.equal(studio.project(dst1.id).references.every(r => r.strength === 0.6 && !r.enabled), true);

    await runAutomation(studio, 'manage_references', {
      projectIds: [dst2.id],
      action: 'add_from_assets',
      assetIds: [savedPresetAsset.id],
      mode: 'style',
    });
    assert.equal(studio.project(dst2.id).references.length, 3);

    await runAutomation(studio, 'manage_references', {
      projectIds: [dst1.id],
      action: 'remove',
      clearAll: true,
    });
    assert.equal(studio.project(dst1.id).references.length, 0);

    // Rollback dst1 to snapshot right before removal -> restores 2 references
    const snaps = studio.listProjectSnapshots(dst1.id);
    assert.ok(snaps.length >= 1);
    const rolled = studio.rollbackProject(dst1.id, { snapshotId: snaps[0]!.id });
    assert.equal(rolled.project.references.length, 2);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function makeSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

test('Built-in AI agent supports toggleable SSE streaming across OpenAI/OpenRouter, Gemini, and Anthropic', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-stream-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    // 1. Verify profile persists streaming flag (create with false, patch to true)
    const createdProfRes = await origFetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({
        name: 'OpenRouter Stream',
        provider: 'openai-compatible',
        baseUrl: 'https://mock.openrouter.local/v1',
        model: 'google/gemini-3-pro',
        apiKey: 'sk-or-test-1234',
        streaming: false,
      }),
    });
    assert.equal(createdProfRes.status, 201);
    const openRouterProfile = await createdProfRes.json() as LlmProfile;
    assert.equal(openRouterProfile.streaming, false);

    const patchedProf = await (await origFetch(`${baseUrl}/api/llm/profiles/${openRouterProfile.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ streaming: true }),
    })).json() as LlmProfile;
    assert.equal(patchedProf.streaming, true);

    const geminiProfile = store.addLlmProfile({
      name: 'Gemini Stream',
      provider: 'gemini',
      baseUrl: 'https://mock.gemini.local/v1beta',
      model: 'gemini-2.5-pro',
      apiKey: 'AIza-stream-test',
      streaming: true,
    });
    const claudeProfile = store.addLlmProfile({
      name: 'Claude Stream',
      provider: 'anthropic',
      baseUrl: 'https://mock.claude.local/v1',
      model: 'claude-sonnet-4-20250514',
      apiKey: 'sk-ant-stream-test',
      streaming: true,
    });

    let openRouterCalls = 0;
    let sawStreamOptionsFallback = false;
    let sawReasoningDetailsEcho = false;
    let sawBatchingRuleInSystem = false;
    let sawNonStreamingCall = false;
    let geminiCalls = 0;
    let claudeCalls = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

      // OpenRouter / OpenAI-compatible
      if (url.startsWith('https://mock.openrouter.local/v1/chat/completions')) {
        if (!body.stream) {
          sawNonStreamingCall = true;
          return new Response(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '비스트리밍 일반 응답 완료!' } }],
            usage: { prompt_tokens: 25, completion_tokens: 10, total_tokens: 35 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        openRouterCalls++;
        // First streaming request rejects stream_options with 400 -> must auto-retry cleanly without stream_options
        if (openRouterCalls === 1) {
          assert.ok(body.stream_options, 'First streaming request should include stream_options');
          return new Response('Unsupported parameter: stream_options', { status: 400 });
        }
        if (openRouterCalls === 2) {
          assert.equal('stream_options' in body, false, 'Retry after 400 must omit stream_options');
          sawStreamOptionsFallback = true;
          const msgs = (body.messages ?? []) as Array<{ role?: string; content?: string }>;
          if (msgs[0]?.role === 'system' && String(msgs[0].content ?? '').includes('LARGE PRESET BATCHING')) {
            sawBatchingRuleInSystem = true;
          }
          return makeSseResponse([
            ': OPENROUTER PROCESSING\n\n',
            'data: {"choices":[{"index":0,"delta":{"role":"assistant","reasoning_details":[{"type":"reasoning.text","index":0,"text":"폴더를 "}]}}]}\n\n',
            'data: {"choices":[{"index":0,"delta":{"reasoning_details":[{"type":"reasoning.text","index":0,"text":"만들자"},{"type":"reasoning.encrypted","id":"rs_1","data":"enc_sig_xyz"}]}}]}\n\n',
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_stream_1","type":"function","function":{"name":"create_folder","arguments":""}}]}}]}\n\n',
            ': OPENROUTER PROCESSING\n\n',
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"name\\":\\"스트림"}}]}}]}\n\n',
            'data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":" 폴더\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":35,"total_tokens":155}}\n\n',
            'data: [DONE]\n\n',
          ]);
        }
        // Final streamed text answer: verify OpenRouter reasoning_details were merged & preserved on assistant turn!
        const turn2Msgs = (body.messages ?? []) as Array<{ role?: string; reasoning_details?: Array<Record<string, unknown>> }>;
        const prevAssistant = turn2Msgs.find(m => m.role === 'assistant');
        if (
          Array.isArray(prevAssistant?.reasoning_details) &&
          prevAssistant.reasoning_details.some(r => r.type === 'reasoning.text' && r.text === '폴더를 만들자') &&
          prevAssistant.reasoning_details.some(r => r.type === 'reasoning.encrypted' && r.data === 'enc_sig_xyz')
        ) {
          sawReasoningDetailsEcho = true;
        }
        return makeSseResponse([
          ': OPENROUTER PROCESSING\n\n',
          'data: {"choices":[{"index":0,"delta":{"content":"스트리밍으로 "}}]}\n\n',
          'data: {"choices":[{"index":0,"delta":{"content":"폴더를 만들었어요!"},"finish_reason":"stop"}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":180,"completion_tokens":20,"total_tokens":200}}\n\n',
          'data: [DONE]\n\n',
        ]);
      }

      // Gemini SSE (:streamGenerateContent?alt=sse)
      if (url.startsWith('https://mock.gemini.local/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse')) {
        geminiCalls++;
        if (geminiCalls === 1) {
          return makeSseResponse([
            'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"thinking...","thought":true}]}}]}\n\n',
            'data: {"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"list_folders","args":{}},"thoughtSignature":"gem_sig_777"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":90,"candidatesTokenCount":15,"totalTokenCount":105}}\n\n',
          ]);
        }
        assert.ok(JSON.stringify(body.contents).includes('gem_sig_777'), 'Gemini SSE must preserve thoughtSignature');
        return makeSseResponse([
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Gemini "}]}}]}\n\n',
          'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"스트리밍 성공!"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":110,"candidatesTokenCount":10,"totalTokenCount":120}}\n\n',
        ]);
      }

      // Anthropic SSE (stream: true)
      if (url.startsWith('https://mock.claude.local/v1/messages')) {
        assert.equal(body.stream, true);
        claudeCalls++;
        if (claudeCalls === 1) {
          return makeSseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":80}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_stream_1","name":"list_folders","input":{}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":22}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
        }
        return makeSseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":100}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Claude "}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"스트리밍 성공!"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":18}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
      }

      throw new Error(`Unexpected mocked URL: ${url}`);
    }) as typeof fetch;

    // 2. Run OpenRouter streaming chat (tool call + keep-alive + stream_options 400 fallback)
    const orRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: openRouterProfile.id, mode: 'chat', instruction: '스트림 폴더 만들어 줘', streaming: true }),
    })).json() as LlmRunState;
    const orDone = await waitForRunDone(baseUrl, orRun.id);
    assert.equal(orDone.status, 'completed');
    assert.equal(sawStreamOptionsFallback, true);
    assert.equal(sawBatchingRuleInSystem, true, 'System prompt must include LARGE PRESET BATCHING rule');
    assert.equal(sawReasoningDetailsEcho, true, 'OpenRouter reasoning_details must be merged and preserved across tool turns');
    assert.equal(orDone.liveStatus, undefined, 'liveStatus must be cleared when run finishes');
    assert.ok(studio.listFolders().some(f => f.name === '스트림 폴더'));
    assert.equal(orDone.reply, '스트리밍으로 폴더를 만들었어요!');
    assert.equal(orDone.usage.totalTokens, 355);

    // 3. Toggle OFF per-message (streaming: false overrides profile default true)
    await origFetch(`${baseUrl}/api/llm/runs/${orRun.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ message: '이번엔 스트리밍 끄고 답해 줘', streaming: false }),
    });
    const orNonStreamDone = await waitForRunDone(baseUrl, orRun.id);
    assert.equal(orNonStreamDone.status, 'completed');
    assert.equal(sawNonStreamingCall, true);
    assert.equal(orNonStreamDone.reply, '비스트리밍 일반 응답 완료!');

    // 4. Run Gemini SSE streaming chat
    const gemRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: geminiProfile.id, mode: 'chat', instruction: '폴더 목록 봐 줘' }),
    })).json() as LlmRunState;
    const gemDone = await waitForRunDone(baseUrl, gemRun.id);
    assert.equal(gemDone.status, 'completed');
    assert.equal(gemDone.reply, 'Gemini 스트리밍 성공!');
    assert.equal(gemDone.usage.totalTokens, 225);

    // 5. Run Anthropic SSE streaming chat
    const claudeRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: claudeProfile.id, mode: 'chat', instruction: '폴더 목록 봐 줘' }),
    })).json() as LlmRunState;
    const claudeDone = await waitForRunDone(baseUrl, claudeRun.id);
    assert.equal(claudeDone.status, 'completed');
    assert.equal(claudeDone.reply, 'Claude 스트리밍 성공!');
    assert.equal(claudeDone.usage.totalTokens, 220);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Prompt caching: static chat system prompt, Anthropic & OpenRouter cache_control, and cachedTokens tracking across providers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-llm-cache-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const f1 = studio.createFolder({ name: '캐시폴더1' });
    const p1 = studio.createProject({ name: '캐시캐1', folderId: f1.id });
    const p2 = studio.createProject({ name: '캐시캐2', folderId: f1.id });

    const anthropicProfile = store.addLlmProfile({
      name: 'Claude Cache', provider: 'anthropic', baseUrl: 'https://mock.anthropic.cache/v1', model: 'claude-sonnet-4-20250514', apiKey: 'sk-ant-cache', streaming: false,
    });
    const openRouterProfile = store.addLlmProfile({
      name: 'OpenRouter Cache', provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4', apiKey: 'sk-or-cache', streaming: false,
    });
    const geminiProfile = store.addLlmProfile({
      name: 'Gemini Cache', provider: 'gemini', baseUrl: 'https://mock.gemini.cache/v1beta', model: 'gemini-2.5-pro', apiKey: 'AIza-cache', streaming: false,
    });

    const anthropicSystems: string[] = [];
    const anthropicUserTexts: string[] = [];
    let anthropicHasToolCacheControl = false;
    let anthropicHasUserCacheControl = false;
    let openRouterHasSystemCacheControl = false;
    let openRouterHasUserCacheControl = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;

      if (url === 'https://mock.anthropic.cache/v1/messages') {
        assert.ok(Array.isArray(body.system), 'Anthropic system must be an array of cacheable text blocks');
        assert.deepEqual(body.system[0]?.cache_control, { type: 'ephemeral' });
        anthropicSystems.push(String(body.system[0]?.text ?? ''));
        if (Array.isArray(body.tools) && body.tools.at(-1)?.cache_control?.type === 'ephemeral') {
          anthropicHasToolCacheControl = true;
        }
        const lastUser = [...(body.messages as any[])].reverse().find(m => m.role === 'user');
        if (Array.isArray(lastUser?.content) && lastUser.content.at(-1)?.cache_control?.type === 'ephemeral') {
          anthropicHasUserCacheControl = true;
        }
        anthropicUserTexts.push(JSON.stringify(lastUser?.content ?? ''));
        const isFollowUp = anthropicSystems.length > 1;
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: isFollowUp ? '두 번째 응답' : '첫 번째 응답' }],
          usage: isFollowUp
            ? { input_tokens: 100, cache_read_input_tokens: 900, cache_creation_input_tokens: 0, output_tokens: 40 }
            : { input_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 800, output_tokens: 30 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url === 'https://openrouter.ai/api/v1/chat/completions') {
        const sysMsg = (body.messages as any[]).find(m => m.role === 'system');
        if (Array.isArray(sysMsg?.content) && sysMsg.content[0]?.cache_control?.type === 'ephemeral') {
          openRouterHasSystemCacheControl = true;
        }
        const lastUser = [...(body.messages as any[])].reverse().find(m => m.role === 'user');
        if (Array.isArray(lastUser?.content) && lastUser.content.at(-1)?.cache_control?.type === 'ephemeral') {
          openRouterHasUserCacheControl = true;
        }
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OpenRouter 캐시 응답' } }],
          usage: { prompt_tokens: 2000, completion_tokens: 50, total_tokens: 2050, prompt_tokens_details: { cached_tokens: 1500 } },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url === 'https://mock.gemini.cache/v1beta/models/gemini-2.5-pro:generateContent') {
        return new Response(JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini 캐시 응답' }] } }],
          usageMetadata: { promptTokenCount: 1200, cachedContentTokenCount: 900, candidatesTokenCount: 60, totalTokenCount: 1260 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      throw new Error(`Unexpected mocked URL: ${url}`);
    }) as typeof fetch;

    // 1. Anthropic: 1st turn with p1, 2nd turn after switching active project to p2 -> system prompt stays byte-for-byte identical!
    const antRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: anthropicProfile.id, mode: 'chat', projectId: p1.id, instruction: '안녕 첫 질문' }),
    })).json() as LlmRunState;
    const antFirst = await waitForRunDone(baseUrl, antRun.id);
    assert.equal(antFirst.status, 'completed');
    assert.equal(antFirst.usage.inputTokens, 1000);
    assert.equal(antFirst.usage.cacheCreationTokens, 800);
    assert.equal(antFirst.usage.cachedTokens ?? 0, 0);

    await origFetch(`${baseUrl}/api/llm/runs/${antRun.id}/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ message: '이제 두 번째 캐릭터로 작업하자', projectId: p2.id }),
    });
    const antSecond = await waitForRunDone(baseUrl, antRun.id);
    assert.equal(antSecond.status, 'completed');
    assert.equal(anthropicSystems.length, 2);
    assert.equal(anthropicSystems[0], anthropicSystems[1], 'Static chat system prompt must remain byte-for-byte identical across context changes');
    assert.ok(!anthropicSystems[0]!.includes(p1.id), 'Dynamic project ID must not leak into static system prompt');
    assert.ok(anthropicUserTexts[0]!.includes(p1.id), 'Dynamic studio state attaches to latest user message');
    assert.ok(anthropicUserTexts[1]!.includes(p2.id), 'Updated dynamic studio state attaches to follow-up user message');
    assert.equal(anthropicHasToolCacheControl, true);
    assert.equal(anthropicHasUserCacheControl, true);
    assert.equal(antSecond.usage.inputTokens, 2000);
    assert.equal(antSecond.usage.cachedTokens, 900);
    assert.equal(antSecond.usage.cacheCreationTokens, 800);

    // 2. OpenRouter Claude cache_control + prompt_tokens_details.cached_tokens
    const orRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: openRouterProfile.id, mode: 'chat', instruction: '오픈라우터 테스트' }),
    })).json() as LlmRunState;
    const orDone = await waitForRunDone(baseUrl, orRun.id);
    assert.equal(orDone.status, 'completed');
    assert.equal(openRouterHasSystemCacheControl, true);
    assert.equal(openRouterHasUserCacheControl, true);
    assert.equal(orDone.usage.cachedTokens, 1500);

    // 3. Gemini cachedContentTokenCount
    const gemRun = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: geminiProfile.id, mode: 'chat', instruction: '제미니 테스트' }),
    })).json() as LlmRunState;
    const gemDone = await waitForRunDone(baseUrl, gemRun.id);
    assert.equal(gemDone.status, 'completed');
    assert.equal(gemDone.usage.cachedTokens, 900);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
