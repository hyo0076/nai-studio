import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import sharp from 'sharp';
import type { Asset, Preset } from '../shared/types.js';
import { Studio, StudioError } from './studio.js';
import { inspectGeneratedAssetsSchema } from './validation.js';

const MAX_PIXELS = 40_000_000;

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function makeCellHeaderSvg(width: number, height: number, index: number, key: string, badge: string): Buffer {
  const safeKey = escapeXml(key.length > 26 ? `${key.slice(0, 25)}…` : key);
  const badgeSvg = badge
    ? `<rect x="${width - 54}" y="6" width="46" height="22" rx="4" fill="#d97706" /><text x="${width - 31}" y="21" text-anchor="middle" font-family="Arial, sans-serif" font-size="11" font-weight="700" fill="#ffffff">${escapeXml(badge)}</text>`
    : '';
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="${width}" height="${height}" fill="#1f232e" />
    <rect x="6" y="5" width="38" height="24" rx="5" fill="#e879a9" />
    <text x="25" y="21" text-anchor="middle" font-family="Arial, sans-serif" font-size="13" font-weight="700" fill="#11131a">#${index}</text>
    <text x="52" y="22" font-family="Consolas, Arial, sans-serif" font-size="13" font-weight="700" fill="#f1f5f9">${safeKey}</text>
    ${badgeSvg}
  </svg>`;
  return Buffer.from(svg, 'utf8');
}

export interface VisualInspectResult {
  context: Record<string, unknown>;
  image: { mimeType: 'image/webp'; data: string };
}

/**
 * Read-only AI visual inspection tool:
 * - Single-asset detail mode (assetId or detail:true with 1 preset): crisp <=1024px WebP + actual generation prompt & current preset.
 * - Contact-sheet mode (up to 20 presets): 1 lightweight labeled WebP grid (contain-fitted so framing/crop stays 100% visible) + index table.
 */
export async function inspectGeneratedAssets(studio: Studio, rawArgs: unknown): Promise<VisualInspectResult> {
  const input = inspectGeneratedAssetsSchema.parse(rawArgs);
  const project = studio.project(input.projectId);

  // Mode A: Explicit assetId detail inspection
  if (input.assetId) {
    const asset = studio.store.get<Asset>('assets', input.assetId);
    if (!asset || asset.projectId !== project.id) {
      throw new StudioError('해당 캐릭터에서 지정한 이미지를 찾을 수 없습니다.', 404);
    }
    const filePath = studio.assetPath(asset.id);
    if (!existsSync(filePath)) throw new StudioError('디스크에서 이미지 파일을 찾을 수 없습니다.', 404);
    const preset = asset.presetId ? project.presets.find(p => p.id === asset.presetId) : undefined;
    const rawBuf = await readFile(filePath);
    const previewBuf = await sharp(rawBuf, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
      .rotate()
      .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 82 })
      .toBuffer();

    return {
      context: {
        mode: 'detail',
        projectId: project.id,
        projectName: project.name,
        presetId: preset?.id ?? asset.presetId ?? null,
        presetKey: preset?.key ?? null,
        presetLabel: preset?.label ?? null,
        assetId: asset.id,
        filename: asset.filename,
        width: asset.width,
        height: asset.height,
        kind: asset.kind,
        seed: asset.generation?.seed ?? null,
        generationModel: asset.generation?.settings?.model ?? null,
        actualPrompt: asset.generation?.prompt ?? null,
        actualNegativePrompt: asset.generation?.negativePrompt ?? null,
        currentPrompt: preset?.prompt ?? null,
        currentNaturalLanguage: preset?.naturalLanguage ?? null,
        currentFraming: preset?.framing ?? null,
        currentBackground: preset?.background ?? null,
        detachCharacterDesign: preset ? Boolean(preset.detachCharacterDesign) : null,
        note: 'Read-only visual inspection. Compare the image against actualPrompt/currentPrompt, pinpoint exact visual defects or framing/consistency issues, and apply targeted fixes via patch_presets without erasing originals.',
      },
      image: { mimeType: 'image/webp', data: previewBuf.toString('base64') },
    };
  }

  // Collect completed presets with existing disk files
  const assetIds = studio.store.listAssetIds();
  const unseenIds = studio.store.unseenAssetIdSet(assetIds);
  const keyFilter = input.presetKeys ? new Set(input.presetKeys) : null;
  const idFilter = input.presetIds ? new Set(input.presetIds) : null;
  const statusFilter = input.status ?? 'completed';

  const candidates: Array<{ preset: Preset; asset: Asset; filePath: string; hasAlert: boolean }> = [];
  for (const preset of project.presets) {
    if (keyFilter && !keyFilter.has(preset.key)) continue;
    if (idFilter && !idFilter.has(preset.id)) continue;
    if (!preset.resultAssetId) continue;
    const asset = studio.store.get<Asset>('assets', preset.resultAssetId);
    if (!asset) continue;
    const filePath = studio.assetPath(asset.id);
    if (!existsSync(filePath)) continue;
    const hasAlert = unseenIds.has(asset.id);
    if (statusFilter === 'alert' && !hasAlert) continue;
    candidates.push({ preset, asset, filePath, hasAlert });
  }

  if (candidates.length === 0) {
    throw new StudioError('시각 검수할 완성 이미지가 없습니다. 이미지가 생성된 프리셋이 있는지 또는 필터 조건을 확인하세요.', 404);
  }

  // Mode A2: Single preset with detail: true -> full 1024px detail view + full actualPrompt
  if (input.detail && candidates.length === 1) {
    const only = candidates[0]!;
    return inspectGeneratedAssets(studio, { projectId: project.id, assetId: only.asset.id });
  }

  // Mode B: Contact-sheet grid (up to 20 images in 1 WebP)
  const offset = input.offset ?? 0;
  const limit = Math.min(20, input.limit ?? 16);
  const page = candidates.slice(offset, offset + limit);
  if (page.length === 0) {
    throw new StudioError(`요청한 offset(${offset})에 검수할 이미지가 없습니다. 전체 완성 이미지는 ${candidates.length}장입니다.`, 404);
  }

  const cols = Math.min(4, page.length);
  const rows = Math.ceil(page.length / cols);
  const cellW = 320;
  const headerH = 34;
  const imgH = 406;
  const cellH = headerH + imgH;
  const gap = 8;
  const pad = 8;
  const canvasW = pad * 2 + cols * cellW + (cols - 1) * gap;
  const canvasH = pad * 2 + rows * cellH + (rows - 1) * gap;

  const cellComposites = await Promise.all(
    page.map(async (entry, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const left = pad + col * (cellW + gap);
      const top = pad + row * (cellH + gap);
      const rawBuf = await readFile(entry.filePath);
      // Use fit:'contain' so the AI sees the ENTIRE framing/crop (never hidden by center-crop!)
      const thumbBuf = await sharp(rawBuf, { limitInputPixels: MAX_PIXELS, failOn: 'error' })
        .rotate()
        .resize({
          width: cellW,
          height: imgH,
          fit: 'contain',
          background: { r: 22, g: 24, b: 30, alpha: 1 },
        })
        .png()
        .toBuffer();
      const badge = entry.hasAlert ? 'NEW' : '';
      const headerBuf = makeCellHeaderSvg(cellW, headerH, idx + 1, entry.preset.key, badge);
      return [
        { input: headerBuf, left, top },
        { input: thumbBuf, left, top: top + headerH },
      ];
    }),
  );

  const sheetBuf = await sharp({
    create: {
      width: canvasW,
      height: canvasH,
      channels: 4,
      background: { r: 15, g: 17, b: 23, alpha: 1 },
    },
  })
    .composite(cellComposites.flat())
    .webp({ quality: 78 })
    .toBuffer();

  return {
    context: {
      mode: 'contact_sheet',
      projectId: project.id,
      projectName: project.name,
      totalCompleted: candidates.length,
      offset,
      returnedCount: page.length,
      hasMore: offset + page.length < candidates.length,
      grid: { cols, rows, width: canvasW, height: canvasH },
      items: page.map((entry, idx) => ({
        index: idx + 1,
        presetId: entry.preset.id,
        key: entry.preset.key,
        label: entry.preset.label,
        assetId: entry.asset.id,
        width: entry.asset.width,
        height: entry.asset.height,
        framing: entry.preset.framing ?? '',
        detachCharacterDesign: Boolean(entry.preset.detachCharacterDesign),
        seed: entry.asset.generation?.seed ?? null,
        hasAlert: entry.hasAlert,
        promptSnippet: entry.preset.prompt.slice(0, 140),
      })),
      hint: 'Each numbered cell (#1..#N) shows the full uncropped image (contain-fit). Inspect face/eye/hair consistency, framing adherence, background leaks, and anatomical defects. To zoom in on any specific cell with its exact NAI generation prompt, call inspect_generated_assets with presetKeys: ["<key>"] and detail: true. To fix issues cheaply, use patch_presets.',
    },
    image: { mimeType: 'image/webp', data: sheetBuf.toString('base64') },
  };
}
