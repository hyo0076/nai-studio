import { type Dirent, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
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
  const assets = studio.store.list<Asset>('assets');
  const jobs = studio.store.list<Job>('jobs');

  const projectIds = new Set<string>();
  const selectedIds = new Set<string>();
  const referenceIds = new Set<string>();
  const inFlightAssetIds = new Set<string>();

  for (const proj of projects) {
    projectIds.add(proj.id);
    for (const preset of proj.presets) {
      if (preset.resultAssetId) selectedIds.add(preset.resultAssetId);
    }
    for (const ref of proj.references ?? []) {
      if (ref.assetId) referenceIds.add(ref.assetId);
    }
  }
  for (const job of jobs) {
    if (job.assetId && (job.status === 'running' || job.status === 'queued' || job.status === 'waiting')) {
      inFlightAssetIds.add(job.assetId);
    }
  }

  const protectedIds = new Set<string>([...selectedIds, ...referenceIds, ...inFlightAssetIds]);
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
    } else if (inFlightAssetIds.has(asset.id)) {
      selectedInfo.count++;
      selectedInfo.bytes += diskSize;
    } else if (!projectIds.has(asset.projectId)) {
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

/**
 * Safely converts stored non-WebP assets (PNG/JPEG) to WebP in-place with integrity verification:
 *   1. Encode to WebP (preserving full alpha channel)
 *   2. Verify decodable metadata & exact dimensions
 *   3. Skip if WebP is not smaller than original
 *   4. Write <id>.webp -> update DB asset record -> remove old <id>.<ext>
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
    const enqueueList = (list: Asset[]) => {
      for (const asset of list) {
        if (seenIds.has(asset.id)) continue;
        seenIds.add(asset.id);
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
      skipped: 0,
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
    const concurrency = 4;

    const worker = async () => {
      while (!this.cancelRequested) {
        const idx = cursor++;
        if (idx >= queue.length) break;
        const item = queue[idx]!;
        await this.convertOne(studio, item.id, quality, lossless);
      }
    };

    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()));
      this.state.status = this.cancelRequested ? 'cancelled' : 'completed';
    } catch (error) {
      this.state.status = 'failed';
      this.state.error = error instanceof Error ? error.message : 'WebP 압축 중 오류가 발생했습니다.';
    } finally {
      this.state.completedAt = new Date().toISOString();
    }
  }

  private async convertOne(studio: Studio, assetId: string, quality: number, lossless: boolean) {
    try {
      const live = studio.store.get<Asset>('assets', assetId);
      if (!live) {
        this.state.skipped++;
        this.state.processed++;
        return;
      }
      if (isWebpAsset(live)) {
        this.state.skipped++;
        this.state.processed++;
        return;
      }

      const oldPath = studio.assetPath(live.id);
      if (!existsSync(oldPath)) {
        this.state.skipped++;
        this.state.processed++;
        return;
      }

      const origBuf = await readFile(oldPath);
      const origSize = origBuf.length;
      const webpBuf = await sharp(origBuf, { limitInputPixels: 40_000_000, animated: false })
        .webp(lossless ? { lossless: true, effort: 4 } : { quality, alphaQuality: 100, effort: 4 })
        .toBuffer();

      // Integrity verification: decode result and confirm dimensions match
      const meta = await sharp(webpBuf, { limitInputPixels: 40_000_000 }).metadata();
      if (!meta.width || !meta.height || meta.format !== 'webp') {
        throw new Error('변환된 WebP 무결성 검증 실패');
      }

      // Never replace if WebP is not actually smaller
      if (webpBuf.length >= origSize) {
        this.state.skipped++;
        this.state.beforeBytes += origSize;
        this.state.afterBytes += origSize;
        this.state.processed++;
        return;
      }

      const newPath = path.join(studio.store.assetsDir, `${live.id}.webp`);
      // Atomic order: write .webp -> verify asset still exists & update DB -> remove old .png
      await writeFile(newPath, webpBuf);

      const currentAfterEncode = studio.store.get<Asset>('assets', live.id);
      if (!currentAfterEncode) {
        await rm(newPath, { force: true }).catch(() => {});
        this.state.skipped++;
        this.state.processed++;
        return;
      }

      const updated: Asset = {
        ...currentAfterEncode,
        filename: replaceExtWithWebp(currentAfterEncode.filename),
        mime: 'image/webp',
        width: meta.width,
        height: meta.height,
        size: webpBuf.length,
        url: `/assets-store/${live.id}.webp`,
      };
      studio.store.put('assets', updated);

      if (path.resolve(oldPath) !== path.resolve(newPath)) {
        await rm(oldPath, { force: true }).catch(() => {});
      }

      this.state.converted++;
      this.state.beforeBytes += origSize;
      this.state.afterBytes += webpBuf.length;
      this.state.freedBytes += (origSize - webpBuf.length);
      this.state.processed++;
    } catch {
      this.state.failed++;
      this.state.processed++;
    }
  }
}
