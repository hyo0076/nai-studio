import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp, runAutomation } from '../src/server/index.js';
import { buildAgentTools, executeAgentTool } from '../src/server/llm-tools.js';
import { cleanupStudioStorage, inspectStudioStorage } from '../src/server/storage-cleanup.js';
import type { Asset, Job, Project, StylePreset, TrashedProjectSummary } from '../src/shared/types.js';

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

test('refreshQueue updates pending jobs in-place (preserving order, #1 priority, and paused state) via HTTP, MCP, and built-in AI', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nai-queue-refresh-test-'));
  const store = new Store(dir, Buffer.alloc(32, 46));
  const png = await samplePng(180, 120, 210);
  const generatedCalls: Array<{ prompt: string; width: number; height: number }> = [];
  const studio = new Studio(store, {
    subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 }),
    generate: async ({ prompt, settings }) => {
      generatedCalls.push({ prompt, width: settings.width, height: settings.height });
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
    studio.saveSettings({ delayMs: 1000, model: 'v4.5-full', stylePrompt: 'artist:v1', width: 512, height: 512, steps: 20, allowAnlas: false });

    const charA = studio.createProject({ name: '갱신캐A', characterTags: '1girl, red hair', includeDefaultPresets: false });
    const a1 = studio.addPreset(charA.id, { key: 'smile', label: '미소', prompt: 'smile_old' });
    const a2 = studio.addPreset(charA.id, { key: 'angry', label: '화남', prompt: 'angry_old' });
    const a3 = studio.addPreset(charA.id, { key: 'sleep', label: '졸림', prompt: 'sleep_old' });
    const charB = studio.createProject({ name: '갱신캐B', characterTags: '1girl, blue hair', includeDefaultPresets: false });
    const b1 = studio.addPreset(charB.id, { key: 'wink', label: '윙크', prompt: 'wink_old' });

    studio.enqueue({ projectIds: [charA.id, charB.id] });
    studio.pause();

    // Promote a2 to #1 priority before editing
    const a2Job = store.list<Job>('jobs').find(j => j.presetId === a2.id)!;
    studio.prioritizeJobs({ scope: 'job', jobId: a2Job.id });
    const boostedPriority = store.get<Job>('jobs', a2Job.id)!.priority;
    assert.ok((boostedPriority ?? 0) > 0);

    // Edit prompts, dimensions, global style, disable a3, and make b1 exceed free Anlas budget
    studio.patchPresets({
      projectId: charA.id,
      patches: [
        { key: 'smile', prompt: 'smile_new', width: 832, height: 1216 },
        { key: 'angry', prompt: 'angry_new_priority' },
        { key: 'sleep', enabled: false },
      ],
    });
    studio.updateProject(charA.id, { characterTags: '1girl, pink hair' });
    studio.saveSettings({ stylePrompt: 'artist:v2_pixel' });
    studio.updatePreset(charB.id, b1.id, { prompt: 'wink_new', width: 1024, height: 1536 });

    // inspect_studio(includeQueue: true) flags all 4 queued jobs as outdated and exposes presetKeys grouped by project
    const snapBefore = studio.inspectStudio({ includeQueue: true }) as Record<string, any>;
    assert.equal(snapBefore.queue.paused, true);
    assert.equal(snapBefore.queue.outdatedCount, 4);
    assert.ok(snapBefore.queue.outdatedNote);
    assert.ok(snapBefore.queue.activeByProject.some((g: any) => g.projectId === charA.id && g.presetKeys.includes('angry')));
    assert.ok(snapBefore.queue.activeJobs.every((j: any) => j.outdated === true));

    // Built-in AI agent tool exposure: refresh_queue is available even with allowQueueGeneration=false, hidden from readOnly sub-agents
    assert.equal(buildAgentTools(studio, false, 'chat').some(t => t.name === 'refresh_queue'), true);
    assert.equal(buildAgentTools(studio, false, 'chat', { readOnly: true }).some(t => t.name === 'refresh_queue'), false);

    // 1. Built-in AI refreshes charA with allowQueueGeneration=false (must succeed, keep paused=true, preserve #1 priority, cancel disabled a3)
    const aiRes = await executeAgentTool(studio, 'refresh_queue', { projectId: charA.id }, false);
    assert.equal(aiRes.ok, true);
    const aiBody = aiRes.body as Record<string, any>;
    assert.equal(aiBody.updated, 2);
    assert.equal(aiBody.cancelled, 1);
    assert.equal(aiBody.paused, true);

    const a2Refreshed = store.get<Job>('jobs', a2Job.id)!;
    assert.equal(a2Refreshed.priority, boostedPriority, 'Priority #1 must be preserved after refresh');
    assert.ok(a2Refreshed.prompt.includes('artist:v2_pixel'));
    assert.ok(a2Refreshed.prompt.includes('pink hair'));
    assert.ok(a2Refreshed.prompt.includes('angry_new_priority'));
    const a1Job = store.list<Job>('jobs').find(j => j.presetId === a1.id)!;
    assert.equal(a1Job.settings.width, 832);
    assert.equal(a1Job.settings.height, 1216);
    const a3Job = store.list<Job>('jobs').find(j => j.presetId === a3.id)!;
    assert.equal(a3Job.status, 'cancelled');

    // 2. HTTP /api/queue/refresh on all skips b1 safely because b1 exceeds free Anlas budget (1024x1536) without touching charA
    const httpRes = await fetch(`${baseUrl}/api/queue/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ scope: 'all' }),
    });
    assert.equal(httpRes.status, 200);
    const httpBody = await httpRes.json() as { updated: number; unchanged: number; skipped: Array<{ projectId: string; reason: string }> };
    assert.equal(httpBody.updated, 0);
    assert.equal(httpBody.unchanged, 2);
    assert.equal(httpBody.skipped.length, 1);
    assert.equal(httpBody.skipped[0]!.projectId, charB.id);
    assert.match(httpBody.skipped[0]!.reason, /Anlas/);

    // 3. Fix b1 back to free resolution and refresh via MCP runAutomation('refresh_queue')
    studio.patchPresets({ projectId: charB.id, patches: [{ key: 'wink', width: 832, height: 1216 }] });
    const mcpRes = await runAutomation(studio, 'refresh_queue', { projectId: charB.id }) as Record<string, any>;
    assert.equal(mcpRes.updated, 1);
    assert.equal(mcpRes.skipped.length, 0);
    const b1Job = store.list<Job>('jobs').find(j => j.presetId === b1.id)!;
    assert.ok(b1Job.prompt.includes('wink_new'));

    // 4. Resume and tick(): a2 (priority #1) runs FIRST with updated prompt & succeeds instead of failing revision check!
    studio.resume();
    await studio.tick();
    studio.resume();
    await studio.tick();
    studio.pause();

    assert.equal(generatedCalls.length, 2);
    assert.ok(generatedCalls[0]!.prompt.includes('angry_new_priority'));
    assert.ok(generatedCalls[0]!.prompt.includes('artist:v2_pixel'));
    assert.ok(generatedCalls[1]!.prompt.includes('smile_new'));
    assert.equal(generatedCalls[1]!.width, 832);
    assert.equal(generatedCalls[1]!.height, 1216);
    assert.equal(store.get<Job>('jobs', a2Job.id)!.status, 'completed');
    assert.equal(store.get<Job>('jobs', a1Job.id)!.status, 'completed');
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('lockQueueSettingsOnEnqueue ON keeps queued/running style+NAI snapshots locked and allows multi-variant queueing; OFF auto-refreshes pending jobs', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nai-queue-lock-test-'));
  const store = new Store(dir, Buffer.alloc(32, 88));
  const generatedCalls: Array<{ prompt: string; background: string; model: string; stylePrompt: string }> = [];
  let releaseInFlight: (() => void) | null = null;
  let holdNextCall = false;
  const studio = new Studio(store, {
    startWorker: false,
    subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 }),
    generate: async req => {
      generatedCalls.push({
        prompt: req.prompt,
        background: req.settings.background,
        model: req.settings.model,
        stylePrompt: req.settings.stylePrompt,
      });
      if (holdNextCall) {
        holdNextCall = false;
        await new Promise<void>(resolve => { releaseInFlight = resolve; });
      }
      return { buffer: await samplePng(110 + generatedCalls.length * 20, 150, 210), mime: 'image/png' };
    },
  });

  try {
    const acc = store.addAccount('Opus', 'pst-test-token-lock-queue');
    store.updateAccount(acc.id, { active: true, tier: 3, quota: 100, status: 'ready' });
    store.setMeta('activeAccountId', acc.id);

    const styleA = store.put<StylePreset>('styles', {
      id: 'style-a',
      name: '화풍 A (흰배경)',
      stylePrompt: 'artist:style_alpha',
      qualityPrompt: 'masterpiece',
      suffixPrompt: '',
      negativePrompt: 'bad anatomy',
      generation: { model: 'v5-full', background: 'white', width: 832, height: 1216, steps: 28, guidance: 5, cfgRescale: 0, sampler: 'k_euler_ancestral' },
    });
    const styleB = store.put<StylePreset>('styles', {
      id: 'style-b',
      name: '화풍 B (투명)',
      stylePrompt: 'artist:style_beta',
      qualityPrompt: 'masterpiece',
      suffixPrompt: '',
      negativePrompt: 'bad anatomy',
      generation: { model: 'v5-full', background: 'transparent', width: 832, height: 1216, steps: 28, guidance: 5, cfgRescale: 0, sampler: 'k_euler_ancestral' },
    });

    const folder = studio.createFolder({ name: '화풍 테스트 폴더' });
    const char = studio.createProject({ name: '노아', folderId: folder.id, characterTags: '1girl, blue hair', includeDefaultPresets: false });
    const happy = studio.addPreset(char.id, { key: 'happy', label: '기쁨', prompt: 'smile, cheerful' });

    // === 1. Default ON mode (lockQueueSettingsOnEnqueue: true) ===
    assert.equal(store.settings.lockQueueSettingsOnEnqueue, true);
    studio.applyStyle(styleA.id);

    const q1 = studio.enqueue({ projectIds: [char.id], presetIds: [happy.id], force: true });
    assert.equal(q1.queued, 1);
    studio.pause();

    // Switch global style to Style B (transparent) while job 1 is queued
    studio.applyStyle(styleB.id);
    assert.equal(store.settings.lockQueueSettingsOnEnqueue, true);

    const job1Before = store.list<Job>('jobs')[0]!;
    assert.equal(job1Before.styleName, '화풍 A (흰배경)');
    assert.equal(job1Before.settings.background, 'white');
    assert.ok(job1Before.prompt.includes('artist:style_alpha'));
    assert.ok(job1Before.prompt.includes('white background'));

    // inspect_studio sees lock ON and 0 outdated jobs despite global style/background switch
    const inspectOn = studio.inspectStudio({ includeQueue: true, includeSettings: true }) as Record<string, any>;
    assert.equal(inspectOn.settings.lockQueueSettingsOnEnqueue, true);
    assert.equal(inspectOn.queue.lockQueueSettingsOnEnqueue, true);
    assert.equal(inspectOn.queue.outdatedCount, 0);
    assert.equal(inspectOn.queue.activeJobs[0].styleName, '화풍 A (흰배경)');
    assert.equal(inspectOn.queue.activeJobs[0].background, 'white');

    // Enqueue SAME preset with force:true under Style B (transparent) -> allowed as 2nd variant!
    const q2 = studio.enqueue({ projectIds: [char.id], presetIds: [happy.id], force: true });
    assert.equal(q2.queued, 1);
    studio.pause();

    // Repeating exact same Style B variant -> deduplicated (0 queued)
    const q2Dup = studio.enqueue({ projectIds: [char.id], presetIds: [happy.id], force: true });
    assert.equal(q2Dup.queued, 0);

    // Switching character stylePresetId & folder style while queued must NOT fail locked jobs in tick()
    studio.updateProject(char.id, { stylePresetId: styleB.id });
    studio.applyFolderStyle(folder.id, { stylePresetId: styleA.id, overwriteExisting: true });

    // Even switching character stylePresetId while Job 1 is actively running must NOT mark Job 1 stale!
    holdNextCall = true;
    studio.resume();
    const firstTickPromise = studio.tick();
    while (!releaseInFlight) await new Promise(r => setTimeout(r, 5));
    studio.updateProject(char.id, { stylePresetId: styleB.id });
    (releaseInFlight as () => void)();
    releaseInFlight = null;
    await firstTickPromise;

    // Run Job 2 (Style B transparent)
    studio.resume();
    await studio.tick();
    studio.pause();

    assert.equal(generatedCalls.length, 2);
    assert.equal(generatedCalls[0]!.stylePrompt, 'artist:style_alpha');
    assert.equal(generatedCalls[0]!.background, 'white');
    assert.equal(generatedCalls[1]!.stylePrompt, 'artist:style_beta');
    assert.equal(generatedCalls[1]!.background, 'transparent');

    const jobsAfterOn = store.list<Job>('jobs');
    assert.equal(jobsAfterOn.length, 2);
    assert.equal(jobsAfterOn[0]!.status, 'completed');
    assert.equal(jobsAfterOn[1]!.status, 'completed');
    const asset1 = store.get<Asset>('assets', jobsAfterOn[0]!.assetId!)!;
    const asset2 = store.get<Asset>('assets', jobsAfterOn[1]!.assetId!)!;
    assert.equal(asset1.stale, false);
    assert.equal(asset2.stale, false);
    assert.equal(asset1.generation?.styleName, '화풍 A (흰배경)');
    assert.equal(asset2.generation?.styleName, '화풍 B (투명)');

    // === 2. OFF mode (lockQueueSettingsOnEnqueue: false) ===
    studio.updateProject(char.id, { stylePresetId: null });
    studio.saveSettings({ lockQueueSettingsOnEnqueue: false });
    studio.applyStyle(styleA.id);
    assert.equal(store.settings.lockQueueSettingsOnEnqueue, false);

    const qOff = studio.enqueue({ projectIds: [char.id], presetIds: [happy.id], force: true });
    assert.equal(qOff.queued, 1);
    studio.pause();

    const offJobId = store.list<Job>('jobs').find(j => j.status === 'queued')!.id;
    assert.equal(store.get<Job>('jobs', offJobId)!.settings.background, 'white');

    // Applying Style B in OFF mode auto-refreshes the pending job immediately!
    studio.applyStyle(styleB.id);
    assert.equal(store.settings.lockQueueSettingsOnEnqueue, false);
    const jobAfterStyleB = store.get<Job>('jobs', offJobId)!;
    assert.equal(jobAfterStyleB.styleName, '화풍 B (투명)');
    assert.equal(jobAfterStyleB.settings.background, 'transparent');
    assert.ok(jobAfterStyleB.prompt.includes('artist:style_beta'));

    // Switching global background to AI in OFF mode auto-refreshes the pending job immediately!
    studio.saveSettings({ background: 'ai' });
    assert.equal(store.get<Job>('jobs', offJobId)!.settings.background, 'ai');

    // In OFF mode, force-enqueueing the same preset while queued deduplicates to 0
    const qOffDup = studio.enqueue({ projectIds: [char.id], presetIds: [happy.id], force: true });
    assert.equal(qOffDup.queued, 0);

    // Assigning character stylePresetId in OFF mode auto-refreshes the pending job to Style A!
    studio.updateProject(char.id, { stylePresetId: styleA.id });
    const jobAfterCharStyle = store.get<Job>('jobs', offJobId)!;
    assert.equal(jobAfterCharStyle.styleName, '화풍 A (흰배경)');
    assert.equal(jobAfterCharStyle.settings.background, 'white');

    studio.resume();
    await studio.tick();
    studio.pause();

    assert.equal(generatedCalls.length, 3);
    assert.equal(generatedCalls[2]!.stylePrompt, 'artist:style_alpha');
    assert.equal(generatedCalls[2]!.background, 'white');
    assert.equal(store.get<Job>('jobs', offJobId)!.status, 'completed');
  } finally {
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Folder and character backgroundOverride forces white/transparent/ai/custom over global & style settings, exposes AI background tool, inherits on new characters, and respects queue lock', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nai-bg-override-test-'));
  const store = new Store(dir, Buffer.alloc(32, 91));
  const generatedCalls: Array<{ prompt: string; background: string; stylePrompt: string }> = [];
  const studio = new Studio(store, {
    startWorker: false,
    subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 1000 }),
    generate: async req => {
      generatedCalls.push({
        prompt: req.prompt,
        background: req.settings.background,
        stylePrompt: req.settings.stylePrompt,
      });
      return { buffer: await samplePng(90, 140, 220), mime: 'image/png' };
    },
  });

  try {
    const acc = store.addAccount('Opus', 'pst-test-token-bg-override');
    store.updateAccount(acc.id, { active: true, tier: 3, quota: 100, status: 'ready' });
    store.setMeta('activeAccountId', acc.id);

    // Global & saved style BOTH use white background
    studio.saveSettings({ model: 'v5-full', background: 'white' });
    const whiteStyle = store.put<StylePreset>('styles', {
      id: 'white-style',
      name: '화풍 화이트',
      stylePrompt: 'artist:white_painter',
      qualityPrompt: 'masterpiece',
      suffixPrompt: '',
      negativePrompt: '',
      generation: { model: 'v5-full', background: 'white', width: 832, height: 1216, steps: 28, guidance: 5, cfgRescale: 0, sampler: 'k_euler_ancestral' },
    });

    const folder = studio.createFolder({ name: '배경 오버라이드 폴더' });
    const c1 = studio.createProject({ name: '스탠딩 캐릭터', folderId: folder.id, characterTags: '1girl, red hair', includeDefaultPresets: false });
    const c1Happy = studio.addPreset(c1.id, { key: 'happy', label: '기쁨', prompt: 'smile' });
    const c2 = studio.createProject({ name: 'CG 캐릭터', folderId: folder.id, characterTags: '1girl, black hair', includeDefaultPresets: false });
    const c2Scene = studio.addPreset(c2.id, { key: 'scene', label: '장면', prompt: 'looking at viewer' });

    // Before any AI background override, buildAgentTools hides background field
    const toolsBefore = buildAgentTools(studio, false, 'chat');
    const patchBefore = toolsBefore.find(t => t.name === 'patch_presets')!.parameters as Record<string, any>;
    assert.equal(patchBefore.properties.patches.items.properties.background, undefined);

    // Set c2 to character-level forced AI background -> buildAgentTools immediately exposes background!
    studio.updateProject(c2.id, { backgroundOverride: 'ai' });
    assert.equal(studio.resolveProjectSettings(studio.project(c2.id)).background, 'ai');
    const toolsAfterAi = buildAgentTools(studio, false, 'chat');
    const patchAfterAi = toolsAfterAi.find(t => t.name === 'patch_presets')!.parameters as Record<string, any>;
    assert.ok(patchAfterAi.properties.patches.items.properties.background);

    // Patching per-preset background on c2 succeeds because c2 has forced AI background
    studio.patchPresets({ projectId: c2.id, patches: [{ key: 'scene', background: 'sunset beach background, warm light' }] });

    // Apply folder style (whiteStyle) + forced transparent background WITHOUT overwriting existing character background
    const folderApply = studio.applyFolderStyle(folder.id, {
      stylePresetId: whiteStyle.id,
      backgroundOverride: 'transparent',
      overwriteExisting: false,
    });
    assert.equal(folderApply.updated, 2); // c1 got style+transparent, c2 got style (kept its own 'ai' bg!)
    assert.equal(studio.resolveProjectSettings(studio.project(c1.id)).background, 'transparent');
    assert.equal(studio.resolveProjectSettings(studio.project(c1.id)).stylePrompt, 'artist:white_painter');
    assert.equal(studio.resolveProjectSettings(studio.project(c2.id)).background, 'ai');
    assert.equal(studio.resolveProjectSettings(studio.project(c2.id)).stylePrompt, 'artist:white_painter');

    // New character created inside folder inherits BOTH stylePresetId and backgroundOverride!
    const c3 = studio.createProject({ name: '신규 캐릭터', folderId: folder.id, characterTags: '1boy', includeDefaultPresets: false });
    assert.equal(c3.stylePresetId, whiteStyle.id);
    assert.equal(c3.backgroundOverride, 'transparent');
    assert.equal(studio.resolveProjectSettings(c3).background, 'transparent');

    // Enqueue c1 (transparent) and c2 (ai -> sunset beach background), then switch c1 to custom background while queued under lock ON
    studio.enqueue({ projectIds: [c1.id], presetIds: [c1Happy.id], force: true });
    studio.enqueue({ projectIds: [c2.id], presetIds: [c2Scene.id], force: true });
    studio.pause();

    // Under lock ON, switching c1 to custom background keeps queued transparent job alive AND allows queueing a 2nd custom variant!
    studio.updateProject(c1.id, { backgroundOverride: 'custom', backgroundPromptOverride: 'starry night sky' });
    assert.equal(studio.resolveProjectSettings(studio.project(c1.id)).background, 'custom');
    assert.equal(studio.resolveProjectSettings(studio.project(c1.id)).backgroundPrompt, 'starry night sky');
    const c1CustomQueue = studio.enqueue({ projectIds: [c1.id], presetIds: [c1Happy.id], force: true });
    assert.equal(c1CustomQueue.queued, 1);

    // Run all 3 queued jobs
    for (let i = 0; i < 3; i++) {
      studio.resume();
      await studio.tick();
    }
    studio.pause();

    assert.equal(generatedCalls.length, 3);
    assert.equal(generatedCalls[0]!.background, 'transparent');
    assert.ok(generatedCalls[0]!.prompt.includes('transparent background'));
    assert.equal(generatedCalls[1]!.background, 'ai');
    assert.ok(generatedCalls[1]!.prompt.includes('sunset beach background, warm light'));
    assert.equal(generatedCalls[2]!.background, 'custom');
    assert.ok(generatedCalls[2]!.prompt.includes('starry night sky'));

    // With lock OFF, changing character backgroundOverride auto-refreshes pending job!
    studio.saveSettings({ lockQueueSettingsOnEnqueue: false });
    studio.enqueue({ projectIds: [c1.id], presetIds: [c1Happy.id], force: true });
    studio.pause();
    const pendingOffJob = store.list<Job>('jobs').find(j => j.status === 'queued')!;
    assert.equal(pendingOffJob.settings.background, 'custom');
    studio.updateProject(c1.id, { backgroundOverride: 'white' });
    const refreshedOffJob = store.get<Job>('jobs', pendingOffJob.id)!;
    assert.equal(refreshedOffJob.settings.background, 'white');
    assert.ok(refreshedOffJob.prompt.includes('white background'));

    // OverwriteExisting: true overrides c2's character background too, and rollback restores it!
    studio.applyFolderStyle(folder.id, { backgroundOverride: 'transparent', overwriteExisting: true });
    assert.equal(studio.project(c2.id).backgroundOverride, 'transparent');
    const latestSnap = studio.listProjectSnapshots(c2.id)[0]!;
    studio.rollbackProject(c2.id, { snapshotId: latestSnap.id });
    assert.equal(studio.project(c2.id).backgroundOverride, 'ai');
  } finally {
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
