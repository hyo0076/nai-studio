import { useEffect, useMemo, useState } from 'react';
import { CheckCircle2, LoaderCircle, Settings2, Sparkles } from 'lucide-react';
import type { LlmProfile, Project } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, Dialog, EmptyState, ErrorNotice, Field, Toggle } from './components';

const GPT_MODELS = ['gpt-image-1', 'gpt-image-1.5', 'gpt-image-1-mini'] as const;
const GEMINI_MODELS = ['gemini-2.5-flash-image', 'gemini-3-pro-image-preview'] as const;

export function ExternalImageDialog({
  project,
  presetIds,
  onOpenLlmSettings,
  refresh,
  onClose,
}: {
  project: Project;
  presetIds: string[];
  onOpenLlmSettings: () => void;
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [profiles, setProfiles] = useState<LlmProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [engine, setEngine] = useState<'gpt' | 'gemini'>('gpt');
  const [profileId, setProfileId] = useState('');
  const [model, setModel] = useState<string>(GPT_MODELS[0]);
  const [quality, setQuality] = useState<'auto' | 'low' | 'medium' | 'high'>('medium');
  const [imageSize, setImageSize] = useState<'' | '1K' | '2K' | '4K'>('');
  const [includeReferences, setIncludeReferences] = useState(() => project.references.some(r => r.enabled));
  const [fitTargetSize, setFitTargetSize] = useState(true);
  const [extraInstruction, setExtraInstruction] = useState('');
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number; currentLabel: string } | null>(null);
  const [completedCount, setCompletedCount] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const targets = useMemo(
    () => project.presets.filter(p => presetIds.includes(p.id)),
    [project.presets, presetIds],
  );

  const matchingProfiles = useMemo(
    () => profiles.filter(p => engine === 'gpt' ? p.provider === 'openai-compatible' : (p.provider === 'gemini' || p.provider === 'vertex')),
    [profiles, engine],
  );

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      try {
        const list = await api<LlmProfile[]>('/api/llm/profiles');
        if (cancelled) return;
        setProfiles(list);
        const hasOpenAi = list.some(p => p.provider === 'openai-compatible');
        const hasGemini = list.some(p => p.provider === 'gemini' || p.provider === 'vertex');
        if (!hasOpenAi && hasGemini) {
          setEngine('gemini');
          setModel(GEMINI_MODELS[0]);
        }
      } catch (err) {
        if (!cancelled) setError(errorMessage(err));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (matchingProfiles.length === 0) {
      setProfileId('');
      return;
    }
    if (!matchingProfiles.some(p => p.id === profileId)) {
      const def = matchingProfiles.find(p => p.isDefault) ?? matchingProfiles[0]!;
      setProfileId(def.id);
    }
  }, [matchingProfiles, profileId]);

  const switchEngine = (next: 'gpt' | 'gemini') => {
    setEngine(next);
    setModel(next === 'gpt' ? GPT_MODELS[0] : GEMINI_MODELS[0]);
    setError(null);
  };

  const startGenerate = async () => {
    if (!profileId || !model.trim() || targets.length === 0 || running) return;
    setRunning(true);
    setError(null);
    setCompletedCount(0);
    let done = 0;
    try {
      for (const preset of targets) {
        setProgress({ done, total: targets.length, currentLabel: `${preset.label} (${preset.key})` });
        await api('/api/external-image/generate', 'POST', {
          projectId: project.id,
          presetIds: [preset.id],
          engine,
          profileId,
          model: model.trim(),
          ...(engine === 'gpt' ? { quality } : {}),
          ...(engine === 'gemini' && imageSize ? { imageSize } : {}),
          includeReferences,
          fitTargetSize,
          ...(extraInstruction.trim() ? { extraInstruction: extraInstruction.trim() } : {}),
        });
        done++;
        setCompletedCount(done);
        await refresh();
      }
      setProgress(null);
    } catch (err) {
      setError(errorMessage(err));
      setProgress(null);
    } finally {
      setRunning(false);
    }
  };

  const enabledRefCount = project.references.filter(r => r.enabled).length;

  return (
    <Dialog
      className="settings-dialog"
      title={`GPT / Gemini 이미지 생성 (${project.name} · ${targets.length}개 프리셋)`}
      onClose={running ? () => {} : onClose}
      footer={
        <>
          <Button disabled={running} onClick={onClose}>닫기</Button>
          <Button
            variant="primary"
            busy={running}
            disabled={loading || !profileId || !model.trim() || targets.length === 0}
            onClick={() => void startGenerate()}
          >
            <Sparkles size={15} />
            {running && progress
              ? `생성 중 (${progress.done}/${progress.total})…`
              : `${engine === 'gpt' ? 'GPT' : 'Gemini'}로 ${targets.length}장 생성`}
          </Button>
        </>
      }
    >
      <div className="settings-content">
        <ErrorNotice message={error} onDismiss={() => setError(null)} />

        {progress && (
          <div className="inline-note">
            <LoaderCircle size={18} className="spin" />
            <p><strong>{progress.done + 1} / {progress.total}</strong> · ‘{progress.currentLabel}’ 이미지를 생성하는 중이에요…</p>
          </div>
        )}

        {!running && completedCount > 0 && !error && (
          <div className="inline-note">
            <CheckCircle2 size={18} />
            <p><strong>{completedCount}장 생성 완료!</strong> 프리셋에 바로 적용됐어요.</p>
          </div>
        )}

        <div className="field">
          <span className="field-label">이미지 생성 엔진</span>
          <div className="llm-preset-chips" role="group" aria-label="이미지 생성 엔진">
            <button type="button" disabled={running} className={`llm-preset-chip ${engine === 'gpt' ? 'active' : ''}`} onClick={() => switchEngine('gpt')}>
              GPT 이미지 (OpenAI)
            </button>
            <button type="button" disabled={running} className={`llm-preset-chip ${engine === 'gemini' ? 'active' : ''}`} onClick={() => switchEngine('gemini')}>
              Gemini · Vertex 이미지 (Google)
            </button>
          </div>
        </div>

        {loading ? (
          <p className="muted">등록된 API 프로필을 불러오는 중…</p>
        ) : matchingProfiles.length === 0 ? (
          <EmptyState
            icon={<Sparkles size={26} />}
            title={engine === 'gpt' ? '등록된 OpenAI 호환 API 프로필이 없어요' : '등록된 Gemini / Vertex API 프로필이 없어요'}
            action={<Button variant="primary" onClick={onOpenLlmSettings}><Settings2 size={15} />설정 → 내장 AI API 열기</Button>}
          >
            설정 → 내장 AI API에 {engine === 'gpt' ? 'OpenAI' : 'Google Gemini 또는 Vertex AI'} 키를 등록하면 여기서 바로 이미지를 생성할 수 있어요.
          </EmptyState>
        ) : (
          <>
            <div className="form-grid">
              <Field label="사용할 API 프로필">
                <select value={profileId} disabled={running} onChange={e => setProfileId(e.target.value)}>
                  {matchingProfiles.map(p => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.provider === 'vertex' ? 'Vertex' : p.provider === 'gemini' ? 'Gemini' : 'OpenAI'})
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="이미지 생성 모델">
                <input value={model} disabled={running} onChange={e => setModel(e.target.value)} spellCheck={false} />
                <div className="llm-preset-chips" style={{ marginTop: 6 }}>
                  {(engine === 'gpt' ? GPT_MODELS : GEMINI_MODELS).map(m => (
                    <button key={m} type="button" disabled={running} className={`llm-preset-chip ${model === m ? 'active' : ''}`} onClick={() => setModel(m)}>
                      {m}
                    </button>
                  ))}
                </div>
              </Field>
            </div>

            {engine === 'gpt' ? (
              <div className="field">
                <span className="field-label">GPT 이미지 품질</span>
                <div className="llm-preset-chips">
                  {([['auto', '자동'], ['low', '낮음 (저렴)'], ['medium', '보통 (추천)'], ['high', '높음']] as const).map(([val, lbl]) => (
                    <button key={val} type="button" disabled={running} className={`llm-preset-chip ${quality === val ? 'active' : ''}`} onClick={() => setQuality(val)}>
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              <div className="field">
                <span className="field-label">Gemini 출력 해상도 (imageSize)</span>
                <div className="llm-preset-chips">
                  {([['', '모델 기본'], ['1K', '1K'], ['2K', '2K'], ['4K', '4K']] as const).map(([val, lbl]) => (
                    <button key={lbl} type="button" disabled={running} className={`llm-preset-chip ${imageSize === val ? 'active' : ''}`} onClick={() => setImageSize(val)}>
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <Toggle
              label={`캐릭터 참고 이미지 함께 전달 (${enabledRefCount}장 활성)`}
              hint="켜면 현재 캐릭터의 활성 레퍼런스 이미지를 함께 보내 얼굴·의상 일관성을 유지해요."
              checked={includeReferences}
              disabled={running || enabledRefCount === 0}
              onChange={setIncludeReferences}
            />
            <Toggle
              label="프리셋 목표 크기에 맞춰 원본 보관 + 규격 적용본 자동 생성"
              hint="켜면 생성 원본은 이전 이미지 이력에 보관하고, 프리셋 목표 해상도(예: 832×1216)에 딱 맞게 자른 적용본을 현재 결과로 연결해요."
              checked={fitTargetSize}
              disabled={running}
              onChange={setFitTargetSize}
            />

            <Field label="추가 연출 지시 (선택)" hint="예: 원본 그림체 유지, 깔끔한 흰 배경, 상반신 구도 유지">
              <textarea
                rows={2}
                value={extraInstruction}
                disabled={running}
                onChange={e => setExtraInstruction(e.target.value)}
                placeholder="비워 두면 프리셋 프롬프트와 설정 그대로 생성해요."
              />
            </Field>
          </>
        )}
      </div>
    </Dialog>
  );
}
