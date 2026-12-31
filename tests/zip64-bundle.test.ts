import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createWriteStream } from 'node:fs';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import type { AddressInfo } from 'node:net';
import AdmZip from 'adm-zip';
import sharp from 'sharp';
import { createApp } from '../src/server/index.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { openZip64Reader, planZip64Store, streamZip64Store, type Zip64Entry } from '../src/server/zip64-stream.js';
import type { Project, ProjectFolder, StylePreset } from '../src/shared/types.js';

const pinkPng = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#f5a9c4' } }).png().toBuffer();
const bluePng = await sharp({ create: { width: 12, height: 20, channels: 4, background: '#7fb3ff' } }).png().toBuffer();
const refPng = await sharp({ create: { width: 10, height: 10, channels: 4, background: '#ffe082' } }).png().toBuffer();

async function tempDir(t: TestContext, prefix = 'nai-zip64-test-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(async () => {
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith(prefix));
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

async function studioFixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-zip64-studio-'));
  const store = new Store(dir, Buffer.alloc(32, 71));
  const forbidden = async () => { throw new Error('Backup/restore must never call generation provider'); };
  const studio = new Studio(store, { startWorker: false, generate: forbidden, subscription: forbidden });
  const server = createApp(studio, { automationToken: 'zip64-test-token' }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => { server.close(err => err ? reject(err) : resolve()); server.closeAllConnections(); });
    await studio.close();
    store.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('nai-zip64-studio-'));
    await rm(dir, { recursive: true, force: true });
  });
  const session = await fetch(`${base}/api/session`).then(r => r.json()) as { csrfToken: string };
  return { dir, store, studio, base, csrf: session.csrfToken };
}

async function streamPlanToBuffer(plan: ReturnType<typeof planZip64Store>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const sink = new Writable({
    write(chunk, _enc, cb) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      cb();
    },
  });
  await streamZip64Store(plan, sink, { endStream: true });
  return Buffer.concat(chunks);
}

test('zip64-stream STORE writer matches exact planned byte length and interoperates with AdmZip and openZip64Reader', async t => {
  const dir = await tempDir(t);
  const largePayload = Buffer.alloc(600 * 1024);
  for (let i = 0; i < largePayload.length; i++) largePayload[i] = (i * 31 + 7) & 0xff;
  const largeFile = path.join(dir, 'sample-large.bin');
  await writeFile(largeFile, largePayload);

  const entries: Zip64Entry[] = [
    { name: 'folder.json', kind: 'buffer', data: Buffer.from('{"hello":"뇨루"}', 'utf8') },
    { name: '세라피나/images/기쁜 표정.png', kind: 'buffer', data: pinkPng },
    { name: '세라피나/empty.txt', kind: 'buffer', data: Buffer.alloc(0) },
    { name: '세라피나/images/big.bin', kind: 'file', filePath: largeFile, size: largePayload.length },
  ];

  const plan = planZip64Store(entries);
  assert.equal(plan.useZip64, false);
  const zipPath = path.join(dir, 'out.zip');
  const ws = createWriteStream(zipPath);
  await streamZip64Store(plan, ws, { endStream: true });

  const raw = await readFile(zipPath);
  assert.equal(BigInt(raw.length), plan.totalBytes, 'streamed byte length must match plan.totalBytes exactly');

  // Verify compatibility with AdmZip
  const adm = new AdmZip(raw);
  assert.equal(adm.getEntries().length, 4);
  assert.deepEqual(adm.readFile('세라피나/images/기쁜 표정.png'), pinkPng);
  assert.deepEqual(adm.readFile('세라피나/images/big.bin'), largePayload);
  assert.equal(adm.readFile('세라피나/empty.txt')?.length, 0);

  // Verify disk-streaming openZip64Reader
  const reader = await openZip64Reader(zipPath);
  try {
    assert.equal(reader.entries.length, 4);
    assert.equal((await reader.readEntry(reader.byName.get('folder.json')!)).toString('utf8'), '{"hello":"뇨루"}');
    assert.deepEqual(await reader.readEntry(reader.byName.get('세라피나/images/기쁜 표정.png')!), pinkPng);
    assert.deepEqual(await reader.readEntry(reader.byName.get('세라피나/images/big.bin')!), largePayload);
    assert.equal((await reader.readEntry(reader.byName.get('세라피나/empty.txt')!)).length, 0);
  } finally {
    await reader.close();
  }
});

test('zip64-stream writes valid PKWARE ZIP64 records (forceZip64 and >4 GiB virtual layout/offset) and reads them back', async t => {
  const dir = await tempDir(t);
  const entries: Zip64Entry[] = [
    { name: 'folder.json', kind: 'buffer', data: Buffer.from('{"zip64":true}', 'utf8') },
    { name: '캐릭터A/images/happy.png', kind: 'buffer', data: pinkPng },
  ];

  // 1. Force ZIP64 headers on a real file and verify full round-trip with openZip64Reader
  const forcedPlan = planZip64Store(entries, { forceZip64: true });
  assert.equal(forcedPlan.useZip64, true);
  assert.equal(forcedPlan.forceZip64, true);
  const forcedBuf = await streamPlanToBuffer(forcedPlan);
  assert.equal(BigInt(forcedBuf.length), forcedPlan.totalBytes);

  // Check Local Header ZIP64 sentinel & 0x0001 extra field
  assert.equal(forcedBuf.readUInt32LE(0), 0x04034b50);
  assert.equal(forcedBuf.readUInt16LE(4), 45);
  assert.equal(forcedBuf.readUInt32LE(18), 0xffffffff);
  assert.equal(forcedBuf.readUInt32LE(22), 0xffffffff);
  assert.equal(forcedBuf.readUInt16LE(28), 20);
  // Check standard EOCD at end has ZIP64 sentinels & ZIP64 Locator + ZIP64 EOCD right before it
  const eocdOff = forcedBuf.length - 22;
  assert.equal(forcedBuf.readUInt32LE(eocdOff), 0x06054b50);
  assert.equal(forcedBuf.readUInt16LE(eocdOff + 10), 0xffff);
  assert.equal(forcedBuf.readUInt32LE(eocdOff + 12), 0xffffffff);
  assert.equal(forcedBuf.readUInt32LE(eocdOff + 16), 0xffffffff);
  assert.equal(forcedBuf.readUInt32LE(eocdOff - 20), 0x07064b50);
  assert.equal(forcedBuf.readUInt32LE(eocdOff - 76), 0x06064b50);

  const forcedZipPath = path.join(dir, 'forced-zip64.zip');
  await writeFile(forcedZipPath, forcedBuf);
  const reader = await openZip64Reader(forcedZipPath);
  try {
    assert.equal(reader.entries.length, 2);
    assert.equal((await reader.readEntry(reader.byName.get('folder.json')!)).toString('utf8'), '{"zip64":true}');
    assert.deepEqual(await reader.readEntry(reader.byName.get('캐릭터A/images/happy.png')!), pinkPng);
  } finally {
    await reader.close();
  }

  // 2. Virtual >4 GiB plan automatically activates ZIP64 without forceZip64
  const twoGiB = 2 * 1024 * 1024 * 1024;
  const virtualPlan = planZip64Store([
    { name: 'a.bin', kind: 'file', filePath: 'virtual-a', size: twoGiB },
    { name: 'b.bin', kind: 'file', filePath: 'virtual-b', size: twoGiB },
    { name: 'c.bin', kind: 'file', filePath: 'virtual-c', size: 1024 * 1024 },
  ]);
  assert.equal(virtualPlan.useZip64, true);
  assert.ok(virtualPlan.totalBytes > 0x1_0000_0000n, 'totalBytes must exceed 4 GiB');
  assert.equal(virtualPlan.entries[0]!.needCdOffset, false);
  assert.equal(virtualPlan.entries[2]!.needCdOffset, true, '3rd entry starts past 4 GiB and requires 64-bit CD offset');
  assert.ok(virtualPlan.entries[2]!.localHeaderOffset > 0x1_0000_0000n);

  // 3. Base offset >4 GiB encodes exact 64-bit offsets into Central Directory & ZIP64 EOCD
  const baseOffset = 0x1_0000_0000n;
  const shiftedPlan = planZip64Store(entries, { baseOffset });
  assert.equal(shiftedPlan.useZip64, true);
  assert.equal(shiftedPlan.entries[0]!.needCdOffset, true);
  const shiftedBuf = await streamPlanToBuffer(shiftedPlan);
  assert.equal(BigInt(shiftedBuf.length), shiftedPlan.totalBytes);
  const z64EocdPos = shiftedBuf.length - 22 - 20 - 56;
  assert.equal(shiftedBuf.readUInt32LE(z64EocdPos), 0x06064b50);
  assert.equal(shiftedBuf.readBigUInt64LE(z64EocdPos + 48), shiftedPlan.cdStartOffset);
  assert.ok(shiftedPlan.cdStartOffset > 0x1_0000_0000n);
});

test('openZip64Reader rejects path traversal and CRC corruption and reads legacy DEFLATE zips', async t => {
  const dir = await tempDir(t);
  // Legacy AdmZip DEFLATE compatibility
  const legacyZip = new AdmZip();
  legacyZip.addFile('folder.json', Buffer.from('{"legacy":true}', 'utf8'));
  legacyZip.addFile('캐릭터/images/happy.png', pinkPng);
  const legacyPath = path.join(dir, 'legacy-deflate.zip');
  await writeFile(legacyPath, legacyZip.toBuffer());

  const reader = await openZip64Reader(legacyPath);
  try {
    assert.equal((await reader.readEntry(reader.byName.get('folder.json')!)).toString('utf8'), '{"legacy":true}');
    assert.deepEqual(await reader.readEntry(reader.byName.get('캐릭터/images/happy.png')!), pinkPng);
  } finally {
    await reader.close();
  }

  // CRC corruption detection
  const plan = planZip64Store([{ name: 'data.bin', kind: 'buffer', data: Buffer.from('original-bytes', 'utf8') }]);
  const corrupted = await streamPlanToBuffer(plan);
  const payloadPos = corrupted.indexOf(Buffer.from('original-bytes', 'utf8'));
  assert.ok(payloadPos > 0);
  corrupted[payloadPos] ^= 0xff;
  const corruptPath = path.join(dir, 'corrupt.zip');
  await writeFile(corruptPath, corrupted);
  const badReader = await openZip64Reader(corruptPath);
  try {
    await assert.rejects(() => badReader.readEntry(badReader.byName.get('data.bin')!), /손상/u);
  } finally {
    await badReader.close();
  }

  // Traversal detection
  const badPlan = planZip64Store([{ name: '../escape.txt', kind: 'buffer', data: Buffer.from('nope', 'utf8') }]);
  const traversalPath = path.join(dir, 'traversal.zip');
  await writeFile(traversalPath, await streamPlanToBuffer(badPlan));
  await assert.rejects(() => openZip64Reader(traversalPath), /상위 경로/u);
});

test('HTTP streaming folder backup omits ETag, matches Content-Length, and restores end-to-end via both restore-bundle and /api/import', async t => {
  const f = await studioFixture(t);
  const folder = f.studio.createFolder({ name: '혈귀강호 백업' });
  const style: StylePreset = f.store.put('styles', {
    id: 'style-folder-backup',
    name: '수채화 백업 화풍',
    stylePrompt: 'artist:nyoru_test',
    qualityPrompt: 'best quality',
    suffixPrompt: '',
    negativePrompt: 'lowres',
    generation: { model: 'v5-full', steps: 28 },
  });
  f.studio.applyFolderStyle(folder.id, { stylePresetId: style.id, overwriteExisting: true });

  // Empty folder returns clear 400 error on /info and /export-bundle
  const emptyInfoRes = await fetch(`${f.base}/api/folders/${folder.id}/export-bundle/info`);
  assert.equal(emptyInfoRes.status, 400);
  const emptyErr = await emptyInfoRes.json() as { error: string };
  assert.match(emptyErr.error, /내보낼 캐릭터가 없습니다/u);

  const charA = f.studio.createProject({
    name: '세라피나',
    exportName: 'seraphina',
    folderId: folder.id,
    sheet: '은발에 차분한 눈매의 검사',
    characterTags: 'silver hair, blue eyes, tareme',
    characterNaturalLanguage: 'A composed silver-haired swordswoman.',
    negativeTags: 'red eyes',
  });
  const charB = f.studio.createProject({
    name: '루나',
    exportName: 'luna',
    folderId: folder.id,
    sheet: '장난기 많은 단발 마법사',
    characterTags: 'black hair, short hair, amber eyes',
    companionCharacters: [{ name: '세라피나 동료', linkedProjectId: charA.id, characterTags: 'cloak' }],
  });

  // Update preset fields (framing, width, height, naturalLanguage, seed, characters) and attach images + references
  const pA0 = charA.presets[0]!;
  f.studio.updatePreset(charA.id, pA0.id, {
    prompt: 'gentle smile, looking at viewer',
    naturalLanguage: 'She offers a soft, reassuring smile.',
    framing: 'upper body',
    width: 1216,
    height: 832,
    seed: 123456,
  });
  await f.studio.saveAsset(charA.id, pA0.id, pinkPng, 'generated', 'happy.png', true);
  const refAsset = await f.studio.saveAsset(charA.id, null, refPng, 'reference', 'ref_outfit.png', false);
  f.studio.updateProject(charA.id, {
    references: [{ assetId: refAsset.id, enabled: true, strength: 0.75, fidelity: 0.85, mode: 'character&style', preferSameOutfit: true }],
  });

  const pB0 = charB.presets[0]!;
  const compId = f.studio.project(charB.id).companionCharacters![0]!.id;
  f.studio.updatePreset(charB.id, pB0.id, {
    prompt: 'smug grin',
    characters: [{ companionId: compId, linkedProjectId: charA.id, prompt: 'standing beside her' }],
  });
  await f.studio.saveAsset(charB.id, pB0.id, bluePng, 'generated', 'smug.png', true);

  // 1. Pre-flight /info check
  const infoRes = await fetch(`${f.base}/api/folders/${folder.id}/export-bundle/info`);
  assert.equal(infoRes.status, 200);
  const info = await infoRes.json() as {
    ok: boolean; filename: string; folderName: string; characterCount: number; fileCount: number; totalBytes: number; totalBytesStr: string; useZip64: boolean;
  };
  assert.equal(info.ok, true);
  assert.equal(info.folderName, '혈귀강호 백업');
  assert.equal(info.characterCount, 2);
  assert.equal(info.useZip64, false);

  // 2. Streaming /export-bundle check — MUST NOT have ETag, MUST have exact Content-Length
  const dlRes = await fetch(`${f.base}/api/folders/${folder.id}/export-bundle`);
  assert.equal(dlRes.status, 200);
  assert.equal(dlRes.headers.get('etag'), null, 'Streaming ZIP route must bypass Express res.send() ETag hashing');
  assert.equal(dlRes.headers.get('content-type'), 'application/zip');
  const zipBuf = Buffer.from(await dlRes.arrayBuffer());
  assert.equal(dlRes.headers.get('content-length'), String(zipBuf.length));
  assert.equal(String(zipBuf.length), info.totalBytesStr);

  // Verify archive entries via AdmZip
  const inspectZip = new AdmZip(zipBuf);
  const names = inspectZip.getEntries().map(e => e.entryName);
  assert.ok(names.includes('folder.json'));
  assert.ok(names.includes('seraphina/character.json'));
  assert.ok(names.includes('seraphina/sheet.txt'));
  assert.ok(names.includes(`seraphina/images/${pA0.key}.png`));
  assert.ok(names.includes('seraphina/references/ref_1.png'));
  assert.ok(names.includes('luna/character.json'));
  assert.ok(names.includes(`luna/images/${pB0.key}.png`));

  // 3. Restore via disk-streaming POST /api/folders/restore-bundle (createFolderFromBackup = 1)
  const settingsBefore = structuredClone(f.store.settings);
  const form = new FormData();
  form.set('createFolderFromBackup', '1');
  form.append('file', new Blob([new Uint8Array(zipBuf)], { type: 'application/zip' }), info.filename);
  const restoreRes = await fetch(`${f.base}/api/folders/restore-bundle`, {
    method: 'POST',
    headers: { 'x-studio-csrf': f.csrf },
    body: form,
  });
  assert.equal(restoreRes.status, 201);
  const restored = await restoreRes.json() as {
    folder: ProjectFolder | null;
    folderId: string | null;
    projects: Project[];
    styles: StylePreset[];
    restoredImages: number;
    restoredReferences: number;
    warnings: string[];
  };
  assert.ok(restored.folder, 'Expected new deduplicated folder to be created');
  assert.equal(restored.folder!.name, '혈귀강호 백업 (복원)');
  assert.equal(restored.projects.length, 2);
  assert.equal(restored.restoredImages, 2);
  assert.equal(restored.restoredReferences, 1);
  assert.equal(restored.styles.length, 1);
  assert.equal(restored.styles[0]!.name, '수채화 백업 화풍');
  assert.deepEqual(f.store.settings, settingsBefore, 'Restore must never mutate global active settings');

  // Verify restored character A fields, image bytes, and reference settings
  const restoredA = restored.projects.find(p => p.name === '세라피나')!;
  const restoredB = restored.projects.find(p => p.name === '루나')!;
  assert.ok(restoredA && restoredB);
  assert.notEqual(restoredA.id, charA.id);
  assert.equal(restoredA.folderId, restored.folder!.id);
  assert.equal(restoredA.characterNaturalLanguage, 'A composed silver-haired swordswoman.');
  const rPresetA0 = restoredA.presets.find(p => p.key === pA0.key)!;
  assert.equal(rPresetA0.width, 1216);
  assert.equal(rPresetA0.height, 832);
  assert.equal(rPresetA0.framing, 'upper body');
  assert.equal(rPresetA0.naturalLanguage, 'She offers a soft, reassuring smile.');
  assert.equal(rPresetA0.seed, 123456);
  assert.ok(rPresetA0.resultAssetId, 'Restored preset image must be attached');
  assert.deepEqual(await readFile(f.studio.assetPath(rPresetA0.resultAssetId!)), pinkPng);
  assert.equal(restoredA.references.length, 1);
  assert.equal(restoredA.references[0]!.enabled, true);
  assert.equal(restoredA.references[0]!.strength, 0.75);
  assert.equal(restoredA.references[0]!.fidelity, 0.85);
  assert.equal(restoredA.references[0]!.mode, 'character&style');
  assert.equal(restoredA.references[0]!.preferSameOutfit, true);
  assert.deepEqual(await readFile(f.studio.assetPath(restoredA.references[0]!.assetId)), refPng);

  // Verify intra-backup linkedProjectId remapped cleanly to restoredA.id (NOT old charA.id!)
  assert.equal(restoredB.companionCharacters?.[0]?.linkedProjectId, restoredA.id);
  assert.equal(restoredB.presets.find(p => p.key === pB0.key)?.characters?.[0]?.linkedProjectId, restoredA.id);

  // Verify tmp-uploads cleaned up completely
  const tmpLeftovers = await readdir(path.join(f.dir, 'tmp-uploads'));
  assert.deepEqual(tmpLeftovers, []);

  // 4. Also verify restoring a small folder backup ZIP directly via standard POST /api/import
  const targetFolder = f.studio.createFolder({ name: '일반 가져오기 대상' });
  const importForm = new FormData();
  importForm.set('folderId', targetFolder.id);
  importForm.append('files', new Blob([new Uint8Array(zipBuf)], { type: 'application/zip' }), info.filename);
  const importRes = await fetch(`${f.base}/api/import`, {
    method: 'POST',
    headers: { 'x-studio-csrf': f.csrf },
    body: importForm,
  });
  assert.equal(importRes.status, 200);
  const imported = await importRes.json() as { projects: Project[]; styles: StylePreset[]; warnings: string[] };
  assert.equal(imported.projects.length, 2);
  assert.ok(imported.projects.every(p => p.folderId === targetFolder.id));
  const impA = imported.projects.find(p => p.name === '세라피나')!;
  assert.equal(impA.presets.find(p => p.key === pA0.key)?.width, 1216);
  assert.ok(impA.presets.find(p => p.key === pA0.key)?.resultAssetId);
  assert.equal(impA.references.length, 1);
  assert.equal(impA.references[0]!.mode, 'character&style');
});

test('POST /api/folders/restore-bundle restores both legacy v0.3.16 DEFLATE backups and forced ZIP64 backups into explicit folders', async t => {
  const f = await studioFixture(t);
  const existingFolder = f.studio.createFolder({ name: '기존 대상 폴더' });

  // 1. Legacy v0.3.16 AdmZip DEFLATE backup (no "format" marker)
  const legacyChar = {
    id: 'old-char-id',
    name: '레거시 캐릭터',
    exportName: 'legacy_char',
    sheet: '구버전 백업 시트',
    characterTags: 'red hair, green eyes',
    negativeTags: 'blue hair',
    presets: [
      { id: 'old-p1', key: 'happy', label: '기쁨', prompt: 'smile', negativePrompt: '', enabled: true, resultAssetId: 'old-asset-1', revision: 1, suppressed: false, width: 832, height: 1216 },
    ],
    references: [],
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  };
  const legacyZip = new AdmZip();
  legacyZip.addFile('folder.json', Buffer.from(JSON.stringify({
    exportedAt: '2026-01-01T00:00:00.000Z',
    folder: { id: 'old-folder-id', name: '옛날 폴더' },
    stylePreset: null,
    characterCount: 1,
  }), 'utf8'));
  legacyZip.addFile('legacy_char/character.json', Buffer.from(JSON.stringify(legacyChar), 'utf8'));
  legacyZip.addFile('legacy_char/images/happy.png', pinkPng);

  const form1 = new FormData();
  form1.set('createFolderFromBackup', '0');
  form1.set('folderId', existingFolder.id);
  form1.append('file', new Blob([new Uint8Array(legacyZip.toBuffer())], { type: 'application/zip' }), 'legacy-full-backup.zip');
  const res1 = await fetch(`${f.base}/api/folders/restore-bundle`, {
    method: 'POST',
    headers: { 'x-studio-csrf': f.csrf },
    body: form1,
  });
  assert.equal(res1.status, 201);
  const body1 = await res1.json() as { folder: ProjectFolder | null; folderId: string | null; projects: Project[]; restoredImages: number };
  assert.equal(body1.folder, null);
  assert.equal(body1.folderId, existingFolder.id);
  assert.equal(body1.projects.length, 1);
  assert.equal(body1.projects[0]!.name, '레거시 캐릭터');
  assert.equal(body1.restoredImages, 1);
  assert.deepEqual(await readFile(f.studio.assetPath(body1.projects[0]!.presets[0]!.resultAssetId!)), pinkPng);

  // 2. Forced ZIP64 archive uploaded to POST /api/folders/restore-bundle
  const z64Plan = planZip64Store([
    { name: 'folder.json', kind: 'buffer', data: Buffer.from(JSON.stringify({ format: 'nyoru-studio-folder-backup', version: 1, folder: { id: 'z64', name: 'ZIP64 대형 폴더' } }), 'utf8') },
    { name: 'z64_char/character.json', kind: 'buffer', data: Buffer.from(JSON.stringify({ ...legacyChar, name: 'ZIP64 캐릭터', exportName: 'z64_char' }), 'utf8') },
    { name: 'z64_char/images/happy.png', kind: 'buffer', data: bluePng },
  ], { forceZip64: true });
  const z64Buf = await streamPlanToBuffer(z64Plan);

  const form2 = new FormData();
  form2.set('createFolderFromBackup', '1');
  form2.append('file', new Blob([new Uint8Array(z64Buf)], { type: 'application/zip' }), 'zip64-full-backup.zip');
  const res2 = await fetch(`${f.base}/api/folders/restore-bundle`, {
    method: 'POST',
    headers: { 'x-studio-csrf': f.csrf },
    body: form2,
  });
  assert.equal(res2.status, 201);
  const body2 = await res2.json() as { folder: ProjectFolder | null; projects: Project[]; restoredImages: number };
  assert.equal(body2.folder?.name, 'ZIP64 대형 폴더');
  assert.equal(body2.projects.length, 1);
  assert.equal(body2.projects[0]!.name, 'ZIP64 캐릭터');
  assert.equal(body2.restoredImages, 1);
  assert.deepEqual(await readFile(f.studio.assetPath(body2.projects[0]!.presets[0]!.resultAssetId!)), bluePng);
});

