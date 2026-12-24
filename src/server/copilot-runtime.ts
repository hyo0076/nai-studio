import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { CopilotClient, defineTool, RuntimeConnection } from '@microsoft/copilot-sdk';
import type { LlmReasoningEffort, LlmServiceTier } from '../shared/types.js';

export interface CopilotAccountSummary {
  accountId: string;
  login: string;
  host: string;
  kind: string;
  authSource?: string;
  supportsInference: boolean;
  active: boolean;
}

export interface CopilotStatusSummary {
  authenticated: boolean;
  copilotAccountReady: boolean;
  login: string | null;
  authType: string | null;
  host: string | null;
  statusMessage: string | null;
  accounts: CopilotAccountSummary[];
}

export interface CopilotModelSummary {
  id: string;
  name: string;
  vendor?: string;
  supportsReasoningEffort: boolean;
  supportedServiceTiers?: string[];
}

export interface CopilotAuthFlowState {
  flowId: string;
  status: 'pending' | 'consent-required' | 'completed' | 'failed' | 'cancelled';
  userCode?: string;
  verificationUri?: string;
  expiresIn?: number;
  interval?: number;
  account?: { accountId: string; login: string; host: string };
  error?: string;
}

export interface CopilotToolSpec {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => Promise<{ ok: boolean; body: unknown }>;
}

export interface CopilotTurnOptions {
  model: string;
  githubToken?: string;
  systemPrompt: string;
  prompt: string;
  tools: CopilotToolSpec[];
  streaming?: boolean;
  reasoningEffort?: LlmReasoningEffort;
  serviceTier?: LlmServiceTier;
  signal: AbortSignal;
  timeoutMs?: number;
  onProgress?: (status: string) => void;
  onToolStart?: (toolName: string) => void;
  onToolEnd?: (toolName: string, ok: boolean, error?: string) => void;
}

export interface CopilotTurnResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; cachedTokens?: number; cacheCreationTokens?: number };
  finishReason?: string;
}

export function assertSupportedGitHubToken(token?: string): string {
  const trimmed = (token ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('ghp_')) {
    throw new Error('구형 클래식 PAT(ghp_)는 GitHub Copilot에서 지원되지 않습니다. [GitHub 로그인] 버튼을 사용하거나 gho_ / github_pat_ 토큰을 입력해 주세요.');
  }
  return trimmed;
}

function formatCopilotError(err: unknown, token?: string): string {
  let msg = err instanceof Error ? err.message : String(err || 'GitHub Copilot 요청에 실패했습니다.');
  if (token && token.length >= 6) {
    msg = msg.split(token).join('[REDACTED]');
  }
  msg = msg.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{16,})\b/g, '[REDACTED]');
  if (/unauthorized:\s*not authorized to use this Copilot feature/i.test(msg)) {
    return '현재 인증된 GitHub 계정에 Copilot 권한이 없어요. [설정 → 내장 AI API]에서 [GitHub 로그인 (공식 인증)]으로 Copilot 권한을 인증하거나, 유효한 gho_ / github_pat_ 토큰을 입력해 주세요.';
  }
  if (/unauthenticated|not authenticated|no active account|login required/i.test(msg)) {
    return 'GitHub Copilot 로그인이 필요합니다. [설정 → 내장 AI API]에서 [GitHub 로그인 (공식 인증)]을 진행하거나 gho_ / github_pat_ 토큰을 입력해 주세요.';
  }
  return msg;
}

export class CopilotRuntimeManager {
  private readonly baseDirectory: string;
  private readonly appVersion: string;
  private client: CopilotClient | null = null;
  private starting: Promise<CopilotClient> | null = null;
  private authFlows = new Map<string, CopilotAuthFlowState>();
  private preferredAccountId: string | null = null;
  private closed = false;

  constructor(dataDir: string, appVersion = '0.3.15') {
    this.baseDirectory = path.join(dataDir, 'copilot');
    this.appVersion = appVersion;
  }

  private async ensureClient(): Promise<CopilotClient> {
    if (this.closed) throw new Error('스튜디오 서버가 종료 중입니다.');
    if (this.client) return this.client;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      mkdirSync(this.baseDirectory, { recursive: true, mode: 0o700 });
      try { chmodSync(this.baseDirectory, 0o700); } catch { /* best-effort on platforms without POSIX modes */ }
      const client = new CopilotClient({
        mode: 'empty',
        runtime: RuntimeConnection.forInProcess({ baseDirectory: this.baseDirectory }),
        clientInfo: {
          applicationName: 'nyoru-studio',
          applicationVersion: this.appVersion,
        },
      });
      try {
        await client.start();
        if (this.closed) {
          await client.stop().catch(() => {});
          throw new Error('스튜디오 서버가 종료 중입니다.');
        }
        this.client = client;
        return client;
      } catch (err) {
        await client.stop().catch(() => {});
        throw err;
      } finally {
        this.starting = null;
      }
    })();
    return this.starting;
  }

  async close(): Promise<void> {
    this.closed = true;
    const active = this.client;
    this.client = null;
    for (const flow of this.authFlows.values()) {
      if (flow.status === 'pending' || flow.status === 'consent-required') flow.status = 'cancelled';
    }
    this.authFlows.clear();
    if (active) {
      await active.stop().catch(() => {});
    }
  }

  private async resolveSavedCopilotAccount(client: CopilotClient) {
    const accounts = await client.rpc.account.list().catch(() => []);
    const managed = accounts.filter(a => a.supportsInference && a.authSource !== 'gh');
    if (this.preferredAccountId) {
      const preferred = managed.find(a => a.accountId === this.preferredAccountId);
      if (preferred) return preferred;
    }
    return managed[0] ?? null;
  }

  async getStatus(): Promise<CopilotStatusSummary> {
    const client = await this.ensureClient();
    const [auth, rawAccounts, currentAuth] = await Promise.all([
      client.getAuthStatus().catch(() => ({ isAuthenticated: false, authType: undefined, host: undefined, login: undefined, statusMessage: undefined })),
      client.rpc.account.list().catch(() => []),
      client.rpc.account.getCurrentAuth().catch(() => ({ authInfo: undefined, authErrors: undefined })),
    ]);
    const currentInfo = currentAuth?.authInfo;
    const savedCopilot = (this.preferredAccountId
      ? rawAccounts.find(a => a.accountId === this.preferredAccountId && a.supportsInference && a.authSource !== 'gh')
      : undefined)
      ?? rawAccounts.find(a => a.supportsInference && a.authSource !== 'gh')
      ?? null;
    const activeId = savedCopilot?.accountId ?? null;
    const accounts: CopilotAccountSummary[] = rawAccounts.map(acc => ({
      accountId: acc.accountId,
      login: acc.login,
      host: acc.host,
      kind: acc.kind,
      authSource: acc.authSource,
      supportsInference: Boolean(acc.supportsInference),
      active: activeId === acc.accountId
        || (!activeId && Boolean(currentInfo?.login && currentInfo.login === acc.login && currentInfo.host === acc.host)),
    }));
    const hasManagedCopilotAccount = Boolean(savedCopilot);
    const copilotAccountReady = Boolean(
      hasManagedCopilotAccount
      || (currentInfo && currentInfo.type !== 'gh-cli')
      || (auth.isAuthenticated && auth.authType !== 'gh-cli'),
    );
    return {
      authenticated: Boolean(auth.isAuthenticated || currentInfo || accounts.length > 0),
      copilotAccountReady,
      login: savedCopilot?.login ?? currentInfo?.login ?? auth.login ?? accounts[0]?.login ?? null,
      authType: savedCopilot?.authSource ?? currentInfo?.type ?? auth.authType ?? null,
      host: savedCopilot?.host ?? currentInfo?.host ?? auth.host ?? null,
      statusMessage: auth.statusMessage ?? (savedCopilot ? `${savedCopilot.login} (${savedCopilot.host})` : null),
      accounts,
    };
  }

  async startDeviceAuth(): Promise<CopilotAuthFlowState> {
    const client = await this.ensureClient();
    // Clean up old finished flows
    if (this.authFlows.size > 10) {
      for (const [k, v] of this.authFlows.entries()) {
        if (v.status !== 'pending' && v.status !== 'consent-required') this.authFlows.delete(k);
      }
    }
    const { flowId } = await client.rpc.account.authenticate.begin({
      kind: 'gitHub',
      method: 'device-code',
    });
    const firstStep = await client.rpc.account.authenticate.advance({ flowId });

    if (firstStep.kind === 'device-code') {
      const state: CopilotAuthFlowState = {
        flowId,
        status: 'pending',
        userCode: firstStep.userCode,
        verificationUri: firstStep.verificationUri,
        expiresIn: firstStep.expiresIn,
        interval: firstStep.interval,
      };
      this.authFlows.set(flowId, state);
      void this.advanceFlowInBackground(client, flowId);
      return { ...state };
    }

    if (firstStep.kind === 'completed') {
      this.preferredAccountId = firstStep.account.accountId;
      const state: CopilotAuthFlowState = {
        flowId,
        status: 'completed',
        account: {
          accountId: firstStep.account.accountId,
          login: firstStep.account.login,
          host: firstStep.account.host,
        },
      };
      this.authFlows.set(flowId, state);
      return { ...state };
    }

    if (firstStep.kind === 'failed') {
      throw new Error(firstStep.message || 'GitHub 로그인을 시작하지 못했습니다.');
    }

    // Do not auto-approve plaintext credential persistence: pause and require explicit user consent.
    if (firstStep.kind === 'plaintext-consent-required') {
      const state: CopilotAuthFlowState = { flowId, status: 'consent-required' };
      this.authFlows.set(flowId, state);
      return { ...state };
    }

    // Fallback for open-url
    const state: CopilotAuthFlowState = {
      flowId,
      status: 'pending',
      ...(firstStep.kind === 'open-url' ? { verificationUri: firstStep.url } : {}),
    };
    this.authFlows.set(flowId, state);
    void this.advanceFlowInBackground(client, flowId);
    return { ...state };
  }

  async respondPlaintextConsent(flowId: string, allowPlaintext: boolean): Promise<CopilotAuthFlowState> {
    const state = this.authFlows.get(flowId);
    if (!state || state.status !== 'consent-required') {
      throw new Error('평문 자격 증명 저장 동의를 요청하는 GitHub 인증 세션이 아닙니다.');
    }
    const client = await this.ensureClient();
    if (!allowPlaintext) {
      state.status = 'cancelled';
      await client.rpc.account.authenticate.cancel({ flowId }).catch(() => {});
      return { ...state };
    }
    state.status = 'pending';
    state.error = undefined;
    void this.advanceFlowInBackground(client, flowId, true);
    return { ...state };
  }

  private async advanceFlowInBackground(client: CopilotClient, flowId: string, allowPlaintextInitial = false): Promise<void> {
    let allowPlaintext = allowPlaintextInitial;
    try {
      for (let guard = 0; guard < 8; guard++) {
        const cur = this.authFlows.get(flowId);
        if (!cur || cur.status !== 'pending' || this.closed) return;
        const step = await client.rpc.account.authenticate.advance(
          allowPlaintext ? { flowId, allowPlaintext: true } : { flowId },
        );
        allowPlaintext = false;
        const latest = this.authFlows.get(flowId);
        if (!latest || latest.status !== 'pending') return;

        if (step.kind === 'plaintext-consent-required') {
          latest.status = 'consent-required';
          return;
        }
        if (step.kind === 'device-code') {
          latest.userCode = step.userCode;
          latest.verificationUri = step.verificationUri;
          latest.expiresIn = step.expiresIn;
          latest.interval = step.interval;
          continue;
        }
        if (step.kind === 'open-url') {
          latest.verificationUri = step.url;
          continue;
        }
        if (step.kind === 'completed') {
          this.preferredAccountId = step.account.accountId;
          latest.status = 'completed';
          latest.account = {
            accountId: step.account.accountId,
            login: step.account.login,
            host: step.account.host,
          };
          return;
        }
        if (step.kind === 'failed') {
          latest.status = step.reason === 'cancelled' ? 'cancelled' : 'failed';
          latest.error = step.message || 'GitHub 로그인에 실패했습니다.';
          return;
        }
      }
    } catch (err) {
      const latest = this.authFlows.get(flowId);
      if (latest && latest.status === 'pending') {
        latest.status = 'failed';
        latest.error = formatCopilotError(err);
      }
    }
  }

  getAuthFlow(flowId: string): CopilotAuthFlowState | null {
    const state = this.authFlows.get(flowId);
    return state ? { ...state } : null;
  }

  async cancelAuthFlow(flowId: string): Promise<{ ok: true }> {
    const state = this.authFlows.get(flowId);
    if (state && (state.status === 'pending' || state.status === 'consent-required')) {
      state.status = 'cancelled';
    }
    if (this.client) {
      await this.client.rpc.account.authenticate.cancel({ flowId }).catch(() => {});
    }
    return { ok: true };
  }

  async logout(): Promise<{ ok: true; loggedOut: boolean }> {
    const client = await this.ensureClient();
    this.preferredAccountId = null;
    let loggedOut = false;
    try {
      loggedOut = Boolean(await client.rpc.account.logoutCurrent());
    } catch { /* fallback below */ }
    const accounts = await client.rpc.account.list().catch(() => []);
    for (const acc of accounts) {
      if (acc.authSource !== 'gh') {
        await client.rpc.account.logout({ accountId: acc.accountId }).catch(() => {});
        loggedOut = true;
      }
    }
    return { ok: true, loggedOut };
  }

  async listModels(githubToken?: string): Promise<CopilotModelSummary[]> {
    const trimmed = assertSupportedGitHubToken(githubToken);
    const client = await this.ensureClient();
    try {
      let selectionId: string | undefined;
      if (!trimmed) {
        const [savedAccount, allUsers] = await Promise.all([
          this.resolveSavedCopilotAccount(client),
          client.rpc.account.getAllUsers().catch(() => []),
        ]);
        const matched = (savedAccount
          ? allUsers.find(u => u.authInfo.type === 'user' && u.authInfo.login === savedAccount.login && u.selectionId)
          : undefined)
          ?? allUsers.find(u => u.authInfo.type === 'user' && u.selectionId);
        selectionId = matched?.selectionId;
      }
      const res = await client.rpc.models.list(
        trimmed ? { gitHubToken: trimmed } : (selectionId ? { selectionId } : {}),
      );
      return (res.models ?? []).map(m => {
        const caps = m.capabilities as { supports?: { reasoningEffort?: boolean } } | undefined;
        const tiers = (m as { supportedServiceTiers?: string[] }).supportedServiceTiers;
        return {
          id: m.id,
          name: m.name || m.id,
          vendor: (m as { vendor?: string }).vendor,
          supportsReasoningEffort: Boolean(caps?.supports?.reasoningEffort),
          ...(Array.isArray(tiers) && tiers.length ? { supportedServiceTiers: tiers } : {}),
        };
      });
    } catch (err) {
      throw new Error(formatCopilotError(err, trimmed));
    }
  }

  async runAgentTurn(opts: CopilotTurnOptions): Promise<CopilotTurnResult> {
    const trimmedToken = assertSupportedGitHubToken(opts.githubToken);
    if (opts.signal.aborted) throw new Error('작업이 중단되었습니다.');

    const client = await this.ensureClient();
    const useStreaming = opts.streaming !== false;
    const sdkTools = opts.tools.map(t => defineTool(t.name, {
      description: t.description,
      parameters: t.parameters,
      skipPermission: true,
      handler: async (rawArgs) => {
        if (opts.signal.aborted) {
          return {
            textResultForLlm: JSON.stringify({ error: '작업이 중단되었습니다.' }),
            resultType: 'failure' as const,
            error: 'aborted',
            skipLargeOutputProcessing: true,
          };
        }
        const argsObj = rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)
          ? rawArgs as Record<string, unknown>
          : {};
        opts.onToolStart?.(t.name);
        opts.onProgress?.(`도구 실행 중: ${t.name}`);
        const res = await t.execute(argsObj);
        const errText = res.ok ? undefined : String((res.body as { error?: string })?.error ?? '');
        opts.onToolEnd?.(t.name, res.ok, errText);
        return {
          textResultForLlm: JSON.stringify(res.body),
          resultType: res.ok ? ('success' as const) : ('failure' as const),
          skipLargeOutputProcessing: true,
          ...(res.ok ? {} : { error: errText || 'Tool execution failed' }),
        };
      },
    }));

    const reasoningEffort = opts.reasoningEffort && opts.reasoningEffort !== 'default' && opts.reasoningEffort !== 'none'
      ? opts.reasoningEffort
      : undefined;

    let session: Awaited<ReturnType<CopilotClient['createSession']>> | null = null;
    try {
      opts.onProgress?.('GitHub Copilot 세션 연결 중…');
      const savedAccount = !trimmedToken ? await this.resolveSavedCopilotAccount(client) : null;
      session = await client.createSession({
        model: opts.model,
        clientName: 'nyoru-studio',
        systemMessage: { mode: 'replace', content: opts.systemPrompt },
        tools: {
          definitions: sdkTools,
          // Strict whitelist: expose ONLY Nyoru Studio tools; block all built-in shell/filesystem tools.
          availableTools: opts.tools.map(t => t.name),
        },
        permissions: {
          onRequest: (req) => ({
            kind: req.kind === 'custom-tool' ? 'approved' : 'denied-interactively-by-user',
          }),
        },
        github: {
          ...(trimmedToken ? { token: trimmedToken } : {}),
          interactiveUser: true,
        },
        inference: {
          ...(reasoningEffort ? { reasoningEffort } : {}),
          ...(opts.serviceTier === 'flex' ? { serviceTier: { tier: 'flex', fallbackTier: 'default' } } : {}),
        },
        events: {
          streaming: useStreaming,
          includeSubAgentStreamingEvents: false,
        },
        state: {
          infiniteSessions: { enabled: false },
          skipEmbeddingRetrieval: true,
        },
      });
      if (!trimmedToken && savedAccount) {
        await session.rpc.account.setActive({ accountId: savedAccount.accountId });
      }
    } catch (err) {
      if (session) {
        const sid = session.sessionId;
        await session.disconnect().catch(() => {});
        await client.deleteSession(sid).catch(() => {});
      }
      throw new Error(formatCopilotError(err, trimmedToken));
    }

    const usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, cacheCreationTokens: 0 };
    let streamedChars = 0;
    let reasoningChars = 0;
    let lastProgressAt = 0;
    let lastMessageText = '';
    let streamedText = '';
    let sessionError: string | null = null;
    let finishReason: string | undefined;

    const emitProgress = (label: string, force = false) => {
      if (!opts.onProgress) return;
      const nowMs = Date.now();
      if (!force && nowMs - lastProgressAt < 350) return;
      lastProgressAt = nowMs;
      opts.onProgress(label);
    };

    const unsubscribe = session.on(event => {
      if (event.type === 'assistant.reasoning_delta') {
        reasoningChars += event.data.deltaContent.length;
        emitProgress(`추론 중 (${reasoningChars.toLocaleString()}자)…`);
      } else if (event.type === 'assistant.message_delta') {
        streamedText += event.data.deltaContent;
        streamedChars += event.data.deltaContent.length;
        emitProgress(`응답 작성 중 (${streamedChars.toLocaleString()}자)…`);
      } else if (event.type === 'assistant.message') {
        if (event.data.content?.trim()) {
          lastMessageText = event.data.content.trim();
        }
      } else if (event.type === 'assistant.usage') {
        const inp = Number(event.data.inputTokens ?? 0);
        const out = Number(event.data.outputTokens ?? 0);
        const cacheRead = Number(event.data.cacheReadTokens ?? 0);
        const cacheWrite = Number(event.data.cacheWriteTokens ?? 0);
        usage.inputTokens += inp;
        usage.outputTokens += out;
        usage.totalTokens += inp + out;
        usage.cachedTokens += cacheRead;
        usage.cacheCreationTokens += cacheWrite;
        if (event.data.finishReason) finishReason = event.data.finishReason;
      } else if (event.type === 'session.error') {
        sessionError = event.data.message || event.data.errorType || 'GitHub Copilot 오류';
      }
    });

    const onAbort = () => {
      void session?.abort().catch(() => {});
    };
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener('abort', onAbort, { once: true });

    try {
      emitProgress(useStreaming ? 'GitHub Copilot 응답 대기 중… (스트리밍)' : 'GitHub Copilot 응답 대기 중…', true);
      const resultEvent = await session.sendAndWait({ prompt: opts.prompt }, opts.timeoutMs ?? 600_000);
      if (opts.signal.aborted) throw new Error('작업이 중단되었습니다.');
      const finalText = resultEvent?.data.content?.trim() || lastMessageText || streamedText.trim();
      if (!finalText && sessionError) {
        throw new Error(formatCopilotError(sessionError, trimmedToken));
      }
      return { text: finalText, usage, finishReason };
    } catch (err) {
      if (opts.signal.aborted) throw new Error('작업이 중단되었습니다.');
      throw new Error(formatCopilotError(sessionError || err, trimmedToken));
    } finally {
      opts.signal.removeEventListener('abort', onAbort);
      unsubscribe();
      const sid = session.sessionId;
      await session.disconnect().catch(() => {});
      await client.deleteSession(sid).catch(() => {});
    }
  }
}
