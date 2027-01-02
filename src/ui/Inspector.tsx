import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUpToLine, Check, Download, ImagePlus, Images, Layers, Link2, LoaderCircle, Paintbrush, Palette, Play, RotateCcw, Sparkles, Trash2, Upload, UserPlus, Users, X } from 'lucide-react';
import type { Asset, BackgroundMode, CharacterPosition, CompanionCharacter, Model, Preset, PresetCharacterSlot, Project, Reference, StudioState } from '../shared/types';
import { assetStyleInfo, computeQueueVariantKey, resolveProjectEffectiveSettings, resolveProjectEffectiveStyle } from '../shared/style-signature';
import { api, bytes, dateTime } from './api';
import type { RequestGenerateFn } from './App';
import type { RollbackTab } from './RollbackDialog';
import { Button, EmptyState, ErrorNotice, Field, IconButton, NumberInput, Toggle, useTask } from './components';
import { CharacterDesignPanel, DesignRequestButton } from './DesignPanel';

export const Inspector = memo(function Inspector({ designFocus, project, preset, state, assetMap: providedAssetMap, refresh, onResizeWidth, onResetWidth, onRequestGenerate, onOpenReferences, onOpenRollback, onOpenInpaint, onEdit, onPresetDeleted, onClose }: { designFocus?: number; project: Project; preset?: Preset; state: StudioState; assetMap?: Map<string, Asset>; refresh: () => Promise<void>; onResizeWidth?: (width: number) => void; onResetWidth?: () => void; onRequestGenerate: RequestGenerateFn; onOpenReferences: () => void; onOpenRollback: (tab: RollbackTab) => void; onOpenInpaint: (presetIds: string[]) => void; onEdit: (asset: Asset) => void; onPresetDeleted: () => void; onClose: () => void }) {
  const [tab, setTab] = useState<'preset' | 'character' | 'design'>('preset');
  const [resizing, setResizing] = useState(false);
  useEffect(() => { if (preset) setTab('preset'); }, [preset?.id]);
  useEffect(() => { if (designFocus) setTab('design'); }, [designFocus]);
  const fallbackAssetMap = useMemo(() => (providedAssetMap ? null : new Map(state.assets.map(item => [item.id, item]))), [providedAssetMap, state.assets]);
  const assetMap = providedAssetMap ?? fallbackAssetMap!;
  const effectiveModel: Model = (project.stylePresetId ? state.styles.find(s => s.id === project.stylePresetId)?.generation?.model : undefined) ?? state.settings.model;

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!onResizeWidth) return;
    event.preventDefault();
    const targetEl = event.currentTarget;
    const pointerId = event.pointerId;
    try { targetEl.setPointerCapture(pointerId); } catch { /* ignore */ }
    setResizing(true);
    document.body.style.userSelect = 'none';
    document.body.style.cursor = 'col-resize';
    const onMove = (moveEvent: PointerEvent) => {
      const maxWidth = Math.max(360, Math.min(960, Math.floor(window.innerWidth * 0.68)));
      const next = Math.round(Math.max(300, Math.min(maxWidth, window.innerWidth - moveEvent.clientX)));
      onResizeWidth(next);
    };
    const onUp = () => {
      setResizing(false);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      try { if (targetEl.hasPointerCapture(pointerId)) targetEl.releasePointerCapture(pointerId); } catch { /* ignore */ }
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  return <aside className={`inspector ${resizing ? 'resizing' : ''}`}>
    {onResizeWidth && (
      <div
        className="inspector-resizer"
        role="separator"
        aria-orientation="vertical"
        aria-label="편집 패널 너비 조절 (드래그하여 크기 조절, 더블클릭 시 기본 크기)"
        title="좌우로 드래그해서 너비 조절 · 더블클릭하면 기본 크기로 돌아가요"
        onPointerDown={startResize}
        onDoubleClick={() => onResetWidth?.()}
      />
    )}
    <div className="inspector-tabs" role="tablist" aria-label="편집 대상"><button role="tab" aria-selected={tab === 'preset'} className={tab === 'preset' ? 'active' : ''} onClick={() => setTab('preset')}>감정 프리셋</button><button role="tab" aria-selected={tab === 'design'} className={tab === 'design' ? 'active' : ''} onClick={() => setTab('design')}>캐릭터 디자인</button><button role="tab" aria-selected={tab === 'character'} className={tab === 'character' ? 'active' : ''} onClick={() => setTab('character')}>캐릭터 시트</button><IconButton className="inspector-close-btn" label="편집 패널 닫기" onClick={onClose}><X size={16} /></IconButton></div><div className="inspector-body">{tab === 'preset' ? preset ? <PresetForm key={preset.id} project={project} preset={preset} state={state} assetMap={assetMap} effectiveModel={effectiveModel} refresh={refresh} onRequestGenerate={onRequestGenerate} onOpenRollback={onOpenRollback} onOpenInpaint={onOpenInpaint} onEdit={onEdit} onDeleted={onPresetDeleted} /> : <EmptyState icon={<ImagePlus size={25} />} title="프리셋을 선택하세요">에셋 타일을 누르면 감정 태그와 이미지를 편집할 수 있어요.</EmptyState> : tab === 'design' ? <CharacterDesignPanel key={project.id} project={project} model={effectiveModel} /> : <CharacterForm key={project.id} project={project} state={state} assetMap={assetMap} effectiveModel={effectiveModel} refresh={refresh} onOpenReferences={onOpenReferences} onOpenRollback={onOpenRollback} />}</div></aside>;
});

const QUICK_FRAMINGS = ['upper body', 'cowboy shot', 'full body', 'portrait', 'close-up', 'from above', 'pov'] as const;
const NAI_GRID_COORDS = [0.1, 0.3, 0.5, 0.7, 0.9] as const;
const NAI_GRID_COLS = ['A', 'B', 'C', 'D', 'E'] as const;

function useAutoSave<T>(
  initial: () => T,
  revision: number,
  saveFn: (draft: T) => Promise<void>,
  refresh: () => Promise<void>,
  delayMs = 450,
) {
  const [draft, setDraft] = useState<T>(initial);
  const [status, setStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [error, setError] = useState<string | null>(null);
  const draftRef = useRef<T>(draft);
  draftRef.current = draft;
  const dirtyVersionRef = useRef(0);
  const savedVersionRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const mountedRef = useRef(true);
  const saveFnRef = useRef(saveFn);
  saveFnRef.current = saveFn;
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => {
    if (dirtyVersionRef.current === savedVersionRef.current) {
      const next = initial();
      draftRef.current = next;
      setDraft(next);
    }
  }, [revision]);

  const flush = async (): Promise<boolean> => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (inFlightRef.current) {
      await inFlightRef.current;
    }
    while (dirtyVersionRef.current > savedVersionRef.current) {
      const targetVersion = dirtyVersionRef.current;
      const payload = draftRef.current;
      if (mountedRef.current) { setStatus('saving'); setError(null); }
      let ok = true;
      const run = (async () => {
        try {
          await saveFnRef.current(payload);
          savedVersionRef.current = Math.max(savedVersionRef.current, targetVersion);
          await refreshRef.current();
          if (mountedRef.current && dirtyVersionRef.current === savedVersionRef.current) {
            setStatus('saved');
          }
        } catch (err) {
          ok = false;
          if (mountedRef.current) {
            setStatus('idle');
            setError(err instanceof Error ? err.message : '저장에 실패했어요.');
          }
        } finally {
          inFlightRef.current = null;
        }
      })();
      inFlightRef.current = run;
      await run;
      if (!ok) return false;
    }
    return true;
  };

  const update = (updater: (current: T) => T, immediate = false) => {
    const next = updater(draftRef.current);
    draftRef.current = next;
    setDraft(next);
    dirtyVersionRef.current++;
    setError(null);
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (immediate) {
      void flush();
    } else {
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        void flush();
      }, delayMs);
    }
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
      if (dirtyVersionRef.current > savedVersionRef.current) {
        void flush();
      }
    };
  }, []);

  return { draft, status, error, clearError: () => setError(null), update, flush };
}

function makeClientId() {
  return typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `char_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function PresetForm({ project, preset, state, assetMap, effectiveModel, refresh, onRequestGenerate, onOpenRollback, onOpenInpaint, onEdit, onDeleted }: { project: Project; preset: Preset; state: StudioState; assetMap: Map<string, Asset>; effectiveModel: Model; refresh: () => Promise<void>; onRequestGenerate: RequestGenerateFn; onOpenRollback: (tab: RollbackTab) => void; onOpenInpaint: (presetIds: string[]) => void; onEdit: (asset: Asset) => void; onDeleted: () => void }) {
  const pick = () => ({
    label: preset.label,
    key: preset.key,
    basePrompt: preset.basePrompt || '',
    prompt: preset.prompt,
    framing: preset.framing || '',
    background: preset.background || '',
    width: preset.width ?? null,
    height: preset.height ?? null,
    seed: preset.seed ?? null,
    naturalLanguage: preset.naturalLanguage || '',
    interpretation: preset.interpretation || '',
    negativePrompt: preset.negativePrompt,
    enabled: preset.enabled,
    detachCharacterDesign: Boolean(preset.detachCharacterDesign),
    characterPosition: preset.characterPosition ?? null,
    useCharacterCoords: preset.useCharacterCoords !== undefined
      ? preset.useCharacterCoords
      : Boolean(preset.characterPosition || (preset.characters ?? []).some(c => c.position)),
    characters: (preset.characters ?? []).map(c => ({ ...c })),
  });
  const auto = useAutoSave(pick, preset.revision, async payload => { await api(`/api/projects/${project.id}/presets/${preset.id}`, 'PATCH', payload); }, refresh);
  const { draft } = auto;
  const [activePosKey, setActivePosKey] = useState<string>('char1');
  const [confirmDeletePreset, setConfirmDeletePreset] = useState(false);
  const [loadedAssetDetails, setLoadedAssetDetails] = useState<Asset | null>(null);
  const [loadingAssetDetails, setLoadingAssetDetails] = useState(false);
  useEffect(() => { setConfirmDeletePreset(false); }, [preset.id]);
  const task = useTask(refresh); const input = useRef<HTMLInputElement>(null);
  const asset = preset.resultAssetId ? assetMap.get(preset.resultAssetId) : undefined;
  useEffect(() => { setLoadedAssetDetails(null); setLoadingAssetDetails(false); }, [asset?.id]);
  const assetSeed = asset?.generation?.seed ?? asset?.generationSummary?.seed;
  const detailedGeneration = asset?.generation ?? (loadedAssetDetails && loadedAssetDetails.id === asset?.id ? loadedAssetDetails.generation : undefined);
  const usedStyleInfo = useMemo(() => assetStyleInfo(asset, state.styles), [asset, state.styles]);
  const currentProjectStyle = useMemo(
    () => resolveProjectEffectiveStyle(project, state.settings, state.styles),
    [project, state.settings, state.styles],
  );
  const styleDiffersFromCurrent = Boolean(usedStyleInfo && usedStyleInfo.styleKey !== currentProjectStyle.styleKey);
  const loadFullAssetGeneration = async () => {
    if (!asset || detailedGeneration || loadingAssetDetails) return;
    setLoadingAssetDetails(true);
    try {
      setLoadedAssetDetails(await api<Asset>(`/api/assets/${asset.id}`));
    } catch { /* ignore */ } finally {
      setLoadingAssetDetails(false);
    }
  };
  const oldAssets = useMemo(
    () => state.assets.filter(item => item.projectId === project.id && (item.presetId === preset.id || !item.presetId) && item.id !== asset?.id && item.kind !== 'reference'),
    [state.assets, project.id, preset.id, asset?.id],
  );
  const effectiveProjectSettings = useMemo(
    () => resolveProjectEffectiveSettings(project, state.settings, state.styles),
    [project, state.settings, state.styles],
  );
  const currentVariantKey = useMemo(() => {
    let targetW = draft.width;
    let targetH = draft.height;
    if (preset.inpaint?.enabled) {
      const srcId = preset.inpaint.sourceMode === 'asset' ? preset.inpaint.sourceAssetId : preset.resultAssetId;
      const srcAsset = srcId ? assetMap.get(srcId) : undefined;
      if (srcAsset) {
        targetW = Math.min(4096, Math.max(64, Math.round(srcAsset.width / 64) * 64));
        targetH = Math.min(4096, Math.max(64, Math.round(srcAsset.height / 64) * 64));
      }
    }
    return computeQueueVariantKey(effectiveProjectSettings, targetW, targetH);
  }, [effectiveProjectSettings, draft.width, draft.height, preset.inpaint, preset.resultAssetId, assetMap]);
  const activeJobsForPreset = useMemo(
    () => state.jobs.filter(job => job.projectId === project.id && job.presetId === preset.id && ['queued', 'running', 'waiting'].includes(job.status)),
    [state.jobs, project.id, preset.id],
  );
  const lockQueueSettings = state.settings.lockQueueSettingsOnEnqueue !== false;
  const blockingActiveJob = useMemo(() => {
    if (!activeJobsForPreset.length) return undefined;
    if (!lockQueueSettings) return activeJobsForPreset[0];
    return activeJobsForPreset.find(job => computeQueueVariantKey(job.settings) === currentVariantKey);
  }, [activeJobsForPreset, lockQueueSettings, currentVariantKey]);
  const hasOtherVariantActiveJob = activeJobsForPreset.length > 0 && !blockingActiveJob;
  const promotableActiveJob = useMemo(
    () => activeJobsForPreset.find(job => job.status !== 'running'),
    [activeJobsForPreset],
  );
  const change = <K extends keyof typeof draft>(key: K, value: typeof draft[K], immediate = false) => auto.update(current => ({ ...current, [key]: value }), immediate);
  const blurSave = () => { void auto.flush(); };

  const companions = project.companionCharacters ?? [];
  const visibleCompanions = draft.detachCharacterDesign ? [] : companions;
  const presetOnlyChars = draft.characters.filter(c => !c.companionId);
  const activeCompanionCount = visibleCompanions.filter(comp => draft.characters.find(c => c.companionId === comp.id)?.enabled !== false).length;
  const activePresetOnlyCount = presetOnlyChars.filter(c => c.enabled !== false).length;
  const activeExtraCount = activeCompanionCount + activePresetOnlyCount;
  const activeTotalChars = 1 + activeExtraCount;
  const hasMultiChar = activeExtraCount > 0;
  const showMultiCharSection = visibleCompanions.length > 0 || presetOnlyChars.length > 0;
  const folderNameMap = useMemo(() => new Map((state.folders ?? []).map(f => [f.id, f.name])), [state.folders]);
  const projectMap = useMemo(() => new Map(state.projects.map(p => [p.id, p])), [state.projects]);
  const linkableProjects = useMemo(
    () => (draft.detachCharacterDesign ? state.projects : state.projects.filter(p => p.id !== project.id)),
    [draft.detachCharacterDesign, state.projects, project.id],
  );

  const upsertCompanionSlot = (comp: CompanionCharacter, patch: Partial<PresetCharacterSlot>, immediate = false) => {
    auto.update(current => {
      const idx = current.characters.findIndex(c => c.companionId === comp.id);
      const base: PresetCharacterSlot = idx >= 0
        ? current.characters[idx]!
        : { id: makeClientId(), companionId: comp.id, name: comp.name, enabled: true, prompt: '', naturalLanguage: '', negativePrompt: '', position: null };
      const nextSlot: PresetCharacterSlot = { ...base, ...patch };
      const nextList = idx >= 0
        ? current.characters.map((item, i) => i === idx ? nextSlot : item)
        : [...current.characters, nextSlot];
      return {
        ...current,
        characters: nextList,
        ...(patch.position ? { useCharacterCoords: true } : {}),
      };
    }, immediate);
  };

  const updatePresetSlot = (slotId: string, patch: Partial<PresetCharacterSlot>, immediate = false) => {
    auto.update(current => ({
      ...current,
      characters: current.characters.map(c => c.id === slotId ? { ...c, ...patch } : c),
      ...(patch.position ? { useCharacterCoords: true } : {}),
    }), immediate);
  };

  const setDetachedCharCount = (totalCount: number) => {
    const desiredExtra = Math.max(0, Math.min(5, totalCount - 1));
    auto.update(current => {
      const companionSlots = current.characters.filter(c => Boolean(c.companionId));
      const independent = current.characters.filter(c => !c.companionId);
      const nextIndependent: PresetCharacterSlot[] = independent.slice(0, desiredExtra).map(slot => ({ ...slot, enabled: true }));
      while (nextIndependent.length < desiredExtra) {
        const nextNum = nextIndependent.length + 2;
        nextIndependent.push({
          id: makeClientId(),
          name: `캐릭터 ${nextNum}`,
          linkedProjectId: null,
          enabled: true,
          prompt: '',
          naturalLanguage: '',
          negativePrompt: '',
          position: null,
        });
      }
      if (activePosKey.startsWith('slot:')) {
        const activeSlotId = activePosKey.slice(5);
        if (!nextIndependent.some(s => s.id === activeSlotId)) setActivePosKey('char1');
      }
      return { ...current, characters: [...companionSlots, ...nextIndependent] };
    }, true);
  };

  const copyCompanionsToDetached = () => {
    if (!companions.length) return;
    auto.update(current => {
      const companionSlots = current.characters.filter(c => Boolean(c.companionId));
      const copied: PresetCharacterSlot[] = companions.slice(0, 5).map(comp => {
        const ov = companionSlots.find(c => c.companionId === comp.id);
        return {
          id: makeClientId(),
          name: ov?.name || comp.name,
          linkedProjectId: comp.linkedProjectId ?? null,
          enabled: true,
          prompt: [comp.characterTags?.trim(), ov?.prompt?.trim()].filter(Boolean).join(', '),
          naturalLanguage: [comp.characterNaturalLanguage?.trim(), ov?.naturalLanguage?.trim()].filter(Boolean).join('\n\n'),
          negativePrompt: [comp.negativeTags?.trim(), ov?.negativePrompt?.trim()].filter(Boolean).join(', '),
          position: ov?.position ?? null,
        };
      });
      return { ...current, characters: [...companionSlots, ...copied] };
    }, true);
  };

  const addPresetCharacter = () => {
    if (activeExtraCount >= 5) return;
    const nextNum = activeTotalChars + 1;
    const newSlot: PresetCharacterSlot = {
      id: makeClientId(),
      name: `캐릭터 ${nextNum}`,
      linkedProjectId: null,
      enabled: true,
      prompt: '',
      naturalLanguage: '',
      negativePrompt: '',
      position: null,
    };
    auto.update(current => ({ ...current, characters: [...current.characters, newSlot] }), true);
  };

  const removePresetSlot = (slotId: string) => {
    auto.update(current => ({ ...current, characters: current.characters.filter(c => c.id !== slotId) }), true);
    if (activePosKey === `slot:${slotId}`) setActivePosKey('char1');
  };

  const posTargets: Array<{ key: string; num: number; label: string; position: CharacterPosition | null; setPosition: (pos: CharacterPosition | null, immediate?: boolean) => void }> = [
    {
      key: 'char1',
      num: 1,
      label: draft.detachCharacterDesign ? '캐릭터 1 (독립)' : project.name,
      position: draft.characterPosition,
      setPosition: (pos, immediate = false) => auto.update(c => ({ ...c, characterPosition: pos, ...(pos ? { useCharacterCoords: true } : {}) }), immediate),
    },
  ];
  for (const comp of visibleCompanions) {
    const ov = draft.characters.find(c => c.companionId === comp.id);
    if (ov?.enabled === false) continue;
    posTargets.push({
      key: `comp:${comp.id}`,
      num: posTargets.length + 1,
      label: ov?.name || comp.name,
      position: ov?.position ?? null,
      setPosition: (pos, immediate = false) => upsertCompanionSlot(comp, { position: pos }, immediate),
    });
  }
  for (const slot of presetOnlyChars) {
    if (slot.enabled === false) continue;
    posTargets.push({
      key: `slot:${slot.id}`,
      num: posTargets.length + 1,
      label: slot.name || `캐릭터 ${posTargets.length + 1}`,
      position: slot.position ?? null,
      setPosition: (pos, immediate = false) => updatePresetSlot(slot.id, { position: pos }, immediate),
    });
  }
  const activeTarget = posTargets.find(t => t.key === activePosKey) ?? posTargets[0]!;
  return <div className="stack"><div className="inspector-title"><h2>{draft.label || preset.label}</h2><span className="mono">{auto.status === 'saving' ? '저장 중… · ' : auto.status === 'saved' ? '✓ 자동 적용 · ' : ''}{draft.key || preset.key}</span></div>
    {asset && <div className="selected-asset">
      <a href={asset.url} target="_blank" rel="noreferrer" title="원본 이미지 열기"><img src={asset.url} alt={`${project.name} ${preset.label}`} width={asset.width} height={asset.height} /></a>
      <div className="asset-meta"><span>{asset.width} × {asset.height}</span><span>{bytes(asset.size)}</span><span>{asset.kind === 'edited' ? '편집본' : asset.kind === 'imported' ? '가져온 이미지' : '생성 이미지'}</span></div>
      {usedStyleInfo && (
        <div className={`asset-style-chip ${styleDiffersFromCurrent ? 'mismatch' : ''}`} title={usedStyleInfo.stylePrompt || usedStyleInfo.styleName}>
          <Palette size={12} />
          <span className="truncate">화풍: <strong>{usedStyleInfo.styleName}</strong></span>
          {styleDiffersFromCurrent && <span className="asset-style-diff-badge">현재와 다름</span>}
        </div>
      )}
      <div className="asset-action-bar">
        <Button className="compact-btn" onClick={() => onEdit(asset)}><Paintbrush size={13} />이미지 편집</Button>
        <a className="icon-button compact-icon-btn" href={asset.url} download={asset.filename} aria-label="원본 다운로드" title="원본 다운로드"><Download size={15} /></a>
        <IconButton className="compact-icon-btn" label="현재 이미지 삭제" onClick={() => void task.run(() => api(`/api/assets/${asset.id}`, 'DELETE'))}><Trash2 size={15} /></IconButton>
      </div>
    </div>}
    <div className="form-grid compact"><Field label="이름"><input value={draft.label} onChange={event => change('label', event.target.value)} onBlur={blurSave} /></Field><Field label="파일명 키"><input value={draft.key} onChange={event => change('key', event.target.value)} onBlur={blurSave} spellCheck={false} /></Field></div>
    <Field label="개별 구도 (Framing)" hint="기본 3가지 외에도 원하는 구도·앵글 태그를 자유롭게 적을 수 있어요.">
      <input value={draft.framing} onChange={event => change('framing', event.target.value)} onBlur={blurSave} placeholder="예: cowboy shot, from above, close-up" spellCheck={false} />
      <div className="quick-chip-row">{QUICK_FRAMINGS.map(item => <button type="button" key={item} className={`quick-chip ${draft.framing.trim() === item ? 'active' : ''}`} onClick={() => change('framing', item, true)}>{item}</button>)}</div>
    </Field>
    <Field label="개별 배경 태그 (AI 지정용)" hint={effectiveProjectSettings.background === 'ai' ? (project.backgroundOverride === 'ai' ? '이 캐릭터의 배경이 ‘AI 지정’으로 강제 설정되어 있어요. 이 칸의 태그가 프롬프트에 그대로 추가돼요.' : '배경이 ‘AI 지정’으로 설정되어 있어요. 이 칸의 태그가 프롬프트에 그대로 추가돼요.') : '설정 → 생성 설정 또는 캐릭터/폴더 강제 배경에서 ‘AI 지정’을 선택하면 이 칸의 배경 태그가 적용돼요.'}>
      <input value={draft.background} onChange={event => change('background', event.target.value)} onBlur={blurSave} placeholder="예: pastel pink background, warm sunlight, gradient background" spellCheck={false} />
    </Field>
    <div className="field">
      <span className="field-label">개별 이미지 크기 {state.settings.allowAnlas ? '(고해상도 허용됨)' : '(무료 범위 기준)'}</span>
      <div className="quick-chip-row">
        <button type="button" className={`quick-chip ${draft.width === null && draft.height === null ? 'active' : ''}`} onClick={() => auto.update(c => ({ ...c, width: null, height: null }), true)}>추천 기본 ({state.settings.width}×{state.settings.height})</button>
        <button type="button" className={`quick-chip ${draft.width === 832 && draft.height === 1216 ? 'active' : ''}`} onClick={() => auto.update(c => ({ ...c, width: 832, height: 1216 }), true)}>세로 832×1216</button>
        <button type="button" className={`quick-chip ${draft.width === 1216 && draft.height === 832 ? 'active' : ''}`} onClick={() => auto.update(c => ({ ...c, width: 1216, height: 832 }), true)}>가로 1216×832</button>
        <button type="button" className={`quick-chip ${draft.width === 1024 && draft.height === 1024 ? 'active' : ''}`} onClick={() => auto.update(c => ({ ...c, width: 1024, height: 1024 }), true)}>정사각 1024×1024</button>
        {state.settings.allowAnlas && <>
          <button type="button" className={`quick-chip ${draft.width === 1024 && draft.height === 1536 ? 'active' : ''}`} onClick={() => auto.update(c => ({ ...c, width: 1024, height: 1536 }), true)}>고해상도 1024×1536</button>
          <button type="button" className={`quick-chip ${draft.width === 1536 && draft.height === 1024 ? 'active' : ''}`} onClick={() => auto.update(c => ({ ...c, width: 1536, height: 1024 }), true)}>고해상도 1536×1024</button>
        </>}
      </div>
      <div className="form-grid compact">
        <Field label="가로"><input type="number" min={64} max={4096} step={64} placeholder={String(state.settings.width)} value={draft.width ?? ''} onChange={e => change('width', e.target.value === '' ? null : Number(e.target.value))} onBlur={blurSave} /></Field>
        <Field label="세로"><input type="number" min={64} max={4096} step={64} placeholder={String(state.settings.height)} value={draft.height ?? ''} onChange={e => change('height', e.target.value === '' ? null : Number(e.target.value))} onBlur={blurSave} /></Field>
      </div>
    </div>
    <Field label="고정 Seed (유저 전용)" hint="AI는 멋대로 건드리지 않아요. 비워 두면 매번 새로 뽑아요.">
      <div className="seed-control-row">
        <input type="number" min={0} max={4294967295} placeholder="무작위" value={draft.seed ?? ''} onChange={e => change('seed', e.target.value === '' ? null : Number(e.target.value))} onBlur={blurSave} />
        {assetSeed !== undefined && <Button variant="ghost" onClick={() => change('seed', assetSeed, true)}>현재 Seed</Button>}
        {draft.seed !== null && <Button variant="ghost" onClick={() => change('seed', null, true)}>해제</Button>}
      </div>
    </Field>
    <Toggle
      label="공통 캐릭터 디자인에서 분리 (독립 프롬프트)"
      hint="켜면 캐릭터 1과 기본 동반 캐릭터(2~6)에서 완전히 분리돼요. 이 프리셋의 인원 수(1명~6명)와 프롬프트를 자유롭게 설정할 수 있어요."
      checked={draft.detachCharacterDesign}
      onChange={value => {
        if (value && activePosKey.startsWith('comp:')) setActivePosKey('char1');
        change('detachCharacterDesign', value, true);
      }}
    />
    {draft.detachCharacterDesign && (
      <div className="field">
        <span className="field-label">독립 프리셋 캐릭터 수 ({activeTotalChars}명)</span>
        <div className="quick-chip-row" role="group" aria-label="독립 프리셋 캐릭터 수">
          {[1, 2, 3, 4, 5, 6].map(count => (
            <button
              key={count}
              type="button"
              className={`quick-chip ${activeTotalChars === count ? 'active' : ''}`}
              onClick={() => setDetachedCharCount(count)}
            >
              {count === 1 ? '1명 (단독)' : `${count}명`}
            </button>
          ))}
        </div>
        {companions.length > 0 && presetOnlyChars.length === 0 && (
          <div className="button-row" style={{ marginTop: 4 }}>
            <Button variant="ghost" onClick={copyCompanionsToDetached}>
              <Users size={14} />기본 동반 캐릭터 복사해오기 ({Math.min(6, companions.length + 1)}명)
            </Button>
          </div>
        )}
        <span className="field-hint">
          {activeTotalChars === 1
            ? '현재 1명 단독 독립 프리셋이에요. 2~6명을 누르면 이 프리셋 전용 멀티 캐릭터 칸이 바로 열려요.'
            : `현재 ${activeTotalChars}명 독립 멀티 캐릭터 모드예요. 기본 동반 캐릭터와 무관하게 인원·외형을 자유롭게 바꿀 수 있어요.`}
        </span>
      </div>
    )}
    <div className="field">
      <div className="position-field-head">
        <span className="field-label">{hasMultiChar ? '인물 위치 배치 (NAI 멀티 캐릭터 좌표)' : '인물 위치 (NAI 좌표)'}</span>
        {hasMultiChar ? (
          <div className="quick-chip-row" style={{ margin: 0 }}>
            <button type="button" className={`quick-chip ${!draft.useCharacterCoords ? 'active' : ''}`} onClick={() => change('useCharacterCoords', false, true)}>AI 자동 배치</button>
            <button type="button" className={`quick-chip ${draft.useCharacterCoords ? 'active' : ''}`} onClick={() => change('useCharacterCoords', true, true)}>수동 좌표 배치</button>
          </div>
        ) : activeTarget.position ? (
          <Button variant="ghost" onClick={() => activeTarget.setPosition(null, true)}>미지정으로 해제</Button>
        ) : (
          <span className="field-hint" style={{ margin: 0 }}>미지정 (기본 구도)</span>
        )}
      </div>
      {hasMultiChar && (
        <div className="quick-chip-row">
          {posTargets.map(t => (
            <button
              key={t.key}
              type="button"
              className={`quick-chip ${activeTarget.key === t.key ? 'active' : ''}`}
              onClick={() => setActivePosKey(t.key)}
            >
              {t.num}. {t.label}{t.position ? ` (${t.position.x.toFixed(1)}, ${t.position.y.toFixed(1)})` : ''}
            </button>
          ))}
        </div>
      )}
      {(!hasMultiChar || draft.useCharacterCoords) ? (
        <div className="position-editor">
          <div className="position-grid" role="group" aria-label="NAI 인물 위치 5x5 그리드">
            {NAI_GRID_COORDS.map((gy, rowIdx) =>
              NAI_GRID_COORDS.map((gx, colIdx) => {
                const occupants = posTargets.filter(t => t.position && Math.abs(t.position.x - gx) < 0.05 && Math.abs(t.position.y - gy) < 0.05);
                const isSelectedHere = occupants.some(o => o.key === activeTarget.key);
                const cellLabel = `${NAI_GRID_COLS[colIdx]}${rowIdx + 1}`;
                const display = occupants.length ? occupants.map(o => o.num).join('·') : cellLabel;
                const title = occupants.length
                  ? `${cellLabel} (x: ${gx}, y: ${gy}) — ${occupants.map(o => `${o.num}.${o.label}`).join(', ')}`
                  : `${cellLabel} (x: ${gx}, y: ${gy})에 ${activeTarget.num}.${activeTarget.label} 배치`;
                return (
                  <button
                    key={cellLabel}
                    type="button"
                    className={`position-cell ${isSelectedHere ? 'active' : occupants.length ? 'occupied' : ''}`}
                    title={title}
                    onClick={() => activeTarget.setPosition({ x: gx, y: gy }, true)}
                  >
                    {display}
                  </button>
                );
              }),
            )}
          </div>
          <div className="position-coords-inputs">
            <Field label={`${hasMultiChar ? `캐릭터 ${activeTarget.num} ` : ''}X (좌 0 ~ 우 1)`}>
              <input
                type="number"
                min={0}
                max={1}
                step={0.05}
                placeholder="0.5"
                value={activeTarget.position?.x ?? ''}
                onChange={e => {
                  if (e.target.value === '') { activeTarget.setPosition(null); return; }
                  const x = Math.max(0, Math.min(1, Number(e.target.value)));
                  activeTarget.setPosition({ x, y: activeTarget.position?.y ?? 0.5 });
                }}
                onBlur={blurSave}
              />
            </Field>
            <Field label={`${hasMultiChar ? `캐릭터 ${activeTarget.num} ` : ''}Y (상 0 ~ 하 1)`}>
              <input
                type="number"
                min={0}
                max={1}
                step={0.05}
                placeholder="0.5"
                value={activeTarget.position?.y ?? ''}
                onChange={e => {
                  if (e.target.value === '') { activeTarget.setPosition(null); return; }
                  const y = Math.max(0, Math.min(1, Number(e.target.value)));
                  activeTarget.setPosition({ x: activeTarget.position?.x ?? 0.5, y });
                }}
                onBlur={blurSave}
              />
            </Field>
            {hasMultiChar && activeTarget.position && (
              <Button variant="ghost" onClick={() => activeTarget.setPosition(null, true)}>캐릭터 {activeTarget.num} 좌표 해제</Button>
            )}
            <span className="field-hint" style={{ margin: 0 }}>
              {state.settings.allowAiCharacterPosition
                ? '설정에서 AI 인물 위치 위임이 켜져 있어요.'
                : '설정 → 생성 설정에서 AI에게 인물 위치 조절을 위임할 수 있어요.'}
            </span>
          </div>
        </div>
      ) : (
        <p className="field-hint" style={{ margin: 0 }}>AI 자동 배치(use_coords: false)가 켜져 있어요. 캐릭터 1~{posTargets.length} 프롬프트는 서로 섞이지 않게 분리 전달되며 위치는 NAI가 자연스럽게 정해요.</p>
      )}
    </div>
    {hasMultiChar && (
      <Field
        label="공통 장면 베이스 프롬프트 (Base)"
        hint="인원수(2girls, 1girl, 1boy), 전체 상황·배경 상호작용을 적어요. 스튜디오 화풍·구도·배경과 함께 NAI Base에 들어가요."
      >
        <textarea rows={2} value={draft.basePrompt} onChange={event => change('basePrompt', event.target.value)} onBlur={blurSave} placeholder="예: 2girls, holding hands, cafe table, warm lighting" spellCheck={false} />
      </Field>
    )}
    <div className="multi-char-section-bar">
      <span className="multi-char-badge">
        <Users size={13} />
        {draft.detachCharacterDesign
          ? (hasMultiChar ? '캐릭터 1 · 독립' : '캐릭터 1 (독립 · 단독)')
          : (hasMultiChar ? `캐릭터 1 · ${project.name}` : '캐릭터 1 (단독)')}
      </span>
      {activeExtraCount < 5 && (
        <Button variant="ghost" onClick={addPresetCharacter}>
          <UserPlus size={14} />{hasMultiChar ? `캐릭터 추가 (${activeTotalChars}/6)` : '캐릭터 추가 (투샷·단체)'}
        </Button>
      )}
    </div>
    <Field label="이 캐릭터의 감정 표현" hint="설계 설명이에요. 생성 프롬프트에는 들어가지 않아요."><textarea rows={3} value={draft.interpretation} onChange={event => change('interpretation', event.target.value)} onBlur={blurSave} placeholder="이 감정을 드러내거나 숨기는 방식과 얼굴·시선·몸짓을 구체적으로 적어 주세요." /></Field><Field label={draft.detachCharacterDesign ? (hasMultiChar ? '캐릭터 1 외형·표정·행동 태그 (독립)' : '단독 외형·표정·행동 태그 (독립)') : (hasMultiChar ? '캐릭터 1 표정·행동 태그' : '감정·행동 태그')} hint={hasMultiChar ? '멀티 캐릭터 상호작용 태그(source#..., target#..., mutual#...)도 사용할 수 있어요.' : undefined}><textarea rows={5} value={draft.prompt} onChange={event => change('prompt', event.target.value)} onBlur={blurSave} placeholder={draft.detachCharacterDesign ? '예: 1girl, pink hair, red dress, smiling, waving' : (hasMultiChar ? '예: smile, source#hugging, looking at another' : '이 캐릭터에 맞춰 작성한 표정, 자세, 행동 태그')} spellCheck={false} /></Field><Field label={hasMultiChar ? '캐릭터 1 자연어 · V5' : '감정·행동 자연어 · V5'} hint={effectiveModel.startsWith('v5') ? '태그로 부족한 표정·시선·손짓의 관계를 짧은 영어 문장으로 보완해요.' : 'V4.5에서는 이 자연어를 생성에 넣지 않아요.'}><textarea rows={3} value={draft.naturalLanguage} onChange={event => change('naturalLanguage', event.target.value)} onBlur={blurSave} spellCheck={false} /></Field><Field label={hasMultiChar ? '캐릭터 1 추가 네거티브 태그' : '추가 네거티브 태그'}><textarea rows={2} value={draft.negativePrompt} onChange={event => change('negativePrompt', event.target.value)} onBlur={blurSave} spellCheck={false} /></Field>
    {showMultiCharSection && (
      <section className="multi-char-list">
        {visibleCompanions.map((comp, idx) => {
          const ov = draft.characters.find(c => c.companionId === comp.id);
          const included = ov ? ov.enabled !== false : true;
          const linkedProj = comp.linkedProjectId ? projectMap.get(comp.linkedProjectId) ?? null : null;
          return (
            <div key={comp.id} className={`multi-char-card ${included ? '' : 'muted-card'}`}>
              <div className="multi-char-card-head">
                <span className="multi-char-badge secondary">캐릭터 {idx + 2} · {comp.name}</span>
                <label className="multi-char-include-toggle">
                  <input type="checkbox" checked={included} onChange={e => upsertCompanionSlot(comp, { enabled: e.target.checked }, true)} />
                  <span>이 프리셋에 포함</span>
                </label>
              </div>
              {linkedProj && <p className="field-hint" style={{ margin: 0 }}><Link2 size={11} /> 연동 캐릭터: <strong>{linkedProj.name}</strong> (외형 프롬프트만 상속 · 레퍼런스 미이동)</p>}
              {included && (
                <>
                  <Field label="표정·행동 태그" hint="기본 동반 캐릭터의 공통 외형 뒤에 붙어 NAI 캐릭터 캡션으로 들어가요.">
                    <textarea rows={3} value={ov?.prompt ?? ''} onChange={e => upsertCompanionSlot(comp, { prompt: e.target.value })} onBlur={blurSave} placeholder="예: blush, target#hugging, gentle smile" spellCheck={false} />
                  </Field>
                  {effectiveModel.startsWith('v5') && (
                    <Field label="자연어 · V5">
                      <textarea rows={2} value={ov?.naturalLanguage ?? ''} onChange={e => upsertCompanionSlot(comp, { naturalLanguage: e.target.value })} onBlur={blurSave} spellCheck={false} />
                    </Field>
                  )}
                  <Field label="캐릭터 네거티브">
                    <input value={ov?.negativePrompt ?? ''} onChange={e => upsertCompanionSlot(comp, { negativePrompt: e.target.value })} onBlur={blurSave} placeholder="이 캐릭터에만 제외할 태그" spellCheck={false} />
                  </Field>
                </>
              )}
            </div>
          );
        })}
        {presetOnlyChars.map((slot, idx) => {
          const charNum = activeCompanionCount + idx + 2;
          const linkedProj = slot.linkedProjectId ? projectMap.get(slot.linkedProjectId) ?? null : null;
          return (
            <div key={slot.id} className="multi-char-card">
              <div className="multi-char-card-head">
                <span className="multi-char-badge">캐릭터 {charNum} · {draft.detachCharacterDesign ? '독립' : '이 프리셋 전용'}</span>
                <IconButton label={`캐릭터 ${charNum} 삭제`} onClick={() => removePresetSlot(slot.id)}><Trash2 size={14} /></IconButton>
              </div>
              <div className="form-grid compact">
                <Field label="표시 이름">
                  <input value={slot.name ?? ''} onChange={e => updatePresetSlot(slot.id, { name: e.target.value })} onBlur={blurSave} placeholder={`캐릭터 ${charNum}`} />
                </Field>
                <Field label="스튜디오 캐릭터 연결 (선택)">
                  <select
                    value={slot.linkedProjectId ?? ''}
                    onChange={e => {
                      const nextId = e.target.value || null;
                      const picked = nextId ? projectMap.get(nextId) ?? null : null;
                      updatePresetSlot(slot.id, { linkedProjectId: nextId, ...(picked && (!slot.name || /^캐릭터 \d+$/.test(slot.name)) ? { name: picked.name } : {}) }, true);
                    }}
                  >
                    <option value="">직접 입력 (연결 안 함)</option>
                    {linkableProjects.map(p => (
                      <option key={p.id} value={p.id}>
                        {p.id === project.id ? '(현재 캐릭터) ' : ''}{p.folderId && folderNameMap.get(p.folderId) ? `[${folderNameMap.get(p.folderId)}] ` : ''}{p.name}
                      </option>
                    ))}
                  </select>
                </Field>
              </div>
              {linkedProj && (
                <p className="field-hint" style={{ margin: 0 }}>
                  <Link2 size={11} /> <strong>{linkedProj.name}</strong> 외형 자동 연동 (레퍼런스 자동 이동 없음){linkedProj.characterTags ? ` · ${linkedProj.characterTags.slice(0, 70)}${linkedProj.characterTags.length > 70 ? '…' : ''}` : ' · 외형 태그 미작성'}
                </p>
              )}
              <Field label={linkedProj ? '표정·행동 태그 (연결 캐릭터 외형에 덧붙임)' : '외형·표정·행동 태그'}>
                <textarea rows={3} value={slot.prompt} onChange={e => updatePresetSlot(slot.id, { prompt: e.target.value })} onBlur={blurSave} placeholder={linkedProj ? '예: smile, target#hugging, looking at another' : '예: 1boy, short black hair, suit, gentle smile'} spellCheck={false} />
              </Field>
              {effectiveModel.startsWith('v5') && (
                <Field label="자연어 · V5">
                  <textarea rows={2} value={slot.naturalLanguage ?? ''} onChange={e => updatePresetSlot(slot.id, { naturalLanguage: e.target.value })} onBlur={blurSave} spellCheck={false} />
                </Field>
              )}
              <Field label="캐릭터 네거티브">
                <input value={slot.negativePrompt ?? ''} onChange={e => updatePresetSlot(slot.id, { negativePrompt: e.target.value })} onBlur={blurSave} placeholder="이 캐릭터에만 제외할 태그" spellCheck={false} />
              </Field>
            </div>
          );
        })}
      </section>
    )}
    <Toggle label="일괄 생성에 포함" checked={draft.enabled} onChange={enabled => change('enabled', enabled, true)} />
    {(() => {
      const inp = preset.inpaint;
      const activeMask = inp?.maskId ? (state.masks ?? []).find(m => m.id === inp.maskId) : null;
      const baseAsset = inp?.sourceMode === 'asset' && inp.sourceAssetId ? assetMap.get(inp.sourceAssetId) ?? null : null;
      const toggleInpaint = (enabled: boolean) => {
        void task.run(async () => {
          await api(`/api/projects/${project.id}/inpaint/batch`, 'POST', {
            presetIds: [preset.id],
            enabled,
            ...(enabled && inp ? { sourceMode: inp.sourceMode, sourceAssetId: inp.sourceAssetId ?? null, maskId: inp.maskId ?? null, strength: inp.strength, preserveOutside: inp.preserveOutside, outputMode: inp.outputMode ?? 'full', keepFullInHistory: inp.keepFullInHistory ?? true } : {}),
          });
        });
      };
      return (
        <div className={`inpaint-status-box ${inp?.enabled ? 'active' : ''}`}>
          <div className="inpaint-status-head">
            <span className="inpaint-status-title">
              <Layers size={14} />
              <strong>{inp?.enabled ? '인페인트 마스크 켜짐' : '인페인트 마스크'}</strong>
              {inp?.enabled && activeMask && <span className="tag accent">{activeMask.name}</span>}
            </span>
            <div className="button-row">
              {inp?.enabled ? (
                <>
                  <Button variant="ghost" busy={task.busy} onClick={() => onOpenInpaint([preset.id])}>설정·편집</Button>
                  <Button variant="danger" busy={task.busy} onClick={() => toggleInpaint(false)}><X size={13} />마스크 끄기</Button>
                </>
              ) : (
                <>
                  {inp?.maskId && activeMask && (
                    <Button variant="ghost" busy={task.busy} onClick={() => toggleInpaint(true)}>다시 켜기</Button>
                  )}
                  <Button variant="ghost" busy={task.busy} onClick={() => onOpenInpaint([preset.id])}><Paintbrush size={13} />마스크 붙이기</Button>
                </>
              )}
            </div>
          </div>
          {inp?.enabled && (
            <div className="inpaint-status-body">
              {activeMask && <img className="inpaint-mini-mask" src={activeMask.url} alt={activeMask.name} />}
              <div className="inpaint-status-meta">
                <span>
                  기준: <strong>{inp.sourceMode === 'asset' ? (baseAsset ? `공통 원본 (${baseAsset.filename})` : '공통 원본 미지정') : '이 프리셋 현재 이미지'}</strong>
                </span>
                <span>
                  강도 {inp.strength.toFixed(2)} · {inp.preserveOutside ? '바깥 원본 유지' : '전체 자연 합성'}
                  {inp.outputMode === 'cutout_transparent' ? ' · 바깥 투명 파츠' : inp.outputMode === 'cutout_white' ? ' · 바깥 흰 배경 파츠' : ''}
                </span>
                <small>
                  {inp.outputMode && inp.outputMode !== 'full'
                    ? (inp.keepFullInHistory !== false ? '마스크 영역만 잘라 저장하고 전체 합성본은 히스토리에 보관해요.' : '마스크 영역만 잘라 파츠로 저장해요.')
                    : '‘마스크 끄기’를 누르기 전까지 생성 후에도 유지돼요.'}
                </small>
              </div>
            </div>
          )}
        </div>
      );
    })()}
    <ErrorNotice message={auto.error || task.error} onDismiss={() => { auto.clearError(); task.setError(null); }} />
    {(!draft.prompt.trim() || (!draft.detachCharacterDesign && !project.characterTags.trim())) && <p className="design-notice">외형과 이 감정의 프롬프트를 먼저 작성하세요. (또는 위 ‘공통 캐릭터 디자인에서 분리’를 켜고 단독 프롬프트로 생성할 수 있어요.)</p>}
    <input className="visually-hidden" ref={input} type="file" accept="image/png,image/jpeg,image/webp" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void task.run(async () => { const form = new FormData(); form.append('file', file); form.append('kind', 'imported'); form.append('presetId', preset.id); await api(`/api/projects/${project.id}/assets`, 'POST', form); }); }} />
    <div className="inspector-action-stack">
      <div className="button-row compact-actions">
        <Button className="compact-btn" variant="primary" busy={task.busy} disabled={!!blockingActiveJob || !draft.prompt.trim() || (!draft.detachCharacterDesign && !project.characterTags.trim())} title={hasOtherVariantActiveJob ? '다른 화풍·배경·NAI 설정으로 대기열에 예약된 작업이 있어요. 현재 설정으로 1장 더 대기열에 추가할 수 있어요.' : undefined} onClick={() => void task.run(async () => { const ok = await auto.flush(); if (!ok) return; await onRequestGenerate({ projectIds: [project.id], presetIds: [preset.id], force: true }); })}><Play size={14} />{blockingActiveJob ? '대기열에 있음' : hasOtherVariantActiveJob ? '다른 설정 추가' : asset ? '다시 생성' : '생성'}</Button>
        <Button className="compact-btn" onClick={() => input.current?.click()} busy={task.busy}><Upload size={14} />이미지 가져오기</Button>
        {promotableActiveJob && <Button className="compact-btn" variant="ghost" busy={task.busy} title="이 프리셋 이미지를 대기열 1순위로 올려요" onClick={() => void task.run(() => api('/api/queue/prioritize', 'POST', { scope: 'job', jobId: promotableActiveJob.id }))}><ArrowUpToLine size={13} />1순위</Button>}
        {auto.status === 'saving' && <span className="save-indicator"><LoaderCircle size={12} className="spin" />저장 중…</span>}
        {auto.status === 'saved' && <span className="save-indicator"><Check size={12} />저장됨</span>}
      </div>
      <div className="inspector-sub-actions">
        <Button className="compact-btn" variant="ghost" onClick={() => onOpenRollback('preset')}><RotateCcw size={13} />프리셋 롤백</Button>
        {!confirmDeletePreset ? (
          <Button className="compact-btn" variant="danger" disabled={task.busy} onClick={() => setConfirmDeletePreset(true)}>
            <Trash2 size={13} />프리셋 삭제
          </Button>
        ) : (
          <div className="button-row compact-actions">
            <Button className="compact-btn" variant="danger" busy={task.busy} onClick={() => void task.run(async () => { await api(`/api/projects/${project.id}/presets/${preset.id}`, 'DELETE'); setConfirmDeletePreset(false); onDeleted(); })}>
              <Trash2 size={13} />정말 삭제
            </Button>
            <Button className="compact-btn" variant="ghost" disabled={task.busy} onClick={() => setConfirmDeletePreset(false)}>취소</Button>
          </div>
        )}
      </div>
    </div>
    {preset.suppressed && <p className="field-hint">삭제한 이미지는 자동 생성에서 제외돼요. ‘생성’을 누르면 다시 만들 수 있어요.</p>}
    {asset && (asset.generation || asset.generationSummary) && (
      <details
        className="metadata-details"
        onToggle={event => {
          if (event.currentTarget.open && !detailedGeneration) void loadFullAssetGeneration();
        }}
      >
        <summary>생성에 사용한 설정</summary>
        <dl>
          <dt>생성 시각</dt><dd>{dateTime(asset.createdAt)}</dd>
          <dt>Seed</dt><dd>{assetSeed}</dd>
          <dt>모델</dt><dd>{detailedGeneration?.settings.model ?? asset.generationSummary?.model}</dd>
          {usedStyleInfo && <><dt>사용 화풍</dt><dd title={usedStyleInfo.stylePrompt || ''}>{usedStyleInfo.styleName}</dd></>}
        </dl>
        {detailedGeneration ? (
          <>
            {detailedGeneration.settings.stylePrompt?.trim() && (
              <>
                <p className="field-label">적용된 화풍 프롬프트</p>
                <pre>{detailedGeneration.settings.stylePrompt}</pre>
              </>
            )}
            <p className="field-label">전체 프롬프트</p>
            <pre>{detailedGeneration.prompt}</pre>
            <p className="field-label">네거티브</p>
            <pre>{detailedGeneration.negativePrompt}</pre>
          </>
        ) : (
          <p className="field-hint">{loadingAssetDetails ? '프롬프트 상세를 불러오는 중…' : '펼치면 프롬프트 원문을 불러와요.'}</p>
        )}
      </details>
    )}
    {oldAssets.length > 0 && <details className="metadata-details"><summary>이전·가져온 이미지 {oldAssets.length}개</summary><div className="history-images">{oldAssets.map(old => <div key={old.id}><button onClick={() => onEdit(old)} title="이 이미지 편집"><img loading="lazy" src={old.url} alt={`${preset.label} 이전 이미지`} width={old.width} height={old.height} /></button><Button busy={task.busy} onClick={() => void task.run(async () => { if (old.presetId) await api(`/api/assets/${old.id}/select`, 'POST'); else { const response = await fetch(old.url); if (!response.ok) throw new Error('원본 이미지를 읽지 못했어요.'); const blob = await response.blob(); const form = new FormData(); form.append('file', blob, old.filename); form.append('kind', 'imported'); form.append('presetId', preset.id); await api(`/api/projects/${project.id}/assets`, 'POST', form); } })}>결과로 사용</Button><div className="button-row"><a href={old.url} download={old.filename}>원본 저장</a><IconButton label="이전 이미지 삭제" onClick={() => void task.run(() => api(`/api/assets/${old.id}`, 'DELETE'))}><Trash2 size={14} /></IconButton></div></div>)}</div></details>}
  </div>;
}

function CharacterForm({ project, state, assetMap, effectiveModel, refresh, onOpenReferences, onOpenRollback }: { project: Project; state: StudioState; assetMap: Map<string, Asset>; effectiveModel: Model; refresh: () => Promise<void>; onOpenReferences: () => void; onOpenRollback: (tab: RollbackTab) => void }) {
  const pick = () => ({
    name: project.name,
    exportName: project.exportName,
    sheet: project.sheet,
    characterTags: project.characterTags,
    characterNaturalLanguage: project.characterNaturalLanguage || '',
    negativeTags: project.negativeTags,
    companionCharacters: (project.companionCharacters ?? []).map(c => ({ ...c })),
  });
  const auto = useAutoSave(pick, project.revision, async payload => { await api(`/api/projects/${project.id}`, 'PATCH', payload); }, refresh);
  const { draft } = auto;
  const input = useRef<HTMLInputElement>(null); const task = useTask(refresh);
  const change = <K extends keyof typeof draft>(key: K, value: typeof draft[K], immediate = false) => auto.update(current => ({ ...current, [key]: value }), immediate);
  const blurSave = () => { void auto.flush(); };
  const validStyleId = project.stylePresetId && state.styles.some(s => s.id === project.stylePresetId) ? project.stylePresetId : '';
  const currentBgOverride: '' | BackgroundMode = project.backgroundOverride ?? '';
  const [customBgPrompt, setCustomBgPrompt] = useState(project.backgroundPromptOverride ?? '');
  useEffect(() => { setCustomBgPrompt(project.backgroundPromptOverride ?? ''); }, [project.id, project.backgroundPromptOverride]);
  const folderNameMap = useMemo(() => new Map((state.folders ?? []).map(f => [f.id, f.name])), [state.folders]);
  const projectMap = useMemo(() => new Map(state.projects.map(p => [p.id, p])), [state.projects]);
  const linkableProjects = useMemo(() => state.projects.filter(p => p.id !== project.id), [state.projects, project.id]);
  const addCompanion = () => {
    if (draft.companionCharacters.length >= 5) return;
    const nextNum = draft.companionCharacters.length + 2;
    auto.update(c => ({
      ...c,
      companionCharacters: [...c.companionCharacters, { id: makeClientId(), name: `캐릭터 ${nextNum}`, linkedProjectId: null, characterTags: '', characterNaturalLanguage: '', negativeTags: '' }],
    }), true);
  };
  const updateCompanion = (compId: string, patch: Partial<CompanionCharacter>, immediate = false) => {
    auto.update(c => ({
      ...c,
      companionCharacters: c.companionCharacters.map(item => item.id === compId ? { ...item, ...patch } : item),
    }), immediate);
  };
  const removeCompanion = (compId: string) => {
    auto.update(c => ({
      ...c,
      companionCharacters: c.companionCharacters.filter(item => item.id !== compId),
    }), true);
  };
  return <div className="stack">
    <div className="form-grid compact">
      <Field label="캐릭터 전용 화풍" hint={state.styles.length ? '미지정이면 기본 화풍 사용' : '설정에서 화풍을 먼저 보관하세요.'}>
        <select value={validStyleId} disabled={task.busy} onChange={event => void task.run(() => api(`/api/projects/${project.id}`, 'PATCH', { stylePresetId: event.target.value || null }))}>
          <option value="">스튜디오 기본 화풍</option>
          {state.styles.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
        </select>
      </Field>
      <Field
        label="캐릭터 강제 배경"
        hint={currentBgOverride === 'transparent' && !effectiveModel.startsWith('v5')
          ? '투명 배경은 V5 모델에서 지원돼요.'
          : '화풍·전역 배경을 덮어써요.'}
      >
        <select
          value={currentBgOverride}
          disabled={task.busy}
          onChange={event => {
            const next = (event.target.value || null) as BackgroundMode | null;
            void task.run(() => api(`/api/projects/${project.id}`, 'PATCH', {
              backgroundOverride: next,
              ...(next === 'custom' ? { backgroundPromptOverride: customBgPrompt } : { backgroundPromptOverride: '' }),
            }));
          }}
        >
          <option value="">기본·화풍 설정 따름</option>
          <option value="white">하양 (흰 배경)</option>
          <option value="transparent" disabled={!effectiveModel.startsWith('v5') && currentBgOverride !== 'transparent'}>투명 배경 · V5</option>
          <option value="ai">AI 지정 (프리셋별)</option>
          <option value="custom">사용자 지정 태그</option>
        </select>
      </Field>
    </div>
    {currentBgOverride === 'custom' && (
      <Field label="캐릭터 사용자 지정 배경 태그" hint="입력 후 바깥을 누르면 자동 적용돼요.">
        <input
          value={customBgPrompt}
          disabled={task.busy}
          onChange={event => setCustomBgPrompt(event.target.value)}
          onBlur={() => {
            if (customBgPrompt !== (project.backgroundPromptOverride ?? '')) {
              void task.run(() => api(`/api/projects/${project.id}`, 'PATCH', { backgroundOverride: 'custom', backgroundPromptOverride: customBgPrompt }));
            }
          }}
          placeholder="예: simple background, gradient background, bedroom"
          spellCheck={false}
        />
      </Field>
    )}
    <div className="button-row"><Button variant="ghost" onClick={() => onOpenRollback('character')}><RotateCcw size={15} />캐릭터 롤백 · 백업</Button>{auto.status === 'saving' && <span className="save-indicator"><LoaderCircle size={13} className="spin" />저장 중…</span>}{auto.status === 'saved' && <span className="save-indicator"><Check size={13} />자동 적용됨</span>}</div>
    <Field label="캐릭터 이름"><input value={draft.name} onChange={event => change('name', event.target.value)} onBlur={blurSave} /></Field><Field label="내보내기 이름"><input value={draft.exportName} onChange={event => change('exportName', event.target.value)} onBlur={blurSave} /></Field><DesignRequestButton project={project} /><p className="field-hint">입력한 내용은 자동으로 반영돼요. 수정 후 바로 디자인 요청을 복사할 수 있어요.</p><Field label="캐릭터 시트"><textarea rows={11} value={draft.sheet} onChange={event => change('sheet', event.target.value)} onBlur={blurSave} placeholder="외형, 성격, 배경 설명" /></Field><Field label="공통 외형 태그"><textarea rows={5} value={draft.characterTags} onChange={event => change('characterTags', event.target.value)} onBlur={blurSave} placeholder="머리색, 눈, 의상 등 캐릭터 태그" spellCheck={false} /></Field><Field label="공통 외형 자연어 · V5" hint={effectiveModel.startsWith('v5') ? '의상 구조나 얼굴의 비율처럼 태그만으로 부족한 관계를 영어 문장으로 작성해요.' : 'V4.5에서는 이 자연어를 생성에 넣지 않아요.'}><textarea rows={4} value={draft.characterNaturalLanguage} onChange={event => change('characterNaturalLanguage', event.target.value)} onBlur={blurSave} spellCheck={false} /></Field><Field label="캐릭터 네거티브 태그"><textarea rows={3} value={draft.negativeTags} onChange={event => change('negativeTags', event.target.value)} onBlur={blurSave} spellCheck={false} /></Field><ErrorNotice message={auto.error || task.error} onDismiss={() => { auto.clearError(); task.setError(null); }} />
    <section className="form-section compact-section">
      <div className="section-heading nowrap-heading">
        <h3>동반 캐릭터 ({draft.companionCharacters.length}/5)</h3>
        <Button className="compact-btn" variant="ghost" disabled={draft.companionCharacters.length >= 5} onClick={addCompanion}><UserPlus size={14} />추가</Button>
      </div>
      <p className="field-hint">여러 프리셋에 함께 나오는 캐릭터 2~6을 등록해요 (외형만 연동, 레퍼런스 미이동).</p>
      {draft.companionCharacters.length > 0 && (
        <div className="multi-char-list">
          {draft.companionCharacters.map((comp, idx) => {
            const linkedProj = comp.linkedProjectId ? projectMap.get(comp.linkedProjectId) ?? null : null;
            return (
              <div key={comp.id} className="multi-char-card">
                <div className="multi-char-card-head">
                  <span className="multi-char-badge secondary">캐릭터 {idx + 2}</span>
                  <IconButton label={`${comp.name} 동반 캐릭터 삭제`} onClick={() => removeCompanion(comp.id)}><Trash2 size={14} /></IconButton>
                </div>
                <div className="form-grid compact">
                  <Field label="이름">
                    <input value={comp.name} onChange={e => updateCompanion(comp.id, { name: e.target.value })} onBlur={blurSave} />
                  </Field>
                  <Field label="스튜디오 캐릭터 연결 (선택)">
                    <select
                      value={comp.linkedProjectId ?? ''}
                      onChange={e => {
                        const nextId = e.target.value || null;
                        const picked = nextId ? projectMap.get(nextId) ?? null : null;
                        updateCompanion(comp.id, { linkedProjectId: nextId, ...(picked && (!comp.name || /^캐릭터 \d+$/.test(comp.name)) ? { name: picked.name } : {}) }, true);
                      }}
                    >
                      <option value="">직접 입력 (연결 안 함)</option>
                      {linkableProjects.map(p => (
                        <option key={p.id} value={p.id}>
                          {p.folderId && folderNameMap.get(p.folderId) ? `[${folderNameMap.get(p.folderId)}] ` : ''}{p.name}
                        </option>
                      ))}
                    </select>
                  </Field>
                </div>
                {linkedProj && (
                  <p className="field-hint" style={{ margin: 0 }}>
                    <Link2 size={11} /> <strong>{linkedProj.name}</strong> 외형 자동 연동{linkedProj.characterTags ? ` · ${linkedProj.characterTags.slice(0, 70)}${linkedProj.characterTags.length > 70 ? '…' : ''}` : ' · 외형 태그 미작성'}
                  </p>
                )}
                <Field label={linkedProj ? '추가 외형 태그 (연결 외형 뒤에 합쳐짐)' : '공통 외형 태그'}>
                  <textarea rows={2} value={comp.characterTags ?? ''} onChange={e => updateCompanion(comp.id, { characterTags: e.target.value })} onBlur={blurSave} placeholder={linkedProj ? '예: 이 팩 전용 의상 변경 태그 등' : '예: 1boy, short black hair, blue eyes, black jacket'} spellCheck={false} />
                </Field>
                {effectiveModel.startsWith('v5') && (
                  <Field label="공통 외형 자연어 · V5">
                    <textarea rows={2} value={comp.characterNaturalLanguage ?? ''} onChange={e => updateCompanion(comp.id, { characterNaturalLanguage: e.target.value })} onBlur={blurSave} spellCheck={false} />
                  </Field>
                )}
                <Field label="캐릭터 네거티브">
                  <input value={comp.negativeTags ?? ''} onChange={e => updateCompanion(comp.id, { negativeTags: e.target.value })} onBlur={blurSave} spellCheck={false} />
                </Field>
              </div>
            );
          })}
        </div>
      )}
    </section>
    <section className="form-section compact-section"><div className="section-heading nowrap-heading"><h3>참고 이미지 ({project.references.filter(r => r.enabled).length})</h3><Button className="compact-btn" variant="ghost" onClick={onOpenReferences}><Images size={14} />레퍼런스 창</Button></div><p className="field-hint">1장당 5 Anlas · 상단 레퍼런스 버튼 또는 에셋 우클릭에서도 관리해요.</p><input className="visually-hidden" ref={input} type="file" accept="image/png,image/jpeg,image/webp" onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void task.run(async () => { const form = new FormData(); form.append('file', file); form.append('kind', 'reference'); const asset = await api<Asset>(`/api/projects/${project.id}/assets`, 'POST', form); await api(`/api/projects/${project.id}`, 'PATCH', { references: [...project.references, { assetId: asset.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }] }); }); }} />
      {project.references.length === 0 ? <button className="reference-empty" onClick={() => input.current?.click()}><ImagePlus size={22} /><span>참고 그림 추가</span></button> : project.references.map(reference => <ReferenceEditor key={reference.assetId} reference={reference} project={project} model={effectiveModel} asset={assetMap.get(reference.assetId)} refresh={refresh} />)}
    </section>{project.importWarnings && project.importWarnings.length > 0 && <details className="metadata-details"><summary>가져오기 알림</summary><ul>{project.importWarnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul></details>}
  </div>;
}

function PlusIcon() { return <ImagePlus size={18} />; }

function ReferenceEditor({ reference, project, model, asset, refresh }: { reference: Reference; project: Project; model: Model; asset?: Asset; refresh: () => Promise<void> }) {
  const [draft, setDraft] = useState(reference); const task = useTask(refresh);
  const isV5 = model.startsWith('v5');
  useEffect(() => { setDraft(reference); }, [reference]);
  const setMode = (mode: Reference['mode']) => setDraft(current => ({
    ...current,
    mode,
    preferSameOutfit: mode === 'character&style' ? (current.mode === 'character&style' ? current.preferSameOutfit ?? true : true) : mode === 'character' ? (current.mode === 'character' ? current.preferSameOutfit ?? false : false) : undefined,
  }));
  return <div className="reference-row">{asset && <img src={asset.url} alt="캐릭터 참고 이미지" width={asset.width} height={asset.height} />}<div className="reference-controls"><Toggle label="참조 사용" checked={draft.enabled} onChange={enabled => setDraft(current => ({ ...current, enabled }))} /><Field label="참조 유형"><select value={draft.mode} onChange={event => setMode(event.target.value as Reference['mode'])}><option value="character">캐릭터</option><option value="style">화풍</option><option value="character&style">캐릭터 + 화풍</option><option value="outfit" disabled={!isV5 && draft.mode !== 'outfit'}>의상 (Outfit · V5 전용)</option></select></Field>{isV5 ? <>
    <Field label="강도 (0 ~ 5 · 기본 1)" hint="화풍이나 의상이 약하면 1보다 높여 보세요."><NumberInput min={0} max={5} step={0.1} clampOnBlur value={draft.strength} onChange={strength => setDraft(current => ({ ...current, strength }))} /></Field>
    {(draft.mode === 'character' || draft.mode === 'character&style') && <Toggle label="같은 의상 유지 (Prefer same outfit)" hint={draft.mode === 'character&style' ? '기본 켜짐 · 끄면 화풍·얼굴만 유지하고 의상은 자유롭게 바꿔요.' : '기본 꺼짐 · 켜면 참고 그림의 의상까지 함께 유지해요.'} checked={draft.preferSameOutfit ?? (draft.mode === 'character&style')} onChange={preferSameOutfit => setDraft(current => ({ ...current, preferSameOutfit }))} />}
  </> : <>
    <div className="form-grid compact"><Field label="강도 (0 ~ 1)"><NumberInput min={0} max={1} step={0.05} clampOnBlur value={draft.strength} onChange={strength => setDraft(current => ({ ...current, strength }))} /></Field><Field label="충실도 (0 ~ 1)"><NumberInput min={0} max={1} step={0.05} clampOnBlur value={draft.fidelity} onChange={fidelity => setDraft(current => ({ ...current, fidelity }))} /></Field></div>
    {(draft.mode === 'outfit' || draft.strength > 1) && <p className="design-notice">현재 V4.5 모델이 선택되어 있어요. 의상 레퍼런스와 1 초과 강도는 V5에서만 사용할 수 있어요.</p>}
  </>}<div className="button-row"><Button busy={task.busy} onClick={() => void task.run(() => api(`/api/projects/${project.id}`, 'PATCH', { references: project.references.map(item => item.assetId === draft.assetId ? draft : item) }))}>참조 저장</Button><IconButton label="참고 이미지 연결 해제" onClick={() => void task.run(() => api(`/api/projects/${project.id}`, 'PATCH', { references: project.references.filter(item => item.assetId !== draft.assetId) }))}><X size={16} /></IconButton></div><ErrorNotice message={task.error} /></div></div>;
}
