export type SelectionRect = { x: number; y: number; width: number; height: number };

export function selectionRect(start: { x: number; y: number }, end: { x: number; y: number }): SelectionRect {
  return { x: Math.min(start.x, end.x), y: Math.min(start.y, end.y), width: Math.abs(start.x - end.x), height: Math.abs(start.y - end.y) };
}

export function intersectingIds(rect: SelectionRect, items: { id: string; rect: SelectionRect }[]) {
  return items.filter(item => rect.x < item.rect.x + item.rect.width && rect.x + rect.width > item.rect.x
    && rect.y < item.rect.y + item.rect.height && rect.y + rect.height > item.rect.y).map(item => item.id);
}

export function clickSelection(ids: string[], current: Set<string>, id: string, anchor: string | null, toggle: boolean, range: boolean) {
  if (range && anchor && ids.includes(anchor)) {
    const start = ids.indexOf(anchor), end = ids.indexOf(id);
    return new Set([...(toggle ? current : []), ...ids.slice(Math.min(start, end), Math.max(start, end) + 1)]);
  }
  if (toggle) { const next = new Set(current); if (next.has(id)) next.delete(id); else next.add(id); return next; }
  return new Set([id]);
}

export function marqueeSelection(base: Set<string>, hits: string[], mode: 'replace' | 'add' | 'toggle') {
  if (mode === 'replace') return new Set(hits);
  const result = new Set(base);
  for (const id of hits) { if (mode === 'toggle' && result.has(id)) result.delete(id); else result.add(id); }
  return result;
}
