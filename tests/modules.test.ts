import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../src/server/store.js';
import { buildDesignBrief, BUILTIN_WORKFLOW_MODULE_ID, DEFAULT_GUIDE_MODULES, DESIGN_WORKFLOW } from '../src/server/design-workflow.js';
import { Studio } from '../src/server/studio.js';
import { isNewerVersion, normalizeGithubRepo } from '../src/server/updater.js';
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
    assert.ok(brief.instructions.includes('guideModules'));
    assert.ok(brief.guideModules.some(m => m.id === 'custom-pose-guide' && m.content.includes('specific_tag_a')));
    assert.ok(!brief.guideModules.some(m => m.id === 'custom-disabled'));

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

    // Right-click addReferencesFromAssets clones preset image into standalone reference asset
    const genAsset = await studio.saveAsset(p.id, p.presets[1]!.id, png, 'generated', 'happy.png', true);
    const added = await studio.addReferencesFromAssets(p.id, { assetIds: [genAsset.id] });
    assert.equal(added.added, 1);
    assert.equal(added.project.references.length, 3);
    assert.notEqual(added.project.references[2]!.assetId, genAsset.id);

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
