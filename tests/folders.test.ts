import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { createApp, runAutomation } from '../src/server/index.js';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { designSourceFingerprint } from '../src/server/design.js';
import { getAssetForEdit } from '../src/server/codex-repair.js';
import type { Project, ProjectFolder } from '../src/shared/types.js';

const token = 'isolated-folder-test-token';
const pixels = await sharp({ create: { width: 8, height: 10, channels: 4, background: '#ecb7ca' } }).png().toBuffer();
const cards = Buffer.from(JSON.stringify(['첫째', '둘째'].map(name => ({ spec: 'chara_card_v3', spec_version: '3.0', data: { name, description: '폴더 가져오기 검증용' } }))));

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-folders-test-'));
  const store = new Store(dir, Buffer.alloc(32, 93));
  let providerCalls = 0;
  const forbidden = async () => { providerCalls++; throw new Error('Folders must never call a generation provider'); };
  const studio = new Studio(store, { startWorker: false, generate: forbidden, subscription: forbidden });
  const server = createApp(studio, { automationToken: token }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
    await studio.close(); store.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('nai-folders-test-'));
    await rm(dir, { recursive: true, force: true });
    assert.equal(providerCalls, 0);
  });
  const session = await fetch(`${base}/api/session`).then(r => r.json()) as { csrfToken: string };
  async function request(route: string, method = 'GET', body?: unknown, csrf = true) {
    return fetch(`${base}${route}`, { method, headers: { 'Content-Type': 'application/json', ...(csrf ? { 'x-studio-csrf': session.csrfToken } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  }
  async function automation(tool: string, body: unknown = {}, auth = true) {
    return fetch(`${base}/automation/${tool}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  }
  async function upload(folderId?: string) {
    const data = new FormData();
    if (folderId !== undefined) data.set('folderId', folderId);
    data.append('files', new Blob([new Uint8Array(cards)]), 'characters.json');
    return fetch(`${base}/api/import`, { method: 'POST', headers: { 'x-studio-csrf': session.csrfToken }, body: data });
  }
  return { dir, store, studio, base, request, automation, upload };
}

function content(project: Project) {
  const { folderId: _folder, updatedAt: _updated, ...unchanged } = project;
  return unchanged;
}

test('folder names are trimmed, renameable, unique, and validated before writes', async t => {
  const f = await fixture(t);
  const first = f.studio.createFolder({ name: '  혈귀강호  ' });
  const other = f.studio.createFolder({ name: 'Other Bot' });
  assert.equal(first.name, '혈귀강호');
  assert.throws(() => f.studio.createFolder({ name: ' 혈귀강호 ' }));
  assert.throws(() => f.studio.createFolder({ name: 'other BOT' }));
  for (const name of ['', '  ', 'a'.repeat(161)]) assert.throws(() => f.studio.createFolder({ name }));
  assert.throws(() => f.studio.createFolder({ name: 'bad extra field', parentId: first.id }));
  assert.throws(() => f.studio.updateFolder(other.id, { name: '혈귀강호' }));
  assert.equal(f.studio.folder(other.id).name, 'Other Bot');
  assert.equal(f.studio.updateFolder(first.id, { name: '  새 이름  ' }).name, '새 이름');
  assert.equal(f.store.state().folders.length, 2);
});

test('folder move validates the entire selection atomically and preserves character content and job guards', async t => {
  const f = await fixture(t), a = f.studio.createFolder({ name: '혈귀강호' }), b = f.studio.createFolder({ name: '다른 봇' });
  const first = f.studio.createProject({ name: '첫째', folderId: a.id, characterTags: 'black hair' });
  const second = f.studio.createProject({ name: '둘째', folderId: a.id });
  f.studio.updatePreset(first.id, first.presets[0]!.id, { prompt: 'smile' });
  assert.equal(f.studio.enqueue({ projectIds: [first.id], presetIds: [first.presets[0]!.id] }).queued, 1);
  const image = await f.studio.saveAsset(first.id, first.presets[1]!.id, pixels, 'imported', 'original.png');
  const before = f.store.state(), fingerprint = designSourceFingerprint(f.studio.project(first.id));
  const editBefore = await getAssetForEdit(f.studio, { assetId: image.id });
  assert.throws(() => f.studio.moveProjects({ projectIds: [first.id, randomUUID()], folderId: b.id }));
  assert.deepEqual(f.store.state().projects, before.projects, 'missing later ID must not move the valid first item');
  assert.throws(() => f.studio.moveProjects({ projectIds: [first.id], folderId: randomUUID() }));
  assert.throws(() => f.studio.moveProjects({ projectIds: [], folderId: b.id }));
  const result = f.studio.moveProjects({ projectIds: [first.id, second.id], folderId: b.id });
  assert.equal(result.count, 2);
  assert.ok(result.projects.every(project => project.folderId === b.id));
  assert.deepEqual(f.store.state().projects.map(content), before.projects.map(content));
  assert.deepEqual(f.store.state().jobs, before.jobs);
  assert.deepEqual(f.store.state().assets, before.assets);
  assert.deepEqual(f.store.settings, before.settings);
  assert.equal(designSourceFingerprint(f.studio.project(first.id)), fingerprint);
  assert.equal((await getAssetForEdit(f.studio, { assetId: image.id })).contextToken, editBefore.contextToken);
  assert.deepEqual(await readFile(f.studio.assetPath(image.id)), pixels);
});

test('deleting a folder keeps all characters and images in unfiled without invalidating queued jobs', async t => {
  const f = await fixture(t), folder = f.studio.createFolder({ name: '삭제할 폴더' }), untouched = f.studio.createFolder({ name: '유지할 폴더' });
  const p = f.studio.createProject({ name: '보존할 인물', folderId: folder.id, characterTags: 'brown eyes' });
  f.studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'smile' });
  f.studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] });
  const asset = await f.studio.saveAsset(p.id, p.presets[1]!.id, pixels, 'imported', 'original.png');
  f.studio.createProject({ name: '다른 인물', folderId: untouched.id });
  const before = f.store.state();
  const result = f.studio.deleteFolder(folder.id);
  assert.equal(result.moved, 1);
  assert.equal(f.studio.project(p.id).folderId, null);
  assert.deepEqual(f.store.state().projects.map(content), before.projects.map(content));
  assert.deepEqual(f.store.state().jobs, before.jobs);
  assert.deepEqual(f.store.state().assets, before.assets);
  assert.deepEqual(f.store.settings, before.settings);
  assert.deepEqual(await readFile(f.studio.assetPath(asset.id)), pixels);
  assert.equal(f.store.state().folders[0]!.id, untouched.id);
  assert.throws(() => f.studio.deleteFolder(folder.id));
});

test('legacy folderless records remain unfiled and folder ownership persists on reopening the database', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-folders-test-'));
  let store = new Store(dir, Buffer.alloc(32, 93));
  let studio = new Studio(store, { startWorker: false });
  t.after(async () => { await studio.close(); store.close(); assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith('nai-folders-test-')); await rm(dir, { recursive: true, force: true }); });
  const legacy = studio.createProject({ name: '이전 버전 캐릭터' }); delete legacy.folderId; store.put('projects', legacy);
  // Simulate a database created before the folder table existed.
  store.db.exec('DROP TABLE folders'); await studio.close(); store.close();
  store = new Store(dir, Buffer.alloc(32, 93)); studio = new Studio(store, { startWorker: false });
  assert.deepEqual(store.state().folders, []);
  assert.deepEqual(studio.project(legacy.id), legacy);
  const unfiled = await runAutomation(studio, 'list_characters', { folderId: null }) as Array<{ id: string; folderId: string | null }>;
  assert.deepEqual(unfiled.map(p => p.id), [legacy.id]); assert.equal(unfiled[0]!.folderId, null);
  const folder = studio.createFolder({ name: '혈귀강호' }); studio.moveProjects({ projectIds: [legacy.id], folderId: folder.id });
  await studio.close(); store.close(); store = new Store(dir, Buffer.alloc(32, 93)); studio = new Studio(store, { startWorker: false });
  assert.equal(store.state().folders[0]!.name, '혈귀강호');
  assert.equal(studio.project(legacy.id).folderId, folder.id);
  assert.deepEqual(content(studio.project(legacy.id)), content(legacy));
});

test('creation and multi-character imports honor the explicit folder, while omission stays unfiled', async t => {
  const f = await fixture(t), folder = f.studio.createFolder({ name: '가져올 봇' });
  const created = f.studio.createProject({ name: '새 인물', folderId: folder.id });
  assert.equal(created.folderId, folder.id);
  const imported = await f.studio.importFile('characters.json', cards, folder.id);
  assert.equal(imported.projects.length, 2); assert.ok(imported.projects.every(p => p.folderId === folder.id));
  const loose = await f.studio.importFile('loose.txt', Buffer.from('폴더 미지정 인물'));
  assert.equal(loose.projects[0]!.folderId ?? null, null);
  assert.equal(f.studio.listFolders()[0]!.projectCount, 3);
  assert.deepEqual(f.store.list('jobs'), []);
});

test('invalid or concurrently deleted import destinations cannot create orphan characters', async t => {
  const f = await fixture(t);
  assert.throws(() => f.studio.createProject({ name: '잘못된 폴더', folderId: randomUUID() }));
  await assert.rejects(f.studio.importFile('characters.json', cards, randomUUID()));
  assert.equal(f.store.list('projects').length, 0);
  assert.deepEqual(await readdir(f.store.importsDir), []);
  const folder = f.studio.createFolder({ name: '삭제 예정' });
  const importing = f.studio.importFile('characters.json', cards, folder.id);
  f.studio.deleteFolder(folder.id);
  await assert.rejects(importing);
  assert.equal(f.store.list('projects').length, 0);
});

test('HTTP folder operations require CSRF, reject unsupported fields, and move through the dedicated route', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/folders', 'POST', { name: 'blocked' }, false)).status, 403);
  assert.equal((await f.request('/api/folders', 'POST', { name: 'nested', parentId: randomUUID() })).status, 400);
  const created = await f.request('/api/folders', 'POST', { name: 'HTTP 폴더' }); assert.equal(created.status, 201);
  const folder = await created.json() as ProjectFolder;
  assert.equal((await f.request(`/api/folders/${folder.id}`, 'PATCH', { name: '이름 변경' }, false)).status, 403);
  assert.equal((await f.request(`/api/folders/${folder.id}`, 'PATCH', { name: '이름 변경' })).status, 200);
  const p = f.studio.createProject({ name: 'HTTP 인물' });
  assert.equal((await f.request('/api/projects/move', 'POST', { projectIds: [p.id], folderId: folder.id }, false)).status, 403);
  const moved = await f.request('/api/projects/move', 'POST', { projectIds: [p.id], folderId: folder.id }); assert.equal(moved.status, 200);
  assert.equal(f.studio.project(p.id).folderId, folder.id);
  const before = f.store.state();
  assert.equal((await f.request('/api/projects/move', 'POST', { projectIds: [p.id, randomUUID()], folderId: null })).status, 404);
  assert.deepEqual(f.store.state(), before);
  assert.equal((await f.request(`/api/folders/${folder.id}`, 'DELETE', undefined, false)).status, 403);
  assert.equal((await f.request(`/api/folders/${folder.id}`, 'DELETE')).status, 200);
  assert.equal(f.studio.project(p.id).folderId, null);
});

test('multipart import assigns every card to its chosen folder and rejects missing destinations', async t => {
  const f = await fixture(t), folder = f.studio.createFolder({ name: '업로드 폴더' });
  const response = await f.upload(folder.id); assert.equal(response.status, 200);
  const result = await response.json() as { projects: Project[] }; assert.equal(result.projects.length, 2);
  assert.ok(result.projects.every(p => p.folderId === folder.id));
  const before = f.store.list('projects');
  assert.equal((await f.upload(randomUUID())).status, 404);
  assert.deepEqual(f.store.list('projects'), before);
  const loose = await f.upload(''); assert.equal(loose.status, 200);
  assert.ok((await loose.json() as { projects: Project[] }).projects.every(p => (p.folderId ?? null) === null));
});

test('MCP folder filtering separates bot workspaces and imports into the requested folder', async t => {
  const f = await fixture(t);
  assert.equal((await f.automation('create_folder', { name: 'blocked' }, false)).status, 403);
  const created = await f.automation('create_folder', { name: 'MCP 봇' }); assert.equal(created.status, 200);
  const folder = await created.json() as ProjectFolder;
  const other = f.studio.createFolder({ name: '별도 봇' });
  const p = f.studio.createProject({ name: '원래 미분류' });
  const newCharacter = await f.automation('create_character', { name: 'MCP 새 인물', folderId: folder.id }); assert.equal(newCharacter.status, 200);
  assert.equal((await newCharacter.json() as Project).folderId, folder.id);
  const move = await f.automation('move_characters', { projectIds: [p.id], folderId: folder.id }); assert.equal(move.status, 200);
  const file = path.join(f.dir, 'cards.json'); await writeFile(file, cards);
  const imported = await f.automation('import_character_files', { paths: [file], folderId: other.id }); assert.equal(imported.status, 200);
  assert.ok((await imported.json() as Array<{ projects: Project[] }>)[0]!.projects.every(project => project.folderId === other.id));
  const listed = await f.automation('list_characters', { folderId: folder.id });
  const items = await listed.json() as Array<{ id: string; folderId: string; folderName: string }>;
  assert.equal(items.length, 2); assert.ok(items.every(item => item.folderId === folder.id && item.folderName === folder.name));
  assert.equal((await (await f.automation('list_characters', {})).json() as unknown[]).length, 4);
  assert.deepEqual(await (await f.automation('list_characters', { folderId: null })).json(), []);
  const empty = f.studio.createFolder({ name: '빈 폴더' });
  assert.deepEqual(await (await f.automation('list_characters', { folderId: empty.id })).json(), []);
  assert.equal((await f.automation('list_characters', { folderId: randomUUID() })).status, 404);
  const folders = await (await f.automation('list_folders')).json() as Array<ProjectFolder & { projectCount: number }>;
  assert.equal(folders.find(item => item.id === folder.id)!.projectCount, 2);
  assert.deepEqual(f.store.list('jobs'), []);
});
