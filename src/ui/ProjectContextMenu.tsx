import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { FolderInput, Trash2 } from 'lucide-react';
import './ProjectContextMenu.css';

export type ProjectMenuPosition = { projectId: string; x: number; y: number; trigger: HTMLButtonElement };

export function ProjectContextMenu({ target, name, busy, onClose, onDelete, onMove }: {
  target: ProjectMenuPosition; name: string; busy: boolean; onClose: () => void; onDelete: (projectId: string) => void; onMove: (projectId: string) => void;
}) {
  const element = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ x: target.x, y: target.y });
  useLayoutEffect(() => {
    const bounds = element.current!.getBoundingClientRect();
    setPosition({ x: Math.max(8, Math.min(target.x, window.innerWidth - bounds.width - 8)), y: Math.max(8, Math.min(target.y, window.innerHeight - bounds.height - 8)) });
    (element.current!.querySelector<HTMLElement>('button:not(:disabled)') ?? element.current)!.focus({ preventScroll: true });
  }, [target]);
  useEffect(() => {
    const closeOutside = (event: PointerEvent) => { if (!element.current?.contains(event.target as Node)) onClose(); };
    const closeScroll = (event: Event) => { if (!element.current?.contains(event.target as Node)) onClose(); };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('scroll', closeScroll, true);
    window.addEventListener('resize', onClose);
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('scroll', closeScroll, true);
      window.removeEventListener('resize', onClose);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);
  return createPortal(<div ref={element} role="menu" tabIndex={-1} aria-label={`${name} 캐릭터 도구`} className="project-quick-menu" style={{ left: position.x, top: position.y }} onContextMenu={event => event.preventDefault()} onKeyDown={event => {
    if (event.key === 'Escape') { event.preventDefault(); onClose(); target.trigger.focus({ preventScroll: true }); }
    else if (event.key === 'Tab') onClose();
    else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { event.preventDefault(); const items = [...element.current!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]; const current = items.indexOf(document.activeElement as HTMLButtonElement); const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (current + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length; items[next]?.focus(); }
  }}>
    <div className="project-menu-name" title={name}>{name}</div>
    <button role="menuitem" disabled={busy} onClick={() => onMove(target.projectId)}><FolderInput size={16} />폴더 이동</button>
    <button role="menuitem" className="danger" disabled={busy} onClick={() => onDelete(target.projectId)}><Trash2 size={16} />캐릭터 삭제</button>
    <p>삭제 확인 후 휴지통으로 이동해요. 언제든 복구할 수 있어요.</p>
  </div>, document.body);
}
