import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.js';
import { Studio, composePrompt } from '../src/server/studio.js';
import { buildPayload } from '../src/server/novelai.js';
import { buildDesignBrief } from '../src/server/design-workflow.js';
import { compileCharacterTags, designSourceFingerprint, designStatus, IDENTITY_PARTS, promptContextFingerprint, sourceSheetHash } from '../src/server/design.js';
import type { Job } from '../src/shared/types.js';
import sharp from 'sharp';
import { mechanicalPlan } from './helpers.js';

async function harness(t: TestContext) {
  const parent = path.resolve(tmpdir());
  const dir = await mkdtemp(path.join(parent, 'nai-design-test-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false,
    generate: async () => { throw new Error('No provider call is allowed in design tests'); },
    subscription: async () => { throw new Error('No subscription call is allowed in design tests'); },
  });
  t.after(async () => {
    await studio.close(); store.close();
    const relative = path.relative(parent, path.resolve(dir));
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
    assert.ok(path.basename(dir).startsWith('nai-design-test-'));
    await rm(dir, { recursive: true, force: true });
  });
  return { studio, store };
}

test('a new sheet creates named emotion slots, not generic finished expressions', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '과묵한 장교', sheet: '감정을 잘 드러내지 않는 장교.' });
  assert.equal(p.presets.length, 16);
  assert.ok(p.presets.every(preset => preset.key && preset.label));
  assert.ok(p.presets.every(preset => preset.prompt === ''), 'Uninterpreted sheets must not receive ready-to-generate generic prompts');
});

test('generation rejects an unread sheet with no character design tags before creating jobs', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '감정을 잘 드러내지 않는다.' });
  studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'closed mouth' });
  assert.throws(() => studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /외형/);
  assert.equal(store.list('jobs').length, 0);
});

test('generation rejects an empty selected expression even when manual appearance exists', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', characterTags: 'short hair, military uniform' });
  studio.updatePreset(p.id, p.presets[0]!.id, { prompt: '' });
  assert.throws(() => studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /프리셋|감정/);
  assert.equal(store.list('jobs').length, 0);
});

test('a legacy one-emotion tag patch cannot be accepted as a complete AI design', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '감정을 잘 드러내지 않는 장교.' });
  assert.throws(() => studio.saveAgentPlan({ projectId: p.id, characterTags: 'short hair, military uniform', presets: [{ key: 'happy', label: '기쁨', prompt: 'smile' }] }));
  assert.deepEqual(studio.project(p.id), p);
});

test('a complete design compiles identity tags in stable order and keeps user style and images', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '짧은 머리의 과묵한 장교.', negativeTags: 'hat' });
  p.presets[0]!.resultAssetId = 'existing-user-selected-image';
  p.presets[1]!.suppressed = true;
  store.put('projects', p);
  studio.saveSettings({ stylePrompt: '1.2::user style::,  preserved spaces', qualityPrompt: 'user quality' });
  const settings = store.settings;
  const plan = mechanicalPlan(p, store.settings);
  const result = studio.saveAgentPlan(plan);
  assert.deepEqual(store.settings, settings);
  assert.equal(result.negativeTags, 'hat');
  assert.equal(result.characterTags, IDENTITY_PARTS.map(key => plan.design.identity[key].tags).filter(Boolean).join(', '));
  assert.equal(result.characterTags, compileCharacterTags(plan.design));
  assert.deepEqual(result.design?.sourceFacts, plan.design.sourceFacts);
  assert.deepEqual(result.design?.inferences, plan.design.inferences);
  assert.equal(result.design?.sourceSheetHash, sourceSheetHash(p.sheet));
  assert.equal(result.design?.version, 1);
  assert.equal(result.presets[0]!.resultAssetId, 'existing-user-selected-image');
  assert.equal(result.presets[1]!.suppressed, true);
  assert.equal(result.presets.length, p.presets.length);
  assert.ok(result.presets.every(preset => preset.interpretation));
  assert.equal(designStatus(result), 'ready');
});

test('partial emotion plans and disabling unwanted slots are allowed', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  const plan = mechanicalPlan(p);
  const partialSaved = studio.saveAgentPlan({ ...plan, presets: plan.presets.slice(0, 1) });
  assert.equal(partialSaved.presets[0]!.prompt, plan.presets[0]!.prompt);
  assert.equal(designStatus(partialSaved, undefined, [partialSaved.presets[0]!.id]), 'ready');
  const nextPlan = mechanicalPlan(partialSaved);
  const { design: _omittedDesign, ...presetOnlyPlan } = nextPlan;
  const disabledSaved = studio.saveAgentPlan({
    ...presetOnlyPlan,
    presets: [{ ...nextPlan.presets[0]!, enabled: false }],
  });
  assert.equal(disabledSaved.presets[0]!.enabled, false);
  assert.equal(disabledSaved.characterTags, partialSaved.characterTags);
});

test('slim design prose and interpretation are optional, presetDefaults inherit cleanly, and style overrides remain blocked', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  const plan = mechanicalPlan(p);
  const injected = { ...plan, design: { ...plan.design, identity: { ...plan.design.identity, outfit: { description: '군복', tags: 'military uniform, watercolor style' } } } };
  assert.throws(() => studio.saveAgentPlan(injected), /화풍/);
  assert.throws(() => studio.saveAgentPlan({ ...plan, characterTags: 'bypass design' }));
  assert.throws(() => studio.saveAgentPlan({ ...plan, presets: plan.presets.map((preset, index) => index === 0 ? { ...preset, prompt: '' } : preset) }));
  assert.throws(() => studio.saveAgentPlan({ ...plan, design: { identity: { body: { tags: '' } } } }));
  assert.deepEqual(studio.project(p.id), p);

  // Slim design (omitting non-NAI prose + interpretation) + presetDefaults succeeds and marks ready
  const slimSaved = studio.saveAgentPlan({
    projectId: p.id,
    sourceRevision: plan.sourceRevision,
    sourceFingerprint: plan.sourceFingerprint,
    targetModel: plan.targetModel,
    promptContextFingerprint: plan.promptContextFingerprint,
    design: { identity: { hair: { tags: 'short black hair' }, eyes: { tags: 'sharp brown eyes' }, outfit: { tags: 'military uniform' } } },
    presetDefaults: { framing: 'cowboy shot', negativePrompt: 'hat', width: 1024, height: 1024 },
    presets: p.presets.map((preset, i) => ({
      key: preset.key,
      label: preset.label,
      prompt: 'calm expression, looking at viewer',
      ...(i === 0 ? { framing: 'close-up', width: 832, height: 1216 } : {}),
    })),
  });
  assert.equal(designStatus(slimSaved), 'ready');
  assert.equal(slimSaved.presets[0]!.framing, 'close-up');
  assert.equal(slimSaved.presets[0]!.width, 832);
  assert.equal(slimSaved.presets[1]!.framing, 'cowboy shot');
  assert.equal(slimSaved.presets[1]!.width, 1024);
  assert.equal(slimSaved.presets[1]!.negativePrompt, 'hat');
  assert.equal(studio.enqueueAgent({ projectIds: [p.id], presetIds: [slimSaved.presets[0]!.id] }).queued, 1);
});

test('revision and fingerprint guards preserve edits made while an AI was designing', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  const stalePlan = mechanicalPlan(p);
  studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'faint smile', interpretation: '사용자가 직접 정한 작은 웃음.' });
  const manuallyEdited = studio.project(p.id);
  assert.equal(manuallyEdited.revision, p.revision, 'A preset edit should not invalidate unrelated queued presets');
  assert.notEqual(designSourceFingerprint(manuallyEdited), stalePlan.sourceFingerprint);
  assert.throws(() => studio.saveAgentPlan(stalePlan), /설계 중/);
  assert.deepEqual(studio.project(p.id), manuallyEdited);
  const beforeSheetEdit = mechanicalPlan(manuallyEdited);
  studio.updateProject(p.id, { sheet: '같은 장교가 긴 머리를 묶고 있다.' });
  const updatedSheet = studio.project(p.id);
  assert.throws(() => studio.saveAgentPlan(beforeSheetEdit), /설계 중/);
  assert.deepEqual(studio.project(p.id), updatedSheet);
});

test('manual generation remains available but AI generation requires a current complete design', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.', characterTags: 'short hair, military uniform' });
  studio.updatePreset(p.id, p.presets[0]!.id, { prompt: 'closed mouth' });
  assert.equal(designStatus(studio.project(p.id)), 'missing');
  assert.throws(() => studio.enqueueAgent({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }), /설계/);
  assert.equal(store.list('jobs').length, 0);
  assert.equal(studio.enqueue({ projectIds: [p.id], presetIds: [p.presets[0]!.id] }).queued, 1);
  const saved = studio.saveAgentPlan(mechanicalPlan(studio.project(p.id)));
  assert.equal(designStatus(saved), 'ready');
  assert.equal(studio.enqueueAgent({ projectIds: [p.id], presetIds: [p.presets[1]!.id] }).queued, 1);
});

test('changed sheets and newly added active emotions mark the stored design outdated', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  const designed = studio.saveAgentPlan(mechanicalPlan(p));
  studio.addPreset(p.id, { key: 'thinking', label: '생각', prompt: 'hand on chin' });
  const added = studio.project(p.id);
  assert.equal(designStatus(added), 'outdated');
  assert.throws(() => studio.enqueueAgent({ projectIds: [p.id] }), /해석하지 않은 감정/);
  const fresh = studio.saveAgentPlan(mechanicalPlan(added));
  assert.equal(fresh.presets.length, 17);
  assert.equal(designStatus(fresh), 'ready');
  studio.updateProject(p.id, { sheet: `${designed.sheet} 그러나 친한 사람에게는 표정이 풍부하다.` });
  assert.equal(designStatus(studio.project(p.id)), 'outdated');
  assert.throws(() => studio.enqueueAgent({ projectIds: [p.id] }), /시트가 바뀌었/);
});

test('fully specified designs need no invented inference or artificial prompt uniqueness', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '모든 외형과 표정은 사용자가 정했다.' });
  const plan = mechanicalPlan(p);
  plan.design.inferences = [];
  plan.design.identity.accessories = { description: '장신구를 착용하지 않는다.', tags: '' };
  // Equal expressions are allowed; mechanical validation must not masquerade as artistic judgment.
  assert.equal(new Set(plan.presets.map(preset => preset.prompt)).size, 1);
  const saved = studio.saveAgentPlan(plan);
  assert.equal(designStatus(saved), 'ready');
  assert.deepEqual(saved.design?.inferences, []);
  assert.ok(!saved.characterTags.endsWith(', '));
});

test('disabled slots may be omitted while additional complete emotions can be designed', async t => {
  const { studio } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '과묵하다.' });
  studio.updatePreset(p.id, p.presets[0]!.id, { enabled: false });
  const current = studio.project(p.id);
  const plan = mechanicalPlan(current);
  plan.presets.push({ key: 'thinking', label: '생각', prompt: 'looking aside, hand on chin', interpretation: '말을 아끼고 시선을 옆으로 돌리며 생각을 정리한다.' });
  const saved = studio.saveAgentPlan(plan);
  assert.equal(saved.presets.find(preset => preset.key === 'neutral')?.enabled, false);
  assert.equal(saved.presets.find(preset => preset.key === 'thinking')?.interpretation, plan.presets.at(-1)!.interpretation);
  assert.equal(designStatus(saved), 'ready');
});

test('character exclusions are optional, update locally, and cannot alter global negative style', async t => {
  const { studio, store } = await harness(t);
  const p = studio.createProject({ name: '장교', sheet: '안경이나 장신구를 착용하지 않는다.', negativeTags: 'hat' });
  studio.saveSettings({ negativePrompt: 'low quality,  user exact negative style' });
  const settings = store.settings;
  const plan = { ...mechanicalPlan(p, store.settings), negativeTags: 'glasses, earrings, necklace' };
  const saved = studio.saveAgentPlan(plan);
  assert.equal(saved.negativeTags, plan.negativeTags);
  assert.deepEqual(store.settings, settings);
  const preserved = studio.saveAgentPlan(mechanicalPlan(saved, store.settings));
  assert.equal(preserved.negativeTags, plan.negativeTags, 'Omitting exclusions must preserve current character exclusions');
  const forbidden = { ...mechanicalPlan(preserved, store.settings), negativeTags: 'glasses, low quality, watercolor style' };
  assert.throws(() => studio.saveAgentPlan(forbidden), /화풍/);
  assert.deepEqual(studio.project(p.id), preserved);
  assert.deepEqual(store.settings, settings);
});

test('a model or prompt-context change while planning rejects the stale plan without mutating the character', async t => {
  const { studio, store } = await harness(t);
  const project = studio.createProject({ name: '모델 전환', sheet: '차분한 성인 여성.' });
  const initial = mechanicalPlan(project, store.settings);
  studio.saveSettings({ model: 'v5-full' });
  assert.throws(() => studio.saveAgentPlan(initial), (error: unknown) => error instanceof Error && 'status' in error && error.status === 409);
  assert.deepEqual(studio.project(project.id), project);
  const afterModelSwitch = mechanicalPlan(project, store.settings);
  studio.saveSettings({ framing: 'cowboy_shot', stylePrompt: 'user changed this while the agent worked' });
  assert.throws(() => studio.saveAgentPlan(afterModelSwitch), /설계 중 모델 또는 생성 설정/);
  assert.deepEqual(studio.project(project.id), project);
  const current = mechanicalPlan(project, store.settings);
  const beforeOperationalChange = promptContextFingerprint(store.settings);
  studio.saveSettings({ delayMs: 3000, exportQuality: 70 });
  assert.equal(promptContextFingerprint(store.settings), beforeOperationalChange, 'Queue delay and export quality do not change prompt authorship');
  const saved = studio.saveAgentPlan(current);
  assert.equal(saved.design?.promptModel, 'v5-full');
  assert.equal(saved.design?.promptPolicyVersion, 1);
  assert.equal(store.list('jobs').length, 0);
});

test('V5 generation keeps tag and prose paragraphs separate, leaves user strings exact, and never inserts design explanations', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full', stylePrompt: '  0.8::artist:user::,  exact spacing', qualityPrompt: '  user quality  ', suffixPrompt: '  last user suffix  ', negativePrompt: '  user negatives  ' });
  const settings = store.settings;
  const project = studio.createProject({ name: '문장 조합', sheet: '차분한 성인 여성.', negativeTags: 'hat' });
  const plan = mechanicalPlan(project, settings);
  const saved = studio.saveAgentPlan(plan);
  const preset = saved.presets[0]!;
  const result = composePrompt(settings, saved, preset);
  assert.equal(result.prompt, `${settings.stylePrompt}, ${settings.qualityPrompt}, ${saved.characterTags}, ${preset.prompt}, upper body, white background\n\n${plan.design.naturalLanguage}\n\n${plan.presets[0]!.naturalLanguage}\n\n${settings.suffixPrompt}`);
  assert.equal(result.negativePrompt, `${settings.negativePrompt}, hat`);
  assert.ok(!result.prompt.includes(plan.design.concept));
  assert.ok(!result.prompt.includes(plan.presets[0]!.interpretation));
  assert.deepEqual(store.settings, settings);
});

test('V5 plans cannot automatically generate after a V4.5 switch, while manual generation excludes the separate prose', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full' });
  const project = studio.createProject({ name: '전환 후 수동 생성', sheet: '차분한 성인 여성.' });
  const saved = studio.saveAgentPlan(mechanicalPlan(project, store.settings));
  assert.equal(designStatus(saved, 'v5-full'), 'ready');
  studio.updatePreset(project.id, saved.presets[0]!.id, { naturalLanguage: '' });
  assert.equal(designStatus(studio.project(project.id), 'v5-full'), 'ready');
  studio.updatePreset(project.id, saved.presets[0]!.id, { naturalLanguage: saved.presets[0]!.naturalLanguage });
  studio.saveSettings({ model: 'v4.5-full' });
  assert.equal(designStatus(saved, 'v4.5-full'), 'outdated');
  assert.throws(() => studio.enqueueAgent({ projectIds: [project.id] }), /모델·프롬프트 작성 기준/);
  assert.equal(store.list('jobs').length, 0);
  studio.enqueue({ projectIds: [project.id], presetIds: [saved.presets[0]!.id] });
  const job = store.list<Job>('jobs')[0]!;
  assert.ok(job.prompt.includes(saved.characterTags));
  assert.ok(!job.prompt.includes(saved.characterNaturalLanguage!));
  assert.ok(!job.prompt.includes(saved.presets[0]!.naturalLanguage!));
});

test('a new tag-only plan clears old AI prose and legacy records require renewed automatic design', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full' });
  const project = studio.createProject({ name: '프롬프트 이관', sheet: '차분한 성인 여성.' });
  const hybrid = studio.saveAgentPlan(mechanicalPlan(project, store.settings));
  const legacy = structuredClone(hybrid);
  delete legacy.design!.promptModel;
  delete legacy.design!.promptPolicyVersion;
  assert.equal(designStatus(legacy), 'outdated');
  studio.saveSettings({ model: 'v4.5-full' });
  const tagsOnlyPlan = mechanicalPlan(hybrid, store.settings);
  tagsOnlyPlan.design.identity.face.tags = '';
  const tagsOnly = studio.saveAgentPlan(tagsOnlyPlan);
  assert.equal(tagsOnly.characterNaturalLanguage, '');
  assert.ok(tagsOnly.presets.every(preset => preset.naturalLanguage === ''));
  assert.equal(tagsOnly.design?.identity.face.description, tagsOnlyPlan.design.identity.face.description, 'A described feature need not invent a tag');
  assert.equal(designStatus(tagsOnly, 'v4.5-full'), 'ready');
});

test('manual natural-language fields remain editable and invalidate a plan read before that edit', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full' });
  const project = studio.createProject({ name: '수동 문장', characterTags: 'brown eyes', characterNaturalLanguage: 'The shirt collar sits beneath her jacket.' });
  const preset = studio.updatePreset(project.id, project.presets[0]!.id, { prompt: 'closed mouth', naturalLanguage: 'Her fingers rest against her sleeve.' });
  const current = studio.project(project.id);
  const plan = mechanicalPlan(current, store.settings);
  studio.updatePreset(project.id, preset.id, { naturalLanguage: 'Her fingers hold the edge of her sleeve.' });
  const edited = studio.project(project.id);
  assert.notEqual(designSourceFingerprint(edited), plan.sourceFingerprint);
  assert.throws(() => studio.saveAgentPlan(plan), /설계 중 시트나 프리셋/);
  assert.deepEqual(studio.project(project.id), edited);
  assert.equal(studio.enqueue({ projectIds: [project.id], presetIds: [preset.id] }).queued, 1);
  assert.ok(store.list<Job>('jobs')[0]!.prompt.includes(edited.presets[0]!.naturalLanguage!));
});

test('detached preset omits shared character tags, natural language, and character negatives while preserving studio style', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({ model: 'v5-full', stylePrompt: 'my-style', qualityPrompt: 'my-quality', negativePrompt: 'global-neg' });
  const project = studio.createProject({
    name: '독립 테스트',
    characterTags: '1girl, black jacket, white shirt',
    characterNaturalLanguage: 'Her dark uniform jacket hangs cleanly.',
    negativeTags: 'char-neg',
  });
  const preset = studio.updatePreset(project.id, project.presets[0]!.id, {
    prompt: '1girl, swimsuit, beach',
    naturalLanguage: 'She stands barefoot on warm sand.',
    negativePrompt: 'preset-neg',
    detachCharacterDesign: true,
  });
  const composed = composePrompt(store.settings, studio.project(project.id), preset);
  assert.ok(composed.prompt.includes('my-style'));
  assert.ok(composed.prompt.includes('1girl, swimsuit, beach'));
  assert.ok(composed.prompt.includes('She stands barefoot on warm sand.'));
  assert.ok(!composed.prompt.includes('black jacket'));
  assert.ok(!composed.prompt.includes('dark uniform jacket'));
  assert.ok(composed.negativePrompt.includes('global-neg'));
  assert.ok(composed.negativePrompt.includes('preset-neg'));
  assert.ok(!composed.negativePrompt.includes('char-neg'));

  // Detached preset can also queue even when characterTags is completely empty
  const emptyChar = studio.createProject({ name: '빈 캐릭터', characterTags: '' });
  const detachedOnly = studio.updatePreset(emptyChar.id, emptyChar.presets[0]!.id, {
    prompt: '1girl, sunset',
    detachCharacterDesign: true,
  });
  assert.equal(studio.enqueue({ projectIds: [emptyChar.id], presetIds: [detachedOnly.id] }).queued, 1);
});

test('renaming preset keys via renamePresets, apply_character_plan, or rollback preserves generated images and history', async t => {
  const { studio, store } = await harness(t);
  const project = studio.createProject({ name: '키변경 테스트', sheet: '밝은 대학생.' });
  const planned = studio.saveAgentPlan(mechanicalPlan(project, store.settings));
  const p0 = planned.presets[0]!; // neutral
  const p1 = planned.presets[1]!; // happy

  const pngBytes = await sharp({ create: { width: 8, height: 8, channels: 4, background: { r: 240, g: 160, b: 190, alpha: 1 } } }).png().toBuffer();
  const asset0 = await studio.saveAsset(planned.id, p0.id, pngBytes, 'generated', 'neutral.png', true);
  const asset1 = await studio.saveAsset(planned.id, p1.id, pngBytes, 'generated', 'happy.png', true);

  // 1. renamePresets renames in-place and supports key swapping while keeping resultAssetId & id
  const swapped = studio.renamePresets({
    projectId: planned.id,
    renames: [
      { fromKey: p0.key, toKey: p1.key },
      { fromKey: p1.key, toKey: p0.key },
    ],
  });
  assert.equal(swapped.renamed, 2);
  const afterSwap0 = swapped.project.presets.find(p => p.id === p0.id)!;
  const afterSwap1 = swapped.project.presets.find(p => p.id === p1.id)!;
  assert.equal(afterSwap0.key, p1.key);
  assert.equal(afterSwap0.resultAssetId, asset0.id);
  assert.equal(afterSwap1.key, p0.key);
  assert.equal(afterSwap1.resultAssetId, asset1.id);

  // 2. apply_character_plan renames via presetId and previousKey without losing resultAssetId
  const current = studio.project(planned.id);
  const plan = mechanicalPlan(current, store.settings);
  plan.presets = [
    { ...plan.presets.find(x => x.key === afterSwap0.key)!, presetId: p0.id, key: 'calm_portrait', label: '차분함' },
    { ...plan.presets.find(x => x.key === afterSwap1.key)!, previousKey: afterSwap1.key, key: 'bright_smile', label: '활짝 웃음' },
  ];
  const saved = studio.saveAgentPlan(plan);
  const renamed0 = saved.presets.find(p => p.id === p0.id)!;
  const renamed1 = saved.presets.find(p => p.id === p1.id)!;
  assert.equal(renamed0.key, 'calm_portrait');
  assert.equal(renamed0.resultAssetId, asset0.id);
  assert.equal(renamed1.key, 'bright_smile');
  assert.equal(renamed1.resultAssetId, asset1.id);

  // Export uses the new keys and still includes the preserved images
  const exported = await studio.export({ projectIds: [planned.id], presetKeys: ['calm_portrait', 'bright_smile'] });
  assert.equal(exported.files.length, 2);
  assert.ok(exported.files.some(f => f.name.includes('calm_portrait') && f.assetId === asset0.id));
  assert.ok(exported.files.some(f => f.name.includes('bright_smile') && f.assetId === asset1.id));

  // 3. Rollback to pre-rename snapshot still keeps the generated image matched by preset id
  const snaps = studio.listProjectSnapshots(planned.id);
  const preSwapSnap = snaps.find(s => s.label.includes('프리셋 키'));
  assert.ok(preSwapSnap);
  const rolled = studio.rollbackProject(planned.id, { snapshotId: preSwapSnap!.id, restoreImageSelections: false });
  assert.equal(rolled.project.presets.find(p => p.id === p0.id)?.resultAssetId, asset0.id);
  assert.equal(rolled.project.presets.find(p => p.id === p1.id)?.resultAssetId, asset1.id);
});

test('AI character positioning toggle gates apply_character_plan and compiles NovelAI v4_prompt char_captions with use_coords', async t => {
  const { studio, store } = await harness(t);
  studio.saveSettings({
    model: 'v5-full',
    stylePrompt: 'anime style',
    qualityPrompt: 'best quality',
    negativePrompt: 'global-neg',
    allowAiCharacterPosition: false,
  });
  const project = studio.createProject({ name: '좌표 테스트', sheet: '차분한 검사.' });

  // 1. When allowAiCharacterPosition is OFF, AI cannot set characterPosition
  const blockedPlan = mechanicalPlan(project, store.settings);
  blockedPlan.presets[0]!.characterPosition = { x: 0.3, y: 0.5 };
  assert.throws(() => studio.saveAgentPlan(blockedPlan), /인물 위치 조절 위임/);

  // 2. When allowAiCharacterPosition is ON, brief exposes guidance and plan saves characterPosition
  studio.saveSettings({ allowAiCharacterPosition: true });
  const brief = buildDesignBrief(studio.project(project.id), store.settings);
  assert.ok(brief.instructions.includes('Character Position (AI-Delegated)'));
  const allowedPlan = mechanicalPlan(studio.project(project.id), store.settings);
  allowedPlan.presets[0]!.characterPosition = { x: 0.3, y: 0.5 };
  allowedPlan.presets[1]!.characterPosition = null;
  const saved = studio.saveAgentPlan(allowedPlan);
  assert.deepEqual(saved.presets[0]!.characterPosition, { x: 0.3, y: 0.5 });
  assert.equal(saved.presets[1]!.characterPosition, null);

  // 3. Positioned preset emits NovelAI use_coords + char_captions + characterPrompts
  const composedPos = composePrompt(store.settings, saved, saved.presets[0]!);
  assert.equal(composedPos.useCoords, true);
  assert.equal(composedPos.characterPrompts?.length, 1);
  assert.deepEqual(composedPos.characterPrompts?.[0]!.center, { x: 0.3, y: 0.5 });
  const payloadPos = await buildPayload({
    settings: store.settings,
    ...composedPos,
    seed: 12345,
    references: [],
  });
  assert.equal(payloadPos.parameters.use_coords, true);
  const v4Prompt = payloadPos.parameters.v4_prompt as { use_coords: boolean; caption: { base_caption: string; char_captions: Array<{ char_caption: string; centers: Array<{ x: number; y: number }> }> } };
  assert.equal(v4Prompt.use_coords, true);
  assert.ok(v4Prompt.caption.base_caption.includes('anime style'));
  assert.equal(v4Prompt.caption.char_captions.length, 1);
  assert.deepEqual(v4Prompt.caption.char_captions[0]!.centers, [{ x: 0.3, y: 0.5 }]);
  assert.ok(v4Prompt.caption.char_captions[0]!.char_caption.includes(saved.characterTags));

  // 4. Unpositioned preset keeps legacy use_coords: false and empty char_captions
  const composedDefault = composePrompt(store.settings, saved, saved.presets[1]!);
  assert.equal(composedDefault.useCoords, undefined);
  const payloadDefault = await buildPayload({
    settings: store.settings,
    ...composedDefault,
    seed: 12345,
    references: [],
  });
  assert.equal(payloadDefault.parameters.use_coords, false);
  const v4Default = payloadDefault.parameters.v4_prompt as { use_coords: boolean; caption: { char_captions: unknown[] } };
  assert.equal(v4Default.use_coords, false);
  assert.equal(v4Default.caption.char_captions.length, 0);
});
