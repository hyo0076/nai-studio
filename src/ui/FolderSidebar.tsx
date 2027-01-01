import { memo, useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Folder, FolderOpen, LoaderCircle, MoreHorizontal, UserRound } from 'lucide-react';
import type { Asset, Project, ProjectFolder } from '../shared/types';
import type { ProjectMenuPosition } from './ProjectContextMenu';

export const FolderSidebar = memo(function FolderSidebar({ projects, folders, paused, assetMap, activeJobProjectIds, search, selectedFolderId, selectedProjectId, unseenProjectIds, projectMenuProjectId, onFolder, onProject, onManage, onProjectMenu }: {
  projects: Project[];
  folders: ProjectFolder[];
  paused: boolean;
  assetMap: Map<string, Asset>;
  activeJobProjectIds: Set<string>;
  search: string;
  selectedFolderId: string | null | undefined;
  selectedProjectId: string;
  unseenProjectIds?: Set<string>;
  projectMenuProjectId: string | null;
  onFolder: (id: string | null) => void;
  onProject: (id: string) => void;
  onManage: (folder: ProjectFolder) => void;
  onProjectMenu: (menu: ProjectMenuPosition) => void;
}) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem('nai-studio-collapsed-folders') || '[]') as string[]); } catch { return new Set(); }
  });
  useEffect(() => {
    setCollapsed(current => {
      const target = selectedFolderId ?? 'unfiled';
      if (!current.has(target)) return current;
      const next = new Set(current);
      next.delete(target);
      return next;
    });
  }, [selectedFolderId]);

  const projectsByFolder = useMemo(() => {
    const map = new Map<string | null, Project[]>();
    for (const project of projects) {
      const key = project.folderId ?? null;
      const list = map.get(key);
      if (list) list.push(project);
      else map.set(key, [project]);
    }
    return map;
  }, [projects]);

  const projectSummaryMap = useMemo(() => {
    const map = new Map<string, { thumbnail?: Asset; readyCount: number }>();
    for (const item of projects) {
      let thumbnail: Asset | undefined;
      let readyCount = 0;
      for (const slot of item.presets) {
        if (!slot.resultAssetId) continue;
        readyCount++;
        if (!thumbnail) {
          const found = assetMap.get(slot.resultAssetId);
          if (found) thumbnail = found;
        }
      }
      map.set(item.id, { thumbnail, readyCount });
    }
    return map;
  }, [projects, assetMap]);

  const query = search.trim().toLocaleLowerCase();
  const groups = useMemo(
    () => [...folders.map(folder => ({ id: folder.id as string | null, name: folder.name, folder })), { id: null, name: '미분류', folder: undefined }],
    [folders],
  );

  function toggle(key: string) {
    setCollapsed(current => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      localStorage.setItem('nai-studio-collapsed-folders', JSON.stringify([...next]));
      return next;
    });
  }

  let shown = 0;
  return <div className="project-list" aria-label="캐릭터 폴더 목록">{groups.map(group => {
    const children = projectsByFolder.get(group.id) ?? [];
    const visible = query && !group.name.toLocaleLowerCase().includes(query) ? children.filter(project => project.name.toLocaleLowerCase().includes(query)) : children;
    if (query && !visible.length && !group.name.toLocaleLowerCase().includes(query)) return null;
    shown++;
    const key = group.id ?? 'unfiled', expanded = !!query || !collapsed.has(key), selected = selectedFolderId === group.id;
    const folderHasUnseen = !expanded && Boolean(unseenProjectIds?.size) && children.some(child => unseenProjectIds!.has(child.id));
    return <section className={`folder-group ${selected ? 'active-folder' : ''}`} data-folder-id={key} key={key}>
      <div className="folder-heading" onContextMenu={event => { if (group.folder) { event.preventDefault(); onManage(group.folder); } }}>
        <button className="folder-toggle" aria-label={`${group.name} 폴더 ${expanded ? '접기' : '펼치기'}`} aria-expanded={expanded} disabled={!!query} onClick={() => toggle(key)}>{expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</button>
        <button className="folder-name" aria-label={`${group.name} 폴더 선택`} aria-current={selected ? 'true' : undefined} onClick={() => { onFolder(group.id); setCollapsed(current => { if (!current.has(key)) return current; const next = new Set(current); next.delete(key); return next; }); }}>{expanded ? <FolderOpen size={16} /> : <Folder size={16} />}<span title={group.name}>{group.name}</span>{folderHasUnseen && <span className="project-new-dot" aria-label="새로 출력된 이미지 있음" title="새로 출력된 이미지 있음" />}<small>{children.length}</small></button>
        {group.folder && <button className="folder-manage" aria-label={`${group.name} 폴더 관리`} onClick={() => onManage(group.folder!)}><MoreHorizontal size={16} /></button>}
      </div>
      {expanded && <div className="folder-children">{visible.map(item => {
        const summary = projectSummaryMap.get(item.id);
        const thumbnail = summary?.thumbnail;
        const count = summary?.readyCount ?? 0;
        const active = activeJobProjectIds.has(item.id);
        const hasNewImage = Boolean(unseenProjectIds?.has(item.id));
        return <button data-project-id={item.id} className={`project-item ${item.id === selectedProjectId ? 'active' : ''}`} key={item.id} aria-haspopup="menu" aria-expanded={projectMenuProjectId === item.id} onClick={() => onProject(item.id)} onContextMenu={event => { event.preventDefault(); onProjectMenu({ projectId: item.id, x: event.clientX, y: event.clientY, trigger: event.currentTarget }); }} onKeyDown={event => { if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) { event.preventDefault(); const bounds = event.currentTarget.getBoundingClientRect(); onProjectMenu({ projectId: item.id, x: bounds.left + 20, y: bounds.top + 24, trigger: event.currentTarget }); } }}><span className="project-avatar">{thumbnail ? <img src={thumbnail.url} width={40} height={40} alt="" loading="lazy" /> : <UserRound size={19} />}</span><span className="project-item-text"><strong>{item.name}</strong><small>{count} / {item.presets.length} 에셋</small></span>{hasNewImage && <span className="project-new-dot" aria-label="새로 출력된 이미지 있음" title="새로 출력된 이미지 있음" />}{active ? <LoaderCircle size={14} className={paused ? '' : 'spin'} /> : item.id === selectedProjectId ? <ChevronRight size={15} /> : null}</button>;
      })}{!visible.length && <p className="folder-empty">아직 캐릭터가 없어요.</p>}</div>}
    </section>;
  })}{!shown && <p className="sidebar-empty">일치하는 폴더나 캐릭터가 없어요.</p>}</div>;
});
