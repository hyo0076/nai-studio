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
import type { StorageCleanupResult, StorageSummary } from '../src/shared/types.js';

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

    // 2. Clean exports + orphans + backups + vacuum (history still untouched!)
    const safeRes = await fetch(`${baseUrl}/api/storage/cleanup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ targets: ['exports', 'orphans', 'backups', 'vacuum'] }),
    });
    assert.equal(safeRes.status, 200);
    const safeResult = await safeRes.json() as StorageCleanupResult;
    assert.equal(safeResult.summary.exportsCache.count, 0);
    assert.equal(safeResult.summary.orphanAssets.count, 0);
    assert.equal(safeResult.summary.backups.count, 0);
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
