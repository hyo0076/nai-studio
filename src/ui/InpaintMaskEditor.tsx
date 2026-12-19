import { useEffect, useRef, useState } from 'react';
import { Eraser, FlipHorizontal2, Grid3x3, Hand, Maximize2, Paintbrush, Redo2, RotateCcw, Save, Square, Trash2, Undo2, ZoomIn, ZoomOut } from 'lucide-react';
import type { InpaintMask } from '../shared/types';
import { api } from './api';
import { Button, Dialog, ErrorNotice, Field, useTask } from './components';

type MaskTool = 'brush' | 'eraser' | 'rect' | 'pan';
const MASK_GRID = 8;
const MAX_UNDO_STEPS = 40;
const ZOOM_STEPS = [0.75, 1, 1.5, 2, 3, 4] as const;
const BRUSH_PRESETS = [8, 16, 32, 64, 128] as const;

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
  const [brushSize, setBrushSize] = useState<number>(32);
  const [zoom, setZoom] = useState<number | null>(null); // null = fit to stage
  const [showGrid, setShowGrid] = useState<boolean>(false);
  const [maskOpacity, setMaskOpacity] = useState<number>(58);
  const [spacePanning, setSpacePanning] = useState<boolean>(false);
  const [maskName, setMaskName] = useState<string>(() => initialMask?.name || '새 인페인트 마스크');
  const [dims, setDims] = useState<{ w: number; h: number }>({
    w: initialMask?.width || baseWidth || 832,
    h: initialMask?.height || baseHeight || 1216,
  });
  const [undoCount, setUndoCount] = useState(0);
  const [redoCount, setRedoCount] = useState(0);
  const [rectPreview, setRectPreview] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [cursorPos, setCursorPos] = useState<{ x: number; y: number } | null>(null);
  const [rightErasing, setRightErasing] = useState(false);
  const task = useTask(refresh);

  const stageRef = useRef<HTMLDivElement>(null);
  const displayRef = useRef<HTMLCanvasElement>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const bgImgRef = useRef<HTMLImageElement | null>(null);
  const undoStackRef = useRef<ImageData[]>([]);
  const redoStackRef = useRef<ImageData[]>([]);
  const drawingRef = useRef(false);
  const activeEraseRef = useRef(false);
  const lastPtRef = useRef<{ x: number; y: number } | null>(null);
  const lastCommittedPtRef = useRef<{ x: number; y: number } | null>(null);
  const rectStartRef = useRef<{ x: number; y: number } | null>(null);
  const rectCurrentRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);
  const panRef = useRef<{ startX: number; startY: number; scrollLeft: number; scrollTop: number } | null>(null);
  const spaceDownRef = useRef(false);
  const opacityRef = useRef(maskOpacity);
  const showGridRef = useRef(showGrid);
  const brushSizeRef = useRef(brushSize);

  opacityRef.current = maskOpacity;
  showGridRef.current = showGrid;
  brushSizeRef.current = brushSize;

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
    const alphaByte = Math.round((opacityRef.current / 100) * 255);
    for (let i = 0; i < s.length; i += 4) {
      if (s[i]! >= 128) {
        o[i] = 236;
        o[i + 1] = 72;
        o[i + 2] = 153;
        o[i + 3] = alphaByte;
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

    // Optional 8×8 latent grid guide (visual overlay only; never saved into mask)
    if (showGridRef.current) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.24)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = MASK_GRID; x < w; x += MASK_GRID) {
        ctx.moveTo(x + 0.5, 0);
        ctx.lineTo(x + 0.5, h);
      }
      for (let y = MASK_GRID; y < h; y += MASK_GRID) {
        ctx.moveTo(0, y + 0.5);
        ctx.lineTo(w, y + 0.5);
      }
      ctx.stroke();
      ctx.restore();
    }

    const activeRect = previewRect !== undefined ? previewRect : rectCurrentRef.current;
    if (activeRect) {
      ctx.save();
      ctx.fillStyle = `rgba(236, 72, 153, ${Math.min(0.65, opacityRef.current / 100)})`;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = Math.max(2, Math.round(w / 300));
      ctx.setLineDash([8, 6]);
      ctx.fillRect(activeRect.x, activeRect.y, activeRect.w, activeRect.h);
      ctx.strokeRect(activeRect.x, activeRect.y, activeRect.w, activeRect.h);
      ctx.restore();
    }
  };

  useEffect(() => {
    renderComposite();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [maskOpacity, showGrid]);

  const pushUndo = () => {
    const mc = maskCanvasRef.current;
    if (!mc) return;
    const snap = mc.getContext('2d')!.getImageData(0, 0, mc.width, mc.height);
    undoStackRef.current.push(snap);
    if (undoStackRef.current.length > MAX_UNDO_STEPS) undoStackRef.current.shift();
    redoStackRef.current = [];
    setUndoCount(undoStackRef.current.length);
    setRedoCount(0);
  };

  const undo = () => {
    const mc = maskCanvasRef.current;
    const snap = undoStackRef.current.pop();
    if (!mc || !snap) return;
    const current = mc.getContext('2d')!.getImageData(0, 0, mc.width, mc.height);
    redoStackRef.current.push(current);
    if (redoStackRef.current.length > MAX_UNDO_STEPS) redoStackRef.current.shift();
    mc.getContext('2d')!.putImageData(snap, 0, 0);
    setUndoCount(undoStackRef.current.length);
    setRedoCount(redoStackRef.current.length);
    renderComposite();
  };

  const redo = () => {
    const mc = maskCanvasRef.current;
    const snap = redoStackRef.current.pop();
    if (!mc || !snap) return;
    const current = mc.getContext('2d')!.getImageData(0, 0, mc.width, mc.height);
    undoStackRef.current.push(current);
    if (undoStackRef.current.length > MAX_UNDO_STEPS) undoStackRef.current.shift();
    mc.getContext('2d')!.putImageData(snap, 0, 0);
    setUndoCount(undoStackRef.current.length);
    setRedoCount(redoStackRef.current.length);
    renderComposite();
  };

  const stepZoom = (delta: 1 | -1) => {
    setZoom(prev => {
      if (prev === null) return delta > 0 ? 1.5 : 0.75;
      const idx = ZOOM_STEPS.findIndex(z => z >= prev - 0.001);
      const cur = idx === -1 ? ZOOM_STEPS.length - 1 : idx;
      const next = Math.max(0, Math.min(ZOOM_STEPS.length - 1, cur + delta));
      return ZOOM_STEPS[next]!;
    });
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

  // Keyboard shortcuts: Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z, [ / ] brush size, B / E / R tools, Space pan
  useEffect(() => {
    const isTyping = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      return Boolean(el && ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
    };
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if ((event.ctrlKey || event.metaKey) && key === 'z') {
        event.preventDefault();
        if (event.shiftKey) redo();
        else undo();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && key === 'y') {
        event.preventDefault();
        redo();
        return;
      }
      if (isTyping(event.target)) return;
      if (event.code === 'Space') {
        event.preventDefault();
        if (!spaceDownRef.current) {
          spaceDownRef.current = true;
          setSpacePanning(true);
        }
      } else if (event.key === '[') {
        event.preventDefault();
        setBrushSize(prev => Math.max(MASK_GRID, prev - MASK_GRID));
      } else if (event.key === ']') {
        event.preventDefault();
        setBrushSize(prev => Math.min(240, prev + MASK_GRID));
      } else if (key === 'b') {
        setTool('brush');
      } else if (key === 'e') {
        setTool('eraser');
      } else if (key === 'r') {
        setTool('rect');
      } else if (key === 'g') {
        setShowGrid(prev => !prev);
      } else if (event.key === '0' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        setZoom(null);
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') {
        spaceDownRef.current = false;
        setSpacePanning(false);
        panRef.current = null;
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Ctrl + Wheel zoom inside canvas stage
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      stepZoom(event.deltaY < 0 ? 1 : -1);
    };
    stage.addEventListener('wheel', onWheel, { passive: false });
    return () => stage.removeEventListener('wheel', onWheel);
  }, []);

  const toCanvasPoint = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = displayRef.current!;
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(canvas.width - 0.001, ((event.clientX - rect.left) / rect.width) * canvas.width)),
      y: Math.max(0, Math.min(canvas.height - 0.001, ((event.clientY - rect.top) / rect.height) * canvas.height)),
    };
  };

  const paintStroke = (from: { x: number; y: number }, to: { x: number; y: number }, erase: boolean) => {
    const mc = maskCanvasRef.current;
    if (!mc) return;
    const ctx = mc.getContext('2d')!;
    const size = brushSizeRef.current;
    const maxGridX = Math.max(0, Math.ceil(mc.width / MASK_GRID) - 1);
    const maxGridY = Math.max(0, Math.ceil(mc.height / MASK_GRID) - 1);
    ctx.fillStyle = erase ? '#000000' : '#ffffff';

    // Exact 1-cell precision mode (8px): paint ONLY the single 8×8 cells traversed by the stroke
    if (size <= MASK_GRID) {
      const dist = Math.hypot(to.x - from.x, to.y - from.y);
      const steps = Math.max(1, Math.ceil(dist / (MASK_GRID / 2)));
      for (let i = 0; i <= steps; i++) {
        const t = steps === 0 ? 1 : i / steps;
        const x = from.x + (to.x - from.x) * t;
        const y = from.y + (to.y - from.y) * t;
        const cx = Math.max(0, Math.min(maxGridX, Math.floor(x / MASK_GRID)));
        const cy = Math.max(0, Math.min(maxGridY, Math.floor(y / MASK_GRID)));
        ctx.fillRect(
          cx * MASK_GRID,
          cy * MASK_GRID,
          Math.min(MASK_GRID, mc.width - cx * MASK_GRID),
          Math.min(MASK_GRID, mc.height - cy * MASK_GRID),
        );
      }
      return;
    }

    // Circular brush quantized cleanly onto NovelAI's 8×8 latent grid
    const radius = size / 2;
    const rSq = radius * radius;
    const minCellX = Math.max(0, Math.floor((Math.min(from.x, to.x) - radius) / MASK_GRID));
    const maxCellX = Math.min(maxGridX, Math.floor((Math.max(from.x, to.x) + radius) / MASK_GRID));
    const minCellY = Math.max(0, Math.floor((Math.min(from.y, to.y) - radius) / MASK_GRID));
    const maxCellY = Math.min(maxGridY, Math.floor((Math.max(from.y, to.y) + radius) / MASK_GRID));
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
    // Pan with Space+drag, middle click, or Pan tool
    if (tool === 'pan' || spaceDownRef.current || event.button === 1) {
      const stage = stageRef.current;
      if (stage) {
        panRef.current = {
          startX: event.clientX,
          startY: event.clientY,
          scrollLeft: stage.scrollLeft,
          scrollTop: stage.scrollTop,
        };
      }
      return;
    }

    const pt = toCanvasPoint(event);
    const isRightClick = event.button === 2;
    const isErase = isRightClick || tool === 'eraser';
    activeEraseRef.current = isErase;
    if (isRightClick) setRightErasing(true);
    drawingRef.current = true;
    pushUndo();

    if (tool === 'rect' && !isRightClick) {
      rectStartRef.current = pt;
      const mc = maskCanvasRef.current;
      const r = snapRectToGrid(pt, pt, mc?.width ?? dims.w, mc?.height ?? dims.h);
      rectCurrentRef.current = r;
      setRectPreview(r);
      renderComposite(r);
    } else {
      const startPt = event.shiftKey && lastCommittedPtRef.current ? lastCommittedPtRef.current : pt;
      lastPtRef.current = pt;
      lastCommittedPtRef.current = pt;
      paintStroke(startPt, pt, isErase);
      renderComposite(null);
    }
  };

  const handlePointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (panRef.current && stageRef.current) {
      stageRef.current.scrollLeft = panRef.current.scrollLeft - (event.clientX - panRef.current.startX);
      stageRef.current.scrollTop = panRef.current.scrollTop - (event.clientY - panRef.current.startY);
      return;
    }
    const pt = toCanvasPoint(event);
    setCursorPos(pt);
    if (!drawingRef.current) return;
    if (tool === 'rect' && rectStartRef.current && !activeEraseRef.current) {
      const s = rectStartRef.current;
      const mc = maskCanvasRef.current;
      const r = snapRectToGrid(s, pt, mc?.width ?? dims.w, mc?.height ?? dims.h);
      rectCurrentRef.current = r;
      setRectPreview(r);
      renderComposite(r);
    } else if (lastPtRef.current) {
      paintStroke(lastPtRef.current, pt, activeEraseRef.current);
      lastPtRef.current = pt;
      lastCommittedPtRef.current = pt;
      renderComposite(null);
    }
  };

  const handlePointerUp = () => {
    if (panRef.current) {
      panRef.current = null;
      return;
    }
    setRightErasing(false);
    if (!drawingRef.current) return;
    drawingRef.current = false;
    const activeRect = rectCurrentRef.current;
    if (tool === 'rect' && activeRect && !activeEraseRef.current && maskCanvasRef.current) {
      const ctx = maskCanvasRef.current.getContext('2d')!;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(activeRect.x, activeRect.y, activeRect.w, activeRect.h);
      rectCurrentRef.current = null;
      setRectPreview(null);
      rectStartRef.current = null;
      renderComposite(null);
    }
    lastPtRef.current = null;
    activeEraseRef.current = false;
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

  const isPanMode = tool === 'pan' || spacePanning;
  const brushCursorStyle = (() => {
    if (!cursorPos || isPanMode || (tool === 'rect' && !rightErasing)) return undefined;
    if (!dims.w || !dims.h) return undefined;
    if (brushSize <= MASK_GRID) {
      const cellX = Math.floor(cursorPos.x / MASK_GRID) * MASK_GRID;
      const cellY = Math.floor(cursorPos.y / MASK_GRID) * MASK_GRID;
      return {
        width: `${(MASK_GRID / dims.w) * 100}%`,
        height: `${(MASK_GRID / dims.h) * 100}%`,
        left: `${(cellX / dims.w) * 100}%`,
        top: `${(cellY / dims.h) * 100}%`,
        transform: 'none',
        borderRadius: '0px',
      };
    }
    return {
      width: `${(brushSize / dims.w) * 100}%`,
      height: `${(brushSize / dims.h) * 100}%`,
      left: `${(cursorPos.x / dims.w) * 100}%`,
      top: `${(cursorPos.y / dims.h) * 100}%`,
    };
  })();

  const canvasZoomStyle = zoom !== null
    ? {
        width: `${Math.round(dims.w * zoom)}px`,
        height: `${Math.round(dims.h * zoom)}px`,
        imageRendering: (zoom >= 2 ? 'pixelated' : 'auto') as React.CSSProperties['imageRendering'],
      }
    : undefined;

  return (
    <Dialog
      className="mask-editor-dialog"
      title={initialMask ? `마스크 편집 · ${initialMask.name}` : '인페인트 마스크 그리기'}
      subtitle="분홍색으로 칠한 영역만 AI가 새로 그려요. 확대해서 8px(1칸) 브러시와 우클릭 지우개로 세밀하게 다듬을 수 있어요."
      onClose={onClose}
      footer={
        <>
          <span className="muted mono">{dims.w} × {dims.h} · 8×8 격자 정렬{rectPreview ? ` · 선택 ${rectPreview.w}×${rectPreview.h}` : ''}</span>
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
        <div className="mask-toolbar-stack">
          <div className="mask-toolbar">
            <div className="button-row">
              <Button variant={tool === 'brush' ? 'primary' : 'default'} onClick={() => setTool('brush')} title="브러시 (단축키 B)"><Paintbrush size={14} />브러시</Button>
              <Button variant={tool === 'eraser' ? 'primary' : 'default'} onClick={() => setTool('eraser')} title="지우개 (단축키 E · 우클릭 드래그로 즉시 지우기)"><Eraser size={14} />지우개</Button>
              <Button variant={tool === 'rect' ? 'primary' : 'default'} onClick={() => setTool('rect')} title="사각형 영역 채우기 (단축키 R)"><Square size={14} />사각형</Button>
              <Button variant={tool === 'pan' ? 'primary' : 'default'} onClick={() => setTool('pan')} title="확대 화면 이동 (Space + 드래그 / 휠클릭)"><Hand size={14} />이동</Button>
            </div>
            <div className="button-row">
              <Button disabled={undoCount === 0} onClick={undo} title="되돌리기 (Ctrl+Z)"><Undo2 size={14} />되돌리기{undoCount > 0 ? ` (${undoCount})` : ''}</Button>
              <Button disabled={redoCount === 0} onClick={redo} title="다시 실행 (Ctrl+Y / Ctrl+Shift+Z)"><Redo2 size={14} />다시 실행{redoCount > 0 ? ` (${redoCount})` : ''}</Button>
            </div>
            <div className="button-row">
              <Button variant="ghost" onClick={invertMask} title="칠한 영역과 안 칠한 영역을 뒤집어요 (A ↔ B)"><RotateCcw size={14} />영역 반전</Button>
              <Button variant="ghost" onClick={flipHorizontal} title="마스크 좌우 반전"><FlipHorizontal2 size={14} />좌우 반전</Button>
              <Button variant="ghost" onClick={clearMask} title="칠한 마스크를 모두 비워요 (되돌리기 가능)"><Trash2 size={14} />전체 지우기</Button>
            </div>
          </div>

          <div className="mask-toolbar mask-toolbar-secondary">
            <div className="mask-brush-controls">
              <label className="mask-brush-slider">
                <span>크기 <strong>{brushSize}px</strong>{brushSize === MASK_GRID ? ' (1칸)' : ''}</span>
                <input type="range" min={MASK_GRID} max={240} step={MASK_GRID} value={brushSize} onChange={e => setBrushSize(Number(e.target.value))} />
              </label>
              <div className="mask-size-chips" aria-label="빠른 브러시 크기">
                {BRUSH_PRESETS.map(sz => (
                  <button
                    key={sz}
                    type="button"
                    className={`mask-size-chip ${brushSize === sz ? 'active' : ''}`}
                    onClick={() => setBrushSize(sz)}
                    title={sz === MASK_GRID ? 'NovelAI 최소 1칸 (8×8px) 초정밀 브러시' : `${sz}px`}
                  >
                    {sz === MASK_GRID ? '1칸(8)' : sz}
                  </button>
                ))}
              </div>
            </div>

            <div className="mask-view-controls">
              <div className="button-row">
                <Button variant="ghost" onClick={() => stepZoom(-1)} title="축소 (Ctrl+휠 아래)"><ZoomOut size={14} /></Button>
                <span className="mono mask-zoom-label">{zoom === null ? '맞춤' : `${Math.round(zoom * 100)}%`}</span>
                <Button variant="ghost" onClick={() => stepZoom(1)} title="확대 (Ctrl+휠 위)"><ZoomIn size={14} /></Button>
                <Button variant={zoom === null ? 'primary' : 'ghost'} onClick={() => setZoom(null)} title="화면에 맞춤 (Ctrl+0)"><Maximize2 size={13} />맞춤</Button>
                <Button variant={showGrid ? 'primary' : 'ghost'} onClick={() => setShowGrid(prev => !prev)} title="8×8 격자 가이드 표시 (단축키 G)"><Grid3x3 size={14} />격자</Button>
              </div>
              <label className="mask-brush-slider">
                <span>투명도 {maskOpacity}%</span>
                <input type="range" min={20} max={85} step={5} value={maskOpacity} onChange={e => setMaskOpacity(Number(e.target.value))} />
              </label>
            </div>
          </div>

          <p className="mask-shortcut-hint">
            좌클릭: 칠하기 · <strong>우클릭 드래그: 즉시 지우개</strong> · <strong>Shift+클릭: 직선</strong> · <code>[</code>/<code>]</code>: 크기(1칸) · <code>Ctrl+휠</code>: 확대 · <code>Space+드래그</code>: 화면 이동 · <code>Ctrl+Z</code>/<code>Y</code>: 되돌리기/다시 실행
          </p>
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

        <div ref={stageRef} className="mask-canvas-stage">
          <div className="mask-canvas-wrap">
            <canvas
              ref={displayRef}
              style={canvasZoomStyle}
              className={`mask-canvas ${zoom !== null ? 'zoomed' : 'fit'} ${isPanMode ? 'tool-pan' : `tool-${tool}`}`}
              onContextMenu={e => e.preventDefault()}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerLeave={() => { setCursorPos(null); handlePointerUp(); }}
            />
            {brushCursorStyle && <span className={`mask-cursor ${tool === 'eraser' || rightErasing ? 'eraser' : ''}`} style={brushCursorStyle} />}
          </div>
        </div>
      </div>
    </Dialog>
  );
}
