import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { BUILTIN_MODULE_VERSION, Store } from '../src/server/store.js';
import { buildDesignBrief, BUILTIN_ADVANCED_PROMPTING_MODULE_ID, BUILTIN_EMERGENCY_CHECKLIST_MODULE_ID, BUILTIN_WORKFLOW_MODULE_ID, DEFAULT_GUIDE_MODULES, DESIGN_WORKFLOW } from '../src/server/design-workflow.js';
import { Studio } from '../src/server/studio.js';
import { isNewerVersion, normalizeGithubRepo } from '../src/server/updater.js';
import { buildCompactBriefForAgent, buildDynamicChatContextNote } from '../src/server/llm-tools.js';
import { inspectPromptPlan } from '../src/server/prompt-policy.js';
import { mechanicalPlan } from './helpers.js';
import sharp from 'sharp';
import type { GuideModule, Job } from '../src/shared/types.js';

test('default guide modules seed, edit, toggle, and flow into get_design_brief', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-modules-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const project = studio.createProject({ name: '테스트 캐릭터', sheet: '검은 머리, 차분한 성격' });

    const seeded = store.list<GuideModule>('modules');
    assert.equal(seeded.length, DEFAULT_GUIDE_MODULES.length);
    assert.ok(seeded.some(m => m.id === BUILTIN_WORKFLOW_MODULE_ID && m.builtin && m.enabled));

    // Edit built-in workflow module
    const wf = store.get<GuideModule>('modules', BUILTIN_WORKFLOW_MODULE_ID)!;
    store.put<GuideModule>('modules', { ...wf, content: 'CUSTOM_WORKFLOW_RULE' });

    // Add enabled custom lorebook module + disabled module
    const ts = new Date().toISOString();
    store.put<GuideModule>('modules', {
      id: 'custom-pose-guide',
      name: '구도·태그 가이드',
      description: '특수 구도 태그 조합',
      content: 'Use specific_tag_a, specific_tag_b for pose X.',
      enabled: true,
      builtin: false,
      createdAt: ts,
      updatedAt: ts,
    });
    store.put<GuideModule>('modules', {
      id: 'custom-disabled',
      name: '비활성 모듈',
      description: '',
      content: 'SHOULD_NOT_APPEAR',
      enabled: false,
      builtin: false,
      createdAt: ts,
      updatedAt: ts,
    });

    const brief = buildDesignBrief(project, store.settings, store.list<GuideModule>('modules'));
    assert.ok(brief.instructions.startsWith('CUSTOM_WORKFLOW_RULE'));
    assert.ok(brief.instructions.includes('read_module'));
    // On-demand: availableModules exposes ONLY enabled modules' id/name/description without preloading content
    const listedMod = brief.availableModules.find(m => m.id === 'custom-pose-guide');
    assert.ok(listedMod);
    assert.equal('content' in listedMod, false);
    assert.ok(!brief.availableModules.some(m => m.id === 'custom-disabled'));
    // disabledModules exposes metadata ONLY (no content!) so AI can recommend enabling helpful OFF modules
    const offMod = brief.disabledModules.find(m => m.id === 'custom-disabled');
    assert.ok(offMod);
    assert.equal('content' in offMod, false);
    assert.equal(JSON.stringify(brief).includes('SHOULD_NOT_APPEAR'), false);
    assert.ok(brief.disabledModules.some(m => m.id === BUILTIN_ADVANCED_PROMPTING_MODULE_ID));
    assert.ok(brief.instructions.includes('disabledModules'));

    // list_modules / read_module allow ON modules (by id or name) and strictly block OFF modules
    const onList = studio.listEnabledModules();
    assert.ok(onList.some(m => m.id === 'custom-pose-guide'));
    assert.ok(!onList.some(m => m.id === 'custom-disabled'));
    const offList = studio.listDisabledModules();
    assert.ok(offList.some(m => m.id === 'custom-disabled'));
    assert.equal(JSON.stringify(offList).includes('SHOULD_NOT_APPEAR'), false);
    const readById = studio.readEnabledModule({ moduleId: 'custom-pose-guide' });
    assert.ok(readById.content.includes('specific_tag_a'));
    const readByName = studio.readEnabledModule({ moduleId: '구도·태그 가이드' });
    assert.equal(readByName.id, 'custom-pose-guide');
    assert.throws(() => studio.readEnabledModule({ moduleId: 'custom-disabled' }), /비활성화\(OFF\)/);
    assert.throws(() => studio.readEnabledModule({ moduleId: '비활성 모듈' }), /\[모듈\]/);

    // Resetting built-in restores DESIGN_WORKFLOW
    const def = DEFAULT_GUIDE_MODULES.find(m => m.id === BUILTIN_WORKFLOW_MODULE_ID)!;
    store.put<GuideModule>('modules', { ...def, createdAt: ts, updatedAt: ts });
    const resetBrief = buildDesignBrief(project, store.settings, store.list<GuideModule>('modules'));
    assert.ok(resetBrief.instructions.startsWith(DESIGN_WORKFLOW));

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('per-preset framing, free-budget resolution, user-only seed, and updater version checks', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-preset-cfg-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const project = studio.createProject({ name: '프리셋 개별 설정', sheet: '차분한 성인 여성' });

    // Lock seed on first preset via user-only setPresetSeed
    studio.setPresetSeed({ projectId: project.id, presetKey: 'neutral', seed: 777777 });

    const current = studio.project(project.id);
    const plan = mechanicalPlan(current, store.settings);
    plan.presets[0] = { ...plan.presets[0]!, framing: 'from above, close-up', width: 1216, height: 832 };
    plan.presets[1] = { ...plan.presets[1]!, framing: 'full body, dutch angle', width: 1024, height: 1024 };

    // Reject AI attempting to inject seed into apply_character_plan
    assert.throws(() => studio.saveAgentPlan({ ...plan, presets: plan.presets.map((p, i) => i === 0 ? { ...p, seed: 123 } : p) }));

    // Reject AI attempting paid/oversized resolution (> 1024*1024) when allowAnlas is false
    const oversized = structuredClone(plan);
    oversized.presets[0] = { ...oversized.presets[0]!, width: 1024, height: 1536 };
    assert.throws(() => studio.saveAgentPlan(oversized), /무료 할당량 범위/);

    // Valid plan saves custom framing & dimensions while preserving user seed
    const saved = studio.saveAgentPlan(plan);
    assert.equal(saved.presets[0]!.seed, 777777);
    assert.equal(saved.presets[0]!.width, 1216);
    assert.equal(saved.presets[0]!.height, 832);
    assert.equal(saved.presets[0]!.framing, 'from above, close-up');

    // When allowAnlas is enabled in settings, > 1MP resolutions (e.g. 1024x1536) are permitted
    studio.saveSettings({ allowAnlas: true });
    const highResPlan = mechanicalPlan(studio.project(project.id), store.settings);
    highResPlan.presets[0] = { ...highResPlan.presets[0]!, framing: 'from above, close-up', width: 1216, height: 832 };
    highResPlan.presets[1] = { ...highResPlan.presets[1]!, framing: 'full body, dutch angle', width: 1024, height: 1536 };
    const savedHighRes = studio.saveAgentPlan(highResPlan);
    assert.equal(savedHighRes.presets[1]!.width, 1024);
    assert.equal(savedHighRes.presets[1]!.height, 1536);

    studio.enqueue({ projectIds: [savedHighRes.id], presetIds: [savedHighRes.presets[0]!.id, savedHighRes.presets[1]!.id] });
    const jobs = store.list<Job>('jobs');
    assert.equal(jobs[0]!.seed, 777777);
    assert.equal(jobs[0]!.settings.width, 1216);
    assert.equal(jobs[0]!.settings.height, 832);
    assert.match(jobs[0]!.prompt, /from above, close-up/);
    assert.equal(jobs[1]!.settings.width, 1024);
    assert.equal(jobs[1]!.settings.height, 1536);
    assert.match(jobs[1]!.prompt, /full body, dutch angle/);

    assert.equal(normalizeGithubRepo('https://github.com/example/nai-studio.git'), 'example/nai-studio');
    assert.equal(isNewerVersion('0.3.0', 'v0.3.1'), true);
    assert.equal(isNewerVersion('0.3.0', '0.3.0'), false);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('style presets store and restore generation settings together with style prompts', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-style-gen-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });

    store.put('styles', {
      id: 'style-v5-bundle',
      name: 'V5 통합 프리셋',
      stylePrompt: 'artist:example',
      qualityPrompt: 'best quality',
      suffixPrompt: 'soft lighting',
      negativePrompt: 'blurry',
      generation: {
        model: 'v5-full',
        framing: 'cowboy_shot',
        background: 'transparent',
        width: 832,
        height: 1216,
        steps: 24,
        guidance: 4.5,
        sampler: 'k_euler_ancestral',
        addQualityTags: true,
      },
    });

    const applied = studio.applyStyle('style-v5-bundle');
    assert.equal(applied.stylePrompt, 'artist:example');
    assert.equal(applied.qualityPrompt, 'best quality');
    assert.equal(applied.model, 'v5-full');
    assert.equal(applied.framing, 'cowboy_shot');
    assert.equal(applied.background, 'transparent');
    assert.equal(applied.steps, 24);
    assert.equal(applied.guidance, 4.5);
    assert.equal(applied.addQualityTags, true);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('queue clear supports single job, project scope, folder scope, all scope, and folder+projects delete', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-queue-clear-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const f1 = studio.createFolder({ name: '폴더 A' });
    const f2 = studio.createFolder({ name: '폴더 B' });
    const p1 = studio.createProject({ name: '캐릭터 1', folderId: f1.id, characterTags: '1girl' });
    const p2 = studio.createProject({ name: '캐릭터 2', folderId: f1.id, characterTags: '1girl' });
    const p3 = studio.createProject({ name: '캐릭터 3', folderId: f2.id, characterTags: '1girl' });

    for (const p of [p1, p2, p3]) {
      studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'smile' });
      studio.updatePreset(p.id, p.presets[1]!.id, { prompt: 'sad' });
    }
    studio.enqueue({ projectIds: [p1.id, p2.id, p3.id], presetIds: [p1, p2, p3].flatMap(p => [p.presets[0]!.id, p.presets[1]!.id]) });
    assert.equal(store.list<Job>('jobs').length, 6);

    // Delete single job
    const firstJob = store.list<Job>('jobs')[0]!;
    studio.deleteJob(firstJob.id);
    assert.equal(store.list<Job>('jobs').length, 5);

    // Clear by project (p1 had 1 remaining job)
    const clearedProj = studio.clearJobs({ scope: 'project', projectId: p1.id });
    assert.equal(clearedProj.deleted, 1);
    assert.equal(store.list<Job>('jobs').length, 4);

    // Clear by folder f1 (clears p2's 2 jobs, leaving p3's 2 jobs)
    const clearedFolder = studio.clearJobs({ scope: 'folder', folderId: f1.id });
    assert.equal(clearedFolder.deleted, 2);
    assert.equal(store.list<Job>('jobs').length, 2);

    // Clear all
    const clearedAll = studio.clearJobs({ scope: 'all' });
    assert.equal(clearedAll.deleted, 2);
    assert.equal(store.list<Job>('jobs').length, 0);

    // Delete folder f1 together with its projects (p1, p2)
    const delRes = studio.deleteFolder(f1.id, true);
    assert.equal(delRes.deletedProjects, 2);
    assert.equal(store.list('projects').length, 1);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('studio allows V5 precise references (including outfit and strength up to 5) and guards V4.5 bounds', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-v5-ref-'));
  try {
    const store = new Store(dir, randomBytes(32));
    let capturedRefs: unknown[] = [];
    const png = await sharp({ create: { width: 32, height: 32, channels: 3, background: '#f5a' } }).png().toBuffer();
    const studio = new Studio(store, {
      startWorker: false,
      subscription: async () => ({ active: true, tier: 3, quota: 100, unavailable: false, anlas: 500 }),
      generate: async req => { capturedRefs = req.references; return { buffer: png, mime: 'image/png' }; },
    });
    store.addAccount('Opus', 'test-token-1234567890');
    const p = studio.createProject({ name: '의상 테스트', characterTags: '1girl, pink hair' });
    studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'smile' });
    const refAsset = await studio.saveAsset(p.id, null, png, 'reference', 'outfit.png', false);
    studio.updateProject(p.id, {
      references: [
        { assetId: refAsset.id, enabled: true, strength: 2.5, fidelity: 1, mode: 'outfit' },
        { assetId: refAsset.id, enabled: true, strength: 1.5, fidelity: 1, mode: 'character', preferSameOutfit: true },
      ],
    });

    // V4.5 rejects outfit mode / strength > 1
    studio.saveSettings({ ...store.settings, model: 'v4.5-full', allowAnlas: true });
    assert.throws(() => studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /의상\(Outfit\)/);

    // V5 requires allowAnlas for references, then succeeds and forwards preferSameOutfit + outfit
    studio.saveSettings({ ...store.settings, model: 'v5-full', allowAnlas: false });
    assert.throws(() => studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /Anlas/);

    // Explicit confirmReferenceAnlas allows reference generation even while global allowAnlas stays false
    const res = studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id], confirmReferenceAnlas: true });
    assert.equal(res.queued, 1);
    await studio.tick();
    assert.equal(capturedRefs.length, 2);
    assert.equal((capturedRefs[0] as { mode: string; strength: number }).mode, 'outfit');
    assert.equal((capturedRefs[0] as { mode: string; strength: number }).strength, 2.5);
    assert.equal((capturedRefs[1] as { preferSameOutfit?: boolean }).preferSameOutfit, true);

    // Right-click addReferencesFromAssets clones preset image (including from another character!) into standalone reference asset
    const genAsset = await studio.saveAsset(p.id, p.presets[1]!.id, png, 'generated', 'happy.png', true);
    const added = await studio.addReferencesFromAssets(p.id, { assetIds: [genAsset.id] });
    assert.equal(added.added, 1);
    assert.equal(added.project.references.length, 3);
    assert.notEqual(added.project.references[2]!.assetId, genAsset.id);

    const other = studio.createProject({ name: '다른 캐릭터', characterTags: '1girl, black hair' });
    const crossAdded = await studio.addReferencesFromAssets(other.id, { assetIds: [genAsset.id], mode: 'outfit' });
    assert.equal(crossAdded.added, 1);
    assert.equal(crossAdded.project.references[0]!.mode, 'outfit');
    assert.equal(store.get<{ id: string }>('assets', crossAdded.project.references[0]!.assetId)?.id, crossAdded.project.references[0]!.assetId);

    // AI style edit permission box (allowAiStyleEdit) guards updateStylePromptsByAgent
    assert.throws(() => studio.updateStylePromptsByAgent({ stylePrompt: 'hijack' }), /잠겨 있습니다/);
    studio.saveSettings({ ...store.settings, allowAiStyleEdit: true, cfgRescale: 0.25 });
    const updatedStyle = studio.updateStylePromptsByAgent({
      stylePrompt: 'artist:pastel, soft shading',
      qualityPrompt: 'best quality',
      savePresetName: 'AI 추천 파스텔 화풍',
    });
    assert.equal(updatedStyle.settings.stylePrompt, 'artist:pastel, soft shading');
    assert.equal(updatedStyle.savedPreset?.name, 'AI 추천 파스텔 화풍');
    assert.equal(updatedStyle.savedPreset?.generation?.cfgRescale, 0.25);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('per-character and per-folder style presets respect overwrite flag, and rollback works for preset, character, and folder', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-style-rollback-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    const styleA = store.put('styles', {
      id: 'style-a', name: '개별 파스텔', stylePrompt: 'artist:alpha', qualityPrompt: 'best quality', suffixPrompt: '', negativePrompt: 'ugly',
      generation: { model: 'v5-full', width: 832, height: 1216, steps: 28, guidance: 5, cfgRescale: 0.2, sampler: 'k_euler_ancestral' },
    });
    const styleB = store.put('styles', {
      id: 'style-b', name: '폴더 수채화', stylePrompt: 'artist:beta', qualityPrompt: 'amazing quality', suffixPrompt: '', negativePrompt: 'blurry',
      generation: { model: 'v4.5-full', width: 1024, height: 1024, steps: 24, guidance: 6, cfgRescale: 0, sampler: 'k_euler_ancestral' },
    });

    const folder = studio.createFolder({ name: '화풍 테스트 폴더' });
    const p1 = studio.createProject({ name: '캐릭터 1', folderId: folder.id, sheet: '원본 시트 1', characterTags: '1girl, blue eyes' });
    const p2 = studio.createProject({ name: '캐릭터 2', folderId: folder.id, sheet: '원본 시트 2', characterTags: '1girl, red eyes' });

    // Assign styleA to p1 individually
    studio.updateProject(p1.id, { stylePresetId: styleA.id });
    assert.equal(studio.resolveProjectSettings(studio.project(p1.id)).stylePrompt, 'artist:alpha');

    // Folder style without overwrite skips p1 (already has styleA) and applies styleB to p2 only
    const firstApply = studio.applyFolderStyle(folder.id, { stylePresetId: styleB.id, overwriteExisting: false });
    assert.equal(firstApply.updated, 1);
    assert.equal(firstApply.skipped, 1);
    assert.equal(studio.project(p1.id).stylePresetId, styleA.id);
    assert.equal(studio.project(p2.id).stylePresetId, styleB.id);

    // Enqueue uses each character's own resolved style preset
    studio.updatePreset(p1.id, studio.project(p1.id).presets[0]!.id, { prompt: 'calm smile' });
    studio.updatePreset(p2.id, studio.project(p2.id).presets[0]!.id, { prompt: 'bright smile' });
    studio.enqueue({ projectIds: [p1.id, p2.id], presetIds: [studio.project(p1.id).presets[0]!.id, studio.project(p2.id).presets[0]!.id] });
    const jobs = store.list<Job>('jobs');
    assert.ok(jobs.find(j => j.projectId === p1.id)!.prompt.includes('artist:alpha'));
    assert.ok(jobs.find(j => j.projectId === p2.id)!.prompt.includes('artist:beta'));

    // Folder style WITH overwrite overwrites p1 as well
    const secondApply = studio.applyFolderStyle(folder.id, { stylePresetId: styleB.id, overwriteExisting: true });
    assert.equal(secondApply.updated, 1);
    assert.equal(studio.project(p1.id).stylePresetId, styleB.id);

    // Simulate AI plans mutating p1 and p2 (which saves automatic ai-plan snapshots!)
    const curP1 = studio.project(p1.id);
    const curP2 = studio.project(p2.id);
    const beforeP1Tags = curP1.characterTags;
    const beforeP2Tags = curP2.characterTags;
    const plan1 = mechanicalPlan(curP1, studio.resolveProjectSettings(curP1));
    plan1.design.identity.hair.tags = 'green hair';
    plan1.presets[0] = { ...plan1.presets[0]!, prompt: 'ai messed up neutral' };
    plan1.presets[1] = { ...plan1.presets[1]!, prompt: 'ai messed up happy' };
    studio.saveAgentPlan(plan1);

    const plan2 = mechanicalPlan(curP2, studio.resolveProjectSettings(curP2));
    plan2.design.identity.hair.tags = 'yellow hair';
    studio.saveAgentPlan(plan2);

    assert.ok(studio.project(p1.id).characterTags.includes('green hair'));
    assert.equal(studio.project(p1.id).presets[0]!.prompt, 'ai messed up neutral');

    // 1) Preset-only rollback on p1 restores ONLY preset[0] (neutral) while keeping happy & characterTags
    const aiSnap1 = studio.listProjectSnapshots(p1.id).find(s => s.source === 'ai-plan')!;
    studio.rollbackProject(p1.id, { snapshotId: aiSnap1.id, presetKey: curP1.presets[0]!.key });
    assert.equal(studio.project(p1.id).presets[0]!.prompt, 'calm smile');
    assert.equal(studio.project(p1.id).presets[1]!.prompt, 'ai messed up happy');
    assert.ok(studio.project(p1.id).characterTags.includes('green hair'));

    // 2) Folder-wide last-AI rollback restores BOTH p1 and p2 back to pre-AI state!
    const summary = studio.listFolderRollbackSummary(folder.id);
    assert.equal(summary.lastAiEligible.length, 2);
    const rolledFolder = studio.rollbackFolder(folder.id, { mode: 'last-ai' });
    assert.equal(rolledFolder.restored, 2);
    assert.equal(studio.project(p1.id).characterTags, beforeP1Tags);
    assert.equal(studio.project(p2.id).characterTags, beforeP2Tags);

    // 3) Undo the rollback via the auto-created pre-rollback batch snapshot!
    const undone = studio.rollbackFolder(folder.id, { mode: 'batch', batchId: rolledFolder.backupBatchId });
    assert.equal(undone.restored, 2);
    assert.ok(studio.project(p2.id).characterTags.includes('yellow hair'));

    // 4) Bulk preset deletion (selected & all) saves a rollback snapshot so deleted presets can be restored
    const p1BeforeDel = studio.project(p1.id);
    const delSelected = studio.deletePresets(p1.id, { presetIds: [p1BeforeDel.presets[0]!.id, p1BeforeDel.presets[1]!.id] });
    assert.equal(delSelected.deleted, 2);
    assert.equal(studio.project(p1.id).presets.length, p1BeforeDel.presets.length - 2);
    const delAll = studio.deletePresets(p1.id, { all: true });
    assert.equal(delAll.deleted, p1BeforeDel.presets.length - 2);
    assert.equal(studio.project(p1.id).presets.length, 0);
    const preDelSnap = studio.listProjectSnapshots(p1.id)[0]!;
    studio.rollbackProject(p1.id, { snapshotId: preDelSnap.id });
    assert.equal(studio.project(p1.id).presets.length, p1BeforeDel.presets.length - 2);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Store auto-upgrades unmodified legacy built-in workflow module while preserving user-edited content', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-mod-sync-'));
  const key = randomBytes(32);
  try {
    // 1. Seed a realistic legacy v1 unmodified built-in module (no builtinVersion / userEdited)
    let store = new Store(dir, key);
    const wf = store.get<GuideModule>('modules', BUILTIN_WORKFLOW_MODULE_ID)!;
    store.put<GuideModule>('modules', {
      id: wf.id,
      name: wf.name,
      description: wf.description,
      content: 'For character design requests, design a coherent character, old v1 workflow text without multi-character guidance.\nA schema pass proves neither correct tag meaning nor creative quality.',
      enabled: true,
      builtin: true,
      createdAt: wf.createdAt,
      updatedAt: wf.updatedAt,
    });
    store.close();

    // Reopening Store must auto-upgrade the unmodified built-in module to current DESIGN_WORKFLOW
    store = new Store(dir, key);
    const upgraded = store.get<GuideModule>('modules', BUILTIN_WORKFLOW_MODULE_ID)!;
    assert.equal(upgraded.content, DESIGN_WORKFLOW);
    assert.equal(upgraded.builtinVersion, BUILTIN_MODULE_VERSION);
    assert.equal(upgraded.userEdited, false);

    // 2. Legacy custom-edited v1 module (no userEdited flag, but custom content) must be preserved
    store.put<GuideModule>('modules', {
      id: wf.id,
      name: wf.name,
      description: wf.description,
      content: 'USER_LEGACY_V1_CUSTOM_WORKFLOW',
      enabled: true,
      builtin: true,
      createdAt: wf.createdAt,
      updatedAt: wf.updatedAt,
    });
    store.close();

    store = new Store(dir, key);
    const legacyCustom = store.get<GuideModule>('modules', BUILTIN_WORKFLOW_MODULE_ID)!;
    assert.equal(legacyCustom.content, 'USER_LEGACY_V1_CUSTOM_WORKFLOW');
    assert.equal(legacyCustom.userEdited, true);

    // 3. Explicit userEdited built-in module must NEVER be overwritten on subsequent startups
    store.put<GuideModule>('modules', {
      ...legacyCustom,
      content: 'USER_CUSTOM_WORKFLOW_OVERRIDE',
      userEdited: true,
      builtinVersion: 1,
    });
    store.close();

    store = new Store(dir, key);
    const preserved = store.get<GuideModule>('modules', BUILTIN_WORKFLOW_MODULE_ID)!;
    assert.equal(preserved.content, 'USER_CUSTOM_WORKFLOW_OVERRIDE');
    assert.equal(preserved.userEdited, true);

    // 4. Unmodified v4 advanced prompting module auto-upgrades to v5 with Clothing Physics & Exposure Mechanics while preserving enabled state
    const adv = store.get<GuideModule>('modules', BUILTIN_ADVANCED_PROMPTING_MODULE_ID)!;
    store.put<GuideModule>('modules', {
      ...adv,
      content: 'OLD_V4_ADVANCED_CONTENT',
      enabled: true,
      userEdited: false,
      builtinVersion: 4,
    });
    store.close();

    store = new Store(dir, key);
    const upgradedAdv = store.get<GuideModule>('modules', BUILTIN_ADVANCED_PROMPTING_MODULE_ID)!;
    assert.equal(upgradedAdv.enabled, true);
    assert.equal(upgradedAdv.builtinVersion, BUILTIN_MODULE_VERSION);
    assert.equal(upgradedAdv.userEdited, false);
    assert.ok(upgradedAdv.content.includes('Clothing Physics & Exposure Mechanics'));
    assert.ok(upgradedAdv.content.includes('pants around ankles'));
    assert.ok(upgradedAdv.content.includes('shirt partially removed'));

    // 5. Built-in emergency checklist module seeds enabled by default with 500-char negative cap & tool audit rules
    const emergency = store.get<GuideModule>('modules', BUILTIN_EMERGENCY_CHECKLIST_MODULE_ID)!;
    assert.ok(emergency);
    assert.equal(emergency.name, '주인님이 열받았을 때 체크리스트');
    assert.equal(emergency.enabled, true);
    assert.equal(emergency.builtin, true);
    assert.ok(emergency.content.includes('500 characters') || emergency.content.includes('500자'));
    assert.ok(emergency.content.includes('preview_compiled_prompts'));
    assert.ok(emergency.content.includes('lookup_prompt_tags'));
    assert.ok(emergency.content.includes('disabledModules'));
    assert.ok(emergency.content.includes('builtin-advanced-nai-prompting'));
    assert.ok(emergency.content.includes('activeStylePrompts'));
    assert.ok(emergency.content.includes('pixel art'));
    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('read-only active style prompts propagate from character/folder style presets into briefs, chat context, and inspectPromptPlan', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-style-readonly-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    studio.saveSettings({
      allowAiStyleEdit: false,
      stylePrompt: 'artist:default_anime',
      qualityPrompt: 'best quality',
      suffixPrompt: '',
      negativePrompt: 'blurry',
    });
    const pixelStyle = store.put('styles', {
      id: 'style-pixel-16bit',
      name: '16비트 픽셀 화풍',
      stylePrompt: 'pixel art, 16-bit, dot art',
      qualityPrompt: 'crisp pixel grid',
      suffixPrompt: 'retro palette',
      negativePrompt: 'blurry, jpeg artifacts',
    });
    const folder = studio.createFolder({ name: '도트 게임 폴더' });
    const project = studio.createProject({ name: '도트 용사', sheet: '짧은 은발, 용사', folderId: folder.id, includeDefaultPresets: true });
    studio.applyFolderStyle(folder.id, { stylePresetId: pixelStyle.id });
    const refreshed = studio.project(project.id);

    // 1. Compact brief for built-in single/folder agent sees character's resolved pixel art style as read-only + OFF modules metadata
    const compact = buildCompactBriefForAgent(studio, refreshed);
    assert.equal(compact.compactBrief.activeStylePrompts.readOnly, true);
    assert.equal(compact.compactBrief.activeStylePrompts.presetName, '16비트 픽셀 화풍');
    assert.equal(compact.compactBrief.activeStylePrompts.stylePrompt, 'pixel art, 16-bit, dot art');
    assert.equal(compact.compactBrief.settingsSummary.stylePrompt, 'pixel art, 16-bit, dot art');
    assert.ok(compact.compactBrief.disabledModules?.some(m => m.id === BUILTIN_ADVANCED_PROMPTING_MODULE_ID));
    assert.ok(compact.systemPrompt.includes('Active Style Prompts (READ-ONLY)'));

    // 2. Dynamic chat context note resolves selected character's pixel art preset (and folder preset when no character selected)
    const charCtx = buildDynamicChatContextNote(studio, { folderId: folder.id, projectId: refreshed.id });
    assert.match(charCtx, /캐릭터 화풍: 16비트 픽셀 화풍/u);
    assert.match(charCtx, /pixel art, 16-bit, dot art/u);
    const folderCtx = buildDynamicChatContextNote(studio, { folderId: folder.id });
    assert.match(folderCtx, /폴더 화풍: 16비트 픽셀 화풍/u);
    assert.match(folderCtx, /pixel art, 16-bit, dot art/u);

    // 3. inspectPromptPlan flags character/preset negatives that contradict the active pixel art style
    const resolvedSettings = studio.resolveProjectSettings(refreshed);
    const plan = mechanicalPlan(refreshed, resolvedSettings);
    plan.negativeTags = 'pixelated, glasses';
    plan.presets[0] = { ...plan.presets[0]!, negativePrompt: 'pixel art' };
    const issues = inspectPromptPlan(plan, resolvedSettings);
    assert.ok(issues.some(i => i.field === 'negativeTags' && i.severity === 'review' && /pixelated/i.test(i.message)));
    assert.ok(issues.some(i => i.field.endsWith('.negativePrompt') && i.severity === 'review' && /pixel art/i.test(i.message)));

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
