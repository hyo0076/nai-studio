import assert from 'node:assert/strict';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import sharp from 'sharp';
import tar from 'tar-stream';
import { IMPORT_LIMITS, parseImport } from '../src/server/imports.js';

function crc32(data: Buffer) {
  let crc = 0xffffffff;
  for (const byte of data) { crc ^= byte; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0); }
  return (crc ^ 0xffffffff) >>> 0;
}
async function pngWithText(key: string, text: string) {
  const png = await sharp({ create: { width: 2, height: 2, channels: 4, background: '#ff00ff80' } }).png().toBuffer();
  const data = Buffer.from(`${key}\0${text}`), type = Buffer.from('tEXt');
  const chunk = Buffer.alloc(data.length + 12);
  chunk.writeUInt32BE(data.length); type.copy(chunk, 4); data.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(Buffer.concat([type, data])), data.length + 8);
  return Buffer.concat([png.subarray(0, -12), chunk, png.subarray(-12)]);
}
function zipFixture(entries: Array<{ name: string; data: Buffer; attr?: number; claimedSize?: number }>) {
  const local: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name), data = deflateRawSync(entry.data), size = entry.claimedSize ?? entry.data.length;
    const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50); head.writeUInt16LE(20, 4); head.writeUInt16LE(0x800, 6); head.writeUInt16LE(8, 8);
    head.writeUInt32LE(crc32(entry.data), 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(size, 22); head.writeUInt16LE(name.length, 26);
    const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50); cd.writeUInt16LE(0x314, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(0x800, 8); cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(crc32(entry.data), 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(size, 24); cd.writeUInt16LE(name.length, 28);
    cd.writeUInt32LE(entry.attr ?? 0, 38); cd.writeUInt32LE(offset, 42);
    local.push(head, name, data); central.push(cd, name); offset += head.length + name.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, cd, end]);
}
async function tarFixture(entries: Array<{ name: string; data?: Buffer; type?: 'file' | 'symlink'; linkname?: string }>) {
  const pack = tar.pack(), chunks: Buffer[] = [];
  const complete = new Promise<Buffer>((resolve, reject) => { pack.on('data', c => { if (Buffer.isBuffer(c)) chunks.push(c); }); pack.on('end', () => resolve(Buffer.concat(chunks))); pack.on('error', reject); });
  for (const entry of entries) pack.entry({ name: entry.name, type: entry.type ?? 'file', linkname: entry.linkname }, entry.data ?? Buffer.alloc(0));
  pack.finalize(); return complete;
}
const card = (name: string) => ({ spec: 'chara_card_v3', spec_version: '3.0', data: { name, description: '분홍 머리 캐릭터', personality: '조용함', extensions: { source_script: '<script>never execute</script>' } } });
function sdProject(name = '뇨루') {
  return { version: 1, name, selectedWorkflow: { workflowType: 'SDImageGenEasy', presetName: '내 그림체' },
    presets: { SDImageGenEasy: [{ type: 'SDImageGenEasy', name: '내 그림체', frontPrompt: 'artist:unchanged, {{{quality}}}', backPrompt: 'best quality', uc: 'bad hands', unknownOption: 42 }] },
    presetShareds: { SDImageGenEasy: { characterPrompt: 'pink hair, cat ears', backgroundPrompt: 'garden', uc: 'blue hair' } },
    scenes: { happy: { name: '기쁨 표현', slots: [[{ prompt: 'smile' }]], imageMap: ['old.png'], mains: ['old.png'] }, complex: { name: '여러 조합', slots: [[{ prompt: 'smile' }, { prompt: 'grin' }]] } }, inpaints: {}, library: {}, unknownProjectField: { preserve: true } };
}

test('imports over 100 cards without conflating character sheets or executing extensions', async () => {
  const cards = Array.from({ length: 125 }, (_, i) => card(`캐릭터 ${i + 1}`));
  const result = await parseImport('characters.json', Buffer.from(JSON.stringify(cards)));
  assert.equal(result.projects.length, 125);
  assert.equal(result.projects[124].name, '캐릭터 125');
  assert.match(result.projects[0].sheet, /never execute/u);
  assert.deepEqual(result.projects[0].raw, cards[0]);
});

test('reads V3 and V2 PNG card payloads; ordinary PNG yields a useful warning', async () => {
  for (const [key, spec] of [['ccv3', 'chara_card_v3'], ['chara', 'chara_card_v2']]) {
    const value = { ...card('한글 이름'), spec };
    const result = await parseImport('시트.png', await pngWithText(key, Buffer.from(JSON.stringify(value)).toString('base64')));
    assert.equal(result.projects[0].name, '한글 이름');
    assert.equal(result.projects[0].images?.[0].kind, 'reference');
  }
  const plain = await sharp({ create: { width: 1, height: 1, channels: 3, background: '#fff' } }).png().toBuffer();
  const result = await parseImport('plain.png', plain);
  assert.equal(result.projects.length, 0); assert.match(result.warnings.join('\n'), /일반 PNG/u);
});

test('CHARX carries embedded assets and reports missing or remote assets', async () => {
  const value = { ...card('캐릭터'), data: { ...card('캐릭터').data, assets: [
    { type: 'emotion', name: 'happy', uri: 'embeded://assets/기쁨.png' },
    { type: 'icon', name: 'icon', uri: 'embeded://assets/missing.png' },
    { type: 'icon', uri: 'https://example.invalid/image.png' },
  ] } };
  const bytes = Buffer.from('image payload retained');
  const result = await parseImport('character.charx', zipFixture([{ name: 'card.json', data: Buffer.from(JSON.stringify(value)) }, { name: 'assets/기쁨.png', data: bytes }]));
  assert.equal(result.projects[0].images?.length, 1);
  assert.equal(result.projects[0].images?.[0].presetKey, 'happy');
  assert.deepEqual(result.projects[0].images?.[0].buffer, bytes);
  assert.match(result.warnings.join('\n'), /찾지 못|다운로드하지/u);
});

test('SDStudio separates style, character and scene content and disables unresolved combinations', async () => {
  const source = sdProject();
  const result = await parseImport('project.json', Buffer.from(JSON.stringify(source)));
  assert.equal(result.styles[0].stylePrompt, 'artist:unchanged, {{{quality}}}');
  assert.equal(result.styles[0].suffixPrompt, 'best quality');
  assert.equal(result.projects[0].characterTags, 'pink hair, cat ears');
  assert.deepEqual(result.projects[0].presets?.map(p => [p.key, p.prompt, p.enabled]), [['기쁨 표현', 'smile', true], ['여러 조합', '', false]]);
  assert.deepEqual(result.projects[0].raw, source);
  assert.match(result.warnings.join('\n'), /덮어쓰지|바꾸지/u);
});

test('SDStudio PNG style metadata preserves original prompts as an inactive candidate', async () => {
  const style = { type: 'style', name: '고정 그림체', frontPrompt: '  {artist:hello},  ', backPrompt: 'quality', uc: 'bad', extra: 123 };
  const result = await parseImport('style.png', await pngWithText('tEXt', `json:${Buffer.from(JSON.stringify(style)).toString('base64')}`));
  assert.equal(result.projects.length, 0); assert.equal(result.styles[0].stylePrompt, style.frontPrompt);
  assert.deepEqual(result.styles[0].raw, style);
});

test('SD folder/full TAR backups import projects and images without selecting a result', async () => {
  for (const marker of ['_folder.json', '_backup.json']) {
    const result = await parseImport('backup.tar', await tarFixture([
      { name: marker, data: Buffer.from(JSON.stringify({ type: marker === '_folder.json' ? 'sdstudio-folder-backup' : 'sdstudio-full-backup', version: 1, projects: ['뇨루'] })) },
      { name: '뇨루/project.json', data: Buffer.from(JSON.stringify(sdProject())) },
      { name: '뇨루/outs/happy/one.png', data: Buffer.from('one') },
      { name: '뇨루/outs/happy/two.png', data: Buffer.from('two') },
      { name: '뇨루/references/ref.png', data: Buffer.from('ref') },
    ]));
    const imported = result.projects[0];
    assert.equal(result.projects.length, 1); assert.equal(imported.images?.length, 3);
    assert.equal(imported.images?.find(image => image.filename === 'one.png')?.presetKey, '기쁨 표현');
    assert.equal(imported.images?.find(image => image.filename === 'ref.png')?.kind, 'reference');
    assert.ok(imported.presets?.every(p => !('resultAssetId' in p)));
  }
});

test('ZIP rejects traversal, absolute paths, symlinks, duplicate paths and decompression size lies', async () => {
  for (const name of ['../card.json', 'a/../../card.json', '/card.json', 'C:\\card.json']) await assert.rejects(parseImport('bad.zip', zipFixture([{ name, data: Buffer.from('{}') }])));
  await assert.rejects(parseImport('link.zip', zipFixture([{ name: 'link', data: Buffer.from('elsewhere'), attr: (0xa1ff << 16) >>> 0 }])));
  await assert.rejects(parseImport('duplicate.zip', zipFixture([{ name: 'card.json', data: Buffer.from('{}') }, { name: 'CARD.json', data: Buffer.from('{}') }])));
  await assert.rejects(parseImport('huge.zip', zipFixture([{ name: 'card.json', data: Buffer.from('{}'), claimedSize: IMPORT_LIMITS.unpackedBytes + 1 }])));
  await assert.rejects(parseImport('lying.zip', zipFixture([{ name: 'card.json', data: Buffer.alloc(1024 * 1024, 65), claimedSize: 1 }])));
});

test('TAR rejects traversal and links and future SD backup versions', async () => {
  await assert.rejects(parseImport('bad.tar', await tarFixture([{ name: '../project.json', data: Buffer.from('{}') }])));
  await assert.rejects(parseImport('link.tar', await tarFixture([{ name: 'link', type: 'symlink', linkname: '../outside' }])));
  await assert.rejects(parseImport('future.tar', await tarFixture([{ name: '_backup.json', data: Buffer.from('{"type":"sdstudio-full-backup","version":2}') }])));
});

test('keeps Korean and spaces in suggested export names; unsupported files do not crash', async () => {
  const result = await parseImport('뇨루 캐릭터.md', Buffer.from('# 분홍 고양이\n설정'));
  assert.equal(result.projects[0].exportName, '뇨루 캐릭터');
  const unsupported = await parseImport('script.js', Buffer.from('throw new Error("never")'));
  assert.equal(unsupported.projects.length, 0); assert.equal(unsupported.warnings.length, 1);
});
