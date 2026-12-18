import { type Dirent, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import type {
  Asset,
  Job,
  Project,
  StorageBucketInfo,
  StorageCleanupResult,
  StorageCleanupTarget,
  StorageSummary,
} from '../shared/types.js';
import type { Studio } from './studio.js';

function scanDirectoryRecursive(dir: string): StorageBucketInfo {
  if (!existsSync(dir)) return { count: 0, bytes: 0 };
  let count = 0;
  let bytes = 0;
  const walk = (current: string) => {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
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
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return { count: 0, bytes: 0 };
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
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

interface ClassifiedAssets {
  selectedIds: Set<string>;
  referenceIds: Set<string>;
  protectedIds: Set<string>;
  history: Asset[];
  orphanDb: Asset[];
  orphanDiskFiles: Array<{ fullPath: string; size: number }>;
  selectedInfo: StorageBucketInfo;
  referenceInfo: StorageBucketInfo;
  historyInfo: StorageBucketInfo;
  orphanInfo: StorageBucketInfo;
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
  const history: Asset[] = [];
  const orphanDb: Asset[] = [];

  for (const asset of assets) {
    const diskSize = diskFileByAssetId.get(asset.id)?.size ?? asset.size ?? 0;
    if (selectedIds.has(asset.id)) {
      selectedInfo.count++;
      selectedInfo.bytes += diskSize;
    } else if (referenceIds.has(asset.id)) {
      referenceInfo.count++;
      referenceInfo.bytes += diskSize;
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
    history,
    orphanDb,
    orphanDiskFiles,
    selectedInfo,
    referenceInfo,
    historyInfo,
    orphanInfo,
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
