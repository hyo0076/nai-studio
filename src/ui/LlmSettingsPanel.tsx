import { useEffect, useState } from 'react';
import { Bot, Check, Pencil, PlugZap, Plus, ShieldCheck, Star, Trash2, X } from 'lucide-react';
import type { LlmProfile, LlmProviderKind } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, EmptyState, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';

interface QuickPreset {
  label: string;
  name: string;
  provider: LlmProviderKind;
  baseUrl: string;
  model: string;
}

const PROVIDER_PRESETS: QuickPreset[] = [
  { label: 'OpenAI', name: 'OpenAI', provider: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1' },
  { label: 'OpenRouter', name: 'OpenRouter', provider: 'openai-compatible', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4' },
  { label: 'Google Gemini', name: 'Gemini', provider: 'gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', model: 'gemini-2.5-pro' },
  { label: 'Anthropic Claude', name: 'Claude', provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1', model: 'claude-sonnet-4-20250514' },
  { label: 'DeepSeek', name: 'DeepSeek', provider: 'openai-compatible', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat' },
  { label: '로컬/프록시', name: '로컬 LLM', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b' },
];

const PROVIDER_LABELS: Record<LlmProviderKind, string> = {
  'openai-compatible': 'OpenAI 호환',
  gemini: 'Google Gemini',
  anthropic: 'Anthropic Claude',
};

export function LlmSettingsPanel() {
  const [profiles, setProfiles] = useState<LlmProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [provider, setProvider] = useState<LlmProviderKind>('openai-compatible');
  const [baseUrl, setBaseUrl] = useState('https://api.openai.com/v1');
  const [model, setModel] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [maxTurns, setMaxTurns] = useState(8);
  const [isDefault, setIsDefault] = useState(true);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, { ok: boolean; text: string }>>({});
  const task = useTask();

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

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setProvider('openai-compatible');
    setBaseUrl('https://api.openai.com/v1');
    setModel('');
    setApiKey('');
    setMaxTurns(8);
    setIsDefault(profiles.length === 0);
  };

  const applyPreset = (preset: QuickPreset) => {
    if (!editingId && !name.trim()) setName(preset.name);
    setProvider(preset.provider);
    setBaseUrl(preset.baseUrl);
    setModel(preset.model);
  };

  const startEdit = (profile: LlmProfile) => {
    setEditingId(profile.id);
    setName(profile.name);
    setProvider(profile.provider);
    setBaseUrl(profile.baseUrl);
    setModel(profile.model);
    setApiKey('');
    setMaxTurns(profile.maxTurns);
    setIsDefault(profile.isDefault);
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    await task.run(async () => {
      const clampedTurns = Math.min(20, Math.max(1, Math.round(maxTurns || 8)));
      if (editingId) {
        const body: Record<string, unknown> = {
          name: name.trim(),
          provider,
          baseUrl: baseUrl.trim(),
          model: model.trim(),
          maxTurns: clampedTurns,
          isDefault,
        };
        if (apiKey.trim()) body.apiKey = apiKey.trim();
        await api(`/api/llm/profiles/${editingId}`, 'PATCH', body);
      } else {
        await api('/api/llm/profiles', 'POST', {
          name: name.trim(),
          provider,
          baseUrl: baseUrl.trim(),
          model: model.trim(),
          apiKey: apiKey.trim(),
          maxTurns: clampedTurns,
          isDefault,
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

  return <div className="settings-content">
    <div className="ai-style-permission-box">
      <div className="inline-note">
        <ShieldCheck size={20} />
        <p>
          <strong>외부 AI(MCP) 완전 격리 &amp; 크레딧 보호</strong> — 등록한 API 키는 PC 내부에서 암호화(DPAPI + AES-256-GCM) 저장되며,
          RisuAI·Codex·Antigravity 등 <strong>외부 AI는 이 API를 조회·수정·호출할 수 없어요.</strong> 오직 스튜디오 화면에서 직접 실행 버튼을 눌렀을 때만 동작합니다.
        </p>
      </div>
    </div>

    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

    {!loading && profiles.length === 0 && (
      <EmptyState icon={<Bot size={28} />} title="등록된 내장 AI API가 없어요">
        아래에서 OpenAI·OpenRouter·Gemini·Claude 또는 로컬 LLM API를 등록하면 상단 ‘AI 에이전트’ 버튼으로 빠르고 적은 토큰으로 캐릭터를 설계할 수 있어요.
      </EmptyState>
    )}

    {profiles.length > 0 && <div className="accounts-list">
      {profiles.map(profile => {
        const result = testResults[profile.id];
        return <div className="account-row" key={profile.id}>
          <div className="account-heading">
            <div>
              <strong>{profile.name}</strong>
              {profile.isDefault && <span className="tag accent">기본 사용</span>}
              <span className="tag">{PROVIDER_LABELS[profile.provider]}</span>
            </div>
            <span className="llm-model-badge">{profile.model}</span>
          </div>
          <div className="account-summary">
            <span>키: {profile.keyHint}</span>
            <span>최대 {profile.maxTurns}턴</span>
            <span title={profile.baseUrl}>{profile.baseUrl}</span>
          </div>
          {result && <p className={result.ok ? 'llm-test-ok' : 'error-text'}>{result.text}</p>}
          <div className="button-row">
            <Button busy={testingId === profile.id} onClick={() => void testProfile(profile.id)}>
              <PlugZap size={15} />연결 테스트
            </Button>
            {!profile.isDefault && (
              <Button disabled={task.busy} onClick={() => void task.run(async () => {
                await api(`/api/llm/profiles/${profile.id}`, 'PATCH', { isDefault: true });
                await loadProfiles();
              })}>
                <Star size={15} />기본으로
              </Button>
            )}
            <Button disabled={task.busy} onClick={() => startEdit(profile)}>
              <Pencil size={15} />수정
            </Button>
            <IconButton label={`${profile.name} API 프로필 삭제`} onClick={() => void task.run(async () => {
              await api(`/api/llm/profiles/${profile.id}`, 'DELETE');
              if (editingId === profile.id) resetForm();
              await loadProfiles();
            })}>
              <Trash2 size={16} />
            </IconButton>
          </div>
        </div>;
      })}
    </div>}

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

      <div className="form-grid">
        <Field label="프로필 이름">
          <input value={name} onChange={event => setName(event.target.value)} placeholder="예: 내 Gemini Pro" required autoComplete="off" />
        </Field>
        <Field label="API 형식">
          <select value={provider} onChange={event => setProvider(event.target.value as LlmProviderKind)}>
            <option value="openai-compatible">OpenAI 호환 (OpenAI · OpenRouter · DeepSeek · Ollama 등)</option>
            <option value="gemini">Google Gemini (generativelanguage)</option>
            <option value="anthropic">Anthropic Claude (/v1/messages)</option>
          </select>
        </Field>
      </div>

      <div className="form-grid">
        <Field label="API Base URL" hint="예: https://api.openai.com/v1">
          <input value={baseUrl} onChange={event => setBaseUrl(event.target.value)} placeholder="https://api.openai.com/v1" required spellCheck={false} />
        </Field>
        <Field label="모델 ID" hint="예: gpt-4.1, gemini-2.5-pro, claude-sonnet-4-20250514">
          <input value={model} onChange={event => setModel(event.target.value)} placeholder="사용할 모델 이름" required spellCheck={false} />
        </Field>
      </div>

      <div className="form-grid">
        <Field
          label="API 키"
          hint={editingId ? '비워 두면 기존에 암호화 저장된 키를 그대로 유지해요.' : '로컬 서버(Ollama 등)는 비워 둘 수 있어요.'}
        >
          <input type="password" value={apiKey} onChange={event => setApiKey(event.target.value)} placeholder={editingId ? '변경할 때만 새 키 입력' : 'sk-... 또는 API 키'} autoComplete="new-password" spellCheck={false} />
        </Field>
        <Field label="캐릭터당 최대 턴 수 (1~20)" hint="토큰·크레딧 과다 소모를 막기 위한 상한선이에요 (기본 8).">
          <input type="number" min={1} max={20} value={maxTurns} onChange={event => setMaxTurns(Number(event.target.value))} />
        </Field>
      </div>

      <Toggle label="기본 AI API 프로필로 사용" checked={isDefault} onChange={setIsDefault} />

      <div className="button-row">
        <Button type="submit" variant="primary" busy={task.busy}>
          {editingId ? <><Check size={16} />프로필 저장</> : <><Plus size={16} />프로필 추가</>}
        </Button>
      </div>
    </form>
  </div>;
}
