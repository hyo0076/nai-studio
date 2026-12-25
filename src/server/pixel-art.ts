import sharp from 'sharp';
import type { PixelArtFormat, PixelArtOptions, PixelArtPaletteMode } from '../shared/types.js';

type RGB = readonly [number, number, number];

export interface PixelArtResult {
  buffer: Buffer;
  width: number;
  height: number;
  gridWidth: number;
  gridHeight: number;
  scale: number;
  paletteSize: number;
  format: PixelArtFormat;
  mime: 'image/webp' | 'image/png';
}

const FIXED_PALETTES: Record<Exclude<PixelArtPaletteMode, 'auto'>, readonly RGB[]> = {
  // Classic DMG / Game Boy 4-shade olive-green palette (balanced 4-step luminance contrast)
  gameboy: [
    [15, 56, 15],
    [48, 98, 48],
    [139, 172, 15],
    [202, 220, 159],
  ],
  // Official PICO-8 16-color palette
  pico8: [
    [0, 0, 0], [29, 43, 83], [126, 37, 83], [0, 135, 81],
    [171, 82, 54], [95, 87, 79], [194, 195, 199], [255, 241, 232],
    [255, 0, 77], [255, 163, 0], [255, 236, 39], [0, 228, 54],
    [41, 173, 255], [131, 118, 156], [255, 119, 168], [255, 204, 170],
  ],
  // Curated 32-color classic NES / Famicom-inspired sprite palette
  nes: [
    [12, 12, 16], [56, 56, 66], [124, 124, 124], [188, 188, 188], [248, 248, 248],
    [116, 16, 24], [184, 32, 36], [248, 88, 96], [248, 164, 176], [252, 216, 200],
    [120, 60, 24], [184, 108, 40], [248, 168, 72], [252, 224, 128], [248, 240, 184],
    [20, 84, 24], [32, 148, 44], [116, 212, 68], [184, 244, 148],
    [16, 84, 96], [32, 156, 168], [104, 216, 224], [184, 244, 248],
    [20, 36, 116], [36, 88, 204], [96, 152, 252], [176, 208, 252],
    [76, 24, 116], [136, 52, 196], [200, 120, 248], [244, 188, 252],
    [156, 40, 108],
  ],
  // Curated 24-color soft anime pastel pixel palette
  pastel: [
    [34, 28, 44], [68, 56, 82], [116, 102, 130], [176, 168, 186], [248, 246, 252],
    [255, 232, 218], [248, 202, 180], [224, 158, 138], [172, 104, 92],
    [255, 192, 214], [244, 134, 174], [204, 78, 122],
    [255, 226, 156], [246, 186, 108], [202, 136, 76],
    [196, 242, 198], [126, 208, 154], [66, 144, 108],
    [188, 232, 255], [118, 186, 244], [66, 118, 194],
    [218, 196, 255], [164, 132, 228], [108, 78, 164],
  ],
};

// Standard 4x4 ordered Bayer threshold matrix (0..15)
const BAYER_4X4 = [
  [0, 8, 2, 10],
  [12, 4, 14, 6],
  [3, 11, 1, 9],
  [15, 7, 13, 5],
] as const;

function clampByte(v: number): number {
  return v <= 0 ? 0 : v >= 255 ? 255 : Math.round(v);
}

/**
 * Perceptual Redmean-weighted squared RGB distance.
 * Preserves anime skin tones, eye hue shifts, and outline contrast far better than raw Euclidean RGB.
 */
function colorDistSq(r1: number, g1: number, b1: number, r2: number, g2: number, b2: number): number {
  const rMean = (r1 + r2) * 0.5;
  const dr = r1 - r2;
  const dg = g1 - g2;
  const db = b1 - b2;
  return (2 + rMean / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rMean) / 256) * db * db;
}

function nearestColorIndex(r: number, g: number, b: number, palette: readonly RGB[]): number {
  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < palette.length; i++) {
    const p = palette[i]!;
    const d = colorDistSq(r, g, b, p[0], p[1], p[2]);
    if (d < bestDist) {
      bestDist = d;
      bestIdx = i;
      if (d === 0) break;
    }
  }
  return bestIdx;
}

interface ColorEntry { r: number; g: number; b: number; weight: number }

/**
 * Adaptive palette extraction using weighted Median-Cut + 4-pass perceptual K-means refinement.
 */
function extractAdaptivePalette(rgba: Uint8Array, targetColors: number): RGB[] {
  // Collapse identical RGB values (quantized to 6-bit/channel = 64 levels to keep unique count compact & fast)
  const hist = new Map<number, ColorEntry>();
  for (let i = 0; i < rgba.length; i += 4) {
    if (rgba[i + 3]! < 128) continue;
    const r = rgba[i]!;
    const g = rgba[i + 1]!;
    const b = rgba[i + 2]!;
    const key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    const existing = hist.get(key);
    if (existing) {
      const nextW = existing.weight + 1;
      existing.r += (r - existing.r) / nextW;
      existing.g += (g - existing.g) / nextW;
      existing.b += (b - existing.b) / nextW;
      existing.weight = nextW;
    } else {
      hist.set(key, { r, g, b, weight: 1 });
    }
  }

  const entries = [...hist.values()];
  if (entries.length === 0) return [[0, 0, 0]];
  if (entries.length <= targetColors) {
    return entries.map(e => [clampByte(e.r), clampByte(e.g), clampByte(e.b)] as const);
  }

  interface Bucket {
    items: ColorEntry[];
    totalWeight: number;
    score: number;
    splitAxis: 0 | 1 | 2;
  }

  const buildBucket = (items: ColorEntry[]): Bucket => {
    let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
    let totalWeight = 0;
    for (const c of items) {
      if (c.r < minR) minR = c.r;
      if (c.r > maxR) maxR = c.r;
      if (c.g < minG) minG = c.g;
      if (c.g > maxG) maxG = c.g;
      if (c.b < minB) minB = c.b;
      if (c.b > maxB) maxB = c.b;
      totalWeight += c.weight;
    }
    const rangeR = (maxR - minR) * 1.0;
    const rangeG = (maxG - minG) * 1.25; // emphasize green perceptual channel
    const rangeB = (maxB - minB) * 0.9;
    let splitAxis: 0 | 1 | 2 = 1;
    let maxRange = rangeG;
    if (rangeR > maxRange) { maxRange = rangeR; splitAxis = 0; }
    if (rangeB > maxRange) { maxRange = rangeB; splitAxis = 2; }
    // Balance population and range so both dominant surfaces and vivid accent details (eyes/ribbons) get palette entries
    const score = items.length > 1 ? maxRange * Math.pow(totalWeight, 0.35) : 0;
    return { items, totalWeight, score, splitAxis };
  };

  const buckets: Bucket[] = [buildBucket(entries)];
  while (buckets.length < targetColors) {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < buckets.length; i++) {
      const b = buckets[i]!;
      if (b.score > bestScore && b.items.length > 1) {
        bestScore = b.score;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;
    const target = buckets.splice(bestIdx, 1)[0]!;
    const axis = target.splitAxis;
    target.items.sort((a, b) => (axis === 0 ? a.r - b.r : axis === 1 ? a.g - b.g : a.b - b.b));

    const halfWeight = target.totalWeight * 0.5;
    let acc = 0;
    let splitAt = 1;
    for (let i = 0; i < target.items.length - 1; i++) {
      acc += target.items[i]!.weight;
      if (acc >= halfWeight) {
        splitAt = i + 1;
        break;
      }
    }
    const left = target.items.slice(0, splitAt);
    const right = target.items.slice(splitAt);
    if (left.length) buckets.push(buildBucket(left));
    if (right.length) buckets.push(buildBucket(right));
  }

  let centroids: [number, number, number][] = buckets.map(b => {
    let sr = 0, sg = 0, sb = 0, sw = 0;
    for (const c of b.items) {
      sr += c.r * c.weight;
      sg += c.g * c.weight;
      sb += c.b * c.weight;
      sw += c.weight;
    }
    return sw > 0 ? [sr / sw, sg / sw, sb / sw] : [0, 0, 0];
  });

  // 4-iteration weighted K-means refinement for cleaner color clusters
  const k = centroids.length;
  for (let iter = 0; iter < 4; iter++) {
    const sumR = new Float64Array(k);
    const sumG = new Float64Array(k);
    const sumB = new Float64Array(k);
    const sumW = new Float64Array(k);
    for (const c of entries) {
      const idx = nearestColorIndex(c.r, c.g, c.b, centroids);
      sumR[idx]! += c.r * c.weight;
      sumG[idx]! += c.g * c.weight;
      sumB[idx]! += c.b * c.weight;
      sumW[idx]! += c.weight;
    }
    let moved = false;
    for (let i = 0; i < k; i++) {
      const w = sumW[i]!;
      if (w > 0) {
        const nr = sumR[i]! / w;
        const ng = sumG[i]! / w;
        const nb = sumB[i]! / w;
        const prev = centroids[i]!;
        if (Math.abs(nr - prev[0]) > 0.4 || Math.abs(ng - prev[1]) > 0.4 || Math.abs(nb - prev[2]) > 0.4) {
          moved = true;
        }
        centroids[i] = [nr, ng, nb];
      }
    }
    if (!moved) break;
  }

  // Deduplicate rounded RGB entries
  const seen = new Set<number>();
  const finalPalette: RGB[] = [];
  for (const [r, g, b] of centroids) {
    const rr = clampByte(r);
    const gg = clampByte(g);
    const bb = clampByte(b);
    const code = (rr << 16) | (gg << 8) | bb;
    if (!seen.has(code)) {
      seen.add(code);
      finalPalette.push([rr, gg, bb]);
    }
  }
  return finalPalette.length ? finalPalette : [[0, 0, 0]];
}

function bayerSpreadForPalette(paletteSize: number): number {
  if (paletteSize <= 4) return 52;
  if (paletteSize <= 8) return 42;
  if (paletteSize <= 16) return 32;
  if (paletteSize <= 32) return 22;
  if (paletteSize <= 64) return 16;
  return 12;
}

/**
 * Add a cohesive 1-pixel dark pixel-art outline on transparent pixels adjacent (4-connected)
 * to opaque sprite pixels. No-op when the image has no transparent pixels (e.g., solid backdrop).
 */
function applySpriteOutline(rgba: Uint8Array, width: number, height: number, palette: readonly RGB[]): void {
  let hasTransparent = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i]! < 128) { hasTransparent = true; break; }
  }
  if (!hasTransparent) return;

  const isOpaque = new Uint8Array(width * height);
  for (let p = 0; p < width * height; p++) {
    isOpaque[p] = rgba[p * 4 + 3]! >= 128 ? 1 : 0;
  }

  const dirs = [[-1, 0], [1, 0], [0, -1], [0, 1]] as const;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const p = y * width + x;
      if (isOpaque[p]) continue;
      let sumR = 0, sumG = 0, sumB = 0, cnt = 0;
      for (const [dx, dy] of dirs) {
        const nx = x + dx;
        const ny = y + dy;
        if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
        const np = ny * width + nx;
        if (isOpaque[np]) {
          sumR += rgba[np * 4]!;
          sumG += rgba[np * 4 + 1]!;
          sumB += rgba[np * 4 + 2]!;
          cnt++;
        }
      }
      if (cnt === 0) continue;
      // Compute dark tinted outline derived from adjacent pixel tone, snapped to darkest harmonic color
      const dr = clampByte((sumR / cnt) * 0.24);
      const dg = clampByte((sumG / cnt) * 0.22);
      const db = clampByte((sumB / cnt) * 0.28);
      const idx = nearestColorIndex(dr, dg, db, palette);
      const chosen = palette[idx]!;
      const chosenLum = chosen[0] * 0.299 + chosen[1] * 0.587 + chosen[2] * 0.114;
      // If the palette has no sufficiently dark color (e.g. bright-only image), use the harmonic dark tint directly
      const outColor = chosenLum <= 95 ? chosen : ([Math.min(dr, 44), Math.min(dg, 40), Math.min(db, 54)] as const);
      const off = p * 4;
      rgba[off] = outColor[0];
      rgba[off + 1] = outColor[1];
      rgba[off + 2] = outColor[2];
      rgba[off + 3] = 255;
    }
  }
}

export async function convertToPixelArt(inputBuffer: Buffer, options: PixelArtOptions): Promise<PixelArtResult> {
  const gridSize = Math.max(24, Math.min(320, Math.round(options.gridSize || 112)));
  const targetColors = Math.max(4, Math.min(128, Math.round(options.colors || 32)));
  const requestedScale = Math.max(1, Math.min(8, Math.round(options.scale || 4)));
  const format: PixelArtFormat = options.format === 'png' ? 'png' : 'webp';
  const hardAlpha = options.hardAlpha !== false;
  const vividness = Math.max(0, Math.min(1, options.vividness ?? 0.35));

  // 1. Auto-orient and read source dimensions
  const oriented = sharp(inputBuffer, { limitInputPixels: 64 * 1024 * 1024, failOn: 'error' }).rotate();
  const meta = await oriented.metadata();
  const srcW = meta.width ?? 64;
  const srcH = meta.height ?? 64;

  // Preserve exact aspect ratio without enlarging beyond source pixels
  const longest = Math.max(srcW, srcH);
  const ratio = longest > gridSize ? gridSize / longest : 1;
  const gridW = Math.max(8, Math.round(srcW * ratio));
  const gridH = Math.max(8, Math.round(srcH * ratio));

  // 2. Subtle pre-sharpen + contrast/saturation boost so eyes & lineart survive downscaling cleanly
  let pre = sharp(inputBuffer, { limitInputPixels: 64 * 1024 * 1024, failOn: 'error' }).rotate().ensureAlpha();
  if (vividness > 0) {
    const contrast = 1 + vividness * 0.14;
    const offset = -(vividness * 0.07 * 255);
    pre = pre
      .modulate({ saturation: 1 + vividness * 0.25 })
      .linear(contrast, offset)
      .sharpen({ sigma: 0.85 });
  }

  const rawBuffer = await pre
    .resize(gridW, gridH, { fit: 'fill', kernel: sharp.kernel.mitchell })
    .raw()
    .toBuffer();

  const rgba = new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);

  // 3. Hard alpha cleanup for crisp sprite edges (no muddy half-transparent fringe)
  if (hardAlpha) {
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3]! >= 128) {
        rgba[i + 3] = 255;
      } else {
        rgba[i] = 0;
        rgba[i + 1] = 0;
        rgba[i + 2] = 0;
        rgba[i + 3] = 0;
      }
    }
  }

  // 4. Resolve palette (adaptive or classic fixed retro palette)
  const palette: readonly RGB[] = options.palette === 'auto'
    ? extractAdaptivePalette(rgba, targetColors)
    : FIXED_PALETTES[options.palette];

  // 5. Quantize + Dither
  if (options.palette === 'gameboy') {
    // Monochrome 4-shade DMG palette MUST map by perceptual luminance (not raw RGB distance)
    // so skin, hair, highlights, and lineart utilize all 4 olive shades with crisp contrast.
    const lums = new Float32Array(gridW * gridH);
    const opaqueLums: number[] = [];
    for (let p = 0; p < gridW * gridH; p++) {
      const off = p * 4;
      const lum = rgba[off]! * 0.299 + rgba[off + 1]! * 0.587 + rgba[off + 2]! * 0.114;
      lums[p] = lum;
      if (rgba[off + 3]! >= 128) opaqueLums.push(lum);
    }
    opaqueLums.sort((a, b) => a - b);
    const lo = opaqueLums.length > 16 ? opaqueLums[Math.floor(opaqueLums.length * 0.04)]! : 0;
    const hi = opaqueLums.length > 16 ? opaqueLums[Math.floor(opaqueLums.length * 0.96)]! : 255;
    const span = Math.max(40, hi - lo);
    for (let p = 0; p < gridW * gridH; p++) {
      const rawL = lums[p]!;
      const stretched = Math.max(0, Math.min(255, ((rawL - lo) / span) * 255));
      // Blend 70% percentile stretch + 30% raw luminance so solid-color images still look natural
      lums[p] = stretched * 0.7 + rawL * 0.3;
    }

    if (options.dither === 'floyd') {
      const damp = 0.8;
      const addErr = (nx: number, ny: number, err: number, w: number) => {
        if (nx < 0 || nx >= gridW || ny < 0 || ny >= gridH) return;
        const np = ny * gridW + nx;
        if (rgba[np * 4 + 3]! < 128) return;
        lums[np] = lums[np]! + err * w;
      };
      for (let y = 0; y < gridH; y++) {
        for (let x = 0; x < gridW; x++) {
          const p = y * gridW + x;
          const off = p * 4;
          if (rgba[off + 3]! < 128) continue;
          const oldL = lums[p]!;
          const idx = Math.max(0, Math.min(3, Math.round((oldL / 255) * 3)));
          const chosen = palette[idx]!;
          rgba[off] = chosen[0];
          rgba[off + 1] = chosen[1];
          rgba[off + 2] = chosen[2];
          const err = (oldL - (idx / 3) * 255) * damp;
          addErr(x + 1, y, err, 7 / 16);
          addErr(x - 1, y + 1, err, 3 / 16);
          addErr(x, y + 1, err, 5 / 16);
          addErr(x + 1, y + 1, err, 1 / 16);
        }
      }
    } else {
      const spread = options.dither === 'bayer' ? 56 : 0;
      for (let y = 0; y < gridH; y++) {
        const bRow = BAYER_4X4[y & 3]!;
        for (let x = 0; x < gridW; x++) {
          const p = y * gridW + x;
          const off = p * 4;
          if (rgba[off + 3]! < 128) continue;
          const delta = spread ? (bRow[x & 3]! / 16 - 0.5) * spread : 0;
          const val = Math.max(0, Math.min(255, lums[p]! + delta));
          const idx = Math.max(0, Math.min(3, Math.round((val / 255) * 3)));
          const chosen = palette[idx]!;
          rgba[off] = chosen[0];
          rgba[off + 1] = chosen[1];
          rgba[off + 2] = chosen[2];
        }
      }
    }
  } else if (options.dither === 'floyd') {
    const work = new Float32Array(gridW * gridH * 3);
    for (let p = 0; p < gridW * gridH; p++) {
      work[p * 3] = rgba[p * 4]!;
      work[p * 3 + 1] = rgba[p * 4 + 1]!;
      work[p * 3 + 2] = rgba[p * 4 + 2]!;
    }
    const damp = 0.78; // lightly damped to avoid noisy speckle on smooth anime skin
    const distribute = (nx: number, ny: number, er: number, eg: number, eb: number, weight: number) => {
      if (nx < 0 || nx >= gridW || ny < 0 || ny >= gridH) return;
      const np = ny * gridW + nx;
      if (rgba[np * 4 + 3]! < 128) return;
      work[np * 3] = work[np * 3]! + er * weight;
      work[np * 3 + 1] = work[np * 3 + 1]! + eg * weight;
      work[np * 3 + 2] = work[np * 3 + 2]! + eb * weight;
    };
    for (let y = 0; y < gridH; y++) {
      for (let x = 0; x < gridW; x++) {
        const p = y * gridW + x;
        const off = p * 4;
        if (rgba[off + 3]! < 128) continue;
        const oldR = work[p * 3]!;
        const oldG = work[p * 3 + 1]!;
        const oldB = work[p * 3 + 2]!;
        const chosen = palette[nearestColorIndex(clampByte(oldR), clampByte(oldG), clampByte(oldB), palette)]!;
        rgba[off] = chosen[0];
        rgba[off + 1] = chosen[1];
        rgba[off + 2] = chosen[2];
        const er = (oldR - chosen[0]) * damp;
        const eg = (oldG - chosen[1]) * damp;
        const eb = (oldB - chosen[2]) * damp;
        distribute(x + 1, y, er, eg, eb, 7 / 16);
        distribute(x - 1, y + 1, er, eg, eb, 3 / 16);
        distribute(x, y + 1, er, eg, eb, 5 / 16);
        distribute(x + 1, y + 1, er, eg, eb, 1 / 16);
      }
    }
  } else if (options.dither === 'bayer') {
    const spread = bayerSpreadForPalette(palette.length);
    for (let y = 0; y < gridH; y++) {
      const bRow = BAYER_4X4[y & 3]!;
      for (let x = 0; x < gridW; x++) {
        const off = (y * gridW + x) * 4;
        if (rgba[off + 3]! < 128) continue;
        const delta = (bRow[x & 3]! / 16 - 0.5) * spread;
        const r = clampByte(rgba[off]! + delta);
        const g = clampByte(rgba[off + 1]! + delta);
        const b = clampByte(rgba[off + 2]! + delta);
        const chosen = palette[nearestColorIndex(r, g, b, palette)]!;
        rgba[off] = chosen[0];
        rgba[off + 1] = chosen[1];
        rgba[off + 2] = chosen[2];
      }
    }
  } else {
    for (let i = 0; i < rgba.length; i += 4) {
      if (rgba[i + 3]! < 128) continue;
      const chosen = palette[nearestColorIndex(rgba[i]!, rgba[i + 1]!, rgba[i + 2]!, palette)]!;
      rgba[i] = chosen[0];
      rgba[i + 1] = chosen[1];
      rgba[i + 2] = chosen[2];
    }
  }

  // 6. Optional 1px dark sprite outline (only touches transparent pixels bordering opaque sprite)
  if (options.outline) {
    applySpriteOutline(rgba, gridW, gridH, palette);
  }

  // 7. Crisp nearest-neighbor integer upscale (capped at 4096px longest side)
  const maxSafeScale = Math.max(1, Math.floor(4096 / Math.max(gridW, gridH)));
  const effectiveScale = Math.min(requestedScale, maxSafeScale);
  const outW = gridW * effectiveScale;
  const outH = gridH * effectiveScale;

  let outPipeline = sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
    raw: { width: gridW, height: gridH, channels: 4 },
  });
  if (effectiveScale > 1) {
    outPipeline = outPipeline.resize(outW, outH, { fit: 'fill', kernel: sharp.kernel.nearest });
  }

  // 8. Lossless encoding so pixel edges stay 100% razor-sharp!
  const buffer = format === 'png'
    ? await outPipeline.png({ compressionLevel: 9 }).toBuffer()
    : await outPipeline.webp({ lossless: true, effort: 4 }).toBuffer();

  return {
    buffer,
    width: outW,
    height: outH,
    gridWidth: gridW,
    gridHeight: gridH,
    scale: effectiveScale,
    paletteSize: palette.length,
    format,
    mime: format === 'png' ? 'image/png' : 'image/webp',
  };
}
