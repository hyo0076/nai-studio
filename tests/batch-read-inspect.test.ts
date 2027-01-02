import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { runAutomation } from '../src/server/index.js';
import { lookupPromptTags } from '../src/server/tag-lookup.js';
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
  assert.ok(snap.disabledModules.some((m: any) => m.id === 'mod-off-1' && m.name === '꺼진 가이드 1' && !('content' in m)));
  assert.equal(JSON.stringify(snap).includes('SECRET_OFF_CONTENT'), false, 'OFF module content must NEVER appear anywhere in inspect_studio');
  assert.equal(snap.settings.model, store.settings.model);
  assert.equal(snap.settings.styleReadOnly, !store.settings.allowAiStyleEdit);
  assert.equal(snap.queue.paused, store.paused);

  // list_modules exposes ON modules + metadata-only disabledModules (never content)
  const modListRes = await runAutomation(studio, 'list_modules', {}) as Record<string, any>;
  assert.ok(modListRes.modules.some((m: any) => m.id === 'mod-on-1'));
  assert.ok(!modListRes.modules.some((m: any) => m.id === 'mod-off-1'));
  assert.ok(modListRes.disabledModules.some((m: any) => m.id === 'mod-off-1' && !('content' in m)));
  assert.equal(JSON.stringify(modListRes).includes('SECRET_OFF_CONTENT'), false);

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

  // Single legacy read_character remains backward compatible & aligns reference fields with resolved model (V4.5 vs V5)
  const refAsset = await studio.saveAsset(p1.id, null, samplePng, 'reference', 'ref.png', false);
  studio.updateProject(p1.id, { references: [{ assetId: refAsset.id, enabled: true, strength: 1, fidelity: 0.85, mode: 'character' }] });
  studio.saveSettings({ model: 'v5-full' });
  const singleV5 = await runAutomation(studio, 'read_character', { projectId: p1.id }) as Record<string, any>;
  assert.equal(singleV5.id, p1.id);
  assert.equal(singleV5.presets.length, 16);
  assert.equal(singleV5.references[0].strength, 1);
  assert.equal('fidelity' in singleV5.references[0], false, 'V5 read_character must omit unused V4.5 fidelity field');
  assert.equal(singleV5.references[0].preferSameOutfit, false);

  studio.saveSettings({ model: 'v4.5-full' });
  const single = await runAutomation(studio, 'read_character', { projectId: p1.id }) as Record<string, any>;
  assert.equal(single.id, p1.id);
  assert.equal(single.presets.length, 16);
  assert.equal(single.references[0].fidelity, 0.85, 'V4.5 read_character must include fidelity');
  assert.equal('preferSameOutfit' in single.references[0], false, 'V4.5 read_character must omit V5-only preferSameOutfit');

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
  studio.saveSettings({ allowAiStyleEdit: false, stylePrompt: 'pixel art, 16-bit, artist:dotter', qualityPrompt: 'best quality', negativePrompt: 'blurry' });
  const note = buildDynamicChatContextNote(studio, { folderId: f1.id, projectId: p1.id });
  assert.match(note, /타이라 미노리\[16, id:/u);
  assert.match(note, /미노리\(1, id:/u);
  assert.match(note, /호노카\(1, id:/u);
  assert.match(note, /Active Style Prompts.*pixel art, 16-bit, artist:dotter/u);
  assert.match(note, /READ-ONLY/u);
  assert.match(note, /Disabled \(OFF\) guide modules.*builtin-advanced-nai-prompting/u);

  // Adding another character or switching folder MUST NOT mutate static system prompt
  studio.createProject({ name: '미노리 nsfw', folderId: f1.id });
  const staticAfter = buildStaticChatSystemPrompt(studio);
  assert.equal(staticBefore, staticAfter, 'Static chat system prompt must remain byte-identical for prefix cache stability');

  // Verify merged built-in agent tool diet (inspect_studio + manage_queue replace 8 redundant schemas)
  const chatTools = buildAgentTools(studio, true, 'chat');
  const readOnlySubTools = buildAgentTools(studio, false, 'chat', { readOnly: true });
  assert.ok(chatTools.some(t => t.name === 'inspect_studio'));
  assert.ok(chatTools.some(t => t.name === 'manage_queue'));
  for (const retired of ['list_folders', 'list_characters', 'list_modules', 'get_design_brief', 'get_generation_settings', 'get_queue_status', 'queue_generation', 'pause_generation', 'resume_generation']) {
    assert.equal(chatTools.some(t => t.name === retired), false, `Built-in chat tools should not expose redundant ${retired}`);
  }
  assert.ok(readOnlySubTools.some(t => t.name === 'inspect_studio'));
  assert.equal(readOnlySubTools.some(t => t.name === 'manage_queue'), false);
  assert.equal(readOnlySubTools.some(t => t.name === 'refresh_queue'), false);
});

test('batch delete_presets (projectIds/folderId + presetKeys/keepKeys), manage_references pairs[], and clone_presets_from_character batch/pruneMissing/500-cap', async t => {
  const { store, studio } = await fixture(t);
  const folder = studio.createFolder({ name: '무무' });
  const sfwA = studio.createProject({ name: '무무 (바니걸)', folderId: folder.id, characterTags: 'pink hair, bunny ears', includeDefaultPresets: true });
  const sfwB = studio.createProject({ name: '무무 (메이드)', folderId: folder.id, characterTags: 'pink hair, maid headdress', includeDefaultPresets: true });
  const nsfwSrc = studio.createProject({ name: '무무 nsfw', folderId: folder.id, characterTags: 'pink hair, nude', includeDefaultPresets: false });
  const nsfwA = studio.createProject({ name: '무무 (바니걸 nsfw)', folderId: folder.id, characterTags: 'pink hair, bunny ears', includeDefaultPresets: false });
  const nsfwB = studio.createProject({ name: '무무 (메이드 nsfw)', folderId: folder.id, characterTags: 'pink hair, maid headdress', includeDefaultPresets: false });

  // Populate nsfwSrc with 4 presets (including custom sizes) and nsfwA/B with an extra obsolete key 'dv_remove_me'
  studio.addPreset(nsfwSrc.id, { key: 'keep_a', label: 'A', prompt: 'smile, nude', width: 1216, height: 832 });
  studio.addPreset(nsfwSrc.id, { key: 'keep_b', label: 'B', prompt: 'blush, nude', width: 832, height: 1216 });
  studio.addPreset(nsfwSrc.id, { key: 'exclude_food', label: 'Food', prompt: 'cake, nude', width: 832, height: 1216 });
  studio.addPreset(nsfwA.id, { key: 'dv_remove_me', label: 'DV', prompt: 'old', width: 832, height: 1216 });
  studio.addPreset(nsfwB.id, { key: 'dv_remove_me', label: 'DV', prompt: 'old', width: 832, height: 1216 });
  studio.addPreset(nsfwB.id, { key: 'extra_only_b', label: 'ExtraB', prompt: 'old', width: 832, height: 1216 });

  const turnCtx = createAgentTurnContext(studio);

  // 1. Batch clone_presets_from_character across targetProjectIds[] with excludeKeys + pruneMissing + 80 replaceTags (>64 old limit!)
  const manyReplaces = Array.from({ length: 80 }, (_, i) => ({ from: `dummy_tag_${i}`, to: `new_tag_${i}` }));
  manyReplaces.push({ from: 'nude', to: 'outfit_tag' });
  const cloneRes = await executeAgentTool(studio, 'clone_presets_from_character', {
    sourceProjectId: nsfwSrc.id,
    targetProjectIds: [nsfwA.id, nsfwB.id],
    mode: 'full',
    excludeKeys: ['exclude_food'],
    pruneMissing: true,
    replaceTags: manyReplaces,
  }, false, turnCtx);
  assert.equal(cloneRes.ok, true, JSON.stringify(cloneRes.body));
  const cloneBody = cloneRes.body as { targetCount: number; results: Array<{ projectId: string; added: number; pruned: number; totalPresets: number }> };
  assert.equal(cloneBody.targetCount, 2);
  assert.equal(cloneBody.results[0]!.added, 2);
  assert.equal(cloneBody.results[0]!.pruned, 1);
  assert.equal(cloneBody.results[1]!.pruned, 2);
  assert.deepEqual(studio.project(nsfwA.id).presets.map(p => p.key), ['keep_a', 'keep_b']);
  assert.equal(studio.project(nsfwA.id).presets[0]!.width, 1216);
  assert.match(studio.project(nsfwA.id).presets[0]!.prompt, /outfit_tag/);
  assert.ok(turnCtx.agentMutatedFingerprints.has(nsfwA.id));
  assert.ok(turnCtx.agentMutatedFingerprints.has(nsfwB.id));

  // 2. Batch delete_presets across multiple characters by presetKeys[] (gracefully skipping keys missing on one character)
  const delRes = await executeAgentTool(studio, 'delete_presets', {
    projectIds: [nsfwA.id, nsfwB.id],
    presetKeys: ['keep_b', 'nonexistent_key_on_both'],
  }, false, turnCtx);
  assert.equal(delRes.ok, true, JSON.stringify(delRes.body));
  const delBody = delRes.body as { targetCount: number; deleted: number; results: Array<{ projectId: string; deleted: number; skippedMissingKeys?: string[] }> };
  assert.equal(delBody.targetCount, 2);
  assert.equal(delBody.deleted, 2);
  assert.deepEqual(delBody.results[0]!.skippedMissingKeys, ['nonexistent_key_on_both']);
  assert.deepEqual(studio.project(nsfwA.id).presets.map(p => p.key), ['keep_a']);
  assert.deepEqual(studio.project(nsfwB.id).presets.map(p => p.key), ['keep_a']);

  // 3. manage_references 1:1 pairs[] (SFW neutral -> matching NSFW outfit reference in 1 call!)
  const neutralA = sfwA.presets.find(p => p.key === 'neutral')!;
  const neutralB = sfwB.presets.find(p => p.key === 'neutral')!;
  await studio.saveAsset(sfwA.id, neutralA.id, samplePng, 'generated', 'bunny_neutral.png', true);
  await studio.saveAsset(sfwB.id, neutralB.id, samplePng, 'generated', 'maid_neutral.png', true);

  const pairRes = await executeAgentTool(studio, 'manage_references', {
    action: 'add_from_preset',
    pairs: [
      { sourceProjectId: sfwA.id, targetProjectId: nsfwA.id, sourcePresetKey: 'neutral' },
      { sourceProjectId: sfwB.id, targetProjectId: nsfwB.id, sourcePresetKey: 'neutral' },
    ],
    mode: 'character&style',
    strength: 0.8,
    preferSameOutfit: true,
    replace: true,
  }, false, turnCtx);
  assert.equal(pairRes.ok, true, JSON.stringify(pairRes.body));
  assert.equal((pairRes.body as any).updated, 2);
  assert.equal(studio.project(nsfwA.id).references.length, 1);
  assert.equal(studio.project(nsfwA.id).references[0]!.mode, 'character&style');
  assert.equal(studio.project(nsfwA.id).references[0]!.strength, 0.8);
  assert.equal(studio.project(nsfwA.id).references[0]!.preferSameOutfit, true);
  assert.equal(studio.project(nsfwB.id).references.length, 1);

  // 4. manage_queue unified tool enforces allowQueueGeneration and supports pause/resume
  const deniedQueue = await executeAgentTool(studio, 'manage_queue', { action: 'pause' }, false);
  assert.equal(deniedQueue.ok, false);
  const paused = await executeAgentTool(studio, 'manage_queue', { action: 'pause' }, true);
  assert.equal(paused.ok, true);
  assert.equal(store.paused, true);
  const resumed = await executeAgentTool(studio, 'manage_queue', { action: 'resume' }, true);
  assert.equal(resumed.ok, true);
  assert.equal(store.paused, false);
});

test('lookupPromptTags allows up to 300 tags in local offline dictionary mode with compact output while capping remote mode at 30', async () => {
  const noNetwork = (async () => { throw new Error('Offline mode must not call remote fetch'); }) as typeof fetch;
  const tags300 = Array.from({ length: 300 }, (_, i) => i % 2 === 0 ? 'long hair' : `custom_unverified_${i}`);
  const offlineRes = await lookupPromptTags({ tags: tags300 }, noNetwork, { useLocalDanbooru: true, useLocalE621: false });
  assert.equal(offlineRes.results.length, 300);
  assert.equal(offlineRes.results[0]!.status, 'danbooru');
  // Compact auto-mode for >30 offline tags omits bulky wikiURL / sourceURL
  assert.equal(offlineRes.results[0]!.wikiURL, undefined);
  assert.equal(offlineRes.results[0]!.sourceURL, undefined);
  assert.ok(Buffer.byteLength(JSON.stringify(offlineRes), 'utf8') < 120_000);

  // Remote fallback (useLocalDanbooru: false) still rejects >30 tags before any network call
  await assert.rejects(() => lookupPromptTags({ tags: Array(31).fill('tareme') }, noNetwork, { useLocalDanbooru: false }), /최대 30개/u);
});

