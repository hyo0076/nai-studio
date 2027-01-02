import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bot, Check, Copy, ExternalLink, LogIn, LogOut, Pencil, PlugZap, Plus, RefreshCw, ShieldCheck, Star, Trash2, Upload, X } from 'lucide-react';
import type { CopilotAuthFlowState, CopilotModelSummary, CopilotStatusSummary, GeminiSafetyThreshold, LlmProfile, LlmProviderKind, LlmReasoningEffort, LlmServiceTier, StudioState, VertexAuthMode } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, EmptyState, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';
import { RisuPresetPanel } from './RisuPresetPanel';

export const SERVICE_TIER_OPTIONS: Array<[LlmServiceTier, string]> = [
  ['auto', '기본 (Standard)'],
  ['flex', 'Flex (50% 반값·저속)'],
];

export const REASONING_EFFORT_OPTIONS: Array<[LlmReasoningEffort, string]> = [
  ['default', '모델 기본'],
  ['none', '끄기'],
  ['low', '낮음 (Low)'],
  ['medium', '중간 (Medium)'],
  ['high', '높음 (High)'],
];

export const TEMPERATURE_PRESETS: Array<[number | null, string]> = [
  [null, '모델 기본'],
  [0.2, '0.2 (정확)'],
  [0.5, '0.5 (균형)'],
  [0.7, '0.7 (자연)'],
  [1.0, '1.0 (창의)'],
];

interface QuickPreset {
  label: string;
  name: string;
  provider: LlmProviderKind;
  baseUrl: string;
  model: string;
  vertexAuthMode?: VertexAuthMode;
  vertexLocation?: string;
  warnTos?: boolean;
}

const VERTEX_LOCATION_PRESETS = ['global', 'us-central1', 'us-east5', 'europe-west4', 'asia-northeast3'] as const;

const PROVIDER_PRESETS: QuickPreset[] = [
  { label: 'OpenAI', name: 'OpenAI', provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
  { label: 'OpenRouter', name: 'OpenRouter', provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4' },
  { label: 'Google Gemini', name: 'Gemini', provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro' },
  { label: 'Vertex AI (API 키)', name: 'Vertex AI', provider: 'vertex', baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-2.5-pro', vertexAuthMode: 'api-key', vertexLocation: 'global' },
  { label: 'Vertex AI (JSON)', name: 'Vertex AI (JSON)', provider: 'vertex', baseUrl: 'https://aiplatform.googleapis.com/v1', model: 'gemini-2.5-pro', vertexAuthMode: 'service-account', vertexLocation: 'global' },
  { label: 'Anthropic Claude', name: 'Claude', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514' },
  { label: 'GitHub Copilot (공식)', name: 'GitHub Copilot', provider: 'github-copilot', baseUrl: '', model: 'gpt-4.1' },
  { label: 'DeepSeek', name: 'DeepSeek', provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: '로컬/프록시', name: '로컬 LLM', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b' },
];

const PROVIDER_LABELS: Record<LlmProviderKind, string> = {
  'openai-compatible': 'OpenAI 호환',
  gemini: 'Google Gemini',
  vertex: 'Google Vertex AI',
  anthropic: 'Anthropic Claude',
  'github-copilot': 'GitHub Copilot (공식)',
};

export function LlmSettingsPanel({ state, refresh }: { state: StudioState; refresh: () => Promise<void> }) {
  const [profiles, setProfiles] = useState<LlmProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [provider, setProvider] = useState<LlmProviderKind>('openai-compatible');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [vertexAuthMode, setVertexAuthMode] = useState<VertexAuthMode>('api-key');
  const [vertexProjectId, setVertexProjectId] = useState('');
  const [vertexLocation, setVertexLocation] = useState('global');
  const [parsedSaEmail, setParsedSaEmail] = useState('');
  const jsonFileRef = useRef<HTMLInputElement>(null);
  const [serviceTier, setServiceTier] = useState<LlmServiceTier>('auto');
  const [temperature, setTemperature] = useState<number | null>(null);
  const [topP, setTopP] = useState<number | null>(null);
  const [maxTokens, setMaxTokens] = useState<number | null>(null);
  const [frequencyPenalty, setFrequencyPenalty] = useState<number | null>(null);
  const [presencePenalty, setPresencePenalty] = useState<number | null>(null);
  const [reasoningEffort, setReasoningEffort] = useState<LlmReasoningEffort>('default');
  const [geminiSafetyThreshold, setGeminiSafetyThreshold] = useState<GeminiSafetyThreshold>('default');
  const [streaming, setStreaming] = useState(true);
  const [isDefault, setIsDefault] = useState(true);
  const [showTosWarning, setShowTosWarning] = useState(false);
  const [topSystemPrompt, setTopSystemPrompt] = useState(() => state.settings.agentSystemPrompt ?? '');
  const [topPromptSaved, setTopPromptSaved] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const [copilotStatus, setCopilotStatus] = useState<CopilotStatusSummary | null>(null);
  const [copilotLoading, setCopilotLoading] = useState(false);
  const [copilotFlow, setCopilotFlow] = useState<CopilotAuthFlowState | null>(null);
  const [copilotBusy, setCopilotBusy] = useState(false);
  const [copilotModels, setCopilotModels] = useState<CopilotModelSummary[]>([]);
  const [copilotModelsLoading, setCopilotModelsLoading] = useState(false);
  const [copilotNotice, setCopilotNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedCode, setCopiedCode] = useState(false);
  const [clearCopilotToken, setClearCopilotToken] = useState(false);
  const task = useTask(refresh);
  const allowMcpAgentCall = Boolean(state.settings.allowMcpAgentCall);
  const editingProfile = editingId ? profiles.find(p => p.id === editingId) ?? null : null;

  useEffect(() => { setTopSystemPrompt(state.settings.agentSystemPrompt ?? ''); }, [state.settings.agentSystemPrompt]);

  const loadProfiles = async () => {
    setLoading(true);
    try {
      setProfiles(await api<LlmProfile[]>('/api/llm/profiles'));
    } catch (error) {
      task.setError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { void loadProfiles(); }, []);

  const loadCopilotStatus = async () => {
    setCopilotLoading(true);
    try {
      const status = await api<CopilotStatusSummary>('/api/llm/copilot/status');
      setCopilotStatus(status);
      return status;
    } catch (error) {
      setCopilotNotice({ ok: false, text: errorMessage(error) });
      return null;
    } finally {
      setCopilotLoading(false);
    }
  };

  const loadCopilotModels = async (opts?: { profileId?: string; token?: string }) => {
    setCopilotModelsLoading(true);
    setCopilotNotice(null);
    try {
      const payload: { profileId?: string; token?: string } = {};
      const pid = opts?.profileId ?? (editingId ?? undefined);
      const tok = opts?.token !== undefined ? opts.token : (clearCopilotToken ? '' : apiKey.trim());
      if (tok) payload.token = tok;
      else if (pid && !clearCopilotToken) payload.profileId = pid;
      const list = await api<CopilotModelSummary[]>('/api/llm/copilot/models', 'POST', payload);
      setCopilotModels(list);
      if (list.length > 0 && !model.trim()) {
        setModel(list[0]!.id);
      }
      setCopilotNotice({ ok: true, text: `사용 가능한 Copilot 모델 ${list.length}개를 불러왔어요.` });
    } catch (error) {
      setCopilotNotice({ ok: false, text: errorMessage(error) });
    } finally {
      setCopilotModelsLoading(false);
    }
  };

  const startCopilotAuth = async () => {
    setCopilotBusy(true);
    setCopilotNotice(null);
    setCopiedCode(false);
    try {
      const flow = await api<CopilotAuthFlowState>('/api/llm/copilot/auth/start', 'POST', {});
      setCopilotFlow(flow);
      if (flow.status === 'completed') {
        await loadCopilotStatus();
        setCopilotNotice({ ok: true, text: `GitHub 로그인 완료! (${flow.account ? `@${flow.account.login}` : '연결됨'})` });
        void loadCopilotModels({ token: '' });
      }
    } catch (error) {
      setCopilotNotice({ ok: false, text: errorMessage(error) });
    } finally {
      setCopilotBusy(false);
    }
  };

  const cancelCopilotAuth = async () => {
    if (!copilotFlow) return;
    setCopilotBusy(true);
    try {
      await api(`/api/llm/copilot/auth/${copilotFlow.flowId}/cancel`, 'POST', {});
      setCopilotFlow(null);
      setCopilotNotice({ ok: false, text: 'GitHub 로그인 인증을 취소했어요.' });
    } catch (error) {
      setCopilotNotice({ ok: false, text: errorMessage(error) });
    } finally {
      setCopilotBusy(false);
    }
  };

  const respondCopilotConsent = async (allowPlaintext: boolean) => {
    if (!copilotFlow) return;
    setCopilotBusy(true);
    setCopilotNotice(null);
    try {
      const next = await api<CopilotAuthFlowState>(`/api/llm/copilot/auth/${copilotFlow.flowId}/consent`, 'POST', { allowPlaintext });
      setCopilotFlow(next);
      if (!allowPlaintext) {
        setCopilotNotice({ ok: false, text: '평문 자격 증명 저장에 동의하지 않아 GitHub 로그인을 취소했어요.' });
      }
    } catch (error) {
      setCopilotNotice({ ok: false, text: errorMessage(error) });
    } finally {
      setCopilotBusy(false);
    }
  };

  const logoutCopilot = async () => {
    setCopilotBusy(true);
    setCopilotNotice(null);
    try {
      await api('/api/llm/copilot/auth/logout', 'POST', {});
      setCopilotFlow(null);
      setCopilotModels([]);
      await loadCopilotStatus();
      setCopilotNotice({ ok: true, text: 'GitHub Copilot 계정을 로그아웃했어요.' });
    } catch (error) {
      setCopilotNotice({ ok: false, text: errorMessage(error) });
    } finally {
      setCopilotBusy(false);
    }
  };

  const copyDeviceCode = async (code: string) => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 1800);
    } catch {
      setCopilotNotice({ ok: false, text: '클립보드 복사에 실패했어요. 위 코드를 직접 드래그해 복사해 주세요.' });
    }
  };

  useEffect(() => {
    if (provider === 'github-copilot') {
      void loadCopilotStatus();
    }
  }, [provider]);

  useEffect(() => {
    if (!copilotFlow || copilotFlow.status !== 'pending') return;
    let disposed = false;
    const poll = () => {
      void api<CopilotAuthFlowState>(`/api/llm/copilot/auth/${copilotFlow.flowId}`).then(next => {
        if (disposed) return;
        setCopilotFlow(next);
        if (next.status === 'completed') {
          void loadCopilotStatus();
          setCopilotNotice({ ok: true, text: `GitHub 로그인 완료! (${next.account ? `@${next.account.login}` : '연결됨'})` });
          void loadCopilotModels({ token: '' });
        } else if (next.status === 'failed') {
          setCopilotNotice({ ok: false, text: next.error || 'GitHub 로그인에 실패했어요.' });
        } else if (next.status === 'cancelled') {
          setCopilotNotice({ ok: false, text: 'GitHub 로그인이 취소되었어요.' });
        }
      }).catch(() => {});
    };
    const timer = setInterval(poll, 1500);
    return () => {
      disposed = true;
      clearInterval(timer);
    };
  }, [copilotFlow?.flowId, copilotFlow?.status]);

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setProvider('openai-compatible');
    setBaseUrl('https://api.openai.com/v1');
    setModel('');
    setApiKey('');
    setVertexAuthMode('api-key');
    setVertexProjectId('');
    setVertexLocation('global');
    setParsedSaEmail('');
    setServiceTier('auto');
    setTemperature(null);
    setTopP(null);
    setMaxTokens(null);
    setFrequencyPenalty(null);
    setPresencePenalty(null);
    setReasoningEffort('default');
    setGeminiSafetyThreshold('default');
    setStreaming(true);
    setIsDefault(profiles.length === 0);
    setShowTosWarning(false);
    setClearCopilotToken(false);
    setCopilotNotice(null);
  };

  const applyPreset = (preset: QuickPreset) => {
    const isAutoPresetName = !name.trim() || PROVIDER_PRESETS.some(p => p.name === name.trim());
    if (!editingId && isAutoPresetName) setName(preset.name);
    setProvider(preset.provider);
    setBaseUrl(preset.baseUrl);
    setModel(preset.model);
    if (preset.provider === 'vertex') {
      setVertexAuthMode(preset.vertexAuthMode ?? 'api-key');
      setVertexLocation(preset.vertexLocation ?? 'global');
    }
    setClearCopilotToken(false);
    setShowTosWarning(Boolean(preset.warnTos));
  };

  const inspectServiceAccountInput = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) { setParsedSaEmail(''); return; }
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed.project_id === 'string' && parsed.project_id.trim()) {
        setVertexProjectId(parsed.project_id.trim());
      }
      setParsedSaEmail(typeof parsed.client_email === 'string' ? parsed.client_email.trim() : '');
    } catch {
      setParsedSaEmail('');
    }
  };

  const startEdit = (profile: LlmProfile) => {
    setEditingId(profile.id);
    setName(profile.name);
    setProvider(profile.provider);
    setBaseUrl(profile.baseUrl);
    setModel(profile.model);
    setApiKey('');
    setVertexAuthMode(profile.vertexAuthMode ?? (profile.keyHint.startsWith('SA:') ? 'service-account' : 'api-key'));
    setVertexProjectId(profile.vertexProjectId ?? '');
    setVertexLocation(profile.vertexLocation ?? 'global');
    setParsedSaEmail('');
    setServiceTier(profile.serviceTier ?? 'auto');
    setTemperature(profile.temperature ?? null);
    setTopP(profile.topP ?? null);
    setMaxTokens(profile.maxTokens ?? null);
    setFrequencyPenalty(profile.frequencyPenalty ?? null);
    setPresencePenalty(profile.presencePenalty ?? null);
    setReasoningEffort(profile.reasoningEffort ?? 'default');
    setGeminiSafetyThreshold(profile.geminiSafetyThreshold ?? 'default');
    setStreaming(profile.streaming !== false);
    setIsDefault(profile.isDefault);
    setClearCopilotToken(false);
    setShowTosWarning(profile.provider !== 'github-copilot' && /github|copilot/i.test(profile.baseUrl));
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    await task.run(async () => {
      const normalizedBaseUrl = provider === 'github-copilot' ? '' : baseUrl.trim();
      const sharedTuning = {
        ...(provider === 'vertex' ? {
          vertexAuthMode,
          vertexProjectId: vertexProjectId.trim(),
          vertexLocation: vertexLocation.trim() || 'global',
        } : {}),
        serviceTier,
        temperature,
        topP,
        maxTokens,
        frequencyPenalty,
        presencePenalty,
        reasoningEffort,
        geminiSafetyThreshold,
        streaming,
        isDefault,
      };
      if (editingId) {
        const body: Record<string, unknown> = {
          name: name.trim(),
          provider,
          baseUrl: normalizedBaseUrl,
          model: model.trim(),
          ...sharedTuning,
        };
        if (provider === 'github-copilot' && clearCopilotToken) body.apiKey = '';
        else if (apiKey.trim()) body.apiKey = apiKey.trim();
        await api(`/api/llm/profiles/${editingId}`, 'PATCH', body);
      } else {
        await api('/api/llm/profiles', 'POST', {
          name: name.trim(),
          provider,
          baseUrl: normalizedBaseUrl,
          model: model.trim(),
          apiKey: apiKey.trim(),
          ...sharedTuning,
        });
      }
      await loadProfiles();
      resetForm();
    });
  };

  const testProfile = async (profileId: string) => {
    setTestingId(profileId);
    task.setError(null);
    try {
      const res = await api<{ ok: boolean; reply: string; usage: { totalTokens: number } }>(`/api/llm/profiles/${profileId}/test`, 'POST', {});
      setTestResults(prev => ({
        ...prev,
        [profileId]: { ok: true, text: `연결 성공 (“${res.reply.slice(0, 40)}” · ${res.usage.totalTokens.toLocaleString()} 토큰)` },
      }));
    } catch (error) {
      setTestResults(prev => ({
        ...prev,
        [profileId]: { ok: false, text: errorMessage(error) },
      }));
    } finally {
      setTestingId(null);
    }
  };

  const isTosWarnTarget = provider !== 'github-copilot' && (showTosWarning || /github|copilot/i.test(baseUrl));

  return <div className="settings-content">
    <div className={`ai-style-permission-box ${allowMcpAgentCall ? 'unlocked' : ''}`}>
      <div className="inline-note">
        {allowMcpAgentCall ? <AlertTriangle size={20} /> : <ShieldCheck size={20} />}
        <p>
          {allowMcpAgentCall ? (
            <>
              <strong>⚠️ 외부 AI(MCP)의 내장 AI API 대리 호출이 열려 있어요 (책임 안 짐니당~!)</strong> — RisuAI·Codex 등 외부 MCP AI가 <code>run_studio_agent</code> 도구로 내장 AI API를 호출해 토큰·크레딧을 소모할 수 있으며, 일부 API의 제3자 재호출 제한 약관에 저촉될 수 있어요. 크레딧 소모 및 약관 위반에 대한 모든 책임은 사용자에게 있습니다. <strong>(책임 안 짐니당~!)</strong> 단, 켜더라도 API 키 원문 조회·프로필 수정은 절대 불가능해요.
            </>
          ) : (
            <>
              <strong>외부 AI(MCP) 완전 격리 &amp; 크레딧 보호 중</strong> — 등록한 API 키는 PC 내부에서 암호화(DPAPI + AES-256-GCM) 저장되며, 기본 상태에서는 RisuAI·Codex 등 외부 AI가 이 API를 조회·수정·호출할 수 없어요.
            </>
          )}
        </p>
      </div>
      <Toggle
        label="외부 AI(MCP)가 내장 AI 에이전트를 호출할 수 있게 허용 (책임 안 짐니당~)"
        hint="체크하면 외부 MCP AI가 run_studio_agent 도구로 캐릭터 설계를 위임할 수 있어요. 크레딧 소모·약관 책임은 전적으로 사용자에게 있어요."
        checked={allowMcpAgentCall}
        disabled={task.busy}
        onChange={value => void task.run(async () => {
          await api('/api/settings', 'POST', { ...state.settings, allowMcpAgentCall: value });
        })}
      />
    </div>

    <section className="form-section">
      <h3>최상단 시스템 프롬프트 (모든 API 호출 맨 위에 포함)</h3>
      <Field
        label="내장 AI 에이전트 최상단 지시문"
        hint="여기에 적은 내용은 자유 대화·일괄 설계 등 모든 내장 API 호출의 시스템 프롬프트 맨 위에 최우선으로 전달돼요."
      >
        <textarea
          rows={4}
          value={topSystemPrompt}
          onChange={event => { setTopPromptSaved(false); setTopSystemPrompt(event.target.value); }}
          placeholder="예: 모든 캐릭터는 애니메이션풍 성인 체형으로 일관되게 설계하고, 한국어로 작업 결과를 간결하게 보고해 줘."
        />
      </Field>
      <div className="button-row">
        <Button
          variant="primary"
          busy={task.busy}
          onClick={() => void task.run(async () => {
            await api('/api/settings', 'POST', { ...state.settings, agentSystemPrompt: topSystemPrompt });
            setTopPromptSaved(true);
          })}
        >
          <Check size={15} />최상단 프롬프트 저장
        </Button>
        {topPromptSaved && <span className="llm-test-ok">저장됨</span>}
      </div>
    </section>

    <RisuPresetPanel locked={allowMcpAgentCall} />

    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

    {!loading && profiles.length === 0 && (
      <EmptyState icon={<Bot size={28} />} title="등록된 내장 AI API가 없어요">
        아래에서 OpenAI·OpenRouter·Gemini·Claude 또는 로컬 LLM API를 등록하면 상단 ‘AI 에이전트’ 버튼으로 빠르고 적은 토큰으로 캐릭터를 설계할 수 있어요.
      </EmptyState>
    )}

    {profiles.length > 0 && <div className="accounts-list compact-profile-list">
      {profiles.map(profile => {
        const result = testResults[profile.id];
        return <div className="account-row compact-profile-card" key={profile.id}>
          <div className="account-heading">
            <div>
              <strong>{profile.name}</strong>
              {profile.isDefault && <span className="tag accent">기본</span>}
              {state.settings.subagentProfileId === profile.id && <span className="tag accent">보조</span>}
              <span className="tag">{PROVIDER_LABELS[profile.provider]}</span>
            </div>
            <span className="llm-model-badge">{profile.model}</span>
          </div>
          <div className="profile-card-foot">
            <div className="account-summary compact-meta">
              <span>{profile.provider === 'github-copilot' ? '인증' : '키'}: {profile.keyHint}</span>
              {profile.provider === 'vertex' && (
                <>
                  <span className="tag">{profile.vertexAuthMode === 'service-account' ? 'JSON' : 'API 키'}</span>
                  {profile.vertexLocation && <span>{profile.vertexLocation}</span>}
                  {profile.vertexProjectId && <span>{profile.vertexProjectId}</span>}
                </>
              )}
              {profile.serviceTier === 'flex' && <span className="tag accent">Flex</span>}
              <span>스트림 {profile.streaming === false ? 'OFF' : 'ON'}</span>
              {profile.reasoningEffort && profile.reasoningEffort !== 'default' && <span>추론 {profile.reasoningEffort}</span>}
              {profile.provider !== 'github-copilot' && profile.temperature != null && <span>온도 {profile.temperature}</span>}
              {profile.baseUrl && <span className="truncate" title={profile.baseUrl}>{profile.baseUrl}</span>}
            </div>
            <div className="profile-card-actions">
              <Button className="compact-btn" busy={testingId === profile.id} onClick={() => void testProfile(profile.id)}>
                <PlugZap size={13} />테스트
              </Button>
              {!profile.isDefault && (
                <Button className="compact-btn" disabled={task.busy} onClick={() => void task.run(async () => {
                  await api(`/api/llm/profiles/${profile.id}`, 'PATCH', { isDefault: true });
                  await loadProfiles();
                })}>
                  <Star size={13} />기본
                </Button>
              )}
              <Button className="compact-btn" disabled={task.busy} onClick={() => startEdit(profile)}>
                <Pencil size={13} />수정
              </Button>
              <IconButton className="compact-icon-btn" label={`${profile.name} API 프로필 삭제`} onClick={() => void task.run(async () => {
                await api(`/api/llm/profiles/${profile.id}`, 'DELETE');
                if (editingId === profile.id) resetForm();
                await loadProfiles();
              })}>
                <Trash2 size={14} />
              </IconButton>
            </div>
          </div>
          {result && <p className={result.ok ? 'llm-test-ok' : 'error-text'}>{result.text}</p>}
        </div>;
      })}
    </div>}

    {profiles.length > 0 && (
      <section className="form-section">
        <h3>보조(경량) 하위 에이전트 모델 (선택 · 비용 절감)</h3>
        <Field
          label="위임 작업용 보조 API 프로필"
          hint="선택하면 메인 에이전트가 여러 캐릭터 전수 조회·프롬프트 감사(읽기 전용)나 반복적 의상 치환·문구 다듬기를 이 경량 모델에게 독립 컨텍스트로 위임하고 간결한 요약만 돌려받아요. (이미지 생성 예약·재귀 호출은 자동 차단)"
        >
          <select
            value={profiles.some(p => p.id === state.settings.subagentProfileId) ? (state.settings.subagentProfileId ?? '') : ''}
            disabled={task.busy}
            onChange={event => {
              const nextId = event.target.value || null;
              void task.run(async () => {
                await api('/api/settings', 'POST', { ...state.settings, subagentProfileId: nextId });
              });
            }}
          >
            <option value="">사용 안 함 (메인 모델만 사용)</option>
            {profiles.map(p => (
              <option key={p.id} value={p.id}>
                {p.name} ({PROVIDER_LABELS[p.provider]} · {p.model})
              </option>
            ))}
          </select>
        </Field>
      </section>
    )}

    <form className="form-section" onSubmit={event => void handleSubmit(event)}>
      <div className="section-heading">
        <h3>{editingId ? 'AI API 프로필 수정' : '새 AI API 프로필 추가'}</h3>
        {editingId && <Button variant="ghost" onClick={resetForm}><X size={14} />수정 취소</Button>}
      </div>

      <div className="llm-preset-chips" role="group" aria-label="빠른 API 프리셋">
        {PROVIDER_PRESETS.map(preset => (
          <button type="button" key={preset.label} className="llm-preset-chip" onClick={() => applyPreset(preset)}>
            {preset.label}
          </button>
        ))}
      </div>

      {isTosWarnTarget && (
        <div className="error-notice" role="alert">
          <AlertTriangle size={17} aria-hidden="true" />
          <span>
            <strong>⚠️ 이용약관(ToS) 위반 및 계정 정지 경고:</strong> 비공식 우회 프록시나 약관상 외부 앱 호출이 제한된 토큰을 연결해 사용할 경우 해당 서비스의 이용약관 위반으로 계정이 정지될 수 있어요. 스튜디오는 표준 OpenAI 호환 요청만 전송하며, 사용으로 인한 불이익에 대해 일절 책임지지 않습니다. <strong>(책임 안 짐니당~!)</strong>
          </span>
        </div>
      )}

      <div className="form-grid">
        <Field label="프로필 이름">
          <input value={name} onChange={event => setName(event.target.value)} placeholder="예: 내 Gemini Pro" required autoComplete="off" />
        </Field>
        <Field label="API 형식">
          <select value={provider} onChange={event => {
            const next = event.target.value as LlmProviderKind;
            setProvider(next);
            if (next === 'github-copilot') {
              setBaseUrl('');
              setShowTosWarning(false);
            } else if (next === 'vertex' && (!baseUrl.trim() || /api\.openai\.com|generativelanguage\.googleapis\.com|api\.anthropic\.com/.test(baseUrl))) {
              setBaseUrl('https://aiplatform.googleapis.com/v1');
            } else if (!baseUrl.trim()) {
              if (next === 'openai-compatible') setBaseUrl('https://api.openai.com/v1');
              else if (next === 'gemini') setBaseUrl('https://generativelanguage.googleapis.com/v1beta');
              else if (next === 'anthropic') setBaseUrl('https://api.anthropic.com/v1');
            }
          }}>
            <option value="openai-compatible">OpenAI 호환 (OpenAI · OpenRouter · DeepSeek · Ollama 등)</option>
            <option value="gemini">Google Gemini (generativelanguage)</option>
            <option value="vertex">Google Vertex AI (API 키 / 서비스 계정 JSON)</option>
            <option value="anthropic">Anthropic Claude (/v1/messages)</option>
            <option value="github-copilot">GitHub Copilot (공식 SDK 로그인 · gho_ / github_pat_)</option>
          </select>
        </Field>
      </div>

      {provider === 'github-copilot' && (
        <div className="copilot-auth-card">
          <div className="copilot-auth-head">
            <div className="copilot-auth-title">
              <strong>GitHub Copilot 공식 인증</strong>
              {copilotLoading && !copilotStatus ? (
                <span className="tag">상태 확인 중…</span>
              ) : copilotStatus?.copilotAccountReady ? (
                <span className="tag accent">연결됨 · @{copilotStatus.login}</span>
              ) : copilotStatus?.authenticated && copilotStatus.authType === 'gh-cli' ? (
                <span className="tag">gh CLI 감지 (@{copilotStatus.login}) · 공식 로그인 권장</span>
              ) : (
                <span className="tag">미연결</span>
              )}
            </div>
            <div className="button-row">
              <Button type="button" disabled={copilotLoading || copilotBusy} onClick={() => void loadCopilotStatus()}>
                <RefreshCw size={14} />새로고침
              </Button>
              {(copilotStatus?.copilotAccountReady || (copilotStatus?.accounts.length ?? 0) > 0) && (
                <Button type="button" disabled={copilotBusy} onClick={() => void logoutCopilot()}>
                  <LogOut size={14} />로그아웃
                </Button>
              )}
            </div>
          </div>

          <p className="copilot-auth-desc">
            {copilotStatus?.copilotAccountReady
              ? `공식 GitHub Copilot 계정(@${copilotStatus.login})으로 연결되어 있어요. 아래 토큰 칸을 비워 두면 이 로그인으로 자동 호출돼요.`
              : copilotStatus?.authenticated && copilotStatus.authType === 'gh-cli'
                ? `PC의 gh CLI 계정(@${copilotStatus.login})이 감지되었지만 Copilot 권한이 없을 수 있어요. 아래 [GitHub 로그인]으로 공식 인증하거나 gho_ / github_pat_ 토큰을 입력해 주세요.`
                : '공식 GitHub Copilot SDK를 통해 안전하게 로그인해요. [GitHub 로그인]을 누르면 8자리 인증 코드가 발급되며, 브라우저에서 입력하면 바로 연결돼요. (또는 아래에 gho_ / github_pat_ 토큰을 직접 입력해도 됩니다.)'}
          </p>

          {copilotFlow?.status === 'pending' ? (
            <div className="copilot-device-box">
              <div className="copilot-device-row">
                <div className="copilot-device-code-wrap">
                  <span className="field-hint">GitHub 인증 코드</span>
                  <code className="copilot-device-code">{copilotFlow.userCode || '코드 발급 중…'}</code>
                </div>
                <div className="button-row">
                  {copilotFlow.userCode && (
                    <Button type="button" onClick={() => void copyDeviceCode(copilotFlow.userCode!)}>
                      {copiedCode ? <><Check size={14} />복사됨</> : <><Copy size={14} />코드 복사</>}
                    </Button>
                  )}
                  <a
                    className="button primary"
                    href={copilotFlow.verificationUri || 'https://github.com/login/device'}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    <ExternalLink size={14} />GitHub 인증 페이지 열기
                  </a>
                  <Button type="button" disabled={copilotBusy} onClick={() => void cancelCopilotAuth()}>
                    <X size={14} />취소
                  </Button>
                </div>
              </div>
              <p className="field-hint">GitHub 페이지에서 위 코드를 입력하고 승인하면 자동으로 연결이 완료돼요…</p>
            </div>
          ) : copilotFlow?.status === 'consent-required' ? (
            <div className="copilot-device-box">
              <p className="error-text"><strong>평문 자격 증명 저장 동의가 필요해요</strong></p>
              <p className="field-hint">
                이 PC에서 OS 보안 저장소(키체인/자격 증명 관리자)를 사용할 수 없어 GitHub OAuth 토큰을
                Studio 데이터 폴더의 Copilot 설정 파일에 <strong>암호화 없이 평문으로</strong> 저장해야 해요.
                동의하지 않거나 이 PC를 다른 사람과 공유한다면 거부하고 gho_ / github_pat_ 토큰을 직접 입력해 주세요.
              </p>
              <div className="button-row">
                <Button type="button" variant="primary" busy={copilotBusy} onClick={() => void respondCopilotConsent(true)}>
                  평문 저장에 동의하고 계속
                </Button>
                <Button type="button" busy={copilotBusy} onClick={() => void respondCopilotConsent(false)}>
                  거부하고 취소
                </Button>
              </div>
            </div>
          ) : (
            <div className="button-row">
              <Button
                type="button"
                variant={copilotStatus?.copilotAccountReady ? undefined : 'primary'}
                busy={copilotBusy}
                onClick={() => void startCopilotAuth()}
              >
                <LogIn size={15} />{copilotStatus?.copilotAccountReady ? '다른 GitHub 계정으로 로그인' : 'GitHub 로그인 (공식 인증)'}
              </Button>
              <Button
                type="button"
                busy={copilotModelsLoading}
                onClick={() => void loadCopilotModels()}
              >
                <RefreshCw size={14} />모델 목록 불러오기
              </Button>
            </div>
          )}

          {copilotNotice && (
            <p className={copilotNotice.ok ? 'llm-test-ok' : 'error-text'}>{copilotNotice.text}</p>
          )}
        </div>
      )}

      {provider === 'vertex' && (
        <>
          <div className="field">
            <span className="field-label">Vertex AI 인증 방식</span>
            <div className="llm-preset-chips" role="group" aria-label="Vertex AI 인증 방식">
              <button type="button" className={`llm-preset-chip ${vertexAuthMode === 'api-key' ? 'active' : ''}`} onClick={() => setVertexAuthMode('api-key')}>
                API 키 방식 (Express / API Key)
              </button>
              <button type="button" className={`llm-preset-chip ${vertexAuthMode === 'service-account' ? 'active' : ''}`} onClick={() => setVertexAuthMode('service-account')}>
                서비스 계정 JSON 방식 (GCP JSON)
              </button>
            </div>
            <span className="field-hint">
              {vertexAuthMode === 'service-account'
                ? 'GCP 서비스 계정 JSON 키를 붙여넣거나 .json 파일을 불러오면 OAuth2 토큰을 자동 발급해요.'
                : 'Vertex AI Express Mode API 키(AQ....)로 바로 호출하거나, 아래 프로젝트 ID를 함께 지정해 리전 엔드포인트를 쓸 수 있어요.'}
            </span>
          </div>

          <div className="form-grid">
            <Field label="GCP 프로젝트 ID" hint={vertexAuthMode === 'service-account' ? 'JSON을 넣으면 project_id가 자동 입력돼요.' : 'Vertex Express API 키만 쓸 때는 비워 두세요.'}>
              <input value={vertexProjectId} onChange={event => setVertexProjectId(event.target.value)} placeholder="my-gcp-project-id" spellCheck={false} />
            </Field>
            <Field label="리전 (Location)" hint="Gemini 2.5 / 3 모델은 global을 추천해요.">
              <input value={vertexLocation} onChange={event => setVertexLocation(event.target.value)} placeholder="global" spellCheck={false} />
              <div className="llm-preset-chips" style={{ marginTop: 6 }}>
                {VERTEX_LOCATION_PRESETS.map(loc => (
                  <button key={loc} type="button" className={`llm-preset-chip ${vertexLocation === loc ? 'active' : ''}`} onClick={() => setVertexLocation(loc)}>
                    {loc}
                  </button>
                ))}
              </div>
            </Field>
          </div>
        </>
      )}

      {provider === 'github-copilot' ? (
        <Field
          label="모델 ID"
          hint="위 [모델 목록 불러오기]로 내 계정이 사용 가능한 모델을 조회해 클릭하거나 직접 입력하세요. 예: gpt-4.1, claude-sonnet-4.5, gemini-2.5-pro"
        >
          <input value={model} onChange={event => setModel(event.target.value)} placeholder="예: gpt-4.1" required spellCheck={false} />
          {copilotModels.length > 0 && (
            <div className="llm-preset-chips copilot-model-chips" role="group" aria-label="Copilot 사용 가능 모델">
              {copilotModels.map(m => (
                <button
                  type="button"
                  key={m.id}
                  className={`llm-preset-chip ${model === m.id ? 'active' : ''}`}
                  title={`${m.name}${m.vendor ? ` · ${m.vendor}` : ''}`}
                  onClick={() => setModel(m.id)}
                >
                  {m.id}
                </button>
              ))}
            </div>
          )}
        </Field>
      ) : (
        <div className="form-grid">
          <Field label="API Base URL">
            <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder={provider === 'vertex' ? 'https://aiplatform.googleapis.com/v1' : 'https://api.openai.com/v1'} required={provider !== 'vertex'} spellCheck={false} />
          </Field>
          <Field label="모델 ID">
            <input value={model} onChange={event => setModel(event.target.value)} placeholder="예: gpt-4.1, gemini-2.5-pro, claude-sonnet-4" required spellCheck={false} />
          </Field>
        </div>
      )}

      {provider === 'github-copilot' ? (
        <Field
          label="GitHub 토큰 직접 입력 (선택 · gho_ / github_pat_)"
          hint={editingId
            ? '비워 두면 기존 설정(공식 로그인 또는 저장된 토큰)을 그대로 유지해요.'
            : '위 [GitHub 로그인]을 쓰면 비워 두세요. 직접 넣을 때는 gho_ OAuth 토큰 또는 Fine-grained github_pat_ 토큰만 지원돼요 (구형 ghp_ PAT 미지원).'}
        >
          <input
            type="password"
            value={apiKey}
            disabled={clearCopilotToken}
            onChange={event => setApiKey(event.target.value)}
            placeholder={editingId ? '변경할 때만 gho_ / github_pat_ 토큰 입력' : '비워 두면 공식 로그인 사용 · 또는 gho_... / github_pat_...'}
            autoComplete="new-password"
            spellCheck={false}
          />
          {editingProfile?.provider === 'github-copilot' && editingProfile.keyHint !== 'Copilot 로그인' && (
            <div style={{ marginTop: 6 }}>
              <Toggle
                label={`저장된 토큰(${editingProfile.keyHint})을 비우고 공식 GitHub 로그인으로 전환`}
                checked={clearCopilotToken}
                onChange={checked => {
                  setClearCopilotToken(checked);
                  if (checked) setApiKey('');
                }}
              />
            </div>
          )}
        </Field>
      ) : provider === 'vertex' && vertexAuthMode === 'service-account' ? (
        <Field
          label="GCP 서비스 계정 JSON 키"
          hint={editingId ? '비워 두면 기존에 암호화 저장된 JSON 키를 그대로 유지해요.' : 'GCP IAM → 서비스 계정 → 키(JSON) 파일 내용을 그대로 붙여넣거나 아래 버튼으로 불러오세요.'}
        >
          <input
            ref={jsonFileRef}
            type="file"
            accept=".json,application/json"
            className="visually-hidden"
            onChange={event => {
              const file = event.target.files?.[0];
              event.target.value = '';
              if (!file) return;
              void file.text().then(text => {
                setApiKey(text);
                inspectServiceAccountInput(text);
              });
            }}
          />
          <div className="button-row" style={{ marginBottom: 6 }}>
            <Button type="button" onClick={() => jsonFileRef.current?.click()}>
              <Upload size={14} />JSON 파일 불러오기 (.json)
            </Button>
            {parsedSaEmail && <span className="llm-test-ok">인식됨: {parsedSaEmail}</span>}
          </div>
          <textarea
            rows={5}
            value={apiKey}
            onChange={event => {
              setApiKey(event.target.value);
              inspectServiceAccountInput(event.target.value);
            }}
            placeholder={editingId ? '변경할 때만 새 서비스 계정 JSON 입력' : '{"type":"service_account","project_id":"...","private_key":"-----BEGIN PRIVATE KEY-----...","client_email":"..."}'}
            spellCheck={false}
          />
        </Field>
      ) : (
        <Field
          label={provider === 'vertex' ? 'Vertex API 키' : 'API 키'}
          hint={editingId ? '비워 두면 기존에 암호화 저장된 키를 그대로 유지해요.' : provider === 'vertex' ? 'Vertex AI Studio / Express Mode에서 발급한 API 키를 입력하세요.' : '로컬 서버(Ollama 등)는 비워 둘 수 있어요.'}
        >
          <input type="password" value={apiKey} onChange={event => { setApiKey(event.target.value); if (provider === 'vertex' && event.target.value.trim().startsWith('{')) { setVertexAuthMode('service-account'); inspectServiceAccountInput(event.target.value); } }} placeholder={editingId ? '변경할 때만 새 키 입력' : provider === 'vertex' ? 'AQ.... 또는 Vertex API 키' : 'sk-... 또는 API 키'} autoComplete="new-password" spellCheck={false} />
        </Field>
      )}

      <div className="form-grid compact-tuning-grid">
        <div className="field">
          <span className="field-label">처리 모드 <small className="muted">(Flex: ~50% 할인·저속)</small></span>
          <div className="llm-preset-chips" role="group" aria-label="처리 모드">
            {SERVICE_TIER_OPTIONS.map(([val, lbl]) => (
              <button type="button" key={val} className={`llm-preset-chip ${serviceTier === val ? 'active' : ''}`} onClick={() => setServiceTier(val)}>
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="field">
          <span className="field-label">추론 설정 (Reasoning)</span>
          <div className="llm-preset-chips" role="group" aria-label="추론 강도">
            {REASONING_EFFORT_OPTIONS.map(([val, lbl]) => (
              <button type="button" key={val} className={`llm-preset-chip ${reasoningEffort === val ? 'active' : ''}`} onClick={() => setReasoningEffort(val)}>
                {lbl}
              </button>
            ))}
          </div>
        </div>
      </div>

      {provider !== 'github-copilot' && (
        <>
          <div className="field">
            <span className="field-label">온도 (Temperature)</span>
            <div className="llm-preset-chips" role="group" aria-label="온도 선택">
              {TEMPERATURE_PRESETS.map(([val, lbl]) => (
                <button type="button" key={lbl} className={`llm-preset-chip ${temperature === val ? 'active' : ''}`} onClick={() => setTemperature(val)}>
                  {lbl}
                </button>
              ))}
              <input
                type="number"
                min={0}
                max={2}
                step={0.1}
                aria-label="온도 직접 입력"
                className="llm-temp-input"
                placeholder="직접 입력"
                value={temperature ?? ''}
                onChange={event => setTemperature(event.target.value === '' ? null : Number(event.target.value))}
              />
            </div>
          </div>

          <details className="risu-group compact-details">
            <summary>고급 API 파라미터 (Top-P · 최대 토큰 · 패널티 · Gemini Safety)</summary>
            <div className="risu-controls-grid">
              <Field label="Top-P (0 ~ 1)" hint="비워 두면 모델 기본값 사용">
                <input type="number" min={0} max={1} step={0.05} placeholder="모델 기본" value={topP ?? ''} onChange={e => setTopP(e.target.value === '' ? null : Number(e.target.value))} />
              </Field>
              <Field label="최대 출력 토큰 (max_tokens)" hint="256 ~ 65536 · 비워 두면 기본값">
                <input type="number" min={256} max={65536} step={256} placeholder="모델 기본" value={maxTokens ?? ''} onChange={e => setMaxTokens(e.target.value === '' ? null : Number(e.target.value))} />
              </Field>
              <Field label="Frequency Penalty (-2 ~ 2)" hint="OpenAI 호환 API 표준">
                <input type="number" min={-2} max={2} step={0.1} placeholder="모델 기본" value={frequencyPenalty ?? ''} onChange={e => setFrequencyPenalty(e.target.value === '' ? null : Number(e.target.value))} />
              </Field>
              <Field label="Presence Penalty (-2 ~ 2)" hint="OpenAI 호환 API 표준">
                <input type="number" min={-2} max={2} step={0.1} placeholder="모델 기본" value={presencePenalty ?? ''} onChange={e => setPresencePenalty(e.target.value === '' ? null : Number(e.target.value))} />
              </Field>
              {(provider === 'gemini' || provider === 'vertex') && (
                <Field label="Gemini / Vertex Safety Settings 임계값" hint="Google Gemini · Vertex AI 공식 safetySettings 파라미터">
                  <select value={geminiSafetyThreshold} onChange={e => setGeminiSafetyThreshold(e.target.value as GeminiSafetyThreshold)}>
                    <option value="default">API 기본값 (미지정)</option>
                    <option value="BLOCK_MEDIUM_AND_ABOVE">BLOCK_MEDIUM_AND_ABOVE</option>
                    <option value="BLOCK_ONLY_HIGH">BLOCK_ONLY_HIGH</option>
                    <option value="BLOCK_NONE">BLOCK_NONE</option>
                    <option value="OFF">OFF</option>
                  </select>
                </Field>
              )}
            </div>
          </details>
        </>
      )}

      <div className="form-grid compact-toggle-grid">
        <Toggle
          label="스트리밍 응답 (SSE)"
          hint="긴 추론·대량 설계 타임아웃 방지"
          checked={streaming}
          onChange={setStreaming}
        />
        <Toggle label="기본 AI API 프로필로 사용" checked={isDefault} onChange={setIsDefault} />
      </div>

      <div className="button-row">
        <Button type="submit" variant="primary" busy={task.busy}>
          {editingId ? <><Check size={16} />프로필 저장</> : <><Plus size={16} />프로필 추가</>}
        </Button>
      </div>
    </form>
  </div>;
}
