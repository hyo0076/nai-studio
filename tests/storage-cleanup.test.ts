import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp } from '../src/server/index.js';
import type { Asset, StorageCleanupResult, StorageSummary, WebpCompressJobState } from '../src/shared/types.js';

async function listenServer(app: ReturnType<typeof createApp>) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

test('Storage inspection and cleanup removes history, exports, orphans, and backups while strictly preserving selected and reference assets', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-storage-clean-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const { server, baseUrl } = await listenServer(app);

  try {
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const pngA = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 220, g: 120, b: 180, alpha: 1 } } }).png().toBuffer();
    const pngB = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 120, g: 180, b: 230, alpha: 1 } } }).png().toBuffer();
    const pngRef = await sharp({ create: { width: 64, height: 64, channels: 4, background: { r: 150, g: 220, b: 140, alpha: 1 } } }).png().toBuffer();

    const proj = studio.createProject({ name: 'StorageHero', includeDefaultPresets: true });
    const neutral = proj.presets.find(p => p.key === 'neutral')!;

    // 1st image -> becomes history once 2nd image is saved & selected
    const histAsset = await studio.saveAsset(proj.id, neutral.id, pngA, 'generated', 'neutral_old.png', true);
    const selectedAsset = await studio.saveAsset(proj.id, neutral.id, pngB, 'generated', 'neutral_new.png', true);
    const refAsset = await studio.saveAsset(proj.id, null, pngRef, 'reference', 'ref.png', false);
    const latestProj = studio.project(proj.id);
    latestProj.references.push({ assetId: refAsset.id, enabled: true, mode: 'character', strength: 0.6, fidelity: 0.6 });
    store.put('projects', latestProj);

    // Deleted project orphan DB asset
    const deletedProj = studio.createProject({ name: 'GoneChar', includeDefaultPresets: true });
    const deletedPreset = deletedProj.presets[0]!;
    const orphanDbAsset = await studio.saveAsset(deletedProj.id, deletedPreset.id, pngA, 'generated', 'gone.png', true);
    store.remove('projects', deletedProj.id);

    // Unreferenced disk orphan file in data/assets
    const diskOrphanPath = path.join(store.assetsDir, 'untracked-disk-orphan.png');
    writeFileSync(diskOrphanPath, Buffer.alloc(4096, 7));

    // Past exports cache in data/exports
    const exportSubDir = path.join(store.exportsDir, 'old-export-1');
    mkdirSync(exportSubDir, { recursive: true });
    writeFileSync(path.join(exportSubDir, 'assets.zip'), Buffer.alloc(8192, 3));

    // Past backups in data/backups
    const backupsDir = path.join(dir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    writeFileSync(path.join(backupsDir, 'backup-old.sqlite'), Buffer.alloc(6144, 5));

    // Create 9 rollback snapshots (including 1 older ai-plan) so trimming keeps recent 5 + latest ai-plan
    studio.store.addSnapshot({
      id: 'snap-ai-oldest',
      projectId: proj.id,
      folderId: proj.folderId ?? null,
      source: 'ai-plan',
      label: 'AI 직전 스냅샷',
      createdAt: '2026-01-01T00:00:00.000Z',
      project: structuredClone(studio.project(proj.id)),
    });
    for (let i = 0; i < 8; i++) {
      studio.createProjectCheckpoint(proj.id, { label: `체크포인트 ${i}` });
    }

    // 1. Inspect summary
    const summaryRes = await fetch(`${baseUrl}/api/storage/summary`);
    assert.equal(summaryRes.status, 200);
    const summary = await summaryRes.json() as StorageSummary;
    assert.equal(summary.selectedAssets.count, 1);
    assert.equal(summary.referenceAssets.count, 1);
    assert.equal(summary.historyAssets.count, 1);
    assert.equal(summary.exportsCache.count, 1);
    assert.equal(summary.orphanAssets.count, 2); // 1 DB orphan + 1 disk orphan
    assert.equal(summary.backups.count, 1);
    assert.ok((summary.snapshots?.count ?? 0) >= 3);

    // 2. Clean exports + orphans + backups + snapshots + vacuum (history still untouched!)
    const safeRes = await fetch(`${baseUrl}/api/storage/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ targets: ['exports', 'orphans', 'backups', 'snapshots', 'vacuum'] }),
    });
    assert.equal(safeRes.status, 200);
    const safeResult = await safeRes.json() as StorageCleanupResult;
    assert.equal(safeResult.summary.exportsCache.count, 0);
    assert.equal(safeResult.summary.orphanAssets.count, 0);
    assert.equal(safeResult.summary.backups.count, 0);
    assert.equal(safeResult.summary.snapshots?.count, 0);
    const remainingSnaps = studio.listProjectSnapshots(proj.id);
    assert.equal(remainingSnaps.length, 6); // 5 newest + 1 latest ai-plan preserved!
    assert.ok(remainingSnaps.some(s => s.source === 'ai-plan'));
    assert.equal(safeResult.summary.historyAssets.count, 1); // preserved!
    assert.equal(safeResult.summary.selectedAssets.count, 1);
    assert.equal(safeResult.summary.referenceAssets.count, 1);
    assert.equal(existsSync(diskOrphanPath), false);
    assert.equal(store.get('assets', orphanDbAsset.id), undefined);

    // 3. Clean history -> deletes histAsset ONLY, keeps selectedAsset & refAsset intact on DB and disk
    const histRes = await fetch(`${baseUrl}/api/storage/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ targets: ['history', 'vacuum'] }),
    });
    assert.equal(histRes.status, 200);
    const histResult = await histRes.json() as StorageCleanupResult;
    assert.equal(histResult.summary.historyAssets.count, 0);
    assert.equal(histResult.summary.selectedAssets.count, 1);
    assert.equal(histResult.summary.referenceAssets.count, 1);
    assert.equal(store.get('assets', histAsset.id), undefined);
    assert.ok(store.get('assets', selectedAsset.id));
    assert.ok(store.get('assets', refAsset.id));
    assert.equal(existsSync(studio.assetPath(selectedAsset.id)), true);
    assert.equal(existsSync(studio.assetPath(refAsset.id)), true);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('In-place WebP compression replaces PNGs with smaller verified WebPs, preserves alpha and references when excluded, and skips existing WebP', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-webp-compress-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const { server, baseUrl } = await listenServer(app);

  try {
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    // Create noisy 256x256 RGBA PNG (so WebP quality 88 is guaranteed much smaller than PNG!)
    const rawPixels = randomBytes(256 * 256 * 4);
    for (let i = 3; i < rawPixels.length; i += 4) rawPixels[i] = i % 8 === 3 ? 0 : 255; // transparent pixels included
    const bigPng = await sharp(rawPixels, { raw: { width: 256, height: 256, channels: 4 } }).png().toBuffer();
    const alreadyWebp = await sharp(rawPixels, { raw: { width: 256, height: 256, channels: 4 } }).webp({ quality: 88 }).toBuffer();

    const proj = studio.createProject({ name: 'CompressHero', includeDefaultPresets: true });
    const neutral = proj.presets.find(p => p.key === 'neutral')!;
    const happy = proj.presets.find(p => p.key === 'happy')!;

    const pngAsset = await studio.saveAsset(proj.id, neutral.id, bigPng, 'generated', 'neutral.png', true);
    const webpAsset = await studio.saveAsset(proj.id, happy.id, alreadyWebp, 'generated', 'happy.webp', true);
    const refAsset = await studio.saveAsset(proj.id, null, bigPng, 'reference', 'ref.png', false);
    const latest = studio.project(proj.id);
    latest.references.push({ assetId: refAsset.id, enabled: true, mode: 'character', strength: 0.6, fidelity: 0.6 });
    store.put('projects', latest);

    const oldPngDiskPath = studio.assetPath(pngAsset.id);
    assert.ok(oldPngDiskPath.endsWith('.png'));

    const beforeSummary = await (await fetch(`${baseUrl}/api/storage/summary`)).json() as StorageSummary;
    assert.equal(beforeSummary.convertibleToWebp.selected.count, 1); // only neutral PNG (happy is already WebP)
    assert.equal(beforeSummary.convertibleToWebp.reference.count, 1);

    // Compress selected presets ONLY (exclude references)
    const startRes = await fetch(`${baseUrl}/api/storage/compress-webp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ quality: 88, lossless: false, includeSelected: true, includeHistory: false, includeReferences: false }),
    });
    assert.equal(startRes.status, 200);

    let job = await startRes.json() as WebpCompressJobState;
    const deadline = Date.now() + 10_000;
    while (job.status === 'running' && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 30));
      job = await (await fetch(`${baseUrl}/api/storage/compress-webp`)).json() as WebpCompressJobState;
    }

    assert.equal(job.status, 'completed');
    assert.equal(job.converted, 1);
    assert.equal(job.skipped, 1); // happy.webp skipped
    assert.equal(job.failed, 0);
    assert.ok(job.freedBytes > 0, 'WebP replacement should free disk bytes');

    const updatedPng = store.get<Asset>('assets', pngAsset.id)!;
    assert.equal(updatedPng.mime, 'image/webp');
    assert.equal(updatedPng.url, `/assets-store/${pngAsset.id}.webp`);
    assert.equal(updatedPng.filename, 'neutral.webp');
    assert.equal(existsSync(oldPngDiskPath), false, 'Old PNG file must be removed after replacement');
    assert.equal(existsSync(studio.assetPath(pngAsset.id)), true, 'New WebP file must exist on disk');

    // Verify converted WebP is served via HTTP 200 and preserves alpha channel
    const served = await fetch(`${baseUrl}${updatedPng.url}`);
    assert.equal(served.status, 200);
    const meta = await sharp(Buffer.from(await served.arrayBuffer())).metadata();
    assert.equal(meta.format, 'webp');
    assert.equal(meta.width, 256);
    assert.equal(meta.height, 256);
    assert.equal(meta.hasAlpha, true);

    // Legacy cached .png URL seamlessly falls back to .webp (no 404 flicker mid/post compression)
    const fallbackServed = await fetch(`${baseUrl}/assets-store/${pngAsset.id}.png`);
    assert.equal(fallbackServed.status, 200);
    const fallbackMeta = await sharp(Buffer.from(await fallbackServed.arrayBuffer())).metadata();
    assert.equal(fallbackMeta.format, 'webp');

    // Reference PNG must remain untouched because includeReferences=false
    const untouchedRef = store.get<Asset>('assets', refAsset.id)!;
    assert.equal(untouchedRef.mime, 'image/png');
    assert.equal(existsSync(studio.assetPath(refAsset.id)), true);

    // Existing WebP untouched
    assert.equal(store.get<Asset>('assets', webpAsset.id)?.mime, 'image/webp');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
