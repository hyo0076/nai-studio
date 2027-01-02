import { z } from 'zod';
import { CopilotRuntimeManager, type CopilotAuthFlowState, type CopilotModelSummary, type CopilotStatusSummary, type CopilotToolSpec } from './copilot-runtime.js';
import type { LlmProfile, LlmProviderKind, LlmRunState, LlmRunStep, Project } from '../shared/types.js';
import { Studio, StudioError } from './studio.js';
import { id, now } from './store.js';
import { resolveFolderPoseGuardMode } from './pose-policy.js';
import { renderRisuPresetMessages, type RisuStructuredMessage } from './risup.js';
import {
  assertSafeLlmBaseUrl,
  BLOCKED_LLM_METADATA_HOSTS,
  callProviderTurn,
  cleanGeminiSchema,
  DEFAULT_RETRY_DELAYS_MS,
  fetchProvider,
  getVertexAccessToken,
  isGeminiFamily,
  isRetryableProviderError,
  makeGeminiFunctionResponse,
  resolveVertexEndpoint,
  sanitizeMessage,
  sleepAbortable,
  validateLlmBaseUrlError,
  validateServiceAccountJsonText,
  type ProviderTurnResult,
  type ToolDef,
  type TurnTuningOptions,
} from './llm-providers.js';
import {
  buildAgentTools,
  buildCompactBriefForAgent,
  buildDynamicChatContextNote,
  buildStaticChatSystemPrompt,
  buildSubagentSystemPrompt,
  createAgentTurnContext,
  executeAgentTool,
  type AgentToolExecutionResult,
  type AgentTurnContext,
} from './llm-tools.js';
import { mcpFolderId } from './mcp-schema.js';
import { delegateSubagentSchema } from './validation.js';

export {
  assertSafeLlmBaseUrl,
  BLOCKED_LLM_METADATA_HOSTS,
  cleanGeminiSchema,
  fetchProvider,
  getVertexAccessToken,
  resolveVertexEndpoint,
  validateLlmBaseUrlError,
  validateServiceAccountJsonText,
};

const serviceTierSchema = z.enum(['auto', 'flex']);
const vertexAuthModeSchema = z.enum(['api-key', 'service-account']);
const reasoningEffortSchema = z.enum(['default', 'none', 'low', 'medium', 'high']);
const geminiSafetyThresholdSchema = z.enum(['default', 'BLOCK_MEDIUM_AND_ABOVE', 'BLOCK_ONLY_HIGH', 'BLOCK_NONE', 'OFF']);
const temperatureSchema = z.number().min(0).max(2).nullable();
const topPSchema = z.number().min(0).max(1).nullable();
const maxTokensSchema = z.number().int().min(256).max(65536).nullable();
const penaltySchema = z.number().min(-2).max(2).nullable();

export const llmProfileCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  provider: z.enum(['openai-compatible', 'gemini', 'vertex', 'anthropic', 'github-copilot']),
  baseUrl: z.string().trim().max(500).default(''),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().max(16384).default(''),
  vertexAuthMode: vertexAuthModeSchema.optional(),
  vertexProjectId: z.string().trim().max(160).optional(),
  vertexLocation: z.string().trim().max(64).optional(),
  maxTurns: z.number().int().min(1).max(20).optional(),
  serviceTier: serviceTierSchema.optional(),
  temperature: temperatureSchema.optional(),
  topP: topPSchema.optional(),
  maxTokens: maxTokensSchema.optional(),
  frequencyPenalty: penaltySchema.optional(),
  presencePenalty: penaltySchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  geminiSafetyThreshold: geminiSafetyThresholdSchema.optional(),
  streaming: z.boolean().optional(),
  isDefault: z.boolean().optional(),
}).strict().superRefine((val, ctx) => {
  if (val.provider !== 'vertex' && val.provider !== 'github-copilot') {
    const err = validateLlmBaseUrlError(val.baseUrl);
    if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseUrl'], message: err });
  } else if (val.provider === 'vertex' && val.baseUrl) {
    const err = validateLlmBaseUrlError(val.baseUrl);
    if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseUrl'], message: err });
  }
  if (val.provider === 'github-copilot' && val.apiKey.trim().startsWith('ghp_')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['apiKey'], message: '구형 클래식 PAT(ghp_)는 GitHub Copilot에서 지원되지 않습니다. [GitHub 로그인]을 사용하거나 gho_ / github_pat_ 토큰을 입력해 주세요.' });
  }
  if (val.provider === 'vertex') {
    const trimmedKey = val.apiKey.trim();
    const isJsonMode = val.vertexAuthMode === 'service-account' || trimmedKey.startsWith('{');
    if (isJsonMode) {
      try {
        const sa = validateServiceAccountJsonText(trimmedKey);
        if (!val.vertexProjectId?.trim() && !sa.project_id) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['vertexProjectId'], message: 'JSON에 project_id가 없어 GCP 프로젝트 ID를 직접 입력해 주세요.' });
        }
      } catch (err) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['apiKey'], message: err instanceof Error ? err.message : '올바른 Vertex JSON을 입력해 주세요.' });
      }
    }
  }
});

export const llmProfilePatchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  provider: z.enum(['openai-compatible', 'gemini', 'vertex', 'anthropic', 'github-copilot']).optional(),
  baseUrl: z.string().trim().max(500).optional(),
  model: z.string().trim().min(1).max(200).optional(),
  apiKey: z.string().max(16384).optional(),
  vertexAuthMode: vertexAuthModeSchema.optional(),
  vertexProjectId: z.string().trim().max(160).optional(),
  vertexLocation: z.string().trim().max(64).optional(),
  maxTurns: z.number().int().min(1).max(20).optional(),
  serviceTier: serviceTierSchema.optional(),
  temperature: temperatureSchema.optional(),
  topP: topPSchema.optional(),
  maxTokens: maxTokensSchema.optional(),
  frequencyPenalty: penaltySchema.optional(),
  presencePenalty: penaltySchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  geminiSafetyThreshold: geminiSafetyThresholdSchema.optional(),
  streaming: z.boolean().optional(),
  isDefault: z.boolean().optional(),
}).strict().superRefine((val, ctx) => {
  if (val.baseUrl !== undefined && val.baseUrl !== '') {
    const err = validateLlmBaseUrlError(val.baseUrl);
    if (err) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseUrl'], message: err });
  }
  if (val.apiKey !== undefined && val.apiKey.trim().startsWith('{')) {
    try {
      validateServiceAccountJsonText(val.apiKey.trim());
    } catch (err) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['apiKey'], message: err instanceof Error ? err.message : '올바른 Vertex JSON을 입력해 주세요.' });
    }
  }
  if (val.provider === 'github-copilot' && val.apiKey !== undefined && val.apiKey.trim().startsWith('ghp_')) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['apiKey'], message: '구형 클래식 PAT(ghp_)는 GitHub Copilot에서 지원되지 않습니다. [GitHub 로그인]을 사용하거나 gho_ / github_pat_ 토큰을 입력해 주세요.' });
  }
});

export const llmRunStartSchema = z.object({
  profileId: z.string().trim().min(1).max(160).optional(),
  mode: z.enum(['chat', 'single', 'folder']),
  projectId: z.string().trim().min(1).max(160).optional(),
  folderId: z.string().nullable().optional(),
  projectIds: z.array(z.string().trim().min(1).max(160)).min(1).max(200).optional(),
  instruction: z.string().trim().min(1).max(10000),
  allowQueueGeneration: z.boolean().optional(),
  concurrency: z.number().int().min(1).max(4).optional(),
  serviceTier: serviceTierSchema.optional(),
  temperature: temperatureSchema.optional(),
  topP: topPSchema.optional(),
  maxTokens: maxTokensSchema.optional(),
  frequencyPenalty: penaltySchema.optional(),
  presencePenalty: penaltySchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  geminiSafetyThreshold: geminiSafetyThresholdSchema.optional(),
  streaming: z.boolean().optional(),
}).strict();

export const llmRunMessageSchema = z.object({
  message: z.string().trim().min(1).max(10000),
  profileId: z.string().trim().min(1).max(160).optional(),
  projectId: z.string().trim().min(1).max(160).nullable().optional(),
  folderId: z.string().nullable().optional(),
  allowQueueGeneration: z.boolean().optional(),
  serviceTier: serviceTierSchema.optional(),
  temperature: temperatureSchema.optional(),
  topP: topPSchema.optional(),
  maxTokens: maxTokensSchema.optional(),
  frequencyPenalty: penaltySchema.optional(),
  presencePenalty: penaltySchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  geminiSafetyThreshold: geminiSafetyThresholdSchema.optional(),
  streaming: z.boolean().optional(),
}).strict();

export const llmRunUndoSchema = z.object({
  messageIndex: z.number().int().min(0).optional(),
}).strict();

function extractTuning(profile: LlmProfile): TurnTuningOptions {
  return {
    vertexAuthMode: profile.vertexAuthMode,
    vertexProjectId: profile.vertexProjectId,
    vertexLocation: profile.vertexLocation,
    serviceTier: profile.serviceTier,
    temperature: profile.temperature,
    topP: profile.topP,
    maxTokens: profile.maxTokens,
    frequencyPenalty: profile.frequencyPenalty,
    presencePenalty: profile.presencePenalty,
    reasoningEffort: profile.reasoningEffort,
    geminiSafetyThreshold: profile.geminiSafetyThreshold,
    streaming: profile.streaming,
  };
}

function addUsage(
  target: LlmRunState['usage'],
  delta: { inputTokens: number; outputTokens: number; totalTokens: number; cachedTokens?: number; cacheCreationTokens?: number },
) {
  target.inputTokens += delta.inputTokens;
  target.outputTokens += delta.outputTokens;
  target.totalTokens += delta.totalTokens;
  if (delta.cachedTokens) target.cachedTokens = (target.cachedTokens ?? 0) + delta.cachedTokens;
  if (delta.cacheCreationTokens) target.cacheCreationTokens = (target.cacheCreationTokens ?? 0) + delta.cacheCreationTokens;
}

function buildStructuredMessagesWithRisu(
  provider: LlmProviderKind,
  studio: Studio,
  baseSystemPrompt: string,
  conversation: Array<{ role: 'user' | 'assistant'; content: string }>,
): { systemPrompt: string; messages: unknown[]; afterChatMessages: RisuStructuredMessage[] } {
  const activeRisu = studio.store.getActiveRisuPreset(Boolean(studio.store.settings.allowMcpAgentCall));
  const risu = activeRisu ? renderRisuPresetMessages(activeRisu) : null;
  const before: RisuStructuredMessage[] = risu ? [...risu.beforeChat] : [];
  const afterChatMessages: RisuStructuredMessage[] = risu ? [...risu.afterChat] : [];

  const leadingSystems: string[] = [];
  if (provider !== 'openai-compatible') {
    while (before.length > 0 && before[0]!.role === 'system') {
      leadingSystems.push(before.shift()!.content);
    }
  }
  const systemPrompt = leadingSystems.length
    ? `${leadingSystems.join('\n\n')}\n\n---\n\n${baseSystemPrompt}`
    : baseSystemPrompt;

  const combined: RisuStructuredMessage[] = [
    ...before,
    ...conversation.map(m => ({ role: m.role, content: m.content })),
  ];

  if (provider === 'openai-compatible') {
    return {
      systemPrompt,
      messages: combined.map(m => ({ role: m.role, content: m.content })),
      afterChatMessages,
    };
  }

  const mapped: Array<{ role: 'user' | 'assistant'; content: string }> = [];
  for (const item of combined) {
    const role: 'user' | 'assistant' = item.role === 'assistant' ? 'assistant' : 'user';
    const prev = mapped[mapped.length - 1];
    if (prev && prev.role === role) {
      prev.content = `${prev.content}\n\n${item.content}`;
    } else {
      mapped.push({ role, content: item.content });
    }
  }
  if (mapped.length > 0 && mapped[0]!.role !== 'user') {
    mapped.unshift({ role: 'user', content: 'Continue.' });
  }

  if (isGeminiFamily(provider)) {
    return {
      systemPrompt,
      messages: mapped.map(m => ({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.content }] })),
      afterChatMessages,
    };
  }
  return {
    systemPrompt,
    messages: mapped.map(m => ({ role: m.role, content: m.content })),
    afterChatMessages,
  };
}

function attachAfterChatForTurn(provider: LlmProviderKind, messages: unknown[], afterChatMessages: RisuStructuredMessage[]): unknown[] {
  if (!afterChatMessages.length) return messages;
  if (provider === 'openai-compatible') {
    return [...messages, ...afterChatMessages.map(m => ({ role: m.role, content: m.content }))];
  }
  const tailText = afterChatMessages.map(m => m.content).join('\n\n');
  if (isGeminiFamily(provider)) {
    const last = messages[messages.length - 1] as { role?: string; parts?: Array<Record<string, unknown>> } | undefined;
    if (last && last.role === 'user' && Array.isArray(last.parts)) {
      if (last.parts.some(p => p && typeof p === 'object' && 'functionResponse' in p)) {
        return messages;
      }
      return [...messages.slice(0, -1), { role: 'user', parts: [...last.parts, { text: tailText }] }];
    }
    return [...messages, { role: 'user', parts: [{ text: tailText }] }];
  }
  const last = messages[messages.length - 1] as { role?: string; content?: unknown } | undefined;
  if (last && last.role === 'user') {
    if (typeof last.content === 'string') {
      return [...messages.slice(0, -1), { role: 'user', content: `${last.content}\n\n${tailText}` }];
    }
    if (Array.isArray(last.content)) {
      return [...messages.slice(0, -1), { role: 'user', content: [...last.content, { type: 'text', text: tailText }] }];
    }
  }
  return [...messages, { role: 'user', content: tailText }];
}

function isAbnormalFinishReason(reason?: string): boolean {
  if (!reason) return false;
  return !['stop', 'end_turn', 'tool_calls', 'tool_use'].includes(reason.toLowerCase());
}

export const MAX_SUBAGENT_STRIKE_RETRIES = 1;

const SUBAGENT_READ_ONLY_TOOL_NAMES = new Set([
  'inspect_studio',
  'read_character',
  'get_design_brief',
  'list_characters',
  'list_folders',
  'list_modules',
  'read_module',
  'lookup_prompt_tags',
  'preview_compiled_prompts',
  'get_generation_settings',
  'get_queue_status',
]);

export function isSubagentPolicyBlockError(message: string): boolean {
  if (!message) return false;
  return /prohibited_content|content_filter|blocked the request|blocklist|recitation|responsible_ai|moderation|policy violation|flagged as inappropriate|harm_category|\bsafety\b|응답을 중단했습니다\s*\(사유:\s*(?:safety|prohibited_content|blocklist|recitation|content_filter)/i.test(message);
}

export function isSubagentSoftRefusal(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return /(?:죄송하지만|죄송합니다[^.!?\n]{0,40}(?:수\s*없|어렵|불가|거절|거부|지원하지)|(?:처리|작성|생성|수행|진행|제공|도와드릴|도울|지원할)\s*수\s*없습니다|(?:정책상|가이드라인상|안전\s*정책|콘텐츠\s*정책)[^.!?\n]{0,40}(?:수\s*없|불가|제한|거부|거절|차단)|(?:부적절한|노골적인|성적인)\s*(?:콘텐츠|내용|표현)[^.!?\n]{0,30}(?:수\s*없|불가|어렵|거부))|\b(?:i\s+(?:cannot|can't|am unable to|will not|won't|must decline)\s+(?:assist|help|fulfill|comply|generate|create|write|process|proceed|complete)|sorry,\s*(?:but\s*)?i\s+(?:cannot|can't)|against\s+(?:my|our)\s+(?:safety|content|usage)?\s*(?:policy|policies|guidelines)|violates?\s+(?:my|our|the|safety|content)?\s*(?:policy|policies|guidelines))\b/i.test(trimmed);
}

export function isPassiveSubagentAbortReply(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 600) return false;
  const mentionsSubagent = /보조\s*(?:모델|에이전트)|하위\s*에이전트|sub-?agent|delegate_subagent/i.test(trimmed);
  if (!mentionsSubagent) return false;
  const mentionsAbort = /거부|거절|차단|중단|파업|실패|진행할\s*수\s*없|완료하지\s*못|멈췄|refus|block|abort|halted|stopped|failed/i.test(trimmed);
  const claimsDirectCompletion = /직접\s*(?:수정|처리|반영|저장|완료)|메인\s*모델에서\s*직접/i.test(trimmed);
  return mentionsAbort && !claimsDirectCompletion;
}

function buildSubagentNextAction(strikeCount: number, writeToolCallsExecuted: number): { canRetrySubagent: boolean; retryExhausted: boolean; nextAction: string } {
  const retryExhausted = strikeCount > MAX_SUBAGENT_STRIKE_RETRIES;
  const canRetrySubagent = !retryExhausted;
  const partialNote = writeToolCallsExecuted > 0
    ? ` (참고: 중단 전 보조 모델이 이미 저장 도구 ${writeToolCallsExecuted}회를 실행했으니 중복 적용에 주의하세요.)`
    : ' (중단 전 저장된 변경은 없습니다.)';
  const nextAction = canRetrySubagent
    ? `보조 모델이 작업을 거부하거나 차단했습니다.${partialNote} 전체 작업을 중단하지 마세요! (1) 지시 범위를 더 좁히거나 표현을 간결하고 중립적인 기술 지시로 정리해 delegate_subagent에 최대 1회만 다시 지시하거나, (2) 토큰 낭비를 막기 위해 메인 모델이 직접 스튜디오 도구(patch_presets / apply_character_plan / clone_presets_from_character 등)로 남은 작업을 완료하세요.`
    : `보조 모델이 재시도에서도 작업을 거부하거나 차단했습니다(재시도 한도 ${MAX_SUBAGENT_STRIKE_RETRIES}회 초과).${partialNote} 토큰 낭비를 막기 위해 더 이상 delegate_subagent를 호출하지 말고, 메인 모델이 직접 스튜디오 도구로 남은 작업을 완료하세요.`;
  return { canRetrySubagent, retryExhausted, nextAction };
}

export class LlmAgentManager {
  private readonly runs = new Map<string, { state: LlmRunState; abort: AbortController }>();
  private readonly retryDelaysMs: readonly number[];
  private readonly sleepDetectGapMs: number;
  private readonly selfPort?: number;
  private readonly copilotRuntimes = new Map<string, CopilotRuntimeManager>();
  private readonly injectedCopilotRuntime?: CopilotRuntimeManager;

  constructor(options: { retryDelaysMs?: readonly number[]; sleepDetectGapMs?: number; selfPort?: number; copilotRuntime?: CopilotRuntimeManager } = {}) {
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.sleepDetectGapMs = options.sleepDetectGapMs ?? 15_000;
    this.selfPort = options.selfPort;
    this.injectedCopilotRuntime = options.copilotRuntime;
  }

  private getCopilotRuntime(studio: Studio): CopilotRuntimeManager {
    if (this.injectedCopilotRuntime) return this.injectedCopilotRuntime;
    const key = studio.store.dataDir;
    let runtime = this.copilotRuntimes.get(key);
    if (!runtime) {
      runtime = new CopilotRuntimeManager(key);
      this.copilotRuntimes.set(key, runtime);
    }
    return runtime;
  }

  async close(): Promise<void> {
    for (const entry of this.runs.values()) entry.abort.abort();
    const list = [...this.copilotRuntimes.values()];
    this.copilotRuntimes.clear();
    await Promise.all(list.map(r => r.close().catch(() => {})));
  }

  async copilotStatus(studio: Studio): Promise<CopilotStatusSummary> {
    return this.getCopilotRuntime(studio).getStatus();
  }

  async copilotStartAuth(studio: Studio): Promise<CopilotAuthFlowState> {
    return this.getCopilotRuntime(studio).startDeviceAuth();
  }

  copilotGetAuthFlow(studio: Studio, flowId: string): CopilotAuthFlowState {
    const flow = this.getCopilotRuntime(studio).getAuthFlow(flowId);
    if (!flow) throw new StudioError('진행 중인 GitHub 인증 세션을 찾을 수 없습니다.', 404);
    return flow;
  }

  async copilotCancelAuthFlow(studio: Studio, flowId: string): Promise<{ ok: true }> {
    return this.getCopilotRuntime(studio).cancelAuthFlow(flowId);
  }

  async copilotLogout(studio: Studio): Promise<{ ok: true; loggedOut: boolean }> {
    return this.getCopilotRuntime(studio).logout();
  }

  async copilotListModels(studio: Studio, input: { profileId?: string; token?: string } = {}): Promise<CopilotModelSummary[]> {
    let token = (input.token ?? '').trim();
    if (!token && input.profileId) {
      const profile = studio.store.getLlmProfile(input.profileId);
      if (!profile) throw new StudioError('AI API 프로필을 찾을 수 없습니다.', 404);
      token = studio.store.llmApiKey(input.profileId);
    }
    return this.getCopilotRuntime(studio).listModels(token || undefined);
  }

  private buildCopilotPromptPayload(
    studio: Studio,
    baseSystemPrompt: string,
    conversation: Array<{ role: 'user' | 'assistant'; content: string }>,
  ): { systemPrompt: string; prompt: string } {
    const activeRisu = studio.store.getActiveRisuPreset(Boolean(studio.store.settings.allowMcpAgentCall));
    const risu = activeRisu ? renderRisuPresetMessages(activeRisu) : null;
    const before = risu ? [...risu.beforeChat] : [];
    const after = risu ? [...risu.afterChat] : [];
    const systemParts: string[] = [];
    const preContextParts: string[] = [];
    for (const item of before) {
      if (item.role === 'system') systemParts.push(item.content);
      else preContextParts.push(`${item.role === 'assistant' ? 'Assistant' : 'User'}: ${item.content}`);
    }
    const systemPrompt = systemParts.length
      ? `${systemParts.join('\n\n')}\n\n---\n\n${baseSystemPrompt}`
      : baseSystemPrompt;

    const promptSections: string[] = [];
    if (preContextParts.length) {
      promptSections.push(preContextParts.join('\n\n'));
    }
    if (conversation.length <= 1) {
      promptSections.push(conversation[0]?.content ?? '');
    } else {
      const prior = conversation.slice(0, -1).map(m => `${m.role === 'user' ? '[사용자]' : '[어시스턴트]'}\n${m.content}`).join('\n\n');
      const latest = conversation[conversation.length - 1]!.content;
      promptSections.push(`[이전 대화 기록]\n${prior}\n\n[현재 사용자 지시]\n${latest}`);
    }
    if (after.length) {
      promptSections.push(after.map(m => m.content).join('\n\n'));
    }
    return { systemPrompt, prompt: promptSections.filter(Boolean).join('\n\n') };
  }

  private resolveSubagentProfile(studio: Studio): LlmProfile | null {
    const subId = studio.store.settings.subagentProfileId?.trim();
    if (!subId) return null;
    return studio.store.getLlmProfile(subId) ?? null;
  }

  private async executeMainToolCall(
    studio: Studio,
    mainState: LlmRunState,
    toolName: string,
    args: Record<string, unknown>,
    allowQueueGeneration: boolean,
    turnCtx: AgentTurnContext,
    signal: AbortSignal,
    project?: { id: string; name: string },
  ): Promise<AgentToolExecutionResult> {
    if (toolName === 'delegate_subagent') {
      return this.runSubagentTask(studio, mainState, args, turnCtx, signal, project);
    }
    return executeAgentTool(studio, toolName, args, allowQueueGeneration, turnCtx);
  }

  private async runSubagentTask(
    studio: Studio,
    mainState: LlmRunState,
    rawArgs: Record<string, unknown>,
    turnCtx: AgentTurnContext,
    signal: AbortSignal,
    project?: { id: string; name: string },
  ): Promise<AgentToolExecutionResult> {
    let subApiKey = '';
    const projMeta = project ? { projectId: project.id, projectName: project.name } : {};
    const subUsage: LlmRunState['usage'] = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, cacheCreationTokens: 0 };
    let subProfile: LlmProfile | null = null;
    let readOnly = false;
    let turns = 0;
    let toolCallsExecuted = 0;
    let writeToolCallsExecuted = 0;
    let finalSummary = '';
    let lastSubFinishReason: string | undefined;

    try {
      const spec = delegateSubagentSchema.extend({ folderId: mcpFolderId.optional() }).parse(rawArgs);
      subProfile = this.resolveSubagentProfile(studio);
      if (!subProfile) {
        return {
          ok: false,
          body: { error: '보조(경량) 하위 에이전트 프로필이 설정되지 않았거나 삭제되었습니다. [설정 → 내장 AI API]에서 보조 모델을 선택해 주세요.' },
        };
      }
      if ((subProfile.provider !== 'vertex' && subProfile.provider !== 'github-copilot') || subProfile.baseUrl.trim()) {
        assertSafeLlmBaseUrl(subProfile.baseUrl, this.selfPort);
      }
      readOnly = spec.readOnly === true;

      // Hard server-side cap: after initial strike + MAX_SUBAGENT_STRIKE_RETRIES (1) retry strike,
      // short-circuit immediately at 0 sub-agent tokens so the main model handles the rest directly.
      if (turnCtx.subagentStrikeCount > MAX_SUBAGENT_STRIKE_RETRIES) {
        const errorText = `보조 에이전트(${subProfile.name})가 이미 재시도에서도 작업을 중단·거부해 추가 위임을 생략했습니다.`;
        const { canRetrySubagent, retryExhausted, nextAction } = buildSubagentNextAction(turnCtx.subagentStrikeCount, 0);
        turnCtx.lastSubagentBlocked = {
          failureKind: 'retry_exhausted',
          subagentProfile: subProfile.name,
          subagentModel: subProfile.model,
          retryExhausted: true,
          error: errorText,
        };
        this.pushStep(mainState, {
          kind: 'info',
          ...projMeta,
          tool: 'delegate_subagent',
          summary: `보조 에이전트(${subProfile.name}) 재시도 한도 초과 — 토큰 절약을 위해 메인 모델 직접 처리로 전환`,
        });
        this.persist(studio, mainState);
        return {
          ok: false,
          body: {
            ok: false,
            subagentBlocked: true,
            failureKind: 'retry_exhausted',
            subagentProfile: subProfile.name,
            subagentModel: subProfile.model,
            readOnly,
            turns: 0,
            toolCallsExecuted: 0,
            writeToolCallsExecuted: 0,
            subagentStrikeCount: turnCtx.subagentStrikeCount,
            maxSubagentRetries: MAX_SUBAGENT_STRIKE_RETRIES,
            canRetrySubagent,
            retryExhausted,
            usage: subUsage,
            error: errorText,
            nextAction,
          },
        };
      }

      subApiKey = studio.store.llmApiKey(subProfile.id);
      // Strict isolation: NEVER allow recursion (allowSubagent: false) or Anlas spending (allowQueueGeneration: false).
      const subTools = buildAgentTools(studio, false, 'chat', { allowSubagent: false, readOnly });
      const allowedSubToolNames = new Set(subTools.map(t => t.name));
      const subSystemPrompt = buildSubagentSystemPrompt(studio, readOnly);

      const scopeLines: string[] = [];
      if (spec.folderId !== undefined) scopeLines.push(`- Target folderId: ${spec.folderId === null ? 'unfiled (null)' : spec.folderId}`);
      if (spec.projectIds?.length) scopeLines.push(`- Target projectIds (${spec.projectIds.length}): ${spec.projectIds.join(', ')}`);
      const dynamicNote = buildDynamicChatContextNote(studio, {
        folderId: spec.folderId !== undefined ? spec.folderId : mainState.folderId,
        projectId: spec.projectIds?.length === 1 ? spec.projectIds[0] : mainState.projectId,
      });
      const subUserText = [
        '[Delegated Task]',
        spec.task,
        ...(scopeLines.length ? ['\n[Scope Hints]', ...scopeLines] : []),
        `\n${dynamicNote}`,
      ].join('\n');

      const modeLabel = readOnly ? '읽기 전용' : '편집 허용';
      const retryTag = turnCtx.subagentStrikeCount > 0 ? ` · 재지시 ${turnCtx.subagentStrikeCount}/${MAX_SUBAGENT_STRIKE_RETRIES}` : '';
      mainState.liveStatus = `보조 에이전트 실행 중: ${subProfile.name} (${subProfile.model})${retryTag}…`;
      this.pushStep(mainState, {
        kind: 'info',
        ...projMeta,
        tool: 'delegate_subagent',
        summary: `보조 에이전트(${subProfile.name} · ${subProfile.model} · ${modeLabel}${retryTag}) 위임 시작`,
      });
      this.persist(studio, mainState);

      const maxSubTurns = Math.min(Math.max(subProfile.maxTurns || 20, 1), 20);

      if (subProfile.provider === 'github-copilot') {
        const copilotTools: CopilotToolSpec[] = subTools.map(t => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
          execute: async (tArgs) => {
            toolCallsExecuted++;
            if (!allowedSubToolNames.has(t.name)) {
              return { ok: false, body: { error: `보조 에이전트에서 허용되지 않는 도구입니다: ${t.name}` } };
            }
            const res = await executeAgentTool(studio, t.name, tArgs, false, turnCtx);
            if (res.ok && !SUBAGENT_READ_ONLY_TOOL_NAMES.has(t.name)) writeToolCallsExecuted++;
            return res;
          },
        }));
        const res = await this.getCopilotRuntime(studio).runAgentTurn({
          model: subProfile.model,
          githubToken: subApiKey || undefined,
          systemPrompt: subSystemPrompt,
          prompt: subUserText,
          tools: copilotTools,
          streaming: subProfile.streaming !== false,
          reasoningEffort: subProfile.reasoningEffort,
          serviceTier: subProfile.serviceTier,
          signal,
          onProgress: live => { mainState.liveStatus = `[보조:${subProfile!.name}] ${live}`; },
          onToolEnd: (tn, ok, errText) => {
            this.pushStep(mainState, {
              kind: ok ? 'tool_result' : 'error',
              ...projMeta,
              tool: tn,
              summary: ok ? `↳ [보조] ${tn} 완료` : `↳ [보조] ${tn} 오류: ${errText ?? ''}`,
            });
            this.persist(studio, mainState);
          },
        });
        turns = 1;
        lastSubFinishReason = res.finishReason;
        addUsage(subUsage, res.usage);
        finalSummary = res.text.trim();
      } else {
        const subMessages: unknown[] = isGeminiFamily(subProfile.provider)
          ? [{ role: 'user', parts: [{ text: subUserText }] }]
          : [{ role: 'user', content: subUserText }];

        for (let turn = 0; turn < maxSubTurns; turn++) {
          if (signal.aborted) throw new Error('작업이 중단되었습니다.');
          turns = turn + 1;
          const res = await this.callTurnWithSleepRetry(
            studio,
            subProfile,
            subApiKey,
            { ...(project?.id ? { id: project.id } : {}), name: `보조:${subProfile.name}` },
            subSystemPrompt,
            subMessages,
            subTools,
            mainState,
            signal,
          );
          lastSubFinishReason = res.finishReason;
          addUsage(subUsage, res.usage);
          subMessages.push(res.rawAssistantMessage);
          if (res.text.trim()) finalSummary = res.text.trim();
          if (!res.toolCalls.length) break;

          const geminiResponses: unknown[] = [];
          const anthropicResponses: unknown[] = [];
          for (const stc of res.toolCalls) {
            if (signal.aborted) throw new Error('작업이 중단되었습니다.');
            toolCallsExecuted++;
            mainState.liveStatus = `[보조:${subProfile.name}] 도구 실행 중: ${stc.name}`;
            const result = allowedSubToolNames.has(stc.name)
              ? await executeAgentTool(studio, stc.name, stc.args, false, turnCtx)
              : { ok: false, body: { error: `보조 에이전트에서 허용되지 않는 도구입니다: ${stc.name}` } };
            if (result.ok && !SUBAGENT_READ_ONLY_TOOL_NAMES.has(stc.name)) writeToolCallsExecuted++;
            const resultJson = JSON.stringify(result.body);
            this.pushStep(mainState, {
              kind: result.ok ? 'tool_result' : 'error',
              ...projMeta,
              tool: stc.name,
              summary: result.ok
                ? `↳ [보조] ${stc.name} 완료`
                : `↳ [보조] ${stc.name} 오류: ${String((result.body as { error?: string }).error ?? '')}`,
            });
            this.persist(studio, mainState);
            if (subProfile.provider === 'openai-compatible') {
              subMessages.push({ role: 'tool', tool_call_id: stc.id, content: resultJson });
            } else if (isGeminiFamily(subProfile.provider)) {
              geminiResponses.push(makeGeminiFunctionResponse(stc, result));
            } else {
              anthropicResponses.push({ type: 'tool_result', tool_use_id: stc.id, content: resultJson, ...(result.ok ? {} : { is_error: true }) });
            }
          }
          if (isGeminiFamily(subProfile.provider)) subMessages.push({ role: 'user', parts: geminiResponses });
          if (subProfile.provider === 'anthropic') subMessages.push({ role: 'user', content: anthropicResponses });
        }
      }

      // Detect abnormal finish (SAFETY / PROHIBITED_CONTENT / content_filter / etc.), soft text refusal without edits, or empty 0-tool noop.
      const noExpectedWork = readOnly ? toolCallsExecuted === 0 : writeToolCallsExecuted === 0;
      let strikeKind: 'abnormal_finish' | 'soft_refusal' | 'empty_noop' | null = null;
      if (isAbnormalFinishReason(lastSubFinishReason)) {
        strikeKind = 'abnormal_finish';
      } else if (noExpectedWork && isSubagentSoftRefusal(finalSummary)) {
        strikeKind = 'soft_refusal';
      } else if (toolCallsExecuted === 0 && !finalSummary) {
        strikeKind = 'empty_noop';
      }

      if (strikeKind) {
        turnCtx.subagentStrikeCount += 1;
        const { canRetrySubagent, retryExhausted, nextAction } = buildSubagentNextAction(turnCtx.subagentStrikeCount, writeToolCallsExecuted);
        const errorText = strikeKind === 'abnormal_finish'
          ? `보조 에이전트(${subProfile.name})가 비정상 종료되었습니다 (finish_reason: ${lastSubFinishReason}).`
          : strikeKind === 'soft_refusal'
            ? `보조 에이전트(${subProfile.name})가 작업 수행을 거부했습니다.`
            : `보조 에이전트(${subProfile.name})가 도구 호출과 응답 없이 빈 상태로 종료했습니다.`;
        turnCtx.lastSubagentBlocked = {
          failureKind: strikeKind,
          subagentProfile: subProfile.name,
          subagentModel: subProfile.model,
          retryExhausted,
          error: errorText,
        };
        this.pushStep(mainState, {
          kind: 'error',
          ...projMeta,
          tool: 'delegate_subagent',
          summary: `보조 에이전트(${subProfile.name}) 중단·거부 감지 (${strikeKind}${lastSubFinishReason ? `: ${lastSubFinishReason}` : ''} · 도구 ${toolCallsExecuted}회 / 저장 ${writeToolCallsExecuted}회 · 입력 ${subUsage.inputTokens.toLocaleString()} / 출력 ${subUsage.outputTokens.toLocaleString()} tok) → 메인 모델로 복귀`,
        });
        this.persist(studio, mainState);
        return {
          ok: false,
          body: {
            ok: false,
            subagentBlocked: true,
            failureKind: strikeKind,
            ...(lastSubFinishReason ? { finishReason: lastSubFinishReason } : {}),
            subagentProfile: subProfile.name,
            subagentModel: subProfile.model,
            readOnly,
            turns,
            toolCallsExecuted,
            writeToolCallsExecuted,
            subagentStrikeCount: turnCtx.subagentStrikeCount,
            maxSubagentRetries: MAX_SUBAGENT_STRIKE_RETRIES,
            canRetrySubagent,
            retryExhausted,
            usage: subUsage,
            error: errorText,
            ...(finalSummary ? { subagentReply: finalSummary.slice(0, 1200) } : {}),
            nextAction,
          },
        };
      }

      turnCtx.lastSubagentBlocked = null;
      const rawSummary = finalSummary || '보조 에이전트가 추가 텍스트 요약 없이 작업을 마쳤습니다.';
      const truncated = rawSummary.length > 4000;
      const summary = truncated ? `${rawSummary.slice(0, 4000)}\n…(요약 길이 제한으로 생략됨)` : rawSummary;

      this.pushStep(mainState, {
        kind: 'info',
        ...projMeta,
        tool: 'delegate_subagent',
        summary: `보조 에이전트(${subProfile.name}) 완료 · 도구 ${toolCallsExecuted}회 · 입력 ${subUsage.inputTokens.toLocaleString()} / 출력 ${subUsage.outputTokens.toLocaleString()} tok`,
      });
      this.persist(studio, mainState);

      return {
        ok: true,
        body: {
          ok: true,
          subagentProfile: subProfile.name,
          subagentModel: subProfile.model,
          readOnly,
          turns,
          toolCallsExecuted,
          writeToolCallsExecuted,
          truncated,
          usage: subUsage,
          summary,
        },
      };
    } catch (error) {
      if (signal.aborted) throw error;
      const errMsg = sanitizeMessage(error instanceof Error ? error.message : '보조 에이전트 실행 실패', subApiKey);
      const isPolicyBlock = isSubagentPolicyBlockError(errMsg);
      const failureKind = isPolicyBlock ? 'provider_block' : 'provider_error';
      if (subProfile) {
        turnCtx.subagentStrikeCount += 1;
        const { canRetrySubagent, retryExhausted, nextAction } = buildSubagentNextAction(turnCtx.subagentStrikeCount, writeToolCallsExecuted);
        turnCtx.lastSubagentBlocked = {
          failureKind,
          subagentProfile: subProfile.name,
          subagentModel: subProfile.model,
          retryExhausted,
          error: errMsg,
        };
        this.pushStep(mainState, {
          kind: 'error',
          ...projMeta,
          tool: 'delegate_subagent',
          summary: `보조 에이전트(${subProfile.name}) ${isPolicyBlock ? '차단' : '오류'} 감지 (도구 ${toolCallsExecuted}회 / 저장 ${writeToolCallsExecuted}회 · 입력 ${subUsage.inputTokens.toLocaleString()} / 출력 ${subUsage.outputTokens.toLocaleString()} tok) → 메인 모델로 복귀: ${errMsg.slice(0, 140)}`,
        });
        this.persist(studio, mainState);
        return {
          ok: false,
          body: {
            ok: false,
            subagentBlocked: isPolicyBlock,
            failureKind,
            subagentProfile: subProfile.name,
            subagentModel: subProfile.model,
            readOnly,
            turns,
            toolCallsExecuted,
            writeToolCallsExecuted,
            subagentStrikeCount: turnCtx.subagentStrikeCount,
            maxSubagentRetries: MAX_SUBAGENT_STRIKE_RETRIES,
            canRetrySubagent,
            retryExhausted,
            usage: subUsage,
            error: errMsg,
            nextAction,
          },
        };
      }
      return {
        ok: false,
        body: { ok: false, error: errMsg },
      };
    }
  }

  private makeCopilotTools(
    studio: Studio,
    tools: ToolDef[],
    allowQueueGeneration: boolean,
    turnCtx: AgentTurnContext,
    mainState: LlmRunState,
    signal: AbortSignal,
    project?: { id: string; name: string },
  ): CopilotToolSpec[] {
    return tools.map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      execute: async (args) => this.executeMainToolCall(studio, mainState, t.name, args, allowQueueGeneration, turnCtx, signal, project),
    }));
  }

  private updateResumable(state: LlmRunState) {
    state.completedProjects = state.completedProjectIds.length;
    state.failedProjects = state.failedProjectIds.length;
    state.resumable = state.status !== 'running' && state.targetProjectIds.some(pid => !state.completedProjectIds.includes(pid));
  }

  private persist(studio: Studio, state: LlmRunState) {
    this.updateResumable(state);
    try { studio.store.saveLlmRun(state); } catch { /* ignore if store already closed during test teardown */ }
  }

  listRuns(studio: Studio): LlmRunState[] {
    const persisted = studio.store.listLlmRuns(20);
    const merged = new Map<string, LlmRunState>();
    for (const run of persisted) merged.set(run.id, run);
    for (const entry of this.runs.values()) merged.set(entry.state.id, entry.state);
    return [...merged.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 20);
  }

  getRun(studio: Studio, runId: string): LlmRunState {
    const active = this.runs.get(runId);
    if (active) return active.state;
    const saved = studio.store.getLlmRun(runId);
    if (!saved) throw new StudioError('실행 기록을 찾을 수 없습니다.', 404);
    return saved;
  }

  cancelRun(studio: Studio, runId: string): LlmRunState {
    const entry = this.runs.get(runId);
    if (!entry) {
      const saved = studio.store.getLlmRun(runId);
      if (!saved) throw new StudioError('실행 기록을 찾을 수 없습니다.', 404);
      return saved;
    }
    entry.abort.abort();
    if (entry.state.status === 'running') {
      entry.state.status = 'cancelled';
      entry.state.liveStatus = undefined;
      entry.state.completedAt = now();
      this.pushStep(entry.state, {
        kind: 'info',
        summary: entry.state.mode === 'chat'
          ? '사용자가 작업을 중단했어요. 아래 입력창에서 이어서 지시하거나 이 대화를 삭제할 수 있어요.'
          : '사용자가 작업을 중단했어요. 남은 캐릭터는 ‘이어서 진행’으로 재개하거나 기록을 삭제할 수 있어요.',
      });
      this.persist(studio, entry.state);
    }
    return entry.state;
  }

  deleteRun(studio: Studio, runId: string) {
    const entry = this.runs.get(runId);
    if (entry) {
      entry.abort.abort();
      this.runs.delete(runId);
    }
    studio.store.deleteLlmRun(runId);
  }

  clearRuns(studio: Studio) {
    const runningIds: string[] = [];
    for (const [idKey, entry] of this.runs.entries()) {
      if (entry.state.status === 'running') runningIds.push(idKey);
      else this.runs.delete(idKey);
    }
    studio.store.clearLlmRuns(runningIds);
    return { ok: true as const, keptRunning: runningIds.length };
  }

  async testProfile(studio: Studio, profileId: string) {
    const profile = studio.store.getLlmProfile(profileId);
    if (!profile) throw new StudioError('AI API 프로필을 찾을 수 없습니다.', 404);
    if ((profile.provider !== 'vertex' && profile.provider !== 'github-copilot') || profile.baseUrl.trim()) {
      assertSafeLlmBaseUrl(profile.baseUrl, this.selfPort);
    }
    const apiKey = studio.store.llmApiKey(profileId);
    if (profile.provider === 'github-copilot') {
      const result = await this.getCopilotRuntime(studio).runAgentTurn({
        model: profile.model,
        githubToken: apiKey || undefined,
        systemPrompt: 'You are a connectivity test. Reply briefly with OK.',
        prompt: 'Reply with OK.',
        tools: [],
        streaming: false,
        signal: AbortSignal.timeout(35_000),
        timeoutMs: 35_000,
      });
      return { ok: true as const, reply: result.text.trim() || 'OK', usage: result.usage };
    }
    const initMessages = isGeminiFamily(profile.provider)
      ? [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }]
      : [{ role: 'user', content: 'Reply with OK.' }];
    try {
      const result = await callProviderTurn(
        profile.provider, profile.baseUrl, profile.model, apiKey,
        'You are a connectivity test. Reply briefly with OK.',
        initMessages, [], AbortSignal.timeout(25_000),
        { ...extractTuning(profile), streaming: false },
        undefined,
        this.selfPort,
      );
      return { ok: true as const, reply: result.text.trim() || 'OK', usage: result.usage };
    } catch (error) {
      if (error instanceof StudioError) throw error;
      const rawMsg = error instanceof Error ? error.message : '연결 테스트에 실패했습니다.';
      throw new Error(sanitizeMessage(rawMsg, apiKey));
    }
  }

  startRun(studio: Studio, rawInput: unknown): LlmRunState {
    const input = llmRunStartSchema.parse(rawInput);
    const profiles = studio.store.listLlmProfiles();
    const baseProfile: LlmProfile | undefined = input.profileId
      ? profiles.find(p => p.id === input.profileId)
      : (profiles.find(p => p.isDefault) ?? profiles[0]);
    if (!baseProfile) throw new StudioError('먼저 [설정 → 내장 AI API]에서 사용할 API 프로필을 등록해 주세요.');
    if ((baseProfile.provider !== 'vertex' && baseProfile.provider !== 'github-copilot') || baseProfile.baseUrl.trim()) {
      assertSafeLlmBaseUrl(baseProfile.baseUrl, this.selfPort);
    }
    const profile: LlmProfile = {
      ...baseProfile,
      ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.topP !== undefined ? { topP: input.topP } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.frequencyPenalty !== undefined ? { frequencyPenalty: input.frequencyPenalty } : {}),
      ...(input.presencePenalty !== undefined ? { presencePenalty: input.presencePenalty } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.geminiSafetyThreshold !== undefined ? { geminiSafetyThreshold: input.geminiSafetyThreshold } : {}),
      ...(input.streaming !== undefined ? { streaming: input.streaming } : {}),
    };
    const apiKey = studio.store.llmApiKey(profile.id);

    const runId = id();
    const abort = new AbortController();

    if (input.mode === 'chat') {
      const ts = now();
      const title = input.instruction.replace(/\s+/g, ' ').slice(0, 36);
      const state: LlmRunState = {
        id: runId,
        mode: 'chat',
        title,
        profileId: profile.id,
        profileName: profile.name,
        model: profile.model,
        status: 'running',
        startedAt: ts,
        instruction: input.instruction,
        folderId: input.folderId ?? null,
        projectId: input.projectId,
        allowQueueGeneration: input.allowQueueGeneration === true,
        concurrency: 1,
        targetProjectIds: [],
        completedProjectIds: [],
        failedProjectIds: [],
        resumable: false,
        totalProjects: 0,
        completedProjects: 0,
        failedProjects: 0,
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, cacheCreationTokens: 0 },
        messages: [{ role: 'user', content: input.instruction, at: ts }],
        steps: [{ at: ts, kind: 'info', summary: `${profile.name} (${profile.model})로 자유 에이전트 대화를 시작했어요.` }],
        reply: '',
      };
      this.runs.set(runId, { state, abort });
      this.persist(studio, state);
      void this.executeChatTurn(studio, profile, apiKey, state, abort.signal);
      return state;
    }

    const targetIds = input.mode === 'single'
      ? (input.projectId ? [input.projectId] : [])
      : (input.projectIds ?? []);
    if (!targetIds.length) throw new StudioError('작업할 캐릭터를 1명 이상 선택해 주세요.');
    const uniqueIds = [...new Set(targetIds)];
    const targets = uniqueIds.map(pid => studio.project(pid));

    const poseGuardMode = resolveFolderPoseGuardMode(studio.store.settings);
    const forceSequential = input.mode === 'folder' && poseGuardMode !== 'off';
    const concurrency = forceSequential ? 1 : (input.mode === 'folder' ? Math.min(input.concurrency ?? 2, 4) : 1);
    const initialSteps: LlmRunStep[] = [
      { at: now(), kind: 'info', summary: `${profile.name} (${profile.model})로 ${targets.length}명 작업을 시작했어요.` },
      ...(forceSequential && targets.length > 1 ? [{ at: now(), kind: 'info' as const, summary: '폴더 내 복장별 포즈 중복 금지(70% 일치 제한 · 3개마다 리셋) 모드가 켜져 있어 앞 복장의 포즈를 확인하며 1개씩 순차 설계해요.' }] : []),
    ];
    const state: LlmRunState = {
      id: runId,
      mode: input.mode,
      title: targets.length === 1 ? targets[0]!.name : `${targets[0]!.name} 외 ${targets.length - 1}명`,
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'running',
      startedAt: now(),
      instruction: input.instruction,
      allowQueueGeneration: input.allowQueueGeneration === true,
      concurrency,
      targetProjectIds: uniqueIds,
      completedProjectIds: [],
      failedProjectIds: [],
      resumable: false,
      totalProjects: targets.length,
      completedProjects: 0,
      failedProjects: 0,
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0, cachedTokens: 0, cacheCreationTokens: 0 },
      steps: initialSteps,
      reply: '',
    };
    this.runs.set(runId, { state, abort });
    this.persist(studio, state);
    if (this.runs.size > 30) {
      const oldest = this.runs.keys().next().value;
      if (oldest && oldest !== runId) this.runs.delete(oldest);
    }

    void this.executeRun(studio, profile, apiKey, targets, state, abort.signal);
    return state;
  }

  sendMessage(studio: Studio, runId: string, rawInput: unknown): LlmRunState {
    const input = llmRunMessageSchema.parse(rawInput);
    const existing = this.getRun(studio, runId);
    if (existing.status === 'running') throw new StudioError('이미 응답을 생성 중입니다. 완료되거나 중단한 뒤 이어서 보내 주세요.', 409);

    const profiles = studio.store.listLlmProfiles();
    const baseProfile = (input.profileId ? profiles.find(p => p.id === input.profileId) : undefined)
      ?? profiles.find(p => p.id === existing.profileId)
      ?? profiles.find(p => p.isDefault)
      ?? profiles[0];
    if (!baseProfile) throw new StudioError('먼저 [설정 → 내장 AI API]에서 사용할 API 프로필을 등록해 주세요.');
    if ((baseProfile.provider !== 'vertex' && baseProfile.provider !== 'github-copilot') || baseProfile.baseUrl.trim()) {
      assertSafeLlmBaseUrl(baseProfile.baseUrl, this.selfPort);
    }
    const profile: LlmProfile = {
      ...baseProfile,
      ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.topP !== undefined ? { topP: input.topP } : {}),
      ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
      ...(input.frequencyPenalty !== undefined ? { frequencyPenalty: input.frequencyPenalty } : {}),
      ...(input.presencePenalty !== undefined ? { presencePenalty: input.presencePenalty } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
      ...(input.geminiSafetyThreshold !== undefined ? { geminiSafetyThreshold: input.geminiSafetyThreshold } : {}),
      ...(input.streaming !== undefined ? { streaming: input.streaming } : {}),
    };
    const apiKey = studio.store.llmApiKey(profile.id);

    const ts = now();
    const prevMessages = Array.isArray(existing.messages)
      ? [...existing.messages]
      : [
          ...(existing.instruction ? [{ role: 'user' as const, content: existing.instruction, at: existing.startedAt }] : []),
          ...(existing.reply ? [{ role: 'assistant' as const, content: existing.reply, at: existing.completedAt ?? ts }] : []),
        ];
    const isFreshStart = prevMessages.length === 0;
    prevMessages.push({ role: 'user', content: input.message, at: ts });

    const abort = new AbortController();
    const state: LlmRunState = {
      ...existing,
      mode: 'chat',
      ...(isFreshStart ? { title: input.message.replace(/\s+/g, ' ').slice(0, 36) } : {}),
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'running',
      completedAt: undefined,
      error: undefined,
      instruction: input.message,
      ...(input.projectId !== undefined ? { projectId: input.projectId ?? undefined } : {}),
      ...(input.folderId !== undefined ? { folderId: input.folderId } : {}),
      allowQueueGeneration: input.allowQueueGeneration ?? existing.allowQueueGeneration,
      messages: prevMessages,
      resumable: false,
    };
    this.pushStep(state, { kind: 'info', summary: `후속 지시 전송 (${profile.name} · ${profile.model})` });
    this.runs.set(runId, { state, abort });
    this.persist(studio, state);

    void this.executeChatTurn(studio, profile, apiKey, state, abort.signal);
    return state;
  }

  undoChatTurn(studio: Studio, runId: string, rawInput: unknown = {}): { run: LlmRunState; restoredInput: string } {
    const input = llmRunUndoSchema.parse(rawInput ?? {});
    const existing = this.getRun(studio, runId);
    if (existing.mode !== 'chat') throw new StudioError('자유 대화 모드에서만 이전 응답으로 되돌릴 수 있습니다.', 400);
    if (existing.status === 'running') throw new StudioError('응답 생성 중에는 되돌릴 수 없습니다. 먼저 중단한 뒤 시도해 주세요.', 409);

    const prevMessages = Array.isArray(existing.messages)
      ? [...existing.messages]
      : [
          ...(existing.instruction ? [{ role: 'user' as const, content: existing.instruction, at: existing.startedAt }] : []),
          ...(existing.reply ? [{ role: 'assistant' as const, content: existing.reply, at: existing.completedAt ?? existing.startedAt }] : []),
        ];
    if (prevMessages.length === 0) throw new StudioError('되돌릴 대화 기록이 없습니다.', 400);

    let keepCount: number;
    let restoredInput = '';
    if (input.messageIndex !== undefined) {
      if (input.messageIndex >= prevMessages.length) throw new StudioError('되돌릴 메시지 위치를 찾을 수 없습니다.', 400);
      const target = prevMessages[input.messageIndex]!;
      if (target.role === 'assistant') {
        keepCount = input.messageIndex + 1;
        restoredInput = prevMessages.slice(keepCount).find(m => m.role === 'user')?.content ?? '';
      } else {
        keepCount = input.messageIndex;
        restoredInput = target.content;
      }
    } else {
      let lastUserIdx = -1;
      for (let i = prevMessages.length - 1; i >= 0; i--) {
        if (prevMessages[i]!.role === 'user') {
          lastUserIdx = i;
          break;
        }
      }
      if (lastUserIdx >= 0) {
        keepCount = lastUserIdx;
        restoredInput = prevMessages[lastUserIdx]!.content;
      } else {
        keepCount = Math.max(0, prevMessages.length - 1);
      }
    }

    const nextMessages = prevMessages.slice(0, keepCount);
    const lastAssistant = [...nextMessages].reverse().find(m => m.role === 'assistant');
    const lastUser = [...nextMessages].reverse().find(m => m.role === 'user');
    const cutoffAt = nextMessages[nextMessages.length - 1]?.at;
    const keptSteps = cutoffAt ? existing.steps.filter(step => step.at <= cutoffAt) : [];

    const state: LlmRunState = {
      ...existing,
      status: 'completed',
      completedAt: now(),
      error: undefined,
      resumable: false,
      instruction: lastUser?.content ?? '',
      reply: lastAssistant?.content ?? '',
      messages: nextMessages,
      steps: keptSteps,
    };
    this.pushStep(state, {
      kind: 'info',
      summary: nextMessages.length > 0
        ? '이전 응답 시점으로 대화를 되돌렸어요. (캐릭터·프리셋 변경 복원은 아래 [결과 롤백]에서 가능해요.)'
        : '마지막 질문을 취소하고 입력창으로 되돌렸어요.',
    });
    const mem = this.runs.get(runId);
    if (mem) this.runs.set(runId, { state, abort: mem.abort });
    this.persist(studio, state);
    return { run: state, restoredInput };
  }

  private async executeChatTurn(
    studio: Studio,
    profile: LlmProfile,
    apiKey: string,
    state: LlmRunState,
    signal: AbortSignal,
  ) {
    try {
      // Keep System Prompt 100% static across turns for maximum provider prefix-cache hits;
      // attach dynamic studio context ONLY to the latest user message!
      const baseSystemPrompt = buildStaticChatSystemPrompt(studio);
      const dynamicContext = buildDynamicChatContextNote(studio, { folderId: state.folderId, projectId: state.projectId });
      const tools = buildAgentTools(studio, state.allowQueueGeneration, 'chat', { allowSubagent: Boolean(this.resolveSubagentProfile(studio)) });
      const history = state.messages ?? [{ role: 'user' as const, content: state.instruction, at: state.startedAt }];
      const conversation = history.map((m, idx) => (
        idx === history.length - 1 && m.role === 'user'
          ? { role: m.role, content: `${m.content}\n\n${dynamicContext}` }
          : { role: m.role, content: m.content }
      ));
      const turnCtx = createAgentTurnContext(studio);

      if (profile.provider === 'github-copilot') {
        const { systemPrompt, prompt } = this.buildCopilotPromptPayload(studio, baseSystemPrompt, conversation);
        const res = await this.getCopilotRuntime(studio).runAgentTurn({
          model: profile.model,
          githubToken: apiKey || undefined,
          systemPrompt,
          prompt,
          tools: this.makeCopilotTools(studio, tools, state.allowQueueGeneration, turnCtx, state, signal),
          streaming: profile.streaming !== false,
          reasoningEffort: profile.reasoningEffort,
          serviceTier: profile.serviceTier,
          signal,
          onProgress: live => { state.liveStatus = live; },
          onToolStart: toolName => {
            this.pushStep(state, { kind: 'tool_call', tool: toolName, summary: `${toolName} 호출` });
            this.persist(studio, state);
          },
          onToolEnd: (toolName, ok, errText) => {
            this.pushStep(state, {
              kind: ok ? 'tool_result' : 'error',
              tool: toolName,
              summary: ok ? `${toolName} 완료` : `${toolName} 오류: ${errText ?? ''}`,
            });
            this.persist(studio, state);
          },
        });
        addUsage(state.usage, res.usage);
        if (signal.aborted) {
          state.status = 'cancelled';
        } else {
          const replyText = res.text.trim() || '모델이 추가 텍스트 응답 없이 종료했습니다.';
          state.reply = replyText;
          state.messages = [...(state.messages ?? []), { role: 'assistant', content: replyText, at: now() }];
          state.status = 'completed';
          this.pushStep(state, { kind: 'assistant', summary: replyText.slice(0, 140) });
        }
        return;
      }

      const { systemPrompt, messages, afterChatMessages } = buildStructuredMessagesWithRisu(
        profile.provider,
        studio,
        baseSystemPrompt,
        conversation,
      );

      let finalReply = '';
      let lastFinishReason: string | undefined;
      let nudgedAfterEmpty = false;
      let nudgedAfterSubagentStrike = false;
      let executedAnyTool = false;

      for (;;) {
        if (signal.aborted) throw new Error('작업이 중단되었습니다.');
        const turnMessages = attachAfterChatForTurn(profile.provider, messages, afterChatMessages);
        const res = await this.callTurnWithSleepRetry(studio, profile, apiKey, undefined, systemPrompt, turnMessages, tools, state, signal);
        lastFinishReason = res.finishReason;
        addUsage(state.usage, res.usage);
        messages.push(res.rawAssistantMessage);

        if (res.text.trim()) finalReply = res.text.trim();
        if (!res.toolCalls.length) {
          if (isAbnormalFinishReason(res.finishReason)) {
            this.pushStep(state, { kind: 'error', summary: `모델 응답 중단 (finish_reason: ${res.finishReason})` });
            break;
          }
          if (turnCtx.lastSubagentBlocked && !nudgedAfterSubagentStrike && (!res.text.trim() || isPassiveSubagentAbortReply(res.text))) {
            nudgedAfterSubagentStrike = true;
            finalReply = '';
            const blockedInfo = turnCtx.lastSubagentBlocked;
            turnCtx.lastSubagentBlocked = null;
            this.pushStep(state, {
              kind: 'info',
              summary: blockedInfo.retryExhausted
                ? '보조 모델 재시도 한도 초과 후 메인 모델이 멈춰 직접 처리하도록 1회 자동 이어서 진행해요…'
                : '보조 모델 거부·차단 후 메인 모델이 멈춰 1회 자동 재지시/직접 처리를 이어서 진행해요…',
            });
            this.persist(studio, state);
            const nudge = blockedInfo.retryExhausted
              ? '보조 모델이 재시도에서도 작업을 중단·거부했습니다. 여기서 멈추지 말고, 더 이상 delegate_subagent를 호출하지 않은 채 메인 모델이 직접 스튜디오 도구(patch_presets / apply_character_plan 등)로 남은 작업을 완료해 주세요.'
              : '보조 모델이 작업을 중단·거부했습니다. 여기서 전체 작업을 멈추지 말고, 지시 범위와 표현을 간결·중립적으로 정리해 delegate_subagent에 1회만 다시 지시하거나 메인 모델이 직접 스튜디오 도구로 남은 작업을 완료해 주세요.';
            if (isGeminiFamily(profile.provider)) messages.push({ role: 'user', parts: [{ text: nudge }] });
            else messages.push({ role: 'user', content: nudge });
            continue;
          }
          if (!res.text.trim() && executedAnyTool && !nudgedAfterEmpty) {
            nudgedAfterEmpty = true;
            this.pushStep(state, { kind: 'info', summary: '도구 조회 후 빈 응답이 와서 1회 자동 이어서 진행해요…' });
            const nudge = '도구 결과를 확인했습니다. 요청받은 다음 단계(예: apply_character_plan 저장 또는 결과 답변)를 이어서 진행해 주세요.';
            if (isGeminiFamily(profile.provider)) messages.push({ role: 'user', parts: [{ text: nudge }] });
            else messages.push({ role: 'user', content: nudge });
            continue;
          }
          break;
        }
        executedAnyTool = true;
        turnCtx.lastSubagentBlocked = null;

        const geminiResponses: unknown[] = [];
        const anthropicResponses: unknown[] = [];
        for (const tc of res.toolCalls) {
          if (signal.aborted) throw new Error('작업이 중단되었습니다.');
          state.liveStatus = `도구 실행 중: ${tc.name}`;
          this.pushStep(state, { kind: 'tool_call', tool: tc.name, summary: `${tc.name} 호출` });
          this.persist(studio, state);
          const result = await this.executeMainToolCall(studio, state, tc.name, tc.args, state.allowQueueGeneration, turnCtx, signal);
          const resultJson = JSON.stringify(result.body);
          this.pushStep(state, {
            kind: result.ok ? 'tool_result' : 'error',
            tool: tc.name,
            summary: result.ok ? `${tc.name} 완료` : `${tc.name} 오류: ${String((result.body as { error?: string }).error ?? '')}`,
          });
          this.persist(studio, state);
          if (profile.provider === 'openai-compatible') {
            messages.push({ role: 'tool', tool_call_id: tc.id, content: resultJson });
          } else if (isGeminiFamily(profile.provider)) {
            geminiResponses.push(makeGeminiFunctionResponse(tc, result));
          } else {
            anthropicResponses.push({ type: 'tool_result', tool_use_id: tc.id, content: resultJson, ...(result.ok ? {} : { is_error: true }) });
          }
        }
        if (isGeminiFamily(profile.provider)) messages.push({ role: 'user', parts: geminiResponses });
        if (profile.provider === 'anthropic') messages.push({ role: 'user', content: anthropicResponses });
      }

      if (signal.aborted) {
        state.status = 'cancelled';
      } else {
        const replyText = finalReply || (isAbnormalFinishReason(lastFinishReason)
          ? `모델이 응답을 중단했습니다 (사유: ${lastFinishReason}).`
          : '모델이 추가 텍스트 응답 없이 종료했습니다.');
        state.reply = replyText;
        state.messages = [...(state.messages ?? []), { role: 'assistant', content: replyText, at: now() }];
        state.status = isAbnormalFinishReason(lastFinishReason) && !finalReply ? 'failed' : 'completed';
        if (state.status === 'failed') state.error = replyText;
        this.pushStep(state, { kind: state.status === 'failed' ? 'error' : 'assistant', summary: replyText.slice(0, 140) });
      }
    } catch (error) {
      if (signal.aborted) {
        state.status = 'cancelled';
      } else {
        state.status = 'failed';
        state.error = sanitizeMessage(error instanceof Error ? error.message : '에이전트 실행 실패', apiKey);
        this.pushStep(state, { kind: 'error', summary: state.error });
      }
    } finally {
      state.liveStatus = undefined;
      state.completedAt = now();
      this.persist(studio, state);
    }
  }

  resumeRun(studio: Studio, runId: string): LlmRunState {
    const existing = this.getRun(studio, runId);
    if (existing.status === 'running') return existing;

    const remainingIds = (existing.targetProjectIds ?? []).filter(pid => !(existing.completedProjectIds ?? []).includes(pid));
    const remainingTargets: Project[] = [];
    for (const pid of remainingIds) {
      try { remainingTargets.push(studio.project(pid)); } catch { /* skip deleted project */ }
    }
    if (!remainingTargets.length) throw new StudioError('이미 모든 캐릭터 작업이 완료되었어요.');

    const profiles = studio.store.listLlmProfiles();
    const profile = profiles.find(p => p.id === existing.profileId) ?? profiles.find(p => p.isDefault) ?? profiles[0];
    if (!profile) throw new StudioError('먼저 [설정 → 내장 AI API]에서 사용할 API 프로필을 등록해 주세요.');
    if ((profile.provider !== 'vertex' && profile.provider !== 'github-copilot') || profile.baseUrl.trim()) {
      assertSafeLlmBaseUrl(profile.baseUrl, this.selfPort);
    }
    const apiKey = studio.store.llmApiKey(profile.id);

    const abort = new AbortController();
    const forceSequential = existing.mode === 'folder' && resolveFolderPoseGuardMode(studio.store.settings) !== 'off';
    const state: LlmRunState = {
      ...existing,
      concurrency: forceSequential ? 1 : existing.concurrency,
      profileId: profile.id,
      profileName: profile.name,
      model: profile.model,
      status: 'running',
      completedAt: undefined,
      error: undefined,
      failedProjectIds: (existing.failedProjectIds ?? []).filter(pid => !remainingIds.includes(pid)),
      resumable: false,
    };
    this.pushStep(state, { kind: 'info', summary: `남은 ${remainingTargets.length}명 캐릭터부터 이어서 진행해요.` });
    this.runs.set(runId, { state, abort });
    this.persist(studio, state);

    void this.executeRun(studio, profile, apiKey, remainingTargets, state, abort.signal);
    return state;
  }

  async waitForRun(studio: Studio, runId: string, timeoutMs = 110_000): Promise<LlmRunState> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const current = this.getRun(studio, runId);
      if (current.status !== 'running') return current;
      await new Promise(resolve => setTimeout(resolve, 80));
    }
    return this.getRun(studio, runId);
  }

  private pushStep(state: LlmRunState, step: Omit<LlmRunStep, 'at'>) {
    state.steps.push({ at: now(), ...step });
    if (state.steps.length > 300) state.steps.splice(0, state.steps.length - 300);
  }

  private async callTurnWithSleepRetry(
    studio: Studio,
    profile: LlmProfile,
    apiKey: string,
    project: { id?: string; name: string } | undefined,
    systemPrompt: string,
    messages: unknown[],
    tools: ToolDef[],
    state: LlmRunState,
    signal: AbortSignal,
  ): Promise<ProviderTurnResult> {
    let retryIndex = 0;
    let sleepRecoveries = 0;
    const maxSleepRecoveries = 4;

    while (true) {
      if (signal.aborted) throw new Error('작업이 중단되었습니다.');
      let sleptDuringRequest = false;
      let lastTick = Date.now();
      const heartbeat = setInterval(() => {
        const current = Date.now();
        if (current - lastTick >= this.sleepDetectGapMs) sleptDuringRequest = true;
        lastTick = current;
      }, 1000);
      heartbeat.unref?.();
      try {
        const prefix = project ? `[${project.name}] ` : '';
        return await callProviderTurn(
          profile.provider, profile.baseUrl, profile.model, apiKey, systemPrompt, messages, tools, signal,
          extractTuning(profile),
          live => { state.liveStatus = `${prefix}${live}`; },
          this.selfPort,
        );
      } catch (error) {
        if (signal.aborted) throw error;
        if (Date.now() - lastTick >= this.sleepDetectGapMs) sleptDuringRequest = true;
        if (!isRetryableProviderError(error, signal)) throw error;

        const reason = sanitizeMessage(error instanceof Error ? error.message : '연결 끊김', apiKey);
        let delayMs: number;
        if (sleptDuringRequest && sleepRecoveries < maxSleepRecoveries) {
          sleepRecoveries++;
          delayMs = this.retryDelaysMs[0] ?? 3000;
          this.pushStep(state, {
            kind: 'info',
            ...(project?.id ? { projectId: project.id } : {}),
            ...(project ? { projectName: project.name } : {}),
            summary: `절전 모드 복귀가 감지되었어요. 네트워크 복구를 기다린 뒤 이어서 진행해요 (${Math.max(1, Math.round(delayMs / 1000))}초 후 재시도)…`,
          });
          this.persist(studio, state);
          await sleepAbortable(delayMs, signal);
          continue;
        }

        if (retryIndex >= this.retryDelaysMs.length) throw error;
        delayMs = this.retryDelaysMs[retryIndex]!;
        retryIndex++;
        const waitSec = Math.max(1, Math.round(delayMs / 1000));
        state.liveStatus = `일시 오류 재시도 대기 중 (${retryIndex}/${this.retryDelaysMs.length} · ${waitSec}초 후)…`;
        this.pushStep(state, {
          kind: 'info',
          ...(project?.id ? { projectId: project.id } : {}),
          ...(project ? { projectName: project.name } : {}),
          summary: `일시 오류·연결 복구 중 (${retryIndex}/${this.retryDelaysMs.length} · ${waitSec}초 후 재시도): ${reason.slice(0, 140)}`,
        });
        this.persist(studio, state);
        await sleepAbortable(delayMs, signal);
      } finally {
        clearInterval(heartbeat);
      }
    }
  }

  private async runForProject(
    studio: Studio,
    profile: LlmProfile,
    apiKey: string,
    project: Project,
    instruction: string,
    allowQueueGeneration: boolean,
    state: LlmRunState,
    signal: AbortSignal,
  ): Promise<string> {
    const freshProject = studio.project(project.id);
    const { systemPrompt: baseSystemPrompt, compactBrief } = buildCompactBriefForAgent(studio, freshProject);
    const tools = buildAgentTools(studio, allowQueueGeneration, 'single', { allowSubagent: Boolean(this.resolveSubagentProfile(studio)) });
    const userText = `사용자 지시:\n${instruction}\n\n대상 캐릭터 작업 브리프(JSON):\n${JSON.stringify(compactBrief)}`;
    const turnCtx = createAgentTurnContext(studio);

    if (profile.provider === 'github-copilot') {
      const { systemPrompt, prompt } = this.buildCopilotPromptPayload(
        studio,
        baseSystemPrompt,
        [{ role: 'user', content: userText }],
      );
      const res = await this.getCopilotRuntime(studio).runAgentTurn({
        model: profile.model,
        githubToken: apiKey || undefined,
        systemPrompt,
        prompt,
        tools: this.makeCopilotTools(studio, tools, allowQueueGeneration, turnCtx, state, signal, project),
        streaming: profile.streaming !== false,
        reasoningEffort: profile.reasoningEffort,
        serviceTier: profile.serviceTier,
        signal,
        onProgress: live => { state.liveStatus = `[${project.name}] ${live}`; },
        onToolStart: toolName => {
          this.pushStep(state, { kind: 'tool_call', projectId: project.id, projectName: project.name, tool: toolName, summary: `${toolName} 호출` });
          this.persist(studio, state);
        },
        onToolEnd: (toolName, ok, errText) => {
          this.pushStep(state, {
            kind: ok ? 'tool_result' : 'error',
            projectId: project.id,
            projectName: project.name,
            tool: toolName,
            summary: ok ? `${toolName} 완료` : `${toolName} 오류: ${errText ?? ''}`,
          });
          this.persist(studio, state);
        },
      });
      addUsage(state.usage, res.usage);
      const finalReply = res.text.trim();
      this.pushStep(state, { kind: 'assistant', projectId: project.id, projectName: project.name, summary: finalReply || '응답을 마쳤어요.' });
      return finalReply;
    }

    const { systemPrompt, messages, afterChatMessages } = buildStructuredMessagesWithRisu(
      profile.provider,
      studio,
      baseSystemPrompt,
      [{ role: 'user', content: userText }],
    );

    let finalReply = '';
    let nudgedAfterEmpty = false;
    let nudgedAfterSubagentStrike = false;
    let executedAnyTool = false;
    for (;;) {
      if (signal.aborted) throw new Error('작업이 중단되었습니다.');
      const turnMessages = attachAfterChatForTurn(profile.provider, messages, afterChatMessages);
      const res = await this.callTurnWithSleepRetry(studio, profile, apiKey, project, systemPrompt, turnMessages, tools, state, signal);
      addUsage(state.usage, res.usage);
      messages.push(res.rawAssistantMessage);

      if (res.text.trim()) finalReply = res.text.trim();
      if (!res.toolCalls.length) {
        if (isAbnormalFinishReason(res.finishReason)) {
          this.pushStep(state, { kind: 'error', projectId: project.id, projectName: project.name, summary: `모델 응답 중단 (finish_reason: ${res.finishReason})` });
          return finalReply || `모델이 응답을 중단했습니다 (사유: ${res.finishReason}).`;
        }
        if (turnCtx.lastSubagentBlocked && !nudgedAfterSubagentStrike && (!res.text.trim() || isPassiveSubagentAbortReply(res.text))) {
          nudgedAfterSubagentStrike = true;
          finalReply = '';
          const blockedInfo = turnCtx.lastSubagentBlocked;
          turnCtx.lastSubagentBlocked = null;
          this.pushStep(state, {
            kind: 'info',
            projectId: project.id,
            projectName: project.name,
            summary: blockedInfo.retryExhausted
              ? '보조 모델 재시도 한도 초과 후 메인 모델이 멈춰 직접 처리하도록 1회 자동 이어서 진행해요…'
              : '보조 모델 거부·차단 후 메인 모델이 멈춰 1회 자동 재지시/직접 처리를 이어서 진행해요…',
          });
          this.persist(studio, state);
          const nudge = blockedInfo.retryExhausted
            ? '보조 모델이 재시도에서도 작업을 중단·거부했습니다. 여기서 멈추지 말고, 더 이상 delegate_subagent를 호출하지 않은 채 메인 모델이 직접 스튜디오 도구로 남은 작업을 완료해 주세요.'
            : '보조 모델이 작업을 중단·거부했습니다. 여기서 전체 작업을 멈추지 말고, 지시 범위와 표현을 간결·중립적으로 정리해 delegate_subagent에 1회만 다시 지시하거나 메인 모델이 직접 스튜디오 도구로 남은 작업을 완료해 주세요.';
          if (isGeminiFamily(profile.provider)) messages.push({ role: 'user', parts: [{ text: nudge }] });
          else messages.push({ role: 'user', content: nudge });
          continue;
        }
        if (!res.text.trim() && executedAnyTool && !nudgedAfterEmpty) {
          nudgedAfterEmpty = true;
          this.pushStep(state, { kind: 'info', projectId: project.id, projectName: project.name, summary: '도구 조회 후 빈 응답이 와서 1회 자동 이어서 진행해요…' });
          const nudge = '도구 결과를 확인했습니다. 요청받은 다음 단계(예: apply_character_plan 저장 또는 결과 답변)를 이어서 진행해 주세요.';
          if (isGeminiFamily(profile.provider)) messages.push({ role: 'user', parts: [{ text: nudge }] });
          else messages.push({ role: 'user', content: nudge });
          continue;
        }
        this.pushStep(state, { kind: 'assistant', projectId: project.id, projectName: project.name, summary: finalReply || '응답을 마쳤어요.' });
        return finalReply;
      }
      executedAnyTool = true;
      turnCtx.lastSubagentBlocked = null;

      const geminiResponses: unknown[] = [];
      const anthropicResponses: unknown[] = [];
      for (const tc of res.toolCalls) {
        if (signal.aborted) throw new Error('작업이 중단되었습니다.');
        state.liveStatus = `[${project.name}] 도구 실행 중: ${tc.name}`;
        this.pushStep(state, { kind: 'tool_call', projectId: project.id, projectName: project.name, tool: tc.name, summary: `${tc.name} 호출` });
        const result = await this.executeMainToolCall(studio, state, tc.name, tc.args, allowQueueGeneration, turnCtx, signal, project);
        const resultJson = JSON.stringify(result.body);
        this.pushStep(state, {
          kind: result.ok ? 'tool_result' : 'error',
          projectId: project.id,
          projectName: project.name,
          tool: tc.name,
          summary: result.ok ? `${tc.name} 완료` : `${tc.name} 오류: ${String((result.body as { error?: string }).error ?? '')}`,
        });
        if (profile.provider === 'openai-compatible') {
          messages.push({ role: 'tool', tool_call_id: tc.id, content: resultJson });
        } else if (isGeminiFamily(profile.provider)) {
          geminiResponses.push(makeGeminiFunctionResponse(tc, result));
        } else {
          anthropicResponses.push({ type: 'tool_result', tool_use_id: tc.id, content: resultJson, ...(result.ok ? {} : { is_error: true }) });
        }
      }
      if (isGeminiFamily(profile.provider)) messages.push({ role: 'user', parts: geminiResponses });
      if (profile.provider === 'anthropic') messages.push({ role: 'user', content: anthropicResponses });
    }
  }

  private async executeRun(
    studio: Studio,
    profile: LlmProfile,
    apiKey: string,
    targets: Project[],
    state: LlmRunState,
    signal: AbortSignal,
  ) {
    const queue = [...targets];
    const replies: string[] = state.reply ? [state.reply] : [];
    const worker = async () => {
      while (queue.length > 0 && !signal.aborted) {
        const proj = queue.shift()!;
        this.pushStep(state, { kind: 'info', projectId: proj.id, projectName: proj.name, summary: `‘${proj.name}’ 설계 시작` });
        this.persist(studio, state);
        try {
          const r = await this.runForProject(studio, profile, apiKey, proj, state.instruction, state.allowQueueGeneration, state, signal);
          if (!state.completedProjectIds.includes(proj.id)) state.completedProjectIds.push(proj.id);
          state.failedProjectIds = state.failedProjectIds.filter(pid => pid !== proj.id);
          if (r) replies.push(state.totalProjects > 1 ? `[${proj.name}]\n${r}` : r);
          state.reply = replies.join('\n\n');
          this.persist(studio, state);
        } catch (error) {
          if (signal.aborted) return;
          if (!state.failedProjectIds.includes(proj.id)) state.failedProjectIds.push(proj.id);
          const msg = sanitizeMessage(error instanceof Error ? error.message : '알 수 없는 오류', apiKey);
          this.pushStep(state, { kind: 'error', projectId: proj.id, projectName: proj.name, summary: `‘${proj.name}’ 실패: ${msg}` });
          if (state.totalProjects === 1) state.error = msg;
          this.persist(studio, state);
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(state.concurrency, targets.length) }, () => worker()));
      if (signal.aborted) {
        state.status = 'cancelled';
      } else if (state.completedProjectIds.length === 0 && state.failedProjectIds.length > 0) {
        state.status = 'failed';
      } else {
        state.status = 'completed';
      }
      state.reply = replies.join('\n\n');
    } catch (error) {
      state.status = signal.aborted ? 'cancelled' : 'failed';
      state.error = sanitizeMessage(error instanceof Error ? error.message : '에이전트 실행 실패', apiKey);
    } finally {
      state.liveStatus = undefined;
      state.completedAt = now();
      this.persist(studio, state);
    }
  }
}
