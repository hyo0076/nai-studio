import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp, runAutomation } from '../src/server/index.js';
import { extractPresetPoseSignature, findSiblingPoseConflicts } from '../src/server/pose-policy.js';
import { mechanicalPlan } from './helpers.js';
import type { LlmRunState, Project } from '../src/shared/types.js';

function makePresetOverrides(
  project: Project,
  settings: ReturnType<Studio['resolveProjectSettings']>,
  overrides: Record<string, { prompt: string; framing?: string; naturalLanguage?: string }>,
) {
  const plan = mechanicalPlan(project, settings);
  plan.presets = plan.presets.map(p => {
    const ov = overrides[p.key];
    return ov ? { ...p, ...ov } : p;
  });
  return plan;
}

test('pose-policy blocks duplicate poses on same preset key while allowing expressions/gaze and distinct poses', () => {
  const folderId = '11111111-1111-4111-8111-111111111111';
  const sib = {
    id: 'sib-1',
    name: '교복',
    exportName: 'school',
    folderId,
    sheet: '소녀.',
    characterTags: '',
    negativeTags: '',
    references: [],
    revision: 1,
    createdAt: '',
    updatedAt: '',
    presets: [
      { id: 'p1', key: 'smile', label: '미소', prompt: 'smile, blush, hand on cheek, looking away', framing: 'upper body', negativePrompt: '', enabled: true, resultAssetId: null, revision: 1, suppressed: false },
      { id: 'p2', key: 'neutral', label: '기본', prompt: 'calm, standing, looking at viewer', framing: 'cowboy shot', negativePrompt: '', enabled: true, resultAssetId: null, revision: 1, suppressed: false },
      { id: 'p3', key: 'angry', label: '화남', prompt: 'angry, furrowed brow, arms crossed', framing: 'upper body', negativePrompt: '', enabled: true, resultAssetId: null, revision: 1, suppressed: false, naturalLanguage: 'She folds her arms tightly across her chest while glaring sharply toward the camera.' },
    ],
  } as Project;
  const target = { ...sib, id: 'tgt-1', name: '수영복', presets: [] } as Project;

  // Signature check: pure expressions & gaze are NOT distinctive poses
  const sig = extractPresetPoseSignature({ prompt: 'smile, blush, looking away, looking down, hand on cheek', framing: 'upper body' });
  assert.deepEqual([...sig.distinctivePoseTags], ['hand on cheek']);
  assert.deepEqual([...sig.framingTags], ['upper body']);

  // 1. Overlapping distinctive pose on same key -> blocked
  const dupPose = findSiblingPoseConflicts(target, [
    { key: 'smile', prompt: 'smile, wink, hand on cheek', framing: 'cowboy shot', enabled: true },
  ], [sib]);
  assert.equal(dupPose.length, 1);
  assert.equal(dupPose[0]!.reason, 'distinctive_pose');
  assert.ok(dupPose[0]!.overlappingTags.includes('hand on cheek'));

  // 2. Different distinctive pose on same key (even with shared smile, blush, looking away, upper body) -> allowed
  const distinctPose = findSiblingPoseConflicts(target, [
    { key: 'smile', prompt: 'smile, blush, looking away, arms behind back', framing: 'upper body', enabled: true },
  ], [sib]);
  assert.equal(distinctPose.length, 0);

  // 3. Bare unvaried stance/framing repeated on same key -> blocked
  const bareStance = findSiblingPoseConflicts(target, [
    { key: 'neutral', prompt: 'gentle smile, standing, looking at viewer', framing: 'cowboy shot', enabled: true },
  ], [sib]);
  assert.equal(bareStance.length, 1);
  assert.equal(bareStance[0]!.reason, 'bare_stance');

  // 4. Same pose on a DIFFERENT preset key -> allowed
  const diffKey = findSiblingPoseConflicts(target, [
    { key: 'blush', prompt: 'blush, hand on cheek', framing: 'upper body', enabled: true },
  ], [sib]);
  assert.equal(diffKey.length, 0);

  // 5. V5 natural language copy on same key -> blocked
  const nlCopy = findSiblingPoseConflicts(target, [
    { key: 'angry', prompt: 'angry, furrowed brow, hands on hips', framing: 'upper body', enabled: true, naturalLanguage: 'She folds her arms tightly across her chest while glaring sharply toward the camera.' },
  ], [sib]);
  assert.equal(nlCopy.length, 1);
  assert.equal(nlCopy[0]!.reason, 'natural_language');

  // 6. Unfiled project (folderId = null) -> never blocked
  const unfiled = findSiblingPoseConflicts({ ...target, folderId: null }, [
    { key: 'smile', prompt: 'smile, hand on cheek', framing: 'upper body', enabled: true },
  ], [{ ...sib, folderId: null }]);
  assert.equal(unfiled.length, 0);
});

test('get_design_brief exposes siblingPresetPoses and saveAgentPlan blocks duplicate poses even with a saved StylePreset', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-pose-guard-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });

  try {
    // Save a StylePreset BEFORE enabling preventDuplicateFolderPresetPoses
    const style = store.put('styles', {
      id: 'style-1',
      name: '기존화풍',
      stylePrompt: 'artist:test',
      qualityPrompt: 'best quality',
      suffixPrompt: '',
      negativePrompt: 'bad hands',
      generation: { model: 'v4.5-full', preventDuplicateFolderPresetPoses: false },
    });

    const folder = studio.createFolder({ name: '에리스 복장 모음' });
    const school = studio.createProject({ name: '에리스_교복', folderId: folder.id, sheet: '교복 차림 에리스.' });
    const casual = studio.createProject({ name: '에리스_사복', folderId: folder.id, sheet: '사복 차림 에리스.' });
    studio.updateProject(school.id, { stylePresetId: style.id });
    studio.updateProject(casual.id, { stylePresetId: style.id });

    // Turn ON global setting
    studio.saveSettings({ preventDuplicateFolderPresetPoses: true });
    assert.equal(studio.resolveProjectSettings(studio.project(casual.id)).preventDuplicateFolderPresetPoses, true, 'Global pose uniqueness flag must not be overridden by older style presets');

    // Save first outfit (school) with specific poses
    const schoolLatest = studio.project(school.id);
    const schoolSettings = studio.resolveProjectSettings(schoolLatest);
    const schoolPlan = makePresetOverrides(schoolLatest, schoolSettings, {
      neutral: { prompt: 'calm, hands behind back, looking at viewer', framing: 'cowboy shot' },
      happy: { prompt: 'smile, hand on cheek, head tilt', framing: 'upper body' },
    });
    studio.saveAgentPlan(schoolPlan);

    // Second outfit's get_design_brief must list school's poses & rule
    const brief = await runAutomation(studio, 'get_design_brief', { projectId: casual.id }) as {
      instructions: string;
      siblingPresetPoses?: Record<string, Array<{ characterName: string; poseTags: string[] }>>;
    };
    assert.ok(brief.instructions.includes('Folder Outfit Pose-Uniqueness Mode'));
    assert.ok(brief.siblingPresetPoses?.happy?.some(e => e.characterName === '에리스_교복' && e.poseTags.includes('hand on cheek')));

    // Attempting to save casual with duplicate pose on 'happy' must throw 400
    const casualLatest = studio.project(casual.id);
    const casualSettings = studio.resolveProjectSettings(casualLatest);
    // Give every other preset distinct poses, but collide ONLY on 'happy'
    const distinctMap: Record<string, { prompt: string; framing?: string }> = {};
    const uniquePoses = [
      'arms behind back', 'hand on hip', 'leaning forward', 'peace sign', 'arms crossed', 'finger to mouth',
      'hands in pockets', 'looking over shoulder', 'hand on own chest', 'tugging clothes', 'skirt lift',
      'waving', 'salute', 'praying', 'chin rest', 'open arms',
    ];
    casualLatest.presets.forEach((p, idx) => {
      distinctMap[p.key] = { prompt: `${p.key === 'happy' ? 'smile, hand on cheek' : `gentle expression, ${uniquePoses[idx % uniquePoses.length]}`}`, framing: 'upper body' };
    });
    // Also ensure neutral doesn't collide with school's 'hands behind back'
    distinctMap.neutral = { prompt: 'calm, hands in pockets', framing: 'full body' };

    const collidingPlan = makePresetOverrides(casualLatest, casualSettings, distinctMap);
    assert.throws(
      () => studio.saveAgentPlan(collidingPlan),
      /같은 폴더 내 다른 복장과 동일한 프리셋 포즈가 감지되어 저장이 차단되었습니다[\s\S]*happy[\s\S]*에리스_교복[\s\S]*hand on cheek/,
    );

    // Fix 'happy' to use a distinct pose -> succeeds!
    distinctMap.happy = { prompt: 'smile, winking, peace sign', framing: 'cowboy shot' };
    const fixedPlan = makePresetOverrides(casualLatest, casualSettings, distinctMap);
    const savedCasual = studio.saveAgentPlan(fixedPlan);
    assert.ok(savedCasual.presets.find(p => p.key === 'happy')?.prompt.includes('peace sign'));
  } finally {
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('folder batch AI run forces sequential concurrency=1 and shares previous outfit poses to next outfit brief', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-pose-seq-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    studio.saveSettings({ preventDuplicateFolderPresetPoses: true });
    const folder = studio.createFolder({ name: '순차 복장 폴더' });
    const o1 = studio.createProject({ name: '복장1', folderId: folder.id, sheet: '복장 1.' });
    const o2 = studio.createProject({ name: '복장2', folderId: folder.id, sheet: '복장 2.' });
    const profile = store.addLlmProfile({
      name: 'SeqBot', provider: 'openai-compatible', baseUrl: 'https://mock.seqbot.local/v1', model: 'gpt-4.1', apiKey: 'sk-seq-1234',
    });

    const seenUserBodies: string[] = [];
    let reqIndex = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content?: string }> };
      const userText = body.messages.find(m => m.role === 'user')?.content ?? '';
      reqIndex++;
      // First call for o1: save o1's plan with a distinct pose on every preset
      if (reqIndex === 1) {
        seenUserBodies.push(userText);
        const plan1 = mechanicalPlan(studio.project(o1.id), studio.resolveProjectSettings(studio.project(o1.id)));
        plan1.presets = plan1.presets.map((p, i) => ({ ...p, prompt: `expression_${i}, hand on cheek`, framing: 'upper body' }));
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 't1', type: 'function', function: { name: 'apply_character_plan', arguments: JSON.stringify(plan1) } }] } }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (reqIndex === 2) {
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '복장1 완료' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      // Third call: o2 starts AFTER o1 finished -> its brief MUST contain o1's saved pose!
      if (reqIndex === 3) {
        seenUserBodies.push(userText);
        const plan2 = mechanicalPlan(studio.project(o2.id), studio.resolveProjectSettings(studio.project(o2.id)));
        plan2.presets = plan2.presets.map((p, i) => ({ ...p, prompt: `expression_${i}, arms behind back`, framing: 'cowboy shot' }));
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 't2', type: 'function', function: { name: 'apply_character_plan', arguments: JSON.stringify(plan2) } }] } }],
          usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '복장2 완료' } }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;

    const run = await (await origFetch(`${baseUrl}/api/llm/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
      body: JSON.stringify({ profileId: profile.id, mode: 'folder', projectIds: [o1.id, o2.id], concurrency: 3, instruction: '서로 다른 포즈로 설계해 줘' }),
    })).json() as LlmRunState;

    assert.equal(run.concurrency, 1, 'Folder batch concurrency must be clamped to 1 when pose uniqueness is ON');

    const deadline = Date.now() + 5000;
    let done = run;
    while (Date.now() < deadline && done.status === 'running') {
      await new Promise(r => setTimeout(r, 40));
      done = await (await origFetch(`${baseUrl}/api/llm/runs/${run.id}`)).json() as LlmRunState;
    }
    assert.equal(done.status, 'completed');
    assert.equal(done.completedProjects, 2);
    assert.equal(seenUserBodies.length, 2);
    assert.ok(seenUserBodies[1]!.includes('siblingPresetPoses'), 'Second outfit brief must contain siblingPresetPoses');
    assert.ok(seenUserBodies[1]!.includes('복장1') && seenUserBodies[1]!.includes('hand on cheek'), 'Second outfit brief must see first outfit saved poses');
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('folderPoseGuardMode moderate (Tier 1: 60% overlap) allows 1 shared pose tag when overall prompt differs, but rejects >=60% overlap', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-pose-tier1-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  try {
    studio.saveSettings({ folderPoseGuardMode: 'moderate' });
    assert.equal(store.settings.folderPoseGuardMode, 'moderate');
    assert.equal(store.settings.preventDuplicateFolderPresetPoses, true);

    const folder = studio.createFolder({ name: '1단계 테스트 폴더' });
    const o1 = studio.createProject({ name: '교복', folderId: folder.id, sheet: '소녀.' });
    const o2 = studio.createProject({ name: '사복', folderId: folder.id, sheet: '소녀.' });

    const plan1 = makePresetOverrides(o1, studio.resolveProjectSettings(o1), {
      happy: { prompt: 'smile, head tilt, hand on cheek, open mouth, blush', framing: 'upper body' },
    });
    studio.saveAgentPlan(plan1);

    const brief = await runAutomation(studio, 'get_design_brief', { projectId: o2.id }) as { instructions: string };
    assert.ok(brief.instructions.includes('TIER 1 MODERATE'));

    // 1. Overlapping >= 60% of tags (5 of 7 union = 71%) -> rejected in Tier 1
    const highOverlapConflicts = findSiblingPoseConflicts(o2, [
      { key: 'happy', prompt: 'smile, head tilt, hand on cheek, open mouth, wink', framing: 'upper body', enabled: true },
    ], [studio.project(o1.id)], 'moderate');
    assert.equal(highOverlapConflicts.length, 1);
    assert.equal(highOverlapConflicts[0]!.reason, 'prompt_similarity');

    // 2. Sharing ONLY 1 pose tag ('head tilt') while overall prompt differs (<60%) -> allowed in Tier 1, blocked in Tier 2!
    const lightOverlapInput = [
      { key: 'happy', prompt: 'grin, head tilt, peace sign, leaning forward, wink', framing: 'cowboy shot', enabled: true },
    ];
    assert.equal(findSiblingPoseConflicts(o2, lightOverlapInput, [studio.project(o1.id)], 'moderate').length, 0);
    assert.equal(findSiblingPoseConflicts(o2, lightOverlapInput, [studio.project(o1.id)], 'strict').length, 1);

    // 3. V5 natural language >= 60% overlap -> rejected in Tier 1
    const v5Sib = {
      ...studio.project(o1.id),
      presets: [{
        ...studio.project(o1.id).presets[0]!,
        key: 'happy',
        prompt: 'smile, hand on cheek',
        naturalLanguage: 'Tilting chin upward cheerfully resting elbow upon wooden cafe railing',
      }],
    };
    const v5Dup = findSiblingPoseConflicts(o2, [{
      key: 'happy',
      prompt: 'grin, peace sign, leaning forward',
      framing: 'full body',
      naturalLanguage: 'Tilting chin upward happily resting elbow upon wooden cafe railing',
      enabled: true,
    }], [v5Sib], 'moderate');
    assert.equal(v5Dup.length, 1);
    assert.equal(v5Dup[0]!.reason, 'natural_language');
  } finally {
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
