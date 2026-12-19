import { useEffect, useRef, useState } from 'react';
import { Eraser, FlipHorizontal2, Paintbrush, RotateCcw, Save, Square, Trash2, Undo2 } from 'lucide-react';
import type { InpaintMask } from '../shared/types';
import { api } from './api';
import { Button, Dialog, ErrorNotice, Field, useTask } from './components';

type MaskTool = 'brush' | 'eraser' | 'rect';
const MASK_GRID = 8;

function distSqToSegment(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) {
    const ox = px - x1;
    const oy = py - y1;
    return ox * ox + oy * oy;
  }
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  const ox = px - projX;
  const oy = py - projY;
  return ox * ox + oy * oy;
}

function snapCanvasToGrid(mc: HTMLCanvasElement) {
  const ctx = mc.getContext('2d')!;
  const w = mc.width;
  const h = mc.height;
  const img = ctx.getImageData(0, 0, w, h);
  const d = img.data;
  for (let by = 0; by < h; by += MASK_GRID) {
    const yEnd = Math.min(by + MASK_GRID, h);
    for (let bx = 0; bx < w; bx += MASK_GRID) {
      const xEnd = Math.min(bx + MASK_GRID, w);
      let any = false;
      for (let y = by; y < yEnd && !any; y++) {
        for (let x = bx; x < xEnd; x++) {
          const p = (y * w + x) * 4;
          if (d[p]! >= 128 && d[p + 3]! >= 128) {
            any = true;
            break;
          }
        }
      }
      const val = any ? 255 : 0;
      for (let y = by; y < yEnd; y++) {
        for (let x = bx; x < xEnd; x++) {
          const p = (y * w + x) * 4;
          d[p] = val;
          d[p + 1] = val;
          d[p + 2] = val;
          d[p + 3] = 255;
        }
      }
    }
  }
  ctx.putImageData(img, 0, 0);
}

function snapRectToGrid(
  s: { x: number; y: number },
  pt: { x: number; y: number },
  w: number,
  h: number,
) {
  const x0 = Math.max(0, Math.floor(Math.min(s.x, pt.x) / MASK_GRID) * MASK_GRID);
  const y0 = Math.max(0, Math.floor(Math.min(s.y, pt.y) / MASK_GRID) * MASK_GRID);
  const x1 = Math.min(w, Math.ceil(Math.max(s.x, pt.x) / MASK_GRID) * MASK_GRID);
  const y1 = Math.min(h, Math.ceil(Math.max(s.y, pt.y) / MASK_GRID) * MASK_GRID);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}

export function InpaintMaskEditor({
  baseImageUrl,
  baseWidth = 832,
  baseHeight = 1216,
  baseAssetId,
  initialMask,
  masks,
  refresh,
  onSaved,
  onClose,
}: {
  baseImageUrl?: string | null;
  baseWidth?: number;
  baseHeight?: number;
  baseAssetId?: string | null;
  initialMask?: InpaintMask | null;
  masks: InpaintMask[];
  refresh: () => Promise<void>;
  onSaved: (mask: InpaintMask) => void;
  onClose: () => void;
}) {
  const [tool, setTool] = useState<MaskTool>('brush');
  const [brushSize, setBrushSize] = useState<number>(64);
  const [maskName, setMaskName] = useState<string>(() => initialMask?.name || '새 인페인트 마스크');
  const [dims, setDims] = useState<{ w: number; h: number }>({
    w: initialMask?.width || baseWidth || 832,
    h: initialMask?.height || baseHeight || 1216,
  });
  const [undoCount, setUndoCount] = useState(0);
  const [rectPreview, setRectPreview] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number } | null>(null);
  const task = useTask(refresh);

  const displayRef = useRef<HTMLCanvasElement>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgImgRef = useRef<HTMLImageElement | null>(null);
  const undoStackRef = useRef<ImageData[]>([]);
  const drawingRef = useRef(false);
  const lastPtRef = useRef<{ x: number; y: number } | null>(null);
  const rectStartRef = useRef<{ x: number; y: number } | null>(null);
  const rectCurrentRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);

  const ensureMaskCanvas = (w: number, h: number) => {
    let mc = maskCanvasRef.current;
    if (!mc) {
      mc = document.createElement('canvas');
      maskCanvasRef.current = mc;
    }
    if (mc.width !== w || mc.height !== h) {
      const prev = mc.width > 0 && mc.height > 0 ? mc.toDataURL('image/png') : null;
      mc.width = w;
      mc.height = h;
      const ctx = mc.getContext('2d')!;
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, w, h);
      if (prev) {
        const img = new Image();
        img.onload = () => {
          ctx.imageSmoothingEnabled = false;
          ctx.drawImage(img, 0, 0, w, h);
          snapCanvasToGrid(mc!);
          renderComposite();
        };
        img.src = prev;
      }
    }
    return mc;
  };

  const renderComposite = (previewRect?: { x: number; y: number; w: number; h: number } | null) => {
    const canvas = displayRef.current;
    const mc = maskCanvasRef.current;
    if (!canvas || !mc) return;
    const w = mc.width;
    const h = mc.height;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d')!;
    ctx.clearRect(0, 0, w, h);

    // Checkerboard background (clearly shows transparent V5 PNG regions)
    const cell = Math.max(16, Math.round(Math.min(w, h) / 40));
    ctx.fillStyle = '#e2e8f0';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#cbd5e1';
    for (let y = 0; y < h; y += cell) {
      for (let x = ((y / cell) % 2) * cell; x < w; x += cell * 2) {
        ctx.fillRect(x, y, cell, cell);
      }
    }

    if (bgImgRef.current) {
      ctx.drawImage(bgImgRef.current, 0, 0, w, h);
    }

    // Tint white pixels of maskCanvas in bright translucent rose/magenta so masked region stands out clearly
    const src = mc.getContext('2d')!.getImageData(0, 0, w, h);
    const overlay = ctx.createImageData(w, h);
    const s = src.data;
    const o = overlay.data;
    for (let i = 0; i < s.length; i += 4) {
      if (s[i]! >= 128) {
        o[i] = 236;
        o[i + 1] = 72;
        o[i + 2] = 153;
        o[i + 3] = 148;
      }
    }
    let tmp = overlayCanvasRef.current;
    if (!tmp) {
      tmp = document.createElement('canvas');
      overlayCanvasRef.current = tmp;
    }
    if (tmp.width !== w || tmp.height !== h) {
      tmp.width = w;
      tmp.height = h;
    }
    tmp.getContext('2d')!.putImageData(overlay, 0, 0);
    ctx.drawImage(tmp, 0, 0);

    const activeRect = previewRect !== undefined ? previewRect : rectPreview;
    if (activeRect) {
      ctx.save();
      ctx.fillStyle = 'rgba(236, 72, 153, 0.45)';
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(2, Math.round(w / 300));
      ctx.setLineDash([8, 6]);
      ctx.fillRect(activeRect.x, activeRect.y, activeRect.w, activeRect.h);
      ctx.strokeRect(activeRect.x, activeRect.y, activeRect.w, activeRect.h);
      ctx.restore();
    }
  };

  const pushUndo = () => {
    const mc = maskCanvasRef.current;
    if (!mc) return;
    const snap = mc.getContext('2d')!.getImageData(0, 0, mc.width, mc.height);
    undoStackRef.current.push(snap);
    if (undoStackRef.current.length > 20) undoStackRef.current.shift();
    setUndoCount(undoStackRef.current.length);
  };

  const undo = () => {
    const mc = maskCanvasRef.current;
    const snap = undoStackRef.current.pop();
    if (!mc || !snap) return;
    mc.getContext('2d')!.putImageData(snap, 0, 0);
    setUndoCount(undoStackRef.current.length);
    renderComposite();
  };

  const loadMaskUrl = (url: string, recordUndo = false) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const mc = ensureMaskCanvas(dims.w, dims.h);
      if (recordUndo) pushUndo();
      const ctx = mc.getContext('2d')!;
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = '#000000';
      ctx.fillRect(0, 0, mc.width, mc.height);
      ctx.drawImage(img, 0, 0, mc.width, mc.height);
      snapCanvasToGrid(mc);
      renderComposite();
    };
    img.src = url;
  };

  useEffect(() => {
    const mc = ensureMaskCanvas(dims.w, dims.h);
    const ctx = mc.getContext('2d')!;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, mc.width, mc.height);

    if (baseImageUrl) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        bgImgRef.current = img;
        const nextW = img.naturalWidth || dims.w;
        const nextH = img.naturalHeight || dims.h;
        setDims({ w: nextW, h: nextH });
        const resized = ensureMaskCanvas(nextW, nextH);
        if (initialMask?.url) {
          const mImg = new Image();
          mImg.crossOrigin = 'anonymous';
          mImg.onload = () => {
            const mctx = resized.getContext('2d')!;
            mctx.imageSmoothingEnabled = false;
            mctx.fillStyle = '#000000';
            mctx.fillRect(0, 0, nextW, nextH);
            mctx.drawImage(mImg, 0, 0, nextW, nextH);
            snapCanvasToGrid(resized);
            renderComposite();
          };
          mImg.src = initialMask.url;
        } else {
          renderComposite();
        }
      };
      img.src = baseImageUrl;
    } else if (initialMask?.url) {
      loadMaskUrl(initialMask.url, false);
    } else {
      renderComposite();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseImageUrl, initialMask?.id]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        undo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toCanvasPoint = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = displayRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: ((event.clientX - rect.left) / rect.width) * canvas.width,
      y: ((event.clientY - rect.top) / rect.height) * canvas.height,
    };
  };

  const paintStroke = (from: { x: number; y: number }, to: { x: number; y: number }, erase: boolean) => {
    const mc = maskCanvasRef.current;
    if (!mc) return;
    const ctx = mc.getContext('2d')!;
    // Quantize directly onto NovelAI's 8×8 latent grid so the canvas matches what NAI receives
    // and never leaves partial 8×8 boundary cells (which cause an olive-green border halo).
    const radius = Math.max(MASK_GRID / 2, brushSize / 2);
    const rSq = radius * radius;
    const maxGridX = Math.max(0, Math.ceil(mc.width / MASK_GRID) - 1);
    const maxGridY = Math.max(0, Math.ceil(mc.height / MASK_GRID) - 1);
    const minCellX = Math.max(0, Math.floor((Math.min(from.x, to.x) - radius) / MASK_GRID));
    const maxCellX = Math.min(maxGridX, Math.floor((Math.max(from.x, to.x) + radius) / MASK_GRID));
    const minCellY = Math.max(0, Math.floor((Math.min(from.y, to.y) - radius) / MASK_GRID));
    const maxCellY = Math.min(maxGridY, Math.floor((Math.max(from.y, to.y) + radius) / MASK_GRID));
    ctx.fillStyle = erase ? '#000000' : '#ffffff';
    let painted = false;
    for (let cy = minCellY; cy <= maxCellY; cy++) {
      const py = cy * MASK_GRID + MASK_GRID / 2;
      const cellH = Math.min(MASK_GRID, mc.height - cy * MASK_GRID);
      for (let cx = minCellX; cx <= maxCellX; cx++) {
        const px = cx * MASK_GRID + MASK_GRID / 2;
        if (distSqToSegment(px, py, from.x, from.y, to.x, to.y) <= rSq) {
          const cellW = Math.min(MASK_GRID, mc.width - cx * MASK_GRID);
          ctx.fillRect(cx * MASK_GRID, cy * MASK_GRID, cellW, cellH);
          painted = true;
        }
      }
    }
    if (!painted) {
      const cx = Math.max(0, Math.min(maxGridX, Math.floor(to.x / MASK_GRID)));
      const cy = Math.max(0, Math.min(maxGridY, Math.floor(to.y / MASK_GRID)));
      ctx.fillRect(
        cx * MASK_GRID,
        cy * MASK_GRID,
        Math.min(MASK_GRID, mc.width - cx * MASK_GRID),
        Math.min(MASK_GRID, mc.height - cy * MASK_GRID),
      );
    }
  };

  const handlePointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const pt = toCanvasPoint(event);
    drawingRef.current = true;
    pushUndo();
    if (tool === 'rect') {
      rectStartRef.current = pt;
      const mc = maskCanvasRef.current;
      const r = snapRectToGrid(pt, pt, mc?.width ?? dims.w, mc?.height ?? dims.h);
      rectCurrentRef.current = r;
      setRectPreview(r);
      renderComposite(r);
    } else {
      lastPtRef.current = pt;
      paintStroke(pt, pt, tool === 'eraser');
      renderComposite(null);
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = toCanvasPoint(event);
    setCursorPos(pt);
    if (!drawingRef.current) return;
    if (tool === 'rect' && rectStartRef.current) {
      const s = rectStartRef.current;
      const mc = maskCanvasRef.current;
      const r = snapRectToGrid(s, pt, mc?.width ?? dims.w, mc?.height ?? dims.h);
      rectCurrentRef.current = r;
      setRectPreview(r);
      renderComposite(r);
    } else if (lastPtRef.current) {
      paintStroke(lastPtRef.current, pt, tool === 'eraser');
      lastPtRef.current = pt;
      renderComposite(null);
    }
  };

  const handlePointerUp = () => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    const activeRect = rectCurrentRef.current;
    if (tool === 'rect' && activeRect && maskCanvasRef.current) {
      const ctx = maskCanvasRef.current.getContext('2d')!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(activeRect.x, activeRect.y, activeRect.w, activeRect.h);
      rectCurrentRef.current = null;
      setRectPreview(null);
      rectStartRef.current = null;
      renderComposite(null);
    }
    lastPtRef.current = null;
  };

  const invertMask = () => {
    const mc = maskCanvasRef.current;
    if (!mc) return;
    pushUndo();
    const ctx = mc.getContext('2d')!;
    const img = ctx.getImageData(0, 0, mc.width, mc.height);
    const d = img.data;
    for (let i = 0; i < d.length; i += 4) {
      const v = d[i]! >= 128 ? 0 : 255;
      d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
    }
    ctx.putImageData(img, 0, 0);
    renderComposite();
  };

  const flipHorizontal = () => {
    const mc = maskCanvasRef.current;
    if (!mc) return;
    pushUndo();
    const tmp = document.createElement('canvas');
    tmp.width = mc.width;
    tmp.height = mc.height;
    tmp.getContext('2d')!.drawImage(mc, 0, 0);
    const ctx = mc.getContext('2d')!;
    ctx.save();
    ctx.translate(mc.width, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(tmp, 0, 0);
    ctx.restore();
    snapCanvasToGrid(mc);
    renderComposite();
  };

  const clearMask = () => {
    const mc = maskCanvasRef.current;
    if (!mc) return;
    pushUndo();
    const ctx = mc.getContext('2d')!;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, mc.width, mc.height);
    renderComposite();
  };

  const exportBase64 = () => {
    const mc = maskCanvasRef.current;
    if (!mc) throw new Error('마스크 캔버스가 준비되지 않았어요.');
    snapCanvasToGrid(mc);
    return mc.toDataURL('image/png');
  };

  const saveMask = (overwriteId?: string) => {
    const trimmed = maskName.trim();
    if (!trimmed) {
      task.setError('마스크 이름을 입력해 주세요.');
      return;
    }
    void task.run(async () => {
      const pngBase64 = exportBase64();
      const saved = overwriteId
        ? await api<InpaintMask>(`/api/masks/${overwriteId}`, 'PATCH', {
            name: trimmed,
            pngBase64,
            ...(baseAssetId ? { previewAssetId: baseAssetId } : {}),
          })
        : await api<InpaintMask>('/api/masks', 'POST', {
            name: trimmed,
            pngBase64,
            ...(baseAssetId ? { previewAssetId: baseAssetId } : {}),
          });
      await refresh();
      onSaved(saved);
      onClose();
    });
  };

  const brushCursorStyle = (() => {
    const canvas = displayRef.current;
    if (!canvas || !cursorPos || tool === 'rect') return undefined;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !canvas.width) return undefined;
    const scale = rect.width / canvas.width;
    const diameter = Math.max(6, brushSize * scale);
    return {
      width: `${diameter}px`,
      height: `${diameter}px`,
      left: `${(cursorPos.x / canvas.width) * 100}%`,
      top: `${(cursorPos.y / canvas.height) * 100}%`,
    };
  })();

  return (
    <Dialog
      className="mask-editor-dialog"
      title={initialMask ? `마스크 편집 · ${initialMask.name}` : '인페인트 마스크 그리기'}
      subtitle="분홍색으로 칠한 영역만 AI가 새로 그려요. 칠하지 않은 영역(예: 인물 B·배경)은 원본 그대로 유지돼요."
      onClose={onClose}
      footer={
        <>
          <span className="muted mono">{dims.w} × {dims.h} · 8×8 격자 정렬</span>
          <Button disabled={task.busy} onClick={onClose}>취소</Button>
          {initialMask && (
            <Button busy={task.busy} onClick={() => saveMask(initialMask.id)}>
              <Save size={15} />기존 마스크 덮어쓰기
            </Button>
          )}
          <Button variant="primary" busy={task.busy} onClick={() => saveMask()}>
            <Save size={15} />{initialMask ? '새 마스크로 저장 + 적용' : '보관함에 저장 + 적용'}
          </Button>
        </>
      }
    >
      <div className="stack">
        <div className="mask-toolbar">
          <div className="button-row">
            <Button variant={tool === 'brush' ? 'primary' : 'default'} onClick={() => setTool('brush')}><Paintbrush size={14} />브러시</Button>
            <Button variant={tool === 'rect' ? 'primary' : 'default'} onClick={() => setTool('rect')}><Square size={14} />사각형</Button>
            <Button variant={tool === 'eraser' ? 'primary' : 'default'} onClick={() => setTool('eraser')}><Eraser size={14} />지우개</Button>
          </div>
          {tool !== 'rect' && (
            <label className="mask-brush-slider">
              <span>크기 {brushSize}px</span>
              <input type="range" min={8} max={240} step={8} value={brushSize} onChange={e => setBrushSize(Number(e.target.value))} />
            </label>
          )}
          <div className="button-row">
            <Button variant="ghost" disabled={undoCount === 0} onClick={undo} title="실행 취소 (Ctrl+Z)"><Undo2 size={14} />되돌리기</Button>
            <Button variant="ghost" onClick={invertMask} title="칠한 영역과 안 칠한 영역을 뒤집어요 (A ↔ B)"><RotateCcw size={14} />영역 반전</Button>
            <Button variant="ghost" onClick={flipHorizontal} title="마스크 좌우 반전"><FlipHorizontal2 size={14} />좌우 반전</Button>
            <Button variant="ghost" onClick={clearMask}><Trash2 size={14} />전체 지우기</Button>
          </div>
        </div>

        <div className="form-grid">
          <Field label="마스크 이름 (어느 캐릭터·폴더에서도 재사용 가능)">
            <input value={maskName} onChange={e => setMaskName(e.target.value)} placeholder="예: 투샷_왼쪽A, 얼굴_표정차분" />
          </Field>
          {masks.length > 0 && (
            <Field label="저장된 마스크 불러와 이어 그리기">
              <select defaultValue="" onChange={e => { const m = masks.find(x => x.id === e.target.value); if (m) loadMaskUrl(m.url, true); e.target.value = ''; }}>
                <option value="">보관함에서 불러오기…</option>
                {masks.map(m => <option key={m.id} value={m.id}>{m.name} ({m.width}×{m.height})</option>)}
              </select>
            </Field>
          )}
        </div>

        <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

        <div className="mask-canvas-stage">
          <div className="mask-canvas-wrap">
            <canvas
              ref={displayRef}
              className={`mask-canvas tool-${tool}`}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerLeave={() => { setCursorPos(null); handlePointerUp(); }}
            />
            {brushCursorStyle && <span className={`mask-cursor ${tool === 'eraser' ? 'eraser' : ''}`} style={brushCursorStyle} />}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
