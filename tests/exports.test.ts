import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { createExport } from '../src/server/exports.js';
import { WEBP_EXPORT_PRESETS, type Asset, type Preset, type Project } from '../src/shared/types.js';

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
