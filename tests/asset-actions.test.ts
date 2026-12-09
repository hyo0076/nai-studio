import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp } from '../src/server/index.js';
import type { Asset, Job } from '../src/shared/types.js';

const png = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#6ac8c3' } }).png().toBuffer();

async function fixture(t: TestContext, http = false) {
  const parent = path.resolve(tmpdir());
  const dir = await mkdtemp(path.join(parent, 'nai-asset-actions-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false,
    generate: async () => { throw new Error('Asset actions must not call the image provider'); },
    subscription: async () => { throw new Error('Asset actions must not call the subscription provider'); },
  });
  const server = http ? createApp(studio, { automationToken: 'test-only-local-automation-token' }).listen(0, '127.0.0.1') : undefined;
  if (server) await once(server, 'listening');
  const base = server ? `http://127.0.0.1:${(server.address() as AddressInfo).port}` : '';
  t.after(async () => {
    if (server) await new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); });
    await studio.close(); store.close();
    const relative = path.relative(parent, path.resolve(dir));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(path.basename(dir).startsWith('nai-asset-actions-'));
    await rm(dir, { recursive: true, force: true });
  });
  const p = studio.createProject({ name: '삭제 검증', characterTags: 'short hair' });
  for (const preset of p.presets.slice(0, 3)) studio.updatePreset(p.id, preset.id, { prompt: 'closed mouth' });
  const image = (presetIndex: number, filename = 'test.png') => studio.saveAsset(p.id, p.presets[presetIndex]!.id, png, 'imported', filename);
  return { studio, store, project: studio.project(p.id), image, base };
}

test('bulk image deletion suppresses selected current results, cancels their jobs, and preserves presets and other history', async t => {
  const f = await fixture(t), { studio, store, project } = f;
  const keepHistory = await f.image(0, 'earlier-neutral.png');
  const currentA = await f.image(0, 'current-neutral.png');
  const currentB = await f.image(1, 'current-happy.png');
  const removeHistory = await f.image(2, 'earlier-excited.png');
  const keepCurrent = await f.image(2, 'current-excited.png');
  const removedPaths = [currentA, currentB, removeHistory].map(asset => studio.assetPath(asset.id));
  studio.enqueue({ projectIds: [project.id], presetIds: project.presets.slice(0, 3).map(preset => preset.id), force: true });
  const result = await studio.deleteAssets([currentA.id, currentB.id, removeHistory.id]);
  assert.deepEqual(result, { deleted: [currentA.id, currentB.id, removeHistory.id], count: 3 });
  const updated = studio.project(project.id);
  assert.deepEqual(updated.presets.map(preset => preset.id), project.presets.map(preset => preset.id));
  assert.equal(updated.presets[0]!.resultAssetId, null); assert.equal(updated.presets[0]!.suppressed, true);
  assert.equal(updated.presets[1]!.resultAssetId, null); assert.equal(updated.presets[1]!.suppressed, true);
  assert.equal(updated.presets[2]!.resultAssetId, keepCurrent.id); assert.equal(updated.presets[2]!.suppressed, false);
  assert.deepEqual(store.list<Job>('jobs').map(job => job.status), ['cancelled', 'cancelled', 'queued']);
  assert.deepEqual(store.list<Asset>('assets').map(asset => asset.id), [keepHistory.id, keepCurrent.id]);
  for (const file of removedPaths) await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.deepEqual(await readFile(studio.assetPath(keepHistory.id)), png);
});

test('an unknown ID anywhere in bulk deletion leaves every image, preset and job unchanged', async t => {
  const f = await fixture(t), first = await f.image(0), second = await f.image(1);
  f.studio.enqueue({ projectIds: [f.project.id], presetIds: f.project.presets.slice(0, 2).map(preset => preset.id), force: true });
  const before = f.store.state();
  await assert.rejects(f.studio.deleteAssets([first.id, randomUUID(), second.id]), /이미지를 찾을 수 없습니다/);
  assert.deepEqual(f.store.state(), before);
  assert.deepEqual(await readFile(f.studio.assetPath(first.id)), png);
  assert.deepEqual(await readFile(f.studio.assetPath(second.id)), png);
});

test('duplicate selected image IDs are deleted once and counted once', async t => {
  const f = await fixture(t), first = await f.image(0), second = await f.image(1);
  const result = await f.studio.deleteAssets([first.id, first.id, second.id, first.id, second.id]);
  assert.deepEqual(result, { deleted: [first.id, second.id], count: 2 });
  assert.equal(f.store.list('assets').length, 0);
  assert.equal(f.studio.project(f.project.id).presets.length, 16);
});

test('bulk delete HTTP route requires CSRF and a strict nonempty bounded asset list', async t => {
  const f = await fixture(t, true), first = await f.image(0), second = await f.image(1);
  const { csrfToken } = await fetch(`${f.base}/api/session`).then(response => response.json()) as { csrfToken: string };
  const request = (body: unknown, csrf = csrfToken) => fetch(`${f.base}/api/assets/delete`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrf }, body: JSON.stringify(body),
  });
  assert.equal((await request({ assetIds: [first.id] }, 'wrong')).status, 403);
  for (const body of [{ assetIds: [] }, { assetIds: [first.id], projectId: f.project.id }, { assetIds: Array(1001).fill(first.id) }, { assetIds: [''] }, { assetIds: 'invalid' }]) {
    assert.equal((await request(body)).status, 400);
  }
  assert.equal((await request({ assetIds: [first.id, randomUUID()] })).status, 404);
  assert.equal(f.store.list('assets').length, 2);
  const response = await request({ assetIds: [first.id, second.id, first.id] });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: [first.id, second.id], count: 2 });
  assert.equal(f.store.list('assets').length, 0);
});

test('clearProjectImages deletes all preset & history images while preserving presets, references, and re-enabling generation', async t => {
  const f = await fixture(t, true);
  const oldHistory = await f.image(0);
  const cur0 = await f.image(0);
  const cur1 = await f.image(1);
  const gonePaths = [oldHistory, cur0, cur1].map(asset => f.studio.assetPath(asset.id));
  const refAsset = await f.studio.saveAsset(f.project.id, null, png, 'reference', 'ref.png', false);
  f.studio.updateProject(f.project.id, { references: [{ assetId: refAsset.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }] });
  const { csrfToken } = await fetch(`${f.base}/api/session`).then(r => r.json()) as { csrfToken: string };

  const res = await fetch(`${f.base}/api/projects/${f.project.id}/assets/clear`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Studio-Csrf': csrfToken },
    body: '{}',
  });
  const bodyText = await res.text();
  assert.equal(res.status, 200, bodyText);
  assert.deepEqual(JSON.parse(bodyText), { ok: true, count: 3 });

  const updated = f.studio.project(f.project.id);
  assert.equal(updated.presets.length, 16);
  assert.equal(updated.presets[0]!.resultAssetId, null);
  assert.equal(updated.presets[0]!.suppressed, false);
  assert.equal(updated.presets[1]!.resultAssetId, null);
  assert.equal(updated.presets[1]!.suppressed, false);
  assert.equal(updated.references.length, 1);
  assert.equal(f.store.list('assets').length, 1);
  for (const file of gonePaths) {
    await assert.rejects(readFile(file), { code: 'ENOENT' });
  }
  assert.deepEqual(await readFile(f.studio.assetPath(refAsset.id)), png);
});
