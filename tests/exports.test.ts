import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { createExport } from '../src/server/exports.js';
import { convertToPixelArt } from '../src/server/pixel-art.js';
import { PIXEL_ART_PRESETS, WEBP_EXPORT_PRESETS, type Asset, type Preset, type Project } from '../src/shared/types.js';

const preset: Preset = { id: 'preset', key: '기쁜 표정', label: '기쁨', prompt: 'smile', negativePrompt: '', enabled: true, resultAssetId: 'asset', revision: 1, suppressed: false };
const project: Project = { id: 'project', name: '뇨루', exportName: '뇨루 캐릭터', sheet: '', characterTags: '', negativeTags: '', presets: [preset], references: [], revision: 1, createdAt: '', updatedAt: '' };
const asset: Asset = { id: 'asset', projectId: project.id, presetId: preset.id, filename: 'source.png', mime: 'image/png', width: 8, height: 4, size: 0, createdAt: '', kind: 'imported', url: '' };
async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-export-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'source.png');
  const raw = Buffer.alloc(8 * 4 * 4);
  for (let i = 0; i < 32; i++) { raw[i * 4] = 255; raw[i * 4 + 1] = 100; raw[i * 4 + 2] = 200; raw[i * 4 + 3] = i % 3 === 0 ? 0 : i % 3 === 1 ? 128 : 255; }
  const png = await sharp(raw, { raw: { width: 8, height: 4, channels: 4 } }).png().toBuffer();
  await writeFile(input, png);
  return { dir, input, png, raw, item: { asset, project, preset, filePath: input } };
}

test('exports actual WebP with exact Korean/spaced names and unchanged alpha/source', async t => {
  const { dir, input, png, raw, item } = await fixture(t);
  const result = await createExport([item], {}, path.join(dir, 'exports'));
  const expectedName = '뇨루 캐릭터/뇨루 캐릭터_기쁜 표정.webp';
  assert.equal(result.files[0].name, expectedName);
  assert.equal(result.downloadUrl, `/api/exports/${result.id}/download`);
  const out = await readFile(path.join(result.folderPath!, ...expectedName.split('/')));
  const metadata = await sharp(out).metadata();
  assert.equal(metadata.format, 'webp'); assert.equal(metadata.width, 8); assert.equal(metadata.height, 4); assert.equal(metadata.hasAlpha, true);
  const decoded = await sharp(out).ensureAlpha().raw().toBuffer();
  assert.deepEqual([...decoded].filter((_, i) => i % 4 === 3), [...raw].filter((_, i) => i % 4 === 3));
  const zip = new AdmZip(await readFile(path.join(dir, 'exports', result.id, 'assets.zip')));
  assert.deepEqual(zip.getEntries().map(e => e.entryName), [expectedName]);
  assert.deepEqual(zip.readFile(expectedName), out);
  assert.deepEqual(await readFile(input), png);
});

test('resizes down without enlargement and supports flat export selection', async t => {
  const { dir, item } = await fixture(t);
  const small = await createExport([item], { maxSide: 4, folders: false, assetIds: [asset.id] }, path.join(dir, 'exports'));
  const meta = await sharp(await readFile(path.join(small.folderPath!, small.files[0].name))).metadata();
  assert.equal(meta.width, 4); assert.equal(meta.height, 2);
  assert.equal(small.files[0].name, '뇨루 캐릭터_기쁜 표정.webp');
  const larger = await createExport([item], { maxSide: 1024 }, path.join(dir, 'exports'));
  assert.equal((await sharp(await readFile(path.join(larger.folderPath!, larger.files[0].name))).metadata()).width, 8);
});

test('rejects collisions, traversal and reserved names before writing', async t => {
  const { dir, item } = await fixture(t);
  await assert.rejects(createExport([item, { ...item, asset: { ...asset, id: 'other' } }], {}, path.join(dir, 'exports')), /겹칩니다/u);
  for (const key of ['../escape', 'con', 'LPT1', 'a\\b', 'trailing.', 'trailing ']) {
    await assert.rejects(createExport([{ ...item, preset: { ...preset, key } }], {}, path.join(dir, 'exports')));
  }
  await assert.rejects(createExport([{ ...item, project: { ...project, exportName: 'C:\\outside' } }], {}, path.join(dir, 'exports')));
  await assert.rejects(createExport([item], { quality: 101 }, path.join(dir, 'exports')));
  await assert.rejects(createExport([item], { assetIds: [] }, path.join(dir, 'exports')));
});

test('filters exports by presetKeys and presetIds across characters', async t => {
  const { dir, item } = await fixture(t);
  const items = [
    { ...item, asset: { ...asset, id: 'a-eat' }, preset: { ...preset, id: 'p-eat', key: 'eating', label: '먹는 모습' } },
    { ...item, asset: { ...asset, id: 'a-drink' }, preset: { ...preset, id: 'p-drink', key: 'drinking', label: '마시는 모습' } },
    { ...item, asset: { ...asset, id: 'a-neutral' }, preset: { ...preset, id: 'p-neutral', key: 'neutral', label: '기본' } },
  ];
  const byKey = await createExport(items, { presetKeys: ['eating', 'drinking'], folders: false }, path.join(dir, 'exports'));
  assert.deepEqual(byKey.files.map(f => f.assetId).sort(), ['a-drink', 'a-eat']);
  const byId = await createExport(items, { presetIds: ['p-drink'], folders: false }, path.join(dir, 'exports'));
  assert.deepEqual(byId.files.map(f => f.assetId), ['a-drink']);
});

test('WEBP_EXPORT_PRESETS produces expected dimensions for 832x1216 images', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-export-presets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'portrait.png');
  const png = await sharp({ create: { width: 832, height: 1216, channels: 4, background: { r: 245, g: 180, b: 210, alpha: 1 } } }).png().toBuffer();
  await writeFile(input, png);
  const item = { asset: { ...asset, width: 832, height: 1216 }, project, preset, filePath: input };

  assert.deepEqual(
    WEBP_EXPORT_PRESETS.map(p => ({ id: p.id, quality: p.quality, maxSide: p.maxSide, recommended: p.recommended })),
    [
      { id: 'high', quality: 80, maxSide: 0, recommended: false },
      { id: 'optimized', quality: 70, maxSide: 1024, recommended: true },
      { id: 'lightweight', quality: 50, maxSide: 768, recommended: false },
    ],
  );

  const dims: Record<string, { width?: number; height?: number }> = {};
  for (const p of WEBP_EXPORT_PRESETS) {
    const res = await createExport([item], { quality: p.quality, maxSide: p.maxSide, folders: false }, path.join(dir, 'exports'));
    const meta = await sharp(await readFile(path.join(res.folderPath!, res.files[0].name))).metadata();
    assert.equal(meta.format, 'webp');
    dims[p.id] = { width: meta.width, height: meta.height };
  }
  assert.deepEqual(dims.high, { width: 832, height: 1216 });
  assert.deepEqual(dims.optimized, { width: 701, height: 1024 });
  assert.deepEqual(dims.lightweight, { width: 525, height: 768 });
});

test('pixel-art export produces crisp nearest-neighbor blocks, respects palettes, hard alpha, 1px outline, and lossless WebP/PNG', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-pixel-art-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Build a 128x128 RGBA synthetic sprite: transparent border + soft gradient circle in the center
  const w = 128, h = 128;
  const raw = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = x - 64, dy = y - 64;
      const dist = Math.hypot(dx, dy);
      const off = (y * w + x) * 4;
      if (dist < 42) {
        raw[off] = Math.min(255, Math.round(120 + x));
        raw[off + 1] = Math.min(255, Math.round(80 + y));
        raw[off + 2] = Math.min(255, Math.round(220 - x * 0.8));
        raw[off + 3] = dist > 38 ? 160 : 255; // semi-transparent rim to test hardAlpha
      } else {
        raw[off] = 0; raw[off + 1] = 0; raw[off + 2] = 0; raw[off + 3] = 0;
      }
    }
  }
  const srcBuf = await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
  const input = path.join(dir, 'sprite.png');
  await writeFile(input, srcBuf);
  const item = { asset: { ...asset, width: w, height: h }, project, preset, filePath: input };

  // 1. Game Boy 4-color PNG export with Bayer dithering and 4x nearest-neighbor upscale
  const gbPreset = PIXEL_ART_PRESETS.find(p => p.id === 'gameboy')!;
  const gbRes = await createExport([item], {
    folders: false,
    pixelArt: { enabled: true, ...gbPreset.options, gridSize: 32, scale: 4 },
  }, path.join(dir, 'exports'));
  assert.equal(gbRes.files[0]!.name, '뇨루 캐릭터_기쁜 표정.png');
  const gbBuf = await readFile(path.join(gbRes.folderPath!, gbRes.files[0]!.name));
  const gbMeta = await sharp(gbBuf).metadata();
  assert.equal(gbMeta.format, 'png');
  assert.equal(gbMeta.width, 128);
  assert.equal(gbMeta.height, 128);

  const gbPixels = await sharp(gbBuf).ensureAlpha().raw().toBuffer();
  const opaqueColors = new Set<string>();
  const alphaValues = new Set<number>();
  for (let i = 0; i < gbPixels.length; i += 4) {
    alphaValues.add(gbPixels[i + 3]!);
    if (gbPixels[i + 3]! === 255) {
      opaqueColors.add(`${gbPixels[i]},${gbPixels[i + 1]},${gbPixels[i + 2]}`);
    }
  }
  assert.ok(opaqueColors.size >= 1 && opaqueColors.size <= 4, `Expected <=4 DMG colors, got ${opaqueColors.size}`);
  // Hard alpha: ONLY 0 and 255 allowed!
  for (const a of alphaValues) assert.ok(a === 0 || a === 255, `Unexpected semi-transparent alpha: ${a}`);
  // Nearest-neighbor 4x4 block uniformity check on every block
  for (let by = 0; by < 32; by++) {
    for (let bx = 0; bx < 32; bx++) {
      const baseOff = ((by * 4) * 128 + (bx * 4)) * 4;
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 4; dx++) {
          const curOff = ((by * 4 + dy) * 128 + (bx * 4 + dx)) * 4;
          assert.equal(gbPixels[curOff], gbPixels[baseOff]);
          assert.equal(gbPixels[curOff + 1], gbPixels[baseOff + 1]);
          assert.equal(gbPixels[curOff + 2], gbPixels[baseOff + 2]);
          assert.equal(gbPixels[curOff + 3], gbPixels[baseOff + 3]);
        }
      }
    }
  }

  // 2. Adaptive lossless WebP with 1px sprite outline increases opaque pixel footprint cleanly
  const noOutline = await convertToPixelArt(srcBuf, {
    enabled: true, gridSize: 32, palette: 'auto', colors: 8, dither: 'none', scale: 1, format: 'webp', hardAlpha: true, outline: false,
  });
  const withOutline = await convertToPixelArt(srcBuf, {
    enabled: true, gridSize: 32, palette: 'auto', colors: 8, dither: 'none', scale: 1, format: 'webp', hardAlpha: true, outline: true,
  });
  assert.equal(withOutline.format, 'webp');
  const countOpaque = async (buf: Buffer) => {
    const px = await sharp(buf).ensureAlpha().raw().toBuffer();
    let cnt = 0;
    for (let i = 3; i < px.length; i += 4) if (px[i]! === 255) cnt++;
    return cnt;
  };
  assert.ok(await countOpaque(withOutline.buffer) > await countOpaque(noOutline.buffer), '1px outline should add border pixels around transparent sprite');

  // 3. Adaptive palette without outline keeps unique opaque colors <= requested count (even in lossless WebP)
  const webpPx = await sharp(noOutline.buffer).ensureAlpha().raw().toBuffer();
  const adaptiveColors = new Set<string>();
  for (let i = 0; i < webpPx.length; i += 4) {
    if (webpPx[i + 3]! === 255) adaptiveColors.add(`${webpPx[i]},${webpPx[i + 1]},${webpPx[i + 2]}`);
  }
  assert.ok(adaptiveColors.size <= 8, `Expected <=8 adaptive colors, got ${adaptiveColors.size}`);

  // 4. Floyd-Steinberg dithering + ZIP archive parity + original file untouched
  const floydRes = await createExport([item], {
    folders: true,
    pixelArt: { enabled: true, gridSize: 40, palette: 'pico8', colors: 16, dither: 'floyd', scale: 2, format: 'webp', hardAlpha: true, outline: false },
  }, path.join(dir, 'exports'));
  const entryName = '뇨루 캐릭터/뇨루 캐릭터_기쁜 표정.webp';
  assert.equal(floydRes.files[0]!.name, entryName);
  const zip = new AdmZip(await readFile(path.join(dir, 'exports', floydRes.id, 'assets.zip')));
  assert.deepEqual(zip.getEntries().map(e => e.entryName), [entryName]);
  assert.deepEqual(await readFile(input), srcBuf);
});
