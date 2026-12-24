import { useEffect, useRef, useState } from 'react';
import { Bot, Check, CheckCircle2, ChevronDown, ChevronUp, FolderKanban, LoaderCircle, MessageSquare, OctagonX, Play, Plus, RotateCcw, Send, Settings2, SlidersHorizontal, Sparkles, Trash2, Undo2, Wrench, X, XCircle } from 'lucide-react';
import type { LlmProfile, LlmReasoningEffort, LlmRunState, LlmServiceTier, Project, StudioState } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, Dialog, EmptyState, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';
import { REASONING_EFFORT_OPTIONS, SERVICE_TIER_OPTIONS, TEMPERATURE_PRESETS } from './LlmSettingsPanel';
import { RisuPresetPanel } from './RisuPresetPanel';

type AgentDrawer = null | 'tuning' | 'risu' | 'topPrompt';

const CHAT_QUICK_PROMPTS = [
  {
    label: '현재 캐릭터 시트 읽고 전 감정 설계',
    text: '지금 선택된 캐릭터의 시트를 get_design_brief로 읽고, 외형·눈매·의상·성격과 모든 활성 감정 프리셋(구도·배경·해상도 포함)을 설계해서 저장해 줘.',
  },
  {
    label: '새 폴더 + 캐릭터 A to Z 제작',
    text: '새 폴더를 만들고 그 안에 캐릭터를 생성한 뒤, 시트와 16개 감정 프리셋을 A to Z로 전부 설계해서 저장해 줘. (캐릭터 컨셉: )',
  },
  {
    label: 'ON 모듈 참고해서 현재 캐릭터 보완',
    text: 'list_modules로 ON 모듈을 확인하고 어울리는 모듈을 read_module로 읽은 뒤, 지금 선택된 캐릭터의 디자인과 감정 프리셋을 보완해 저장해 줘.',
  },
];

const FOLDER_QUICK_PROMPT = '캐릭터 시트를 꼼꼼히 읽고 외형·눈매·의상·성격과 모든 활성 감정 프리셋(장면별 구도·배경·해상도 포함)을 빠짐없이 설계해서 저장해 줘.';

export function AgentDialog({
  state,
  project,
  folderId,
  folderProjects,
  folderName,
  onOpenLlmSettings,
  onOpenRollback,
  refresh,
  onClose,
}: {
  state: StudioState;
  project?: Project;
  folderId: string | null;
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
  const [mode, setMode] = useState<'chat' | 'folder'>('chat');
  const [selectedIds, setSelectedIds] = useState<string[]>(() =>
    folderProjects.filter(p => !p.characterTags.trim() || !p.design).map(p => p.id),
  );
  const [concurrency, setConcurrency] = useState(2);
  const [chatInput, setChatInput] = useState('');
  const [folderInstruction, setFolderInstruction] = useState(FOLDER_QUICK_PROMPT);
  const [allowQueueGeneration, setAllowQueueGeneration] = useState(false);
  const [serviceTier, setServiceTier] = useState<LlmServiceTier>('auto');
  const [temperature, setTemperature] = useState<number | null>(null);
  const [reasoningEffort, setReasoningEffort] = useState<LlmReasoningEffort>('default');
  const [streaming, setStreaming] = useState(true);
  const [activeDrawer, setActiveDrawer] = useState<AgentDrawer>(null);
  const [stepsOpen, setStepsOpen] = useState(false);
  const [activeRisuInfo, setActiveRisuInfo] = useState<{ name: string; builtin?: boolean } | null>(null);
  const [topPromptDraft, setTopPromptDraft] = useState(() => state.settings.agentSystemPrompt ?? '');
  const [topPromptSaved, setTopPromptSaved] = useState(false);
  const [activeRun, setActiveRun] = useState<LlmRunState | null>(null);
  const [recentRuns, setRecentRuns] = useState<LlmRunState[]>([]);
  const task = useTask();
  const prevStatusRef = useRef<string | null>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => { setTopPromptDraft(state.settings.agentSystemPrompt ?? ''); }, [state.settings.agentSystemPrompt]);
  useEffect(() => { setStepsOpen(false); }, [activeRun?.id]);

  const toggleDrawer = (drawer: Exclude<AgentDrawer, null>) => {
    setActiveDrawer(prev => prev === drawer ? null : drawer);
  };

  const applyProfileTuning = (prof?: LlmProfile) => {
    if (!prof) return;
    setServiceTier(prof.serviceTier ?? 'auto');
    setTemperature(prof.temperature ?? null);
    setReasoningEffort(prof.reasoningEffort ?? 'default');
    setStreaming(prof.streaming !== false);
  };

  const refreshActiveRisu = async () => {
    try {
      const list = await api<Array<{ name: string; enabled: boolean; builtin?: boolean }>>('/api/llm/risu-presets');
      const active = list.find(p => p.enabled && (!state.settings.allowMcpAgentCall || p.builtin));
      setActiveRisuInfo(active ? { name: active.name, builtin: active.builtin } : null);
    } catch { /* ignore */ }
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
        void refreshActiveRisu();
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
          setMode(ongoing.mode === 'folder' ? 'folder' : 'chat');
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
        setRecentRuns(prev => [next, ...prev.filter(r => r.id !== next.id)].slice(0, 15));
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

  useEffect(() => {
    if (chatScrollRef.current) {
      chatScrollRef.current.scrollTop = chatScrollRef.current.scrollHeight;
    }
  }, [activeRun?.messages?.length, activeRun?.status]);

  const isRunning = activeRun?.status === 'running';
  const remainingCount = activeRun ? Math.max(0, activeRun.totalProjects - activeRun.completedProjects) : 0;

  const sendChat = async () => {
    const text = chatInput.trim();
    if (!text || isRunning) return;
    const tuning = { serviceTier, temperature, reasoningEffort, streaming };
    await task.run(async () => {
      let next: LlmRunState;
      if (activeRun && activeRun.mode === 'chat') {
        next = await api<LlmRunState>(`/api/llm/runs/${activeRun.id}/message`, 'POST', {
          message: text,
          profileId: profileId || undefined,
          folderId,
          projectId: project?.id ?? null,
          allowQueueGeneration,
          ...tuning,
        });
      } else {
        next = await api<LlmRunState>('/api/llm/runs', 'POST', {
          profileId: profileId || undefined,
          mode: 'chat' as const,
          folderId,
          projectId: project?.id,
          instruction: text,
          allowQueueGeneration,
          ...tuning,
        });
      }
      setChatInput('');
      setActiveDrawer(null);
      prevStatusRef.current = next.status;
      setActiveRun(next);
      setRecentRuns(prev => [next, ...prev.filter(r => r.id !== next.id)].slice(0, 15));
    });
  };

  const startFolderBatch = async () => {
    if (!folderInstruction.trim() || !selectedIds.length || isRunning) return;
    await task.run(async () => {
      const started = await api<LlmRunState>('/api/llm/runs', 'POST', {
        profileId: profileId || undefined,
        mode: 'folder' as const,
        projectIds: selectedIds,
        instruction: folderInstruction.trim(),
        allowQueueGeneration,
        concurrency,
        serviceTier,
        temperature,
        reasoningEffort,
        streaming,
      });
      setActiveDrawer(null);
      prevStatusRef.current = started.status;
      setActiveRun(started);
      setRecentRuns(prev => [started, ...prev.filter(r => r.id !== started.id)].slice(0, 15));
    });
  };

  const resumeRun = async () => {
    if (!activeRun) return;
    await task.run(async () => {
      const resumed = await api<LlmRunState>(`/api/llm/runs/${activeRun.id}/resume`, 'POST', {});
      prevStatusRef.current = resumed.status;
      setActiveRun(resumed);
      setRecentRuns(prev => [resumed, ...prev.filter(r => r.id !== resumed.id)].slice(0, 15));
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

  const deleteRun = async (runId: string) => {
    await task.run(async () => {
      await api(`/api/llm/runs/${runId}`, 'DELETE');
      setRecentRuns(prev => {
        const nextList = prev.filter(r => r.id !== runId);
        if (activeRun?.id === runId) {
          setActiveRun(nextList[0] ?? null);
        }
        return nextList;
      });
    });
  };

  const startNewChat = () => {
    if (isRunning) return;
    setMode('chat');
    setActiveRun(null);
    setChatInput('');
    setStepsOpen(false);
  };

  const undoChat = async (messageIndex?: number) => {
    if (!activeRun || activeRun.mode !== 'chat' || isRunning) return;
    await task.run(async () => {
      const result = await api<{ run: LlmRunState; restoredInput: string }>(
        `/api/llm/runs/${activeRun.id}/undo`,
        'POST',
        messageIndex === undefined ? {} : { messageIndex },
      );
      prevStatusRef.current = result.run.status;
      setActiveRun(result.run);
      setRecentRuns(prev => [result.run, ...prev.filter(r => r.id !== result.run.id)].slice(0, 15));
      if (result.restoredInput) setChatInput(result.restoredInput);
    });
  };

  const saveTopPrompt = async () => {
    await task.run(async () => {
      await api('/api/settings', 'POST', { ...state.settings, agentSystemPrompt: topPromptDraft });
      await refresh();
      setTopPromptSaved(true);
    });
  };

  const toggleFolderProject = (id: string) => {
    setSelectedIds(prev => prev.includes(id) ? prev.filter(item => item !== id) : [...prev, id]);
  };

  const chatMessages = activeRun?.mode === 'chat'
    ? (Array.isArray(activeRun.messages)
        ? activeRun.messages
        : (activeRun.instruction ? [{ role: 'user' as const, content: activeRun.instruction, at: activeRun.startedAt }] : []))
    : [];

  const tierLabel = SERVICE_TIER_OPTIONS.find(([v]) => v === serviceTier)?.[1] ?? '기본';
  const effortLabel = REASONING_EFFORT_OPTIONS.find(([v]) => v === reasoningEffort)?.[1] ?? '기본';
  const tempLabel = TEMPERATURE_PRESETS.find(([v]) => v === temperature)?.[1] ?? (temperature != null ? String(temperature) : '기본');
  const tuningSummary = `${tierLabel} · ${effortLabel} · ${tempLabel} · ${streaming ? '스트리밍' : '일반'}`;
  const hasTopPrompt = Boolean(state.settings.agentSystemPrompt?.trim());

  const renderCollapsibleRunBar = (run: LlmRunState, isFolder: boolean) => {
    const toolCount = run.steps.filter(s => s.kind === 'tool_call').length;
    const statusText = run.status === 'running'
      ? (run.liveStatus || (isFolder ? '작업 진행 중…' : '응답 생성 중…'))
      : run.status === 'completed'
        ? (isFolder ? '설계 완료' : '응답 완료')
        : run.status === 'cancelled'
          ? '중단됨'
          : run.status === 'interrupted'
            ? '절전·재시작으로 중단됨'
            : '오류 발생';
    return (
      <div className={`agent-run-collapse status-${run.status}`} aria-live="polite">
        <button
          type="button"
          className="agent-run-toggle"
          aria-expanded={stepsOpen}
          onClick={() => setStepsOpen(v => !v)}
        >
          <span className="agent-run-toggle-left">
            {run.status === 'running'
              ? <LoaderCircle size={13} className="spin" />
              : run.status === 'completed'
                ? <CheckCircle2 size={13} />
                : <XCircle size={13} />}
            <strong>{statusText}</strong>
            {isFolder && (
              <span className="agent-run-meta">
                ({run.completedProjects}/{run.totalProjects}명{run.failedProjects > 0 ? ` · 실패 ${run.failedProjects}` : ''})
              </span>
            )}
            {toolCount > 0 && <span className="agent-run-meta">도구 {toolCount}회</span>}
          </span>
          <span className="agent-run-toggle-right">
            {run.usage.totalTokens > 0 && (() => {
              const cached = run.usage.cachedTokens ?? 0;
              const cachePct = cached > 0 && run.usage.inputTokens > 0
                ? Math.min(100, Math.round((cached / run.usage.inputTokens) * 100))
                : 0;
              return (
                <>
                  {cached > 0 && (
                    <span className="agent-cache-badge" title={`프롬프트 캐시 적중 ${cached.toLocaleString()} / 입력 ${run.usage.inputTokens.toLocaleString()} 토큰`}>
                      캐시 {cachePct}%
                    </span>
                  )}
                  <span className="agent-run-tokens">{run.usage.totalTokens.toLocaleString()} 토큰</span>
                </>
              );
            })()}
            {stepsOpen ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          </span>
        </button>

        {run.error && <p className="error-text agent-run-error">{run.error}</p>}

        {stepsOpen && (
          <div className="agent-run-details">
            <div className="agent-usage">
              <span>입력 {run.usage.inputTokens.toLocaleString()}</span>
              {(run.usage.cachedTokens ?? 0) > 0 && (
                <span className="agent-cache-badge">
                  캐시 적중 {(run.usage.cachedTokens ?? 0).toLocaleString()} ({run.usage.inputTokens > 0 ? Math.min(100, Math.round(((run.usage.cachedTokens ?? 0) / run.usage.inputTokens) * 100)) : 0}%)
                </span>
              )}
              <span>출력 {run.usage.outputTokens.toLocaleString()}</span>
              <strong>합계 {run.usage.totalTokens.toLocaleString()} 토큰</strong>
            </div>
            {run.steps.length > 0 && (
              <ol className="agent-steps">
                {(isFolder ? run.steps : run.steps.slice(-30)).map((step, index) => (
                  <li key={`${step.at}-${index}`} className={`agent-step kind-${step.kind}`}>
                    <span className="agent-step-icon">
                      {step.kind === 'tool_call' || step.kind === 'tool_result'
                        ? <Wrench size={11} />
                        : step.kind === 'error'
                          ? <XCircle size={11} />
                          : <Sparkles size={11} />}
                    </span>
                    {step.projectName && <span className="agent-step-proj">{step.projectName}</span>}
                    {step.tool && <code>{step.tool}</code>}
                    <span className="agent-step-text">{step.summary}</span>
                  </li>
                ))}
              </ol>
            )}
            {isFolder && run.reply && (
              <div className="agent-reply">
                <strong>AI 결과 요약</strong>
                <pre>{run.reply}</pre>
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  return <Dialog
    className="agent-dialog agent-dialog-wide"
    title="내장 AI 에이전트"
    onClose={onClose}
    footer={<>
      {activeRun && !isRunning && (
        <>
          {mode === 'chat' && activeRun.mode === 'chat' && chatMessages.length > 0 && (
            <Button variant="ghost" busy={task.busy} onClick={() => void undoChat()} title="마지막 질문·응답을 취소하고 직전 응답으로 되돌립니다">
              <Undo2 size={13} />이전 응답으로
            </Button>
          )}
          <Button variant="ghost" onClick={() => onOpenRollback(activeRun.mode === 'folder' ? 'folder' : 'character')}>
            <RotateCcw size={13} />결과 롤백
          </Button>
          <Button variant="ghost" busy={task.busy} onClick={() => void deleteRun(activeRun.id)}>
            <Trash2 size={13} />기록 삭제
          </Button>
        </>
      )}
      {activeRun && activeRun.resumable && !isRunning && (
        <Button busy={task.busy} onClick={() => void resumeRun()}>
          <Play size={13} />이어서 진행 ({remainingCount}명)
        </Button>
      )}
      <Button onClick={onClose}>닫기</Button>
      {isRunning ? (
        <Button variant="danger" busy={task.busy} onClick={() => void cancelRun()}>
          <OctagonX size={13} />즉시 중단
        </Button>
      ) : mode === 'folder' ? (
        <Button variant="primary" disabled={profiles.length === 0 || !selectedIds.length || !folderInstruction.trim()} busy={task.busy} onClick={() => void startFolderBatch()}>
          <Play size={13} />선택 {selectedIds.length}명 실행
        </Button>
      ) : (
        <Button variant="primary" disabled={profiles.length === 0 || !chatInput.trim()} busy={task.busy} onClick={() => void sendChat()}>
          <Send size={13} />전송
        </Button>
      )}
    </>}
  >
    {task.error && (
      <div className="agent-inline-error">
        <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />
      </div>
    )}

    {loading ? (
      <div className="agent-loading"><p className="muted">내장 AI API 설정을 불러오는 중…</p></div>
    ) : profiles.length === 0 ? (
      <div className="agent-loading">
        <EmptyState
          icon={<Bot size={30} />}
          title="먼저 내장 AI API를 등록해 주세요"
          action={<Button variant="primary" onClick={onOpenLlmSettings}><Settings2 size={15} />설정 → 내장 AI API 열기</Button>}
        >
          OpenAI·OpenRouter·Gemini·Claude 또는 로컬 LLM API 키를 등록하면 스튜디오 안에서 바로 A to Z 대화형 에이전트를 쓸 수 있어요.
        </EmptyState>
      </div>
    ) : (
      <div className="agent-workspace">
        <aside className="agent-sidebar" aria-label="채팅방 목록">
          <Button variant="primary" className="agent-new-chat-btn" disabled={isRunning} onClick={startNewChat}>
            <Plus size={14} />새 채팅
          </Button>
          <div className="agent-session-list">
            {recentRuns.length === 0 ? (
              <p className="agent-sidebar-empty">대화 기록이 없어요.</p>
            ) : recentRuns.map(run => {
              const isSelected = activeRun?.id === run.id;
              const msgCount = run.mode === 'chat' ? (run.messages?.length ?? 1) : run.totalProjects;
              const statusBadge = run.status === 'running'
                ? '진행 중'
                : run.status === 'failed'
                  ? '오류'
                  : run.status === 'interrupted' || run.status === 'cancelled'
                    ? '중단'
                    : null;
              return (
                <div key={run.id} className={`agent-session-item ${isSelected ? 'active' : ''}`}>
                  <button
                    type="button"
                    className="agent-session-item-btn"
                    onClick={() => {
                      setActiveRun(run);
                      setMode(run.mode === 'folder' ? 'folder' : 'chat');
                    }}
                  >
                    <span className="agent-session-item-title">
                      {run.status === 'running'
                        ? <LoaderCircle size={13} className="spin" />
                        : run.mode === 'chat'
                          ? <MessageSquare size={13} />
                          : <FolderKanban size={13} />}
                      <strong>{run.title || run.profileName}</strong>
                    </span>
                    <small>
                      {statusBadge ? `${statusBadge} · ` : ''}
                      {run.mode === 'chat' ? `${msgCount}메시지` : `${run.completedProjects}/${run.totalProjects}명`}
                    </small>
                  </button>
                  {run.status !== 'running' && (
                    <IconButton className="agent-session-del" label="이 채팅 삭제" onClick={() => void deleteRun(run.id)}>
                      <X size={12} />
                    </IconButton>
                  )}
                </div>
              );
            })}
          </div>
        </aside>

        <div className="agent-main">
          <div className="agent-top-bar">
            <div className="agent-mode-tabs" role="tablist" aria-label="에이전트 모드">
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'chat'}
                className={mode === 'chat' ? 'active' : ''}
                disabled={isRunning}
                onClick={() => { setMode('chat'); if (activeRun?.mode === 'folder') setActiveRun(recentRuns.find(r => r.mode === 'chat') ?? null); }}
              >
                <MessageSquare size={13} />자유 대화
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'folder'}
                className={mode === 'folder' ? 'active' : ''}
                disabled={folderProjects.length === 0 || isRunning}
                onClick={() => setMode('folder')}
              >
                <FolderKanban size={13} />폴더 일괄 ({folderName} · {folderProjects.length})
              </button>
            </div>

            <div className="agent-top-right">
              <select aria-label="사용할 AI API 프로필" value={profileId} disabled={isRunning} onChange={event => {
                const id = event.target.value;
                setProfileId(id);
                applyProfileTuning(profiles.find(p => p.id === id));
              }}>
                {profiles.map(p => <option key={p.id} value={p.id}>{p.name} · {p.model}</option>)}
              </select>
              <Button variant="ghost" className="agent-compact-btn" onClick={onOpenLlmSettings} title="API 프로필 설정">
                <Settings2 size={13} />API
              </Button>
            </div>
          </div>

          <div className="agent-options-row">
            <button
              type="button"
              className={`agent-option-link ${activeDrawer === 'tuning' ? 'active' : ''}`}
              title={`현재 설정: ${tuningSummary}`}
              onClick={() => toggleDrawer('tuning')}
            >
              <SlidersHorizontal size={12} />
              <span>세부 설정</span>
              {activeDrawer === 'tuning' ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
            <button
              type="button"
              className={`agent-option-link ${activeDrawer === 'risu' ? 'active' : ''}`}
              onClick={() => toggleDrawer('risu')}
            >
              <span>프리셋{activeRisuInfo ? ` · ${activeRisuInfo.name}` : ''}</span>
              {activeDrawer === 'risu' ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
            <button
              type="button"
              className={`agent-option-link ${activeDrawer === 'topPrompt' ? 'active' : ''}`}
              onClick={() => toggleDrawer('topPrompt')}
            >
              <span>최상단 프롬프트</span>
              {hasTopPrompt && <span className="agent-option-dot" aria-label="적용 중" />}
              {activeDrawer === 'topPrompt' ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
            </button>
          </div>

          {activeDrawer === 'tuning' && (
            <div className="agent-drawer-panel">
              <div className="agent-tuning-group">
                <small>모드</small>
                {SERVICE_TIER_OPTIONS.map(([val, lbl]) => (
                  <button key={val} type="button" disabled={isRunning} className={`llm-preset-chip ${serviceTier === val ? 'active' : ''}`} onClick={() => setServiceTier(val)}>
                    {lbl}
                  </button>
                ))}
              </div>
              <div className="agent-tuning-group">
                <small>추론</small>
                {REASONING_EFFORT_OPTIONS.map(([val, lbl]) => (
                  <button key={val} type="button" disabled={isRunning} className={`llm-preset-chip ${reasoningEffort === val ? 'active' : ''}`} onClick={() => setReasoningEffort(val)}>
                    {lbl}
                  </button>
                ))}
              </div>
              <div className="agent-tuning-group">
                <small>온도</small>
                {TEMPERATURE_PRESETS.map(([val, lbl]) => (
                  <button key={lbl} type="button" disabled={isRunning} className={`llm-preset-chip ${temperature === val ? 'active' : ''}`} onClick={() => setTemperature(val)}>
                    {lbl}
                  </button>
                ))}
              </div>
              <div className="agent-tuning-group">
                <small>스트리밍</small>
                <button type="button" disabled={isRunning} className={`llm-preset-chip ${streaming ? 'active' : ''}`} onClick={() => setStreaming(true)}>
                  ON (추천)
                </button>
                <button type="button" disabled={isRunning} className={`llm-preset-chip ${!streaming ? 'active' : ''}`} onClick={() => setStreaming(false)}>
                  OFF (일반)
                </button>
              </div>
              <Toggle
                label="자동 생성 큐 등록·제어 허용 (기본 꺼짐 · 크레딧 보호)"
                checked={allowQueueGeneration}
                disabled={isRunning}
                onChange={setAllowQueueGeneration}
              />
            </div>
          )}

          {activeDrawer === 'risu' && (
            <div className="agent-drawer-panel">
              <RisuPresetPanel compact locked={Boolean(state.settings.allowMcpAgentCall)} onChanged={() => void refreshActiveRisu()} />
            </div>
          )}

          {activeDrawer === 'topPrompt' && (
            <div className="agent-drawer-panel">
              <Field label="최상단 시스템 프롬프트 (모든 API 호출 맨 위에 최우선 전송)">
                <textarea
                  rows={3}
                  value={topPromptDraft}
                  onChange={event => { setTopPromptSaved(false); setTopPromptDraft(event.target.value); }}
                  placeholder="모든 API 호출 최상단에 고정으로 보낼 지시문을 입력하세요."
                />
              </Field>
              <div className="button-row">
                <Button variant="primary" busy={task.busy} onClick={() => void saveTopPrompt()}><Check size={14} />저장</Button>
                {topPromptSaved && <span className="llm-test-ok">저장됨</span>}
              </div>
            </div>
          )}

          {mode === 'chat' ? (
            <div className="agent-chat-area">
              <div className="agent-chat-thread" ref={chatScrollRef}>
                {chatMessages.length === 0 ? (
                  <div className="agent-chat-empty">
                    <p>캐릭터 생성·시트 설계·감정 수정·화풍 조정까지 무엇이든 편하게 말해 보세요.</p>
                    <div className="llm-preset-chips">
                      {CHAT_QUICK_PROMPTS.map(chip => (
                        <button key={chip.label} type="button" className="llm-preset-chip" onClick={() => setChatInput(chip.text)}>
                          {chip.label}
                        </button>
                      ))}
                    </div>
                  </div>
                ) : (
                  chatMessages.map((msg, idx) => (
                    <div key={`${msg.at}-${idx}`} className={`agent-bubble role-${msg.role}`}>
                      {msg.role === 'assistant' && (
                        <div className="agent-bubble-head">
                          <strong>{activeRun?.profileName || 'AI'}</strong>
                          {idx < chatMessages.length - 1 && (
                            <button
                              type="button"
                              className="agent-bubble-undo"
                              disabled={isRunning || task.busy}
                              onClick={() => void undoChat(idx)}
                              title="이 응답 시점으로 대화를 되돌립니다"
                            >
                              <Undo2 size={11} />이 응답으로 돌아가기
                            </button>
                          )}
                        </div>
                      )}
                      <pre>{msg.content}</pre>
                    </div>
                  ))
                )}

                {activeRun && activeRun.mode === 'chat' && renderCollapsibleRunBar(activeRun, false)}
              </div>

              <div className="agent-composer">
                <textarea
                  rows={2}
                  aria-label="에이전트 메시지 입력"
                  value={chatInput}
                  disabled={isRunning}
                  onChange={event => setChatInput(event.target.value)}
                  onKeyDown={event => {
                    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                      event.preventDefault();
                      void sendChat();
                    }
                  }}
                  placeholder={activeRun?.mode === 'chat'
                    ? '메시지를 입력하세요… (Ctrl+Enter 전송)'
                    : '예: 새 폴더 만들고 은발 마법사 캐릭터 시트와 감정 프리셋을 설계해 줘. (Ctrl+Enter 전송)'}
                />
              </div>
            </div>
          ) : (
            <div className="agent-folder-area">
              <section className="agent-folder-box">
                <div className="agent-folder-head">
                  <strong>{folderName} 대상 선택 ({selectedIds.length} / {folderProjects.length})</strong>
                  <div className="button-row">
                    <Button variant="ghost" disabled={isRunning} onClick={() => setSelectedIds(folderProjects.map(p => p.id))}>전체</Button>
                    <Button variant="ghost" disabled={isRunning} onClick={() => setSelectedIds(folderProjects.filter(p => !p.characterTags.trim() || !p.design).map(p => p.id))}>미설계만</Button>
                    <Button variant="ghost" disabled={isRunning} onClick={() => setSelectedIds([])}>해제</Button>
                    {(() => {
                      const poseMode = state.settings.folderPoseGuardMode ?? (state.settings.preventDuplicateFolderPresetPoses ? 'moderate' : 'off');
                      const seqLocked = poseMode !== 'off';
                      return (
                        <select
                          aria-label="동시 실행 수"
                          value={seqLocked ? 1 : concurrency}
                          disabled={isRunning || seqLocked}
                          title={seqLocked ? '폴더 내 복장별 포즈 중복 금지(70% 제한 · 3개마다 리셋) 모드가 켜져 있어 1명씩 순차 실행됩니다.' : undefined}
                          onChange={event => setConcurrency(Number(event.target.value))}
                        >
                          <option value={1}>{seqLocked ? '동시 1명 (포즈 중복 금지 순차)' : '동시 1명 (안전)'}</option>
                          <option value={2}>동시 2명 (추천)</option>
                          <option value={3}>동시 3명 (빠름)</option>
                        </select>
                      );
                    })()}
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

              <Field label="폴더 공통 지시문">
                <textarea rows={3} value={folderInstruction} disabled={isRunning} onChange={event => setFolderInstruction(event.target.value)} />
              </Field>

              {activeRun && activeRun.mode !== 'chat' && renderCollapsibleRunBar(activeRun, true)}
            </div>
          )}
        </div>
      </div>
    )}
  </Dialog>;
}
