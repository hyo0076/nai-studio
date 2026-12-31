import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { runAutomation } from '../src/server/index.js';
import {
  buildAgentTools,
  buildDynamicChatContextNote,
  buildStaticChatSystemPrompt,
  createAgentTurnContext,
  executeAgentTool,
} from '../src/server/llm-tools.js';

const samplePng = await sharp({ create: { width: 8, height: 8, channels: 4, background: '#f5a9c4' } }).png().toBuffer();

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'nai-batch-read-'));
  const store = new Store(dir, Buffer.alloc(32, 61));
  const studio = new Studio(store, { startWorker: false });
  t.after(async () => {
    await studio.close();
    store.close();
    assert.equal(path.dirname(path.resolve(dir)), path.resolve(os.tmpdir()));
    assert.ok(path.basename(dir).startsWith('nai-batch-read-'));
    await rm(dir, { recursive: true, force: true });
  });
  return { store, studio };
}

test('inspect_studio resolves folderName, batches characters/modules/settings/queue in one call, and blocks OFF modules', async t => {
  const { store, studio } = await fixture(t);
  const fA = studio.createFolder({ name: '무무' });
  const fB = studio.createFolder({ name: '무무 조연' });
  const p1 = studio.createProject({ name: '무무 (바니걸)', folderId: fA.id, characterTags: 'pink hair, bunny ears', includeDefaultPresets: true });
  const p2 = studio.createProject({ name: '무무 (메이드)', folderId: fA.id, characterTags: 'pink hair, maid headdress', includeDefaultPresets: true });
  studio.createProject({ name: '박도윤 PD', folderId: fB.id, characterTags: 'black hair, suit' });

  // Attach 1 already-seen image to preset[1] and 1 new unseen (alert) image to preset[0], leave rest uncreated
  const seenAsset = await studio.saveAsset(p1.id, p1.presets[1]!.id, samplePng, 'generated', 'seen.png', true);
  store.updateSeenAssetIds([seenAsset.id], true);
  const asset = await studio.saveAsset(p1.id, p1.presets[0]!.id, samplePng, 'generated', 'happy.png', true);
  assert.ok(asset.id);

  // Add one ON module and one OFF module
  const ts = new Date().toISOString();
  store.put('modules', { id: 'mod-on-1', name: '켜진 가이드 1', description: 'ON desc', content: 'ON_CONTENT_ALPHA', enabled: true, builtin: false, createdAt: ts, updatedAt: ts });
  store.put('modules', { id: 'mod-off-1', name: '꺼진 가이드 1', description: 'OFF desc', content: 'SECRET_OFF_CONTENT', enabled: false, builtin: false, createdAt: ts, updatedAt: ts });

  // 1. Single inspect_studio call: resolve exact folderName + characters + identity_only details + ON modules + settings + queue
  const snap = await runAutomation(studio, 'inspect_studio', {
    includeFolders: true,
    folderName: '무무',
    includeCharacters: true,
    projectIds: [p1.id, p2.id],
    characterFields: 'identity_only',
    includeModules: 'enabled_full',
    includeSettings: true,
    includeQueue: true,
  }) as Record<string, any>;

  assert.equal(snap.resolvedFolder.id, fA.id);
  assert.equal(snap.folders.length, 2);
  assert.equal(snap.characters.length, 2);
  assert.equal(snap.characterDetails.length, 2);
  assert.equal(snap.characterDetails[0].characterTags, 'pink hair, bunny ears');
  assert.equal(snap.characterDetails[1].characterTags, 'pink hair, maid headdress');
  assert.equal(snap.characterDetails[0].presets, undefined, 'identity_only must omit presets array');
  assert.ok(snap.modules.some((m: any) => m.id === 'mod-on-1' && m.content === 'ON_CONTENT_ALPHA'));
  assert.ok(!snap.modules.some((m: any) => m.id === 'mod-off-1'), 'OFF modules must never leak');
  assert.equal(snap.settings.model, store.settings.model);
  assert.equal(snap.queue.paused, store.paused);

  // 2. Filtered preset inspect (presetFilter: 'alert') returns ONLY the 1 alert preset instead of all 16
  const alertOnly = await runAutomation(studio, 'inspect_studio', {
    projectIds: [p1.id],
    characterFields: 'compact',
    presetFilter: 'alert',
    includeBriefMeta: true,
  }) as Record<string, any>;
  assert.equal(alertOnly.characterDetails[0].matchedPresetCount, 1);
  assert.equal(alertOnly.characterDetails[0].presets.length, 1);
  assert.equal(alertOnly.characterDetails[0].presets[0].key, p1.presets[0]!.key);
  assert.equal(alertOnly.characterDetails[0].presets[0].hasAlert, true);
  assert.ok(alertOnly.characterDetails[0].promptContextFingerprint);

  // 3. Ambiguous partial folderName returns candidates cleanly instead of throwing
  const ambiguous = await runAutomation(studio, 'inspect_studio', { folderName: '무' }) as Record<string, any>;
  assert.equal(ambiguous.matchedFolders.length, 2);
  assert.match(ambiguous.folderAmbiguousNote, /일치하는 폴더가 2개/u);

  // 4. Response byte cap protects against oversized multi-character dumps
  const capped = studio.inspectStudio({ projectIds: [p1.id, p2.id], characterFields: 'full' }, { maxResponseBytes: 400 });
  assert.equal((capped.characterDetails as unknown[]).length, 1);
  assert.deepEqual(capped.omittedProjectIds, [p2.id]);
});

test('read_character and read_module support batch arrays, filtering, and strict OFF module blocking', async t => {
  const { store, studio } = await fixture(t);
  const p1 = studio.createProject({ name: '세라피나', characterTags: 'silver hair', includeDefaultPresets: true });
  const p2 = studio.createProject({ name: '루나', characterTags: 'black hair', includeDefaultPresets: true });
  await studio.saveAsset(p1.id, p1.presets[1]!.id, samplePng, 'generated', 'p1.png', true);

  // Single legacy read_character remains backward compatible
  const single = await runAutomation(studio, 'read_character', { projectId: p1.id }) as Record<string, any>;
  assert.equal(single.id, p1.id);
  assert.equal(single.presets.length, 16);

  // Batch read_character with statusFilter + fields + turnCtx tracking
  const turnCtx = createAgentTurnContext(studio);
  const batchRes = await executeAgentTool(studio, 'read_character', {
    projectIds: [p1.id, p2.id],
    statusFilter: 'completed',
    fields: 'compact',
  }, false, turnCtx);
  assert.equal(batchRes.ok, true);
  const body = batchRes.body as Record<string, any>;
  assert.equal(body.count, 2);
  assert.equal(body.characters[0].presets.length, 1);
  assert.equal(body.characters[1].presets.length, 0);
  assert.ok(turnCtx.agentMutatedFingerprints.has(p1.id));
  assert.ok(turnCtx.agentMutatedFingerprints.has(p2.id));

  // Batch read_module (moduleIds[] & allEnabled) and OFF guard
  const ts = new Date().toISOString();
  store.put('modules', { id: 'm1', name: '모듈A', description: '', content: 'AAA', enabled: true, builtin: false, createdAt: ts, updatedAt: ts });
  store.put('modules', { id: 'm2', name: '모듈B', description: '', content: 'BBB', enabled: true, builtin: false, createdAt: ts, updatedAt: ts });
  store.put('modules', { id: 'm3', name: '모듈C', description: '', content: 'CCC', enabled: false, builtin: false, createdAt: ts, updatedAt: ts });

  const oneMod = await runAutomation(studio, 'read_module', { moduleId: 'm1' }) as Record<string, any>;
  assert.equal(oneMod.content, 'AAA');

  const multiMod = await runAutomation(studio, 'read_module', { moduleIds: ['m1', '모듈B'] }) as Record<string, any>;
  assert.equal(multiMod.count, 2);
  assert.deepEqual(multiMod.modules.map((m: any) => m.id), ['m1', 'm2']);

  const allOn = await runAutomation(studio, 'read_module', { allEnabled: true }) as Record<string, any>;
  assert.ok(allOn.modules.some((m: any) => m.id === 'm1'));
  assert.ok(allOn.modules.some((m: any) => m.id === 'm2'));
  assert.ok(!allOn.modules.some((m: any) => m.id === 'm3'));

  await assert.rejects(() => runAutomation(studio, 'read_module', { moduleIds: ['m1', 'm3'] }), /비활성화/u);
});

test('buildDynamicChatContextNote injects compact folder and open-folder character directory without affecting static prompt caching', async t => {
  const { studio } = await fixture(t);
  const f1 = studio.createFolder({ name: '미노리' });
  const f2 = studio.createFolder({ name: '호노카' });
  const p1 = studio.createProject({ name: '타이라 미노리', folderId: f1.id, includeDefaultPresets: true });
  studio.createProject({ name: '호노카', folderId: f2.id });

  const staticBefore = buildStaticChatSystemPrompt(studio);
  const note = buildDynamicChatContextNote(studio, { folderId: f1.id, projectId: p1.id });
  assert.match(note, /타이라 미노리\[16, id:/u);
  assert.match(note, /미노리\(1, id:/u);
  assert.match(note, /호노카\(1, id:/u);

  // Adding another character or switching folder MUST NOT mutate static system prompt
  studio.createProject({ name: '미노리 nsfw', folderId: f1.id });
  const staticAfter = buildStaticChatSystemPrompt(studio);
  assert.equal(staticBefore, staticAfter, 'Static chat system prompt must remain byte-identical for prefix cache stability');

  // Verify inspect_studio is exposed in both chat tools and readOnly sub-agent tools
  assert.ok(buildAgentTools(studio, false, 'chat').some(t => t.name === 'inspect_studio'));
  assert.ok(buildAgentTools(studio, false, 'chat', { readOnly: true }).some(t => t.name === 'inspect_studio'));
});
