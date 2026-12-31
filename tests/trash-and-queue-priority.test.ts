import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp } from '../src/server/index.js';
import { cleanupStudioStorage, inspectStudioStorage } from '../src/server/storage-cleanup.js';
import type { Asset, Job, Project, TrashedProjectSummary } from '../src/shared/types.js';

async function samplePng(r: number, g: number, b: number) {
  return sharp({ create: { width: 128, height: 128, channels: 4, background: { r, g, b, alpha: 1 } } }).png().toBuffer();
}

test('Deleting a character sends it to Trash, protects its assets from storage cleanup, and restores presets/images/snapshots cleanly', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nai-trash-test-'));
  const store = new Store(dir, Buffer.alloc(32, 44));
  const studio = new Studio(store);
  const app = createApp(studio, { automationToken: 'test-token' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    const folder = studio.createFolder({ name: '메인 작품' });
    const proj = studio.createProject({ name: '세라피나', folderId: folder.id, characterTags: '1girl, silver hair', includeDefaultPresets: true });
    const neutral = proj.presets[0]!;
    const png = await samplePng(180, 120, 220);
    const asset = await studio.saveAsset(proj.id, neutral.id, png, 'generated', 'neutral.png', true);
    const refAsset = await studio.saveAsset(proj.id, null, await samplePng(40, 200, 160), 'reference', 'ref.png', false);
    const updatedProj = studio.project(proj.id);
    updatedProj.references.push({ assetId: refAsset.id, enabled: true, mode: 'character', strength: 0.8, fidelity: 0.8 });
    store.put('projects', updatedProj);
    studio.createProjectCheckpoint(proj.id, { label: '삭제 전 백업' });

    assert.equal(studio.listProjectSnapshots(proj.id).length, 1);

    // Delete via HTTP
    const delRes = await fetch(`${baseUrl}/api/projects/${proj.id}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(delRes.status, 200);
    const delBody = await delRes.json() as { ok: true; trashId: string; projectId: string; name: string };
    assert.equal(delBody.ok, true);
    assert.equal(delBody.projectId, proj.id);
    assert.equal(store.get<Project>('projects', proj.id), undefined);
    assert.equal(store.trashedProjectCount(), 1);

    // Trash listing shows accurate metadata
    const trashList = await (await fetch(`${baseUrl}/api/trash/projects`)).json() as TrashedProjectSummary[];
    assert.equal(trashList.length, 1);
    assert.equal(trashList[0]!.id, delBody.trashId);
    assert.equal(trashList[0]!.folderName, '메인 작품');
    assert.equal(trashList[0]!.imageCount, 1);
    assert.equal(trashList[0]!.referenceCount, 1);

    // Storage cleanup (history + orphans) MUST NOT delete images belonging to trashed character
    const summaryWhileTrashed = inspectStudioStorage(studio);
    assert.equal(summaryWhileTrashed.orphanAssets.count, 0);
    cleanupStudioStorage(studio, ['history', 'orphans']);
    assert.ok(store.get<Asset>('assets', asset.id), 'Trashed character image must survive storage cleanup');
    assert.ok(store.get<Asset>('assets', refAsset.id), 'Trashed character reference must survive storage cleanup');
    assert.equal(existsSync(studio.assetPath(asset.id)), true);

    // Restore via HTTP
    const restoreRes = await fetch(`${baseUrl}/api/trash/projects/${delBody.trashId}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: '{}',
    });
    assert.equal(restoreRes.status, 200);
    const restored = await restoreRes.json() as Project;
    assert.equal(restored.id, proj.id);
    assert.equal(restored.folderId, folder.id);
    assert.equal(restored.presets[0]!.resultAssetId, asset.id);
    assert.equal(restored.references.length, 1);
    assert.equal(studio.listProjectSnapshots(proj.id).length, 1);
    assert.equal(store.trashedProjectCount(), 0);

    // Delete again and permanently purge
    const delAgain = studio.deleteProject(proj.id);
    const assetDiskPath = studio.assetPath(asset.id);
    const purgeRes = await fetch(`${baseUrl}/api/trash/projects/${delAgain.trashId}`, {
      method: 'DELETE',
      headers: { 'x-studio-csrf': csrfToken },
    });
    assert.equal(purgeRes.status, 200);
    assert.equal(store.trashedProjectCount(), 0);
    assert.equal(store.get<Asset>('assets', asset.id), undefined);
    assert.equal(existsSync(assetDiskPath), false);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Queue prioritization promotes single image or whole character to #1 in tick() order and activeOnly clear preserves finished jobs', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nai-queue-prio-test-'));
  const store = new Store(dir, Buffer.alloc(32, 45));
  const png = await samplePng(90, 140, 210);
  const generatedOrder: string[] = [];
  const studio = new Studio(store, {
    subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 }),
    generate: async ({ prompt }) => {
      generatedOrder.push(prompt);
      return { buffer: png, mime: 'image/png' };
    },
  });
  const app = createApp(studio, { automationToken: 'test-token' });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  try {
    const port = (server.address() as AddressInfo).port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const { csrfToken } = await (await fetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };

    store.addAccount('Opus', 'pst-test-token-12345678');
    studio.saveSettings({ delayMs: 1000, model: 'v4.5-full', width: 512, height: 512, steps: 20 });

    const makeChar = (name: string, tagPrefix: string) => {
      const p = studio.createProject({ name, characterTags: tagPrefix, includeDefaultPresets: false });
      const s1 = studio.addPreset(p.id, { key: 'one', label: '1번', prompt: `${tagPrefix}_p1` });
      const s2 = studio.addPreset(p.id, { key: 'two', label: '2번', prompt: `${tagPrefix}_p2` });
      return { project: studio.project(p.id), s1, s2 };
    };
    const charA = makeChar('캐릭터A', 'char_a');
    const charB = makeChar('캐릭터B', 'char_b');
    const charC = makeChar('캐릭터C', 'char_c');

    studio.enqueue({ projectIds: [charA.project.id, charB.project.id, charC.project.id] });
    studio.pause();

    const allJobs = store.list<Job>('jobs');
    assert.equal(allJobs.length, 6);
    const charBSecondJob = allJobs.find(j => j.projectId === charB.project.id && j.presetId === charB.s2.id)!;

    // 1. Promote whole Character C to #1
    const prioProjRes = await fetch(`${baseUrl}/api/queue/prioritize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ scope: 'project', projectId: charC.project.id }),
    });
    assert.equal(prioProjRes.status, 200);
    const prioProjBody = await prioProjRes.json() as { ok: true; updated: number };
    assert.equal(prioProjBody.updated, 2);

    // 2. Promote Character B's 2nd image to #1 (should jump ahead of Character C)
    const prioJobRes = await fetch(`${baseUrl}/api/queue/prioritize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ scope: 'job', jobId: charBSecondJob.id }),
    });
    assert.equal(prioJobRes.status, 200);

    // Run 3 ticks and confirm exact execution order: charB_p2 -> charC_p1 -> charC_p2
    studio.resume();
    await studio.tick();
    studio.resume();
    await studio.tick();
    studio.resume();
    await studio.tick();
    studio.pause();

    assert.equal(generatedOrder.length, 3);
    assert.ok(generatedOrder[0]!.includes('char_b_p2'), `Expected char_b_p2 first, got: ${generatedOrder[0]}`);
    assert.ok(generatedOrder[1]!.includes('char_c_p1'), `Expected char_c_p1 second, got: ${generatedOrder[1]}`);
    assert.ok(generatedOrder[2]!.includes('char_c_p2'), `Expected char_c_p2 third, got: ${generatedOrder[2]}`);

    // Clear Character B with activeOnly=true: removes only queued char_b_p1, preserves completed char_b_p2
    const clearRes = await fetch(`${baseUrl}/api/queue/clear`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ scope: 'project', projectId: charB.project.id, activeOnly: true }),
    });
    assert.equal(clearRes.status, 200);
    const clearBody = await clearRes.json() as { ok: true; deleted: number };
    assert.equal(clearBody.deleted, 1);

    const remainingCharB = store.list<Job>('jobs').filter(j => j.projectId === charB.project.id);
    assert.equal(remainingCharB.length, 1);
    assert.equal(remainingCharB[0]!.status, 'completed');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
