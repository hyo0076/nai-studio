import { createReadStream } from 'node:fs';
import { open, readFile, type FileHandle } from 'node:fs/promises';
import type { Writable } from 'node:stream';
import { crc32 as zlibCrc32, inflateRawSync } from 'node:zlib';

const ZIP64_U32_MAX = 0xffffffffn;
const ZIP64_U16_MAX = 0xffffn;
const UTF8_FLAG = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const STREAM_CHUNK_BYTES = 256 * 1024;
const SINGLE_READ_THRESHOLD = 16 * 1024 * 1024;
const MAX_CENTRAL_DIR_BYTES = 64 * 1024 * 1024;
const MAX_READ_ENTRIES = 100_000;

export type Zip64Entry =
  | { name: string; kind: 'buffer'; data: Buffer; mtime?: Date }
  | { name: string; kind: 'file'; filePath: string; size: number; mtime?: Date };

export interface PlannedZip64Entry {
  entry: Zip64Entry;
  nameBytes: Buffer;
  sizeBig: bigint;
  localHeaderOffset: bigint;
  localHeaderSize: number;
  cdHeaderSize: number;
  needsLocalZip64: boolean;
  needCdSize: boolean;
  needCdOffset: boolean;
  dosTime: number;
  dosDate: number;
}

export interface Zip64Plan {
  entries: PlannedZip64Entry[];
  cdStartOffset: bigint;
  cdSize: bigint;
  useZip64: boolean;
  forceZip64: boolean;
  totalBytes: bigint;
}

export interface Zip64PlanOptions {
  /** Force ZIP64 headers even for small archives (for testing ZIP64 compliance without 4 GiB fixtures). */
  forceZip64?: boolean;
  /** Shift initial offset for testing >4 GiB Central Directory offset encoding. */
  baseOffset?: bigint;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  const dosTime = ((date.getHours() & 0x1f) << 11)
    | ((date.getMinutes() & 0x3f) << 5)
    | ((date.getSeconds() >> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9)
    | (((date.getMonth() + 1) & 0x0f) << 5)
    | (date.getDate() & 0x1f);
  return { dosTime, dosDate };
}

function normalizeEntryName(raw: string): string {
  const clean = raw.replaceAll('\\', '/').replace(/^\/+/, '');
  if (!clean || clean.includes('\0')) throw new Error(`잘못된 ZIP 항목 이름입니다: ${raw}`);
  return clean;
}

/**
 * Pre-calculate exact ZIP / ZIP64 STORE layout and total archive byte length before writing byte 0.
 * Allows exact Content-Length headers and zero-buffering streaming even past 2 GiB and 4 GiB.
 */
export function planZip64Store(entries: readonly Zip64Entry[], options: Zip64PlanOptions = {}): Zip64Plan {
  const force = options.forceZip64 === true;
  let cursor = options.baseOffset ?? 0n;
  const planned: PlannedZip64Entry[] = [];
  let cdSize = 0n;
  let anyEntryZip64 = false;
  const defaultNow = new Date();

  for (const entry of entries) {
    const cleanName = normalizeEntryName(entry.name);
    const nameBytes = Buffer.from(cleanName, 'utf8');
    const sizeNum = entry.kind === 'buffer' ? entry.data.length : entry.size;
    if (!Number.isSafeInteger(sizeNum) || sizeNum < 0) {
      throw new Error(`잘못된 ZIP 항목 크기입니다: ${cleanName}`);
    }
    const sizeBig = BigInt(sizeNum);
    const localHeaderOffset = cursor;

    const needsLocalZip64 = force || sizeBig >= ZIP64_U32_MAX;
    const localExtraLen = needsLocalZip64 ? 20 : 0; // headerId(2)+size(2)+uncomp(8)+comp(8)
    const localHeaderSize = 30 + nameBytes.length + localExtraLen;

    const needCdSize = force || sizeBig >= ZIP64_U32_MAX;
    const needCdOffset = force || localHeaderOffset >= ZIP64_U32_MAX;
    const cdZip64Payload = (needCdSize ? 16 : 0) + (needCdOffset ? 8 : 0);
    const cdExtraLen = cdZip64Payload > 0 ? 4 + cdZip64Payload : 0;
    const cdHeaderSize = 46 + nameBytes.length + cdExtraLen;
    if (needsLocalZip64 || needCdSize || needCdOffset) anyEntryZip64 = true;

    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? defaultNow);
    planned.push({
      entry,
      nameBytes,
      sizeBig,
      localHeaderOffset,
      localHeaderSize,
      cdHeaderSize,
      needsLocalZip64,
      needCdSize,
      needCdOffset,
      dosTime,
      dosDate,
    });

    cursor += BigInt(localHeaderSize) + sizeBig;
    cdSize += BigInt(cdHeaderSize);
  }

  const cdStartOffset = cursor;
  const entryCountBig = BigInt(planned.length);
  const needsEocdZip64 = force
    || anyEntryZip64
    || entryCountBig >= ZIP64_U16_MAX
    || cdSize >= ZIP64_U32_MAX
    || cdStartOffset >= ZIP64_U32_MAX;

  const trailerSize = (needsEocdZip64 ? 56n + 20n : 0n) + 22n;
  const totalBytes = cdStartOffset - (options.baseOffset ?? 0n) + cdSize + trailerSize;

  return {
    entries: planned,
    cdStartOffset,
    cdSize,
    useZip64: needsEocdZip64,
    forceZip64: force,
    totalBytes,
  };
}

function buildLocalHeader(item: PlannedZip64Entry, crc: number): Buffer {
  const buf = Buffer.alloc(item.localHeaderSize);
  buf.writeUInt32LE(0x04034b50, 0);
  buf.writeUInt16LE(item.needsLocalZip64 ? 45 : 20, 4);
  buf.writeUInt16LE(UTF8_FLAG, 6);
  buf.writeUInt16LE(METHOD_STORE, 8);
  buf.writeUInt16LE(item.dosTime, 10);
  buf.writeUInt16LE(item.dosDate, 12);
  buf.writeUInt32LE(crc >>> 0, 14);
  const size32 = item.needsLocalZip64 ? 0xffffffff : Number(item.sizeBig);
  buf.writeUInt32LE(size32, 18);
  buf.writeUInt32LE(size32, 22);
  buf.writeUInt16LE(item.nameBytes.length, 26);
  buf.writeUInt16LE(item.needsLocalZip64 ? 20 : 0, 28);
  item.nameBytes.copy(buf, 30);
  if (item.needsLocalZip64) {
    const extraOff = 30 + item.nameBytes.length;
    buf.writeUInt16LE(0x0001, extraOff);
    buf.writeUInt16LE(16, extraOff + 2);
    buf.writeBigUInt64LE(item.sizeBig, extraOff + 4);
    buf.writeBigUInt64LE(item.sizeBig, extraOff + 12);
  }
  return buf;
}

function buildCentralDirHeader(item: PlannedZip64Entry, crc: number): Buffer {
  const buf = Buffer.alloc(item.cdHeaderSize);
  const cdZip64Payload = (item.needCdSize ? 16 : 0) + (item.needCdOffset ? 8 : 0);
  const cdExtraLen = cdZip64Payload > 0 ? 4 + cdZip64Payload : 0;

  buf.writeUInt32LE(0x02014b50, 0);
  buf.writeUInt16LE(45, 4); // version made by: MS-DOS (0), ZIP 4.5
  buf.writeUInt16LE(cdExtraLen > 0 ? 45 : 20, 6);
  buf.writeUInt16LE(UTF8_FLAG, 8);
  buf.writeUInt16LE(METHOD_STORE, 10);
  buf.writeUInt16LE(item.dosTime, 12);
  buf.writeUInt16LE(item.dosDate, 14);
  buf.writeUInt32LE(crc >>> 0, 16);
  const size32 = item.needCdSize ? 0xffffffff : Number(item.sizeBig);
  buf.writeUInt32LE(size32, 20);
  buf.writeUInt32LE(size32, 24);
  buf.writeUInt16LE(item.nameBytes.length, 28);
  buf.writeUInt16LE(cdExtraLen, 30);
  buf.writeUInt16LE(0, 32); // comment length
  buf.writeUInt16LE(0, 34); // disk number start
  buf.writeUInt16LE(0, 36); // internal attrs
  buf.writeUInt32LE(0, 38); // external attrs
  buf.writeUInt32LE(item.needCdOffset ? 0xffffffff : Number(item.localHeaderOffset), 42);
  item.nameBytes.copy(buf, 46);

  if (cdExtraLen > 0) {
    let off = 46 + item.nameBytes.length;
    buf.writeUInt16LE(0x0001, off);
    buf.writeUInt16LE(cdZip64Payload, off + 2);
    off += 4;
    if (item.needCdSize) {
      buf.writeBigUInt64LE(item.sizeBig, off);
      buf.writeBigUInt64LE(item.sizeBig, off + 8);
      off += 16;
    }
    if (item.needCdOffset) {
      buf.writeBigUInt64LE(item.localHeaderOffset, off);
    }
  }
  return buf;
}

function buildEndRecords(plan: Zip64Plan): Buffer {
  const forceZip64 = plan.forceZip64;
  const countBig = BigInt(plan.entries.length);
  const totalLen = (plan.useZip64 ? 56 + 20 : 0) + 22;
  const buf = Buffer.alloc(totalLen);
  let off = 0;

  if (plan.useZip64) {
    const zip64EocdOffset = plan.cdStartOffset + plan.cdSize;
    // ZIP64 End of Central Directory Record (56 bytes)
    buf.writeUInt32LE(0x06064b50, off);
    buf.writeBigUInt64LE(44n, off + 4);
    buf.writeUInt16LE(45, off + 12);
    buf.writeUInt16LE(45, off + 14);
    buf.writeUInt32LE(0, off + 16);
    buf.writeUInt32LE(0, off + 20);
    buf.writeBigUInt64LE(countBig, off + 24);
    buf.writeBigUInt64LE(countBig, off + 32);
    buf.writeBigUInt64LE(plan.cdSize, off + 40);
    buf.writeBigUInt64LE(plan.cdStartOffset, off + 48);
    off += 56;

    // ZIP64 End of Central Directory Locator (20 bytes)
    buf.writeUInt32LE(0x07064b50, off);
    buf.writeUInt32LE(0, off + 4);
    buf.writeBigUInt64LE(zip64EocdOffset, off + 8);
    buf.writeUInt32LE(1, off + 16);
    off += 20;
  }

  // Standard End of Central Directory Record (22 bytes)
  const count16 = (forceZip64 || countBig >= ZIP64_U16_MAX) ? 0xffff : Number(countBig);
  const cdSize32 = (forceZip64 || plan.cdSize >= ZIP64_U32_MAX) ? 0xffffffff : Number(plan.cdSize);
  const cdOff32 = (forceZip64 || plan.cdStartOffset >= ZIP64_U32_MAX) ? 0xffffffff : Number(plan.cdStartOffset);
  buf.writeUInt32LE(0x06054b50, off);
  buf.writeUInt16LE(0, off + 4);
  buf.writeUInt16LE(0, off + 6);
  buf.writeUInt16LE(count16, off + 8);
  buf.writeUInt16LE(count16, off + 10);
  buf.writeUInt32LE(cdSize32, off + 12);
  buf.writeUInt32LE(cdOff32, off + 16);
  buf.writeUInt16LE(0, off + 20);
  return buf;
}

async function writeWithDrain(stream: Writable, chunk: Buffer, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || stream.destroyed || stream.writableEnded) {
    throw new Error('다운로드 연결이 중단되었습니다.');
  }
  if (stream.write(chunk)) return;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
      stream.off('close', onClose);
      signal?.removeEventListener('abort', onAbort);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (err: Error) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error('다운로드 연결이 닫혔습니다.')); };
    const onAbort = () => { cleanup(); reject(new Error('다운로드가 취소되었습니다.')); };
    stream.once('drain', onDrain);
    stream.once('error', onError);
    stream.once('close', onClose);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function computeFileCrc32Streaming(filePath: string, expectedSize: number, signal?: AbortSignal): Promise<number> {
  let crc = 0;
  let total = 0;
  const rs = createReadStream(filePath, { highWaterMark: STREAM_CHUNK_BYTES });
  try {
    for await (const chunk of rs) {
      if (signal?.aborted) throw new Error('다운로드가 취소되었습니다.');
      const buf = chunk as Buffer;
      total += buf.length;
      crc = zlibCrc32(buf, crc);
    }
  } finally {
    rs.destroy();
  }
  if (total !== expectedSize) {
    throw new Error(`백업 중 파일 크기가 변경되었습니다: ${filePath}`);
  }
  return crc >>> 0;
}

/**
 * Stream a complete ZIP / ZIP64 STORE archive directly to `writable` with O(1) RAM and backpressure.
 * Does NOT call `writable.end()` unless `endStream` is true (default: true).
 */
export async function streamZip64Store(
  plan: Zip64Plan,
  writable: Writable,
  options: { signal?: AbortSignal; endStream?: boolean } = {},
): Promise<void> {
  const { signal, endStream = true } = options;
  const crcs = new Uint32Array(plan.entries.length);

  for (let i = 0; i < plan.entries.length; i++) {
    if (signal?.aborted) throw new Error('다운로드가 취소되었습니다.');
    const item = plan.entries[i]!;
    const entry = item.entry;

    if (entry.kind === 'buffer') {
      const crc = zlibCrc32(entry.data) >>> 0;
      crcs[i] = crc;
      await writeWithDrain(writable, buildLocalHeader(item, crc), signal);
      for (let off = 0; off < entry.data.length; off += STREAM_CHUNK_BYTES) {
        const slice = entry.data.subarray(off, Math.min(entry.data.length, off + STREAM_CHUNK_BYTES));
        await writeWithDrain(writable, slice, signal);
      }
      continue;
    }

    // File entry: keep peak RAM strictly O(1)
    if (entry.size <= SINGLE_READ_THRESHOLD) {
      const buf = await readFile(entry.filePath);
      if (buf.length !== entry.size) {
        throw new Error(`백업 중 파일 크기가 변경되었습니다: ${entry.name}`);
      }
      const crc = zlibCrc32(buf) >>> 0;
      crcs[i] = crc;
      await writeWithDrain(writable, buildLocalHeader(item, crc), signal);
      for (let off = 0; off < buf.length; off += STREAM_CHUNK_BYTES) {
        const slice = buf.subarray(off, Math.min(buf.length, off + STREAM_CHUNK_BYTES));
        await writeWithDrain(writable, slice, signal);
      }
    } else {
      const crc = await computeFileCrc32Streaming(entry.filePath, entry.size, signal);
      crcs[i] = crc;
      await writeWithDrain(writable, buildLocalHeader(item, crc), signal);
      const rs = createReadStream(entry.filePath, { highWaterMark: STREAM_CHUNK_BYTES });
      let written = 0;
      try {
        for await (const chunk of rs) {
          if (signal?.aborted) throw new Error('다운로드가 취소되었습니다.');
          const buf = chunk as Buffer;
          written += buf.length;
          await writeWithDrain(writable, buf, signal);
        }
      } finally {
        rs.destroy();
      }
      if (written !== entry.size) {
        throw new Error(`백업 중 파일 크기가 변경되었습니다: ${entry.name}`);
      }
    }
  }

  // Stream Central Directory records
  for (let i = 0; i < plan.entries.length; i++) {
    if (signal?.aborted) throw new Error('다운로드가 취소되었습니다.');
    await writeWithDrain(writable, buildCentralDirHeader(plan.entries[i]!, crcs[i]!), signal);
  }

  // Stream ZIP64 EOCD + Locator (if needed) + standard EOCD
  await writeWithDrain(writable, buildEndRecords(plan), signal);

  if (endStream) {
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        writable.off('error', onError);
        writable.off('close', onClose);
        signal?.removeEventListener('abort', onAbort);
      };
      const onError = (err: Error) => { cleanup(); reject(err); };
      const onClose = () => {
        cleanup();
        if (writable.writableFinished) resolve();
        else reject(new Error('다운로드 연결이 완료 전에 닫혔습니다.'));
      };
      const onAbort = () => { cleanup(); reject(new Error('다운로드가 취소되었습니다.')); };
      writable.once('error', onError);
      writable.once('close', onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      writable.end(() => {
        cleanup();
        resolve();
      });
    });
  }
}

export interface Zip64ReadEntry {
  name: string;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: bigint;
  directory: boolean;
}

export interface Zip64DiskReader {
  entries: Zip64ReadEntry[];
  byName: Map<string, Zip64ReadEntry>;
  readEntry(entry: Zip64ReadEntry, maxBytes?: number): Promise<Buffer>;
  close(): Promise<void>;
}

function sanitizeZipEntryPath(input: string): string {
  if (input.includes('\0') || input.includes('\uFFFD')) throw new Error('압축 파일에 잘못된 경로 이름이 있습니다.');
  const normalized = input.replaceAll('\\', '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/u.test(normalized)) {
    throw new Error(`압축 파일의 절대 경로는 허용되지 않습니다: ${input}`);
  }
  const parts = normalized.split('/');
  if (parts.includes('..')) {
    throw new Error(`압축 파일의 상위 경로는 허용되지 않습니다: ${input}`);
  }
  return parts.filter(part => part !== '' && part !== '.').join('/');
}

async function readExactAt(fh: FileHandle, offset: bigint, length: number): Promise<Buffer> {
  if (offset < 0n || offset > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('지원하지 않는 ZIP 오프셋 범위입니다.');
  }
  const buf = Buffer.alloc(length);
  let pos = 0;
  let cur = Number(offset);
  while (pos < length) {
    const { bytesRead } = await fh.read(buf, pos, length - pos, cur);
    if (bytesRead <= 0) throw new Error('ZIP 파일이 예상보다 일찍 끝났습니다.');
    pos += bytesRead;
    cur += bytesRead;
  }
  return buf;
}

/**
 * Open a standard ZIP or ZIP64 archive directly from disk without loading the whole file into RAM.
 * Supports archives > 2 GiB and > 4 GiB cleanly for folder-backup restoration.
 */
export async function openZip64Reader(filePath: string): Promise<Zip64DiskReader> {
  const fh = await open(filePath, 'r');
  try {
    const st = await fh.stat({ bigint: true });
    const fileSize = st.size;
    if (fileSize < 22n) throw new Error('손상되었거나 지원하지 않는 ZIP 파일입니다.');

    const tailLen = Number(fileSize < 65557n ? fileSize : 65557n);
    const tailOffset = fileSize - BigInt(tailLen);
    const tail = await readExactAt(fh, tailOffset, tailLen);

    let eocdRel = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) {
        eocdRel = i;
        break;
      }
    }
    if (eocdRel < 0) throw new Error('손상되었거나 지원하지 않는 ZIP 파일입니다.');

    const eocdAbs = tailOffset + BigInt(eocdRel);
    const diskNum = tail.readUInt16LE(eocdRel + 4);
    const cdDisk = tail.readUInt16LE(eocdRel + 6);
    const diskEntries16 = tail.readUInt16LE(eocdRel + 8);
    const totalEntries16 = tail.readUInt16LE(eocdRel + 10);
    const cdSize32 = tail.readUInt32LE(eocdRel + 12);
    const cdOffset32 = tail.readUInt32LE(eocdRel + 16);

    let entryCount = BigInt(totalEntries16);
    let cdSize = BigInt(cdSize32);
    let cdOffset = BigInt(cdOffset32);

    const hasZip64Sentinel = diskNum === 0xffff || cdDisk === 0xffff || diskEntries16 === 0xffff
      || totalEntries16 === 0xffff || cdSize32 === 0xffffffff || cdOffset32 === 0xffffffff;

    // Check for ZIP64 EOCD Locator (20 bytes immediately preceding EOCD)
    if (eocdAbs >= 20n) {
      const loc = await readExactAt(fh, eocdAbs - 20n, 20);
      if (loc.readUInt32LE(0) === 0x07064b50) {
        const z64Disk = loc.readUInt32LE(4);
        const z64EocdOffset = loc.readBigUInt64LE(8);
        const totalDisks = loc.readUInt32LE(16);
        if (z64Disk !== 0 || totalDisks > 1) throw new Error('분할 ZIP 파일은 지원하지 않습니다.');
        if (z64EocdOffset + 56n > eocdAbs - 20n) throw new Error('잘못된 ZIP64 메타데이터입니다.');
        const z64 = await readExactAt(fh, z64EocdOffset, 56);
        if (z64.readUInt32LE(0) !== 0x06064b50) throw new Error('잘못된 ZIP64 레코드입니다.');
        const z64DiskNum = z64.readUInt32LE(16);
        const z64CdDisk = z64.readUInt32LE(20);
        const z64DiskEntries = z64.readBigUInt64LE(24);
        const z64TotalEntries = z64.readBigUInt64LE(32);
        if (z64DiskNum !== 0 || z64CdDisk !== 0 || z64DiskEntries !== z64TotalEntries) {
          throw new Error('분할 ZIP64 파일은 지원하지 않습니다.');
        }
        entryCount = z64TotalEntries;
        cdSize = z64.readBigUInt64LE(40);
        cdOffset = z64.readBigUInt64LE(48);
      } else if (hasZip64Sentinel) {
        throw new Error('손상된 ZIP64 파일입니다 (ZIP64 로케이터 누락).');
      }
    } else if (hasZip64Sentinel) {
      throw new Error('손상된 ZIP64 파일입니다.');
    }

    if (!hasZip64Sentinel && (diskNum !== 0 || cdDisk !== 0 || diskEntries16 !== totalEntries16)) {
      throw new Error('분할 ZIP 파일은 지원하지 않습니다.');
    }
    if (entryCount > BigInt(MAX_READ_ENTRIES)) {
      throw new Error(`ZIP 항목 수가 허용 범위(${MAX_READ_ENTRIES.toLocaleString()}개)를 넘습니다.`);
    }
    if (cdSize > BigInt(MAX_CENTRAL_DIR_BYTES) || cdOffset + cdSize > eocdAbs) {
      throw new Error('ZIP 중앙 디렉터리가 손상되었거나 허용 범위를 넘었습니다.');
    }

    const cdBuf = await readExactAt(fh, cdOffset, Number(cdSize));
    const entries: Zip64ReadEntry[] = [];
    const byName = new Map<string, Zip64ReadEntry>();
    const seenLower = new Set<string>();
    let off = 0;

    for (let i = 0; i < Number(entryCount); i++) {
      if (off + 46 > cdBuf.length || cdBuf.readUInt32LE(off) !== 0x02014b50) {
        throw new Error('잘못된 ZIP 중앙 디렉터리 항목입니다.');
      }
      const flags = cdBuf.readUInt16LE(off + 8);
      const method = cdBuf.readUInt16LE(off + 10);
      const expectedCrc = cdBuf.readUInt32LE(off + 16);
      let compSizeBig = BigInt(cdBuf.readUInt32LE(off + 20));
      let uncompSizeBig = BigInt(cdBuf.readUInt32LE(off + 24));
      const nameLen = cdBuf.readUInt16LE(off + 28);
      const extraLen = cdBuf.readUInt16LE(off + 30);
      const commentLen = cdBuf.readUInt16LE(off + 32);
      const extAttrs = cdBuf.readUInt32LE(off + 38);
      let localOffBig = BigInt(cdBuf.readUInt32LE(off + 42));
      const end = off + 46 + nameLen + extraLen + commentLen;
      if (end > cdBuf.length) throw new Error('ZIP 디렉터리 항목 길이가 잘못되었습니다.');

      if ((flags & 1) || (method !== METHOD_STORE && method !== METHOD_DEFLATE)) {
        throw new Error('암호화되었거나 지원하지 않는 ZIP 압축 방식입니다.');
      }
      const unixType = (extAttrs >>> 16) & 0xf000;
      if (unixType && unixType !== 0x8000 && unixType !== 0x4000) {
        throw new Error('ZIP의 심볼릭 링크/특수 파일은 허용되지 않습니다.');
      }

      // Parse ZIP64 Extended Information extra field (0x0001) if any 32-bit field is 0xFFFFFFFF
      if (uncompSizeBig === ZIP64_U32_MAX || compSizeBig === ZIP64_U32_MAX || localOffBig === ZIP64_U32_MAX) {
        let exOff = off + 46 + nameLen;
        const exEnd = exOff + extraLen;
        let parsedZip64 = false;
        while (exOff + 4 <= exEnd) {
          const id = cdBuf.readUInt16LE(exOff);
          const sz = cdBuf.readUInt16LE(exOff + 2);
          exOff += 4;
          if (exOff + sz > exEnd) break;
          if (id === 0x0001) {
            let p = exOff;
            if (uncompSizeBig === ZIP64_U32_MAX && p + 8 <= exOff + sz) {
              uncompSizeBig = cdBuf.readBigUInt64LE(p);
              p += 8;
            }
            if (compSizeBig === ZIP64_U32_MAX && p + 8 <= exOff + sz) {
              compSizeBig = cdBuf.readBigUInt64LE(p);
              p += 8;
            }
            if (localOffBig === ZIP64_U32_MAX && p + 8 <= exOff + sz) {
              localOffBig = cdBuf.readBigUInt64LE(p);
              p += 8;
            }
            parsedZip64 = true;
            break;
          }
          exOff += sz;
        }
        if (!parsedZip64) throw new Error('ZIP64 확장 필드를 찾을 수 없습니다.');
      }

      const rawName = cdBuf.subarray(off + 46, off + 46 + nameLen).toString('utf8');
      const name = sanitizeZipEntryPath(rawName);
      const directory = rawName.endsWith('/') || unixType === 0x4000;
      if (name) {
        const lower = name.toLocaleLowerCase('en-US');
        if (seenLower.has(lower)) throw new Error(`ZIP에 중복 경로가 있습니다: ${name}`);
        seenLower.add(lower);
      }

      const compSizeNum = Number(compSizeBig);
      const uncompSizeNum = Number(uncompSizeBig);
      if (!Number.isSafeInteger(compSizeNum) || !Number.isSafeInteger(uncompSizeNum)) {
        throw new Error(`단일 ZIP 항목이 너무 큽니다: ${name}`);
      }

      const rec: Zip64ReadEntry = {
        name,
        method,
        crc32: expectedCrc,
        compressedSize: compSizeNum,
        uncompressedSize: uncompSizeNum,
        localHeaderOffset: localOffBig,
        directory,
      };
      entries.push(rec);
      if (name && !directory) byName.set(name, rec);
      off = end;
    }

    return {
      entries,
      byName,
      async readEntry(entry: Zip64ReadEntry, maxBytes = 64 * 1024 * 1024): Promise<Buffer> {
        if (entry.directory) return Buffer.alloc(0);
        if (entry.uncompressedSize > maxBytes || entry.compressedSize > maxBytes) {
          throw new Error(`ZIP 항목 크기가 제한(${Math.round(maxBytes / (1024 * 1024))} MB)을 넘습니다: ${entry.name}`);
        }
        const localHead = await readExactAt(fh, entry.localHeaderOffset, 30);
        if (localHead.readUInt32LE(0) !== 0x04034b50) {
          throw new Error(`잘못된 ZIP 로컬 헤더입니다: ${entry.name}`);
        }
        const localNameLen = localHead.readUInt16LE(26);
        const localExtraLen = localHead.readUInt16LE(28);
        const dataOffset = entry.localHeaderOffset + BigInt(30 + localNameLen + localExtraLen);
        if (dataOffset + BigInt(entry.compressedSize) > cdOffset) {
          throw new Error(`ZIP 항목 경계가 손상되었습니다: ${entry.name}`);
        }
        const raw = entry.compressedSize > 0
          ? await readExactAt(fh, dataOffset, entry.compressedSize)
          : Buffer.alloc(0);
        const out = entry.method === METHOD_STORE
          ? raw
          : inflateRawSync(raw, { maxOutputLength: Math.max(1, entry.uncompressedSize) });
        if (out.length !== entry.uncompressedSize || (zlibCrc32(out) >>> 0) !== entry.crc32) {
          throw new Error(`ZIP 데이터가 손상되었습니다: ${entry.name}`);
        }
        return out;
      },
      async close() {
        await fh.close();
      },
    };
  } catch (error) {
    await fh.close().catch(() => {});
    throw error;
  }
}
