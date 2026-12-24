import { type Dirent, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type {
  Asset,
  Job,
  Project,
  StorageBucketInfo,
  StorageCleanupResult,
  StorageCleanupTarget,
  StorageSummary,
  WebpCompressJobState,
  WebpCompressOptions,
} from '../shared/types.js';
import type { Studio } from './studio.js';

function scanDirectoryRecursive(dir: string): StorageBucketInfo {
  if (!existsSync(dir)) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  const walk = (current: string) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, String(entry.name));
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        try {
          bytes += statSync(full).size;
          count++;
        } catch { /* ignore vanished file */ }
      }
    }
  };
  walk(dir);
  return { count, bytes };
}

function clearDirectoryContents(dir: string): StorageBucketInfo {
  if (!existsSync(dir)) return { count: 0, bytes: 0 };
  const before = scanDirectoryRecursive(dir);
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { count: 0, bytes: 0 };
  }
  for (const entry of entries) {
    const full = path.join(dir, String(entry.name));
    try {
      rmSync(full, { recursive: true, force: true });
    } catch { /* ignore locked entry */ }
  }
  const after = scanDirectoryRecursive(dir);
  return {
    count: Math.max(0, before.count - after.count),
    bytes: Math.max(0, before.bytes - after.bytes),
  };
}

function fileSizeOrZero(filePath: string): number {
  try {
    return existsSync(filePath) ? statSync(filePath).size : 0;
  } catch {
    return 0;
  }
}

function isWebpAsset(asset: Asset): boolean {
  return asset.mime.toLowerCase() === 'image/webp' || asset.url.toLowerCase().endsWith('.webp');
}

function replaceExtWithWebp(filename: string): string {
  const ext = path.extname(filename);
  if (!ext) return `${filename}.webp`;
  return `${filename.slice(0, -ext.length)}.webp`;
}

interface ClassifiedAssets {
  selectedIds: Set<string>;
  referenceIds: Set<string>;
  protectedIds: Set<string>;
  selectedList: Asset[];
  referenceList: Asset[];
  history: Asset[];
  orphanDb: Asset[];
  orphanDiskFiles: Array<{ fullPath: string; size: number }>;
  selectedInfo: StorageBucketInfo;
  referenceInfo: StorageBucketInfo;
  historyInfo: StorageBucketInfo;
  orphanInfo: StorageBucketInfo;
  convertibleToWebp: {
    selected: StorageBucketInfo;
    history: StorageBucketInfo;
    reference: StorageBucketInfo;
  };
  diskFileByAssetId: Map<string, { fullPath: string; size: number }>;
}

function classifyStudioAssets(studio: Studio): ClassifiedAssets {
  const projects = studio.store.list<Project>('projects');
  const trashedProjects = studio.store.listTrashedProjects();
  const assets = studio.store.list<Asset>('assets');
  const jobs = studio.store.list<Job>('jobs');

  const projectIds = new Set<string>();
  const trashedProjectIds = new Set<string>();
  const selectedIds = new Set<string>();
  const referenceIds = new Set<string>();
  const inpaintBaseIds = new Set<string>();
  const trashedProtectedIds = new Set<string>();
  const inFlightAssetIds = new Set<string>();

  for (const proj of projects) {
    projectIds.add(proj.id);
    for (const preset of proj.presets) {
      if (preset.resultAssetId) selectedIds.add(preset.resultAssetId);
      if (preset.inpaint?.sourceAssetId) inpaintBaseIds.add(preset.inpaint.sourceAssetId);
    }
    for (const ref of proj.references ?? []) {
      if (ref.assetId) referenceIds.add(ref.assetId);
    }
  }
  for (const trashed of trashedProjects) {
    trashedProjectIds.add(trashed.projectId);
    for (const preset of trashed.project.presets) {
      if (preset.resultAssetId) trashedProtectedIds.add(preset.resultAssetId);
      if (preset.inpaint?.sourceAssetId) trashedProtectedIds.add(preset.inpaint.sourceAssetId);
    }
    for (const ref of trashed.project.references ?? []) {
      if (ref.assetId) trashedProtectedIds.add(ref.assetId);
    }
  }
  for (const job of jobs) {
    if (job.assetId && (job.status === 'running' || job.status === 'queued' || job.status === 'waiting')) {
      inFlightAssetIds.add(job.assetId);
    }
    if (job.inpaint?.sourceAssetId && (job.status === 'running' || job.status === 'queued' || job.status === 'waiting')) {
      inFlightAssetIds.add(job.inpaint.sourceAssetId);
    }
  }

  const protectedIds = new Set<string>([...selectedIds, ...referenceIds, ...inpaintBaseIds, ...trashedProtectedIds, ...inFlightAssetIds]);
  const dbAssetIds = new Set<string>(assets.map(a => a.id));

  const diskFileByAssetId = new Map<string, { fullPath: string; size: number }>();
  const orphanDiskFiles: Array<{ fullPath: string; size: number }> = [];
  if (existsSync(studio.store.assetsDir)) {
    let entries: Dirent[] = [];
    try {
      entries = readdirSync(studio.store.assetsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const entryName = String(entry.name);
      const fullPath = path.join(studio.store.assetsDir, entryName);
      let size = 0;
      try { size = statSync(fullPath).size; } catch { continue; }
      const baseId = entryName.replace(/\.[^.]+$/, '');
      if (dbAssetIds.has(baseId)) {
        diskFileByAssetId.set(baseId, { fullPath, size });
      } else {
        orphanDiskFiles.push({ fullPath, size });
      }
    }
  }

  const selectedInfo: StorageBucketInfo = { count: 0, bytes: 0 };
  const referenceInfo: StorageBucketInfo = { count: 0, bytes: 0 };
  const historyInfo: StorageBucketInfo = { count: 0, bytes: 0 };
  const orphanInfo: StorageBucketInfo = { count: 0, bytes: 0 };
  const convertibleToWebp = {
    selected: { count: 0, bytes: 0 },
    history: { count: 0, bytes: 0 },
    reference: { count: 0, bytes: 0 },
  };
  const selectedList: Asset[] = [];
  const referenceList: Asset[] = [];
  const history: Asset[] = [];
  const orphanDb: Asset[] = [];

  for (const asset of assets) {
    const diskSize = diskFileByAssetId.get(asset.id)?.size ?? asset.size ?? 0;
    const convertible = !isWebpAsset(asset);
    if (selectedIds.has(asset.id)) {
      selectedList.push(asset);
      selectedInfo.count++;
      selectedInfo.bytes += diskSize;
      if (convertible) {
        convertibleToWebp.selected.count++;
        convertibleToWebp.selected.bytes += diskSize;
      }
    } else if (referenceIds.has(asset.id)) {
      referenceList.push(asset);
      referenceInfo.count++;
      referenceInfo.bytes += diskSize;
      if (convertible) {
        convertibleToWebp.reference.count++;
        convertibleToWebp.reference.bytes += diskSize;
      }
    } else if (inFlightAssetIds.has(asset.id) || inpaintBaseIds.has(asset.id) || trashedProtectedIds.has(asset.id)) {
      selectedInfo.count++;
      selectedInfo.bytes += diskSize;
    } else if (!projectIds.has(asset.projectId) && !trashedProjectIds.has(asset.projectId)) {
      orphanDb.push(asset);
      orphanInfo.count++;
      orphanInfo.bytes += diskSize;
    } else {
      history.push(asset);
      historyInfo.count++;
      historyInfo.bytes += diskSize;
      if (convertible) {
        convertibleToWebp.history.count++;
        convertibleToWebp.history.bytes += diskSize;
      }
    }
  }

  for (const diskOrphan of orphanDiskFiles) {
    orphanInfo.count++;
    orphanInfo.bytes += diskOrphan.size;
  }

  return {
    selectedIds,
    referenceIds,
    protectedIds,
    selectedList,
    referenceList,
    history,
    orphanDb,
    orphanDiskFiles,
    selectedInfo,
    referenceInfo,
    historyInfo,
    orphanInfo,
    convertibleToWebp,
    diskFileByAssetId,
  };
}

function getDatabaseBytes(dataDir: string): number {
  return (
    fileSizeOrZero(path.join(dataDir, 'studio.sqlite')) +
    fileSizeOrZero(path.join(dataDir, 'studio.sqlite-wal')) +
    fileSizeOrZero(path.join(dataDir, 'studio.sqlite-shm'))
  );
}

export function inspectStudioStorage(studio: Studio): StorageSummary {
  const classified = classifyStudioAssets(studio);
  const exportsCache = scanDirectoryRecursive(studio.store.exportsDir);
  const backups = scanDirectoryRecursive(path.join(studio.store.dataDir, 'backups'));
  const snapshots = studio.store.snapshotStats();
  const databaseBytes = getDatabaseBytes(studio.store.dataDir);
  const totalBytes =
    classified.selectedInfo.bytes +
    classified.referenceInfo.bytes +
    classified.historyInfo.bytes +
    classified.orphanInfo.bytes +
    exportsCache.bytes +
    backups.bytes +
    databaseBytes;

  return {
    totalBytes,
    selectedAssets: classified.selectedInfo,
    referenceAssets: classified.referenceInfo,
    historyAssets: classified.historyInfo,
    exportsCache,
    orphanAssets: classified.orphanInfo,
    backups,
    snapshots,
    databaseBytes,
    convertibleToWebp: classified.convertibleToWebp,
  };
}

export function cleanupStudioStorage(studio: Studio, rawTargets: StorageCleanupTarget[]): StorageCleanupResult {
  const targetSet = new Set<StorageCleanupTarget>(rawTargets);
  const targets = [...targetSet];
  let deletedCount = 0;
  let freedBytes = 0;

  if (targetSet.has('history') || targetSet.has('orphans')) {
    const classified = classifyStudioAssets(studio);

    if (targetSet.has('history')) {
      for (const asset of classified.history) {
        // Double-check protection invariant: never delete selected, referenced, or in-flight assets
        if (classified.protectedIds.has(asset.id)) continue;
        const disk = classified.diskFileByAssetId.get(asset.id);
        studio.store.remove('assets', asset.id);
        if (disk) {
          try {
            rmSync(disk.fullPath, { force: true });
            freedBytes += disk.size;
          } catch { /* ignore */ }
        }
        deletedCount++;
      }
    }

    if (targetSet.has('orphans')) {
      for (const asset of classified.orphanDb) {
        if (classified.protectedIds.has(asset.id)) continue;
        const disk = classified.diskFileByAssetId.get(asset.id);
        studio.store.remove('assets', asset.id);
        if (disk) {
          try {
            rmSync(disk.fullPath, { force: true });
            freedBytes += disk.size;
          } catch { /* ignore */ }
        }
        deletedCount++;
      }
      for (const diskOrphan of classified.orphanDiskFiles) {
        try {
          rmSync(diskOrphan.fullPath, { force: true });
          freedBytes += diskOrphan.size;
          deletedCount++;
        } catch { /* ignore */ }
      }
    }
  }

  if (targetSet.has('exports')) {
    const cleared = clearDirectoryContents(studio.store.exportsDir);
    deletedCount += cleared.count;
    freedBytes += cleared.bytes;
  }

  if (targetSet.has('backups')) {
    const cleared = clearDirectoryContents(path.join(studio.store.dataDir, 'backups'));
    deletedCount += cleared.count;
    freedBytes += cleared.bytes;
  }

  if (targetSet.has('snapshots')) {
    const trimmed = studio.store.trimOldSnapshots(5);
    deletedCount += trimmed.deletedCount;
    freedBytes += trimmed.freedBytes;
  }

  if (targetSet.has('vacuum')) {
    const beforeDb = getDatabaseBytes(studio.store.dataDir);
    try {
      studio.store.db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
    } catch { /* ignore if busy */ }
    const afterDb = getDatabaseBytes(studio.store.dataDir);
    if (beforeDb > afterDb) freedBytes += (beforeDb - afterDb);
  }

  return {
    deletedCount,
    freedBytes,
    targets,
    summary: inspectStudioStorage(studio),
  };
}

interface PendingWebpCommit {
  id: string;
  oldPath: string;
  newPath: string;
  width: number;
  height: number;
  origSize: number;
  webpSize: number;
}

function isValidWebpBuffer(buf: Buffer): boolean {
  return (
    buf.length >= 12 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && // RIFF
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50 // WEBP
  );
}

/**
 * Safely converts stored non-WebP assets (PNG/JPEG) to WebP in-place with integrity verification:
 *   1. Parallel multi-core WebP encoding (effort: 2, alphaQuality: 100, sharp.concurrency(1))
 *   2. Verify RIFF/WEBP signature & output dimensions from encoder info
 *   3. Skip if WebP is not smaller than original
 *   4. Write <id>.webp -> batched atomic SQLite transaction -> delete old <id>.<ext> in parallel
 */
export class WebpCompressionManager {
  private state: WebpCompressJobState = {
    status: 'idle',
    quality: 90,
    lossless: false,
    total: 0,
    processed: 0,
    converted: 0,
    skipped: 0,
    failed: 0,
    beforeBytes: 0,
    afterBytes: 0,
    freedBytes: 0,
  };
  private cancelRequested = false;

  getState(): WebpCompressJobState {
    return { ...this.state };
  }

  cancel(): WebpCompressJobState {
    if (this.state.status === 'running') {
      this.cancelRequested = true;
    }
    return this.getState();
  }

  start(studio: Studio, options: WebpCompressOptions = {}): WebpCompressJobState {
    if (this.state.status === 'running') {
      return this.getState();
    }
    const quality = Math.max(50, Math.min(100, Math.round(options.quality ?? 90)));
    const lossless = Boolean(options.lossless);
    const includeSelected = options.includeSelected !== false;
    const includeHistory = Boolean(options.includeHistory);
    const includeReferences = Boolean(options.includeReferences);

    const classified = classifyStudioAssets(studio);
    const seenIds = new Set<string>();
    const queue: Asset[] = [];
    let preSkipped = 0;
    const enqueueList = (list: Asset[]) => {
      for (const asset of list) {
        if (seenIds.has(asset.id)) continue;
        seenIds.add(asset.id);
        if (isWebpAsset(asset)) {
          preSkipped++;
          continue;
        }
        queue.push(asset);
      }
    };
    if (includeSelected) enqueueList(classified.selectedList);
    if (includeHistory) enqueueList(classified.history);
    if (includeReferences) enqueueList(classified.referenceList);

    this.cancelRequested = false;
    this.state = {
      status: queue.length ? 'running' : 'completed',
      quality,
      lossless,
      total: queue.length,
      processed: 0,
      converted: 0,
      skipped: preSkipped,
      failed: 0,
      beforeBytes: 0,
      afterBytes: 0,
      freedBytes: 0,
      startedAt: new Date().toISOString(),
      ...(queue.length ? {} : { completedAt: new Date().toISOString() }),
    };

    if (queue.length > 0) {
      void this.runQueue(studio, queue, quality, lossless);
    }
    return this.getState();
  }

  private async runQueue(studio: Studio, queue: Asset[], quality: number, lossless: boolean) {
    let cursor = 0;
    const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
    const concurrency = Math.min(16, Math.max(4, cpuCount || 8));
    const BATCH_SIZE = 48;
    const prevSharpConcurrency = sharp.concurrency();
    // Run 1 libvips thread per image while scaling across all CPU cores via concurrent pipelines
    sharp.concurrency(1);

    const pendingBatch: PendingWebpCommit[] = [];
    const deletePromises = new Set<Promise<void>>();
    let committedAny = false;

    const scheduleDeletes = (paths: string[]) => {
      if (!paths.length) return;
      const p = Promise.allSettled(paths.map(target => rm(target, { force: true }))).then(() => {});
      deletePromises.add(p);
      void p.finally(() => deletePromises.delete(p));
    };

    const flushBatch = () => {
      if (!pendingBatch.length) return;
      const batch = pendingBatch.splice(0, pendingBatch.length);
      const oldPathsToRemove: string[] = [];
      const orphanNewPaths: string[] = [];
      try {
        studio.store.transaction(() => {
          const upsertStmt = studio.store.db.prepare(
            'INSERT INTO assets(id,value) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value',
          );
          for (const item of batch) {
            const current = studio.store.get<Asset>('assets', item.id);
            if (!current) {
              orphanNewPaths.push(item.newPath);
              this.state.skipped++;
              this.state.processed++;
              continue;
            }
            if (isWebpAsset(current)) {
              this.state.skipped++;
              this.state.processed++;
              continue;
            }
            const updated: Asset = {
              ...current,
              filename: replaceExtWithWebp(current.filename),
              mime: 'image/webp',
              width: item.width,
              height: item.height,
              size: item.webpSize,
              url: `/assets-store/${item.id}.webp`,
            };
            upsertStmt.run(updated.id, JSON.stringify(updated));
            if (path.resolve(item.oldPath) !== path.resolve(item.newPath)) {
              oldPathsToRemove.push(item.oldPath);
            }
            committedAny = true;
            this.state.converted++;
            this.state.beforeBytes += item.origSize;
            this.state.afterBytes += item.webpSize;
            this.state.freedBytes += (item.origSize - item.webpSize);
            this.state.processed++;
          }
        });
        scheduleDeletes([...oldPathsToRemove, ...orphanNewPaths]);
      } catch {
        // Transaction rolled back: keep all original files untouched and remove uncommitted .webp files
        const rollbackPaths = batch
          .filter(item => path.resolve(item.newPath) !== path.resolve(item.oldPath))
          .map(item => item.newPath);
        scheduleDeletes(rollbackPaths);
        this.state.failed += batch.length;
        this.state.processed += batch.length;
      }
    };

    const worker = async () => {
      while (!this.cancelRequested) {
        const idx = cursor++;
        if (idx >= queue.length) break;
        const item = queue[idx]!;
        const prepared = await this.encodeAndWriteOne(studio, item.id, quality, lossless);
        if (prepared) {
          pendingBatch.push(prepared);
          if (pendingBatch.length >= BATCH_SIZE) {
            flushBatch();
          }
        }
      }
    };

    let finalStatus: WebpCompressJobState['status'] = 'completed';
    let finalError: string | undefined;
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
      finalStatus = this.cancelRequested ? 'cancelled' : 'completed';
    } catch (error) {
      finalStatus = 'failed';
      finalError = error instanceof Error ? error.message : 'WebP 압축 중 오류가 발생했습니다.';
    } finally {
      flushBatch();
      await Promise.allSettled([...deletePromises]);
      if (committedAny) {
        studio.store.invalidateStateCache();
      }
      sharp.concurrency(prevSharpConcurrency);
      if (finalError) this.state.error = finalError;
      this.state.completedAt = new Date().toISOString();
      this.state.status = finalStatus;
    }
  }

  private async encodeAndWriteOne(
    studio: Studio,
    assetId: string,
    quality: number,
    lossless: boolean,
  ): Promise<PendingWebpCommit | null> {
    try {
      const live = studio.store.get<Asset>('assets', assetId);
      if (!live || isWebpAsset(live)) {
        this.state.skipped++;
        this.state.processed++;
        return null;
      }

      const oldPath = studio.assetPath(live.id);
      if (!existsSync(oldPath)) {
        this.state.skipped++;
        this.state.processed++;
        return null;
      }

      const origBuf = await readFile(oldPath);
      const origSize = origBuf.length;
      const { data: webpBuf, info } = await sharp(origBuf, { limitInputPixels: 40_000_000, animated: false })
        .webp(lossless ? { lossless: true, effort: 2 } : { quality, alphaQuality: 100, effort: 2 })
        .toBuffer({ resolveWithObject: true });

      if (!isValidWebpBuffer(webpBuf) || info.format !== 'webp' || !info.width || !info.height) {
        throw new Error('변환된 WebP 무결성 검증 실패');
      }

      // Never replace if WebP is not actually smaller
      if (webpBuf.length >= origSize) {
        this.state.skipped++;
        this.state.beforeBytes += origSize;
        this.state.afterBytes += origSize;
        this.state.processed++;
        return null;
      }

      const newPath = path.join(studio.store.assetsDir, `${live.id}.webp`);
      await writeFile(newPath, webpBuf);

      return {
        id: live.id,
        oldPath,
        newPath,
        width: info.width,
        height: info.height,
        origSize,
        webpSize: webpBuf.length,
      };
    } catch {
      this.state.failed++;
      this.state.processed++;
      return null;
    }
  }
}
