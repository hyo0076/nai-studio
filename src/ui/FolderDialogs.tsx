import { useState } from 'react';
import { Download, FolderPlus, Palette, RotateCcw, Save, Trash2 } from 'lucide-react';
import type { BackgroundMode, Model, Project, ProjectFolder, StylePreset } from '../shared/types';
import { api, bytes, errorMessage } from './api';
import { Button, Dialog, ErrorNotice, Field, useTask } from './components';

interface FolderBundleInfo {
  ok: true;
  filename: string;
  folderName: string;
  characterCount: number;
  fileCount: number;
  totalBytes: number;
  totalBytesStr: string;
  useZip64: boolean;
}

export function FolderBundleDownloadButton({
  folderId,
  disabled = false,
  label = '폴더 내용물 통째로 내보내기 (.zip)',
  onStatus,
  onError,
}: {
  folderId: string | null;
  disabled?: boolean;
  label?: string;
  onStatus?: (message: string) => void;
  onError?: (message: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  async function handleDownload() {
    if (disabled || busy) return;
    setBusy(true);
    setError('');
    setStatus('');
    onError?.('');
    onStatus?.('');
    try {
      const encodedId = folderId ?? 'unfiled';
      const info = await api<FolderBundleInfo>(`/api/folders/${encodedId}/export-bundle/info`);
      const summary = `백업 다운로드 시작됨 · ${info.characterCount}명 · ${info.fileCount.toLocaleString()}개 파일 · ${bytes(info.totalBytes)}${info.useZip64 ? ' (ZIP64)' : ''}`;
      setStatus(summary);
      onStatus?.(summary);
      const link = document.createElement('a');
      link.href = `/api/folders/${encodedId}/export-bundle`;
      link.download = info.filename;
      link.rel = 'noopener';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch (err) {
      const message = errorMessage(err);
      setError(message);
      onError?.(message);
    } finally {
      setBusy(false);
    }
  }

  const externalFeedback = Boolean(onStatus || onError);
  if (externalFeedback) {
    return (
      <Button disabled={disabled} busy={busy} onClick={() => void handleDownload()}>
        <Download size={15} />{busy ? '백업 준비 중…' : label}
      </Button>
    );
  }

  return (
    <div className="stack" style={{ gap: '8px' }}>
      <div className="button-row end">
        <Button disabled={disabled} busy={busy} onClick={() => void handleDownload()}>
          <Download size={15} />{busy ? '백업 준비 중…' : label}
        </Button>
      </div>
      {status && <p className="selection-notice" role="status" style={{ marginBottom: 0 }}>{status}</p>}
      <ErrorNotice message={error} />
    </div>
  );
}

export function FolderSelect({ folders, value, onChange, label = '저장할 폴더', disabled = false }: { folders: ProjectFolder[]; value: string | null; onChange: (id: string | null) => void; label?: string; disabled?: boolean }) {
  const missing = value !== null && !folders.some(folder => folder.id === value);
  return <Field label={label} hint={missing ? '선택한 폴더가 삭제됐어요. 저장할 폴더를 다시 선택해 주세요.' : undefined}><select value={value ?? ''} disabled={disabled} onChange={event => onChange(event.target.value || null)}>{missing && <option value={value!} disabled>삭제된 폴더 · 다시 선택하세요</option>}<option value="">미분류</option>{folders.map(folder => <option value={folder.id} key={folder.id}>{folder.name}</option>)}</select></Field>;
}

export function FolderDialog({ folder, count, styles = [], globalModel, onOpenRollback, onClose, onSaved, onRemoved, refresh }: { folder?: ProjectFolder; count: number; styles?: StylePreset[]; globalModel?: Model; onOpenRollback?: () => void; onClose: () => void; onSaved: (folder: ProjectFolder) => void; onRemoved: (id: string) => void; refresh: () => Promise<void> }) {
  const [name, setName] = useState(folder?.name ?? '');
  const [stylePresetId, setStylePresetId] = useState<string>(folder?.stylePresetId ?? '');
  const [backgroundOverride, setBackgroundOverride] = useState<'' | BackgroundMode>(folder?.backgroundOverride ?? '');
  const [backgroundPromptOverride, setBackgroundPromptOverride] = useState<string>(folder?.backgroundPromptOverride ?? '');
  const [overwriteExisting, setOverwriteExisting] = useState(false);
  const [styleNotice, setStyleNotice] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);
  const task = useTask();
  const effectiveModel = (stylePresetId ? styles.find(s => s.id === stylePresetId)?.generation?.model : undefined) ?? globalModel ?? 'v5-full';
  return <Dialog title={folder ? '폴더 관리' : '폴더 만들기'} subtitle="봇이나 작품별로 캐릭터를 묶고 폴더 화풍·배경·롤백을 관리해요." onClose={onClose}>
    <form className="stack" onSubmit={event => { event.preventDefault(); void task.run(async () => { const saved = await api<ProjectFolder>(folder ? `/api/folders/${folder.id}` : '/api/folders', folder ? 'PATCH' : 'POST', { name: name.trim() }); await refresh(); onSaved(saved); }); }}>
      <Field label="폴더 이름"><input required maxLength={160} value={name} onChange={event => setName(event.target.value)} placeholder="예: 혈귀강호" /></Field>
      <ErrorNotice message={task.error} /><div className="button-row end"><Button onClick={onClose}>취소</Button><Button type="submit" variant="primary" busy={task.busy} disabled={!name.trim()}>{folder ? <Save size={16} /> : <FolderPlus size={16} />}{folder ? '이름 저장' : '폴더 만들기'}</Button></div>
    </form>
    {folder && <section className="form-section" style={{ marginTop: '20px' }}>
      <div className="section-heading">
        <h3>폴더별 화풍 · 배경 지정</h3>
        {onOpenRollback && <Button variant="ghost" onClick={onOpenRollback}><RotateCcw size={14} />폴더 전체 롤백</Button>}
      </div>
      <div className="form-grid">
        <Field
          label="이 폴더의 화풍 프리셋"
          hint={styles.length ? '새 캐릭터에도 기본 상속돼요.' : '[설정 → 화풍·퀄리티]에서 보관 후 선택하세요.'}
        >
          <select value={stylePresetId} onChange={e => { setStylePresetId(e.target.value); setStyleNotice(''); }}>
            <option value="">스튜디오 기본 화풍 사용 (지정 해제)</option>
            {styles.map(s => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </Field>
        <Field
          label="이 폴더의 강제 배경 지정"
          hint={backgroundOverride === 'transparent' && !effectiveModel.startsWith('v5')
            ? '투명 배경은 V5 모델에서 지원돼요.'
            : backgroundOverride === 'ai'
              ? '화풍·전역 설정과 무관하게 프리셋별 AI 배경을 사용해요.'
              : '화풍·스튜디오 기본 배경을 덮어써 강제 적용해요.'}
        >
          <select value={backgroundOverride} onChange={e => { setBackgroundOverride(e.target.value as '' | BackgroundMode); setStyleNotice(''); }}>
            <option value="">화풍·스튜디오 기본 배경 따름</option>
            <option value="white">하양 (흰 배경)</option>
            <option value="transparent" disabled={!effectiveModel.startsWith('v5') && backgroundOverride !== 'transparent'}>투명 배경 · V5</option>
            <option value="ai">AI 지정 (프리셋별 자동)</option>
            <option value="custom">사용자 지정 (직접 태그)</option>
          </select>
        </Field>
      </div>
      {backgroundOverride === 'custom' && (
        <Field label="폴더 사용자 지정 배경 태그" hint="이 폴더 캐릭터들의 모든 프리셋에 공통으로 붙어요.">
          <input value={backgroundPromptOverride} onChange={e => { setBackgroundPromptOverride(e.target.value); setStyleNotice(''); }} placeholder="예: simple background, gradient background, bedroom" spellCheck={false} />
        </Field>
      )}
      <label className="ref-dont-ask-row">
        <input type="checkbox" checked={overwriteExisting} onChange={e => setOverwriteExisting(e.target.checked)} />
        <span>이미 개별 화풍·배경이 지정된 캐릭터 포함 덮어쓰기 (체크 안 하면 미지정 항목만 채워요)</span>
      </label>
      {styleNotice && <p className="selection-notice" role="status">{styleNotice}</p>}
      <div className="button-row end">
        <Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => {
          const res = await api<{ updated: number; skipped: number }>(`/api/folders/${folder.id}/style`, 'POST', {
            stylePresetId: stylePresetId || null,
            backgroundOverride: backgroundOverride || null,
            backgroundPromptOverride: backgroundOverride === 'custom' ? backgroundPromptOverride : '',
            overwriteExisting,
          });
          await refresh();
          setStyleNotice(`화풍·배경 적용 완료: ${res.updated}명 변경됨${res.skipped > 0 ? ` · 기존 유지 ${res.skipped}명` : ''}`);
        })}><Palette size={15} />폴더에 화풍·배경 적용</Button>
      </div>
    </section>}
    {folder && <section className="form-section" style={{ marginTop: '14px' }}>
      <div className="section-heading">
        <h3>폴더 내용물 통째로 내보내기</h3>
      </div>
      <p className="field-hint">이 폴더 안의 캐릭터 시트·프리셋 설정·완성 이미지·참고 이미지를 무압축 스트리밍 ZIP64 파일로 통째로 백업해요. 2GB·4GB 이상 대용량 폴더도 메모리 부담 없이 바로 받을 수 있고, [파일 가져오기 → 폴더 백업 복원]으로 그대로 복원할 수 있어요.</p>
      <FolderBundleDownloadButton folderId={folder.id} disabled={count === 0} />
    </section>}
    {folder && <div className="folder-delete-section">
      <p><strong>폴더만 삭제</strong>하면 캐릭터 {count}명과 에셋은 미분류에 안전하게 남아요.</p>
      <div className="button-row">
        <Button variant="danger" busy={task.busy} onClick={() => void task.run(async () => { await api(`/api/folders/${folder.id}`, 'DELETE'); await refresh(); onRemoved(folder.id); })}><Trash2 size={15} />폴더만 삭제</Button>
        {count > 0 && (!confirmAll ? (
          <Button variant="danger" busy={task.busy} onClick={() => setConfirmAll(true)}><Trash2 size={15} />폴더 + 내부 캐릭터 {count}명 통째로 삭제</Button>
        ) : (
          <Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => { await api(`/api/folders/${folder.id}?deleteProjects=1`, 'DELETE'); await refresh(); onRemoved(folder.id); })}><Trash2 size={15} />정말로 {count}명 모두 삭제 실행</Button>
        ))}
      </div>
    </div>}
  </Dialog>;
}

export function MoveProjectDialog({ project, folders, onClose, onMoved, refresh }: { project: Project; folders: ProjectFolder[]; onClose: () => void; onMoved: (folderId: string | null) => void; refresh: () => Promise<void> }) {
  const [folderId, setFolderId] = useState<string | null>(project.folderId ?? null); const task = useTask();
  const validFolder = folderId === null || folders.some(folder => folder.id === folderId);
  return <Dialog title="캐릭터 폴더 이동" subtitle={project.name} onClose={onClose}>
    <form className="stack" onSubmit={event => { event.preventDefault(); if (!validFolder) return; void task.run(async () => { await api('/api/projects/move', 'POST', { projectIds: [project.id], folderId }); await refresh(); onMoved(folderId); }); }}>
      <FolderSelect folders={folders} value={folderId} onChange={setFolderId} label="이동할 폴더" />
      <p className="field-hint">시트·프리셋·이미지 이력을 그대로 옮겨요.</p><ErrorNotice message={task.error} /><div className="button-row end"><Button onClick={onClose}>취소</Button><Button type="submit" variant="primary" busy={task.busy} disabled={!validFolder || folderId === (project.folderId ?? null)}>이동</Button></div>
    </form>
  </Dialog>;
}
