import { useState } from 'react';
import { FolderPlus, Save, Trash2 } from 'lucide-react';
import type { Project, ProjectFolder } from '../shared/types';
import { api } from './api';
import { Button, Dialog, ErrorNotice, Field, useTask } from './components';

export function FolderSelect({ folders, value, onChange, label = '저장할 폴더', disabled = false }: { folders: ProjectFolder[]; value: string | null; onChange: (id: string | null) => void; label?: string; disabled?: boolean }) {
  const missing = value !== null && !folders.some(folder => folder.id === value);
  return <Field label={label} hint={missing ? '선택한 폴더가 삭제됐어요. 저장할 폴더를 다시 선택해 주세요.' : undefined}><select value={value ?? ''} disabled={disabled} onChange={event => onChange(event.target.value || null)}>{missing && <option value={value!} disabled>삭제된 폴더 · 다시 선택하세요</option>}<option value="">미분류</option>{folders.map(folder => <option value={folder.id} key={folder.id}>{folder.name}</option>)}</select></Field>;
}

export function FolderDialog({ folder, count, onClose, onSaved, onRemoved, refresh }: { folder?: ProjectFolder; count: number; onClose: () => void; onSaved: (folder: ProjectFolder) => void; onRemoved: (id: string) => void; refresh: () => Promise<void> }) {
  const [name, setName] = useState(folder?.name ?? '');
  const [confirmAll, setConfirmAll] = useState(false);
  const task = useTask();
  return <Dialog title={folder ? '폴더 관리' : '폴더 만들기'} subtitle="봇이나 작품별로 캐릭터를 묶어 관리해요." onClose={onClose}>
    <form className="stack" onSubmit={event => { event.preventDefault(); void task.run(async () => { const saved = await api<ProjectFolder>(folder ? `/api/folders/${folder.id}` : '/api/folders', folder ? 'PATCH' : 'POST', { name: name.trim() }); await refresh(); onSaved(saved); }); }}>
      <Field label="폴더 이름"><input required maxLength={160} value={name} onChange={event => setName(event.target.value)} placeholder="예: 혈귀강호" /></Field>
      <ErrorNotice message={task.error} /><div className="button-row end"><Button onClick={onClose}>취소</Button><Button type="submit" variant="primary" busy={task.busy} disabled={!name.trim()}>{folder ? <Save size={16} /> : <FolderPlus size={16} />}{folder ? '이름 저장' : '폴더 만들기'}</Button></div>
    </form>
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
