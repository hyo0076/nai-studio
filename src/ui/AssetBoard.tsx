import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDownToLine, Check, Circle, CircleCheck, ExternalLink, History, ImagePlus, Layers, ListChecks, LoaderCircle, Paintbrush, Play, SlidersHorizontal, Trash2, X, ZoomIn } from 'lucide-react';
import type { Asset, Job, JobStatus, Preset, Project } from '../shared/types';
import { api } from './api';
import { Button, Dialog, ErrorNotice, useTask } from './components';
import { isOutdatedAsset } from './DesignPanel';
import { jobLabels } from './StudioDialogs';
import { clickSelection, intersectingIds, marqueeSelection, selectionRect, type SelectionRect } from './assetSelection';
import type { RequestGenerateFn } from './App';
import { HistoryModal, LightboxModal } from './HistoryModal';

type QuickMenu = { x: number; y: number; presetIds: string[]; assetIds: string[] };
type Drag = { pointerId: number; start: { x: number; y: number }; client: { x: number; y: number }; base: Set<string>; mode: 'replace' | 'add' | 'toggle'; moved: boolean };
type Props = {
  project: Project;
  presets: Preset[];
  allAssets: Asset[];
  assetMap: Map<string, Asset>;
  activeJobByPresetId: Map<string, Job>;
  paused: boolean;
  inspectedId: string;
  inspectorOpen: boolean;
  tileSize?: 'sm' | 'md' | 'lg';
  unseenAssetIds?: Set<string>;
  onMarkAssetSeen?: (assetId: string) => void;
  syncedPresetIds?: string[] | null;
  onPresetSelectionChange?: (presetIds: string[]) => void;
  onRequestGenerate: RequestGenerateFn;
  onOpenInpaint: (presetIds: string[]) => void;
  onInspect: (id: string) => void;
  onEdit: (asset: Asset) => void;
  onExport: (assetIds: string[]) => void;
  onAssetSelectionChange: (assetIds: string[]) => void;
  refresh: () => Promise<void>;
};

type AssetTileProps = {
  preset: Preset;
  slotIndex: number;
  projectName: string;
  hasCharacterTags: boolean;
  defaultCharCount: number;
  presetCharCount: number;
  asset?: Asset;
  isInspected: boolean;
  isMultiSelected: boolean;
  isNewImage: boolean;
  isOutdated: boolean;
  jobStatus?: JobStatus;
  paused: boolean;
  onTileInspect: (event: MouseEvent<HTMLButtonElement>, preset: Preset) => void;
  onTileHistory: (preset: Preset) => void;
  onTileZoom: (presetId: string, assetId: string) => void;
  onTileToggleSelect: (presetId: string, checked: boolean) => void;
};

const AssetTile = memo(function AssetTile({
  preset, slotIndex, projectName, hasCharacterTags, defaultCharCount, presetCharCount, asset, isInspected, isMultiSelected, isNewImage, isOutdated, jobStatus, paused, onTileInspect, onTileHistory, onTileZoom, onTileToggleSelect,
}: AssetTileProps) {
  const hasMask = Boolean(preset.inpaint?.enabled);
  const usedStyleName = asset?.generationSummary?.styleName || asset?.generation?.styleName || '';
  return <article data-preset-id={preset.id} className={`asset-tile ${isInspected ? 'selected' : ''} ${isMultiSelected ? 'multi-selected' : ''} ${!preset.enabled ? 'disabled-preset' : ''}`}>
    <button
      className={`asset-image ${asset ? 'has-image' : ''}`}
      aria-label={`${preset.label} 프리셋 편집 (더블클릭: 이전 이미지 보기)`}
      title={usedStyleName ? `사용 화풍: ${usedStyleName} (더블클릭: 이전 이미지 보기)` : undefined}
      onClick={event => onTileInspect(event, preset)}
      onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); onTileHistory(preset); }}
    >
      {asset ? (
        <img draggable={false} src={asset.url} alt={`${projectName} ${preset.label}`} width={asset.width} height={asset.height} loading="lazy" decoding="async" />
      ) : (
        <span className="asset-placeholder">
          <span className="slot-number">{String(slotIndex + 1).padStart(2, '0')}</span>
          <ImagePlus size={23} strokeWidth={1.2} />
          <span>{jobStatus ? jobLabels[jobStatus] : hasMask && preset.inpaint?.sourceMode === 'asset' ? '원본+마스크 대기' : preset.suppressed ? '직접 생성 대기' : !preset.prompt.trim() ? '감정 설계 대기' : (!preset.detachCharacterDesign && !hasCharacterTags) ? '외형 설계 대기' : '아직 이미지가 없어요'}</span>
        </span>
      )}
      {hasMask && <span className="tile-inpaint-badge" title="인페인트 마스크 활성화됨"><Layers size={11} />{preset.inpaint?.outputMode === 'cutout_transparent' ? '투명 파츠' : preset.inpaint?.outputMode === 'cutout_white' ? '흰배경 파츠' : '마스크'}</span>}
      {isOutdated && <span className="tile-design-old">이전 디자인 결과</span>}
      {jobStatus && asset && <span className="tile-job"><LoaderCircle size={12} className="spin" />{jobLabels[jobStatus]}</span>}
    </button>
    {isNewImage && <span className="asset-new-dot" aria-label="새로 출력된 이미지" title="새로 출력된 이미지" />}
    {asset && <button type="button" className="asset-zoom-btn" aria-label={`${preset.label} 크게 보기`} title="크게 보기" onClick={event => { event.stopPropagation(); onTileZoom(preset.id, asset.id); }}><ZoomIn size={14} /></button>}
    <label className="asset-select" title="프리셋 선택"><input type="checkbox" checked={isMultiSelected} onChange={event => onTileToggleSelect(preset.id, event.target.checked)} aria-label={`${preset.label} 프리셋 선택`} /><span><Check size={12} /></span></label>
    <div className="asset-caption">
      <button onClick={event => onTileInspect(event, preset)} onDoubleClick={() => onTileHistory(preset)}>
        <strong>{preset.label}</strong>
        <span>{preset.key}{hasMask ? ' · 마스크' : ''}{preset.detachCharacterDesign ? (presetCharCount > 1 || defaultCharCount > 1 ? ` · 독립(${presetCharCount}명)` : ' · 독립') : (presetCharCount !== defaultCharCount ? ` · ${presetCharCount}명` : '')}{preset.characterPosition ? ` · 위치(${preset.characterPosition.x.toFixed(1)},${preset.characterPosition.y.toFixed(1)})` : ''}{preset.width && preset.height ? ` · ${preset.width}×${preset.height}` : ''}{preset.seed != null ? ' · 🔒' : ''}</span>
      </button>
      <span className={`asset-state ${asset ? 'complete' : ''}`}>
        {asset ? <CircleCheck size={14} /> : jobStatus ? <LoaderCircle size={14} className={paused ? '' : 'spin'} /> : <Circle size={12} />}
        <span className="visually-hidden">{asset ? '생성 완료' : jobStatus ? jobLabels[jobStatus] : '미생성'}</span>
      </span>
    </div>
  </article>;
});

export const AssetBoard = memo(function AssetBoard({ project, presets, allAssets, assetMap, activeJobByPresetId, paused, inspectedId, inspectorOpen, tileSize = 'md', unseenAssetIds, onMarkAssetSeen, syncedPresetIds, onPresetSelectionChange, onRequestGenerate, onOpenInpaint, onInspect, onEdit, onExport, onAssetSelectionChange, refresh }: Props) {
  const grid = useRef<HTMLDivElement>(null), selection = useRef(new Set<string>()), anchor = useRef<string | null>(null);
  const drag = useRef<Drag | null>(null), suppressClickUntil = useRef(0);
  const inspectTimerRef = useRef<number | null>(null);
  const inspectorOpenRef = useRef(inspectorOpen);
  inspectorOpenRef.current = inspectorOpen;
  useEffect(() => () => { if (inspectTimerRef.current !== null) window.clearTimeout(inspectTimerRef.current); }, []);
  const [selected, setSelected] = useState<Set<string>>(new Set()), [marquee, setMarquee] = useState<SelectionRect | null>(null), [menu, setMenu] = useState<QuickMenu | null>(null);
  const [historyPresetId, setHistoryPresetId] = useState<string | null>(null);
  const [lightboxPresetId, setLightboxPresetId] = useState<string | null>(null);
  const [notice, setNotice] = useState(''); const task = useTask(refresh);
  const [confirmDeletePresets, setConfirmDeletePresets] = useState<string[] | null>(null);

  const onSelectionRef = useRef(onAssetSelectionChange); onSelectionRef.current = onAssetSelectionChange;
  const onPresetSelRef = useRef(onPresetSelectionChange); onPresetSelRef.current = onPresetSelectionChange;
  const onInspectRef = useRef(onInspect); onInspectRef.current = onInspect;
  const onMarkSeenRef = useRef(onMarkAssetSeen); onMarkSeenRef.current = onMarkAssetSeen;

  const displayedIds = useMemo(() => presets.map(preset => preset.id), [presets]);
  const displayedIdsRef = useRef(displayedIds); displayedIdsRef.current = displayedIds;
  const displayedKey = useMemo(() => displayedIds.join(','), [displayedIds]);

  const presetIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    project.presets.forEach((p, idx) => map.set(p.id, idx));
    return map;
  }, [project.presets]);

  const presetById = useMemo(() => {
    const map = new Map<string, Preset>();
    for (const p of project.presets) map.set(p.id, p);
    return map;
  }, [project.presets]);

  const selectedPresets = useMemo(() => presets.filter(preset => selected.has(preset.id)), [presets, selected]);
  const selectedAssetIds = useMemo(
    () => selectedPresets.flatMap(preset => preset.resultAssetId && assetMap.has(preset.resultAssetId) ? [preset.resultAssetId] : []),
    [selectedPresets, assetMap],
  );
  const assetSelectionKey = selectedAssetIds.join(',');

  const hasCharacterTags = Boolean(project.characterTags.trim());
  const defaultCharCount = 1 + (project.companionCharacters?.length ?? 0);

  const generatable = useCallback((ids: string[]) => ids.length > 0 && ids.every(id => {
    const preset = presetById.get(id);
    return preset?.enabled && !!preset.prompt.trim() && (preset.detachCharacterDesign || hasCharacterTags);
  }), [presetById, hasCharacterTags]);

  const updateSelection = useCallback((next: Set<string>) => {
    selection.current = next;
    setSelected(next);
    onPresetSelRef.current?.([...next]);
  }, []);

  useEffect(() => {
    if (!syncedPresetIds) return;
    const allowed = new Set(displayedIdsRef.current);
    const next = new Set(syncedPresetIds.filter(id => allowed.has(id)));
    selection.current = next;
    setSelected(next);
  }, [syncedPresetIds, displayedKey]);

  useEffect(() => { onSelectionRef.current(assetSelectionKey ? assetSelectionKey.split(',') : []); }, [assetSelectionKey]);
  useEffect(() => () => { onSelectionRef.current([]); }, []);

  useEffect(() => {
    const allowed = new Set(displayedIdsRef.current);
    const next = new Set([...selection.current].filter(id => allowed.has(id)));
    if (next.size !== selection.current.size) updateSelection(next);
    setMenu(null);
  }, [displayedKey, updateSelection]);

  function startDrag(event: PointerEvent<HTMLDivElement>) {
    if (event.pointerType !== 'mouse' || event.button !== 0 || task.busy) return;
    const target = event.target as HTMLElement;
    if (target.closest('input, label, a, textarea, select') || (target.closest('button') && !target.closest('.asset-image'))) return;
    const rect = event.currentTarget.getBoundingClientRect();
    drag.current = { pointerId: event.pointerId, start: { x: event.clientX - rect.left, y: event.clientY - rect.top }, client: { x: event.clientX, y: event.clientY }, base: new Set(selection.current), mode: event.ctrlKey || event.metaKey ? 'toggle' : event.shiftKey ? 'add' : 'replace', moved: false };
    setMenu(null);
    if (target === event.currentTarget) event.currentTarget.focus({ preventScroll: true });
  }

  useEffect(() => {
    function move(event: globalThis.PointerEvent) {
      const pending = drag.current, element = grid.current;
      if (!pending || !element || event.pointerId !== pending.pointerId) return;
      if (!pending.moved && Math.hypot(event.clientX - pending.client.x, event.clientY - pending.client.y) < 6) return;
      if (!pending.moved) { pending.moved = true; element.focus({ preventScroll: true }); }
      event.preventDefault();
      const box = element.getBoundingClientRect();
      const end = { x: Math.max(0, Math.min(box.width, event.clientX - box.left)), y: Math.max(0, Math.min(box.height, event.clientY - box.top)) };
      const rectangle = selectionRect(pending.start, end);
      const tiles = [...element.querySelectorAll<HTMLElement>('[data-preset-id]')].map(tile => { const bounds = tile.getBoundingClientRect(); return { id: tile.dataset.presetId!, rect: { x: bounds.left - box.left, y: bounds.top - box.top, width: bounds.width, height: bounds.height } }; });
      updateSelection(marqueeSelection(pending.base, intersectingIds(rectangle, tiles), pending.mode)); setMarquee(rectangle);
    }
    function end(event: globalThis.PointerEvent) {
      if (!drag.current || event.pointerId !== drag.current.pointerId) return;
      if (drag.current.moved) { suppressClickUntil.current = Date.now() + 250; anchor.current = [...selection.current][0] ?? null; }
      drag.current = null; setMarquee(null);
    }
    function cancel() { drag.current = null; setMarquee(null); setMenu(null); }
    window.addEventListener('pointermove', move, { passive: false }); window.addEventListener('pointerup', end); window.addEventListener('pointercancel', end); window.addEventListener('blur', cancel);
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', end); window.removeEventListener('pointercancel', end); window.removeEventListener('blur', cancel); };
  }, [updateSelection]);

  const handleTileInspect = useCallback((event: MouseEvent<HTMLButtonElement>, preset: Preset) => {
    if (Date.now() < suppressClickUntil.current) return;
    if (preset.resultAssetId) onMarkSeenRef.current?.(preset.resultAssetId);
    const toggle = event.ctrlKey || event.metaKey;
    updateSelection(clickSelection(displayedIdsRef.current, selection.current, preset.id, anchor.current, toggle, event.shiftKey));
    if (!event.shiftKey) anchor.current = preset.id;
    if (!toggle && !event.shiftKey) {
      if (inspectTimerRef.current !== null) {
        window.clearTimeout(inspectTimerRef.current);
        inspectTimerRef.current = null;
      }
      const isDockedAlready = inspectorOpenRef.current && window.innerWidth >= 768;
      if (isDockedAlready) {
        onInspectRef.current(preset.id);
      } else {
        const targetId = preset.id;
        inspectTimerRef.current = window.setTimeout(() => {
          inspectTimerRef.current = null;
          onInspectRef.current(targetId);
        }, 210);
      }
    }
  }, [updateSelection]);

  const handleTileHistory = useCallback((preset: Preset) => {
    if (inspectTimerRef.current !== null) {
      window.clearTimeout(inspectTimerRef.current);
      inspectTimerRef.current = null;
    }
    if (preset.resultAssetId) onMarkSeenRef.current?.(preset.resultAssetId);
    setHistoryPresetId(preset.id);
  }, []);

  const handleTileZoom = useCallback((presetId: string, assetId: string) => {
    onMarkSeenRef.current?.(assetId);
    setLightboxPresetId(presetId);
  }, []);

  const handleTileToggleSelect = useCallback((presetId: string, checked: boolean) => {
    const next = new Set(selection.current);
    if (checked) next.add(presetId);
    else next.delete(presetId);
    anchor.current = presetId;
    updateSelection(next);
  }, [updateSelection]);

  function showMenu(x: number, y: number, presetId?: string) {
    let next = selection.current;
    if (presetId && !next.has(presetId)) { next = new Set([presetId]); updateSelection(next); anchor.current = presetId; }
    const ids = presets.filter(preset => next.has(preset.id)).map(preset => preset.id);
    const assets = presets.filter(preset => next.has(preset.id)).flatMap(preset => preset.resultAssetId && assetMap.has(preset.resultAssetId) ? [preset.resultAssetId] : []);
    setMenu({ x, y, presetIds: ids, assetIds: assets });
  }
  function contextMenu(event: MouseEvent<HTMLDivElement>) {
    event.preventDefault(); const tile = (event.target as HTMLElement).closest<HTMLElement>('[data-preset-id]');
    showMenu(event.clientX, event.clientY, tile?.dataset.presetId);
  }
  function keyDown(event: KeyboardEvent<HTMLDivElement>) {
    if ((event.target as HTMLElement).closest('input:not([type="checkbox"]), textarea, select, [contenteditable=true]')) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') { event.preventDefault(); updateSelection(new Set(displayedIds)); return; }
    if (event.key === 'Escape') { event.preventDefault(); setMenu(null); drag.current = null; setMarquee(null); updateSelection(new Set()); return; }
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
      event.preventDefault(); const tile = (event.target as HTMLElement).closest<HTMLElement>('[data-preset-id]') ?? grid.current?.querySelector<HTMLElement>(`[data-preset-id="${selectedPresets[0]?.id ?? inspectedId}"]`);
      const box = (tile ?? grid.current)!.getBoundingClientRect(); showMenu(box.left + 20, box.top + 24, tile?.dataset.presetId); return;
    }
    if (event.key === 'Delete' && selectedAssetIds.length && !task.busy) { event.preventDefault(); void removeImages(selectedAssetIds); }
  }
  async function generate(ids: string[]) {
    setMenu(null); setNotice('');
    await onRequestGenerate({ projectIds: [project.id], presetIds: ids, force: true }, result => {
      setNotice(`${result.queued}개 프리셋을 생성 대기열에 추가했어요.`);
    });
  }
  async function addToReferences(ids: string[]) {
    setMenu(null); setNotice(''); if (!ids.length) return;
    await task.run(async () => {
      const result = await api<{ added: number }>(`/api/projects/${project.id}/references/from-assets`, 'POST', { assetIds: ids });
      setNotice(`${result.added}개 이미지를 레퍼런스에 추가했어요! 상단 ‘레퍼런스’ 버튼에서 유형·강도를 조절할 수 있어요.`);
    });
  }
  async function removeImages(ids: string[]) {
    setMenu(null); setNotice(''); if (!ids.length) return;
    await task.run(async () => { const result = await api<{ count: number }>('/api/assets/delete', 'POST', { assetIds: ids }); setNotice(`${result.count}개 이미지를 삭제했어요. 감정 프리셋은 유지돼요.`); });
  }
  async function removePresets(ids: string[]) {
    setMenu(null); setNotice(''); setConfirmDeletePresets(null); if (!ids.length) return;
    await task.run(async () => {
      const result = await api<{ deleted: number }>(`/api/projects/${project.id}/presets/delete`, 'POST', { presetIds: ids });
      updateSelection(new Set());
      setNotice(`프리셋 ${result.deleted}개를 삭제했어요. 실수했다면 상단 ‘롤백’에서 바로 되돌릴 수 있어요.`);
    });
  }
  function exportImages(ids: string[]) { setMenu(null); onExport(ids); }
  function editImage(assetId: string) { const asset = assetMap.get(assetId); setMenu(null); if (asset) onEdit(asset); }

  const selectedIdsList = useMemo(() => [...selected], [selected]);
  const canGenerateSelected = useMemo(() => generatable(selectedIdsList), [generatable, selectedIdsList]);

  return <div className="asset-board">
    {selected.size > 0 && <div className="selection-actions-sticky">
      <div className="selection-actions" role="toolbar" aria-label="선택한 에셋 작업">
        <div className="selection-summary">
          <strong>{selected.size}개<span className="hide-xs"> 선택됨</span></strong>
          {selectedAssetIds.length !== selected.size && <span className="selection-img-count muted">이미지 {selectedAssetIds.length}</span>}
          <button type="button" className="selection-clear" title="선택 해제" onClick={() => updateSelection(new Set())}><X size={13} /><span className="hide-xs">해제</span></button>
        </div>
        <div className="selection-buttons">
          <Button variant="ghost" busy={task.busy} disabled={!canGenerateSelected} title="선택한 프리셋 생성·재생성" onClick={() => void generate(selectedIdsList)}><Play size={13} />생성</Button>
          <Button variant="ghost" disabled={!selected.size} title="선택한 프리셋에 인페인트 마스크 적용" onClick={() => onOpenInpaint(selectedIdsList)}><Layers size={13} />마스크</Button>
          <Button variant="ghost" busy={task.busy} disabled={!selectedAssetIds.length} title="선택한 이미지를 레퍼런스에 추가" onClick={() => void addToReferences(selectedAssetIds)}><ImagePlus size={13} />레퍼런스</Button>
          <Button variant="ghost" disabled={!selectedAssetIds.length} title="선택한 이미지 WebP 내보내기" onClick={() => exportImages(selectedAssetIds)}><ArrowDownToLine size={13} />WebP</Button>
          <Button variant="danger" busy={task.busy} disabled={!selectedAssetIds.length} title="선택한 이미지만 삭제 (프리셋 유지)" onClick={() => void removeImages(selectedAssetIds)}><Trash2 size={13} />이미지 삭제</Button>
          <Button variant="danger" busy={task.busy} disabled={!selected.size} title="선택한 프리셋 슬롯 삭제" onClick={() => setConfirmDeletePresets(selectedIdsList)}><Trash2 size={13} />프리셋 삭제 ({selected.size})</Button>
        </div>
      </div>
    </div>}
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />{notice && <p className="selection-notice" role="status">{notice}</p>}
    <div ref={grid} className={`asset-grid size-${tileSize} ${marquee ? 'marquee-active' : ''}`} tabIndex={0} aria-label="감정 프리셋 선택 영역" onPointerDown={startDrag} onDragStart={event => event.preventDefault()} onContextMenu={contextMenu} onKeyDown={keyDown} onClickCapture={event => { if (Date.now() < suppressClickUntil.current) { event.preventDefault(); event.stopPropagation(); } }} onClick={event => { if (event.target === event.currentTarget && Date.now() >= suppressClickUntil.current) updateSelection(new Set()); }}>
      {presets.map(preset => {
        const asset = preset.resultAssetId ? assetMap.get(preset.resultAssetId) : undefined;
        const isNewImage = Boolean(asset && unseenAssetIds?.has(asset.id));
        const job = activeJobByPresetId.get(preset.id);
        const activeCompanionCount = preset.detachCharacterDesign ? 0 : (project.companionCharacters ?? []).filter(c => (preset.characters ?? []).find(s => s.companionId === c.id)?.enabled !== false).length;
        const presetOnlyCount = (preset.characters ?? []).filter(s => !s.companionId && s.enabled !== false).length;
        const presetCharCount = Math.min(6, 1 + activeCompanionCount + presetOnlyCount);
        const isOutdated = Boolean(asset && isOutdatedAsset(asset, project, preset));
        return <AssetTile
          key={preset.id}
          preset={preset}
          slotIndex={presetIndexMap.get(preset.id) ?? 0}
          projectName={project.name}
          hasCharacterTags={hasCharacterTags}
          defaultCharCount={defaultCharCount}
          presetCharCount={presetCharCount}
          asset={asset}
          isInspected={inspectedId === preset.id}
          isMultiSelected={selected.has(preset.id)}
          isNewImage={isNewImage}
          isOutdated={isOutdated}
          jobStatus={job?.status}
          paused={paused}
          onTileInspect={handleTileInspect}
          onTileHistory={handleTileHistory}
          onTileZoom={handleTileZoom}
          onTileToggleSelect={handleTileToggleSelect}
        />;
      })}
      {marquee && <div className="asset-marquee" style={{ left: marquee.x, top: marquee.y, width: marquee.width, height: marquee.height }} aria-hidden="true" />}
    </div>
    {menu && <AssetQuickMenu menu={menu} onClose={() => setMenu(null)} onEscape={() => grid.current?.focus({ preventScroll: true })}>
      <div className="quick-menu-title">프리셋 {menu.presetIds.length}개 · 이미지 {menu.assetIds.length}개</div>
      {menu.presetIds.length === 1 && menu.assetIds.length === 1 && <button role="menuitem" onClick={() => { setLightboxPresetId(menu.presetIds[0]!); setMenu(null); }}><ZoomIn size={16} />이미지 크게 보기</button>}
      {menu.presetIds.length === 1 && <button role="menuitem" onClick={() => { setHistoryPresetId(menu.presetIds[0]!); setMenu(null); }}><History size={16} />이전 이미지 기록 보기</button>}
      <button role="menuitem" disabled={task.busy || !menu.assetIds.length} onClick={() => void addToReferences(menu.assetIds)}><ImagePlus size={16} />{menu.assetIds.length > 1 ? `선택 이미지 ${menu.assetIds.length}개를 레퍼런스에 추가` : '이 이미지를 레퍼런스에 추가'}</button>
      <button role="menuitem" disabled={task.busy || !generatable(menu.presetIds)} onClick={() => void generate(menu.presetIds)}><Play size={16} />선택 프리셋 생성·재생성</button>
      <button role="menuitem" disabled={!menu.presetIds.length} onClick={() => { const ids = [...menu.presetIds]; setMenu(null); onOpenInpaint(ids); }}><Layers size={16} />인페인트 마스크 적용 ({menu.presetIds.length}개)</button>
      {menu.presetIds.length > 0 && !generatable(menu.presetIds) && <p className="quick-menu-hint">외형·감정 태그가 있고 활성화된 프리셋만 생성할 수 있어요.</p>}
      <button role="menuitem" disabled={menu.presetIds.length !== 1} onClick={() => { onInspect(menu.presetIds[0]!); setMenu(null); }}><SlidersHorizontal size={16} />프리셋 편집</button>
      <button role="menuitem" disabled={menu.presetIds.length !== 1 || menu.assetIds.length !== 1} onClick={() => editImage(menu.assetIds[0]!)}><Paintbrush size={16} />이미지 편집</button>
      {menu.presetIds.length === 1 && menu.assetIds.length === 1 && <a role="menuitem" href={assetMap.get(menu.assetIds[0]!)?.url} target="_blank" rel="noreferrer" onClick={() => setMenu(null)}><ExternalLink size={16} />원본 열기</a>}
      <button role="menuitem" disabled={!menu.assetIds.length} onClick={() => exportImages(menu.assetIds)}><ArrowDownToLine size={16} />선택 이미지 WebP 내보내기</button>
      <div className="quick-menu-rule" />
      <button role="menuitem" onClick={() => { updateSelection(new Set(displayedIds)); setMenu(null); }}><ListChecks size={16} />현재 목록 전체 선택</button>
      <button role="menuitem" disabled={!menu.presetIds.length} onClick={() => { updateSelection(new Set()); setMenu(null); }}><X size={16} />선택 해제</button>
      <div className="quick-menu-rule" />
      <button role="menuitem" className="danger" disabled={task.busy || !menu.assetIds.length} onClick={() => void removeImages(menu.assetIds)}><Trash2 size={16} />이미지 {menu.assetIds.length}개 삭제 <kbd>Del</kbd></button>
      <p className="quick-menu-hint">이미지만 삭제하고 감정 프리셋은 유지해요.</p>
      <button role="menuitem" className="danger" disabled={task.busy || !menu.presetIds.length} onClick={() => { const ids = [...menu.presetIds]; setMenu(null); setConfirmDeletePresets(ids); }}><Trash2 size={16} />프리셋 슬롯 {menu.presetIds.length}개 삭제</button>
    </AssetQuickMenu>}
    {confirmDeletePresets && <Dialog title="프리셋 슬롯 삭제" subtitle={`선택한 프리셋 ${confirmDeletePresets.length}개의 슬롯과 프롬프트를 삭제할까요?`} onClose={() => setConfirmDeletePresets(null)} footer={<><Button onClick={() => setConfirmDeletePresets(null)}>취소</Button><Button variant="danger" busy={task.busy} onClick={() => void removePresets(confirmDeletePresets)}><Trash2 size={15} />프리셋 {confirmDeletePresets.length}개 삭제</Button></>}>
      <p className="field-hint">삭제 직전 상태는 자동으로 롤백 스냅샷에 저장되므로, 실수해도 상단 ‘롤백’ 버튼에서 언제든 복원할 수 있어요.</p>
    </Dialog>}
    {historyPresetId && presetById.has(historyPresetId) && (
      <HistoryModal
        project={project}
        preset={presetById.get(historyPresetId)!}
        assets={allAssets}
        onClose={() => setHistoryPresetId(null)}
        onEdit={onEdit}
        refresh={refresh}
      />
    )}
    {lightboxPresetId && (() => {
      const lp = presetById.get(lightboxPresetId);
      const la = lp?.resultAssetId ? assetMap.get(lp.resultAssetId) : undefined;
      return lp && la ? (
        <LightboxModal
          project={project}
          preset={lp}
          asset={la}
          onClose={() => setLightboxPresetId(null)}
          onOpenHistory={() => setHistoryPresetId(lp.id)}
        />
      ) : null;
    })()}
  </div>;
});

function AssetQuickMenu({ menu, children, onClose, onEscape }: { menu: QuickMenu; children: ReactNode; onClose: () => void; onEscape: () => void }) {
  const element = useRef<HTMLDivElement>(null); const [position, setPosition] = useState({ x: menu.x, y: menu.y });
  useLayoutEffect(() => { const box = element.current!.getBoundingClientRect(); setPosition({ x: Math.max(8, Math.min(menu.x, window.innerWidth - box.width - 8)), y: Math.max(8, Math.min(menu.y, window.innerHeight - box.height - 8)) }); element.current?.querySelector<HTMLElement>('[role=menuitem]:not(:disabled)')?.focus({ preventScroll: true }); }, [menu]);
  useEffect(() => {
    const closeOutside = (event: globalThis.PointerEvent) => { if (!element.current?.contains(event.target as Node)) onClose(); };
    const closeScroll = (event: Event) => { if (!element.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener('pointerdown', closeOutside); window.addEventListener('resize', onClose); document.addEventListener('scroll', closeScroll, true);
    return () => { document.removeEventListener('pointerdown', closeOutside); window.removeEventListener('resize', onClose); document.removeEventListener('scroll', closeScroll, true); };
  }, [onClose]);
  return createPortal(<div ref={element} role="menu" aria-label="에셋 빠른 도구" className="asset-quick-menu" style={{ left: position.x, top: position.y }} onContextMenu={event => event.preventDefault()} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(); onEscape(); }
    else if (event.key === 'Tab') onClose();
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault(); const items = [...element.current!.querySelectorAll<HTMLElement>('[role=menuitem]:not(:disabled)')]; const current = items.indexOf(document.activeElement as HTMLElement);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; items[next]?.focus();
    }
  }}>{children}</div>, document.body);
}
