import { createSign } from 'node:crypto';
import { z } from 'zod';
import { CopilotRuntimeManager, type CopilotAuthFlowState, type CopilotModelSummary, type CopilotStatusSummary, type CopilotToolSpec } from './copilot-runtime.js';
import type { Asset, GeminiSafetyThreshold, GuideModule, Job, LlmProfile, LlmProviderKind, LlmReasoningEffort, LlmRunState, LlmRunStep, LlmServiceTier, Project, VertexAuthMode } from '../shared/types.js';
import { Studio, StudioError } from './studio.js';
import { id, now } from './store.js';
import { buildDesignBrief, DESIGN_WORKFLOW } from './design-workflow.js';
import { designSourceFingerprint, promptContextFingerprint } from './design.js';
import { inlineToolSchema, mcpFolderId } from './mcp-schema.js';
import { agentPlanSchema, batchSchema, exportSchema, folderListSchema, folderSchema, manageReferencesSchema, moveProjectsSchema, projectCreateSchema, readModuleSchema, renamePresetsSchema, setPresetSeedSchema, updateStylePromptsSchema, validateAgentTags } from './validation.js';
import { addPresetPackSchema } from './validation.js';
import { BUILTIN_PRESET_CATALOG_MODULE_ID } from './preset-catalog.js';
import { lookupPromptTags, tagLookupSchema } from './tag-lookup.js';
import { inspectPromptPlan } from './prompt-policy.js';
import { resolveFolderPoseGuardMode } from './pose-policy.js';
import { renderRisuPresetMessages, type RisuStructuredMessage } from './risup.js';

const serviceTierSchema = z.enum(['auto', 'flex']);
const vertexAuthModeSchema = z.enum(['api-key', 'service-account']);
const reasoningEffortSchema = z.enum(['default', 'none', 'low', 'medium', 'high']);
const geminiSafetyThresholdSchema = z.enum(['default', 'BLOCK_MEDIUM_AND_ABOVE', 'BLOCK_ONLY_HIGH', 'BLOCK_NONE', 'OFF']);
const temperatureSchema = z.number().min(0).max(2).nullable();
const topPSchema = z.number().min(0).max(1).nullable();
const maxTokensSchema = z.number().int().min(256).max(65536).nullable();
const penaltySchema = z.number().min(-2).max(2).nullable();

const isValidHttpUrl = (v: string) => {
  try { const u = new URL(v); return u.protocol === 'https:' || u.protocol === 'http:'; } catch { return false; }
};

export function validateServiceAccountJsonText(raw: string): { client_email: string; private_key: string; project_id?: string; token_uri?: string; private_key_id?: string } {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new StudioError('Vertex 서비스 계정 JSON 형식이 올바르지 않습니다. GCP에서 다운로드한 JSON 원문을 그대로 붙여넣어 주세요.');
  }
  const client_email = typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '';
  const private_key = typeof parsed.private_key === 'string' ? parsed.private_key.replace(/\\n/g, '\n').trim() : '';
  const project_id = typeof parsed.project_id === 'string' ? parsed.project_id.trim() : undefined;
  const token_uri = typeof parsed.token_uri === 'string' && isValidHttpUrl(parsed.token_uri.trim()) ? parsed.token_uri.trim() : undefined;
  const private_key_id = typeof parsed.private_key_id === 'string' ? parsed.private_key_id.trim() : undefined;
  if (!client_email || !private_key || !private_key.includes('PRIVATE KEY')) {
    throw new StudioError('Vertex 서비스 계정 JSON에 client_email 또는 private_key가 누락되어 있습니다.');
  }
  return { client_email, private_key, project_id, token_uri, private_key_id };
}

const copilotIntegrationIdSchema = z.string().max(256).regex(/^[\x20-\x7e]*$/, 'Copilot Integration ID는 줄바꿈 없는 ASCII 문자열이어야 합니다.').transform(value => value.trim());

export const llmProfileCreateSchema = z.object({
  name: z.string().trim().min(1).max(120),
  provider: z.enum(['openai-compatible', 'gemini', 'vertex', 'anthropic', 'github-copilot']),
  baseUrl: z.string().trim().max(500).default(''),
  model: z.string().trim().min(1).max(200),
  apiKey: z.string().max(16384).default(''),
  copilotIntegrationId: copilotIntegrationIdSchema.optional(),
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
  if (val.provider !== 'vertex' && val.provider !== 'github-copilot' && (!val.baseUrl || !isValidHttpUrl(val.baseUrl))) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseUrl'], message: '올바른 http:// 또는 https:// API 주소를 입력해 주세요.' });
  }
  if (val.provider === 'vertex' && val.baseUrl && !isValidHttpUrl(val.baseUrl)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseUrl'], message: '올바른 http:// 또는 https:// API 주소를 입력해 주세요.' });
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
  copilotIntegrationId: copilotIntegrationIdSchema.optional(),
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
  if (val.baseUrl !== undefined && val.baseUrl !== '' && !isValidHttpUrl(val.baseUrl)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['baseUrl'], message: '올바른 http:// 또는 https:// API 주소를 입력해 주세요.' });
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

interface TurnTuningOptions {
  copilotIntegrationId?: string;
  vertexAuthMode?: VertexAuthMode;
  vertexProjectId?: string;
  vertexLocation?: string;
  serviceTier?: LlmServiceTier;
  temperature?: number | null;
  topP?: number | null;
  maxTokens?: number | null;
  frequencyPenalty?: number | null;
  presencePenalty?: number | null;
  reasoningEffort?: LlmReasoningEffort;
  geminiSafetyThreshold?: GeminiSafetyThreshold;
  streaming?: boolean;
}

interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

interface ProviderToolCall {
  id: string;
  callId?: string;
  name: string;
  args: Record<string, unknown>;
}

interface ProviderTurnResult {
  text: string;
  toolCalls: ProviderToolCall[];
  finishReason?: string;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number };
  rawAssistantMessage: unknown;
}

const isGeminiFamily = (provider: LlmProviderKind) => provider === 'gemini' || provider === 'vertex';

function sanitizeMessage(msg: string, secret: string): string {
  let out = msg;
  if (secret && secret.length >= 4) out = out.split(secret).join('[REDACTED]');
  out = out.replace(/-----BEGIN [A-Z ]+-----[\s\S]*?-----END [A-Z ]+-----/g, '[REDACTED_PRIVATE_KEY]');
  return out.length > 500 ? `${out.slice(0, 500)}…` : out;
}

const vertexTokenCache = new Map<string, { token: string; expiresAt: number }>();

function base64UrlEncode(input: string | Buffer): string {
  return Buffer.from(input).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export async function getVertexAccessToken(
  sa: { client_email: string; private_key: string; token_uri?: string; private_key_id?: string },
  signal: AbortSignal,
): Promise<string> {
  const cacheKey = `${sa.client_email}:${sa.private_key_id ?? ''}`;
  const cached = vertexTokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt - 60_000) {
    return cached.token;
  }
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + 3600;
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT', ...(sa.private_key_id ? { kid: sa.private_key_id } : {}) }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: 'https://www.googleapis.com/auth/cloud-platform',
    aud: tokenUri,
    iat,
    exp,
  }));
  const unsigned = `${header}.${claim}`;
  const signer = createSign('RSA-SHA256');
  signer.update(unsigned);
  signer.end();
  const signature = base64UrlEncode(signer.sign(sa.private_key));
  const assertion = `${unsigned}.${signature}`;

  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });
  const res = await fetch(tokenUri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    signal,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new ProviderHttpError(res.status, `Vertex OAuth 토큰 발급 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, sa.private_key)}`);
  }
  const json = await res.json() as { access_token?: string; expires_in?: number };
  if (!json.access_token) throw new Error('Vertex OAuth 응답에 access_token이 없습니다.');
  vertexTokenCache.set(cacheKey, {
    token: json.access_token,
    expiresAt: Date.now() + (json.expires_in ?? 3600) * 1000,
  });
  return json.access_token;
}

export function resolveVertexEndpoint(
  baseUrl: string,
  model: string,
  options: { useServiceAccount: boolean; projectId?: string; location?: string },
): string {
  const root = baseUrl.trim().replace(/\/+$/, '');
  const encodedModel = encodeURIComponent(model);
  const location = (options.location?.trim() || 'global');
  const projectId = options.projectId?.trim() || '';

  if (root && /:generateContent$/i.test(root)) return root;
  const isDefaultRoot = !root || /^https:\/\/(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com\/v1(?:beta1)?(?:\/publishers\/google)?$/i.test(root);
  if (!isDefaultRoot) {
    return root.endsWith('/models') ? `${root}/${encodedModel}:generateContent` : `${root}/models/${encodedModel}:generateContent`;
  }

  if (options.useServiceAccount || projectId) {
    if (!projectId) throw new StudioError('Vertex 서비스 계정 모드에는 GCP 프로젝트 ID가 필요합니다.');
    const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
    return `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodedModel}:generateContent`;
  }
  // Vertex AI Express Mode (API Key only, no project_id required)
  return `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodedModel}:generateContent`;
}

const GEMINI_SCHEMA_ALLOWED_KEYS = new Set([
  'type',
  'description',
  'enum',
  'nullable',
  'items',
  'properties',
  'required',
  'format',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
]);

/**
 * Strict OpenAPI 3.0 Schema sanitizer for both Google Gemini API and Vertex AI.
 * Eliminates every field that causes Vertex 400 INVALID_ARGUMENT (additionalProperties, $schema, exclusiveMinimum,
 * multipleOf, pattern, anyOf/oneOf null unions, empty OBJECT properties, and invalid required entries).
 */
export function cleanGeminiSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(cleanGeminiSchema);
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;

  for (const unionKey of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(src[unionKey])) {
      const branches = src[unionKey] as Array<Record<string, unknown>>;
      const nonNull = branches.filter(b => b && b.type !== 'null');
      const hasNull = nonNull.length < branches.length;
      if (nonNull.length >= 1) {
        const merged: Record<string, unknown> = { ...src, ...nonNull[0] };
        delete merged.anyOf;
        delete merged.oneOf;
        if (hasNull) merged.nullable = true;
        return cleanGeminiSchema(merged);
      }
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(src)) {
    if (k === 'exclusiveMinimum' && typeof v === 'number') {
      if (out.minimum === undefined) out.minimum = src.type === 'integer' ? Math.floor(v) + 1 : v;
      continue;
    }
    if (!GEMINI_SCHEMA_ALLOWED_KEYS.has(k)) continue;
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
    if (k === 'properties' && v && typeof v === 'object' && !Array.isArray(v)) {
      const cleanedProps: Record<string, unknown> = {};
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        cleanedProps[pk] = cleanGeminiSchema(pv);
      }
      if (Object.keys(cleanedProps).length > 0) out.properties = cleanedProps;
      continue;
    }
    out[k] = cleanGeminiSchema(v);
  }
  if (out.type === 'OBJECT') {
    const propKeys = out.properties && typeof out.properties === 'object'
      ? new Set(Object.keys(out.properties as Record<string, unknown>))
      : new Set<string>();
    if (Array.isArray(out.required)) {
      const validReq = (out.required as unknown[]).filter(r => typeof r === 'string' && propKeys.has(r));
      if (validReq.length > 0) out.required = validReq;
      else delete out.required;
    }
    if (propKeys.size === 0) {
      delete out.properties;
      delete out.required;
    }
  }
  return out;
}

function buildGeminiFunctionDeclaration(tool: ToolDef): Record<string, unknown> {
  const cleaned = cleanGeminiSchema(tool.parameters) as Record<string, unknown> | undefined;
  const props = cleaned?.properties && typeof cleaned.properties === 'object' ? cleaned.properties as Record<string, unknown> : undefined;
  const hasProps = Boolean(props && Object.keys(props).length > 0);
  return {
    name: tool.name,
    description: tool.description,
    ...(hasProps ? { parameters: cleaned } : {}),
  };
}

function makeGeminiFunctionResponse(tc: ProviderToolCall, result: { ok: boolean; body: unknown }) {
  const isPlainObj = Boolean(result.body && typeof result.body === 'object' && !Array.isArray(result.body));
  const response = result.ok
    ? { result: result.body }
    : (isPlainObj ? result.body : { error: String(result.body ?? '도구 실행 실패') });
  return {
    functionResponse: {
      ...(tc.callId ? { id: tc.callId } : {}),
      name: tc.name,
      response,
    },
  };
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

function isEventStreamResponse(res: Response): boolean {
  const ct = (res.headers.get('content-type') ?? '').toLowerCase();
  return ct.includes('text/event-stream');
}

function formatElapsedShort(startedAtMs: number): string {
  const sec = Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000));
  if (sec < 60) return `${sec}초`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}분 ${String(rem).padStart(2, '0')}초`;
}

function mergeOpenRouterReasoningDetails(
  target: Array<Record<string, unknown>>,
  incoming: Array<Record<string, unknown>>,
): number {
  let addedChars = 0;
  for (const raw of incoming) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw;
    const type = typeof item.type === 'string' ? item.type : '';
    const idx = typeof item.index === 'number' ? item.index : undefined;
    const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;

    let match: Record<string, unknown> | undefined;
    if (idx !== undefined) {
      match = target.find(t => t.index === idx && (!type || t.type === type) && (!itemId || !t.id || t.id === itemId));
    } else if (itemId) {
      match = target.find(t => t.id === itemId && (!type || t.type === type));
    } else if (type && type !== 'reasoning.encrypted') {
      const last = target[target.length - 1];
      if (last && last.type === type && last.index === undefined && !last.id) match = last;
    }

    if (match) {
      if (typeof item.text === 'string') {
        match.text = `${typeof match.text === 'string' ? match.text : ''}${item.text}`;
        addedChars += item.text.length;
      }
      if (typeof item.summary === 'string') {
        match.summary = `${typeof match.summary === 'string' ? match.summary : ''}${item.summary}`;
        addedChars += item.summary.length;
      }
      if (typeof item.data === 'string') {
        match.data = `${typeof match.data === 'string' ? match.data : ''}${item.data}`;
      }
      for (const [k, v] of Object.entries(item)) {
        if (k === 'text' || k === 'summary' || k === 'data' || v === undefined) continue;
        match[k] = v;
      }
    } else {
      if (typeof item.text === 'string') addedChars += item.text.length;
      if (typeof item.summary === 'string') addedChars += item.summary.length;
      target.push({ ...item });
    }
  }
  return addedChars;
}

/**
 * Reads an SSE response stream while resetting an idle timeout on EVERY received network chunk
 * (including keep-alive comments like `: OPENROUTER PROCESSING`), so long reasoning/outputs never
 * hit a hard 5-minute cutoff while genuinely dead connections still fail fast and retry.
 */
async function readSseStream(
  res: Response,
  signal: AbortSignal,
  idleTimeoutMs: number,
  onEvent: (data: string, eventName: string) => void,
  onComment?: (comment: string) => void,
): Promise<void> {
  if (!res.body) throw new Error('스트리밍 응답 본문이 비어 있습니다.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  const dispatchFrame = (frame: string) => {
    const lines = frame.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of lines) {
      if (!line) continue;
      if (line.startsWith(':')) {
        onComment?.(line.slice(1).trim());
        continue;
      }
      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim() || 'message';
      } else if (line.startsWith('data:')) {
        const val = line.slice(5);
        dataLines.push(val.startsWith(' ') ? val.slice(1) : val);
      }
    }
    if (dataLines.length > 0) {
      onEvent(dataLines.join('\n'), eventName);
    }
  };

  const readWithIdleTimeout = (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    if (signal.aborted) return Promise.reject(new Error('작업이 중단되었습니다.'));
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        void reader.cancel().catch(() => {});
        reject(new Error('작업이 중단되었습니다.'));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        void reader.cancel().catch(() => {});
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        reject(err);
      }, idleTimeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      reader.read().then(
        chunk => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(chunk);
        },
        err => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        },
      );
    });
  };

  try {
    for (;;) {
      const { value, done } = await readWithIdleTimeout();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sepIdx: number;
      while ((sepIdx = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const frame = buffer.slice(0, sepIdx);
        const match = buffer.slice(sepIdx).match(/^\r?\n\r?\n/)!;
        buffer = buffer.slice(sepIdx + match[0].length);
        dispatchFrame(frame);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) dispatchFrame(buffer);
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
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
  onProgress?: (status: string) => void,
): Promise<ProviderTurnResult> {
  const useStreaming = tuning.streaming === true;
  const headerTimeoutMs = (useStreaming || tuning.serviceTier === 'flex') ? 300_000 : 240_000;
  const streamIdleTimeoutMs = 300_000;
  const turnStartedAt = Date.now();
  let lastProgressAt = 0;
  const reportProgress = (status: string, force = false) => {
    if (!onProgress) return;
    const nowMs = Date.now();
    if (!force && nowMs - lastProgressAt < 350) return;
    lastProgressAt = nowMs;
    onProgress(status);
  };
  reportProgress(useStreaming ? '서버 응답 대기 중… (스트리밍 연결)' : '서버 응답 대기 중… (일반 모드)', true);
  // For streaming, apply timeout ONLY to initial headers (so active streams aren't killed after 5 min);
  // for non-streaming, keep timeout across full response body.
  const fetchSignal = useStreaming
    ? AbortSignal.any([signal, AbortSignal.timeout(headerTimeoutMs)])
    : AbortSignal.any([signal, AbortSignal.timeout(headerTimeoutMs)]);
  const root = baseUrl.replace(/\/+$/, '');
  const temp = tuning.temperature !== undefined && tuning.temperature !== null ? tuning.temperature : undefined;
  const topP = tuning.topP !== undefined && tuning.topP !== null ? tuning.topP : undefined;
  const maxTokens = tuning.maxTokens !== undefined && tuning.maxTokens !== null ? tuning.maxTokens : undefined;
  const freqPen = tuning.frequencyPenalty !== undefined && tuning.frequencyPenalty !== null ? tuning.frequencyPenalty : undefined;
  const presPen = tuning.presencePenalty !== undefined && tuning.presencePenalty !== null ? tuning.presencePenalty : undefined;
  const effort = tuning.reasoningEffort && tuning.reasoningEffort !== 'default' ? tuning.reasoningEffort : undefined;
  const safetyThreshold = tuning.geminiSafetyThreshold && tuning.geminiSafetyThreshold !== 'default' ? tuning.geminiSafetyThreshold : undefined;

  if (provider === 'openai-compatible') {
    const endpoint = root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;
    const integrationHeaders: Record<string, string> = tuning.copilotIntegrationId
      ? { 'Copilot-Integration-Id': tuning.copilotIntegrationId } : {};
    const baseBody: Record<string, unknown> = {
      model,
      messages: [{ role: 'system', content: systemPrompt }, ...messages],
      ...(tuning.serviceTier === 'flex' ? { service_tier: 'flex' } : {}),
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(topP !== undefined ? { top_p: topP } : {}),
      ...(maxTokens !== undefined ? { max_tokens: maxTokens } : {}),
      ...(freqPen !== undefined ? { frequency_penalty: freqPen } : {}),
      ...(presPen !== undefined ? { presence_penalty: presPen } : {}),
      ...(effort ? { reasoning_effort: effort } : {}),
      ...(tools.length ? {
        tools: tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } })),
        tool_choice: 'auto',
      } : {}),
    };
    const sendOpenAi = (includeUsageOption: boolean) => {
      const body: Record<string, unknown> = {
        ...baseBody,
        ...(useStreaming ? { stream: true, ...(includeUsageOption ? { stream_options: { include_usage: true } } : {}) } : {}),
      };
      return fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(useStreaming ? { Accept: 'text/event-stream, application/json' } : {}),
          ...integrationHeaders,
          ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        // When streaming, detach header timeout once headers arrive by using user signal for fetch if needed;
        // AbortSignal.timeout only fires before completion, so pass signal directly when streaming and race headers separately!
        signal: useStreaming ? signal : fetchSignal,
      });
    };

    const fetchWithHeaderTimeout = async (includeUsageOption: boolean): Promise<Response> => {
      if (!useStreaming) return sendOpenAi(includeUsageOption);
      const headerCtrl = new AbortController();
      const onUserAbort = () => headerCtrl.abort(signal.reason);
      if (signal.aborted) headerCtrl.abort(signal.reason);
      else signal.addEventListener('abort', onUserAbort, { once: true });
      const headerTimer = setTimeout(() => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        headerCtrl.abort(err);
      }, headerTimeoutMs);
      try {
        const body: Record<string, unknown> = {
          ...baseBody,
          stream: true,
          ...(includeUsageOption ? { stream_options: { include_usage: true } } : {}),
        };
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream, application/json',
            ...integrationHeaders,
            ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
          },
          body: JSON.stringify(body),
          signal: headerCtrl.signal,
        });
        clearTimeout(headerTimer);
        return res;
      } catch (err) {
        clearTimeout(headerTimer);
        if (headerCtrl.signal.aborted && headerCtrl.signal.reason instanceof Error) throw headerCtrl.signal.reason;
        throw err;
      } finally {
        signal.removeEventListener('abort', onUserAbort);
      }
    };

    let res = await fetchWithHeaderTimeout(true);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (useStreaming && res.status === 400 && /stream_options/i.test(errText)) {
        res = await fetchWithHeaderTimeout(false);
        if (!res.ok) {
          const retryErr = await res.text().catch(() => '');
          throw new ProviderHttpError(res.status, `API 오류 (${res.status}): ${sanitizeMessage(retryErr || res.statusText, apiKey)}`);
        }
      } else {
        throw new ProviderHttpError(res.status, `API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
      }
    }

    if (useStreaming && isEventStreamResponse(res)) {
      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      const reasoningContentParts: string[] = [];
      const reasoningDetails: Array<Record<string, unknown>> = [];
      let finishReason: string | undefined;
      let inputTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      let textChars = 0;
      let reasoningChars = 0;
      let toolArgChars = 0;
      let lastToolName = '';
      const toolMap = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>();
      let sawChunk = false;

      reportProgress(`스트리밍 수신 시작… (${formatElapsedShort(turnStartedAt)})`, true);

      await readSseStream(
        res,
        signal,
        streamIdleTimeoutMs,
        rawData => {
          const trimmed = rawData.trim();
          if (!trimmed || trimmed === '[DONE]') return;
          let chunk: {
            error?: { message?: string; code?: number };
            choices?: Array<{
              finish_reason?: string | null;
              delta?: {
                content?: string | Array<{ text?: string }> | null;
                reasoning?: string | null;
                reasoning_content?: string | null;
                reasoning_details?: Array<Record<string, unknown>>;
                tool_calls?: Array<{
                  index?: number;
                  id?: string;
                  type?: string;
                  function?: { name?: string; arguments?: string };
                }>;
              };
            }>;
            usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
          };
          try {
            chunk = JSON.parse(trimmed) as typeof chunk;
          } catch {
            return;
          }
          sawChunk = true;
          if (chunk.error?.message) {
            throw new ProviderHttpError(typeof chunk.error.code === 'number' ? chunk.error.code : 500, `API 오류: ${sanitizeMessage(chunk.error.message, apiKey)}`);
          }
          if (chunk.usage) {
            if (typeof chunk.usage.prompt_tokens === 'number') inputTokens = chunk.usage.prompt_tokens;
            if (typeof chunk.usage.completion_tokens === 'number') outputTokens = chunk.usage.completion_tokens;
            totalTokens = typeof chunk.usage.total_tokens === 'number' ? chunk.usage.total_tokens : (inputTokens + outputTokens);
          }
          const choice = chunk.choices?.[0];
          if (!choice) return;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta;
          if (!delta) return;

          if (Array.isArray(delta.reasoning_details) && delta.reasoning_details.length > 0) {
            reasoningChars += mergeOpenRouterReasoningDetails(reasoningDetails, delta.reasoning_details);
          }
          if (typeof delta.reasoning === 'string' && delta.reasoning) {
            reasoningParts.push(delta.reasoning);
            reasoningChars += delta.reasoning.length;
          }
          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
            reasoningContentParts.push(delta.reasoning_content);
            reasoningChars += delta.reasoning_content.length;
          }

          if (typeof delta.content === 'string' && delta.content) {
            textParts.push(delta.content);
            textChars += delta.content.length;
          } else if (Array.isArray(delta.content)) {
            for (const part of delta.content) {
              if (part?.text) {
                textParts.push(part.text);
                textChars += part.text.length;
              }
            }
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const tc of delta.tool_calls) {
              const idx = typeof tc.index === 'number'
                ? tc.index
                : (tc.id ? toolMap.size : Math.max(0, toolMap.size - 1));
              const existing = toolMap.get(idx) ?? {
                id: tc.id || `call_${idx}_${Date.now()}`,
                type: 'function' as const,
                function: { name: '', arguments: '' },
              };
              if (tc.id) existing.id = tc.id;
              if (tc.function?.name) {
                existing.function.name += tc.function.name;
                lastToolName = existing.function.name;
              }
              if (tc.function?.arguments) {
                existing.function.arguments += tc.function.arguments;
                toolArgChars += tc.function.arguments.length;
              }
              toolMap.set(idx, existing);
            }
          }

          const elapsed = formatElapsedShort(turnStartedAt);
          if (toolMap.size > 0) {
            const extra = toolMap.size > 1 ? ` 외 ${toolMap.size - 1}건` : '';
            reportProgress(`도구 작성 중: ${lastToolName || '호출 준비'}${extra} (${toolArgChars.toLocaleString()}자 · ${elapsed})`);
          } else if (textChars > 0) {
            reportProgress(`답변 작성 중… (${textChars.toLocaleString()}자 · ${elapsed})`);
          } else if (reasoningChars > 0 || reasoningDetails.length > 0) {
            reportProgress(`모델 추론 중… (${reasoningChars > 0 ? `${reasoningChars.toLocaleString()}자 · ` : ''}${elapsed})`);
          }
        },
        () => {
          const elapsed = formatElapsedShort(turnStartedAt);
          if (toolMap.size > 0) {
            const extra = toolMap.size > 1 ? ` 외 ${toolMap.size - 1}건` : '';
            reportProgress(`도구 작성 중: ${lastToolName || '호출 준비'}${extra} (${toolArgChars.toLocaleString()}자 · ${elapsed})`);
          } else if (textChars > 0) {
            reportProgress(`답변 작성 중… (${textChars.toLocaleString()}자 · ${elapsed})`);
          } else if (reasoningChars > 0) {
            reportProgress(`모델 추론 중… (${reasoningChars.toLocaleString()}자 · ${elapsed})`);
          } else {
            reportProgress(`모델 추론·처리 중… (연결 유지 · ${elapsed})`);
          }
        },
      );

      if (!sawChunk) throw new Error('API 스트리밍 응답이 비어 있습니다.');
      const text = textParts.join('');
      const reasoning = reasoningParts.join('');
      const reasoningContent = reasoningContentParts.join('');
      const assembledRawToolCalls = [...toolMap.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, v]) => v)
        .filter(tc => tc.function.name);
      const toolCalls: ProviderToolCall[] = assembledRawToolCalls.map(tc => ({
        id: tc.id,
        name: tc.function.name,
        args: safeJsonParse(tc.function.arguments),
      }));
      return {
        text,
        toolCalls,
        finishReason,
        usage: { inputTokens, outputTokens, totalTokens: totalTokens || (inputTokens + outputTokens) },
        rawAssistantMessage: {
          role: 'assistant',
          content: text || null,
          ...(assembledRawToolCalls.length ? { tool_calls: assembledRawToolCalls } : {}),
          ...(reasoningDetails.length ? { reasoning_details: reasoningDetails } : {}),
          ...(reasoning ? { reasoning } : {}),
          ...(reasoningContent ? { reasoning_content: reasoningContent } : {}),
        },
      };
    }

    const json = await res.json() as {
      choices?: Array<{
        finish_reason?: string;
        message?: {
          role?: string;
          content?: string | Array<{ text?: string }>;
          reasoning?: string | null;
          reasoning_content?: string | null;
          reasoning_details?: Array<Record<string, unknown>>;
          tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
        };
      }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const choice = json.choices?.[0];
    const msg = choice?.message;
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
      finishReason: choice?.finish_reason,
      usage: { inputTokens, outputTokens, totalTokens },
      rawAssistantMessage: {
        role: 'assistant',
        content: text || null,
        ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
        ...(Array.isArray(msg.reasoning_details) && msg.reasoning_details.length ? { reasoning_details: msg.reasoning_details } : {}),
        ...(typeof msg.reasoning === 'string' && msg.reasoning ? { reasoning: msg.reasoning } : {}),
        ...(typeof msg.reasoning_content === 'string' && msg.reasoning_content ? { reasoning_content: msg.reasoning_content } : {}),
      },
    };
  }

  if (provider === 'gemini' || provider === 'vertex') {
    const isVertex = provider === 'vertex';
    const trimmedKey = apiKey.trim();
    const useServiceAccount = isVertex && (tuning.vertexAuthMode === 'service-account' || trimmedKey.startsWith('{'));
    let endpoint: string;
    const reqHeaders: Record<string, string> = { 'Content-Type': 'application/json' };
    if (isVertex) {
      if (useServiceAccount) {
        const sa = validateServiceAccountJsonText(trimmedKey);
        const accessToken = await getVertexAccessToken(sa, fetchSignal);
        endpoint = resolveVertexEndpoint(baseUrl, model, {
          useServiceAccount: true,
          projectId: tuning.vertexProjectId || sa.project_id,
          location: tuning.vertexLocation,
        });
        reqHeaders.Authorization = `Bearer ${accessToken}`;
      } else {
        endpoint = resolveVertexEndpoint(baseUrl, model, {
          useServiceAccount: false,
          projectId: tuning.vertexProjectId,
          location: tuning.vertexLocation,
        });
        if (trimmedKey) reqHeaders['x-goog-api-key'] = trimmedKey;
      }
    } else {
      endpoint = `${root}/models/${encodeURIComponent(model)}:generateContent`;
      if (trimmedKey) reqHeaders['x-goog-api-key'] = trimmedKey;
    }
    if (useStreaming) {
      endpoint = endpoint.replace(/:generateContent$/i, ':streamGenerateContent?alt=sse');
      reqHeaders.Accept = 'text/event-stream, application/json';
    }

    const buildThinkingConfig = (): Record<string, unknown> | undefined => {
      if (!effort) return undefined;
      if (/gemini-3/i.test(model)) {
        if (effort === 'none') return undefined;
        return { thinkingLevel: effort === 'low' ? 'LOW' : effort === 'medium' ? 'MEDIUM' : 'HIGH' };
      }
      if (effort === 'none') {
        // Gemini 2.5 Pro rejects thinkingBudget: 0 with HTTP 400 INVALID_ARGUMENT
        return /pro/i.test(model) ? undefined : { thinkingBudget: 0 };
      }
      return { thinkingBudget: effort === 'low' ? 1024 : effort === 'medium' ? 4096 : 16384 };
    };
    const thinkingConfig = buildThinkingConfig();
    const generationConfig: Record<string, unknown> = {
      ...(temp !== undefined ? { temperature: temp } : {}),
      ...(topP !== undefined ? { topP } : {}),
      ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
      ...(thinkingConfig ? { thinkingConfig } : {}),
    };
    const safetySettings = safetyThreshold
      ? [
          { category: 'HARM_CATEGORY_HARASSMENT', threshold: safetyThreshold },
          { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: safetyThreshold },
          { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: safetyThreshold },
          { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: safetyThreshold },
        ]
      : undefined;
    const body: Record<string, unknown> = {
      ...(systemPrompt.trim() ? { systemInstruction: { role: 'user', parts: [{ text: systemPrompt }] } } : {}),
      contents: messages,
      ...(Object.keys(generationConfig).length ? { generationConfig } : {}),
      ...(safetySettings ? { safetySettings } : {}),
      ...(tools.length ? {
        tools: [{ functionDeclarations: tools.map(buildGeminiFunctionDeclaration) }],
      } : {}),
    };

    const res = await (async () => {
      if (!useStreaming) {
        return fetch(endpoint, { method: 'POST', headers: reqHeaders, body: JSON.stringify(body), signal: fetchSignal });
      }
      const headerCtrl = new AbortController();
      const onUserAbort = () => headerCtrl.abort(signal.reason);
      if (signal.aborted) headerCtrl.abort(signal.reason);
      else signal.addEventListener('abort', onUserAbort, { once: true });
      const headerTimer = setTimeout(() => {
        const err = new Error('The operation was aborted due to timeout');
        err.name = 'TimeoutError';
        headerCtrl.abort(err);
      }, headerTimeoutMs);
      try {
        const response = await fetch(endpoint, { method: 'POST', headers: reqHeaders, body: JSON.stringify(body), signal: headerCtrl.signal });
        clearTimeout(headerTimer);
        return response;
      } catch (err) {
        clearTimeout(headerTimer);
        if (headerCtrl.signal.aborted && headerCtrl.signal.reason instanceof Error) throw headerCtrl.signal.reason;
        throw err;
      } finally {
        signal.removeEventListener('abort', onUserAbort);
      }
    })();

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new ProviderHttpError(res.status, `${isVertex ? 'Vertex AI' : 'Gemini'} API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
    }

    type GeminiPart = {
      text?: string;
      thought?: boolean;
      thoughtSignature?: string;
      functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
    };
    type GeminiPayload = {
      candidates?: Array<{ finishReason?: string; content?: { role?: string; parts?: GeminiPart[] } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number };
    };

    if (useStreaming && isEventStreamResponse(res)) {
      const parts: GeminiPart[] = [];
      let finishReason: string | undefined;
      let inputTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      let thoughtChars = 0;
      let textChars = 0;
      let fnCount = 0;
      let lastFnName = '';

      reportProgress(`스트리밍 수신 시작… (${formatElapsedShort(turnStartedAt)})`, true);

      await readSseStream(
        res,
        signal,
        streamIdleTimeoutMs,
        rawData => {
          const trimmed = rawData.trim();
          if (!trimmed || trimmed === '[DONE]') return;
          let chunk: GeminiPayload;
          try { chunk = JSON.parse(trimmed) as GeminiPayload; } catch { return; }
          if (chunk.usageMetadata) {
            if (typeof chunk.usageMetadata.promptTokenCount === 'number') inputTokens = chunk.usageMetadata.promptTokenCount;
            if (typeof chunk.usageMetadata.candidatesTokenCount === 'number') outputTokens = chunk.usageMetadata.candidatesTokenCount;
            totalTokens = typeof chunk.usageMetadata.totalTokenCount === 'number' ? chunk.usageMetadata.totalTokenCount : (inputTokens + outputTokens);
          }
          const cand = chunk.candidates?.[0];
          if (!cand) return;
          if (cand.finishReason) finishReason = cand.finishReason;
          for (const part of cand.content?.parts ?? []) {
            if (part.functionCall?.name) {
              fnCount++;
              lastFnName = part.functionCall.name;
            } else if (typeof part.text === 'string') {
              if (part.thought) thoughtChars += part.text.length;
              else textChars += part.text.length;
            }
            const prev = parts[parts.length - 1];
            if (
              prev &&
              typeof part.text === 'string' &&
              typeof prev.text === 'string' &&
              !part.functionCall &&
              !prev.functionCall &&
              Boolean(part.thought) === Boolean(prev.thought) &&
              !part.thoughtSignature &&
              !prev.thoughtSignature
            ) {
              prev.text += part.text;
            } else {
              parts.push({ ...part });
            }
          }
          const elapsed = formatElapsedShort(turnStartedAt);
          if (fnCount > 0) {
            reportProgress(`도구 준비 완료: ${lastFnName}${fnCount > 1 ? ` 외 ${fnCount - 1}건` : ''} (${elapsed})`);
          } else if (textChars > 0) {
            reportProgress(`답변 작성 중… (${textChars.toLocaleString()}자 · ${elapsed})`);
          } else if (thoughtChars > 0) {
            reportProgress(`모델 추론 중… (${thoughtChars.toLocaleString()}자 · ${elapsed})`);
          }
        },
        () => {
          reportProgress(`모델 처리 중… (연결 유지 · ${formatElapsedShort(turnStartedAt)})`);
        },
      );

      if (!parts.length) {
        if (finishReason) throw new Error(`${isVertex ? 'Vertex AI' : 'Gemini'} API가 응답을 중단했습니다 (사유: ${finishReason}).`);
        throw new Error(`${isVertex ? 'Vertex AI' : 'Gemini'} API 스트리밍 응답에 후보 콘텐츠가 없습니다.`);
      }
      const text = parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text!).join('\n');
      const toolCalls: ProviderToolCall[] = parts
        .filter(p => p.functionCall?.name)
        .map((p, i) => ({
          id: p.functionCall!.id || `gem_${i}_${Date.now()}`,
          ...(p.functionCall!.id ? { callId: p.functionCall!.id } : {}),
          name: p.functionCall!.name!,
          args: safeJsonParse(p.functionCall!.args),
        }));
      return {
        text,
        toolCalls,
        finishReason,
        usage: { inputTokens, outputTokens, totalTokens: totalTokens || (inputTokens + outputTokens) },
        rawAssistantMessage: { role: 'model', parts },
      };
    }

    const json = await res.json() as GeminiPayload;
    const cand = json.candidates?.[0];
    const content = cand?.content;
    if (!content) {
      if (cand?.finishReason) throw new Error(`${isVertex ? 'Vertex AI' : 'Gemini'} API가 응답을 중단했습니다 (사유: ${cand.finishReason}).`);
      throw new Error(`${isVertex ? 'Vertex AI' : 'Gemini'} API 응답에 후보 콘텐츠가 없습니다.`);
    }
    const parts = content.parts ?? [];
    const text = parts.filter(p => !p.thought && typeof p.text === 'string').map(p => p.text!).join('\n');
    const toolCalls: ProviderToolCall[] = parts
      .filter(p => p.functionCall?.name)
      .map((p, i) => ({
        id: p.functionCall!.id || `gem_${i}_${Date.now()}`,
        ...(p.functionCall!.id ? { callId: p.functionCall!.id } : {}),
        name: p.functionCall!.name!,
        args: safeJsonParse(p.functionCall!.args),
      }));
    const inputTokens = json.usageMetadata?.promptTokenCount ?? 0;
    const outputTokens = json.usageMetadata?.candidatesTokenCount ?? 0;
    const totalTokens = json.usageMetadata?.totalTokenCount ?? (inputTokens + outputTokens);
    return {
      text,
      toolCalls,
      finishReason: cand?.finishReason,
      usage: { inputTokens, outputTokens, totalTokens },
      rawAssistantMessage: { role: 'model', parts },
    };
  }

  // anthropic
  const endpoint = root.endsWith('/messages') ? root : `${root}/messages`;
  const useClaudeThinking = effort && effort !== 'none';
  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens ?? 8192,
    system: systemPrompt,
    messages,
    ...(useStreaming ? { stream: true } : {}),
    ...(useClaudeThinking
      ? { thinking: { type: 'enabled', budget_tokens: effort === 'low' ? 1024 : effort === 'medium' ? 2048 : 4096 } }
      : { ...(temp !== undefined ? { temperature: temp } : {}), ...(topP !== undefined ? { top_p: topP } : {}) }),
    ...(tools.length ? {
      tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.parameters })),
    } : {}),
  };
  const res = await (async () => {
    const reqHeaders = {
      'Content-Type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(useStreaming ? { Accept: 'text/event-stream, application/json' } : {}),
      ...(apiKey ? { 'x-api-key': apiKey } : {}),
    };
    if (!useStreaming) {
      return fetch(endpoint, { method: 'POST', headers: reqHeaders, body: JSON.stringify(body), signal: fetchSignal });
    }
    const headerCtrl = new AbortController();
    const onUserAbort = () => headerCtrl.abort(signal.reason);
    if (signal.aborted) headerCtrl.abort(signal.reason);
    else signal.addEventListener('abort', onUserAbort, { once: true });
    const headerTimer = setTimeout(() => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'TimeoutError';
      headerCtrl.abort(err);
    }, headerTimeoutMs);
    try {
      const response = await fetch(endpoint, { method: 'POST', headers: reqHeaders, body: JSON.stringify(body), signal: headerCtrl.signal });
      clearTimeout(headerTimer);
      return response;
    } catch (err) {
      clearTimeout(headerTimer);
      if (headerCtrl.signal.aborted && headerCtrl.signal.reason instanceof Error) throw headerCtrl.signal.reason;
      throw err;
    } finally {
      signal.removeEventListener('abort', onUserAbort);
    }
  })();

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new ProviderHttpError(res.status, `Anthropic API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
  }

  if (useStreaming && isEventStreamResponse(res)) {
    const blockMap = new Map<number, { type: string; text?: string; thinking?: string; signature?: string; id?: string; name?: string; inputJson?: string; input?: Record<string, unknown> }>();
    let stopReason: string | undefined;
    let inputTokens = 0;
    let outputTokens = 0;
    let thinkingChars = 0;
    let textChars = 0;
    let toolArgChars = 0;
    let lastToolName = '';

    reportProgress(`스트리밍 수신 시작… (${formatElapsedShort(turnStartedAt)})`, true);

    await readSseStream(
      res,
      signal,
      streamIdleTimeoutMs,
      rawData => {
        const trimmed = rawData.trim();
        if (!trimmed || trimmed === '[DONE]') return;
        let ev: {
          type?: string;
          index?: number;
          message?: { usage?: { input_tokens?: number; output_tokens?: number } };
          content_block?: { type?: string; text?: string; thinking?: string; signature?: string; id?: string; name?: string; input?: Record<string, unknown> };
          delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string };
          usage?: { output_tokens?: number };
          error?: { message?: string };
        };
        try { ev = JSON.parse(trimmed) as typeof ev; } catch { return; }
        if (ev.type === 'error' && ev.error?.message) {
          throw new ProviderHttpError(500, `Anthropic API 오류: ${sanitizeMessage(ev.error.message, apiKey)}`);
        }
        if (ev.type === 'message_start' && ev.message?.usage) {
          if (typeof ev.message.usage.input_tokens === 'number') inputTokens = ev.message.usage.input_tokens;
          if (typeof ev.message.usage.output_tokens === 'number') outputTokens = ev.message.usage.output_tokens;
        } else if (ev.type === 'content_block_start' && typeof ev.index === 'number' && ev.content_block?.type) {
          if (ev.content_block.type === 'tool_use' && ev.content_block.name) lastToolName = ev.content_block.name;
          blockMap.set(ev.index, {
            type: ev.content_block.type,
            ...(ev.content_block.text !== undefined ? { text: ev.content_block.text } : {}),
            ...(ev.content_block.thinking !== undefined ? { thinking: ev.content_block.thinking } : {}),
            ...(ev.content_block.signature !== undefined ? { signature: ev.content_block.signature } : {}),
            ...(ev.content_block.id ? { id: ev.content_block.id } : {}),
            ...(ev.content_block.name ? { name: ev.content_block.name } : {}),
            ...(ev.content_block.type === 'tool_use' ? { inputJson: '' } : {}),
            ...(ev.content_block.input ? { input: ev.content_block.input } : {}),
          });
        } else if (ev.type === 'content_block_delta' && typeof ev.index === 'number' && ev.delta) {
          const blk = blockMap.get(ev.index);
          if (!blk) return;
          if (ev.delta.type === 'text_delta' && ev.delta.text) {
            blk.text = (blk.text ?? '') + ev.delta.text;
            textChars += ev.delta.text.length;
          } else if (ev.delta.type === 'thinking_delta' && ev.delta.thinking) {
            blk.thinking = (blk.thinking ?? '') + ev.delta.thinking;
            thinkingChars += ev.delta.thinking.length;
          } else if (ev.delta.type === 'signature_delta' && ev.delta.signature) {
            blk.signature = (blk.signature ?? '') + ev.delta.signature;
          } else if (ev.delta.type === 'input_json_delta' && ev.delta.partial_json) {
            blk.inputJson = (blk.inputJson ?? '') + ev.delta.partial_json;
            toolArgChars += ev.delta.partial_json.length;
          }
        } else if (ev.type === 'message_delta') {
          if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
          if (typeof ev.usage?.output_tokens === 'number') outputTokens = ev.usage.output_tokens;
        }
        const elapsed = formatElapsedShort(turnStartedAt);
        if (lastToolName) {
          reportProgress(`도구 작성 중: ${lastToolName} (${toolArgChars.toLocaleString()}자 · ${elapsed})`);
        } else if (textChars > 0) {
          reportProgress(`답변 작성 중… (${textChars.toLocaleString()}자 · ${elapsed})`);
        } else if (thinkingChars > 0) {
          reportProgress(`모델 추론 중… (${thinkingChars.toLocaleString()}자 · ${elapsed})`);
        }
      },
      () => {
        reportProgress(`모델 처리 중… (연결 유지 · ${formatElapsedShort(turnStartedAt)})`);
      },
    );

    type AssembledAnthropicBlock = {
      type: string;
      text?: string;
      thinking?: string;
      signature?: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
    };
    const blocks: AssembledAnthropicBlock[] = [...blockMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, blk]): AssembledAnthropicBlock => {
        if (blk.type === 'tool_use') {
          const parsedInput = blk.inputJson?.trim() ? safeJsonParse(blk.inputJson) : (blk.input ?? {});
          return { type: 'tool_use', id: blk.id, name: blk.name, input: parsedInput };
        }
        if (blk.type === 'thinking') {
          return { type: 'thinking', thinking: blk.thinking ?? '', ...(blk.signature ? { signature: blk.signature } : {}) };
        }
        return { type: blk.type, ...(blk.text !== undefined ? { text: blk.text } : {}) };
      });
    const text = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text!).join('\n');
    const toolCalls: ProviderToolCall[] = blocks
      .filter(b => b.type === 'tool_use' && b.name)
      .map((b, i) => ({ id: b.id || `ant_${i}_${Date.now()}`, name: b.name!, args: safeJsonParse(b.input) }));
    return {
      text,
      toolCalls,
      finishReason: stopReason,
      usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
      rawAssistantMessage: { role: 'assistant', content: blocks },
    };
  }

  const json = await res.json() as {
    stop_reason?: string;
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
    finishReason: json.stop_reason,
    usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens },
    rawAssistantMessage: { role: 'assistant', content: blocks },
  };
}

function extractTuning(profile: LlmProfile): TurnTuningOptions {
  return {
    copilotIntegrationId: profile.copilotIntegrationId,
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

function prependTopSystemPrompt(studio: Studio, body: string): string {
  const top = studio.store.settings.agentSystemPrompt?.trim();
  return top ? `${top}\n\n---\n\n${body}` : body;
}

/**
 * Assemble provider-native `systemPrompt` and `messages[]` preserving the active RisuAI preset's
 * native multi-message role (`system` / `user` / `assistant`) and placement (`beforeChat` / `afterChat`),
 * while normalizing adjacent same-role turns for Gemini and Anthropic API compatibility.
 */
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

  // Pull leading system blocks into top systemPrompt for Gemini/Anthropic (and keep remaining exact roles)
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

  // Gemini & Anthropic require strictly user / assistant(model) roles in messages/contents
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

/**
 * Attach RisuAI `afterChat` blocks to the end of EVERY outgoing turn WITHOUT mutating `messages[]`,
 * so post-history directives stay pinned at the tail (just like RisuAI) while incurring zero history duplication!
 */
function attachAfterChatForTurn(provider: LlmProviderKind, messages: unknown[], afterChatMessages: RisuStructuredMessage[]): unknown[] {
  if (!afterChatMessages.length) return messages;
  if (provider === 'openai-compatible') {
    return [...messages, ...afterChatMessages.map(m => ({ role: m.role, content: m.content }))];
  }
  const tailText = afterChatMessages.map(m => m.content).join('\n\n');
  if (isGeminiFamily(provider)) {
    const last = messages[messages.length - 1] as { role?: string; parts?: Array<Record<string, unknown>> } | undefined;
    if (last && last.role === 'user' && Array.isArray(last.parts)) {
      // Vertex AI / Gemini strictly forbid mixing text parts into a functionResponse turn (HTTP 400 INVALID_ARGUMENT).
      if (last.parts.some(p => p && typeof p === 'object' && 'functionResponse' in p)) {
        return messages;
      }
      return [...messages.slice(0, -1), { role: 'user', parts: [...last.parts, { text: tailText }] }];
    }
    return [...messages, { role: 'user', parts: [{ text: tailText }] }];
  }
  // anthropic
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

function buildCompactBriefForAgent(studio: Studio, project: Project) {
  const settings = studio.resolveProjectSettings(project);
  const style = studio.resolveProjectStyle(project);
  const assetIds = new Set(studio.store.list<Asset>('assets').map(a => a.id));
  const unseenAssetIds = studio.store.unseenAssetIdSet(assetIds);
  const presetStatusSummary = studio.store.presetStatusSummary(project, assetIds, unseenAssetIds);
  const brief = buildDesignBrief(project, settings, studio.store.list<GuideModule>('modules'), style ? { id: style.id, name: style.name } : null, studio.folderSiblings(project), { assetIds, unseenAssetIds });
  return {
    systemPrompt: prependTopSystemPrompt(
      studio,
      `${brief.instructions}\n\n[Model Prompt Rules (${brief.targetModel})]\n- Mode: ${brief.promptPolicy.mode}\n- Tag rules: ${brief.promptPolicy.tagRules.join(' ')}\n- Natural language: ${JSON.stringify(brief.promptPolicy.naturalLanguage)}\n- Eyes: ${brief.promptPolicy.eyes.join(' ')}\n\nYou are running inside Nyoru Studio's fast built-in agent. The target character's complete brief is ALREADY provided in the user message — do NOT waste turns calling list_characters/get_design_brief unless the user asks about a different character. Call read_module only when requested or relevant, lookup_prompt_tags only for uncertain tags. If there are 30 or fewer presets, submit the full design in one apply_character_plan call. LARGE PRESET BATCHING (CRITICAL): If creating/updating more than ~25–30 presets, NEVER cram all of them into one apply_character_plan call (huge single-turn JSON triggers upstream ~8 min API timeouts) — split them into sequential batches of 20–25 presets per apply_character_plan call (Batch 1: design + presets 1–25; Batch 2+: omit design and pass next 20–25 presets using the returned sourceRevision/sourceFingerprint). Reply concisely in Korean when done.`,
    ),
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
        allowAiCharacterPosition: Boolean(settings.allowAiCharacterPosition),
        preventDuplicateFolderPresetPoses: resolveFolderPoseGuardMode(settings) !== 'off',
        folderPoseGuardMode: resolveFolderPoseGuardMode(settings),
      },
      sheet: brief.sheet,
      existingCharacterTags: brief.existingCharacterTags,
      existingCharacterNaturalLanguage: brief.existingCharacterNaturalLanguage,
      existingNegativeTags: brief.existingNegativeTags,
      existingCompanionCharacters: brief.existingCompanionCharacters,
      existingDesign: brief.existingDesign,
      ...(brief.siblingPresetPoses ? { siblingPresetPoses: brief.siblingPresetPoses } : {}),
      presetStatusSummary,
      requiredPresets: brief.requiredPresets,
      availableModules: brief.availableModules,
    },
  };
}

function buildChatSystemPrompt(studio: Studio, context: { folderId?: string | null; projectId?: string }) {
  const settings = studio.store.settings;
  const enabledModules = studio.listEnabledModules();
  const activeFolder = context.folderId ? studio.listFolders().find(f => f.id === context.folderId) : null;
  let activeProjectSummary = '없음';
  if (context.projectId) {
    try {
      const p = studio.project(context.projectId);
      activeProjectSummary = `${p.name} (projectId: ${p.id}, folderId: ${p.folderId ?? 'unfiled'})`;
    } catch { /* ignore */ }
  }
  const body = `You are Nyoru Studio's full-capability built-in AI Agent (like Codex/Antigravity). You can handle end-to-end A-to-Z requests across folders, characters, designs, presets, references, modules, styles, generation queue, and exports using the provided tools.

[Core Design Rules]
${DESIGN_WORKFLOW}

[Current Studio Context]
- Model: ${settings.model} (${settings.model.startsWith('v5') ? 'V5: tags + separate naturalLanguage' : 'V4.5: tags-only'})
- Background mode: ${settings.background}${settings.background === 'custom' ? ` (${settings.backgroundPrompt ?? ''})` : ''}
- Recommended size: ${settings.width}x${settings.height} · Allow Anlas: ${settings.allowAnlas}
- AI Style Edit Allowed: ${settings.allowAiStyleEdit}
- Folder Outfit Pose-Uniqueness Mode: ${resolveFolderPoseGuardMode(settings) !== 'off' ? 'ON (same-folder same-preset >= 30% instruction overlap is rejected by server; resets every 3 outfits)' : 'OFF'}
- Currently open folder: ${activeFolder ? `${activeFolder.name} (folderId: ${activeFolder.id})` : '미분류 (unfiled)'}
- Currently selected character: ${activeProjectSummary}
- Enabled (ON) guide modules: ${enabledModules.length ? enabledModules.map(m => `${m.name} (${m.id}): ${m.description}`).join(' | ') : '없음'}

Always read get_design_brief before calling apply_character_plan for any character so sourceRevision/sourceFingerprint/promptContextFingerprint are fresh.
IMPORTANT TOKEN EFFICIENCY & TIMEOUT PREVENTION:
- When designing multiple characters, process ONE character at a time (get_design_brief -> apply_character_plan) — NEVER call get_design_brief for many characters in a row before saving plans, or context tokens will snowball! For bulk folder design, the user can also use the "폴더 일괄 설계" tab where each character runs in an isolated minimal-token context.
- LARGE PRESET BATCHING (CRITICAL): NEVER generate more than ~25 presets in a single apply_character_plan call! Trying to output 50–250 presets in one tool call causes upstream API/OpenRouter timeouts (~8 min limit). Whenever creating or updating 30+ presets, ALWAYS split them into sequential batches of 20–25 presets per apply_character_plan call:
  1) Batch 1: save character design + first 20–25 presets.
  2) Batch 2+: omit design (already saved) and pass the next 20–25 presets directly using the sourceRevision/sourceFingerprint returned by the previous apply_character_plan call (no need to re-call get_design_brief between batches).
  3) Continue 20–25 presets per call until every requested preset is saved, then give the final summary in Korean.`;
  return prependTopSystemPrompt(studio, body);
}

function buildAgentTools(studio: Studio, allowQueueGeneration: boolean, mode: 'chat' | 'single' | 'folder' = 'single'): ToolDef[] {
  const empty = z.object({}).strict();
  const tools: ToolDef[] = [
    {
      name: 'apply_character_plan',
      description: '캐릭터 디자인(최초 설계 시 필수, 이미 design이 있으면 생략 가능)과 요청된 프리셋(부분 수정·커스텀 프리셋 추가·불필요한 프리셋 비활성화 가능)을 저장. ★30개 이상 대량 프리셋을 만들 때는 타임아웃 방지를 위해 반드시 20~25개씩 나눠 여러 번 호출하세요(2회차부터는 design 생략 가능, 직전 반환된 sourceRevision/sourceFingerprint 그대로 사용). 멀티 캐릭터(NAI 캐릭터 1~6)는 companionCharacters와 presets[].basePrompt + presets[].characters[]로 분리 작성 가능(연결 캐릭터는 외형 프롬프트만 상속, 레퍼런스 자동 이동 없음). 기존 프리셋의 key를 이미지 유지한 채 바꾸려면 presets[].presetId 또는 presets[].previousKey를 함께 전달. 다른 의상·특수 장면 등 공통 외형과 충돌하는 프리셋은 presets[].detachCharacterDesign: true로 설정해 공통 캐릭터 디자인에서 분리 가능',
      parameters: inlineToolSchema(agentPlanSchema),
    },
    {
      name: 'rename_presets',
      description: '기존 프리셋의 파일명 key(및 선택적으로 label)를 생성된 이미지·기록을 100% 유지한 채 변경. 키 변경 시 절대 delete_presets 후 새로 만들지 말고 이 도구를 사용하세요.',
      parameters: inlineToolSchema(renamePresetsSchema),
    },
    {
      name: 'manage_references',
      description: '사용자가 명시적으로 요청했을 때 캐릭터 레퍼런스(참고 이미지)를 관리. 다른 캐릭터의 레퍼런스 복사(copy_from_character), 프리셋 결과 이미지 등록(add_from_preset), 스튜디오 에셋 ID로 추가(add_from_assets), 로컬 이미지 파일 추가(add_from_files), 모드·강도·충실도·같은 의상·활성화 변경(update), 제거(remove). projectIds 또는 folderId(폴더 UUID 또는 unfiled)로 여러 캐릭터에 일괄 적용 가능. 요청이 없으면 임의로 건드리지 말 것',
      parameters: inlineToolSchema(manageReferencesSchema.extend({ folderId: mcpFolderId.optional() })),
    },
    {
      name: 'lookup_prompt_tags',
      description: '불확실한 NAI/Danbooru 태그(1~30개)의 정확한 표기·뜻·별칭 조회',
      parameters: inlineToolSchema(tagLookupSchema),
    },
    {
      name: 'read_character',
      description: '캐릭터의 시트·외형 태그·프리셋 전체 및 완성(completed)/미생성(uncreated)/알림(hasAlert·alertKeys) 상태 조회. 사용자가 "알림 부분/미생성 부분/완성 부분 수정해 줘"라고 요청할 때 대상 프리셋을 정확히 찾는 데 사용',
      parameters: inlineToolSchema(z.object({ projectId: z.string() }).strict()),
    },
    {
      name: 'list_characters',
      description: '캐릭터 ID·이름·폴더·설계 상태·완성/미생성/알림 프리셋 개수 및 alertPresetKeys 요약 목록 조회 (folderId 생략 시 전체, 미분류는 unfiled)',
      parameters: inlineToolSchema(folderListSchema.extend({ folderId: mcpFolderId.optional() })),
    },
  ];
  if (mode === 'chat') {
    tools.unshift(
      { name: 'list_folders', description: '폴더 목록과 캐릭터 수 조회', parameters: inlineToolSchema(empty) },
      { name: 'create_folder', description: '새 폴더 만들기', parameters: inlineToolSchema(folderSchema) },
      { name: 'move_characters', description: '지정한 캐릭터들을 폴더(또는 unfiled)로 이동', parameters: inlineToolSchema(moveProjectsSchema.extend({ folderId: mcpFolderId })) },
      { name: 'create_character', description: '새 캐릭터 생성 (이름·시트·폴더 지정 가능. 기본은 빈 프리셋으로 생성, 기본 16개 감정이 필요하면 includeDefaultPresets: true)', parameters: inlineToolSchema(projectCreateSchema.extend({ folderId: mcpFolderId.optional() })) },
      { name: 'get_design_brief', description: '특정 캐릭터의 시트·모델 규칙·지문·활성 프리셋·ON 모듈 목록 조회 (apply_character_plan 전 필수)', parameters: inlineToolSchema(z.object({ projectId: z.string() }).strict()) },
      { name: 'delete_presets', description: '캐릭터의 불필요한 프리셋 삭제 (all: true로 전체 삭제 또는 presetIds 배열로 선택 삭제)', parameters: inlineToolSchema(z.object({ projectId: z.string().min(1), all: z.boolean().optional(), presetIds: z.array(z.string().min(1)).min(1).max(1000).optional() }).strict()) },
      { name: 'set_preset_seed', description: '사용자가 요청한 경우 특정 프리셋 시드 고정/해제', parameters: inlineToolSchema(setPresetSeedSchema) },
      { name: 'get_generation_settings', description: '현재 스튜디오 생성 설정·화풍·모델 확인', parameters: inlineToolSchema(empty) },
      { name: 'get_queue_status', description: '생성 대기열·계정 잔량 상태 조회', parameters: inlineToolSchema(empty) },
      { name: 'export_assets', description: '완성된 에셋 WebP ZIP 내보내기 (projectIds, presetKeys 예: ["eating","drinking"], presetIds, assetIds로 특정 프리셋만 필터링 가능)', parameters: inlineToolSchema(exportSchema) },
    );
  }
  if (studio.listEnabledModules().length > 0) {
    tools.unshift(
      {
        name: 'read_module',
        description: 'ON 가이드 모듈 1개의 본문 읽기 (OFF 모듈은 차단됨)',
        parameters: inlineToolSchema(readModuleSchema),
      },
      ...(mode === 'chat' ? [{
        name: 'list_modules',
        description: '현재 ON(활성) 상태인 가이드 모듈 목록 조회',
        parameters: inlineToolSchema(empty),
      }] : []),
    );
  }
  if (studio.isModuleEnabled(BUILTIN_PRESET_CATALOG_MODULE_ID)) {
    tools.push({
      name: 'add_preset_pack',
      description: 'ON 카탈로그의 빈 프리셋 묶음 추가. read_module에서 packId 확인 후 최신 projectId/sourceRevision 전달. 기존 슬롯·이미지 보존, 프롬프트 작성·이미지 생성 없음',
      parameters: inlineToolSchema(addPresetPackSchema),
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
    if (mode === 'chat') {
      tools.push(
        { name: 'pause_generation', description: '생성 대기열 일시정지', parameters: inlineToolSchema(empty) },
        { name: 'resume_generation', description: '생성 대기열 재개', parameters: inlineToolSchema(empty) },
      );
    }
  }
  return tools;
}

interface AgentTurnContext {
  initialFingerprints: Map<string, string>;
  agentMutatedFingerprints: Map<string, string>;
}

function createAgentTurnContext(studio: Studio): AgentTurnContext {
  const initialFingerprints = new Map<string, string>();
  for (const proj of studio.store.list<Project>('projects')) {
    initialFingerprints.set(proj.id, designSourceFingerprint(proj));
  }
  return { initialFingerprints, agentMutatedFingerprints: new Map() };
}

async function executeAgentTool(
  studio: Studio,
  tool: string,
  args: Record<string, unknown>,
  allowQueueGeneration: boolean,
  turnCtx?: AgentTurnContext,
): Promise<{ ok: boolean; body: unknown }> {
  try {
    switch (tool) {
      case 'list_folders':
        return { ok: true, body: studio.listFolders() };
      case 'create_folder':
        return { ok: true, body: studio.createFolder(args) };
      case 'move_characters': {
        const parsed = moveProjectsSchema.extend({ folderId: mcpFolderId }).parse(args);
        return { ok: true, body: studio.moveProjects(parsed) };
      }
      case 'create_character': {
        const spec = projectCreateSchema.extend({ folderId: mcpFolderId.optional() }).parse(args);
        validateAgentTags(spec.characterTags ?? '');
        validateAgentTags(spec.negativeTags ?? '');
        validateAgentTags(spec.characterNaturalLanguage ?? '');
        for (const c of spec.companionCharacters ?? []) {
          validateAgentTags(c.characterTags ?? '');
          validateAgentTags(c.characterNaturalLanguage ?? '');
          validateAgentTags(c.negativeTags ?? '');
        }
        const created = studio.createProject({ ...spec, includeDefaultPresets: spec.includeDefaultPresets ?? false });
        const settings = studio.resolveProjectSettings(created);
        const fp = designSourceFingerprint(created);
        turnCtx?.agentMutatedFingerprints.set(created.id, fp);
        return { ok: true, body: { ...created, sourceRevision: created.revision, sourceFingerprint: fp, targetModel: settings.model, promptContextFingerprint: promptContextFingerprint(settings) } };
      }
      case 'get_design_brief': {
        const { projectId } = z.object({ projectId: z.string().min(1) }).strict().parse(args);
        const proj = studio.project(projectId);
        const settings = studio.resolveProjectSettings(proj);
        const st = studio.resolveProjectStyle(proj);
        const assetIds = new Set(studio.store.list<Asset>('assets').map(a => a.id));
        const unseenAssetIds = studio.store.unseenAssetIdSet(assetIds);
        const presetStatusSummary = studio.store.presetStatusSummary(proj, assetIds, unseenAssetIds);
        const brief = buildDesignBrief(proj, settings, studio.store.list<GuideModule>('modules'), st ? { id: st.id, name: st.name } : null, studio.folderSiblings(proj), { assetIds, unseenAssetIds });
        turnCtx?.agentMutatedFingerprints.set(proj.id, brief.sourceFingerprint);
        return {
          ok: true,
          body: {
            projectId: brief.projectId,
            name: brief.name,
            exportName: brief.exportName,
            sourceRevision: brief.sourceRevision,
            sourceFingerprint: brief.sourceFingerprint,
            targetModel: brief.targetModel,
            promptContextFingerprint: brief.promptContextFingerprint,
            appliedStylePreset: brief.appliedStylePreset,
            background: settings.background,
            width: settings.width,
            height: settings.height,
            allowAnlas: settings.allowAnlas,
            allowAiCharacterPosition: Boolean(settings.allowAiCharacterPosition),
            preventDuplicateFolderPresetPoses: resolveFolderPoseGuardMode(settings) !== 'off',
            folderPoseGuardMode: resolveFolderPoseGuardMode(settings),
            ...(brief.siblingPresetPoses ? { siblingPresetPoses: brief.siblingPresetPoses } : {}),
            presetStatusSummary,
            sheet: brief.sheet,
            existingCharacterTags: brief.existingCharacterTags,
            existingCharacterNaturalLanguage: brief.existingCharacterNaturalLanguage,
            existingNegativeTags: brief.existingNegativeTags,
            existingCompanionCharacters: brief.existingCompanionCharacters,
            existingDesign: brief.existingDesign,
            requiredPresets: brief.requiredPresets.map(p => ({
              id: p.id,
              key: p.key,
              label: p.label,
              existingBasePrompt: p.existingBasePrompt,
              existingPrompt: p.existingPrompt,
              existingFraming: p.existingFraming,
              existingBackground: p.existingBackground,
              characterPosition: p.characterPosition,
              useCharacterCoords: p.useCharacterCoords,
              existingCharacters: p.existingCharacters,
              hasImage: p.hasImage,
              assetStatus: p.assetStatus,
              hasAlert: p.hasAlert,
            })),
            availableModules: brief.availableModules,
          },
        };
      }
      case 'delete_presets': {
        const parsed = z.object({ projectId: z.string().min(1), all: z.boolean().optional(), presetIds: z.array(z.string().min(1)).min(1).max(1000).optional() }).strict().parse(args);
        const res = studio.deletePresets(parsed.projectId, { all: parsed.all, presetIds: parsed.presetIds });
        const latest = studio.project(parsed.projectId);
        const fp = designSourceFingerprint(latest);
        turnCtx?.agentMutatedFingerprints.set(latest.id, fp);
        return { ok: true, body: { ...res, sourceRevision: latest.revision, sourceFingerprint: fp } };
      }
      case 'rename_presets': {
        const res = studio.renamePresets(args);
        const fp = designSourceFingerprint(res.project);
        turnCtx?.agentMutatedFingerprints.set(res.project.id, fp);
        return { ok: true, body: { ...res, sourceRevision: res.project.revision, sourceFingerprint: fp } };
      }
      case 'manage_references': {
        const parsed = manageReferencesSchema.extend({ folderId: mcpFolderId.optional() }).parse(args);
        const res = await studio.manageReferences(parsed);
        for (const t of res.targets) {
          if (t.skipped) continue;
          try {
            const latest = studio.project(t.projectId);
            turnCtx?.agentMutatedFingerprints.set(latest.id, designSourceFingerprint(latest));
          } catch { /* ignore */ }
        }
        return { ok: true, body: res };
      }
      case 'set_preset_seed': {
        const parsed = setPresetSeedSchema.parse(args);
        const preset = studio.setPresetSeed(parsed);
        const latest = studio.project(parsed.projectId);
        const fp = designSourceFingerprint(latest);
        turnCtx?.agentMutatedFingerprints.set(latest.id, fp);
        return { ok: true, body: { preset, sourceRevision: latest.revision, sourceFingerprint: fp } };
      }
      case 'list_modules':
        return { ok: true, body: { modules: studio.listEnabledModules() } };
      case 'read_module':
        return { ok: true, body: studio.readEnabledModule(args) };
      case 'add_preset_pack': {
        const result = studio.addPresetPack(args);
        turnCtx?.agentMutatedFingerprints.set(result.projectId, result.sourceFingerprint);
        return { ok: true, body: result };
      }
      case 'lookup_prompt_tags':
        return { ok: true, body: await lookupPromptTags(tagLookupSchema.parse(args), fetch, studio.tagLookupOptions()) };
      case 'apply_character_plan': {
        let candidateArgs: Record<string, unknown> = args;
        if (turnCtx && typeof args.projectId === 'string' && args.projectId.trim()) {
          try {
            const live = studio.project(args.projectId.trim());
            const liveFp = designSourceFingerprint(live);
            const expectedFp = turnCtx.agentMutatedFingerprints.get(live.id) ?? turnCtx.initialFingerprints.get(live.id);
            const externallyModified = expectedFp !== undefined && expectedFp !== liveFp;
            if (!externallyModified) {
              // No concurrent external user edit happened during this turn; auto-sync guards so LLM hash typos or
              // multi-step AI edits (delete_presets/rename_presets/follow-up turns) never fail with bogus 409s.
              const liveSettings = studio.resolveProjectSettings(live);
              candidateArgs = {
                ...args,
                sourceRevision: live.revision,
                sourceFingerprint: liveFp,
                targetModel: liveSettings.model,
                promptContextFingerprint: promptContextFingerprint(liveSettings),
              };
            }
          } catch { /* let agentPlanSchema / studio.project report 404 normally */ }
        }
        const plan = agentPlanSchema.parse(candidateArgs);
        const saved = studio.saveAgentPlan(plan);
        const savedFp = designSourceFingerprint(saved);
        turnCtx?.agentMutatedFingerprints.set(saved.id, savedFp);
        return { ok: true, body: { ok: true, projectId: saved.id, revision: saved.revision, sourceRevision: saved.revision, sourceFingerprint: savedFp, presetCount: saved.presets.length, promptReview: inspectPromptPlan(plan, studio.resolveProjectSettings(saved)) } };
      }
      case 'read_character': {
        const { projectId } = z.object({ projectId: z.string().min(1) }).strict().parse(args);
        const p = studio.project(projectId);
        const settings = studio.resolveProjectSettings(p);
        const fp = designSourceFingerprint(p);
        const assetIds = new Set(studio.store.list<Asset>('assets').map(a => a.id));
        const unseenIds = studio.store.unseenAssetIdSet(assetIds);
        const presetStatusSummary = studio.store.presetStatusSummary(p, assetIds, unseenIds);
        turnCtx?.agentMutatedFingerprints.set(p.id, fp);
        return {
          ok: true,
          body: {
            id: p.id,
            name: p.name,
            folderId: p.folderId ?? null,
            sourceRevision: p.revision,
            sourceFingerprint: fp,
            targetModel: settings.model,
            promptContextFingerprint: promptContextFingerprint(settings),
            presetStatusSummary,
            sheet: p.sheet,
            characterTags: p.characterTags,
            characterNaturalLanguage: p.characterNaturalLanguage,
            negativeTags: p.negativeTags,
            companionCharacters: p.companionCharacters ?? [],
            design: p.design,
            references: p.references.map(r => {
              const asset = studio.store.get<Asset>('assets', r.assetId);
              return {
                assetId: r.assetId,
                enabled: r.enabled,
                mode: r.mode,
                strength: r.strength,
                fidelity: r.fidelity,
                preferSameOutfit: Boolean(r.preferSameOutfit),
                filename: asset?.filename ?? null,
                width: asset?.width ?? null,
                height: asset?.height ?? null,
              };
            }),
            presets: p.presets.map(s => {
              const completed = Boolean(s.resultAssetId && assetIds.has(s.resultAssetId));
              return { id: s.id, key: s.key, label: s.label, enabled: s.enabled, detachCharacterDesign: Boolean(s.detachCharacterDesign), basePrompt: s.basePrompt ?? '', characterPosition: s.characterPosition ?? null, useCharacterCoords: s.useCharacterCoords ?? null, characters: s.characters ?? [], hasImage: completed, assetStatus: completed ? ('completed' as const) : ('uncreated' as const), hasAlert: Boolean(completed && s.resultAssetId && unseenIds.has(s.resultAssetId)), resultAssetId: s.resultAssetId ?? null, framing: s.framing ?? '', background: s.background ?? '', prompt: s.prompt };
            }),
          },
        };
      }
      case 'list_characters': {
        const input = folderListSchema.extend({ folderId: mcpFolderId.optional() }).parse(args ?? {});
        const matching = studio.store.list<Project>('projects').filter(p => input.folderId === undefined || (p.folderId ?? null) === input.folderId);
        const offset = input.offset ?? 0;
        const sliced = matching.slice(offset, input.limit === undefined ? undefined : offset + input.limit);
        const assetIds = new Set(studio.store.list<Asset>('assets').map(a => a.id));
        const unseenIds = studio.store.unseenAssetIdSet(assetIds);
        return {
          ok: true,
          body: sliced.map(p => {
            const summary = studio.store.presetStatusSummary(p, assetIds, unseenIds);
            return {
              id: p.id,
              name: p.name,
              folderId: p.folderId ?? null,
              presetCount: p.presets.length,
              imageCount: summary.completed,
              completedPresetCount: summary.completed,
              uncreatedPresetCount: summary.uncreated,
              alertPresetCount: summary.alert,
              ...(summary.alertKeys.length ? { alertPresetKeys: summary.alertKeys } : {}),
              referenceCount: p.references.length,
              activeReferenceCount: p.references.filter(r => r.enabled).length,
            };
          }),
        };
      }
      case 'get_generation_settings':
        return { ok: true, body: studio.store.settings };
      case 'get_queue_status':
        return { ok: true, body: { paused: studio.store.paused, jobs: studio.store.list<Job>('jobs').slice(-30).map(j => ({ id: j.id, projectName: j.projectName, presetLabel: j.presetLabel, status: j.status, error: j.error })) } };
      case 'update_style_prompts':
        return { ok: true, body: studio.updateStylePromptsByAgent(args) };
      case 'queue_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 예약을 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.enqueueAgent(batchSchema.parse(args)) };
      case 'pause_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 제어를 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.pause() };
      case 'resume_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 제어를 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.resume() };
      case 'export_assets':
        return { ok: true, body: await studio.export(exportSchema.parse(args)) };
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
  private readonly copilotRuntimes = new Map<string, CopilotRuntimeManager>();
  private readonly injectedCopilotRuntime?: CopilotRuntimeManager;

  constructor(options: { retryDelaysMs?: readonly number[]; sleepDetectGapMs?: number; copilotRuntime?: CopilotRuntimeManager } = {}) {
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    this.sleepDetectGapMs = options.sleepDetectGapMs ?? 15_000;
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

  async copilotPlaintextConsent(studio: Studio, flowId: string, allowPlaintext: boolean): Promise<CopilotAuthFlowState> {
    const runtime = this.getCopilotRuntime(studio);
    const flow = runtime.getAuthFlow(flowId);
    if (!flow) throw new StudioError('진행 중인 GitHub 인증 세션을 찾을 수 없습니다.', 404);
    if (flow.status !== 'consent-required') throw new StudioError('평문 자격 증명 저장 동의를 요청하는 GitHub 인증 세션이 아닙니다.', 409);
    return runtime.respondPlaintextConsent(flowId, allowPlaintext);
  }

  async copilotLogout(studio: Studio): Promise<{ ok: true; loggedOut: boolean }> {
    return this.getCopilotRuntime(studio).logout();
  }

  async copilotListModels(studio: Studio, input: { profileId?: string; token?: string } = {}): Promise<CopilotModelSummary[]> {
    let token = (input.token ?? '').trim();
    if (!token && input.profileId) {
      const profile = studio.store.getLlmProfile(input.profileId);
      if (!profile) throw new StudioError('AI API 프로필을 찾을 수 없습니다.', 404);
      if (profile.provider !== 'github-copilot') {
        throw new StudioError('GitHub Copilot 프로필만 모델 목록 조회에 사용할 수 있습니다.', 400);
      }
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

  private makeCopilotTools(
    studio: Studio,
    tools: ToolDef[],
    allowQueueGeneration: boolean,
    turnCtx: ReturnType<typeof createAgentTurnContext>,
  ): CopilotToolSpec[] {
    return tools.map(t => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
      execute: async (args) => executeAgentTool(studio, t.name, args, allowQueueGeneration, turnCtx),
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
    const result = await callProviderTurn(
      profile.provider, profile.baseUrl, profile.model, apiKey,
      'You are a connectivity test. Reply briefly with OK.',
      initMessages, [], AbortSignal.timeout(25_000),
      { ...extractTuning(profile), streaming: false },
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
        usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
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
      ...(forceSequential && targets.length > 1 ? [{ at: now(), kind: 'info' as const, summary: '폴더 내 복장별 포즈 중복 금지(30% 일치 제한 · 3개마다 리셋) 모드가 켜져 있어 앞 복장의 포즈를 확인하며 1개씩 순차 설계해요.' }] : []),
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
      usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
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
      const baseSystemPrompt = buildChatSystemPrompt(studio, { folderId: state.folderId, projectId: state.projectId });
      const tools = buildAgentTools(studio, state.allowQueueGeneration, 'chat');
      const history = state.messages ?? [{ role: 'user' as const, content: state.instruction, at: state.startedAt }];
      const turnCtx = createAgentTurnContext(studio);

      if (profile.provider === 'github-copilot') {
        const { systemPrompt, prompt } = this.buildCopilotPromptPayload(
          studio,
          baseSystemPrompt,
          history.map(m => ({ role: m.role, content: m.content })),
        );
        const res = await this.getCopilotRuntime(studio).runAgentTurn({
          model: profile.model,
          githubToken: apiKey || undefined,
          systemPrompt,
          prompt,
          tools: this.makeCopilotTools(studio, tools, state.allowQueueGeneration, turnCtx),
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
        state.usage.inputTokens += res.usage.inputTokens;
        state.usage.outputTokens += res.usage.outputTokens;
        state.usage.totalTokens += res.usage.totalTokens;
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
        history.map(m => ({ role: m.role, content: m.content })),
      );

      let finalReply = '';
      let lastFinishReason: string | undefined;
      let nudgedAfterEmpty = false;
      let executedAnyTool = false;

      for (;;) {
        if (signal.aborted) throw new Error('작업이 중단되었습니다.');
        const turnMessages = attachAfterChatForTurn(profile.provider, messages, afterChatMessages);
        const res = await this.callTurnWithSleepRetry(studio, profile, apiKey, undefined, systemPrompt, turnMessages, tools, state, signal);
        lastFinishReason = res.finishReason;
        state.usage.inputTokens += res.usage.inputTokens;
        state.usage.outputTokens += res.usage.outputTokens;
        state.usage.totalTokens += res.usage.totalTokens;
        messages.push(res.rawAssistantMessage);

        if (res.text.trim()) finalReply = res.text.trim();
        if (!res.toolCalls.length) {
          if (isAbnormalFinishReason(res.finishReason)) {
            this.pushStep(state, { kind: 'error', summary: `모델 응답 중단 (finish_reason: ${res.finishReason})` });
            break;
          }
          // If model stopped with empty text right after a tool call, nudge once (~15 tokens) so it completes the task instead of stopping silently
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

        const geminiResponses: unknown[] = [];
        const anthropicResponses: unknown[] = [];
        for (const tc of res.toolCalls) {
          if (signal.aborted) throw new Error('작업이 중단되었습니다.');
          state.liveStatus = `도구 실행 중: ${tc.name}`;
          this.pushStep(state, { kind: 'tool_call', tool: tc.name, summary: `${tc.name} 호출` });
          this.persist(studio, state);
          const result = await executeAgentTool(studio, tc.name, tc.args, state.allowQueueGeneration, turnCtx);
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
    project: { id: string; name: string } | undefined,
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
      // Real OS sleep detector: a 1s heartbeat only jumps by >= sleepDetectGapMs when the OS actually suspended timers (sleep/lid close),
      // NEVER during a normal slow 20~60s LLM API response.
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
        );
      } catch (error) {
        if (signal.aborted) throw error;
        if (Date.now() - lastTick >= this.sleepDetectGapMs) sleptDuringRequest = true;
        // Non-retryable client errors (e.g. 400 Bad Request, 401 Invalid Key, 403, 404, 422) MUST fail immediately with the real error!
        if (!isRetryableProviderError(error, signal)) throw error;

        const reason = sanitizeMessage(error instanceof Error ? error.message : '연결 끊김', apiKey);
        let delayMs: number;
        if (sleptDuringRequest && sleepRecoveries < maxSleepRecoveries) {
          sleepRecoveries++;
          delayMs = this.retryDelaysMs[0] ?? 3000;
          this.pushStep(state, {
            kind: 'info',
            ...(project ? { projectId: project.id, projectName: project.name } : {}),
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
          ...(project ? { projectId: project.id, projectName: project.name } : {}),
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
    const tools = buildAgentTools(studio, allowQueueGeneration);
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
        tools: this.makeCopilotTools(studio, tools, allowQueueGeneration, turnCtx),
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
      state.usage.inputTokens += res.usage.inputTokens;
      state.usage.outputTokens += res.usage.outputTokens;
      state.usage.totalTokens += res.usage.totalTokens;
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
    for (;;) {
      if (signal.aborted) throw new Error('작업이 중단되었습니다.');
      const turnMessages = attachAfterChatForTurn(profile.provider, messages, afterChatMessages);
      const res = await this.callTurnWithSleepRetry(studio, profile, apiKey, project, systemPrompt, turnMessages, tools, state, signal);
      state.usage.inputTokens += res.usage.inputTokens;
      state.usage.outputTokens += res.usage.outputTokens;
      state.usage.totalTokens += res.usage.totalTokens;
      messages.push(res.rawAssistantMessage);

      if (res.text.trim()) finalReply = res.text.trim();
      if (!res.toolCalls.length) {
        if (isAbnormalFinishReason(res.finishReason)) {
          this.pushStep(state, { kind: 'error', projectId: project.id, projectName: project.name, summary: `모델 응답 중단 (finish_reason: ${res.finishReason})` });
          return finalReply || `모델이 응답을 중단했습니다 (사유: ${res.finishReason}).`;
        }
        this.pushStep(state, { kind: 'assistant', projectId: project.id, projectName: project.name, summary: finalReply || '응답을 마쳤어요.' });
        return finalReply;
      }

      const geminiResponses: unknown[] = [];
      const anthropicResponses: unknown[] = [];
      for (const tc of res.toolCalls) {
        if (signal.aborted) throw new Error('작업이 중단되었습니다.');
        state.liveStatus = `[${project.name}] 도구 실행 중: ${tc.name}`;
        this.pushStep(state, { kind: 'tool_call', projectId: project.id, projectName: project.name, tool: tc.name, summary: `${tc.name} 호출` });
        const result = await executeAgentTool(studio, tc.name, tc.args, allowQueueGeneration, turnCtx);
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
