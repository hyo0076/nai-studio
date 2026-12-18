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
import {
  buildSiblingPresetPoseSummary,
  extractPresetPoseSignature,
  findSiblingPoseConflicts,
  resolveFolderPoseGuardMode,
} from '../src/server/pose-policy.js';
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

function makeMockOutfit(id: string, name: string, folderId: string | null, prompt: string, framing = 'upper body', updatedAt = ''): Project {
  return {
    id,
    name,
    exportName: id,
    folderId,
    sheet: '소녀.',
    characterTags: '',
    negativeTags: '',
    references: [],
    revision: 1,
    createdAt: updatedAt,
    updatedAt,
    presets: [
      { id: `${id}-happy`, key: 'happy', label: '기쁨', prompt, framing, negativePrompt: '', enabled: true, resultAssetId: null, revision: 1, suppressed: false },
    ],
  } as Project;
}

test('pose-policy enforces 30% similarity threshold (no strict single-tag block) and normalizes legacy strict setting', () => {
  assert.equal(resolveFolderPoseGuardMode({ folderPoseGuardMode: 'strict' }), 'moderate');
  assert.equal(resolveFolderPoseGuardMode({ folderPoseGuardMode: 'off' }), 'off');
  assert.equal(resolveFolderPoseGuardMode({ preventDuplicateFolderPresetPoses: true }), 'moderate');

  const folderId = '11111111-1111-4111-8111-111111111111';
  const sib = {
    ...makeMockOutfit('sib-1', '교복', folderId, 'smile, head tilt, hand on cheek, open mouth, blush', 'upper body', '2026-12-18T01:00:00.000Z'),
    presets: [
      { id: 'p1', key: 'happy', label: '기쁨', prompt: 'smile, head tilt, hand on cheek, open mouth, blush', framing: 'upper body', negativePrompt: '', enabled: true, resultAssetId: null, revision: 1, suppressed: false },
      { id: 'p2', key: 'angry', label: '화남', prompt: 'angry, furrowed brow, arms crossed', framing: 'upper body', negativePrompt: '', enabled: true, resultAssetId: null, revision: 1, suppressed: false, naturalLanguage: 'Standing sharply with folded arms glaring directly across bright classroom corridor' },
    ],
  } as Project;
  const target = makeMockOutfit('tgt-1', '수영복', folderId, '', 'upper body');

  const sig = extractPresetPoseSignature({ prompt: 'smile, blush, looking away, hand on cheek', framing: 'upper body' });
  assert.deepEqual([...sig.distinctivePoseTags], ['hand on cheek']);

  // 1. >= 30% tag overlap (3 of 9 union = 33.3%) -> blocked!
  const overlap33 = findSiblingPoseConflicts(target, [
    { key: 'happy', prompt: 'smile, head tilt, peace sign, wink, leaning forward', framing: 'upper body', enabled: true },
  ], [sib]);
  assert.equal(overlap33.length, 1);
  assert.equal(overlap33[0]!.reason, 'prompt_similarity');

  // 2. < 30% tag overlap (only 1 shared pose tag 'head tilt' out of 11 union = 9%) -> allowed even though pose tag overlaps!
  const overlapLow = findSiblingPoseConflicts(target, [
    { key: 'happy', prompt: 'grin, head tilt, peace sign, leaning forward, wink', framing: 'cowboy shot', enabled: true },
  ], [sib]);
  assert.equal(overlapLow.length, 0);

  // 3. Same prompt on a DIFFERENT preset key -> allowed
  const diffKey = findSiblingPoseConflicts(target, [
    { key: 'excited', prompt: 'smile, head tilt, hand on cheek, open mouth, blush', framing: 'upper body', enabled: true },
  ], [sib]);
  assert.equal(diffKey.length, 0);

  // 4. V5 natural language >= 30% word overlap (5 of 13 union = 38.5%) -> blocked, < 30% -> allowed
  const nlOverlap = findSiblingPoseConflicts(target, [
    { key: 'angry', prompt: 'pout, hands on hips, turning away, clenched fists, dramatic shadow', framing: 'full body', enabled: true, naturalLanguage: 'Standing sharply with folded arms glaring beside dark hallway window' },
  ], [sib]);
  assert.equal(nlOverlap.length, 1);
  assert.equal(nlOverlap[0]!.reason, 'natural_language');

  const nlDistinct = findSiblingPoseConflicts(target, [
    { key: 'angry', prompt: 'pout, hands on hips, turning away, clenched fists, dramatic shadow', framing: 'full body', enabled: true, naturalLanguage: 'Pacing nervously outdoors gripping umbrella handle beneath stormy evening drizzle' },
  ], [sib]);
  assert.equal(nlDistinct.length, 0);

  // 5. Unfiled project (folderId = null) -> never blocked
  const unfiled = findSiblingPoseConflicts({ ...target, folderId: null }, [
    { key: 'happy', prompt: 'smile, head tilt, hand on cheek, open mouth, blush', framing: 'upper body', enabled: true },
  ], [{ ...sib, folderId: null }]);
  assert.equal(unfiled.length, 0);
});

test('pose-policy resets after every 3 outfits (4th and 7th reset, 5th compares only with 4th)', () => {
  const folderId = '22222222-2222-4222-8222-222222222222';
  const o1 = makeMockOutfit('o1', '복장1', folderId, 'smile, hand on cheek, head tilt, blush', 'upper body', '2026-12-18T01:01:00.000Z');
  const o2 = makeMockOutfit('o2', '복장2', folderId, 'grin, peace sign, wink, leaning forward', 'cowboy shot', '2026-12-18T01:02:00.000Z');
  const o3 = makeMockOutfit('o3', '복장3', folderId, 'laughing, arms behind back, looking over shoulder, tiptoes', 'full body', '2026-12-18T01:03:00.000Z');
  const o4 = makeMockOutfit('o4', '복장4', folderId, 'smile, hand on cheek, head tilt, blush', 'upper body', '2026-12-18T01:04:00.000Z');
  const o5 = makeMockOutfit('o5', '복장5', folderId, 'grin, peace sign, wink, leaning forward', 'cowboy shot', '2026-12-18T01:05:00.000Z');
  const o6 = makeMockOutfit('o6', '복장6', folderId, 'laughing, arms behind back, looking over shoulder, tiptoes', 'full body', '2026-12-18T01:06:00.000Z');
  const target = makeMockOutfit('target', '다음복장', folderId, '');

  // After 2 outfits: compares against o1 & o2
  const sum2 = buildSiblingPresetPoseSummary(target, [o1, o2]);
  assert.deepEqual(sum2.happy?.map(e => e.characterName), ['복장1', '복장2']);

  // After 3 outfits: 4th outfit RESETS! Summary is empty and reusing o1's pose is allowed
  const sum3 = buildSiblingPresetPoseSummary(target, [o1, o2, o3]);
  assert.equal(sum3.happy, undefined);
  assert.equal(
    findSiblingPoseConflicts(target, [{ key: 'happy', prompt: 'smile, hand on cheek, head tilt, blush', framing: 'upper body', enabled: true }], [o1, o2, o3]).length,
    0,
  );

  // After 4 outfits: 5th outfit compares ONLY against o4 (not o1..o3)
  const sum4 = buildSiblingPresetPoseSummary(target, [o1, o2, o3, o4]);
  assert.deepEqual(sum4.happy?.map(e => e.characterName), ['복장4']);
  // Collides with o4 -> blocked
  assert.equal(
    findSiblingPoseConflicts(target, [{ key: 'happy', prompt: 'smile, hand on cheek, head tilt, blush', framing: 'upper body', enabled: true }], [o1, o2, o3, o4]).length,
    1,
  );
  // Matches o2 (previous cycle) but differs from o4 -> allowed!
  assert.equal(
    findSiblingPoseConflicts(target, [{ key: 'happy', prompt: 'grin, peace sign, wink, leaning forward', framing: 'cowboy shot', enabled: true }], [o1, o2, o3, o4]).length,
    0,
  );

  // After 5 outfits: 6th outfit compares against o4 & o5
  const sum5 = buildSiblingPresetPoseSummary(target, [o1, o2, o3, o4, o5]);
  assert.deepEqual(sum5.happy?.map(e => e.characterName), ['복장4', '복장5']);

  // After 6 outfits: 7th outfit RESETS again!
  const sum6 = buildSiblingPresetPoseSummary(target, [o1, o2, o3, o4, o5, o6]);
  assert.equal(sum6.happy, undefined);
  assert.equal(
    findSiblingPoseConflicts(target, [{ key: 'happy', prompt: 'smile, hand on cheek, head tilt, blush', framing: 'upper body', enabled: true }], [o1, o2, o3, o4, o5, o6]).length,
    0,
  );
});

test('get_design_brief exposes siblingPresetPoses and saveAgentPlan blocks >=30% overlap even with a saved StylePreset', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-pose-guard-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });

  try {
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

    // Turn ON global setting (legacy strict also normalizes to moderate)
    studio.saveSettings({ folderPoseGuardMode: 'strict' });
    assert.equal(store.settings.folderPoseGuardMode, 'moderate');
    assert.equal(studio.resolveProjectSettings(studio.project(casual.id)).preventDuplicateFolderPresetPoses, true);

    const schoolLatest = studio.project(school.id);
    const schoolSettings = studio.resolveProjectSettings(schoolLatest);
    const schoolOverrides: Record<string, { prompt: string; framing?: string }> = {};
    schoolLatest.presets.forEach((p, idx) => {
      schoolOverrides[p.key] = p.key === 'happy'
        ? { prompt: 'smile, hand on cheek, head tilt, open mouth', framing: 'upper body' }
        : { prompt: `school_tag_${idx}_a, school_tag_${idx}_b, school_tag_${idx}_c`, framing: 'upper body' };
    });
    studio.saveAgentPlan(makePresetOverrides(schoolLatest, schoolSettings, schoolOverrides));

    const brief = await runAutomation(studio, 'get_design_brief', { projectId: casual.id }) as {
      instructions: string;
      siblingPresetPoses?: Record<string, Array<{ characterName: string; poseTags: string[] }>>;
    };
    assert.ok(brief.instructions.includes('30% SIMILARITY LIMIT'));
    assert.ok(brief.siblingPresetPoses?.happy?.some(e => e.characterName === '에리스_교복' && e.poseTags.includes('hand on cheek')));

    const casualLatest = studio.project(casual.id);
    const casualSettings = studio.resolveProjectSettings(casualLatest);
    const distinctMap: Record<string, { prompt: string; framing?: string }> = {};
    casualLatest.presets.forEach((p, idx) => {
      distinctMap[p.key] = { prompt: `casual_tag_${idx}_x, casual_tag_${idx}_y, casual_tag_${idx}_z`, framing: 'cowboy shot' };
    });
    // Collide >= 30% on 'happy'
    distinctMap.happy = { prompt: 'smile, hand on cheek, head tilt, winking', framing: 'upper body' };

    assert.throws(
      () => studio.saveAgentPlan(makePresetOverrides(casualLatest, casualSettings, distinctMap)),
      /30% 이상 일치해 저장이 차단되었습니다[\s\S]*happy[\s\S]*에리스_교복/,
    );

    // Fix 'happy' so overlap < 30% -> succeeds!
    distinctMap.happy = { prompt: 'grin, peace sign, winking, leaning forward, energetic', framing: 'cowboy shot' };
    const savedCasual = studio.saveAgentPlan(makePresetOverrides(casualLatest, casualSettings, distinctMap));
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
      if (reqIndex === 1) {
        seenUserBodies.push(userText);
        const plan1 = mechanicalPlan(studio.project(o1.id), studio.resolveProjectSettings(studio.project(o1.id)));
        plan1.presets = plan1.presets.map((p, i) => ({ ...p, prompt: `o1_expr_${i}, hand on cheek, gentle gaze`, framing: 'upper body' }));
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
      if (reqIndex === 3) {
        seenUserBodies.push(userText);
        const plan2 = mechanicalPlan(studio.project(o2.id), studio.resolveProjectSettings(studio.project(o2.id)));
        plan2.presets = plan2.presets.map((p, i) => ({ ...p, prompt: `o2_expr_${i}, arms behind back, energetic stance`, framing: 'cowboy shot' }));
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
    assert.ok(seenUserBodies[1]!.includes('siblingPresetPoses'));
    assert.ok(seenUserBodies[1]!.includes('복장1') && seenUserBodies[1]!.includes('hand on cheek'));
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
