import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { Express } from 'express';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp } from '../src/server/index.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import { CopilotRuntimeManager, assertSupportedGitHubToken } from '../src/server/copilot-runtime.js';
import type { CopilotTurnOptions, CopilotTurnResult } from '../src/server/copilot-runtime.js';
import type { CopilotAuthFlowState, CopilotModelSummary, CopilotStatusSummary, LlmProfile, LlmRunState } from '../src/shared/types.js';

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
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for LLM run to finish');
}

class FakeCopilotRuntime {
  status: CopilotStatusSummary = {
    authenticated: true,
    copilotAccountReady: true,
    login: 'octocat',
    authType: 'user',
    host: 'https://github.com',
    statusMessage: 'octocat (https://github.com)',
    accounts: [{
      accountId: 'acc-1',
      login: 'octocat',
      host: 'https://github.com',
      kind: 'gitHub',
      authSource: 'oauth',
      supportsInference: true,
      active: true,
    }],
  };
  flows = new Map<string, CopilotAuthFlowState>();
  models: CopilotModelSummary[] = [
    { id: 'gpt-4.1', name: 'GPT-4.1', vendor: 'OpenAI', supportsReasoningEffort: false },
    { id: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5', vendor: 'Anthropic', supportsReasoningEffort: true },
  ];
  listModelsCalls: Array<string | undefined> = [];
  consentCalls: Array<{ flowId: string; allowPlaintext: boolean }> = [];
  runCalls: CopilotTurnOptions[] = [];
  onRun?: (opts: CopilotTurnOptions) => Promise<CopilotTurnResult>;

  async close(): Promise<void> {}

  async getStatus(): Promise<CopilotStatusSummary> {
    return this.status;
  }

  async startDeviceAuth(): Promise<CopilotAuthFlowState> {
    const flow: CopilotAuthFlowState = {
      flowId: 'flow-test-1',
      status: 'pending',
      userCode: 'ABCD-1234',
      verificationUri: 'https://github.com/login/device',
      expiresIn: 900,
      interval: 5,
    };
    this.flows.set(flow.flowId, flow);
    return { ...flow };
  }

  getAuthFlow(flowId: string): CopilotAuthFlowState | null {
    const flow = this.flows.get(flowId);
    return flow ? { ...flow } : null;
  }

  async cancelAuthFlow(flowId: string): Promise<{ ok: true }> {
    const flow = this.flows.get(flowId);
    if (flow) flow.status = 'cancelled';
    return { ok: true };
  }

  async respondPlaintextConsent(flowId: string, allowPlaintext: boolean): Promise<CopilotAuthFlowState> {
    this.consentCalls.push({ flowId, allowPlaintext });
    const flow = this.flows.get(flowId);
    if (!flow || flow.status !== 'consent-required') {
      throw new Error('not awaiting plaintext consent');
    }
    flow.status = allowPlaintext ? 'pending' : 'cancelled';
    return { ...flow };
  }

  async logout(): Promise<{ ok: true; loggedOut: boolean }> {
    this.status = {
      authenticated: false,
      copilotAccountReady: false,
      login: null,
      authType: null,
      host: null,
      statusMessage: null,
      accounts: [],
    };
    return { ok: true, loggedOut: true };
  }

  async listModels(githubToken?: string): Promise<CopilotModelSummary[]> {
    const checked = assertSupportedGitHubToken(githubToken);
    this.listModelsCalls.push(checked);
    return this.models;
  }

  async runAgentTurn(opts: CopilotTurnOptions): Promise<CopilotTurnResult> {
    this.runCalls.push(opts);
    if (this.onRun) return this.onRun(opts);
    return {
      text: 'OK',
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 },
      finishReason: 'stop',
    };
  }
}

test('github-copilot profile validation, encryption at rest, token clearing, and ghp_ rejection', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-copilot-profile-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const fakeRuntime = new FakeCopilotRuntime();
  const llmAgent = new LlmAgentManager({ copilotRuntime: fakeRuntime as unknown as CopilotRuntimeManager });
  const { server, baseUrl } = await listenServer(createApp(studio, { llmAgent }));
  try {
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const headers = { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrfToken };

    // 1. OAuth login mode (no baseUrl, no apiKey)
    const oauthRes = await fetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Copilot OAuth', provider: 'github-copilot', model: 'gpt-4.1' }),
    });
    assert.equal(oauthRes.status, 201);
    const oauthProfile = await oauthRes.json() as LlmProfile;
    assert.equal(oauthProfile.provider, 'github-copilot');
    assert.equal(oauthProfile.baseUrl, '');
    assert.equal(oauthProfile.keyHint, 'Copilot 로그인');

    // 2. Classic ghp_ PAT is rejected cleanly with 400
    const badPatRes = await fetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Bad PAT', provider: 'github-copilot', model: 'gpt-4.1', apiKey: 'ghp_classicUnsupportedToken123456' }),
    });
    assert.equal(badPatRes.status, 400);
    const badPatBody = await badPatRes.json() as { error: string };
    assert.match(badPatBody.error, /ghp_/);

    // 3. Direct gho_ OAuth token is accepted, masked, and encrypted at rest
    const secretGho = 'gho_secretCopilotOAuthToken987654321';
    const ghoRes = await fetch(`${baseUrl}/api/llm/profiles`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Copilot Token', provider: 'github-copilot', model: 'claude-sonnet-4.5', apiKey: secretGho }),
    });
    assert.equal(ghoRes.status, 201);
    const ghoProfile = await ghoRes.json() as LlmProfile;
    assert.equal(ghoProfile.keyHint, '••••4321');
    assert.equal(JSON.stringify(ghoProfile).includes(secretGho), false);

    store.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const sqliteBytes = readFileSync(path.join(dir, 'studio.sqlite'));
    assert.equal(sqliteBytes.includes(Buffer.from(secretGho, 'utf8')), false);

    // 4. Patching apiKey: '' clears the stored token back to OAuth mode
    const clearRes = await fetch(`${baseUrl}/api/llm/profiles/${ghoProfile.id}`, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ apiKey: '' }),
    });
    assert.equal(clearRes.status, 200);
    const cleared = await clearRes.json() as LlmProfile;
    assert.equal(cleared.keyHint, 'Copilot 로그인');
  } finally {
    await llmAgent.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Copilot auth & model HTTP endpoints enforce CSRF and resolve tokens safely', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-copilot-http-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const fakeRuntime = new FakeCopilotRuntime();
  const llmAgent = new LlmAgentManager({ copilotRuntime: fakeRuntime as unknown as CopilotRuntimeManager });
  const { server, baseUrl } = await listenServer(createApp(studio, { llmAgent }));
  try {
    // Mutating endpoints require CSRF
    assert.equal((await fetch(`${baseUrl}/api/llm/copilot/auth/start`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/llm/copilot/auth/logout`, { method: 'POST' })).status, 403);
    assert.equal((await fetch(`${baseUrl}/api/llm/copilot/models`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 403);

    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const headers = { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrfToken };

    // Status
    const status = await (await fetch(`${baseUrl}/api/llm/copilot/status`)).json() as CopilotStatusSummary;
    assert.equal(status.copilotAccountReady, true);
    assert.equal(status.login, 'octocat');

    // Device-code flow start -> poll -> cancel
    const startRes = await fetch(`${baseUrl}/api/llm/copilot/auth/start`, { method: 'POST', headers, body: '{}' });
    assert.equal(startRes.status, 201);
    const flow = await startRes.json() as CopilotAuthFlowState;
    assert.equal(flow.status, 'pending');
    assert.equal(flow.userCode, 'ABCD-1234');

    const poll = await (await fetch(`${baseUrl}/api/llm/copilot/auth/${flow.flowId}`)).json() as CopilotAuthFlowState;
    assert.equal(poll.status, 'pending');

    const cancelRes = await fetch(`${baseUrl}/api/llm/copilot/auth/${flow.flowId}/cancel`, { method: 'POST', headers, body: '{}' });
    assert.equal(cancelRes.status, 200);
    const afterCancel = await (await fetch(`${baseUrl}/api/llm/copilot/auth/${flow.flowId}`)).json() as CopilotAuthFlowState;
    assert.equal(afterCancel.status, 'cancelled');

    // Models with saved profile gho_ token
    const tokenProfile = store.addLlmProfile({
      name: 'Copilot PAT',
      provider: 'github-copilot',
      baseUrl: '',
      model: 'gpt-4.1',
      apiKey: 'gho_savedProfileToken12345',
    });
    const modelsRes = await fetch(`${baseUrl}/api/llm/copilot/models`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: tokenProfile.id }),
    });
    assert.equal(modelsRes.status, 200);
    const models = await modelsRes.json() as CopilotModelSummary[];
    assert.equal(models.length, 2);
    assert.equal(fakeRuntime.listModelsCalls.at(-1), 'gho_savedProfileToken12345');

    // Models with classic ghp_ token fails cleanly with 400
    const badModelsRes = await fetch(`${baseUrl}/api/llm/copilot/models`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ token: 'ghp_notSupported1234' }),
    });
    assert.equal(badModelsRes.status, 400);

    // Logout
    const logoutRes = await fetch(`${baseUrl}/api/llm/copilot/auth/logout`, { method: 'POST', headers, body: '{}' });
    assert.equal(logoutRes.status, 200);
    const statusAfter = await (await fetch(`${baseUrl}/api/llm/copilot/status`)).json() as CopilotStatusSummary;
    assert.equal(statusAfter.authenticated, false);
  } finally {
    await llmAgent.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Copilot models endpoint rejects non-Copilot profiles instead of sending their stored API keys', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-copilot-profile-token-leak-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const fakeRuntime = new FakeCopilotRuntime();
  const llmAgent = new LlmAgentManager({ copilotRuntime: fakeRuntime as unknown as CopilotRuntimeManager });
  const { server, baseUrl } = await listenServer(createApp(studio, { llmAgent }));
  try {
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const headers = { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrfToken };
    const openAiSecret = 'sk-openai-stored-secret-9999';
    const nonCopilot = store.addLlmProfile({
      name: 'OpenAI',
      provider: 'openai-compatible',
      baseUrl: 'https://api.openai.com/v1',
      model: 'gpt-4.1',
      apiKey: openAiSecret,
    });
    const res = await fetch(`${baseUrl}/api/llm/copilot/models`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: nonCopilot.id }),
    });
    assert.equal(res.status, 400);
    const bodyText = await res.text();
    assert.equal(bodyText.includes(openAiSecret), false);
    assert.match(bodyText, /GitHub Copilot 프로필/);
    assert.deepEqual(fakeRuntime.listModelsCalls, [], 'Non-Copilot API key must never reach the Copilot runtime');
  } finally {
    await llmAgent.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Copilot plaintext consent endpoint enforces CSRF, explicit boolean input, and flow state', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-copilot-consent-http-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const fakeRuntime = new FakeCopilotRuntime();
  fakeRuntime.flows.set('flow-consent-1', { flowId: 'flow-consent-1', status: 'consent-required' });
  fakeRuntime.flows.set('flow-consent-2', { flowId: 'flow-consent-2', status: 'consent-required' });
  fakeRuntime.flows.set('flow-pending-1', { flowId: 'flow-pending-1', status: 'pending' });
  const llmAgent = new LlmAgentManager({ copilotRuntime: fakeRuntime as unknown as CopilotRuntimeManager });
  const { server, baseUrl } = await listenServer(createApp(studio, { llmAgent }));
  try {
    const noCsrf = await fetch(`${baseUrl}/api/llm/copilot/auth/flow-consent-1/consent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowPlaintext: true }),
    });
    assert.equal(noCsrf.status, 403);

    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const headers = { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrfToken };

    for (const badBody of [{}, { allowPlaintext: 'yes' }, { allowPlaintext: true, extra: 1 }]) {
      const bad = await fetch(`${baseUrl}/api/llm/copilot/auth/flow-consent-1/consent`, {
        method: 'POST',
        headers,
        body: JSON.stringify(badBody),
      });
      assert.equal(bad.status, 400);
    }

    const missing = await fetch(`${baseUrl}/api/llm/copilot/auth/no-such-flow/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ allowPlaintext: true }),
    });
    assert.equal(missing.status, 404);

    const wrongState = await fetch(`${baseUrl}/api/llm/copilot/auth/flow-pending-1/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ allowPlaintext: true }),
    });
    assert.equal(wrongState.status, 409);

    const allowRes = await fetch(`${baseUrl}/api/llm/copilot/auth/flow-consent-1/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ allowPlaintext: true }),
    });
    assert.equal(allowRes.status, 200);
    assert.equal(((await allowRes.json()) as CopilotAuthFlowState).status, 'pending');

    const declineRes = await fetch(`${baseUrl}/api/llm/copilot/auth/flow-consent-2/consent`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ allowPlaintext: false }),
    });
    assert.equal(declineRes.status, 200);
    assert.equal(((await declineRes.json()) as CopilotAuthFlowState).status, 'cancelled');
    assert.deepEqual(fakeRuntime.consentCalls, [
      { flowId: 'flow-consent-1', allowPlaintext: true },
      { flowId: 'flow-consent-2', allowPlaintext: false },
    ]);
  } finally {
    await llmAgent.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Copilot runtime pauses for explicit plaintext consent instead of auto-approving storage', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-copilot-consent-runtime-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const runtime = new CopilotRuntimeManager(dir);
  const advanceCalls: Array<{ flowId: string; allowPlaintext?: boolean }> = [];
  const cancelCalls: string[] = [];
  const steps: Array<Record<string, unknown>> = [
    { kind: 'plaintext-consent-required' },
    {
      kind: 'completed',
      account: { accountId: 'acc-1', login: 'octocat', host: 'https://github.com' },
    },
  ];
  let flowCounter = 0;
  const fakeClient = {
    async start() {},
    async stop() {},
    rpc: {
      account: {
        authenticate: {
          async begin() {
            flowCounter++;
            return { flowId: `flow-${flowCounter}` };
          },
          async advance(params: { flowId: string; allowPlaintext?: boolean }) {
            advanceCalls.push(params);
            return steps.shift() ?? { kind: 'failed', reason: 'other', message: 'unexpected step' };
          },
          async cancel(params: { flowId: string }) {
            cancelCalls.push(params.flowId);
            return true;
          },
        },
      },
    },
  };
  (runtime as unknown as { ensureClient: () => Promise<unknown> }).ensureClient = async () => fakeClient;

  const first = await runtime.startDeviceAuth();
  assert.equal(first.status, 'consent-required');
  assert.equal(advanceCalls.length, 1);
  assert.deepEqual(advanceCalls[0], { flowId: 'flow-1' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(advanceCalls.length, 1, 'plaintext consent must not be auto-approved in the background');

  const pending = await runtime.respondPlaintextConsent('flow-1', true);
  assert.equal(pending.status, 'pending');
  for (let attempt = 0; attempt < 100 && runtime.getAuthFlow('flow-1')?.status !== 'completed'; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(runtime.getAuthFlow('flow-1')?.status, 'completed');
  assert.equal(advanceCalls.length, 2);
  assert.deepEqual(advanceCalls[1], { flowId: 'flow-1', allowPlaintext: true });

  // A later plaintext-consent-required step (e.g. after open-url) also pauses, and declining cancels the flow.
  steps.push({ kind: 'plaintext-consent-required' });
  const second = await runtime.startDeviceAuth();
  assert.equal(second.status, 'consent-required');
  const declined = await runtime.respondPlaintextConsent('flow-2', false);
  assert.equal(declined.status, 'cancelled');
  assert.deepEqual(cancelCalls, ['flow-2']);
  assert.equal(advanceCalls.filter(call => call.allowPlaintext === true).length, 1);

  await assert.rejects(() => runtime.respondPlaintextConsent('flow-1', true), /평문/);
  await runtime.close();
});

test('built-in AI agent executes test, chat tool calls, follow-up turns, and folder runs via github-copilot runtime', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-copilot-agent-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const fakeRuntime = new FakeCopilotRuntime();
  const llmAgent = new LlmAgentManager({ copilotRuntime: fakeRuntime as unknown as CopilotRuntimeManager });
  const { server, baseUrl } = await listenServer(createApp(studio, { llmAgent }));
  try {
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const headers = { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrfToken };

    const profile = store.addLlmProfile({
      name: 'Copilot Main',
      provider: 'github-copilot',
      baseUrl: '',
      model: 'gpt-4.1',
      apiKey: '',
    });

    // 1. Connectivity test
    const testRes = await fetch(`${baseUrl}/api/llm/profiles/${profile.id}/test`, { method: 'POST', headers, body: '{}' });
    assert.equal(testRes.status, 200);
    const testBody = await testRes.json() as { ok: boolean; reply: string; usage: { totalTokens: number } };
    assert.equal(testBody.ok, true);
    assert.equal(testBody.reply, 'OK');
    assert.equal(testBody.usage.totalTokens, 15);
    assert.deepEqual(fakeRuntime.runCalls.at(-1)?.tools, []);

    // 2. Chat mode with real studio tool execution (create_folder)
    fakeRuntime.onRun = async (opts) => {
      const toolNames = opts.tools.map(t => t.name);
      assert.ok(toolNames.includes('create_folder'));
      assert.ok(toolNames.includes('list_characters'));
      assert.equal(toolNames.some(n => /bash|shell|exec|read_file|write_file/i.test(n)), false);

      const createFolder = opts.tools.find(t => t.name === 'create_folder')!;
      opts.onToolStart?.('create_folder');
      const res = await createFolder.execute({ name: '코파일럿 폴더' });
      opts.onToolEnd?.('create_folder', res.ok);
      assert.equal(res.ok, true);

      return {
        text: '새 폴더 ‘코파일럿 폴더’를 만들었어요!',
        usage: { inputTokens: 120, outputTokens: 40, totalTokens: 160 },
        finishReason: 'stop',
      };
    };

    const startChatRes = await fetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: profile.id, mode: 'chat', instruction: '코파일럿 폴더 하나 만들어줘' }),
    });
    assert.equal(startChatRes.status, 201);
    const startedChat = await startChatRes.json() as LlmRunState;
    const finishedChat = await waitForRunDone(baseUrl, startedChat.id);
    assert.equal(finishedChat.status, 'completed');
    assert.equal(finishedChat.usage.totalTokens, 160);
    assert.ok(finishedChat.steps.some(s => s.kind === 'tool_call' && s.tool === 'create_folder'));
    assert.ok(finishedChat.steps.some(s => s.kind === 'tool_result' && s.tool === 'create_folder'));
    assert.equal(studio.listFolders().some(f => f.name === '코파일럿 폴더'), true);

    // 3. Follow-up message carries prior chat context
    fakeRuntime.onRun = async (opts) => {
      assert.match(opts.prompt, /코파일럿 폴더 하나 만들어줘/);
      assert.match(opts.prompt, /새 폴더 ‘코파일럿 폴더’를 만들었어요!/);
      assert.match(opts.prompt, /후속 질문 테스트/);
      return {
        text: '후속 답변 완료!',
        usage: { inputTokens: 200, outputTokens: 30, totalTokens: 230 },
        finishReason: 'stop',
      };
    };

    const followRes = await fetch(`${baseUrl}/api/llm/runs/${finishedChat.id}/message`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ message: '후속 질문 테스트', profileId: profile.id }),
    });
    assert.equal(followRes.status, 200);
    const finishedFollow = await waitForRunDone(baseUrl, finishedChat.id);
    assert.equal(finishedFollow.status, 'completed');
    assert.equal(finishedFollow.messages?.length, 4);
    assert.equal(finishedFollow.usage.totalTokens, 390);

    // 4. Folder batch mode
    const proj = studio.createProject({ name: 'Copilot Batch Char', includeDefaultPresets: false });
    fakeRuntime.onRun = async (opts) => {
      assert.match(opts.prompt, /Copilot Batch Char/);
      return {
        text: '배치 처리 완료',
        usage: { inputTokens: 80, outputTokens: 20, totalTokens: 100 },
        finishReason: 'stop',
      };
    };

    const batchRes = await fetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ profileId: profile.id, mode: 'folder', projectIds: [proj.id], instruction: '검수해 줘' }),
    });
    assert.equal(batchRes.status, 201);
    const finishedBatch = await waitForRunDone(baseUrl, ((await batchRes.json()) as LlmRunState).id);
    assert.equal(finishedBatch.status, 'completed');
    assert.equal(finishedBatch.completedProjects, 1);
    assert.equal(finishedBatch.failedProjects, 0);
  } finally {
    await llmAgent.close();
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
