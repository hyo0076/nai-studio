import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { runAutomation } from '../src/server/index.js';
import { buildDesignBrief } from '../src/server/design-workflow.js';
import { BUILTIN_PRESET_CATALOG_MODULE_ID as moduleId, PRESET_CATALOG_MODULE, PRESET_CATALOG_PACKS, getPresetPack } from '../src/server/preset-catalog.js';
import type { GuideModule } from '../src/shared/types.js';

test('catalog upgrade seeds OFF, preserves existing data and remembers edited module choices across restarts', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-preset-catalog-'));
  const secret = randomBytes(32);
  let store = new Store(dir, secret);
  try {
    let studio = new Studio(store, { startWorker: false });
    const project = studio.createProject({ name: 'Existing character', sheet: 'Keep this sheet' });
    assert.equal(store.get<GuideModule>('modules', moduleId)!.enabled, false);
    store.remove('modules', moduleId); // Profile made before this module was installed.
    const before = store.state();
    store.close();
    store = new Store(dir, secret);
    studio = new Studio(store, { startWorker: false });
    const mod = store.get<GuideModule>('modules', moduleId)!;
    assert.equal(mod.enabled, false);
    assert.equal(mod.builtin, true);
    assert.deepEqual({ ...store.state(), modules: store.state().modules.filter(m => m.id !== moduleId) }, before);
    assert.ok(!studio.listEnabledModules().some(m => m.id === moduleId));
    assert.throws(() => studio.readEnabledModule({ moduleId }), /OFF/);
    await assert.rejects(runAutomation(studio, 'add_preset_pack', { projectId: project.id, packId: 'emotion_mega', sourceRevision: project.revision }), /OFF/);
    const brief = buildDesignBrief(project, store.settings, store.list<GuideModule>('modules'));
    assert.ok(!brief.availableModules.some(m => m.id === moduleId));
    const disabledEntry = brief.disabledModules.find(m => m.id === moduleId);
    assert.ok(disabledEntry, 'OFF module metadata should be exposed in disabledModules for user recommendation');
    assert.equal('content' in disabledEntry, false);
    assert.ok(!JSON.stringify(brief).includes('emotion_mega'), 'OFF module content must never leak into brief');
    assert.ok(!brief.instructions.includes('그라데이션'));

    const edited = { ...mod, enabled: true, content: `${mod.content}\n사용자 메모` };
    store.put('modules', edited);
    assert.ok(studio.listEnabledModules().some(m => m.id === moduleId));
    assert.equal(studio.readEnabledModule({ moduleId: mod.name }).content, edited.content);
    const enabledBrief = buildDesignBrief(project, store.settings, store.list<GuideModule>('modules'));
    assert.ok(enabledBrief.availableModules.some(m => m.id === moduleId));
    assert.ok(!enabledBrief.instructions.includes(edited.content), 'Content stays on-demand even when ON');
    store.close();
    store = new Store(dir, secret);
    assert.deepEqual(store.get('modules', moduleId), edited);
    store.put('modules', { ...edited, enabled: false });
    store.close();
    store = new Store(dir, secret);
    assert.equal(store.get<GuideModule>('modules', moduleId)!.enabled, false);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('adding blank packs preserves images and prompts, deduplicates inclusive packs, and rejects stale edits', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-blank-packs-'));
  const store = new Store(dir, randomBytes(32));
  try {
    const studio = new Studio(store, { startWorker: false });
    const mod = store.get<GuideModule>('modules', moduleId)!;
    store.put('modules', { ...mod, enabled: true });
    const p = studio.createProject({ name: 'Keep outputs', sheet: 'Keep identity', characterTags: 'brown eyes' });
    p.presets[0] = { ...p.presets[0]!, prompt: 'closed mouth', resultAssetId: 'existing-image-id', enabled: false };
    store.put('projects', p);
    const original = structuredClone(p);
    const beforeSettings = store.settings;
    const first = await runAutomation(studio, 'add_preset_pack', { projectId: p.id, packId: 'emotion_mega', sourceRevision: p.revision }) as ReturnType<Studio['addPresetPack']>;
    assert.equal(first.added, 16);
    assert.equal(first.skipped, 16);
    const expanded = studio.project(p.id);
    assert.deepEqual(expanded.presets.slice(0, 16), original.presets);
    for (const preset of expanded.presets.slice(16)) {
      for (const field of ['prompt', 'naturalLanguage', 'negativePrompt', 'interpretation', 'basePrompt'] as const) assert.equal(preset[field], '');
      assert.equal(preset.resultAssetId, null);
    }
    assert.equal(expanded.sheet, original.sheet);
    assert.equal(expanded.characterTags, original.characterTags);
    assert.deepEqual(store.settings, beforeSettings);
    assert.deepEqual(store.list('jobs'), []);
    assert.equal(store.listProjectSnapshots(p.id).length, 1);
    const snapshot = store.listProjectSnapshots(p.id)[0]!;
    const repeat = studio.addPresetPack({ projectId: p.id, packId: 'emotion_mega', sourceRevision: expanded.revision });
    assert.equal(repeat.added, 0);
    assert.equal(repeat.sourceRevision, expanded.revision);
    assert.deepEqual(studio.project(p.id), expanded);
    assert.equal(store.listProjectSnapshots(p.id).length, 1);
    assert.throws(() => studio.addPresetPack({ projectId: p.id, packId: 'action_basic', sourceRevision: p.revision }), /최신/);
    assert.throws(() => studio.addPresetPack({ projectId: p.id, packId: 'unknown', sourceRevision: expanded.revision }), /알 수 없는/);
    studio.addPresetPack({ projectId: p.id, packId: 'emotion_basic_gradient', sourceRevision: expanded.revision });
    assert.ok(studio.project(p.id).presets.some(slot => slot.key === 'neutral_medium'));
    assert.ok(studio.project(p.id).presets.some(slot => slot.key === 'neutral'), 'Existing ungraded slot is not renamed/deleted');
    studio.rollbackProject(p.id, { snapshotId: snapshot.id });
    assert.deepEqual(studio.project(p.id).presets.map(({ revision, ...preset }) => preset), original.presets.map(({ revision, ...preset }) => preset));
    assert.deepEqual(store.list('jobs'), []);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('catalog counts, inclusive packs, three intensity suffixes and framing guide match the reviewed conventions', () => {
  const counts: Record<string, number> = {
    emotion_basic: 16, emotion_basic_gradient: 48, emotion_mega: 32, emotion_mega_gradient: 96,
    action_basic: 14, action_basic_gradient: 42, action_mega: 16, action_mega_gradient: 48,
    nsfw_basic: 11, nsfw_mega: 61, nsfw_basic_gradient: 33, nsfw_mega_gradient: 183,
    nsfw_closeup_basic: 30, nsfw_closeup_mega: 50,
  };
  for (const pack of PRESET_CATALOG_PACKS) {
    const resolved = getPresetPack(pack.id)!;
    assert.equal(resolved.slots.length, counts[pack.id], pack.id);
    assert.equal(new Set(resolved.slots.map(slot => slot.key)).size, resolved.slots.length);
    for (const slot of resolved.slots) {
      assert.deepEqual(Object.keys(slot).sort(), ['key', 'label']);
      assert.match(slot.key, /^[a-z][a-z0-9_\-]{0,79}$/);
      if (pack.intensityLevels) assert.match(slot.key, /_(low|medium|high)$/);
    }
  }
  assert.equal(getPresetPack('unknown'), undefined);
  const basicAction = getPresetPack('action_basic')!.slots.map(slot => slot.key);
  const megaAction = getPresetPack('action_mega')!.slots.map(slot => slot.key);
  for (const key of ['chin_hold', 'choking_calm']) {
    assert.ok(!basicAction.includes(key));
    assert.ok(megaAction.includes(key));
  }
  for (const [basic, mega] of [['emotion_basic', 'emotion_mega'], ['nsfw_basic', 'nsfw_mega'], ['nsfw_closeup_basic', 'nsfw_closeup_mega']]) {
    const extended = new Set(getPresetPack(mega)!.slots.map(slot => slot.key));
    assert.ok(getPresetPack(basic)!.slots.every(slot => extended.has(slot.key)));
  }
  const guide = PRESET_CATALOG_MODULE.content;
  assert.ok(Buffer.byteLength(guide, 'utf8') < 50_000, 'Guide must fit the host response budget');
  assert.doesNotMatch(guide, /미노리|sourcePresetId|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  for (const concept of ['upper body', 'shoes', 'face close-up', 'lower body', 'detail close-up', 'characterTags', 'characterNaturalLanguage', 'basePrompt', 'detachCharacterDesign', '_medium']) assert.ok(guide.includes(concept));
});
