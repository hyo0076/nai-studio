import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Eye, FileUp, LockKeyhole, Plus, SlidersHorizontal, Trash2 } from 'lucide-react';
import type { RisuPromptPresetSummary, RisuToggleControl } from '../shared/types';
import { api, errorMessage } from './api';
import { Button, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';

interface ControlSection {
  title: string | null;
  items: Exclude<RisuToggleControl, { kind: 'group' } | { kind: 'groupEnd' }>[];
}

function groupControls(controls: RisuToggleControl[]): ControlSection[] {
  const sections: ControlSection[] = [];
  let current: ControlSection = { title: null, items: [] };
  const flush = () => {
    if (current.title !== null || current.items.length > 0) sections.push(current);
  };
  for (const ctrl of controls) {
    if (ctrl.kind === 'group') {
      flush();
      current = { title: ctrl.label, items: [] };
    } else if (ctrl.kind === 'groupEnd') {
      flush();
      current = { title: null, items: [] };
    } else {
      current.items.push(ctrl);
    }
  }
  flush();
  return sections;
}

export function RisuPresetPanel({ compact = false, locked = false, onChanged }: { compact?: boolean; locked?: boolean; onChanged?: () => void }) {
  const [presets, setPresets] = useState<RisuPromptPresetSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [preview, setPreview] = useState<{ rendered: string; activeBlockCount: number; totalBlockCount: number; charCount: number } | null>(null);
  const [showPreview, setShowPreview] = useState(false);
  const [customKey, setCustomKey] = useState('');
  const [customVal, setCustomVal] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  const task = useTask();

  const loadPresets = async (preferId?: string) => {
    try {
      const list = await api<RisuPromptPresetSummary[]>('/api/llm/risu-presets');
      setPresets(list);
      const nextSel = preferId && list.some(p => p.id === preferId)
        ? preferId
        : (list.find(p => p.id === selectedId)?.id ?? list.find(p => p.enabled)?.id ?? list[0]?.id ?? '');
      setSelectedId(nextSel);
    } catch (error) {
      task.setError(errorMessage(error));
    }
  };

  useEffect(() => { void loadPresets(); }, []);

  const selected = useMemo(() => presets.find(p => p.id === selectedId) ?? null, [presets, selectedId]);
  const sections = useMemo(() => (selected ? groupControls(selected.controls) : []), [selected]);

  const loadPreview = async (presetId: string) => {
    try {
      setPreview(await api(`/api/llm/risu-presets/${presetId}/preview`));
    } catch (error) {
      task.setError(errorMessage(error));
    }
  };

  useEffect(() => {
    if (selected && showPreview) void loadPreview(selected.id);
    else if (!selected) setPreview(null);
  }, [selected?.id, selected?.updatedAt, showPreview]);

  const handleImport = async (file: File) => {
    await task.run(async () => {
      const form = new FormData();
      form.append('file', file);
      const created = await api<RisuPromptPresetSummary>('/api/llm/risu-presets/import', 'POST', form);
      await loadPresets(created.id);
      onChanged?.();
    });
  };

  const updateVariable = async (varKey: string, value: string) => {
    if (!selected) return;
    // Optimistic update for snappy UI
    setPresets(prev => prev.map(p => p.id === selected.id ? { ...p, variables: { ...p.variables, [varKey]: value } } : p));
    try {
      const updated = await api<RisuPromptPresetSummary>(`/api/llm/risu-presets/${selected.id}`, 'PATCH', {
        variables: { [varKey]: value },
      });
      setPresets(prev => prev.map(p => p.id === updated.id ? updated : p));
      if (showPreview) void loadPreview(updated.id);
      onChanged?.();
    } catch (error) {
      task.setError(errorMessage(error));
      void loadPresets(selected.id);
    }
  };

  const toggleEnabled = async (preset: RisuPromptPresetSummary) => {
    await task.run(async () => {
      await api<RisuPromptPresetSummary>(`/api/llm/risu-presets/${preset.id}`, 'PATCH', { enabled: !preset.enabled });
      await loadPresets(preset.id);
      onChanged?.();
    });
  };

  const deletePreset = async (presetId: string) => {
    await task.run(async () => {
      await api(`/api/llm/risu-presets/${presetId}`, 'DELETE');
      await loadPresets();
      onChanged?.();
    });
  };

  const addCustomVariable = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selected || !customKey.trim()) return;
    await updateVariable(customKey.trim(), customVal);
    setCustomKey('');
    setCustomVal('');
  };

  const knownToggleKeys = useMemo(() => {
    const s = new Set<string>();
    if (!selected) return s;
    for (const c of selected.controls) {
      if ('key' in c) s.add(`toggle_${c.key}`);
    }
    return s;
  }, [selected]);

  const extraVariables = useMemo(() => {
    if (!selected) return [];
    return Object.entries(selected.variables).filter(([k]) => !knownToggleKeys.has(k));
  }, [selected, knownToggleKeys]);

  return <section className={`form-section risu-preset-section ${compact ? 'compact' : ''}`}>
    <div className="section-heading">
      <h3>RisuAI 프롬프트 프리셋 (.risup) &amp; 변수 컨트롤러</h3>
      <div className="button-row">
        <input
          ref={fileRef}
          className="visually-hidden"
          type="file"
          accept=".risup,.risupreset,.json"
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void handleImport(file);
          }}
        />
        <Button variant="primary" busy={task.busy} disabled={locked} onClick={() => fileRef.current?.click()}>
          {locked ? <><LockKeyhole size={15} />외부 불러오기 잠금</> : <><FileUp size={15} />.risup 불러오기</>}
        </Button>
      </div>
    </div>
    {locked && (
      <div className="error-notice" role="status">
        <LockKeyhole size={16} aria-hidden="true" />
        <span>
          <strong>외부 RisuAI 프리셋 잠금:</strong> ‘외부 AI(MCP)가 내장 AI 에이전트를 호출할 수 있게 허용’이 켜져 있어 라이선스 보호를 위해 외부 <code>.risup</code> 불러오기·적용이 잠겼어요. <strong>기본 내장 프리셋</strong>은 그대로 사용할 수 있어요.
        </span>
      </div>
    )}
    <p className="field-hint">
      기본 내장 프리셋 또는 RisuAI <code>.risup</code> / <code>.risupreset</code> / <code>.json</code> 프리셋을 선택하고 변수·토글을 조절해 내장 AI 에이전트에 적용할 수 있어요.
    </p>
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

    {presets.length > 0 && (
      <div className="risu-preset-list">
        {presets.map(preset => {
          const itemLocked = locked && !preset.builtin;
          return (
            <div key={preset.id} className={`risu-preset-item ${selectedId === preset.id ? 'selected' : ''} ${preset.enabled && !itemLocked ? 'enabled' : ''} ${itemLocked ? 'locked' : ''}`}>
              <button type="button" className="risu-preset-select" disabled={itemLocked} onClick={() => setSelectedId(preset.id)}>
                <strong>
                  {preset.name}
                  {preset.builtin && <span className="tag accent" style={{ marginLeft: '6px' }}>기본 내장</span>}
                  {itemLocked && <span className="tag" style={{ marginLeft: '6px' }}>MCP 허용으로 잠김</span>}
                </strong>
                <small>블록 {preset.blockCount}개 · 컨트롤 {preset.controls.filter(c => 'key' in c).length}개</small>
              </button>
              <Button
                variant={preset.enabled && !itemLocked ? 'primary' : 'default'}
                busy={task.busy}
                disabled={itemLocked}
                onClick={() => void toggleEnabled(preset)}
              >
                {itemLocked ? <><LockKeyhole size={14} />잠금됨</> : preset.enabled ? <><Check size={14} />적용 중</> : '적용하기'}
              </Button>
              {!preset.builtin && (
                <IconButton label={`${preset.name} 삭제`} disabled={itemLocked} onClick={() => void deletePreset(preset.id)}>
                  <Trash2 size={15} />
                </IconButton>
              )}
            </div>
          );
        })}
      </div>
    )}

    {selected && (!locked || selected.builtin) && (
      <div className="risu-controller-box">
        <div className="risu-controller-head">
          <span><SlidersHorizontal size={14} /><strong>{selected.name}</strong> 변수·토글 컨트롤러</span>
          <Button variant="ghost" onClick={() => {
            const next = !showPreview;
            setShowPreview(next);
            if (next) void loadPreview(selected.id);
          }}>
            <Eye size={14} />{showPreview ? '미리보기 닫기' : '렌더링 결과 미리보기'}
          </Button>
        </div>

        {showPreview && preview && (
          <div className="risu-preview-box">
            <div className="risu-preview-meta">
              <span>활성 블록 <strong>{preview.activeBlockCount}</strong> / {preview.totalBlockCount}개</span>
              <span>총 {preview.charCount.toLocaleString()}자 (약 {Math.round(preview.charCount / 2.5).toLocaleString()} 토큰)</span>
            </div>
            <pre>{preview.rendered || '(활성화된 프롬프트 본문이 비어 있어요. 토글을 켜 보세요!)'}</pre>
          </div>
        )}

        <div className="risu-sections">
          {sections.map((sec, sIdx) => {
            const content = (
              <div className="risu-controls-grid">
                {sec.items.map((ctrl, idx) => {
                  if (ctrl.kind === 'divider') {
                    return <div key={`div-${idx}`} className="risu-divider">{ctrl.label}</div>;
                  }
                  const varKey = `toggle_${ctrl.key}`;
                  const curVal = selected.variables[varKey] ?? (ctrl.kind === 'text' ? '' : '0');
                  if (ctrl.kind === 'boolean') {
                    return (
                      <Toggle
                        key={ctrl.key}
                        label={ctrl.label}
                        checked={curVal === '1' || curVal === 'true'}
                        onChange={checked => void updateVariable(varKey, checked ? '1' : '0')}
                      />
                    );
                  }
                  if (ctrl.kind === 'select') {
                    return (
                      <Field key={ctrl.key} label={ctrl.label}>
                        <select value={curVal} onChange={event => void updateVariable(varKey, event.target.value)}>
                          {ctrl.options.map((opt, optIdx) => (
                            <option key={`${ctrl.key}-${optIdx}`} value={String(optIdx)}>{opt}</option>
                          ))}
                        </select>
                      </Field>
                    );
                  }
                  return (
                    <Field key={ctrl.key} label={ctrl.label}>
                      <input
                        value={curVal}
                        onChange={event => setPresets(prev => prev.map(p => p.id === selected.id ? { ...p, variables: { ...p.variables, [varKey]: event.target.value } } : p))}
                        onBlur={event => void updateVariable(varKey, event.target.value)}
                        placeholder={ctrl.label}
                      />
                    </Field>
                  );
                })}
              </div>
            );
            if (sec.title) {
              return (
                <details key={`sec-${sIdx}`} className="risu-group" open={sIdx <= 1}>
                  <summary>{sec.title}</summary>
                  {content}
                </details>
              );
            }
            return <div key={`sec-${sIdx}`} className="risu-ungrouped">{content}</div>;
          })}
        </div>

        <details className="risu-group">
          <summary>추가 변수 직접 설정 ({extraVariables.length}개)</summary>
          <div className="risu-extra-vars">
            {extraVariables.map(([k, v]) => (
              <div key={k} className="risu-extra-var-row">
                <code>{k}</code>
                <input
                  value={v}
                  onChange={event => setPresets(prev => prev.map(p => p.id === selected.id ? { ...p, variables: { ...p.variables, [k]: event.target.value } } : p))}
                  onBlur={event => void updateVariable(k, event.target.value)}
                />
              </div>
            ))}
            <form className="risu-extra-var-add" onSubmit={event => void addCustomVariable(event)}>
              <input value={customKey} onChange={e => setCustomKey(e.target.value)} placeholder="변수 키 (예: toggle_gemini)" spellCheck={false} />
              <input value={customVal} onChange={e => setCustomVal(e.target.value)} placeholder="값 (예: 1)" spellCheck={false} />
              <Button type="submit" disabled={!customKey.trim()}><Plus size={14} />추가</Button>
            </form>
          </div>
        </details>
      </div>
    )}
  </section>;
}
