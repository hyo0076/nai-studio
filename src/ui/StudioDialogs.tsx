import { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArrowUpToLine, ChevronLeft, ChevronRight, ChevronsUp, Download, FileText, FolderInput, FolderOpen, ImagePlus, LockKeyhole, Palette, Pause, Play, Plus, RefreshCw, RotateCcw, Sparkles, Trash2, Upload, X } from 'lucide-react';
import { DEFAULT_PIXEL_ART_OPTIONS, PIXEL_ART_PRESETS, WEBP_EXPORT_PRESETS, type Asset, type ExportResult, type JobStatus, type PixelArtDitherMode, type PixelArtFormat, type PixelArtOptions, type PixelArtPaletteMode, type Project, type ProjectFolder, type StudioState } from '../shared/types';
import { resolveProjectEffectiveSettings } from '../shared/style-signature';
import { api, bytes, dateTime, errorMessage, uploadFormWithProgress } from './api';
import { FolderBundleDownloadButton, FolderSelect } from './FolderDialogs';
import { Button, Dialog, EmptyState, ErrorNotice, Field, IconButton, NumberInput, Toggle, useTask } from './components';

export function NewProjectDialog({ folders, defaultFolderId, onClose, onCreated, refresh }: { folders: ProjectFolder[]; defaultFolderId: string | null; onClose: () => void; onCreated: (project: Project) => void; refresh: () => Promise<void> }) {
  const [folderId, setFolderId] = useState<string | null>(defaultFolderId);
  const validFolder = folderId === null || folders.some(folder => folder.id === folderId);
  const [name, setName] = useState(''); const [exportName, setExportName] = useState(''); const [sheet, setSheet] = useState(''); const [characterTags, setCharacterTags] = useState('');
  const task = useTask(refresh);
  return <Dialog title="새 캐릭터" subtitle="캐릭터마다 시트와 감정 에셋을 따로 관리해요." onClose={onClose}>
    <form className="stack" onSubmit={event => { event.preventDefault(); if (!validFolder) return; void task.run(async () => { const project = await api<Project>('/api/projects', 'POST', { name: name.trim(), exportName: exportName.trim() || undefined, sheet, characterTags, folderId }); await refresh(); onCreated(project); }); }}>
      <div className="form-grid"><Field label="캐릭터 이름"><input required autoFocus value={name} onChange={event => setName(event.target.value)} placeholder="캐릭터 이름" /></Field><Field label="내보내기 이름" hint="비워 두면 캐릭터 이름을 사용해요."><input value={exportName} onChange={event => setExportName(event.target.value)} placeholder="파일명에 사용할 이름" /></Field></div>
      <FolderSelect folders={folders} value={folderId} onChange={setFolderId} />
      <Field label="캐릭터 시트"><textarea rows={10} value={sheet} onChange={event => setSheet(event.target.value)} placeholder="외형, 성격, 배경 등 캐릭터 설명을 붙여 넣으세요." /></Field><Field label="외형 태그 (선택)"><textarea rows={3} value={characterTags} onChange={event => setCharacterTags(event.target.value)} placeholder="이미 정해 둔 NAI 외형 태그" spellCheck={false} /></Field><p className="field-hint">공통 감정 이름 16개가 비어 있는 슬롯으로 만들어져요. 내장 AI 에이전트나 연결한 MCP AI에게 시트 해석·캐릭터 디자인·감정별 표현 작성을 맡기거나 직접 태그를 입력하세요.</p><ErrorNotice message={task.error} /><div className="button-row end"><Button onClick={onClose}>취소</Button><Button type="submit" busy={task.busy} variant="primary" disabled={!validFolder}><Plus size={16} />캐릭터 만들기</Button></div>
    </form>
  </Dialog>;
}

interface RestoreBundleResponse {
  folder: ProjectFolder | null;
  folderId: string | null;
  projects: Project[];
  styles: unknown[];
  restoredImages: number;
  restoredReferences: number;
  warnings: string[];
}

export function ImportDialog({ folders, defaultFolderId, onClose, refresh, onImported }: { folders: ProjectFolder[]; defaultFolderId: string | null; onClose: () => void; refresh: () => Promise<void>; onImported: (id?: string, folderId?: string | null) => void }) {
  const [mode, setMode] = useState<'standard' | 'backup'>('standard');
  const [folderId, setFolderId] = useState<string | null>(defaultFolderId);
  const validFolder = folderId === null || folders.some(folder => folder.id === folderId);
  const [files, setFiles] = useState<File[]>([]);
  const [drag, setDrag] = useState(false);
  const [result, setResult] = useState<{ projects: Project[]; styles: unknown[]; warnings: string[] } | null>(null);
  const [backupFile, setBackupFile] = useState<File | null>(null);
  const [createFolderFromBackup, setCreateFolderFromBackup] = useState(true);
  const [uploadProgress, setUploadProgress] = useState<{ phase: 'uploading' | 'restoring'; loaded: number; total: number } | null>(null);
  const [backupResult, setBackupResult] = useState<RestoreBundleResponse | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const backupInput = useRef<HTMLInputElement>(null);
  const task = useTask(refresh);

  function addFiles(newFiles: FileList | null) {
    if (!newFiles) return;
    const picked = Array.from(newFiles);
    setFiles(current => [...current, ...picked.filter(file => !current.some(old => old.name === file.name && old.size === file.size))]);
    setResult(null);
  }
  function pickBackupFile(newFiles: FileList | null) {
    if (!newFiles?.length) return;
    setBackupFile(newFiles[0]!);
    setBackupResult(null);
  }
  const oversizedZip = files.find(file => /\.zip$/i.test(file.name) && (file.size > 200 * 1024 * 1024 || /-full-backup\.zip$/i.test(file.name)));

  const hasDone = mode === 'standard' ? !!result : !!backupResult;
  const canSubmit = mode === 'standard'
    ? files.length > 0 && !result && validFolder
    : Boolean(backupFile) && !backupResult && (createFolderFromBackup || validFolder);

  const footerSummary = mode === 'standard'
    ? (files.length > 0 ? `${files.length}개 · ${bytes(files.reduce((sum, file) => sum + file.size, 0))}` : '다중 파일 지원 (200 MB 이하)')
    : (uploadProgress
        ? (uploadProgress.phase === 'uploading'
            ? `전송 중… ${uploadProgress.total > 0 ? Math.min(100, Math.round((uploadProgress.loaded / uploadProgress.total) * 100)) : 0}% (${bytes(uploadProgress.loaded)} / ${bytes(uploadProgress.total)})`
            : '서버에서 캐릭터·이미지 복원 중…')
        : (backupFile ? `${backupFile.name} · ${bytes(backupFile.size)}` : '2GB+ 대용량 ZIP64 백업 복원'));

  return <Dialog
    title="파일 가져오기"
    subtitle="캐릭터 시트·카드·프리셋을 가져오거나, 대용량 폴더 백업(.zip)을 통째로 복원해요."
    onClose={onClose}
    footer={<>
      <span className="muted">{footerSummary}</span>
      <Button onClick={onClose}>{hasDone ? '닫기' : '취소'}</Button>
      <Button
        variant="primary"
        disabled={!canSubmit}
        busy={task.busy}
        onClick={() => void task.run(async () => {
          if (mode === 'standard') {
            if (!validFolder) return;
            const form = new FormData();
            if (folderId) form.append('folderId', folderId);
            files.forEach(file => form.append('files', file));
            const imported = await api<{ projects: Project[]; styles: unknown[]; warnings: string[] }>('/api/import', 'POST', form);
            setResult(imported);
            await refresh();
            onImported(imported.projects[0]?.id, imported.projects[0]?.folderId ?? null);
          } else {
            if (!backupFile || (!createFolderFromBackup && !validFolder)) return;
            const form = new FormData();
            form.append('createFolderFromBackup', createFolderFromBackup ? '1' : '0');
            if (!createFolderFromBackup && folderId) form.append('folderId', folderId);
            form.append('file', backupFile);
            setUploadProgress({ phase: 'uploading', loaded: 0, total: backupFile.size });
            try {
              const restored = await uploadFormWithProgress<RestoreBundleResponse>(
                '/api/folders/restore-bundle',
                form,
                (loaded, total) => {
                  setUploadProgress(loaded >= total ? { phase: 'restoring', loaded, total } : { phase: 'uploading', loaded, total });
                },
              );
              setBackupResult(restored);
              await refresh();
              onImported(restored.projects[0]?.id, restored.folderId);
            } finally {
              setUploadProgress(null);
            }
          }
        })}
      >
        <FolderInput size={16} />{mode === 'standard' ? '가져오기' : '백업 복원'}
      </Button>
    </>}
  >
    <div className="filter-tabs" role="tablist" aria-label="가져오기 방식 선택">
      <button type="button" role="tab" aria-selected={mode === 'standard'} className={mode === 'standard' ? 'active' : ''} disabled={task.busy} onClick={() => setMode('standard')}>일반 파일 가져오기</button>
      <button type="button" role="tab" aria-selected={mode === 'backup'} className={mode === 'backup' ? 'active' : ''} disabled={task.busy} onClick={() => setMode('backup')}>폴더 백업(.zip) 복원 · 2GB+ 지원</button>
    </div>

    {mode === 'standard' ? (
      <>
        <FolderSelect folders={folders} value={folderId} onChange={setFolderId} disabled={task.busy || !!result} />
        <input ref={input} type="file" className="visually-hidden" multiple accept=".png,.charx,.json,.txt,.md,.tar,.zip" onChange={event => { addFiles(event.target.files); event.target.value = ''; }} />
        <button className={`dropzone ${drag ? 'dragging' : ''}`} onClick={() => input.current?.click()} onDragOver={event => { event.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={event => { event.preventDefault(); setDrag(false); addFiles(event.dataTransfer.files); }}><Upload size={30} /><strong>파일을 놓거나 선택하세요</strong><span>PNG · CHARX · JSON · TXT · MD · TAR · ZIP (소형 폴더 백업 포함)</span></button>
        <div className="import-file-list">{files.map((file, index) => <div className="compact-row" key={`${file.name}-${index}`}><FileText size={17} /><span className="grow truncate">{file.name}</span><small>{bytes(file.size)}</small><IconButton label={`${file.name} 목록에서 제외`} disabled={task.busy} onClick={() => setFiles(current => current.filter((_, i) => i !== index))}><X size={15} /></IconButton></div>)}</div>
        {oversizedZip && !result && (
          <div className="inline-note" style={{ marginTop: '12px' }}>
            <Archive size={16} />
            <p className="grow"><strong>{oversizedZip.name}</strong> ({bytes(oversizedZip.size)})은 폴더 백업 파일이거나 200 MB를 넘어요. 대용량 스트리밍 복원 모드로 옮기면 메모리 부담 없이 바로 복원할 수 있어요.</p>
            <Button onClick={() => { setBackupFile(oversizedZip); setBackupResult(null); setFiles(cur => cur.filter(f => f !== oversizedZip)); setMode('backup'); }}>백업 복원으로 전환</Button>
          </div>
        )}
        <ErrorNotice message={task.error} />
        {result && <div className="import-result"><strong>캐릭터 {result.projects.length}개 · 화풍 프리셋 {result.styles.length}개를 가져왔어요.</strong>{result.warnings.length > 0 && <ul>{result.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>}<p>상단 ‘AI 에이전트’나 연결한 MCP AI에게 시트 해석과 감정 표현 작성을 맡길 수 있어요. 가져온 화풍 프리셋은 설정의 ‘화풍·퀄리티’에서 직접 적용하세요.</p></div>}
      </>
    ) : (
      <div className="stack">
        <p className="field-hint">Nyoru Studio에서 <strong>폴더 내용물 통째로 내보내기(.zip)</strong>로 만든 백업 파일을 디스크 스트리밍으로 복원해요. 2GB·4GB 이상 ZIP64 파일도 안전하게 처리하며, 캐릭터 시트·프리셋·디자인·완성 이미지·참고 이미지를 그대로 되살려요.</p>
        <label className="ref-dont-ask-row">
          <input type="checkbox" checked={createFolderFromBackup} disabled={task.busy || !!backupResult} onChange={e => setCreateFolderFromBackup(e.target.checked)} />
          <span>백업에 기록된 폴더 이름으로 새 폴더를 자동으로 만들기</span>
        </label>
        {!createFolderFromBackup && (
          <FolderSelect folders={folders} value={folderId} onChange={setFolderId} label="복원할 대상 폴더" disabled={task.busy || !!backupResult} />
        )}
        <input ref={backupInput} type="file" className="visually-hidden" accept=".zip" onChange={event => { pickBackupFile(event.target.files); event.target.value = ''; }} />
        <button className={`dropzone ${drag ? 'dragging' : ''}`} disabled={task.busy} onClick={() => backupInput.current?.click()} onDragOver={event => { event.preventDefault(); setDrag(true); }} onDragLeave={() => setDrag(false)} onDrop={event => { event.preventDefault(); setDrag(false); pickBackupFile(event.dataTransfer.files); }}>
          <Archive size={30} />
          <strong>{backupFile ? backupFile.name : '폴더 백업 ZIP 파일을 놓거나 선택하세요'}</strong>
          <span>{backupFile ? `${bytes(backupFile.size)} · 클릭해서 다른 파일 선택` : '*-full-backup.zip · 최대 20 GB 스트리밍 복원'}</span>
        </button>
        {backupFile && !backupResult && (
          <div className="compact-row">
            <Archive size={17} />
            <span className="grow truncate">{backupFile.name}</span>
            <small>{bytes(backupFile.size)}</small>
            <IconButton label="선택 취소" disabled={task.busy} onClick={() => setBackupFile(null)}><X size={15} /></IconButton>
          </div>
        )}
        <ErrorNotice message={task.error} />
        {backupResult && (
          <div className="import-result">
            <strong>
              {backupResult.folder ? `폴더 “${backupResult.folder.name}” 생성 · ` : ''}
              캐릭터 {backupResult.projects.length}명 · 이미지 {backupResult.restoredImages.toLocaleString()}장
              {backupResult.restoredReferences > 0 ? ` · 참고 ${backupResult.restoredReferences}장` : ''}
              {backupResult.styles.length > 0 ? ` · 화풍 ${backupResult.styles.length}개` : ''} 복원 완료!
            </strong>
            {backupResult.warnings.length > 0 && <ul>{backupResult.warnings.map((warning, i) => <li key={i}>{warning}</li>)}</ul>}
          </div>
        )}
      </div>
    )}
  </Dialog>;
}

export function WebpExportPresetPicker({ quality, maxSide, onSelect }: { quality: number; maxSide: number; onSelect: (quality: number, maxSide: number) => void }) {
  return (
    <div className="field">
      <span className="field-label">WebP 프리셋</span>
      <div className="export-preset-grid" role="group" aria-label="WebP 내보내기 프리셋">
        {WEBP_EXPORT_PRESETS.map(preset => {
          const active = quality === preset.quality && maxSide === preset.maxSide;
          return (
            <button
              key={preset.id}
              type="button"
              className={`export-preset-card ${active ? 'active' : ''}`}
              aria-pressed={active}
              onClick={() => onSelect(preset.quality, preset.maxSide)}
            >
              <span className="export-preset-title">
                <strong>{preset.label}</strong>
                {preset.recommended && <span className="tag accent">추천</span>}
              </span>
              <small>{preset.summary}</small>
            </button>
          );
        })}
      </div>
    </div>
  );
}

interface PixelPreviewResponse {
  dataUrl: string;
  width: number;
  height: number;
  gridWidth: number;
  gridHeight: number;
  scale: number;
  paletteSize: number;
  bytes: number;
  format: PixelArtFormat;
}

export function ExportDialog({ state, assetMap: providedAssetMap, project: initialProject, folderId, folderProjectIds: initialFolderProjectIds, folderName: initialFolderName, initialFolder = false, selectedAssetIds: initialSelectedAssetIds, onClose }: { state: StudioState; assetMap?: Map<string, Asset>; folderId: string | null; folderProjectIds: string[]; folderName: string; initialFolder?: boolean; project?: Project; selectedAssetIds: string[]; onClose: () => void }) {
  const [targets] = useState(() => ({ projectId: initialProject?.id, folderId, folderProjectIds: [...initialFolderProjectIds], folderName: initialFolderName, selectedAssetIds: [...initialSelectedAssetIds] }));
  const project = useMemo(() => state.projects.find(item => item.id === targets.projectId), [state.projects, targets.projectId]);
  const folderName = targets.folderName;
  const folderExists = targets.folderId === null || (state.folders ?? []).some(folder => folder.id === targets.folderId);
  const folderProjectIds = useMemo(() => {
    if (!folderExists) return [];
    const targetSet = new Set(targets.folderProjectIds);
    return state.projects.filter(item => targetSet.has(item.id) && (item.folderId ?? null) === targets.folderId).map(item => item.id);
  }, [folderExists, state.projects, targets.folderId, targets.folderProjectIds]);
  const selectedAssetIds = targets.selectedAssetIds;
  const [scope, setScope] = useState<'current' | 'folder' | 'all' | 'selected'>(initialFolder ? 'folder' : selectedAssetIds.length ? 'selected' : project ? 'current' : 'folder');
  const [quality, setQuality] = useState(state.settings.exportQuality);
  const [maxSide, setMaxSide] = useState(state.settings.exportMaxSide);
  const [folders, setFolders] = useState(true);
  const [pixelArt, setPixelArt] = useState<PixelArtOptions>(() => ({ ...DEFAULT_PIXEL_ART_OPTIONS }));
  const [previewIdx, setPreviewIdx] = useState(0);
  const [previewData, setPreviewData] = useState<PixelPreviewResponse | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewReqSeq = useRef(0);
  const [result, setResult] = useState<ExportResult | null>(null);
  const [bundleStatus, setBundleStatus] = useState('');
  const [bundleError, setBundleError] = useState('');
  const task = useTask(); const openFolderTask = useTask();
  const fallbackAssetMap = useMemo(() => (providedAssetMap ? null : new Map(state.assets.map(asset => [asset.id, asset]))), [providedAssetMap, state.assets]);
  const assetById = providedAssetMap ?? fallbackAssetMap!;
  const scopedEntries = useMemo(() => {
    const folderIdSet = scope === 'folder' ? new Set(folderProjectIds) : null;
    const scopedProjects = scope === 'current'
      ? (project ? [project] : [])
      : scope === 'folder'
        ? state.projects.filter(p => folderIdSet!.has(p.id))
        : state.projects;
    const entries: Array<{ assetId: string; url: string; label: string }> = [];
    const seenAssetIds = new Set<string>();
    const selectedSet = scope === 'selected' ? new Set(selectedAssetIds) : null;
    for (const item of scopedProjects) {
      for (const preset of item.presets) {
        if (!preset.resultAssetId) continue;
        if (selectedSet && !selectedSet.has(preset.resultAssetId)) continue;
        if (seenAssetIds.has(preset.resultAssetId)) continue;
        const found = assetById.get(preset.resultAssetId);
        if (!found || found.kind === 'reference') continue;
        seenAssetIds.add(found.id);
        entries.push({ assetId: found.id, url: found.url, label: `${item.name} · ${preset.label || preset.key}` });
      }
    }
    return entries;
  }, [scope, project, folderProjectIds, state.projects, selectedAssetIds, assetById]);
  const count = scopedEntries.length;
  const clampedIdx = count > 0 ? Math.min(previewIdx, count - 1) : 0;
  const previewEntry = scopedEntries[clampedIdx] ?? null;

  useEffect(() => {
    setPreviewIdx(0);
  }, [scope]);

  useEffect(() => {
    if (!pixelArt.enabled || !previewEntry) {
      setPreviewData(null);
      setPreviewError(null);
      setPreviewLoading(false);
      return;
    }
    const seq = ++previewReqSeq.current;
    setPreviewLoading(true);
    const timer = window.setTimeout(() => {
      void api<PixelPreviewResponse>('/api/export/pixel-preview', 'POST', {
        assetId: previewEntry.assetId,
        pixelArt,
      }).then(res => {
        if (previewReqSeq.current !== seq) return;
        setPreviewData(res);
        setPreviewError(null);
      }).catch(err => {
        if (previewReqSeq.current !== seq) return;
        setPreviewError(errorMessage(err));
      }).finally(() => {
        if (previewReqSeq.current === seq) setPreviewLoading(false);
      });
    }, 160);
    return () => window.clearTimeout(timer);
  }, [pixelArt, previewEntry?.assetId]);

  const updatePixelArt = (patch: Partial<PixelArtOptions>) => {
    setPixelArt(cur => ({ ...cur, ...patch }));
    setResult(null);
  };

  const safeName = (project?.exportName || project?.name || '캐릭터').replace(/[<>:"/\\|?*\x00-\x1F]/g, '_');
  const exportExt = pixelArt.enabled ? pixelArt.format : 'webp';

  return <Dialog
    title="에셋 내보내기"
    subtitle={pixelArt.enabled ? '선택한 이미지를 선명한 도트 그림(무손실)으로 변환해 묶어 저장해요.' : '사용할 이미지를 WebP 파일로 묶어 저장해요.'}
    onClose={onClose}
    className={pixelArt.enabled ? 'export-dialog-wide' : undefined}
    footer={<>
      <span className="muted">{count}개 에셋</span>
      <Button onClick={onClose}>닫기</Button>
      <Button
        busy={task.busy}
        disabled={count === 0}
        variant="primary"
        onClick={() => void task.run(async () => {
          if (count === 0 || (scope === 'folder' && !folderProjectIds.length)) return;
          setResult(await api<ExportResult>('/api/export', 'POST', {
            ...(scope === 'current' ? { projectIds: [project!.id] } : scope === 'selected' ? { assetIds: selectedAssetIds } : scope === 'folder' ? { projectIds: folderProjectIds } : {}),
            quality,
            maxSide,
            folders,
            ...(pixelArt.enabled ? { pixelArt } : {}),
          }));
        })}
      >
        <Archive size={16} />{pixelArt.enabled ? '도트 변환 후 내보내기' : '내보내기'}
      </Button>
    </>}
  >
    <div className="stack">
      <Field label="내보낼 범위">
        <select value={scope} onChange={event => { setScope(event.target.value as typeof scope); setResult(null); }}>
          <option value="current" disabled={!project}>{project ? '현재 캐릭터' : '캐릭터 없음 또는 삭제됨'}</option>
          <option value="folder" disabled={!folderExists}>폴더 · {folderName}{!folderExists ? ' (삭제됨)' : ''}</option>
          <option value="all">모든 폴더의 캐릭터</option>
          <option value="selected" disabled={!selectedAssetIds.length}>선택한 에셋 ({selectedAssetIds.length})</option>
        </select>
      </Field>

      {scope === 'folder' && folderExists && folderProjectIds.length > 0 && (
        <div className="stack" style={{ gap: '8px' }}>
          <div className="inline-note">
            <Download size={16} />
            <p className="grow">시트·프리셋 설정·원본 이미지까지 폴더 내용물을 통째로 백업하고 싶다면 오른쪽 버튼으로 바로 받을 수 있어요. (2GB+ 대용량 ZIP64 스트리밍 지원)</p>
            <FolderBundleDownloadButton
              folderId={targets.folderId}
              label="폴더 통째로 백업 (.zip)"
              onStatus={setBundleStatus}
              onError={setBundleError}
            />
          </div>
          {bundleStatus && <p className="selection-notice" role="status" style={{ marginBottom: 0 }}>{bundleStatus}</p>}
          <ErrorNotice message={bundleError} />
        </div>
      )}

      <Toggle
        label="도트 그림으로 변환 (Pixel Art · 무손실 저장)"
        hint="고화질 원본은 그대로 유지한 채, 내보내는 에셋만 일관된 픽셀 격자·팔레트·디더링 도트 그림으로 변환해요."
        checked={pixelArt.enabled}
        onChange={enabled => updatePixelArt({ enabled })}
      />

      {!pixelArt.enabled ? (
        <>
          <WebpExportPresetPicker quality={quality} maxSide={maxSide} onSelect={(nextQuality, nextMaxSide) => { setQuality(nextQuality); setMaxSide(nextMaxSide); setResult(null); }} />
          <div className="form-grid">
            <Field label={`WebP 품질 · ${quality}`}>
              <input type="range" min={1} max={100} value={quality} onChange={event => { setQuality(Number(event.target.value)); setResult(null); }} />
            </Field>
            <Field label="긴 변 최대 크기 (px)" hint="0은 원본 크기 유지">
              <NumberInput min={0} max={8192} clampOnBlur value={maxSide} onChange={val => { setMaxSide(val); setResult(null); }} />
            </Field>
          </div>
        </>
      ) : (
        <div className="pixel-art-panel">
          <div className="field">
            <span className="field-label"><Sparkles size={13} style={{ display: 'inline', verticalAlign: '-2px', marginRight: 5 }} />도트 스타일 프리셋</span>
            <div className="pixel-preset-grid" role="group" aria-label="도트 스타일 프리셋">
              {PIXEL_ART_PRESETS.map(p => {
                const o = p.options;
                const active = pixelArt.gridSize === o.gridSize
                  && pixelArt.palette === o.palette
                  && (o.palette !== 'auto' || pixelArt.colors === o.colors)
                  && pixelArt.dither === o.dither
                  && pixelArt.scale === o.scale
                  && pixelArt.format === o.format
                  && Boolean(pixelArt.outline) === Boolean(o.outline);
                return (
                  <button
                    key={p.id}
                    type="button"
                    className={`export-preset-card ${active ? 'active' : ''}`}
                    aria-pressed={active}
                    onClick={() => updatePixelArt({ ...o })}
                  >
                    <span className="export-preset-title">
                      <strong>{p.label}</strong>
                      {p.recommended && <span className="tag accent">추천</span>}
                    </span>
                    <small>{p.summary}</small>
                  </button>
                );
              })}
            </div>
          </div>

          {previewEntry && (
            <div className="pixel-preview-box">
              <div className="pixel-preview-header">
                <span className="pixel-preview-label">실시간 미리보기 · {previewEntry.label}</span>
                {count > 1 && (
                  <div className="pixel-preview-nav">
                    <button type="button" className="button" aria-label="이전 에셋 미리보기" onClick={() => setPreviewIdx(i => (i - 1 + count) % count)}>
                      <ChevronLeft size={14} />
                    </button>
                    <span>{clampedIdx + 1} / {count}</span>
                    <button type="button" className="button" aria-label="다음 에셋 미리보기" onClick={() => setPreviewIdx(i => (i + 1) % count)}>
                      <ChevronRight size={14} />
                    </button>
                  </div>
                )}
              </div>
              <div className="pixel-preview-compare">
                <div className="pixel-preview-pane">
                  <small>원본</small>
                  <div className="pixel-preview-stage">
                    <img src={previewEntry.url} alt="원본 이미지" />
                  </div>
                </div>
                <div className="pixel-preview-pane">
                  <small>도트 변환 {previewLoading ? '(변환 중…)' : ''}</small>
                  <div className="pixel-preview-stage">
                    {previewData ? (
                      <img src={previewData.dataUrl} alt="도트 변환 미리보기" className="pixelated" />
                    ) : (
                      <span className="muted">{previewLoading ? '미리보기 생성 중…' : '미리보기 없음'}</span>
                    )}
                  </div>
                </div>
              </div>
              {previewData && (
                <div className="pixel-preview-meta">
                  <span>격자 {previewData.gridWidth}×{previewData.gridHeight}px</span>
                  <span>출력 {previewData.width}×{previewData.height}px ({previewData.scale}×)</span>
                  <span>{previewData.paletteSize}색</span>
                  <span>{bytes(previewData.bytes)} · 무손실 {previewData.format.toUpperCase()}</span>
                </div>
              )}
              {previewError && <ErrorNotice message={previewError} />}
            </div>
          )}

          <div className="form-grid">
            <Field label={`도트 격자 크기 (긴 변) · ${pixelArt.gridSize}px`} hint="작을수록 굵은 레트로 도트, 클수록 눈매·선화 보존">
              <input type="range" min={32} max={256} step={8} value={pixelArt.gridSize} onChange={event => updatePixelArt({ gridSize: Number(event.target.value) })} />
            </Field>
            <Field label="팔레트">
              <select value={pixelArt.palette} onChange={event => updatePixelArt({ palette: event.target.value as PixelArtPaletteMode })}>
                <option value="auto">자동 최적화 (원본 색 기반)</option>
                <option value="pastel">파스텔 도트 (24색)</option>
                <option value="nes">NES 레트로 (32색)</option>
                <option value="pico8">PICO-8 (16색)</option>
                <option value="gameboy">게임보이 DMG (4색)</option>
              </select>
            </Field>
            {pixelArt.palette === 'auto' && (
              <Field label={`색상 수 · ${pixelArt.colors}색`} hint="16~32색은 레트로, 48~64색은 부드러운 고화질 도트">
                <input type="range" min={4} max={64} step={4} value={pixelArt.colors} onChange={event => updatePixelArt({ colors: Number(event.target.value) })} />
              </Field>
            )}
            <Field label="디더링 (음영 표현)">
              <select value={pixelArt.dither} onChange={event => updatePixelArt({ dither: event.target.value as PixelArtDitherMode })}>
                <option value="bayer">Bayer 격자 (추천 · 클래식 도트)</option>
                <option value="none">없음 (깔끔한 셀 애니메이션 느낌)</option>
                <option value="floyd">Floyd-Steinberg (부드러운 그라데이션)</option>
              </select>
            </Field>
            <Field label="출력 확대 배율 (최근접 이웃)" hint="1×는 원본 도트 픽셀 크기 그대로 저장">
              <select value={pixelArt.scale} onChange={event => updatePixelArt({ scale: Number(event.target.value) })}>
                <option value={1}>1× (원본 도트 크기)</option>
                <option value={2}>2×</option>
                <option value={3}>3×</option>
                <option value={4}>4× (추천)</option>
                <option value={6}>6×</option>
                <option value={8}>8×</option>
              </select>
            </Field>
            <Field label="저장 형식 (무손실 고정)">
              <select value={pixelArt.format} onChange={event => updatePixelArt({ format: event.target.value as PixelArtFormat })}>
                <option value="webp">무손실 WebP (추천 · 초경량)</option>
                <option value="png">PNG (무손실)</option>
              </select>
            </Field>
            <Field label={`선명도·대비 보정 · ${Math.round((pixelArt.vividness ?? 0.35) * 100)}%`} hint="축소 전 눈동자·선화가 흐려지지 않게 살려줘요">
              <input type="range" min={0} max={1} step={0.05} value={pixelArt.vividness ?? 0.35} onChange={event => updatePixelArt({ vividness: Number(event.target.value) })} />
            </Field>
          </div>

          <Toggle
            label="투명 배경 경계 깔끔하게 자르기 (하드 알파)"
            hint="반투명 테두리를 없애 스프라이트 윤곽을 또렷하게 유지해요."
            checked={pixelArt.hardAlpha !== false}
            onChange={hardAlpha => updatePixelArt({ hardAlpha })}
          />
          <Toggle
            label="1px 어두운 도트 외곽선 자동 추가 (투명 배경용)"
            hint="투명 배경(V5 투명·파츠 분리) 에셋 외곽에 1픽셀 도트 테두리를 둘러 RPG 스프라이트 느낌을 살려줘요."
            checked={Boolean(pixelArt.outline)}
            onChange={outline => updatePixelArt({ outline })}
          />
        </div>
      )}

      <Toggle label="캐릭터별 폴더로 나누기" checked={folders} onChange={value => { setFolders(value); setResult(null); }} />
      <div className="filename-preview"><small>파일명 예시</small><code>{folders ? `${safeName}/` : ''}{safeName}_neutral.{exportExt}</code></div>
      <ErrorNotice message={task.error || openFolderTask.error} />
      {result && (
        <div className="export-result">
          <div>
            <strong>내보내기 완료</strong>
            <p>{result.files.length}개 파일 · {bytes(result.totalBytes)}</p>
          </div>
          <div className="export-result-actions">
            <Button busy={openFolderTask.busy} onClick={() => void openFolderTask.run(async () => { await api(`/api/exports/${result.id}/open-folder`, 'POST', {}); })}><FolderOpen size={16} />폴더 열기</Button>
            <a className="button primary" href={result.downloadUrl} download><Download size={16} />ZIP 다운로드</a>
          </div>
          {result.folderPath && <p className="export-path">{result.folderPath}</p>}
          <details>
            <summary>포함된 파일 보기</summary>
            <ul>{result.files.map(file => <li key={file.name}><span>{file.name}</span><small>{bytes(file.size)}</small></li>)}</ul>
          </details>
        </div>
      )}
    </div>
  </Dialog>;
}

export const jobLabels: Record<JobStatus, string> = { queued: '대기', running: '생성 중', completed: '완료', failed: '실패', cancelled: '취소', uncertain: '결과 확인 필요', waiting: '계정 대기' };

const queueBgLabels: Record<StudioState['settings']['background'], string> = {
  white: '흰 배경',
  transparent: '투명 배경',
  custom: '지정 배경',
  ai: 'AI 배경',
};
const formatQueueModel = (model: string) => model.replace(/^v/i, 'V').replace('-', ' ');

interface QueueRefreshResult {
  ok: true;
  totalChecked: number;
  updated: number;
  unchanged: number;
  cancelled: number;
  skipped: Array<{ jobId: string; projectId: string; projectName: string; presetLabel: string; reason: string }>;
  paused: boolean;
}

export function QueueDialog({ state, currentProjectId, currentFolderId, onClose, refresh }: { state: StudioState; currentProjectId?: string; currentFolderId?: string | null; onClose: () => void; refresh: () => Promise<void> }) {
  const [filter, setFilter] = useState<'active' | 'all' | 'errors'>('active');
  const [visibleLimit, setVisibleLimit] = useState(100);
  const [refreshNotice, setRefreshNotice] = useState<{ message: string; skipped: QueueRefreshResult['skipped'] } | null>(null);
  const lockQueueSettings = state.settings.lockQueueSettingsOnEnqueue !== false;
  useEffect(() => { setVisibleLimit(100); }, [filter]);
  const isActiveJob = (status: JobStatus) => status === 'queued' || status === 'running' || status === 'waiting';
  const { activeJobs, errorJobs, allJobsOrdered, activeCountByProject, activeCountByFolder, firstQueuedId, queuedRankById, outdatedJobIds, pendingCount } = useMemo(() => {
    const projectById = new Map<string, Project>();
    const projectFolderById = new Map<string, string>();
    for (const p of state.projects) {
      projectById.set(p.id, p);
      projectFolderById.set(p.id, p.folderId ?? 'unfiled');
    }
    const presetMapByProject = new Map<string, Map<string, Project['presets'][number]>>();
    const getPreset = (p: Project, presetId: string) => {
      let map = presetMapByProject.get(p.id);
      if (!map) {
        map = new Map(p.presets.map(pr => [pr.id, pr]));
        presetMapByProject.set(p.id, map);
      }
      return map.get(presetId);
    };
    const activeList = state.jobs
      .filter(job => isActiveJob(job.status))
      .sort((a, b) => {
        if (a.status === 'running' && b.status !== 'running') return -1;
        if (b.status === 'running' && a.status !== 'running') return 1;
        return (b.priority ?? 0) - (a.priority ?? 0);
      });
    const byProject = new Map<string, number>();
    const byFolder = new Map<string, number>();
    const rankMap = new Map<string, number>();
    const outdatedSet = new Set<string>();
    let nextId: string | null = null;
    let rank = 1;
    let pending = 0;
    for (const job of activeList) {
      byProject.set(job.projectId, (byProject.get(job.projectId) ?? 0) + 1);
      const fKey = projectFolderById.get(job.projectId) ?? 'unfiled';
      byFolder.set(fKey, (byFolder.get(fKey) ?? 0) + 1);
      if (job.status !== 'running') {
        pending++;
        if (!nextId && (job.status === 'queued' || job.status === 'waiting')) nextId = job.id;
        rankMap.set(job.id, rank++);
        const proj = projectById.get(job.projectId);
        const preset = proj ? getPreset(proj, job.presetId) : undefined;
        if (!proj || !preset || !preset.enabled || preset.suppressed || proj.revision !== job.projectRevision || preset.revision !== job.presetRevision) {
          outdatedSet.add(job.id);
        } else if (!lockQueueSettings) {
          const eff = resolveProjectEffectiveSettings(proj, state.settings, state.styles);
          if (
            eff.model !== job.settings.model
            || eff.stylePrompt !== job.settings.stylePrompt
            || eff.qualityPrompt !== job.settings.qualityPrompt
            || eff.suffixPrompt !== job.settings.suffixPrompt
            || eff.negativePrompt !== job.settings.negativePrompt
            || eff.addQualityTags !== job.settings.addQualityTags
            || eff.background !== job.settings.background
            || (eff.background === 'custom' && (eff.backgroundPrompt ?? '') !== (job.settings.backgroundPrompt ?? ''))
            || eff.steps !== job.settings.steps
            || eff.guidance !== job.settings.guidance
            || eff.cfgRescale !== job.settings.cfgRescale
            || eff.sampler !== job.settings.sampler
          ) {
            outdatedSet.add(job.id);
          }
        }
      }
    }
    const errList = state.jobs.filter(job => job.status === 'failed' || job.status === 'uncertain').reverse();
    const allOrdered = [...activeList, ...state.jobs.filter(job => !isActiveJob(job.status)).reverse()];
    return { activeJobs: activeList, errorJobs: errList, allJobsOrdered: allOrdered, activeCountByProject: byProject, activeCountByFolder: byFolder, firstQueuedId: nextId, queuedRankById: rankMap, outdatedJobIds: outdatedSet, pendingCount: pending };
  }, [state.jobs, state.projects, state.styles, state.settings, lockQueueSettings]);
  const activeProjects = useMemo(() => state.projects.filter(p => (activeCountByProject.get(p.id) ?? 0) > 0), [state.projects, activeCountByProject]);
  const [targetProjectId, setTargetProjectId] = useState<string>(() => {
    if (currentProjectId && (activeCountByProject.get(currentProjectId) ?? 0) > 0) return currentProjectId;
    return activeProjects[0]?.id || currentProjectId || state.projects[0]?.id || '';
  });
  const [targetFolderKey, setTargetFolderKey] = useState<string>(() => currentFolderId === null || currentFolderId === undefined ? 'unfiled' : currentFolderId);
  const task = useTask(refresh);
  const handleRefreshQueue = (payload: Record<string, unknown>) => void task.run(async () => {
    const res = await api<QueueRefreshResult>('/api/queue/refresh', 'POST', payload);
    const parts: string[] = [];
    if (res.updated > 0) parts.push(`${res.updated}개 대기 작업을 최신 프롬프트·설정으로 갱신했어요`);
    if (res.cancelled > 0) parts.push(`삭제/비활성 ${res.cancelled}개 취소`);
    if (res.skipped.length > 0) parts.push(`${res.skipped.length}개 건너뜀`);
    const message = parts.length > 0
      ? `${parts.join(' · ')}.${res.unchanged > 0 ? ` (변경 없음 ${res.unchanged}개)` : ''}`
      : res.totalChecked > 0
        ? `대기 작업 ${res.totalChecked}개가 이미 모두 최신 프롬프트·설정 상태예요.`
        : '갱신할 대기 작업이 없어요.';
    setRefreshNotice({ message, skipped: res.skipped });
  });
  const jobs = filter === 'active' ? activeJobs : filter === 'errors' ? errorJobs : allJobsOrdered;
  const visibleJobs = jobs.slice(0, visibleLimit);
  const active = activeJobs.length;
  const outdatedCount = outdatedJobIds.size;
  const historyCount = state.jobs.length - active;
  const activeProjectJobCount = targetProjectId ? (activeCountByProject.get(targetProjectId) ?? 0) : 0;
  const activeProjectPromotableCount = useMemo(
    () => (targetProjectId ? activeJobs.filter(j => j.projectId === targetProjectId && j.status !== 'running').length : 0),
    [activeJobs, targetProjectId],
  );
  const resolvedFolderId = targetFolderKey === 'unfiled' ? null : targetFolderKey;
  const activeFolderJobCount = activeCountByFolder.get(targetFolderKey) ?? 0;
  const orderedProjectsForSelect = useMemo(() => [
    ...activeProjects,
    ...state.projects.filter(p => !activeCountByProject.has(p.id)),
  ], [activeProjects, state.projects, activeCountByProject]);
  return <Dialog className="queue-dialog" title="생성 대기열" subtitle={`${active}개 작업이 대기·진행 중이에요${outdatedCount > 0 ? ` · ${outdatedCount}개 수정됨(갱신 필요)` : ''}${historyCount > 0 ? ` (완료·이전 기록 ${historyCount}개 별도)` : ''}. 완료한 결과는 각 캐릭터에 저장돼요.`} onClose={onClose} footer={<><span className="muted">{state.paused ? '일시정지 상태' : '순서대로 작업 중'}</span>{historyCount > 0 && <Button busy={task.busy} onClick={() => void task.run(() => api('/api/queue/clear', 'POST', { scope: 'history' }))}><Trash2 size={15} />완료 기록 정리 ({historyCount})</Button>}{active > 0 && <Button variant="danger" busy={task.busy} onClick={() => void task.run(() => api('/api/queue/clear', 'POST', { scope: 'active' }))}><Trash2 size={15} />대기 작업 전체 삭제 ({active})</Button>}{pendingCount > 0 && <Button busy={task.busy} className={outdatedCount > 0 ? 'queue-refresh-highlight' : ''} title="대기 중인 작업의 프롬프트·화풍·해상도·레퍼런스·인페인트 마스크를 현재 저장된 최신 내용으로 갱신해요 (순서·1순위·일시정지 유지)" onClick={() => handleRefreshQueue({ scope: 'all' })}><RefreshCw size={15} />{outdatedCount > 0 ? `대기열 갱신 (${outdatedCount})` : '대기열 갱신'}</Button>}<Button busy={task.busy} variant="primary" onClick={() => void task.run(() => api(`/api/queue/${state.paused ? 'resume' : 'pause'}`, 'POST'))}>{state.paused ? <Play size={16} /> : <Pause size={16} />}{state.paused ? '계속 생성' : '일시정지'}</Button></>}>
    <div className={`queue-lock-bar ${lockQueueSettings ? 'locked' : 'unlocked'}`}>
      <LockKeyhole size={14} className="queue-lock-icon" />
      <Toggle
        label={<span className="queue-lock-title">예약 당시 화풍·NAI 설정 고정 <span className={`tag ${lockQueueSettings ? 'accent' : ''}`}>{lockQueueSettings ? '고정 ON' : '자동 반영'}</span></span>}
        hint={lockQueueSettings
          ? '대기열 실행 중 화풍·배경·모델을 바꿔도 이미 예약된 작업은 원래 설정 그대로 생성해요. (다른 설정으로 같은 프리셋 추가 예약 가능)'
          : '화풍·배경·NAI 설정을 저장하면 대기 중인 작업에도 새 설정이 자동으로 반영돼요.'}
        checked={lockQueueSettings}
        onChange={next => void task.run(async () => {
          await api('/api/settings', 'POST', { lockQueueSettingsOnEnqueue: next });
        })}
      />
    </div>
    <div className="filter-tabs" role="tablist" aria-label="대기열 필터">{([['active', `진행·대기 (${active})`], ['errors', `확인 필요${errorJobs.length ? ` (${errorJobs.length})` : ''}`], ['all', `전체 기록 (${state.jobs.length})`]] as const).map(([value, label]) => <button key={value} role="tab" aria-selected={filter === value} className={filter === value ? 'active' : ''} onClick={() => setFilter(value)}>{label}</button>)}</div>
    {active > 0 && <div className="queue-clear-panel">
      <div className="queue-clear-row">
        <select aria-label="대상 캐릭터 선택" value={targetProjectId} onChange={e => setTargetProjectId(e.target.value)}><option value="">캐릭터 선택</option>{orderedProjectsForSelect.map(p => <option key={p.id} value={p.id}>{p.name} (대기 {activeCountByProject.get(p.id) ?? 0}개)</option>)}</select>
        <Button busy={task.busy} disabled={!targetProjectId || activeProjectPromotableCount === 0} title="이 캐릭터의 대기 작업을 최신 프롬프트·설정으로 갱신해요" onClick={() => handleRefreshQueue({ scope: 'project', projectId: targetProjectId })}><RefreshCw size={14} />캐릭터 갱신</Button>
        <Button busy={task.busy} disabled={!targetProjectId || activeProjectPromotableCount === 0} title="이 캐릭터의 대기 이미지를 전부 1순위로 올려요" onClick={() => void task.run(() => api('/api/queue/prioritize', 'POST', { scope: 'project', projectId: targetProjectId }))}><ChevronsUp size={14} />이 캐릭터 1순위</Button>
        <Button variant="danger" busy={task.busy} disabled={!targetProjectId || activeProjectJobCount === 0} onClick={() => void task.run(() => api('/api/queue/clear', 'POST', { scope: 'project', projectId: targetProjectId, activeOnly: true }))}><Trash2 size={14} />캐릭터 대기 삭제 ({activeProjectJobCount})</Button>
      </div>
      <div className="queue-clear-row">
        <select aria-label="삭제할 폴더 선택" value={targetFolderKey} onChange={e => setTargetFolderKey(e.target.value)}><option value="unfiled">미분류 (대기 {activeCountByFolder.get('unfiled') ?? 0}개)</option>{(state.folders ?? []).map(f => <option key={f.id} value={f.id}>{f.name} (대기 {activeCountByFolder.get(f.id) ?? 0}개)</option>)}</select>
        <Button busy={task.busy} disabled={activeFolderJobCount === 0} title="이 폴더의 대기 작업을 최신 프롬프트·설정으로 갱신해요" onClick={() => handleRefreshQueue({ scope: 'folder', folderId: resolvedFolderId })}><RefreshCw size={14} />폴더 갱신</Button>
        <Button variant="danger" busy={task.busy} disabled={activeFolderJobCount === 0} onClick={() => void task.run(() => api('/api/queue/clear', 'POST', { scope: 'folder', folderId: resolvedFolderId, activeOnly: true }))}><Trash2 size={14} />폴더 대기 삭제 ({activeFolderJobCount})</Button>
      </div>
    </div>}
    {refreshNotice && <div className="queue-refresh-notice">
      <div className="queue-refresh-notice-head">
        <span>{refreshNotice.message}</span>
        <button type="button" className="icon-button" aria-label="알림 닫기" onClick={() => setRefreshNotice(null)}><X size={14} /></button>
      </div>
      {refreshNotice.skipped.length > 0 && <ul className="queue-refresh-skipped">{refreshNotice.skipped.slice(0, 8).map(item => <li key={item.jobId}><strong>{item.projectName} / {item.presetLabel}</strong>: {item.reason}</li>)}</ul>}
    </div>}
    <ErrorNotice message={task.error} />
    {jobs.length === 0 ? <EmptyState icon={<ImagePlus size={28} />} title={filter === 'active' ? '기다리는 생성 작업이 없어요' : '해당 작업이 없어요'}>캐릭터나 프리셋의 생성 버튼으로 작업을 추가할 수 있어요.</EmptyState> : <div className="queue-list">{visibleJobs.map(job => {
      const jobRank = queuedRankById.get(job.id);
      const canPromote = job.status === 'queued' || job.status === 'waiting';
      const isNextUp = job.id === firstQueuedId;
      const isOutdated = outdatedJobIds.has(job.id);
      return <div className="queue-row" key={job.id}>
        <div className={`job-marker ${job.status}`} />
        <div className="grow">
          <strong>
            {job.status === 'running' && <span className="queue-rank running">실행 중</span>}
            {jobRank !== undefined && <span className={`queue-rank ${isNextUp ? 'next' : ''}`}>#{jobRank}{isNextUp ? ' 다음' : ''}</span>}
            {(job.priority ?? 0) > 0 && canPromote && <span className="queue-rank boosted">우선</span>}
            {isOutdated && canPromote && <span className="queue-rank outdated">수정됨 · 갱신 필요</span>}
            {job.projectName}<span className="separator">/</span>{job.presetLabel}
          </strong>
          <small>{dateTime(job.createdAt)} · {jobLabels[job.status]}</small>
          <div className="queue-job-meta-tags">
            <span className="queue-meta-pill style" title={job.settings.stylePrompt || job.styleName || '기본 화풍'}>
              <Palette size={10} />{job.styleName || '기본 화풍'}
            </span>
            <span className="queue-meta-pill">{queueBgLabels[job.settings.background] ?? job.settings.background}</span>
            <span className="queue-meta-pill">{formatQueueModel(job.settings.model)}</span>
            <span className="queue-meta-pill mono">{job.settings.width}×{job.settings.height}</span>
          </div>
          {job.error && <p className="error-text">{job.error}</p>}
          {job.status === 'uncertain' && <p className="field-hint">서버에서 생성됐을 수 있어요. 다시 시도하면 추가 생성량이 사용될 수 있어요.</p>}
        </div>
        <div className="queue-row-actions">
          {canPromote && isOutdated && <Button variant="ghost" busy={task.busy} title="이 대기 작업을 최신 프롬프트·설정으로 갱신하기" onClick={() => handleRefreshQueue({ scope: 'job', jobId: job.id })}><RefreshCw size={14} />갱신</Button>}
          {canPromote && <Button variant="ghost" busy={task.busy} disabled={isNextUp} title="이 이미지를 1순위로 올리기" onClick={() => void task.run(() => api('/api/queue/prioritize', 'POST', { scope: 'job', jobId: job.id }))}><ArrowUpToLine size={14} />1순위</Button>}
          {canPromote && <Button variant="ghost" busy={task.busy} title={`‘${job.projectName}’ 캐릭터의 대기 작업을 전부 1순위로 올리기`} onClick={() => void task.run(() => api('/api/queue/prioritize', 'POST', { scope: 'project', projectId: job.projectId }))}><ChevronsUp size={14} />캐릭터 1순위</Button>}
          {isActiveJob(job.status) && <IconButton label="작업 취소" disabled={task.busy} onClick={() => void task.run(() => api(`/api/queue/${job.id}/cancel`, 'POST'))}><X size={17} /></IconButton>}
          {['failed', 'uncertain', 'cancelled'].includes(job.status) && <Button busy={task.busy} onClick={() => void task.run(() => api(`/api/queue/${job.id}/retry`, 'POST'))}><RotateCcw size={15} />다시 시도</Button>}
          <IconButton label="대기열에서 삭제" disabled={task.busy} onClick={() => void task.run(() => api(`/api/queue/${job.id}`, 'DELETE'))}><Trash2 size={15} /></IconButton>
        </div>
      </div>;
    })}{jobs.length > visibleLimit && <div style={{ display: 'flex', justifyContent: 'center', padding: '12px 0' }}><Button variant="ghost" onClick={() => setVisibleLimit(n => n + 100)}>더 보기 ({jobs.length - visibleLimit}개 남음)</Button></div>}</div>}
  </Dialog>;
}
