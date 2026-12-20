import { createSign } from 'node:crypto';
import type { GeminiSafetyThreshold, LlmProviderKind, LlmReasoningEffort, LlmServiceTier, VertexAuthMode } from '../shared/types.js';
import { StudioError } from './studio.js';
import { redactSecrets } from './security.js';

export const BLOCKED_LLM_METADATA_HOSTS = new Set([
  '169.254.169.254',
  'fd00:ec2::254',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
]);

const BLOCKED_LLM_METADATA_DOMAINS = [
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.com',
] as const;

function getSelfStudioPort(): number {
  const parsed = Number(process.env.NAI_STUDIO_PORT ?? 3210);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : 3210;
}

function parseIpv4Octets(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    octets.push(n);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function parseIpv6Hextets(host: string): number[] | null {
  if (!host.includes(':')) return null;
  let normalized = host;
  const lastColon = normalized.lastIndexOf(':');
  const tail = normalized.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 ? missing !== 0 : missing < 1) return null;
  const parseGroup = (group: string): number | null => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
    return Number.parseInt(group, 16);
  };
  const out: number[] = [];
  for (const group of left) {
    const n = parseGroup(group);
    if (n === null) return null;
    out.push(n);
  }
  if (halves.length === 2) {
    for (let i = 0; i < missing; i++) out.push(0);
  }
  for (const group of right) {
    const n = parseGroup(group);
    if (n === null) return null;
    out.push(n);
  }
  return out.length === 8 ? out : null;
}

function extractMappedIpv4(hextets: readonly number[]): [number, number, number, number] | null {
  if (
    hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 &&
    hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0xffff
  ) {
    const hi = hextets[6]!;
    const lo = hextets[7]!;
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

export function validateLlmBaseUrlError(rawUrl: string, selfPort = getSelfStudioPort()): string | null {
  let u: URL;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return '올바른 http:// 또는 https:// API 주소를 입력해 주세요.';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return '올바른 http:// 또는 https:// API 주소를 입력해 주세요.';
  }
  if (u.username || u.password) {
    return 'API 주소에 사용자 이름이나 비밀번호를 포함할 수 없습니다.';
  }

  const rawHost = u.hostname.toLowerCase();
  let bare = rawHost.replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '');
  if (!bare) {
    return '올바른 http:// 또는 https:// API 주소를 입력해 주세요.';
  }
  // Re-canonicalize hosts that had trailing dots stripped (e.g. 0177.0.0.1.. or 0xa9fea9fe..)
  if (rawHost.endsWith('.') && !bare.includes(':')) {
    try {
      bare = new URL(`http://${bare}`).hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.+$/, '');
    } catch {
      return '올바른 http:// 또는 https:// API 주소를 입력해 주세요.';
    }
  }

  if (
    BLOCKED_LLM_METADATA_HOSTS.has(bare) ||
    BLOCKED_LLM_METADATA_DOMAINS.some(domain => bare.endsWith(`.${domain}`))
  ) {
    return '클라우드 메타데이터 주소는 API 주소로 사용할 수 없습니다.';
  }

  const effectivePort = u.port ? Number(u.port) : (u.protocol === 'https:' ? 443 : 80);

  const checkIpv4 = (octets: readonly [number, number, number, number]): string | null => {
    const [a, b] = octets;
    if (a === 0) {
      return '지정되지 않은 네트워크 주소(0.0.0.0)는 API 주소로 사용할 수 없습니다.';
    }
    if (a === 169 && b === 254) {
      return '링크-로컬 및 클라우드 메타데이터 대역(169.254.0.0/16)은 API 주소로 사용할 수 없습니다.';
    }
    if (a === 127 && effectivePort === selfPort) {
      return `Nyoru Studio 자체 서버 포트(${selfPort})는 API 주소로 사용할 수 없습니다.`;
    }
    return null;
  };

  const ipv4 = parseIpv4Octets(bare);
  if (ipv4) return checkIpv4(ipv4);

  const ipv6 = parseIpv6Hextets(bare);
  if (ipv6) {
    if (ipv6.every(h => h === 0)) {
      return '지정되지 않은 네트워크 주소(::)는 API 주소로 사용할 수 없습니다.';
    }
    if (ipv6[0] === 0xfd00 && ipv6[1] === 0x0ec2) {
      return '클라우드 메타데이터 주소는 API 주소로 사용할 수 없습니다.';
    }
    if ((ipv6[0]! & 0xffc0) === 0xfe80) {
      return 'IPv6 링크-로컬 대역(fe80::/10)은 API 주소로 사용할 수 없습니다.';
    }
    const mappedIpv4 = extractMappedIpv4(ipv6);
    if (mappedIpv4) return checkIpv4(mappedIpv4);
    const isIpv6Loopback = ipv6.slice(0, 7).every(h => h === 0) && ipv6[7] === 1;
    if (isIpv6Loopback && effectivePort === selfPort) {
      return `Nyoru Studio 자체 서버 포트(${selfPort})는 API 주소로 사용할 수 없습니다.`;
    }
    return null;
  }

  if (bare === 'localhost' || bare.endsWith('.localhost')) {
    if (effectivePort === selfPort) {
      return `Nyoru Studio 자체 서버 포트(${selfPort})는 API 주소로 사용할 수 없습니다.`;
    }
  }

  return null;
}

export function assertSafeLlmBaseUrl(rawUrl: string, selfPort?: number): void {
  const err = validateLlmBaseUrlError(rawUrl, selfPort);
  if (err) throw new StudioError(err, 400);
}

export async function fetchProvider(endpoint: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(endpoint, { ...init, redirect: 'error' });
  } catch (error) {
    const msg = error instanceof Error ? `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}` : '';
    if (/unexpected redirect/i.test(msg)) {
      throw new StudioError('보안을 위해 LLM API 리다이렉트는 허용되지 않습니다.', 400);
    }
    throw error;
  }
}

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
  let token_uri: string | undefined;
  if (typeof parsed.token_uri === 'string' && parsed.token_uri.trim()) {
    const candidate = parsed.token_uri.trim();
    const err = validateLlmBaseUrlError(candidate);
    if (err || !candidate.toLowerCase().startsWith('https://')) {
      throw new StudioError('Vertex 서비스 계정 JSON의 token_uri가 안전하지 않은 https:// 주소입니다.');
    }
    token_uri = candidate;
  }
  const private_key_id = typeof parsed.private_key_id === 'string' ? parsed.private_key_id.trim() : undefined;
  if (!client_email || !private_key || !private_key.includes('PRIVATE KEY')) {
    throw new StudioError('Vertex 서비스 계정 JSON에 client_email 또는 private_key가 누락되어 있습니다.');
  }
  return { client_email, private_key, project_id, token_uri, private_key_id };
}

export interface TurnTuningOptions {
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

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ProviderToolCall {
  id: string;
  callId?: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  cacheCreationTokens: number;
}

export interface ProviderTurnResult {
  text: string;
  toolCalls: ProviderToolCall[];
  finishReason?: string;
  usage: ProviderUsage;
  rawAssistantMessage: unknown;
}

export const isGeminiFamily = (provider: LlmProviderKind) => provider === 'gemini' || provider === 'vertex';

export function sanitizeMessage(msg: string, secret: string): string {
  let out = redactSecrets(msg, [secret]);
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
  selfPort?: number,
): Promise<string> {
  const cacheKey = `${sa.client_email}:${sa.private_key_id ?? ''}`;
  const cached = vertexTokenCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt - 60_000) {
    return cached.token;
  }
  const tokenUri = sa.token_uri || 'https://oauth2.googleapis.com/token';
  assertSafeLlmBaseUrl(tokenUri, selfPort);
  if (!tokenUri.toLowerCase().startsWith('https://')) {
    throw new StudioError('Vertex OAuth token_uri는 https:// 주소여야 합니다.', 400);
  }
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
  const res = await fetchProvider(tokenUri, {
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
    if (!/^[a-z0-9-]+$/i.test(location)) throw new StudioError('Vertex 리전(location) 형식이 올바르지 않습니다.', 400);
    const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
    return `https://${host}/v1/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(location)}/publishers/google/models/${encodedModel}:generateContent`;
  }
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

export function buildGeminiFunctionDeclaration(tool: ToolDef): Record<string, unknown> {
  const cleaned = cleanGeminiSchema(tool.parameters) as Record<string, unknown> | undefined;
  const props = cleaned?.properties && typeof cleaned.properties === 'object' ? cleaned.properties as Record<string, unknown> : undefined;
  const hasProps = Boolean(props && Object.keys(props).length > 0);
  return {
    name: tool.name,
    description: tool.description,
    ...(hasProps ? { parameters: cleaned } : {}),
  };
}

export function makeGeminiFunctionResponse(tc: ProviderToolCall, result: { ok: boolean; body: unknown }) {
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

export function safeJsonParse(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
    } catch { return {}; }
  }
  return {};
}

export class ProviderHttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export const DEFAULT_RETRY_DELAYS_MS = [3000, 6000, 12000, 20000, 30000, 30000];
const RETRYABLE_HTTP_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 520, 522, 524]);

export function isRetryableProviderError(error: unknown, userSignal: AbortSignal): boolean {
  if (userSignal.aborted) return false;
  if (error instanceof StudioError) return false;
  if (error instanceof ProviderHttpError) return RETRYABLE_HTTP_STATUS.has(error.status);
  if (error instanceof Error) {
    const name = error.name || '';
    const msg = `${error.message} ${String((error as { cause?: unknown }).cause ?? '')}`.toLowerCase();
    if (/unexpected redirect/i.test(msg)) return false;
    if (name === 'TimeoutError' || name === 'AbortError' || name === 'TypeError') return true;
    if (/fetch failed|econnreset|etimedout|enotfound|eai_again|econnrefused|enetunreach|ehostunreach|epipe|socket|network|timeout|aborted|terminated|premature close|other side closed/i.test(msg)) {
      return true;
    }
  }
  return false;
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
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

/**
 * Helper to fetch with an initial-headers timeout while letting active SSE streams continue beyond headerTimeoutMs.
 */
async function fetchWithInitialTimeout(
  endpoint: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  headerTimeoutMs: number,
  useStreaming: boolean,
): Promise<Response> {
  if (!useStreaming) {
    return fetchProvider(endpoint, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.any([signal, AbortSignal.timeout(headerTimeoutMs)]),
    });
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
    const response = await fetchProvider(endpoint, { method: 'POST', headers, body, signal: headerCtrl.signal });
    clearTimeout(headerTimer);
    return response;
  } catch (err) {
    clearTimeout(headerTimer);
    if (headerCtrl.signal.aborted && headerCtrl.signal.reason instanceof Error) throw headerCtrl.signal.reason;
    throw err;
  } finally {
    signal.removeEventListener('abort', onUserAbort);
  }
}

function shouldAttachOpenRouterCacheControl(baseUrl: string, model: string): boolean {
  return /(?:^|\/\/)([^/]*\.)?openrouter\.ai(?:\/|$)/i.test(baseUrl)
    && /^(?:anthropic|google)\//i.test(model.trim());
}

/**
 * Attach non-mutating OpenRouter ephemeral cache breakpoints on system + latest user turn
 * for Anthropic / Google models routed through OpenRouter.
 */
function buildOpenAiMessagesWithOptionalCaching(
  systemPrompt: string,
  messages: unknown[],
  attachCacheControl: boolean,
): unknown[] {
  const sysMsg = attachCacheControl && systemPrompt.trim()
    ? { role: 'system', content: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }] }
    : { role: 'system', content: systemPrompt };
  if (!attachCacheControl || messages.length < 2) {
    return [sysMsg, ...messages];
  }
  const cloned = [...messages];
  // Place a second ephemeral breakpoint on the last user message so multi-turn conversation prefixes stay cached.
  for (let i = cloned.length - 1; i >= 0; i--) {
    const m = cloned[i] as { role?: string; content?: unknown } | undefined;
    if (m?.role === 'user' && typeof m.content === 'string' && m.content.trim()) {
      cloned[i] = {
        ...m,
        content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }],
      };
      break;
    }
  }
  return [sysMsg, ...cloned];
}

/**
 * Attach non-mutating Anthropic ephemeral cache_control breakpoint on the latest user/tool_result turn
 * so every multi-turn tool call loop reuses the entire prior conversation prefix (up to 90% input discount).
 */
function buildAnthropicMessagesWithCaching(messages: unknown[]): unknown[] {
  if (messages.length < 2) return messages;
  const cloned = [...messages];
  for (let i = cloned.length - 1; i >= 0; i--) {
    const m = cloned[i] as { role?: string; content?: unknown } | undefined;
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string' && m.content.trim()) {
      cloned[i] = {
        ...m,
        content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }],
      };
      break;
    }
    if (Array.isArray(m.content) && m.content.length > 0) {
      const nextBlocks = [...m.content];
      const lastIdx = nextBlocks.length - 1;
      const lastBlk = nextBlocks[lastIdx];
      if (lastBlk && typeof lastBlk === 'object') {
        nextBlocks[lastIdx] = { ...(lastBlk as Record<string, unknown>), cache_control: { type: 'ephemeral' } };
        cloned[i] = { ...m, content: nextBlocks };
        break;
      }
    }
  }
  return cloned;
}

export async function callProviderTurn(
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
  selfPort?: number,
): Promise<ProviderTurnResult> {
  if (provider !== 'vertex' || baseUrl.trim()) {
    assertSafeLlmBaseUrl(baseUrl, selfPort);
  }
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

  const root = baseUrl.trim().replace(/\/+$/, '');
  const temp = tuning.temperature !== undefined && tuning.temperature !== null ? tuning.temperature : undefined;
  const topP = tuning.topP !== undefined && tuning.topP !== null ? tuning.topP : undefined;
  const maxTokens = tuning.maxTokens !== undefined && tuning.maxTokens !== null ? tuning.maxTokens : undefined;
  const freqPen = tuning.frequencyPenalty !== undefined && tuning.frequencyPenalty !== null ? tuning.frequencyPenalty : undefined;
  const presPen = tuning.presencePenalty !== undefined && tuning.presencePenalty !== null ? tuning.presencePenalty : undefined;
  const effort = tuning.reasoningEffort && tuning.reasoningEffort !== 'default' ? tuning.reasoningEffort : undefined;
  const safetyThreshold = tuning.geminiSafetyThreshold && tuning.geminiSafetyThreshold !== 'default' ? tuning.geminiSafetyThreshold : undefined;

  if (provider === 'openai-compatible') {
    const endpoint = root.endsWith('/chat/completions') ? root : `${root}/chat/completions`;
    assertSafeLlmBaseUrl(endpoint, selfPort);
    const useOpenRouterCache = shouldAttachOpenRouterCacheControl(baseUrl, model);
    const outgoingMessages = buildOpenAiMessagesWithOptionalCaching(systemPrompt, messages, useOpenRouterCache);
    const baseBody: Record<string, unknown> = {
      model,
      messages: outgoingMessages,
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
    const openAiHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(useStreaming ? { Accept: 'text/event-stream, application/json' } : {}),
      ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
    };
    const sendOpenAi = (includeUsageOption: boolean) => {
      const body: Record<string, unknown> = {
        ...baseBody,
        ...(useStreaming ? { stream: true, ...(includeUsageOption ? { stream_options: { include_usage: true } } : {}) } : {}),
      };
      return fetchWithInitialTimeout(endpoint, openAiHeaders, JSON.stringify(body), signal, headerTimeoutMs, useStreaming);
    };

    let res = await sendOpenAi(true);
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      if (useStreaming && res.status === 400 && /stream_options/i.test(errText)) {
        res = await sendOpenAi(false);
        if (!res.ok) {
          const retryErr = await res.text().catch(() => '');
          throw new ProviderHttpError(res.status, `API 오류 (${res.status}): ${sanitizeMessage(retryErr || res.statusText, apiKey)}`);
        }
      } else {
        throw new ProviderHttpError(res.status, `API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
      }
    }

    type OpenAiUsagePayload = {
      prompt_tokens?: number;
      completion_tokens?: number;
      total_tokens?: number;
      cached_tokens?: number;
      prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    };

    if (useStreaming && isEventStreamResponse(res)) {
      const textParts: string[] = [];
      const reasoningParts: string[] = [];
      const reasoningContentParts: string[] = [];
      const reasoningDetails: Array<Record<string, unknown>> = [];
      let finishReason: string | undefined;
      let inputTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      let cachedTokens = 0;
      let cacheCreationTokens = 0;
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
            usage?: OpenAiUsagePayload;
          };
          try { chunk = JSON.parse(trimmed) as typeof chunk; } catch { return; }
          sawChunk = true;
          if (chunk.error?.message) {
            throw new ProviderHttpError(typeof chunk.error.code === 'number' ? chunk.error.code : 500, `API 오류: ${sanitizeMessage(chunk.error.message, apiKey)}`);
          }
          if (chunk.usage) {
            if (typeof chunk.usage.prompt_tokens === 'number') inputTokens = chunk.usage.prompt_tokens;
            if (typeof chunk.usage.completion_tokens === 'number') outputTokens = chunk.usage.completion_tokens;
            totalTokens = typeof chunk.usage.total_tokens === 'number' ? chunk.usage.total_tokens : (inputTokens + outputTokens);
            const cRead = chunk.usage.prompt_tokens_details?.cached_tokens ?? chunk.usage.cached_tokens;
            if (typeof cRead === 'number') cachedTokens = cRead;
            const cWrite = chunk.usage.prompt_tokens_details?.cache_write_tokens;
            if (typeof cWrite === 'number') cacheCreationTokens = cWrite;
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
        usage: { inputTokens, outputTokens, totalTokens: totalTokens || (inputTokens + outputTokens), cachedTokens, cacheCreationTokens },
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
      usage?: OpenAiUsagePayload;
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
    const cachedTokens = json.usage?.prompt_tokens_details?.cached_tokens ?? json.usage?.cached_tokens ?? 0;
    const cacheCreationTokens = json.usage?.prompt_tokens_details?.cache_write_tokens ?? 0;
    return {
      text,
      toolCalls,
      finishReason: choice?.finish_reason,
      usage: { inputTokens, outputTokens, totalTokens, cachedTokens, cacheCreationTokens },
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
        const accessToken = await getVertexAccessToken(sa, AbortSignal.any([signal, AbortSignal.timeout(headerTimeoutMs)]), selfPort);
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
    assertSafeLlmBaseUrl(endpoint, selfPort);

    const buildThinkingConfig = (): Record<string, unknown> | undefined => {
      if (!effort) return undefined;
      if (/gemini-3/i.test(model)) {
        if (effort === 'none') return undefined;
        return { thinkingLevel: effort === 'low' ? 'LOW' : effort === 'medium' ? 'MEDIUM' : 'HIGH' };
      }
      if (effort === 'none') {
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

    const res = await fetchWithInitialTimeout(endpoint, reqHeaders, JSON.stringify(body), signal, headerTimeoutMs, useStreaming);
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
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; totalTokenCount?: number; cachedContentTokenCount?: number };
    };

    if (useStreaming && isEventStreamResponse(res)) {
      const parts: GeminiPart[] = [];
      let finishReason: string | undefined;
      let inputTokens = 0;
      let outputTokens = 0;
      let totalTokens = 0;
      let cachedTokens = 0;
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
            if (typeof chunk.usageMetadata.cachedContentTokenCount === 'number') cachedTokens = chunk.usageMetadata.cachedContentTokenCount;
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
        usage: { inputTokens, outputTokens, totalTokens: totalTokens || (inputTokens + outputTokens), cachedTokens, cacheCreationTokens: 0 },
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
    const cachedTokens = json.usageMetadata?.cachedContentTokenCount ?? 0;
    const totalTokens = json.usageMetadata?.totalTokenCount ?? (inputTokens + outputTokens);
    return {
      text,
      toolCalls,
      finishReason: cand?.finishReason,
      usage: { inputTokens, outputTokens, totalTokens, cachedTokens, cacheCreationTokens: 0 },
      rawAssistantMessage: { role: 'model', parts },
    };
  }

  // anthropic (with explicit ephemeral prompt caching breakpoints on system + tools + latest user turn)
  const endpoint = root.endsWith('/messages') ? root : `${root}/messages`;
  assertSafeLlmBaseUrl(endpoint, selfPort);
  const useClaudeThinking = effort && effort !== 'none';
  const anthropicTools = tools.map((t, idx) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
    ...(idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
  }));
  const body: Record<string, unknown> = {
    model,
    max_tokens: maxTokens ?? 8192,
    ...(systemPrompt.trim()
      ? { system: [{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }] }
      : {}),
    messages: buildAnthropicMessagesWithCaching(messages),
    ...(useStreaming ? { stream: true } : {}),
    ...(useClaudeThinking
      ? { thinking: { type: 'enabled', budget_tokens: effort === 'low' ? 1024 : effort === 'medium' ? 2048 : 4096 } }
      : { ...(temp !== undefined ? { temperature: temp } : {}), ...(topP !== undefined ? { top_p: topP } : {}) }),
    ...(anthropicTools.length ? { tools: anthropicTools } : {}),
  };
  const anthropicHeaders: Record<string, string> = {
    'Content-Type': 'application/json',
    'anthropic-version': '2023-06-01',
    ...(useStreaming ? { Accept: 'text/event-stream, application/json' } : {}),
    ...(apiKey ? { 'x-api-key': apiKey } : {}),
  };
  const res = await fetchWithInitialTimeout(endpoint, anthropicHeaders, JSON.stringify(body), signal, headerTimeoutMs, useStreaming);

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new ProviderHttpError(res.status, `Anthropic API 오류 (${res.status}): ${sanitizeMessage(errText || res.statusText, apiKey)}`);
  }

  if (useStreaming && isEventStreamResponse(res)) {
    const blockMap = new Map<number, { type: string; text?: string; thinking?: string; signature?: string; id?: string; name?: string; inputJson?: string; input?: Record<string, unknown> }>();
    let stopReason: string | undefined;
    let uncachedInputTokens = 0;
    let cacheReadTokens = 0;
    let cacheCreationTokens = 0;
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
          message?: { usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number } };
          content_block?: { type?: string; text?: string; thinking?: string; signature?: string; id?: string; name?: string; input?: Record<string, unknown> };
          delta?: { type?: string; text?: string; thinking?: string; signature?: string; partial_json?: string; stop_reason?: string };
          usage?: { output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
          error?: { message?: string };
        };
        try { ev = JSON.parse(trimmed) as typeof ev; } catch { return; }
        if (ev.type === 'error' && ev.error?.message) {
          throw new ProviderHttpError(500, `Anthropic API 오류: ${sanitizeMessage(ev.error.message, apiKey)}`);
        }
        if (ev.type === 'message_start' && ev.message?.usage) {
          if (typeof ev.message.usage.input_tokens === 'number') uncachedInputTokens = ev.message.usage.input_tokens;
          if (typeof ev.message.usage.output_tokens === 'number') outputTokens = ev.message.usage.output_tokens;
          if (typeof ev.message.usage.cache_read_input_tokens === 'number') cacheReadTokens = ev.message.usage.cache_read_input_tokens;
          if (typeof ev.message.usage.cache_creation_input_tokens === 'number') cacheCreationTokens = ev.message.usage.cache_creation_input_tokens;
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
          if (typeof ev.usage?.cache_read_input_tokens === 'number') cacheReadTokens = ev.usage.cache_read_input_tokens;
          if (typeof ev.usage?.cache_creation_input_tokens === 'number') cacheCreationTokens = ev.usage.cache_creation_input_tokens;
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
    const totalInput = uncachedInputTokens + cacheReadTokens + cacheCreationTokens;
    return {
      text,
      toolCalls,
      finishReason: stopReason,
      usage: { inputTokens: totalInput, outputTokens, totalTokens: totalInput + outputTokens, cachedTokens: cacheReadTokens, cacheCreationTokens },
      rawAssistantMessage: { role: 'assistant', content: blocks },
    };
  }

  const json = await res.json() as {
    stop_reason?: string;
    content?: Array<{ type?: string; text?: string; id?: string; name?: string; input?: Record<string, unknown> }>;
    usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  };
  const blocks = json.content ?? [];
  const text = blocks.filter(b => b.type === 'text' && b.text).map(b => b.text!).join('\n');
  const toolCalls: ProviderToolCall[] = blocks
    .filter(b => b.type === 'tool_use' && b.name)
    .map((b, i) => ({ id: b.id || `ant_${i}_${Date.now()}`, name: b.name!, args: safeJsonParse(b.input) }));
  const uncachedInput = json.usage?.input_tokens ?? 0;
  const cacheReadTokens = json.usage?.cache_read_input_tokens ?? 0;
  const cacheCreationTokens = json.usage?.cache_creation_input_tokens ?? 0;
  const totalInput = uncachedInput + cacheReadTokens + cacheCreationTokens;
  const outputTokens = json.usage?.output_tokens ?? 0;
  return {
    text,
    toolCalls,
    finishReason: json.stop_reason,
    usage: { inputTokens: totalInput, outputTokens, totalTokens: totalInput + outputTokens, cachedTokens: cacheReadTokens, cacheCreationTokens },
    rawAssistantMessage: { role: 'assistant', content: blocks },
  };
}
