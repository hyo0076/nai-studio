import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, ArrowDownToLine, BellOff, BookOpen, Bot, ChevronDown, ChevronRight, ExternalLink, FolderInput, FolderPlus, ImageOff, Images, Layers2, ListOrdered, LoaderCircle, Menu, MoreHorizontal, Palette, PanelRightClose, PanelRightOpen, Pause, Play, Plus, RotateCcw, Search, SlidersHorizontal, Sparkles, Trash2, Trophy, X } from 'lucide-react';
import type { Asset, Job, Preset, Project, ProjectFolder, StudioState, UpdateCheckResult } from '../shared/types';
import { detectStyleMismatch, type StyleMismatchReport } from '../shared/style-signature';
import { api, errorMessage } from './api';
import { Button, Dialog, EmptyState, ErrorNotice, Field, IconButton, useTask } from './components';
import { ExportDialog, ImportDialog, jobLabels, NewProjectDialog, QueueDialog } from './StudioDialogs';
import { Inspector } from './Inspector';
import { AssetBoard } from './AssetBoard';
import { matchesPresetSearch } from './presetSearch';
import { ProjectContextMenu, type ProjectMenuPosition } from './ProjectContextMenu';
import { FolderSidebar } from './FolderSidebar';
import { FolderDialog, MoveProjectDialog } from './FolderDialogs';
import { isSkipReferenceAnlasConfirm, ReferenceAnlasConfirmDialog, ReferenceDialog, setSkipReferenceAnlasConfirm } from './ReferenceDialog';
import type { RollbackTab } from './RollbackDialog';
import { applyThemeToDocument, getInitialTheme, type ThemeId } from './ThemePicker';

const SettingsDialog = lazy(() => import('./SettingsDialog').then(m => ({ default: m.SettingsDialog })));
const AgentDialog = lazy(() => import('./AgentDialog').then(m => ({ default: m.AgentDialog })));
const ImageEditor = lazy(() => import('./ImageEditor').then(m => ({ default: m.ImageEditor })));
const ReviewWorldcupModal = lazy(() => import('./ReviewWorldcupModal').then(m => ({ default: m.ReviewWorldcupModal })));
const RollbackDialog = lazy(() => import('./RollbackDialog').then(m => ({ default: m.RollbackDialog })));
const ChangelogDialog = lazy(() => import('./ChangelogDialog').then(m => ({ default: m.ChangelogDialog })));
const InpaintBatchDialog = lazy(() => import('./InpaintBatchDialog').then(m => ({ default: m.InpaintBatchDialog })));

type Modal = 'new-project' | 'import' | 'export' | 'settings' | 'modules' | 'llm' | 'accounts' | 'integration' | 'queue' | 'new-preset' | 'worldcup' | 'references' | 'rollback' | 'agent' | null;
export type GeneratePayload = { projectIds?: string[]; presetIds?: string[]; force?: boolean };
export type RequestGenerateFn = (payload: GeneratePayload, onQueued?: (result: { queued: number; batchId: string | null }) => void) => Promise<void>;
const EMPTY_FOLDERS: ProjectFolder[] = [];
const isPreparedPreset = (item: Project, slot: Preset) => Boolean(slot.enabled && !slot.resultAssetId && !slot.suppressed && slot.prompt.trim() && (slot.detachCharacterDesign || item.characterTags.trim()));
const prepared = (item: Project) => item.presets.filter(slot => isPreparedPreset(item, slot));

export function App() {
  const [state, setState] = useState<StudioState | null>(null); const [connectionError, setConnectionError] = useState<string | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string>(() => localStorage.getItem('nai-studio-project') || '');
  const [selectedFolderId, setSelectedFolderId] = useState<string | null | undefined>(() => { const saved = localStorage.getItem('nai-studio-folder'); return saved === null ? undefined : saved === 'unfiled' ? null : saved; });
  const [folderEditor, setFolderEditor] = useState<ProjectFolder | 'new' | null>(null);
  const [movingProject, setMovingProject] = useState<{ project: Project; wasSelected: boolean } | null>(null);
  const [exportFolder, setExportFolder] = useState(false);
  const [selectedPresetId, setSelectedPresetId] = useState<string>(''); const [selectedAssets, setSelectedAssets] = useState<Set<string>>(new Set());
  const [selectedPresetIds, setSelectedPresetIds] = useState<string[]>([]);
  const [syncedPresetIds, setSyncedPresetIds] = useState<string[] | null>(null);
  const [tileSize, setTileSize] = useState<'sm' | 'md' | 'lg'>(() => { const saved = localStorage.getItem('nai-studio-tile-size'); return saved === 'sm' || saved === 'lg' ? saved : 'md'; });
  const [theme, setTheme] = useState<ThemeId>(getInitialTheme);
  useEffect(() => { applyThemeToDocument(theme); }, [theme]);
  const [updateAlert, setUpdateAlert] = useState<(UpdateCheckResult & { zipAssetUrl?: string | null }) | null>(null);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [updateDone, setUpdateDone] = useState<{ version: string; notes: string | null; releaseUrl?: string | null } | null>(null);
  const [appVersion, setAppVersion] = useState<string>('');
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [changelogJustUpdated, setChangelogJustUpdated] = useState(false);
  const [pendingChangelog, setPendingChangelog] = useState<{ version: string; notes: string | null; releaseUrl?: string | null; applied?: boolean } | null>(null);
  const [modal, setModal] = useState<Modal>(null); const [editingAsset, setEditingAsset] = useState<Asset | null>(null);
  const [pendingGenerate, setPendingGenerate] = useState<{ payload: GeneratePayload; activeRefCount: number; onQueued?: (result: { queued: number; batchId: string | null }) => void } | null>(null);
  const [pendingStyleMismatch, setPendingStyleMismatch] = useState<{ report: StyleMismatchReport; payload: GeneratePayload; onQueued?: (result: { queued: number; batchId: string | null }) => void } | null>(null);
  const dismissedStyleMismatchesRef = useRef<Set<string>>(new Set());
  const [dontAskStyleMismatch, setDontAskStyleMismatch] = useState(false);
  const [projectMenu, setProjectMenu] = useState<ProjectMenuPosition | null>(null);
  const [confirmDeleteProject, setConfirmDeleteProject] = useState<Project | null>(null);
  const [inpaintTargetPresetIds, setInpaintTargetPresetIds] = useState<string[] | null>(null);
  const [deletedUndoToast, setDeletedUndoToast] = useState<{ trashId: string; name: string } | null>(null);
  useEffect(() => {
    if (!deletedUndoToast) return;
    const timer = window.setTimeout(() => setDeletedUndoToast(null), 15_000);
    return () => window.clearTimeout(timer);
  }, [deletedUndoToast]);
  const [search, setSearch] = useState(''); const [filter, setFilter] = useState<'all' | 'ready' | 'empty' | 'new'>('all');
  const [sidebarOpen, setSidebarOpen] = useState(false); const [inspectorOpen, setInspectorOpen] = useState(() => window.matchMedia('(min-width: 80rem)').matches);
  const [inspectorWidth, setInspectorWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('nai-studio-inspector-width'));
      if (Number.isFinite(saved) && saved >= 300 && saved <= 960) return Math.round(saved);
    } catch { /* ignore */ }
    return 360;
  });
  useEffect(() => {
    try { localStorage.setItem('nai-studio-inspector-width', String(inspectorWidth)); } catch { /* ignore */ }
  }, [inspectorWidth]);
  const stateVersionRef = useRef('');
  const refresh = useCallback(async () => {
    const verParam = stateVersionRef.current ? `?since=${encodeURIComponent(stateVersionRef.current)}` : '';
    const response = await fetch(`/api/state${verParam}`);
    if (!response.ok) throw new Error(`요청을 완료하지 못했어요. (${response.status})`);
    if (response.status !== 204) {
      stateVersionRef.current = response.headers.get('x-studio-state-version') || '';
      setState(await response.json() as StudioState);
    }
    setConnectionError(null);
  }, []);
  useEffect(() => {
    let disposed = false; let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const url = stateVersionRef.current ? `/api/state?since=${encodeURIComponent(stateVersionRef.current)}` : '/api/state';
        const response = await fetch(url);
        if (!response.ok) throw new Error(`요청을 완료하지 못했어요. (${response.status})`);
        if (response.status !== 204) {
          const ver = response.headers.get('x-studio-state-version') || '';
          const next = await response.json() as StudioState;
          if (!disposed) { stateVersionRef.current = ver; setState(next); setConnectionError(null); }
        } else if (!disposed) {
          setConnectionError(null);
        }
      } catch (error) { if (!disposed) setConnectionError(errorMessage(error)); }
      finally { if (!disposed) timer = setTimeout(poll, 2000); }
    };
    void poll(); return () => { disposed = true; clearTimeout(timer); };
  }, []);
  useEffect(() => {
    if (!state) return;
    if (selectedFolderId === undefined) {
      const selected = state.projects.find(item => item.id === selectedProjectId) ?? state.projects[0];
      setSelectedFolderId(selected ? selected.folderId ?? null : state.folders?.[0]?.id ?? null);
      return;
    }
    if (selectedFolderId !== null && !(state.folders ?? []).some(folder => folder.id === selectedFolderId)) { setSelectedFolderId(null); return; }
    const scoped = state.projects.filter(item => (item.folderId ?? null) === selectedFolderId);
    if (!scoped.some(item => item.id === selectedProjectId)) setSelectedProjectId(scoped[0]?.id ?? '');
  }, [state, selectedProjectId, selectedFolderId]);
  useEffect(() => { if (selectedFolderId !== undefined) localStorage.setItem('nai-studio-folder', selectedFolderId ?? 'unfiled'); }, [selectedFolderId]);
  useEffect(() => {
    void api<{ version?: string }>('/api/health').then(info => {
      const ver = info.version?.trim() || '';
      if (!ver) return;
      setAppVersion(ver);
      try {
        const lastSeen = localStorage.getItem('nai-studio-last-seen-version');
        if (lastSeen !== ver) {
          setChangelogJustUpdated(true);
          setPendingChangelog(null);
          setChangelogOpen(true);
        }
      } catch { /* ignore storage errors */ }
    }).catch(() => {});
    void api<UpdateCheckResult & { zipAssetUrl?: string | null }>('/api/update-check').then(info => { if (info.updateAvailable) setUpdateAlert(info); }).catch(() => {});
  }, []);
  useEffect(() => { localStorage.setItem('nai-studio-tile-size', tileSize); }, [tileSize]);
  useEffect(() => { if (selectedProjectId) localStorage.setItem('nai-studio-project', selectedProjectId); setSelectedPresetId(''); setSelectedAssets(new Set()); setSelectedPresetIds([]); setSyncedPresetIds(null); }, [selectedProjectId]);
  const project = state?.projects.find(item => item.id === selectedProjectId && (selectedFolderId === undefined || (item.folderId ?? null) === selectedFolderId));
  const [rollbackTab, setRollbackTab] = useState<RollbackTab>('character');
  const [confirmClearPresets, setConfirmClearPresets] = useState(false);
  const [confirmClearImages, setConfirmClearImages] = useState(false);
  const [presetSearch, setPresetSearch] = useState('');
  const [mobileSearchOpen, setMobileSearchOpen] = useState(false);
  const [openPopover, setOpenPopover] = useState<'toolbar-more' | 'bottom-export' | 'bottom-generate' | null>(null);
  const presetSearchRef = useRef<HTMLInputElement>(null);
  useEffect(() => { setConfirmClearPresets(false); setConfirmClearImages(false); setOpenPopover(null); }, [selectedProjectId]);
  useEffect(() => {
    if (!openPopover) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target as HTMLElement | null)?.closest('[data-studio-popover]')) {
        setOpenPopover(null);
        setConfirmClearPresets(false);
        setConfirmClearImages(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenPopover(null);
        setConfirmClearPresets(false);
        setConfirmClearImages(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [openPopover]);
  const stateRef = useRef<StudioState | null>(null);
  stateRef.current = state;
  const openRollback = useCallback((tab: RollbackTab) => { setRollbackTab(tab); setModal('rollback'); }, []);
  const preparedCount = useMemo(() => (project ? prepared(project).length : 0), [project]);
  const activeRefCount = useMemo(() => project?.references.filter(r => r.enabled).length ?? 0, [project]);
  const folderProjects = useMemo(
    () => state?.projects.filter(item => (item.folderId ?? null) === selectedFolderId) ?? [],
    [state?.projects, selectedFolderId],
  );
  const folderName = useMemo(
    () => (selectedFolderId ? state?.folders?.find(folder => folder.id === selectedFolderId)?.name ?? '폴더' : '미분류'),
    [selectedFolderId, state?.folders],
  );
  const { allPreparedCount, folderHasAssets } = useMemo(() => {
    let prep = 0;
    let hasAssets = false;
    for (const item of folderProjects) {
      for (const slot of item.presets) {
        if (slot.resultAssetId) hasAssets = true;
        else if (isPreparedPreset(item, slot)) prep++;
      }
    }
    return { allPreparedCount: prep, folderHasAssets: hasAssets };
  }, [folderProjects]);
  useEffect(() => { if (project && !project.presets.some(preset => preset.id === selectedPresetId)) setSelectedPresetId(project.presets[0]?.id || ''); }, [project, selectedPresetId]);
  const preset = useMemo(() => project?.presets.find(item => item.id === selectedPresetId), [project, selectedPresetId]);
  const assetMap = useMemo(() => new Map(state?.assets.map(asset => [asset.id, asset]) || []), [state?.assets]);
  const [seenAssetIds, setSeenAssetIds] = useState<Set<string> | null>(() => {
    try {
      const raw = localStorage.getItem('nai-studio-seen-assets');
      if (raw === null) return null;
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? new Set(parsed.filter((v): v is string => typeof v === 'string')) : null;
    } catch { return null; }
  });
  const seenSyncedRef = useRef(false);
  useEffect(() => {
    if (!state) return;
    if (Array.isArray(state.seenAssetIds)) {
      seenSyncedRef.current = true;
      setSeenAssetIds(prev => {
        const merged = new Set<string>(state.seenAssetIds ?? []);
        if (prev) for (const id of prev) merged.add(id);
        if (prev && merged.size === prev.size) return prev;
        try { localStorage.setItem('nai-studio-seen-assets', JSON.stringify([...merged])); } catch { /* ignore quota */ }
        return merged;
      });
      return;
    }
    if (seenSyncedRef.current) return;
    seenSyncedRef.current = true;
    const initial = new Set<string>(seenAssetIds ?? []);
    if (seenAssetIds === null) {
      for (const p of state.projects) {
        for (const s of p.presets) if (s.resultAssetId) initial.add(s.resultAssetId);
      }
      setSeenAssetIds(initial);
      try { localStorage.setItem('nai-studio-seen-assets', JSON.stringify([...initial])); } catch { /* ignore quota */ }
    }
    void api('/api/seen-assets', 'POST', { assetIds: [...initial], replace: true }).catch(() => {});
  }, [state, seenAssetIds]);
  const markAssetSeen = useCallback((assetId: string) => {
    if (!assetId) return;
    setSeenAssetIds(prev => {
      const base = prev ?? new Set<string>();
      if (base.has(assetId)) return prev;
      const next = new Set(base);
      next.add(assetId);
      try { localStorage.setItem('nai-studio-seen-assets', JSON.stringify([...next])); } catch { /* ignore quota */ }
      return next;
    });
    void api('/api/seen-assets', 'POST', { assetIds: [assetId] }).catch(() => {});
  }, []);
  const unseenAssetIds = useMemo(() => {
    const set = new Set<string>();
    if (!state || seenAssetIds === null) return set;
    for (const p of state.projects) {
      for (const s of p.presets) {
        if (s.resultAssetId && assetMap.has(s.resultAssetId) && !seenAssetIds.has(s.resultAssetId)) {
          set.add(s.resultAssetId);
        }
      }
    }
    return set;
  }, [state, assetMap, seenAssetIds]);
  const unseenProjectIds = useMemo(() => {
    const set = new Set<string>();
    if (!state || !unseenAssetIds.size) return set;
    for (const p of state.projects) {
      if (p.presets.some(s => s.resultAssetId && unseenAssetIds.has(s.resultAssetId))) set.add(p.id);
    }
    return set;
  }, [state, unseenAssetIds]);
  const [pinnedNewPresetIds, setPinnedNewPresetIds] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    setPinnedNewPresetIds(new Set());
  }, [selectedProjectId, filter]);
  useEffect(() => {
    if (filter !== 'new' || !project) return;
    const incoming = project.presets.filter(item => item.resultAssetId && unseenAssetIds.has(item.resultAssetId)).map(item => item.id);
    if (!incoming.length) return;
    setPinnedNewPresetIds(prev => {
      if (incoming.every(id => prev.has(id))) return prev;
      const next = new Set(prev);
      for (const id of incoming) next.add(id);
      return next;
    });
  }, [filter, project, unseenAssetIds]);
  const markAllAssetsSeen = useCallback(() => {
    setPinnedNewPresetIds(new Set());
    if (!unseenAssetIds.size) return;
    const ids = [...unseenAssetIds];
    setSeenAssetIds(prev => {
      const next = new Set(prev ?? []);
      for (const id of ids) next.add(id);
      try { localStorage.setItem('nai-studio-seen-assets', JSON.stringify([...next])); } catch { /* ignore quota */ }
      return next;
    });
    void api('/api/seen-assets', 'POST', { assetIds: ids }).catch(() => {});
  }, [unseenAssetIds]);
  const task = useTask(refresh);
  const taskRunRef = useRef(task.run);
  taskRunRef.current = task.run;
  const { activeJobs, runningJob, activeJobProjectIds } = useMemo(() => {
    const active: Job[] = [];
    const projIds = new Set<string>();
    let running: Job | undefined;
    for (const job of state?.jobs ?? []) {
      if (job.status === 'queued' || job.status === 'running' || job.status === 'waiting') {
        active.push(job);
        projIds.add(job.projectId);
        if (!running && job.status === 'running') running = job;
      }
    }
    return { activeJobs: active, runningJob: running ?? active[0], activeJobProjectIds: projIds };
  }, [state?.jobs]);
  const activeJobByPresetId = useMemo(() => {
    const map = new Map<string, Job>();
    if (!project) return map;
    for (const job of activeJobs) {
      if (job.projectId !== project.id) continue;
      const prev = map.get(job.presetId);
      if (!prev || (prev.status !== 'running' && job.status === 'running')) map.set(job.presetId, job);
    }
    return map;
  }, [activeJobs, project?.id]);
  const connectedAccount = useMemo(() => state?.accounts.find(account => account.id === state.activeAccountId), [state?.accounts, state?.activeAccountId]);
  const readyCount = useMemo(() => project?.presets.filter(item => item.resultAssetId && assetMap.has(item.resultAssetId)).length || 0, [project, assetMap]);
  const projectImageCount = useMemo(() => {
    if (!project || !state?.assets) return 0;
    let count = 0;
    for (const a of state.assets) {
      if (a.projectId === project.id && a.kind !== 'reference') count++;
    }
    return count;
  }, [project?.id, state?.assets]);
  const newCount = useMemo(() => project?.presets.filter(item => item.resultAssetId && unseenAssetIds.has(item.resultAssetId)).length || 0, [project, unseenAssetIds]);
  const trimmedPresetSearch = presetSearch.trim();
  const { displayedPresets, searchAllTabMatchCount } = useMemo(() => {
    if (!project) return { displayedPresets: [] as Project['presets'], searchAllTabMatchCount: 0 };
    const matchesTab = (item: Project['presets'][number]) =>
      filter === 'all'
      || (filter === 'ready'
        ? !!item.resultAssetId
        : filter === 'empty'
          ? !item.resultAssetId
          : Boolean(item.resultAssetId && (unseenAssetIds.has(item.resultAssetId) || pinnedNewPresetIds.has(item.id))));
    const list: Project['presets'] = [];
    let allTabCount = 0;
    for (let i = 0; i < project.presets.length; i++) {
      const item = project.presets[i]!;
      const searchOk = !trimmedPresetSearch || matchesPresetSearch(item, i, trimmedPresetSearch);
      if (searchOk) {
        allTabCount++;
        if (matchesTab(item)) list.push(item);
      }
    }
    return { displayedPresets: list, searchAllTabMatchCount: allTabCount };
  }, [project, filter, trimmedPresetSearch, unseenAssetIds, pinnedNewPresetIds]);
  const menuProject = useMemo(() => state?.projects.find(item => item.id === projectMenu?.projectId), [state?.projects, projectMenu?.projectId]);
  const chooseProject = useCallback((id: string, folderId?: string | null) => {
    const next = stateRef.current?.projects.find(item => item.id === id);
    setSelectedFolderId(folderId === undefined ? next?.folderId ?? null : folderId);
    setSelectedProjectId(id);
    setSidebarOpen(false);
    setProjectMenu(null);
  }, []);
  const chooseFolder = useCallback((id: string | null) => {
    setSelectedFolderId(id);
    setSelectedProjectId(stateRef.current?.projects.find(item => (item.folderId ?? null) === id)?.id ?? '');
    setProjectMenu(null);
  }, []);
  const openExport = useCallback((folder = false) => { setExportFolder(folder); setModal('export'); }, []);
  const handleInspectPreset = useCallback((id: string) => { setSelectedPresetId(id); setInspectorOpen(true); }, []);
  const handleEditAsset = useCallback((asset: Asset) => { setEditingAsset(asset); }, []);
  const handleExportSelectedAssets = useCallback((ids: string[]) => { setSelectedAssets(new Set(ids)); setExportFolder(false); setModal('export'); }, []);
  const handleAssetSelectionChange = useCallback((ids: string[]) => { setSelectedAssets(new Set(ids)); }, []);
  const handleOpenInpaint = useCallback((ids: string[]) => { setInpaintTargetPresetIds(ids); }, []);
  const handleOpenReferences = useCallback(() => { setModal('references'); }, []);
  const handleResetInspectorWidth = useCallback(() => { setInspectorWidth(360); }, []);
  const handlePresetDeleted = useCallback(() => { setSelectedPresetId(''); }, []);
  const handleCloseInspector = useCallback(() => { setInspectorOpen(false); }, []);
  const requestDeleteProject = (id: string) => {
    setProjectMenu(null);
    const target = state?.projects.find(item => item.id === id) ?? null;
    if (target) setConfirmDeleteProject(target);
  };
  const confirmAndDeleteProject = (target: Project) => {
    void task.run(async () => {
      const res = await api<{ ok: true; trashId: string; projectId: string; name: string }>(`/api/projects/${target.id}`, 'DELETE');
      setConfirmDeleteProject(null);
      setSelectedProjectId(current => current === target.id ? '' : current);
      setDeletedUndoToast({ trashId: res.trashId, name: res.name });
    });
  };
  const restoreFromUndoToast = () => {
    if (!deletedUndoToast) return;
    const target = deletedUndoToast;
    void task.run(async () => {
      const restored = await api<Project>(`/api/trash/projects/${target.trashId}/restore`, 'POST', {});
      setDeletedUndoToast(null);
      chooseProject(restored.id, restored.folderId ?? null);
    });
  };
  const trashedCount = state?.trashedProjectCount ?? 0;
  const proceedAfterStyleCheck = useCallback(async (payload: GeneratePayload, onQueued?: (result: { queued: number; batchId: string | null }) => void) => {
    const currentState = stateRef.current;
    if (!currentState) return;
    const targets = payload.projectIds ? currentState.projects.filter(p => payload.projectIds!.includes(p.id)) : currentState.projects;
    const refsCount = targets.reduce((sum, p) => {
      const enabledRefs = p.references.filter(r => r.enabled).length;
      if (!enabledRefs) return sum;
      const effModel = (p.stylePresetId ? currentState.styles.find(s => s.id === p.stylePresetId)?.generation?.model : undefined) ?? currentState.settings.model;
      const targetPresets = payload.presetIds ? p.presets.filter(s => payload.presetIds!.includes(s.id)) : p.presets.filter(s => s.enabled);
      const allV5Inpaint = effModel === 'v5-full' && targetPresets.length > 0 && targetPresets.every(s => s.inpaint?.enabled);
      return sum + (allV5Inpaint ? 0 : enabledRefs);
    }, 0);
    if (refsCount > 0 && !isSkipReferenceAnlasConfirm()) {
      setPendingGenerate({ payload, activeRefCount: refsCount, onQueued });
      return;
    }
    await taskRunRef.current(async () => {
      const result = await api<{ queued: number; batchId: string | null }>('/api/generate', 'POST', { ...payload, ...(refsCount > 0 ? { confirmReferenceAnlas: true } : {}) });
      onQueued?.(result);
    });
  }, []);
  const requestGenerate: RequestGenerateFn = useCallback(async (payload, onQueued) => {
    const currentState = stateRef.current;
    if (!currentState) return;
    const targets = payload.projectIds ? currentState.projects.filter(p => payload.projectIds!.includes(p.id)) : currentState.projects;
    const currentAssetMap = new Map(currentState.assets.map(a => [a.id, a]));
    const mismatch = detectStyleMismatch({
      targets,
      allProjects: currentState.projects,
      folders: currentState.folders ?? [],
      assetMap: currentAssetMap,
      styles: currentState.styles,
      globalSettings: currentState.settings,
      dismissedKeys: dismissedStyleMismatchesRef.current,
    });
    if (mismatch) {
      setDontAskStyleMismatch(false);
      setPendingStyleMismatch({ report: mismatch, payload, onQueued });
      return;
    }
    await proceedAfterStyleCheck(payload, onQueued);
  }, [proceedAfterStyleCheck]);
  const generate = (all = false) => {
    const projects = (all ? folderProjects : [project!]).filter(item => item && prepared(item).length);
    if (!projects.length) return;
    void requestGenerate({ projectIds: projects.map(item => item.id), presetIds: projects.flatMap(item => prepared(item).map(slot => slot.id)) });
  };
  if (!state) return <div className="boot-screen"><div className="brand"><span className="brand-mark"><Layers2 size={20} /></span><span>Nyoru <strong>STUDIO</strong></span></div><div className="boot-skeleton"><div /><div /><div /></div><p className="muted">작업실을 불러오는 중…</p><ErrorNotice message={connectionError} />{connectionError && <Button onClick={() => void task.run(refresh)}>다시 연결</Button>}</div>;
  return <div className={`studio ${inspectorOpen && project ? 'with-inspector' : ''}`} style={{ '--inspector-width': `${inspectorWidth}px` } as React.CSSProperties}>
    {sidebarOpen && <button className="sidebar-backdrop" aria-label="캐릭터 목록 닫기" onClick={() => setSidebarOpen(false)} />}
    <aside className={`sidebar ${sidebarOpen ? 'open' : ''}`}>
      <div className="brand"><span className="brand-mark"><Layers2 size={20} /></span><span>Nyoru <strong>STUDIO</strong></span><IconButton className="sidebar-close" label="목록 닫기" onClick={() => setSidebarOpen(false)}><X size={18} /></IconButton></div>
      <div className="sidebar-intro"><span>캐릭터 작업실 <span className="count">{state.projects.length}</span></span><IconButton label="폴더 만들기" onClick={() => setFolderEditor('new')}><FolderPlus size={17} /></IconButton></div>
      <div className="sidebar-search"><Search size={15} /><input aria-label="캐릭터 검색" value={search} onChange={event => setSearch(event.target.value)} placeholder="모든 폴더에서 찾기" /></div>
      <FolderSidebar projects={state.projects} folders={state.folders ?? EMPTY_FOLDERS} paused={state.paused} assetMap={assetMap} activeJobProjectIds={activeJobProjectIds} search={search} selectedFolderId={selectedFolderId} selectedProjectId={selectedProjectId} unseenProjectIds={unseenProjectIds} projectMenuProjectId={projectMenu?.projectId ?? null} onFolder={chooseFolder} onProject={chooseProject} onManage={setFolderEditor} onProjectMenu={setProjectMenu} />
      <div className="sidebar-footer-actions">
        <Button className="add-character" onClick={() => setModal('new-project')}><Plus size={15} />캐릭터 추가</Button>
        {trashedCount > 0 && (
          <button type="button" className="sidebar-trash-btn" onClick={() => openRollback('trash')} title={`휴지통에서 삭제된 캐릭터 ${trashedCount}명 복구`}>
            <Trash2 size={14} /><span className="count">{trashedCount}</span>
          </button>
        )}
      </div>
      <div className="sidebar-bottom"><button className="account-indicator" onClick={() => setModal('accounts')}><span className={`connection-dot ${connectedAccount?.status === 'ready' ? 'ready' : ''}`} /><span className="account-indicator-inline"><strong className="truncate">{connectedAccount?.name || '계정 연결'}</strong><small>{connectedAccount?.quota != null ? `무료 ${connectedAccount.quota}%` : 'API'}</small></span><ChevronRight size={13} /></button></div>
    </aside>
    <main className="main-workspace"><header className="topbar"><div className="topbar-left"><IconButton className="mobile-menu" label="캐릭터 목록 열기" onClick={() => setSidebarOpen(true)}><Menu size={20} /></IconButton></div><div className="topbar-actions"><button className="topbar-btn" aria-label="파일 가져오기" title="파일 가져오기" onClick={() => setModal('import')}><FolderInput size={15} /><span className="topbar-label">파일 가져오기</span></button><span className="topbar-divider" aria-hidden="true" /><button className={`topbar-btn ${unseenAssetIds.size > 0 ? 'has-alerts' : ''}`} disabled={unseenAssetIds.size === 0} aria-label={unseenAssetIds.size > 0 ? `알림 모두 끄기 (${unseenAssetIds.size}개)` : '알림 모두 끄기'} title="모든 새 이미지 알림 점을 한 번에 해제해요" onClick={markAllAssetsSeen}><BellOff size={15} /><span className="topbar-label">알림 모두 끄기</span>{unseenAssetIds.size > 0 && <span className="count">{unseenAssetIds.size}</span>}</button><button className={`topbar-btn ${activeRefCount > 0 ? 'has-refs' : ''}`} disabled={!project} aria-label="레퍼런스 관리 열기" title="레퍼런스 관리" onClick={() => setModal('references')}><Images size={15} /><span className="topbar-label">레퍼런스</span>{activeRefCount > 0 && <span className="count">{activeRefCount}</span>}</button><button className="topbar-btn agent-btn" aria-label="내장 AI 에이전트 열기" title="내장 AI 에이전트" onClick={() => setModal('agent')}><Bot size={15} /><span className="topbar-label">AI 에이전트</span></button><button className="topbar-btn" aria-label="가이드 모듈 열기" title="가이드 모듈" onClick={() => setModal('modules')}><BookOpen size={15} /><span className="topbar-label">모듈</span></button><button className="topbar-btn" aria-label="스튜디오 설정 열기" title="스튜디오 설정" onClick={() => setModal('settings')}><SlidersHorizontal size={15} /><span className="topbar-label">설정</span></button></div></header>
      <div className="workspace-scroll"><ErrorNotice message={connectionError} /><ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />
        {updateDone ? <div className="update-banner" role="status">
          <Sparkles size={16} />
          <span><strong>v{updateDone.version}</strong> 파일 업데이트가 완료되었어요! 내 캐릭터·이미지 데이터는 그대로 보존됩니다. 서버를 재시작(`Stop-Nyoru-Studio.cmd` → `Nyoru-Studio.cmd`)하면 완전 적용돼요.</span>
          <Button onClick={() => { setPendingChangelog({ version: updateDone.version, notes: updateDone.notes, releaseUrl: updateDone.releaseUrl, applied: true }); setChangelogJustUpdated(false); setChangelogOpen(true); }}>업데이트 내역 보기</Button>
        </div> : updateAlert?.updateAvailable && !updateDismissed && <div className="update-banner" role="status">
          <Sparkles size={16} />
          <span>새 업데이트 <strong>v{updateAlert.latestVersion}</strong>이 출시되었어요! (현재 v{updateAlert.currentVersion})</span>
          <Button onClick={() => { setPendingChangelog({ version: updateAlert.latestVersion || '', notes: updateAlert.releaseNotes, releaseUrl: updateAlert.releaseUrl, applied: false }); setChangelogJustUpdated(false); setChangelogOpen(true); }}>업데이트 내역</Button>
          {updateAlert.zipAssetUrl && <Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => { const res = await api<{ updatedTo: string; releaseNotes?: string | null; releaseUrl?: string | null }>('/api/update-apply', 'POST', {}); const doneInfo = { version: res.updatedTo, notes: res.releaseNotes ?? updateAlert.releaseNotes ?? null, releaseUrl: res.releaseUrl ?? updateAlert.releaseUrl ?? null }; setUpdateDone(doneInfo); setPendingChangelog({ ...doneInfo, applied: true }); setChangelogJustUpdated(false); setChangelogOpen(true); })}>지금 자동 업데이트</Button>}
          {updateAlert.releaseUrl && <a className="button" href={updateAlert.releaseUrl} target="_blank" rel="noreferrer"><ExternalLink size={14} />릴리즈 보기</a>}
          <IconButton label="알림 닫기" onClick={() => setUpdateDismissed(true)}><X size={15} /></IconButton>
        </div>}
        {project ? <>
          <div className="workspace-heading">
            <div className="workspace-title-row">
              <h1>{project.name}</h1>
              <div className="workspace-title-controls">
                <button
                  type="button"
                  className={`icon-button mobile-search-toggle ${mobileSearchOpen || trimmedPresetSearch ? 'active' : ''}`}
                  aria-label={mobileSearchOpen ? '프리셋 검색 닫기' : '프리셋 검색 열기'}
                  aria-expanded={mobileSearchOpen || Boolean(trimmedPresetSearch)}
                  title="프리셋 검색"
                  onClick={() => {
                    if (mobileSearchOpen && trimmedPresetSearch) {
                      setPresetSearch('');
                      setMobileSearchOpen(false);
                    } else {
                      const next = !mobileSearchOpen;
                      setMobileSearchOpen(next);
                      if (next) requestAnimationFrame(() => presetSearchRef.current?.focus());
                    }
                  }}
                >
                  <Search size={17} />
                </button>
                <IconButton
                  className="mobile-inspector-toggle"
                  label={inspectorOpen ? '편집 패널 닫기' : '편집 패널 열기'}
                  onClick={() => setInspectorOpen(value => !value)}
                >
                  {inspectorOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
                </IconButton>
              </div>
              <div className={`preset-search-box ${trimmedPresetSearch ? 'active' : ''} ${mobileSearchOpen || trimmedPresetSearch ? 'mobile-open' : ''}`}>
                <Search size={15} aria-hidden="true" />
                <input
                  ref={presetSearchRef}
                  type="text"
                  aria-label="프리셋 검색"
                  value={presetSearch}
                  onChange={event => setPresetSearch(event.target.value)}
                  onKeyDown={event => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      if (presetSearch) setPresetSearch('');
                      else setMobileSearchOpen(false);
                    }
                  }}
                  placeholder={`프리셋 검색 (${project.presets.length}개 · 이름, 키, 태그, 크기, #번호)`}
                />
                {trimmedPresetSearch && (
                  <>
                    <span className="preset-search-count">{displayedPresets.length}/{project.presets.length}</span>
                    <button
                      type="button"
                      className="preset-search-clear"
                      aria-label="프리셋 검색어 지우기"
                      onClick={() => { setPresetSearch(''); presetSearchRef.current?.focus(); }}
                    >
                      <X size={14} />
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>

          <div className="asset-toolbar">
            <div className="asset-view-tabs" role="tablist" aria-label="에셋 상태">
              {([['all', '전체', project.presets.length], ['ready', '완성', readyCount], ['empty', '미생성', project.presets.length - readyCount], ['new', '알림', newCount]] as const).map(([value, label, count]) => (
                <button role="tab" aria-selected={filter === value} className={filter === value ? 'active' : ''} onClick={() => setFilter(value)} key={value}>{label}<span>{count}</span></button>
              ))}
              <button type="button" className="asset-rollback-btn" onClick={() => openRollback('character')} title="이 캐릭터의 이전 디자인·프리셋으로 되돌리기"><RotateCcw size={14} /><span>롤백</span></button>
            </div>
            <div className="asset-toolbar-actions">
              <div className="size-switcher" role="group" aria-label="타일 크기">
                {([['sm', 'S'], ['md', 'M'], ['lg', 'L']] as const).map(([val, lbl]) => (
                  <button type="button" key={val} className={tileSize === val ? 'active' : ''} aria-pressed={tileSize === val} onClick={() => setTileSize(val)}>{lbl}</button>
                ))}
              </div>
              <Button variant="ghost" disabled={!readyCount} onClick={() => setModal('worldcup')} title="검수 월드컵"><Trophy size={15} /><span><span className="hide-xs">검수 </span>월드컵</span></Button>
              <Button variant="ghost" onClick={() => setModal('new-preset')} title="프리셋 추가"><Plus size={15} /><span><span className="hide-xs">프리셋 </span>추가</span></Button>
              {(project.presets.length > 0 || projectImageCount > 0) && (
                <div className="studio-popover-wrap toolbar-more-wrap" data-studio-popover>
                  <button
                    type="button"
                    className={`icon-button toolbar-more-btn ${openPopover === 'toolbar-more' ? 'active' : ''}`}
                    aria-label="캐릭터 일괄 정리 메뉴"
                    aria-haspopup="menu"
                    aria-expanded={openPopover === 'toolbar-more'}
                    title="프리셋·이미지 전체 삭제 등"
                    onClick={() => {
                      const next = openPopover === 'toolbar-more' ? null : 'toolbar-more';
                      setOpenPopover(next);
                      if (!next) { setConfirmClearPresets(false); setConfirmClearImages(false); }
                    }}
                  >
                    <MoreHorizontal size={17} />
                  </button>
                  {openPopover === 'toolbar-more' && (
                    <div className="studio-popover toolbar-more-menu" role="menu" aria-label="캐릭터 일괄 정리">
                      <div className="studio-popover-title">캐릭터 일괄 정리</div>
                      {project.presets.length > 0 && (!confirmClearPresets ? (
                        <button
                          type="button"
                          role="menuitem"
                          className="studio-popover-item danger"
                          disabled={task.busy}
                          onClick={() => { setConfirmClearImages(false); setConfirmClearPresets(true); }}
                        >
                          <Trash2 size={15} />
                          <span>프리셋 전체 삭제 ({project.presets.length}개)</span>
                        </button>
                      ) : (
                        <div className="studio-popover-confirm">
                          <Button
                            variant="danger"
                            busy={task.busy}
                            onClick={() => void task.run(async () => {
                              await api(`/api/projects/${project.id}/presets/delete`, 'POST', { all: true });
                              setConfirmClearPresets(false);
                              setOpenPopover(null);
                              setSelectedPresetId('');
                              setSelectedPresetIds([]);
                            })}
                          >
                            <Trash2 size={14} /><span>정말 {project.presets.length}개 전체 삭제</span>
                          </Button>
                          <IconButton label="전체 삭제 취소" onClick={() => setConfirmClearPresets(false)}><X size={15} /></IconButton>
                        </div>
                      ))}
                      {projectImageCount > 0 && (!confirmClearImages ? (
                        <button
                          type="button"
                          role="menuitem"
                          className="studio-popover-item danger"
                          disabled={task.busy}
                          title="이 캐릭터의 프리셋 이미지를 모두 삭제해요 (프리셋과 레퍼런스는 유지)"
                          onClick={() => { setConfirmClearPresets(false); setConfirmClearImages(true); }}
                        >
                          <ImageOff size={15} />
                          <span>이미지 전체 삭제 ({projectImageCount}장)</span>
                        </button>
                      ) : (
                        <div className="studio-popover-confirm">
                          <Button
                            variant="danger"
                            busy={task.busy}
                            onClick={() => void task.run(async () => {
                              await api(`/api/projects/${project.id}/assets/clear`, 'POST', {});
                              setConfirmClearImages(false);
                              setOpenPopover(null);
                              setSelectedAssets(new Set());
                            })}
                          >
                            <ImageOff size={14} /><span>정말 이미지 {projectImageCount}장 삭제</span>
                          </Button>
                          <IconButton label="이미지 전체 삭제 취소" onClick={() => setConfirmClearImages(false)}><X size={15} /></IconButton>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
              <IconButton className="desktop-inspector-toggle" label={inspectorOpen ? '편집 패널 닫기' : '편집 패널 열기'} onClick={() => setInspectorOpen(value => !value)}>{inspectorOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}</IconButton>
            </div>
          </div>
          {displayedPresets.length ? <AssetBoard key={project.id} project={project} presets={displayedPresets} allAssets={state.assets} assetMap={assetMap} activeJobByPresetId={activeJobByPresetId} paused={state.paused} inspectedId={selectedPresetId} inspectorOpen={inspectorOpen} tileSize={tileSize} unseenAssetIds={unseenAssetIds} onMarkAssetSeen={markAssetSeen} syncedPresetIds={syncedPresetIds} onPresetSelectionChange={setSelectedPresetIds} onRequestGenerate={requestGenerate} onOpenInpaint={handleOpenInpaint} refresh={refresh} onInspect={handleInspectPreset} onEdit={handleEditAsset} onExport={handleExportSelectedAssets} onAssetSelectionChange={handleAssetSelectionChange} /> : <EmptyState icon={trimmedPresetSearch ? <Search size={30} /> : <Images size={30} />} title={trimmedPresetSearch ? `‘${trimmedPresetSearch}’ 검색 결과가 없어요` : filter === 'ready' ? '완성된 에셋이 아직 없어요' : filter === 'empty' ? '모든 프리셋에 이미지가 있어요' : filter === 'new' ? '확인하지 않은 새 이미지가 없어요' : '감정 프리셋을 추가하세요'} action={trimmedPresetSearch ? <div className="button-row">{filter !== 'all' && searchAllTabMatchCount > 0 && <Button variant="primary" onClick={() => setFilter('all')}>전체 탭에서 보기 ({searchAllTabMatchCount}개)</Button>}<Button onClick={() => setPresetSearch('')}>검색어 지우기</Button></div> : <Button onClick={() => filter !== 'all' ? setFilter('all') : setModal('new-preset')}>{filter !== 'all' ? '전체 보기' : '프리셋 추가'}</Button>} />}
        </> : <div className="welcome folder-welcome"><div className="welcome-title"><span className="welcome-line" /><h1>{folderName}</h1><p>이 폴더에 아직 캐릭터가 없어요.<br />새 캐릭터를 만들거나 파일을 가져오세요.</p></div><div className="welcome-actions"><Button variant="primary" onClick={() => setModal('import')}><FolderInput size={17} />이 폴더로 가져오기</Button><Button onClick={() => setModal('new-project')}><Plus size={17} />캐릭터 만들기</Button></div></div>}
      </div>
      <footer className="workspace-bottom-bar">
        <div className="workspace-bottom-meta">
          {project ? (
            <span className="bottom-progress"><strong>{readyCount}</strong>/{project.presets.length}<span className="hide-xs"> 완성</span></span>
          ) : (
            <span className="bottom-progress truncate">{folderName} · {folderProjects.length}명</span>
          )}
          <button className={`queue-shortcut ${runningJob ? 'has-jobs' : ''}`} onClick={() => setModal('queue')} title="생성 대기열 보기">
            {state.paused ? <Pause size={14} /> : runningJob ? <LoaderCircle size={14} className="spin" /> : <ListOrdered size={14} />}
            <span className="hide-xxs">대기열</span>
            <span className="count">{activeJobs.length}</span>
          </button>
        </div>
        <div className="workspace-bottom-actions">
          <div className="studio-popover-wrap" data-studio-popover>
            <Button
              disabled={!readyCount && !folderHasAssets && folderProjects.length === 0}
              aria-haspopup="menu"
              aria-expanded={openPopover === 'bottom-export'}
              onClick={() => setOpenPopover(prev => prev === 'bottom-export' ? null : 'bottom-export')}
            >
              <ArrowDownToLine size={14} />
              <span>내보내기</span>
              <ChevronDown size={13} />
            </Button>
            {openPopover === 'bottom-export' && (
              <div className="studio-popover bottom-popover" role="menu" aria-label="내보내기 옵션">
                {project && (
                  <button
                    type="button"
                    role="menuitem"
                    className="studio-popover-item"
                    disabled={!readyCount}
                    onClick={() => { setOpenPopover(null); openExport(false); }}
                  >
                    <ArrowDownToLine size={15} />
                    <span>캐릭터 내보내기</span>
                    <small>{readyCount}장</small>
                  </button>
                )}
                <button
                  type="button"
                  role="menuitem"
                  className="studio-popover-item"
                  disabled={!folderHasAssets && folderProjects.length === 0}
                  onClick={() => { setOpenPopover(null); openExport(true); }}
                >
                  <ArrowDownToLine size={15} />
                  <span>폴더 내보내기</span>
                  <small>{folderProjects.length}명</small>
                </button>
              </div>
            )}
          </div>
          <div className="studio-popover-wrap" data-studio-popover>
            <div className="split-action-group">
              {project && selectedPresetIds.length > 0 ? (
                <Button
                  variant="primary"
                  className="split-main-btn"
                  busy={task.busy}
                  onClick={() => { setOpenPopover(null); void requestGenerate({ projectIds: [project.id], presetIds: selectedPresetIds, force: true }); }}
                >
                  <Play size={14} />
                  <span>선택<span className="hide-xs"> 재생성</span> ({selectedPresetIds.length})</span>
                </Button>
              ) : project ? (
                <Button
                  variant="primary"
                  className="split-main-btn"
                  busy={task.busy}
                  disabled={!preparedCount}
                  title="이 캐릭터의 작성된 미생성 프리셋 생성"
                  onClick={() => { setOpenPopover(null); generate(false); }}
                >
                  <Play size={14} />
                  <span><span className="hide-xs">프리셋 </span>생성{preparedCount > 0 ? ` (${preparedCount})` : ''}</span>
                </Button>
              ) : (
                <Button
                  variant="primary"
                  className="split-main-btn"
                  busy={task.busy}
                  disabled={!allPreparedCount}
                  title={`${folderName} 폴더의 작성된 프리셋만 생성`}
                  onClick={() => { setOpenPopover(null); generate(true); }}
                >
                  <Play size={14} />
                  <span>폴더 생성{allPreparedCount > 0 ? ` (${allPreparedCount})` : ''}</span>
                </Button>
              )}
              <button
                type="button"
                className={`button primary split-caret-btn ${allPreparedCount > 0 && !preparedCount && selectedPresetIds.length === 0 ? 'has-folder-pending' : ''}`}
                aria-label="생성 대상 선택 (현재 폴더 생성 등)"
                aria-haspopup="menu"
                aria-expanded={openPopover === 'bottom-generate'}
                disabled={task.busy || (!allPreparedCount && !preparedCount && selectedPresetIds.length === 0)}
                title={allPreparedCount > 0 && !preparedCount && selectedPresetIds.length === 0 ? `현재 폴더 생성 (${allPreparedCount}개) 옵션 열기` : '현재 폴더 생성 · 작성된 프리셋 생성 옵션'}
                onClick={() => setOpenPopover(prev => prev === 'bottom-generate' ? null : 'bottom-generate')}
              >
                {project && allPreparedCount > 0 && !preparedCount && selectedPresetIds.length === 0 && <span className="split-caret-count">{allPreparedCount}</span>}
                <ChevronDown size={14} />
              </button>
            </div>
            {openPopover === 'bottom-generate' && (
              <div className="studio-popover bottom-popover" role="menu" aria-label="생성 옵션">
                <button
                  type="button"
                  role="menuitem"
                  className="studio-popover-item"
                  disabled={task.busy || !allPreparedCount}
                  title={`${folderName} 폴더의 작성된 프리셋만 생성`}
                  onClick={() => { setOpenPopover(null); generate(true); }}
                >
                  <Play size={15} />
                  <span>현재 폴더 생성</span>
                  <small>{allPreparedCount}개</small>
                </button>
                {project && (
                  <button
                    type="button"
                    role="menuitem"
                    className="studio-popover-item"
                    disabled={task.busy || !preparedCount}
                    onClick={() => { setOpenPopover(null); generate(false); }}
                  >
                    <Play size={15} />
                    <span>작성된 프리셋 생성</span>
                    <small>{preparedCount}개</small>
                  </button>
                )}
                {project && selectedPresetIds.length > 0 && (
                  <button
                    type="button"
                    role="menuitem"
                    className="studio-popover-item accent"
                    disabled={task.busy}
                    onClick={() => { setOpenPopover(null); void requestGenerate({ projectIds: [project.id], presetIds: selectedPresetIds, force: true }); }}
                  >
                    <Play size={15} />
                    <span>선택 재생성</span>
                    <small>{selectedPresetIds.length}개</small>
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </footer>
      {deletedUndoToast && (
        <div className="undo-toast" role="status" aria-live="polite">
          <Trash2 size={16} />
          <span><strong>‘{deletedUndoToast.name}’</strong> 캐릭터를 휴지통으로 옮겼어요.</span>
          <Button variant="primary" busy={task.busy} onClick={restoreFromUndoToast}><RotateCcw size={14} />실행 취소 (복구)</Button>
          <Button variant="ghost" disabled={task.busy} onClick={() => { setDeletedUndoToast(null); openRollback('trash'); }}>휴지통</Button>
          <IconButton label="알림 닫기" onClick={() => setDeletedUndoToast(null)}><X size={15} /></IconButton>
        </div>
      )}
      {runningJob && <button className="queue-dock" onClick={() => setModal('queue')}><span className="queue-dock-icon">{state.paused ? <Pause size={14} /> : <LoaderCircle size={14} className="spin" />}</span><span className="queue-dock-text grow"><strong>{state.paused ? '생성을 잠시 멈췄어요' : `${runningJob.projectName} · ${runningJob.presetLabel}`}</strong><small>{state.paused ? `일시정지 · 대기 ${activeJobs.length}개` : `${jobLabels[runningJob.status]} · 남은 ${activeJobs.length}개`}</small></span><span className="queue-dock-link hide-xs">대기열</span><ChevronRight size={14} /></button>}
    </main>
    {project && inspectorOpen && <><button className="inspector-backdrop" aria-label="편집 패널 닫기" onClick={handleCloseInspector} /><Inspector project={project} preset={preset} state={state} assetMap={assetMap} refresh={refresh} onResizeWidth={setInspectorWidth} onResetWidth={handleResetInspectorWidth} onRequestGenerate={requestGenerate} onOpenReferences={handleOpenReferences} onOpenRollback={openRollback} onOpenInpaint={handleOpenInpaint} onEdit={handleEditAsset} onPresetDeleted={handlePresetDeleted} onClose={handleCloseInspector} /></>}
    {modal === 'new-project' && <NewProjectDialog folders={state.folders ?? []} defaultFolderId={selectedFolderId ?? null} onClose={() => setModal(null)} refresh={refresh} onCreated={created => { chooseProject(created.id, created.folderId ?? null); setModal(null); }} />}
    {modal === 'import' && <ImportDialog folders={state.folders ?? []} defaultFolderId={selectedFolderId ?? null} onClose={() => setModal(null)} refresh={refresh} onImported={(id, folderId) => { if (id) chooseProject(id, folderId); }} />}
    {modal === 'export' && <ExportDialog state={state} assetMap={assetMap} project={project} folderId={selectedFolderId ?? null} folderProjectIds={folderProjects.map(item => item.id)} folderName={folderName} initialFolder={exportFolder} selectedAssetIds={[...selectedAssets]} onClose={() => setModal(null)} />}
    <Suspense fallback={null}>
    {(modal === 'settings' || modal === 'modules' || modal === 'llm' || modal === 'accounts' || modal === 'integration') && <SettingsDialog state={state} theme={theme} onSelectTheme={setTheme} refresh={refresh} onOpenChangelog={() => { setPendingChangelog(null); setChangelogJustUpdated(false); setChangelogOpen(true); }} onClose={() => setModal(null)} initialTab={modal === 'modules' ? 'modules' : modal === 'llm' ? 'llm' : modal === 'accounts' ? 'accounts' : modal === 'integration' ? 'integration' : 'prompts'} />}
    {modal === 'agent' && <AgentDialog state={state} project={project} folderId={selectedFolderId ?? null} folderProjects={folderProjects} folderName={folderName} onOpenLlmSettings={() => setModal('llm')} onOpenRollback={tab => openRollback(tab)} refresh={refresh} onClose={() => setModal(null)} />}
    {modal === 'queue' && <QueueDialog state={state} currentProjectId={project?.id} currentFolderId={selectedFolderId ?? null} refresh={refresh} onClose={() => setModal(null)} />}
    {modal === 'new-preset' && project && <NewPresetDialog project={project} refresh={refresh} onClose={() => setModal(null)} onCreated={item => { setSelectedPresetId(item.id); setInspectorOpen(true); setModal(null); }} />}
    {modal === 'worldcup' && project && <ReviewWorldcupModal project={project} assets={state.assets} initialRejectedIds={selectedPresetIds} onSyncRejected={ids => { setSelectedPresetIds(ids); setSyncedPresetIds([...ids]); }} onMarkAssetSeen={markAssetSeen} onRequestGenerate={requestGenerate} onClose={() => setModal(null)} refresh={refresh} />}
    {modal === 'references' && project && <ReferenceDialog project={project} state={state} refresh={refresh} onClose={() => setModal(null)} />}
    {modal === 'rollback' && <RollbackDialog state={state} project={project} preset={preset} folderId={selectedFolderId ?? null} folderName={folderName} initialTab={rollbackTab} refresh={refresh} onRestoredProject={restored => { chooseProject(restored.id, restored.folderId ?? null); }} onClose={() => setModal(null)} />}
    {changelogOpen && (
      <ChangelogDialog
        currentVersion={appVersion}
        justUpdatedBanner={changelogJustUpdated}
        pendingRelease={pendingChangelog}
        onClose={() => {
          setChangelogOpen(false);
          setChangelogJustUpdated(false);
          setPendingChangelog(null);
          if (appVersion) {
            try { localStorage.setItem('nai-studio-last-seen-version', appVersion); } catch { /* ignore */ }
          }
        }}
      />
    )}
    {pendingStyleMismatch && (() => {
      const { report, payload, onQueued } = pendingStyleMismatch;
      const scopeLabel = report.scope === 'folder' ? `폴더 ‘${report.scopeName}’` : `캐릭터 ‘${report.scopeName}’`;
      return (
        <Dialog
          className="style-mismatch-dialog"
          title="기존에 만들던 화풍과 달라요"
          subtitle={`${scopeLabel}에 이미 ${report.dominantCount}장(전체 ${report.totalGeneratedCount}장 중)이 다른 화풍으로 생성되어 있어요.`}
          onClose={() => setPendingStyleMismatch(null)}
          footer={<>
            <Button disabled={task.busy} onClick={() => setPendingStyleMismatch(null)}>취소</Button>
            {report.dominantMatchedStyleId && (
              <Button
                variant="primary"
                busy={task.busy}
                onClick={() => {
                  const styleId = report.dominantMatchedStyleId!;
                  const ids = report.affectedProjectIds;
                  setPendingStyleMismatch(null);
                  void task.run(async () => {
                    for (const pid of ids) {
                      await api(`/api/projects/${pid}`, 'PATCH', { stylePresetId: styleId });
                    }
                    await refresh();
                    await proceedAfterStyleCheck(payload, onQueued);
                  });
                }}
              >
                <Palette size={15} />‘{report.dominantStyleName}’ 적용 후 생성
              </Button>
            )}
            <Button
              variant={report.dominantMatchedStyleId ? 'default' : 'primary'}
              busy={task.busy}
              onClick={() => {
                if (dontAskStyleMismatch) dismissedStyleMismatchesRef.current.add(report.dismissKey);
                setPendingStyleMismatch(null);
                void proceedAfterStyleCheck(payload, onQueued);
              }}
            >
              현재 화풍으로 그대로 생성
            </Button>
          </>}
        >
          <div className="stack">
            <div className="style-mismatch-compare">
              <div className="style-mismatch-card existing">
                <span className="style-mismatch-label"><Palette size={13} />기존 주력 화풍 ({report.dominantCount}/{report.totalGeneratedCount}장)</span>
                <strong>{report.dominantStyleName}</strong>
                {report.dominantStylePrompt && <small>{report.dominantStylePrompt}</small>}
              </div>
              <div className="style-mismatch-card current">
                <span className="style-mismatch-label"><AlertTriangle size={13} />지금 생성될 화풍 ({report.currentStyleSource})</span>
                <strong>{report.currentStyleName}</strong>
                {report.currentStylePrompt && <small>{report.currentStylePrompt}</small>}
              </div>
            </div>
            {report.affectedProjectNames.length > 1 && (
              <p className="field-hint">대상 캐릭터: {report.affectedProjectNames.slice(0, 6).join(', ')}{report.affectedProjectNames.length > 6 ? ` 외 ${report.affectedProjectNames.length - 6}명` : ''}</p>
            )}
            <label className="checkbox-label" style={{ minHeight: 32 }}>
              <input type="checkbox" checked={dontAskStyleMismatch} onChange={e => setDontAskStyleMismatch(e.target.checked)} />
              <span>이 세션에서는 이 화풍 조합으로 다시 묻지 않기</span>
            </label>
          </div>
        </Dialog>
      );
    })()}
    {pendingGenerate && <ReferenceAnlasConfirmDialog
      activeRefCount={pendingGenerate.activeRefCount}
      busy={task.busy}
      onCancel={() => setPendingGenerate(null)}
      onConfirm={dontAskAgain => {
        if (dontAskAgain) setSkipReferenceAnlasConfirm(true);
        const current = pendingGenerate;
        setPendingGenerate(null);
        void task.run(async () => {
          const res = await api<{ queued: number; batchId: string | null }>('/api/generate', 'POST', { ...current.payload, confirmReferenceAnlas: true });
          current.onQueued?.(res);
        });
      }}
    />}
    {editingAsset && <ImageEditor asset={editingAsset} presetId={editingAsset.presetId || preset?.id} onClose={() => setEditingAsset(null)} onSaved={refresh} />}
    {inpaintTargetPresetIds && project && <InpaintBatchDialog project={project} presetIds={inpaintTargetPresetIds} state={state} refresh={refresh} onClose={() => setInpaintTargetPresetIds(null)} />}
    </Suspense>
    {folderEditor && <FolderDialog folder={folderEditor === 'new' ? undefined : folderEditor} count={folderEditor === 'new' ? 0 : state.projects.filter(item => item.folderId === folderEditor.id).length} styles={state.styles} globalModel={state.settings.model} onOpenRollback={folderEditor === 'new' ? undefined : () => { setSelectedFolderId(folderEditor.id); setFolderEditor(null); openRollback('folder'); }} refresh={refresh} onClose={() => setFolderEditor(null)} onSaved={folder => { if (folderEditor === 'new') { setSelectedFolderId(folder.id); setSelectedProjectId(''); } setFolderEditor(null); }} onRemoved={id => { if (selectedFolderId === id) setSelectedFolderId(null); setFolderEditor(null); }} />}
    {movingProject && <MoveProjectDialog project={movingProject.project} folders={state.folders ?? []} refresh={refresh} onClose={() => setMovingProject(null)} onMoved={folderId => { if (movingProject.wasSelected) { setSelectedFolderId(folderId); setSelectedProjectId(movingProject.project.id); } setMovingProject(null); }} />}
    {confirmDeleteProject && (() => {
      const targetImages = confirmDeleteProject.presets.filter(p => Boolean(p.resultAssetId)).length;
      const targetFolder = confirmDeleteProject.folderId ? (state.folders?.find(f => f.id === confirmDeleteProject.folderId)?.name ?? '미분류') : '미분류';
      return (
        <Dialog
          title="캐릭터를 휴지통으로 삭제할까요?"
          subtitle={`‘${confirmDeleteProject.name}’ (${targetFolder})`}
          onClose={() => setConfirmDeleteProject(null)}
          footer={<>
            <Button disabled={task.busy} onClick={() => setConfirmDeleteProject(null)}>취소</Button>
            <Button variant="danger" busy={task.busy} onClick={() => confirmAndDeleteProject(confirmDeleteProject)}><Trash2 size={15} />휴지통으로 삭제</Button>
          </>}
        >
          <div className="stack">
            <p style={{ margin: 0 }}>
              감정 프리셋 <strong>{confirmDeleteProject.presets.length}개</strong> · 완성 이미지 <strong>{targetImages}장</strong> · 레퍼런스 <strong>{confirmDeleteProject.references.length}장</strong>이 포함된 캐릭터예요.
            </p>
            <p className="field-hint" style={{ margin: 0 }}>
              삭제해도 즉시 영구 삭제되지 않고 <strong>휴지통</strong>에 안전하게 보관돼요. 삭제 직후 <strong>[실행 취소]</strong>하거나 좌측 <strong>[휴지통]</strong>·<strong>[롤백]</strong>에서 이미지까지 그대로 복구할 수 있어요.
            </p>
          </div>
        </Dialog>
      );
    })()}
    {projectMenu && menuProject && <ProjectContextMenu target={projectMenu} name={menuProject.name} busy={task.busy} onClose={() => setProjectMenu(null)} onDelete={requestDeleteProject} onMove={id => { const target = state.projects.find(item => item.id === id); setMovingProject(target ? { project: target, wasSelected: selectedProjectId === id } : null); setProjectMenu(null); }} />}
  </div>;
}

function NewPresetDialog({ project, onClose, onCreated, refresh }: { project: Project; onClose: () => void; onCreated: (preset: Preset) => void; refresh: () => Promise<void> }) {
  const [label, setLabel] = useState(''); const [key, setKey] = useState(''); const [prompt, setPrompt] = useState(''); const task = useTask(refresh);
  return <Dialog title="감정 프리셋 추가" subtitle="기본 16개 외에 필요한 표정과 행동을 추가하세요." onClose={onClose}><form className="stack" onSubmit={event => { event.preventDefault(); void task.run(async () => { const result = await api<Preset>(`/api/projects/${project.id}/presets`, 'POST', { key: key.trim(), label: label.trim(), prompt, enabled: true }); await refresh(); onCreated(result); }); }}><div className="form-grid"><Field label="프리셋 이름"><input required value={label} onChange={event => setLabel(event.target.value)} placeholder="예: 생각 중" /></Field><Field label="파일명 키"><input required value={key} onChange={event => setKey(event.target.value)} placeholder="예: thinking" spellCheck={false} /></Field></div><Field label="감정·행동 태그"><textarea rows={5} value={prompt} onChange={event => setPrompt(event.target.value)} placeholder="예: thinking, hand on chin" spellCheck={false} /></Field><ErrorNotice message={task.error} /><div className="button-row end"><Button onClick={onClose}>취소</Button><Button type="submit" variant="primary" busy={task.busy}><Plus size={16} />프리셋 추가</Button></div></form></Dialog>;
}
