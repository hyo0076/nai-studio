import { z } from 'zod';
import type { GuideModule, LlmProfile, LlmProviderKind, LlmReasoningEffort, LlmRunState, LlmRunStep, LlmServiceTier, Project } from '../shared/types.js';
import { Studio, StudioError } from './studio.js';
import { id, now } from './store.js';
import { buildDesignBrief } from './design-workflow.js';
import { inlineToolSchema } from './mcp-schema.js';
import { agentPlanSchema, batchSchema, readModuleSchema, updateStylePromptsSchema } from './validation.js';
import { lookupPromptTags, tagLookupSchema } from './tag-lookup.js';
import { inspectPromptPlan } from './prompt-policy.js';

const serviceTierSchema = z.enum(['auto', 'flex']);
const reasoningEffortSchema = z.enum(['default', 'none', 'low', 'medium', 'high']);
const temperatureSchema = z.number().min(0).max(2).nullable();

export const llmProfileCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  provider: z.enum(['openai-compatible', 'gemini', 'anthropic']),
  baseUrl: z.string().trim().min(1).max(500).refine(v => {
    try { const u = new URL(v); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
  }, '올바른 http:// 또는 https:// API 주소를 입력해 주세요.'),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().max(4096).default(''),
  maxTurns: z.number().int().min(1).max(20).optional(),
  serviceTier: serviceTierSchema.optional(),
  temperature: temperatureSchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  isDefault: z.boolean().optional(),
}).strict();

export const llmProfilePatchSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  provider: z.enum(['openai-compatible', 'gemini', 'anthropic']).optional(),
  baseUrl: z.string().trim().min(1).max(500).refine(v => {
    try { const u = new URL(v); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
  }, '올바른 http:// 또는 https:// API 주소를 입력해 주세요.').optional(),
  model: z.string().trim().min(1).max(200).optional(),
  apiKey: z.string().max(4096).optional(),
  maxTurns: z.number().int().min(1).max(20).optional(),
  serviceTier: serviceTierSchema.optional(),
  temperature: temperatureSchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
  isDefault: z.boolean().optional(),
}).strict();

export const llmRunStartSchema = z.object({
  profileId: z.string().trim().min(1).max(160).optional(),
  mode: z.enum(['single', 'folder']),
  projectId: z.string().trim().min(1).max(160).optional(),
  projectIds: z.array(z.string().trim().min(1).max(160)).min(1).max(200).optional(),
  instruction: z.string().trim().min(1).max(10000),
  allowQueueGeneration: z.boolean().optional(),
  concurrency: z.number().int().min(1).max(4).optional(),
  serviceTier: serviceTierSchema.optional(),
  temperature: temperatureSchema.optional(),
  reasoningEffort: reasoningEffortSchema.optional(),
}).strict();

interface TurnTuningOptions {
  serviceTier?: LlmServiceTier;
  temperature?: number | null;
  reasoningEffort?: LlmReasoningEffort;
}

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface ProviderToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

interface ProviderTurnResult {
  text: string;
  toolCalls: ProviderToolCall[];
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  rawAssistantMessage: unknown;
}

function sanitizeMessage(msg: string, secret: string): string {
  let out = msg;
  if (secret && secret.length >= 4) out = out.split(secret).join('[REDACTED]');
  return out.length > 500 ? `${out.slice(0, 500)}…` : out;
}

/** Gemini functionDeclarations rejects additionalProperties & exclusiveMinimum/etc. */
function cleanGeminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(cleanGeminiSchema);
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (['additionalProperties', '$schema', 'multipleOf', 'pattern'].includes(k)) continue;
    if (k === 'type' && Array.isArray(v)) {
      const nonNull = v.find(t => t !== 'null') ?? 'string';
      out.type = String(nonNull).toUpperCase();
      if (v.includes('null')) out.nullable = true;
      continue;
    }
    if (k === 'type' && typeof v === 'string') {
      out.type = v.toUpperCase();
      continue;
    }
    out[k] = cleanGeminiSchema(v);
  }
  return out;
}

function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch { return {}; }
  }
  return {};
}

class ProviderHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

const DEFAULT_RETRY_DELAYS_MS = [3000, 6000, 12000, 20000, 30000, 30000];
const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524]);

function isRetryableProviderError(error: unknown, userSignal: AbortSignal): boolean {
  if (userSignal.aborted) return false;
  if (error instanceof ProviderHttpError) return RETRYABLE_HTTP_STATUS.has(error.status);
  if (error instanceof Error) {
    // Non-user AbortError / TimeoutError / network drop / DNS failure after sleep-wake
    const name = error.name || '';
    const msg = `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}`.toLowerCase();
    if (name === 'TimeoutError' || name === 'AbortError' || name === 'TypeError') return true;
    if (/fetch failed|econnreset|etimedout|enotfound|eai_again|econnrefused|enetunreach|ehostunreach|epipe|socket|network|timeout|aborted|terminated|premature close|other side closed/i.test(msg)) {
      return true;
    }
  }
  return false;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new Error('작업이 중단되었습니다.'));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(new Error('작업이 중단되었습니다.')); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function callProviderTurn(
  provider: LlmProviderKind,
  baseUrl: string,
  model: string,
  apiKey: string,
  systemPrompt: string,
  messages: unknown[],
  tools: ToolDef[],
  signal: AbortSignal,
  tuning: TurnTuningOptions = {},
): Promise<ProviderTurnResult> {
  const timeoutMs = tuning.serviceTier === 'flex' ? 300_000 : 120_000;
  const timeoutSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
  const root = baseUrl.replace(/\/+$/, '');
  const temp = tuning.temperature !== undefined && tuning.temperature !== null ? tuning.temperature : undefined;
  const effort = tuning.reasoningEffort && tuning.reasoningEffort !== 'default' ? tuning.reasoningEffort : undefined;

  if (provider === 'openai-compatible') {
    const endpoint = root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;
    const body: Record<string, unknown> = {
      model,
      messages: [{ role: 'system', content: systemPrompt }, ...messages],
      ...(tuning.serviceTier === 'flex' ? { service_tier: 'flex' } : {}),
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(tools.length ? {
        tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
        tool_choice: 'auto',
      } : {}),
    };
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: timeoutSignal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new ProviderHttpError(res.status, `API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
    }
    const json = await res.json() as {
      choices?: Array<{ message?: { role?: string; content?: string | Array<{ text?: string }>; tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }> } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const msg = json.choices?.[0]?.message;
    if (!msg) throw new Error('API 응답에 메시지가 비어 있습니다.');
    const text = typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content) ? msg.content.map(p => p?.text ?? '').join('') : '';
    const toolCalls: ProviderToolCall[] = (msg.tool_calls ?? []).map((tc, i) => ({
      id: tc.id || `call_${i}_${Date.now()}`,
      name: tc.function?.name || '',
      args: safeJsonParse(tc.function?.arguments),
    })).filter(tc => tc.name);
    const inputTokens = json.usage?.prompt_tokens ?? 0;
    const outputTokens = json.usage?.completion_tokens ?? 0;
    const totalTokens = json.usage?.total_tokens ?? (inputTokens + outputTokens);
    return {
      text,
      toolCalls,
      usage: { inputTokens, outputTokens, totalTokens },
      rawAssistantMessage: { role: 'assistant', content: text || null, ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}) },
    };
  }

  if (provider === 'gemini') {
    const endpoint = `${root}/models/${encodeURIComponent(model)}:generateContent`;
    const generationConfig: Record<string, unknown> = {
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(effort ? {
        thinkingConfig: {
          thinkingBudget: effort === 'none' ? 0 : effort === 'low' ? 1024 : effort === 'medium' ? 4096 : 16384,
        },
      } : {}),
    };
    const body: Record<string, unknown> = {
      system_instruction: { parts: [{ text: systemPrompt }] },
      contents: messages,
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
      ...(tools.length ? {
        tools: [{ functionDeclarations: tools.map(t => ({ name: t.name, description: t.description, parameters: cleanGeminiSchema(t.parameters) })) }],
      } : {}),
    };
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { 'x-goog-api-key': apiKey } : {}),
      },
      body: JSON.stringify(body),
      signal: timeoutSignal,
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new ProviderHttpError(res.status, `Gemini API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
    }
    const json = await res.json() as {
      candidates?: Array<{ content?: { role?: string; parts?: Array<{ text?: string; functionCall?: { name?: string; args?: Record<string, unknown> } }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };
    const content = json.candidates?.[0]?.content;
    if (!content) throw new Error('Gemini API 응답에 후보 콘텐츠가 없습니다.');
    const parts = content.parts ?? [];
    const text = parts.filter(p => typeof p.text === 'string').map(p => p.text!).join('\n');
    const toolCalls: ProviderToolCall[] = parts
      .filter(p => p.functionCall?.name)
      .map((p, i) => ({ id: `gem_${i}_${Date.now()}`, name: p.functionCall!.name!, args: safeJsonParse(p.functionCall!.args) }));
    const inputTokens = json.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = json.usageMetadata?.candidatesTokenCount ?? 0;
    const totalTokens = json.usageMetadata?.totalTokenCount ?? (inputTokens + outputTokens);
    return {
      text,
      toolCalls,
      usage: { inputTokens, outputTokens, totalTokens },
      rawAssistantMessage: { role: 'model', parts },
    };
  }

  // anthropic
  const endpoint = root.endsWith('/messages') ? root : `${root}/messages`;
  const useClaudeThinking = effort && effort !== 'none';
  const body: Record<string, unknown> = {
    model,
    max_tokens: 8192,
    system: systemPrompt,
    messages,
    ...(useClaudeThinking
      ? { thinking: { type: 'enabled', budget_tokens: effort === 'low' ? 1024 : effort === 'medium' ? 2048 : 4096 } }
      : (temp !== undefined ? { temperature: temp } : {})),
    ...(tools.length ? {
      tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
    } : {}),
  };
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(apiKey ? { 'x-api-key': apiKey } : {}),
    },
    body: JSON.stringify(body),
    signal: timeoutSignal,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new ProviderHttpError(res.status, `Anthropic API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
  }
  const json = await res.json() as {
    content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
    usage?: { input_tokens?: number; output_tokens?: number };
  };
  const blocks = json.content ?? [];
  const text = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text!).join('\n');
  const toolCalls: ProviderToolCall[] = blocks
    .filter(b => b.type === 'tool_use' && b.name)
    .map((b, i) => ({ id: b.id || `ant_${i}_${Date.now()}`, name: b.name!, args: safeJsonParse(b.input) }));
  const inputTokens = json.usage?.input_tokens ?? 0;
  const outputTokens = json.usage?.output_tokens ?? 0;
  return {
    text,
    toolCalls,
    usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
    rawAssistantMessage: { role: 'assistant', content: blocks },
  };
}

function buildCompactBriefForAgent(studio: Studio, project: Project) {
  const settings = studio.resolveProjectSettings(project);
  const style = studio.resolveProjectStyle(project);
  const brief = buildDesignBrief(project, settings, studio.store.list<GuideModule>('modules'), style ? { id: style.id, name: style.name } : null);
  return {
    systemPrompt: `${brief.instructions}\n\n[Model Prompt Rules (${brief.targetModel})]\n- Mode: ${brief.promptPolicy.mode}\n- Tag rules: ${brief.promptPolicy.tagRules.join(' ')}\n- Natural language: ${JSON.stringify(brief.promptPolicy.naturalLanguage)}\n- Eyes: ${brief.promptPolicy.eyes.join(' ')}\n\nYou are running inside NAI Studio's fast built-in agent. The target character's complete brief is ALREADY provided in the user message — do NOT waste turns calling list_characters/get_design_brief unless the user asks about a different character. Call read_module only when requested or relevant, lookup_prompt_tags only for uncertain tags, and submit the full design in one apply_character_plan call. Reply concisely in Korean when done.`,
    compactBrief: {
      projectId: brief.projectId,
      name: brief.name,
      exportName: brief.exportName,
      sourceRevision: brief.sourceRevision,
      sourceFingerprint: brief.sourceFingerprint,
      targetModel: brief.targetModel,
      promptContextFingerprint: brief.promptContextFingerprint,
      appliedStylePreset: brief.appliedStylePreset,
      settingsSummary: {
        model: settings.model,
        width: settings.width,
        height: settings.height,
        background: settings.background,
        ...(settings.background === 'custom' ? { backgroundPrompt: settings.backgroundPrompt ?? '' } : {}),
        allowAnlas: settings.allowAnlas,
        allowAiStyleEdit: settings.allowAiStyleEdit,
      },
      sheet: brief.sheet,
      existingCharacterTags: brief.existingCharacterTags,
      existingCharacterNaturalLanguage: brief.existingCharacterNaturalLanguage,
      existingNegativeTags: brief.existingNegativeTags,
      existingDesign: brief.existingDesign,
      requiredPresets: brief.requiredPresets,
      availableModules: brief.availableModules,
    },
  };
}

function buildAgentTools(studio: Studio, allowQueueGeneration: boolean): ToolDef[] {
  const tools: ToolDef[] = [
    {
      name: 'apply_character_plan',
      description: '캐릭터 디자인(7개 외형 블록·성격·자연어)과 모든 활성 감정 프리셋(구도·해상도·태그·자연어)을 한 번에 저장',
      parameters: inlineToolSchema(agentPlanSchema),
    },
    {
      name: 'lookup_prompt_tags',
      description: '불확실한 NAI/Danbooru 태그(1~30개)의 정확한 표기·뜻·별칭 조회',
      parameters: inlineToolSchema(tagLookupSchema),
    },
    {
      name: 'read_character',
      description: '다른 캐릭터의 시트·외형 태그·프리셋을 참고해야 할 때만 조회',
      parameters: inlineToolSchema(z.object({ projectId: z.string() }).strict()),
    },
    {
      name: 'list_characters',
      description: '다른 캐릭터 ID를 찾아야 할 때만 요약 목록 조회',
      parameters: inlineToolSchema(z.object({}).strict()),
    },
  ];
  if (studio.listEnabledModules().length > 0) {
    tools.unshift({
      name: 'read_module',
      description: 'availableModules에 표시된 ON 가이드 모듈 1개의 본문 읽기 (OFF 모듈은 차단됨)',
      parameters: inlineToolSchema(readModuleSchema),
    });
  }
  if (studio.store.settings.allowAiStyleEdit) {
    tools.push({
      name: 'update_style_prompts',
      description: '사용자가 화풍/퀄리티 수정을 허용했으므로 요청 시 공통 화풍·퀄리티 수정 및 프리셋 저장',
      parameters: inlineToolSchema(updateStylePromptsSchema),
    });
  }
  if (allowQueueGeneration) {
    tools.push({
      name: 'queue_generation',
      description: '사용자가 자동 생성 예약을 허용한 경우 빈 프리셋 생성 예약',
      parameters: inlineToolSchema(batchSchema),
    });
  }
  return tools;
}

async function executeAgentTool(studio: Studio, tool: string, args: Record<string, unknown>, allowQueueGeneration: boolean): Promise<{ ok: boolean; body: unknown }> {
  try {
    switch (tool) {
      case 'read_module':
        return { ok: true, body: studio.readEnabledModule(args) };
      case 'lookup_prompt_tags':
        return { ok: true, body: await lookupPromptTags(tagLookupSchema.parse(args)) };
      case 'apply_character_plan': {
        const plan = agentPlanSchema.parse(args);
        const saved = studio.saveAgentPlan(plan);
        return { ok: true, body: { ok: true, projectId: saved.id, revision: saved.revision, presetCount: saved.presets.length, promptReview: inspectPromptPlan(plan, studio.resolveProjectSettings(saved)) } };
      }
      case 'read_character': {
        const { projectId } = z.object({ projectId: z.string().min(1) }).strict().parse(args);
        const p = studio.project(projectId);
        return { ok: true, body: { id: p.id, name: p.name, sheet: p.sheet, characterTags: p.characterTags, characterNaturalLanguage: p.characterNaturalLanguage, negativeTags: p.negativeTags, design: p.design } };
      }
      case 'list_characters':
        return { ok: true, body: studio.store.list<Project>('projects').map(p => ({ id: p.id, name: p.name, folderId: p.folderId ?? null })) };
      case 'update_style_prompts':
        return { ok: true, body: studio.updateStylePromptsByAgent(args) };
      case 'queue_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 예약을 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.enqueueAgent(batchSchema.parse(args)) };
      default:
        throw new StudioError(`내장 에이전트에서 허용되지 않는 도구입니다: ${tool}`, 403);
    }
  } catch (error) {
    return { ok: false, body: { error: error instanceof Error ? error.message : '도구 실행 실패' } };
  }
}

export class LlmAgentManager {
  private readonly runs = new Map<string, { state: LlmRunState; abort: AbortController }>();
  private readonly retryDelaysMs: readonly number[];
  private readonly sleepDetectGapMs: number;

  constructor(options: { retryDelaysMs?: readonly number[]; sleepDetectGapMs?: number } = {}) {
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.sleepDetectGapMs = options.sleepDetectGapMs ?? 15_000;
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
      entry.state.completedAt = now();
      this.pushStep(entry.state, { kind: 'info', summary: '사용자가 작업을 중단했어요. 남은 캐릭터는 ‘이어서 진행’으로 재개할 수 있어요.' });
      this.persist(studio, entry.state);
    }
    return entry.state;
  }

  async testProfile(studio: Studio, profileId: string) {
    const profile = studio.store.getLlmProfile(profileId);
    if (!profile) throw new StudioError('AI API 프로필을 찾을 수 없습니다.', 404);
    const apiKey = studio.store.llmApiKey(profileId);
    const initMessages = profile.provider === 'gemini'
      ? [{ role: 'user', parts: [{ text: 'Reply with OK.' }] }]
      : [{ role: 'user', content: 'Reply with OK.' }];
    const result = await callProviderTurn(
      profile.provider, profile.baseUrl, profile.model, apiKey,
      'You are a connectivity test. Reply briefly with OK.',
      initMessages, [], AbortSignal.timeout(25_000),
      { serviceTier: profile.serviceTier, temperature: profile.temperature, reasoningEffort: profile.reasoningEffort },
    );
    return { ok: true as const, reply: result.text.trim() || 'OK', usage: result.usage };
  }

  startRun(studio: Studio, rawInput: unknown): LlmRunState {
    const input = llmRunStartSchema.parse(rawInput);
    const profiles = studio.store.listLlmProfiles();
    const baseProfile: LlmProfile | undefined = input.profileId
      ? profiles.find(p => p.id === input.profileId)
      : (profiles.find(p => p.isDefault) ?? profiles[0]);
    if (!baseProfile) throw new StudioError('먼저 [설정 → 내장 AI API]에서 사용할 API 프로필을 등록해 주세요.');
    const profile: LlmProfile = {
      ...baseProfile,
      ...(input.serviceTier !== undefined ? { serviceTier: input.serviceTier } : {}),
      ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
      ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    };
    const apiKey = studio.store.llmApiKey(profile.id);

    const targetIds = input.mode === 'single'
      ? (input.projectId ? [input.projectId] : [])
      : (input.projectIds ?? []);
    if (!targetIds.length) throw new StudioError('작업할 캐릭터를 1명 이상 선택해 주세요.');
    const uniqueIds = [...new Set(targetIds)];
    const targets = uniqueIds.map(pid => studio.project(pid));

    const runId = id();
    const abort = new AbortController();
    const concurrency = input.mode === 'folder' ? Math.min(input.concurrency ?? 2, 4) : 1;
    const state: LlmRunState = {
      id: runId,
      mode: input.mode,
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
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
      steps: [{ at: now(), kind: 'info', summary: `${profile.name} (${profile.model})로 ${targets.length}명 작업을 시작했어요.` }],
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
    const apiKey = studio.store.llmApiKey(profile.id);

    const abort = new AbortController();
    const state: LlmRunState = {
      ...existing,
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
    project: Project,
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
      const attemptStartedMs = Date.now();
      try {
        return await callProviderTurn(
          profile.provider, profile.baseUrl, profile.model, apiKey, systemPrompt, messages, tools, signal,
          { serviceTier: profile.serviceTier, temperature: profile.temperature, reasoningEffort: profile.reasoningEffort },
        );
      } catch (error) {
        if (signal.aborted) throw error;
        const elapsedMs = Date.now() - attemptStartedMs;
        const looksLikeSleepWake = elapsedMs >= this.sleepDetectGapMs;
        if (!isRetryableProviderError(error, signal) && !looksLikeSleepWake) throw error;

        let delayMs: number;
        if (looksLikeSleepWake && sleepRecoveries < maxSleepRecoveries) {
          sleepRecoveries++;
          delayMs = this.retryDelaysMs[0] ?? 3000;
          this.pushStep(state, {
            kind: 'info',
            projectId: project.id,
            projectName: project.name,
            summary: `절전 모드 복귀가 감지되었어요. 네트워크 복구를 기다린 뒤 이어서 진행해요 (${Math.max(1, Math.round(delayMs / 1000))}초 후 재시도)…`,
          });
          this.persist(studio, state);
          await sleepAbortable(delayMs, signal);
          continue;
        }

        if (retryIndex >= this.retryDelaysMs.length) throw error;
        delayMs = this.retryDelaysMs[retryIndex]!;
        retryIndex++;
        const reason = sanitizeMessage(error instanceof Error ? error.message : '연결 끊김', apiKey);
        this.pushStep(state, {
          kind: 'info',
          projectId: project.id,
          projectName: project.name,
          summary: `연결 끊김·일시 오류 복구 중 (${retryIndex}/${this.retryDelaysMs.length} · ${Math.max(1, Math.round(delayMs / 1000))}초 후 재시도): ${reason.slice(0, 120)}`,
        });
        this.persist(studio, state);
        await sleepAbortable(delayMs, signal);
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
    const { systemPrompt, compactBrief } = buildCompactBriefForAgent(studio, freshProject);
    const tools = buildAgentTools(studio, allowQueueGeneration);
    const userText = `사용자 지시:\n${instruction}\n\n대상 캐릭터 작업 브리프(JSON):\n${JSON.stringify(compactBrief)}`;
    const messages: unknown[] = profile.provider === 'gemini'
      ? [{ role: 'user', parts: [{ text: userText }] }]
      : [{ role: 'user', content: userText }];

    let finalReply = '';
    for (let turn = 1; turn <= profile.maxTurns; turn++) {
      if (signal.aborted) throw new Error('작업이 중단되었습니다.');
      const res = await this.callTurnWithSleepRetry(studio, profile, apiKey, project, systemPrompt, messages, tools, state, signal);
      state.usage.inputTokens += res.usage.inputTokens;
      state.usage.outputTokens += res.usage.outputTokens;
      state.usage.totalTokens += res.usage.totalTokens;
      messages.push(res.rawAssistantMessage);

      if (res.text.trim()) finalReply = res.text.trim();
      if (!res.toolCalls.length) {
        this.pushStep(state, { kind: 'assistant', projectId: project.id, projectName: project.name, summary: finalReply || '응답을 마쳤어요.' });
        return finalReply;
      }

      const geminiResponses: unknown[] = [];
      const anthropicResponses: unknown[] = [];
      for (const tc of res.toolCalls) {
        if (signal.aborted) throw new Error('작업이 중단되었습니다.');
        this.pushStep(state, { kind: 'tool_call', projectId: project.id, projectName: project.name, tool: tc.name, summary: `${tc.name} 호출` });
        const result = await executeAgentTool(studio, tc.name, tc.args, allowQueueGeneration);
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
        } else if (profile.provider === 'gemini') {
          geminiResponses.push({ functionResponse: { name: tc.name, response: result.ok ? { result: result.body } : result.body } });
        } else {
          anthropicResponses.push({ type: 'tool_result', tool_use_id: tc.id, content: resultJson, ...(result.ok ? {} : { is_error: true }) });
        }
      }
      if (profile.provider === 'gemini') messages.push({ role: 'user', parts: geminiResponses });
      if (profile.provider === 'anthropic') messages.push({ role: 'user', content: anthropicResponses });
    }
    this.pushStep(state, { kind: 'info', projectId: project.id, projectName: project.name, summary: `최대 턴(${profile.maxTurns}회)에 도달해 종료했어요.` });
    return finalReply || '최대 턴에 도달했습니다.';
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
      state.completedAt = now();
      this.persist(studio, state);
    }
  }
}
