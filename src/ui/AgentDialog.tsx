import { useEffect, useMemo, useRef, useState } from 'react';
import { Bot, CheckCircle2, FolderKanban, LoaderCircle, OctagonX, Play, RotateCcw, Settings2, ShieldCheck, Sparkles, User, Wrench, XCircle } from 'lucide-react';
import type { LlmProfile, LlmReasoningEffort, LlmRunState, LlmServiceTier, Project, StudioState } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, Dialog, EmptyState, ErrorNotice, Field, Toggle, useTask } from './components';
import { REASONING_EFFORT_OPTIONS, SERVICE_TIER_OPTIONS, TEMPERATURE_PRESETS } from './LlmSettingsPanel';

const QUICK_INSTRUCTIONS = [
  {
    label: '시트 읽고 전 감정 설계',
    text: '캐릭터 시트를 꼼꼼히 읽고 외형·눈매·의상·성격과 모든 활성 감정 프리셋(장면별 개별 구도·해상도 포함)을 빠짐없이 설계해서 저장해 줘.',
  },
  {
    label: 'ON 모듈 참고해서 설계',
    text: '현재 활성(ON)된 가이드 모듈 중 이 캐릭터와 잘 어울리는 모듈을 read_module로 참고해서, 외형과 모든 활성 감정 프리셋을 매력적으로 설계해 저장해 줘.',
  },
  {
    label: '표정·구도·디테일 보완',
    text: '기존 시트와 현재 디자인을 점검해서 캐릭터 고유의 눈 구조는 유지하면서 감정별 표정·행동·구도(framing)·해상도를 더 풍부하게 다듬어 저장해 줘.',
  },
];

export function AgentDialog({
  state,
  project,
  folderProjects,
  folderName,
  onOpenLlmSettings,
  onOpenRollback,
  refresh,
  onClose,
}: {
  state: StudioState;
  project?: Project;
  folderProjects: Project[];
  folderName: string;
  onOpenLlmSettings: () => void;
  onOpenRollback: (tab: 'character' | 'folder') => void;
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [profiles, setProfiles] = useState<LlmProfile[]>([]);
  const [loading, setLoading] = useState(true);
  const [profileId, setProfileId] = useState('');
  const [mode, setMode] = useState<'single' | 'folder'>(project ? 'single' : 'folder');
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    folderProjects.filter(p => !p.characterTags.trim() || !p.design).map(p => p.id),
  );
  const [concurrency, setConcurrency] = useState(2);
  const [instruction, setInstruction] = useState(QUICK_INSTRUCTIONS[0].text);
  const [allowQueueGeneration, setAllowQueueGeneration] = useState(false);
  const [serviceTier, setServiceTier] = useState<LlmServiceTier>('auto');
  const [temperature, setTemperature] = useState<number | null>(null);
  const [reasoningEffort, setReasoningEffort] = useState<LlmReasoningEffort>('default');
  const [activeRun, setActiveRun] = useState<LlmRunState | null>(null);
  const [recentRuns, setRecentRuns] = useState<LlmRunState[]>([]);
  const task = useTask();
  const prevStatusRef = useRef<string | null>(null);

  const enabledModules = useMemo(() => (state.modules ?? []).filter(m => m.enabled), [state.modules]);

  const applyProfileTuning = (prof?: LlmProfile) => {
    if (!prof) return;
    setServiceTier(prof.serviceTier ?? 'auto');
    setTemperature(prof.temperature ?? null);
    setReasoningEffort(prof.reasoningEffort ?? 'default');
  };

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      setLoading(true);
      try {
        const [loadedProfiles, loadedRuns] = await Promise.all([
          api<LlmProfile[]>('/api/llm/profiles'),
          api<LlmRunState[]>('/api/llm/runs'),
        ]);
        if (cancelled) return;
        setProfiles(loadedProfiles);
        const def = loadedProfiles.find(p => p.isDefault) ?? loadedProfiles[0];
        if (def) {
          setProfileId(def.id);
          applyProfileTuning(def);
        }
        setRecentRuns(loadedRuns);
        const ongoing = loadedRuns.find(r => r.status === 'running') ?? loadedRuns[0] ?? null;
        if (ongoing) {
          setActiveRun(ongoing);
          prevStatusRef.current = ongoing.status;
        }
      } catch (error) {
        if (!cancelled) task.setError(errorMessage(error));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!activeRun || activeRun.status !== 'running') return;
    let disposed = false;
    const syncRun = () => {
      void api<LlmRunState>(`/api/llm/runs/${activeRun.id}`).then(next => {
        if (disposed) return;
        setActiveRun(next);
        setRecentRuns(prev => [next, ...prev.filter(r => r.id !== next.id)].slice(0, 10));
        if (prevStatusRef.current === 'running' && next.status !== 'running') {
          prevStatusRef.current = next.status;
          void refresh();
        }
      }).catch(() => {});
    };
    const timer = setInterval(syncRun, 550);
    const onWake = () => { if (document.visibilityState === 'visible') syncRun(); };
    window.addEventListener('online', syncRun);
    window.addEventListener('focus', syncRun);
    document.addEventListener('visibilitychange', onWake);
    return () => {
      disposed = true;
      clearInterval(timer);
      window.removeEventListener('online', syncRun);
      window.removeEventListener('focus', syncRun);
      document.removeEventListener('visibilitychange', onWake);
    };
  }, [activeRun?.id, activeRun?.status, refresh]);

  const isRunning = activeRun?.status === 'running';
  const remainingCount = activeRun ? Math.max(0, activeRun.totalProjects - activeRun.completedProjects) : 0;

  const resumeRun = async () => {
    if (!activeRun) return;
    await task.run(async () => {
      const resumed = await api<LlmRunState>(`/api/llm/runs/${activeRun.id}/resume`, 'POST', {});
      prevStatusRef.current = resumed.status;
      setActiveRun(resumed);
      setRecentRuns(prev => [resumed, ...prev.filter(r => r.id !== resumed.id)].slice(0, 10));
    });
  };

  const startRun = async () => {
    if (!instruction.trim()) return;
    await task.run(async () => {
      const tuning = { serviceTier, temperature, reasoningEffort };
      const payload = mode === 'single'
        ? {
            profileId: profileId || undefined,
            mode: 'single' as const,
            projectId: project?.id,
            instruction: instruction.trim(),
            allowQueueGeneration,
            ...tuning,
          }
        : {
            profileId: profileId || undefined,
            mode: 'folder' as const,
            projectIds: selectedIds,
            instruction: instruction.trim(),
            allowQueueGeneration,
            concurrency,
            ...tuning,
          };
      const started = await api<LlmRunState>('/api/llm/runs', 'POST', payload);
      prevStatusRef.current = started.status;
      setActiveRun(started);
      setRecentRuns(prev => [started, ...prev.filter(r => r.id !== started.id)].slice(0, 10));
    });
  };

  const cancelRun = async () => {
    if (!activeRun) return;
    await task.run(async () => {
      const cancelled = await api<LlmRunState>(`/api/llm/runs/${activeRun.id}/cancel`, 'POST', {});
      prevStatusRef.current = cancelled.status;
      setActiveRun(cancelled);
      await refresh();
    });
  };

  const toggleFolderProject = (id: string) => {
    setSelectedIds(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]);
  };

  const canRun = !isRunning && !task.busy && profiles.length > 0 && instruction.trim().length > 0 && (mode === 'single' ? !!project : selectedIds.length > 0);

  return <Dialog
    className="agent-dialog"
    title="내장 AI 에이전트"
    subtitle="RisuAI MCP보다 훨씬 빠르고 적은 토큰으로 직접 API를 호출해 캐릭터를 설계해요."
    onClose={onClose}
    footer={<>
      {activeRun && activeRun.status !== 'running' && (
        <Button variant="ghost" onClick={() => onOpenRollback(activeRun.mode === 'folder' ? 'folder' : 'character')}>
          <RotateCcw size={15} />방금 결과 롤백
        </Button>
      )}
      {activeRun && activeRun.resumable && !isRunning && (
        <Button busy={task.busy} onClick={() => void resumeRun()}>
          <Play size={15} />이어서 진행 (남은 {remainingCount}명)
        </Button>
      )}
      <Button onClick={onClose}>닫기</Button>
      {isRunning ? (
        <Button variant="danger" busy={task.busy} onClick={() => void cancelRun()}>
          <OctagonX size={15} />즉시 중단
        </Button>
      ) : (
        <Button variant="primary" disabled={!canRun} busy={task.busy} onClick={() => void startRun()}>
          <Play size={15} />{mode === 'single' ? '현재 캐릭터 설계 실행' : `선택 ${selectedIds.length}명 일괄 실행`}
        </Button>
      )}
    </>}
  >
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

    {loading ? (
      <p className="muted">내장 AI API 설정을 불러오는 중…</p>
    ) : profiles.length === 0 ? (
      <EmptyState
        icon={<Bot size={30} />}
        title="먼저 내장 AI API를 등록해 주세요"
        action={<Button variant="primary" onClick={onOpenLlmSettings}><Settings2 size={15} />설정 → 내장 AI API 열기</Button>}
      >
        OpenAI·OpenRouter·Gemini·Claude 또는 로컬 LLM API 키를 등록하면 스튜디오 안에서 바로 캐릭터를 설계할 수 있어요.<br />
        등록된 API 키는 암호화 저장되며 외부 AI(MCP)에서는 절대 조회하거나 호출할 수 없습니다.
      </EmptyState>
    ) : (
      <div className="agent-body">
        <div className="agent-top-bar">
          <div className="settings-tabs agent-mode-tabs" role="tablist" aria-label="에이전트 작업 범위">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'single'}
              className={mode === 'single' ? 'active' : ''}
              disabled={!project || isRunning}
              onClick={() => setMode('single')}
            >
              <User size={15} />현재 캐릭터{project ? ` (${project.name})` : ''}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'folder'}
              className={mode === 'folder' ? 'active' : ''}
              disabled={folderProjects.length === 0 || isRunning}
              onClick={() => setMode('folder')}
            >
              <FolderKanban size={15} />폴더 일괄 설계 ({folderName} · {folderProjects.length})
            </button>
          </div>
          <div className="agent-profile-picker">
            <select aria-label="사용할 AI API 프로필" value={profileId} disabled={isRunning} onChange={event => {
              const id = event.target.value;
              setProfileId(id);
              applyProfileTuning(profiles.find(p => p.id === id));
            }}>
              {profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}
            </select>
            <Button variant="ghost" onClick={onOpenLlmSettings}><Settings2 size={14} />API 관리</Button>
          </div>
        </div>

        <div className="agent-context-strip">
          <span><ShieldCheck size={13} />외부 MCP {state.settings.allowMcpAgentCall ? '호출 허용됨' : '완전 격리'}</span>
          <span><Sparkles size={13} />ON 모듈 {enabledModules.length}개 자동 참고 가능 (OFF 차단)</span>
          <span>절전 복구·자동 재시도</span>
          <span>화풍 {state.settings.allowAiStyleEdit ? '편집 허용됨' : '잠금 보호 중'}</span>
        </div>

        <div className="agent-tuning-bar">
          <div className="agent-tuning-group">
            <small>모드:</small>
            {SERVICE_TIER_OPTIONS.map(([val, lbl]) => (
              <button key={val} type="button" disabled={isRunning} className={`llm-preset-chip ${serviceTier === val ? 'active' : ''}`} onClick={() => setServiceTier(val)}>
                {lbl}
              </button>
            ))}
          </div>
          <div className="agent-tuning-group">
            <small>추론:</small>
            {REASONING_EFFORT_OPTIONS.map(([val, lbl]) => (
              <button key={val} type="button" disabled={isRunning} className={`llm-preset-chip ${reasoningEffort === val ? 'active' : ''}`} onClick={() => setReasoningEffort(val)}>
                {lbl}
              </button>
            ))}
          </div>
          <div className="agent-tuning-group">
            <small>온도:</small>
            {TEMPERATURE_PRESETS.map(([val, lbl]) => (
              <button key={lbl} type="button" disabled={isRunning} className={`llm-preset-chip ${temperature === val ? 'active' : ''}`} onClick={() => setTemperature(val)}>
                {lbl}
              </button>
            ))}
          </div>
        </div>

        {mode === 'folder' && (
          <section className="agent-folder-box">
            <div className="agent-folder-head">
              <strong>{folderName} 폴더 대상 선택 ({selectedIds.length} / {folderProjects.length})</strong>
              <div className="button-row">
                <Button variant="ghost" disabled={isRunning} onClick={() => setSelectedIds(folderProjects.map(p => p.id))}>전체 선택</Button>
                <Button variant="ghost" disabled={isRunning} onClick={() => setSelectedIds(folderProjects.filter(p => !p.characterTags.trim() || !p.design).map(p => p.id))}>미설계만</Button>
                <Button variant="ghost" disabled={isRunning} onClick={() => setSelectedIds([])}>해제</Button>
                <select aria-label="동시 실행 수" value={concurrency} disabled={isRunning} onChange={event => setConcurrency(Number(event.target.value))}>
                  <option value={1}>동시 1명 (안전)</option>
                  <option value={2}>동시 2명 (추천)</option>
                  <option value={3}>동시 3명 (빠름)</option>
                </select>
              </div>
            </div>
            <div className="agent-folder-list">
              {folderProjects.map(item => {
                const checked = selectedIds.includes(item.id);
                const designed = Boolean(item.characterTags.trim() && item.design);
                return <label key={item.id} className={`agent-folder-item ${checked ? 'checked' : ''}`}>
                  <input type="checkbox" checked={checked} disabled={isRunning} onChange={() => toggleFolderProject(item.id)} />
                  <span className="grow">{item.name}</span>
                  <span className={`tag ${designed ? 'accent' : ''}`}>{designed ? '설계됨' : '미설계'}</span>
                </label>;
              })}
            </div>
          </section>
        )}

        <div className="llm-preset-chips" role="group" aria-label="빠른 지시문">
          {QUICK_INSTRUCTIONS.map(chip => (
            <button key={chip.label} type="button" className="llm-preset-chip" disabled={isRunning} onClick={() => setInstruction(chip.text)}>
              {chip.label}
            </button>
          ))}
        </div>

        <Field label="에이전트 지시문" hint="대상 캐릭터 시트와 현재 모델 규칙은 자동으로 압축 전달되어 토큰을 크게 아껴요.">
          <textarea
            rows={3}
            value={instruction}
            disabled={isRunning}
            onChange={event => setInstruction(event.target.value)}
            placeholder="예: 시트를 읽고 외형과 16개 감정 프리셋을 모두 설계해 줘."
          />
        </Field>

        <Toggle
          label="설계 완료 후 빈 프리셋 자동 생성 큐 등록 허용"
          hint="기본 꺼짐(크레딧 보호). 켠 경우에만 AI가 NAI 이미지 생성을 대기열에 등록할 수 있어요."
          checked={allowQueueGeneration}
          disabled={isRunning}
          onChange={setAllowQueueGeneration}
        />

        {recentRuns.length > 1 && (
          <div className="agent-recent-runs">
            <small>최근 실행:</small>
            {recentRuns.slice(0, 5).map(run => (
              <button
                key={run.id}
                type="button"
                className={`llm-preset-chip ${activeRun?.id === run.id ? 'active' : ''}`}
                onClick={() => setActiveRun(run)}
              >
                {run.profileName} · {run.completedProjects}/{run.totalProjects}명 ({run.status === 'running' ? '실행 중' : run.status === 'completed' ? '완료' : run.status === 'interrupted' ? '절전·중단됨' : run.status === 'cancelled' ? '중단' : '오류'})
              </button>
            ))}
          </div>
        )}

        {activeRun && (
          <section className={`agent-run-panel status-${activeRun.status}`} aria-live="polite">
            <div className="agent-run-head">
              <div className="agent-run-status">
                {activeRun.status === 'running' ? <LoaderCircle size={16} className="spin" /> : activeRun.status === 'completed' ? <CheckCircle2 size={16} /> : <XCircle size={16} />}
                <strong>
                  {activeRun.status === 'running' ? '작업 진행 중…' : activeRun.status === 'completed' ? '설계 완료' : activeRun.status === 'interrupted' ? '절전·재시작으로 중단됨 (이어서 진행 가능)' : activeRun.status === 'cancelled' ? '사용자가 중단함' : '작업 실패'}
                </strong>
                <span>({activeRun.completedProjects} / {activeRun.totalProjects}명 완료{activeRun.failedProjects > 0 ? ` · 실패 ${activeRun.failedProjects}명` : ''})</span>
              </div>
              <div className="agent-usage">
                <span>입력 {activeRun.usage.inputTokens.toLocaleString()}</span>
                <span>출력 {activeRun.usage.outputTokens.toLocaleString()}</span>
                <strong>합계 {activeRun.usage.totalTokens.toLocaleString()} 토큰</strong>
              </div>
            </div>

            {activeRun.error && <p className="error-text">{activeRun.error}</p>}

            <ol className="agent-steps">
              {activeRun.steps.map((step, index) => (
                <li key={`${step.at}-${index}`} className={`agent-step kind-${step.kind}`}>
                  <span className="agent-step-icon">
                    {step.kind === 'tool_call' || step.kind === 'tool_result' ? <Wrench size={12} /> : step.kind === 'error' ? <XCircle size={12} /> : <Sparkles size={12} />}
                  </span>
                  {step.projectName && <span className="agent-step-proj">{step.projectName}</span>}
                  {step.tool && <code>{step.tool}</code>}
                  <span className="agent-step-text">{step.summary}</span>
                </li>
              ))}
            </ol>

            {activeRun.reply && (
              <div className="agent-reply">
                <strong>AI 결과 요약</strong>
                <pre>{activeRun.reply}</pre>
              </div>
            )}
          </section>
        )}
      </div>
    )}
  </Dialog>;
}
