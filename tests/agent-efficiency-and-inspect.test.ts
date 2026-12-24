import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { createApp, runAutomation } from '../src/server/index.js';
import { previewCompiledPrompts } from '../src/server/prompt-audit.js';
import { inspectGeneratedAssets } from '../src/server/visual-inspect.js';
import type { LlmRunState } from '../src/shared/types.js';
import { mechanicalPlan } from './helpers.js';

async function listenServer(app: ReturnType<typeof createApp>) {
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  const addr = server.address() as AddressInfo;
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function waitForRunDone(baseUrl: string, runId: string): Promise<LlmRunState> {
  for (let i = 0; i < 80; i++) {
    const res = await (await fetch(`${baseUrl}/api/llm/runs/${runId}`)).json() as LlmRunState;
    if (res.status !== 'running') return res;
    await new Promise(r => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for LLM run');
}

test('patch_presets applies bulk tag/field diffs and per-preset patches while preserving untouched fields and rollback snapshots', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-patch-presets-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    studio.saveSettings({ model: 'v5-full' });
    const proj = studio.createProject({ name: '패치테스트캐', sheet: '차분한 성인 여성' });
    const plan = mechanicalPlan(proj, store.settings);
    studio.saveAgentPlan(plan);

    const before = studio.project(proj.id);
    const origNl0 = before.presets[0]!.naturalLanguage;
    const origInterp0 = before.presets[0]!.interpretation;
    assert.ok(origNl0 && origInterp0);

    // 1. Bulk addTags + removeTags + replaceTags + framing across all presets, plus 1 pinpoint patch
    const res = studio.patchPresets({
      projectId: proj.id,
      bulk: {
        all: true,
        addTags: 'sweat, glossy skin',
        removeTags: ['looking at viewer'],
        framing: 'upper body',
      },
      patches: [
        {
          key: 'happy',
          replaceTags: [{ from: 'sweat', to: 'tears of joy' }],
          appendNaturalLanguage: 'Her cheeks glow softly.',
          width: 1024,
          height: 1024,
        },
      ],
    });
    assert.equal(res.patchedCount, before.presets.length);
    const updated = studio.project(proj.id);
    const neutral = updated.presets.find(p => p.key === 'neutral')!;
    const happy = updated.presets.find(p => p.key === 'happy')!;

    assert.ok(neutral.prompt.includes('sweat') && neutral.prompt.includes('glossy skin'));
    assert.ok(!neutral.prompt.includes('looking at viewer'));
    assert.equal(neutral.framing, 'upper body');
    // Untouched fields must be 100% preserved!
    assert.equal(neutral.naturalLanguage, origNl0);
    assert.equal(neutral.interpretation, origInterp0);

    assert.ok(happy.prompt.includes('tears of joy') && !happy.prompt.includes('sweat'));
    assert.ok(happy.naturalLanguage?.endsWith('Her cheeks glow softly.'));
    assert.equal(happy.width, 1024);
    assert.equal(happy.height, 1024);

    // Rollback snapshot was automatically created before patch_presets
    const snaps = studio.listProjectSnapshots(proj.id);
    assert.ok(snaps.some(s => s.label.includes('부분 패치')));

    // Style injection is still strictly rejected by patch_presets
    assert.throws(() => studio.patchPresets({
      projectId: proj.id,
      patches: [{ key: 'neutral', addTags: 'watercolor style' }],
    }), /화풍/);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('preview_compiled_prompts detects out-of-frame leaks, nude+clothing conflicts, pos/neg conflicts, duplicates, and repeated negatives', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-prompt-audit-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    studio.saveSettings({ model: 'v4.5-full', stylePrompt: 'artist:sample', qualityPrompt: 'best quality' });
    const proj = studio.createProject({
      name: '감사캐',
      characterTags: '1girl, pink hair, school uniform, pleated skirt, loafers, socks',
      negativeTags: 'glasses',
      includeDefaultPresets: false,
    });
    const pUpper = studio.addPreset(proj.id, { key: 'upper_leak', label: '상반신 누출', prompt: 'smile, pink hair, glasses', framing: 'upper body', negativePrompt: 'bad anatomy, extra fingers, extra limbs, lowres, watermark' });
    const pCowboy = studio.addPreset(proj.id, { key: 'cowboy_leak', label: '카우보이 신발', prompt: 'smug, hand on hip', framing: 'cowboy shot', negativePrompt: 'bad anatomy, extra fingers, extra limbs, lowres, watermark' });
    const pNude = studio.addPreset(proj.id, { key: 'nude_clash', label: '누드 충돌', prompt: 'completely nude, blush', framing: 'full body', negativePrompt: 'bad anatomy, extra fingers, extra limbs, lowres, watermark' });
    const pClean = studio.addPreset(proj.id, { key: 'clean_full', label: '정상 전신', prompt: 'standing, wave', framing: 'full body', negativePrompt: '' });

    const fullAudit = previewCompiledPrompts(studio, { projectId: proj.id });
    assert.equal(fullAudit.totalEnabledPresets, 4);
    assert.equal(fullAudit.warningPresetCount, 3);
    assert.ok(fullAudit.projectWarnings.some(w => w.code === 'REPEATED_PRESET_NEGATIVES'));

    const upperRes = fullAudit.presets.find(p => p.presetId === pUpper.id)!;
    assert.ok(upperRes.compiledPrompt.includes('artist:sample'));
    assert.ok(upperRes.warnings.some(w => w.code === 'OUT_OF_FRAME_LEAK'));
    assert.ok(upperRes.warnings.some(w => w.code === 'DUPLICATE_TAGS'));
    assert.ok(upperRes.warnings.some(w => w.code === 'POS_NEG_CONFLICT'));

    const cowboyRes = fullAudit.presets.find(p => p.presetId === pCowboy.id)!;
    assert.ok(cowboyRes.warnings.some(w => w.code === 'COWBOY_FOOTWEAR_LEAK'));

    const nudeRes = fullAudit.presets.find(p => p.presetId === pNude.id)!;
    assert.ok(nudeRes.warnings.some(w => w.code === 'NUDE_CLOTHING_CONFLICT'));

    const cleanRes = fullAudit.presets.find(p => p.presetId === pClean.id)!;
    assert.equal(cleanRes.warnings.length, 0);

    // onlyWarnings: true filters out clean presets
    const onlyWarn = previewCompiledPrompts(studio, { projectId: proj.id, onlyWarnings: true });
    assert.equal(onlyWarn.returnedCount, 3);
    assert.ok(!onlyWarn.presets.some(p => p.key === 'clean_full'));

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('inspect_generated_assets builds labeled WebP contact sheets, detail views with actualPrompt, and streams images into built-in agent providers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-visual-inspect-'));
  const key = randomBytes(32);
  const store = new Store(dir, key);
  const studio = new Studio(store, { startWorker: false });
  const app = createApp(studio);
  const { server, baseUrl } = await listenServer(app);
  const origFetch = globalThis.fetch;

  try {
    const { csrfToken } = await (await origFetch(`${baseUrl}/api/session`)).json() as { csrfToken: string };
    const proj = studio.createProject({ name: '시각검수캐', characterTags: '1girl, pink hair', includeDefaultPresets: false });
    const colors = ['#f472b6', '#60a5fa', '#34d399', '#fbbf24', '#a78bfa'];
    for (let i = 0; i < 5; i++) {
      const preset = studio.addPreset(proj.id, { key: `pose_${i + 1}`, label: `포즈 ${i + 1}`, prompt: `smile, pose_${i + 1}`, framing: 'upper body' });
      const png = await sharp({ create: { width: 128, height: 192, channels: 4, background: colors[i]! } }).png().toBuffer();
      await studio.saveAsset(proj.id, preset.id, png, 'generated', `pose_${i + 1}.png`, true, {
        prompt: `artist:test, 1girl, pink hair, smile, pose_${i + 1}, upper body`,
        negativePrompt: 'bad hands',
        seed: 1000 + i,
        settings: store.settings,
      });
    }

    // 1. Contact sheet mode: 5 images -> 4 cols x 2 rows labeled WebP
    const sheet = await inspectGeneratedAssets(studio, { projectId: proj.id });
    assert.equal(sheet.context.mode, 'contact_sheet');
    assert.equal(sheet.context.returnedCount, 5);
    assert.deepEqual((sheet.context.grid as { cols: number; rows: number }).cols, 4);
    assert.deepEqual((sheet.context.grid as { cols: number; rows: number }).rows, 2);
    assert.equal(sheet.image.mimeType, 'image/webp');
    const sheetMeta = await sharp(Buffer.from(sheet.image.data, 'base64')).metadata();
    assert.equal(sheetMeta.format, 'webp');
    assert.equal(sheetMeta.width, 8 * 2 + 4 * 320 + 3 * 8);
    assert.equal(sheetMeta.height, 8 * 2 + 2 * 440 + 1 * 8);

    // 2. Detail mode: single preset returns actualPrompt + seed + WebP
    const detail = await runAutomation(studio, 'inspect_generated_assets', {
      projectId: proj.id,
      presetKeys: ['pose_2'],
      detail: true,
    }) as { context: Record<string, unknown>; image: { mimeType: string; data: string } };
    assert.equal(detail.context.mode, 'detail');
    assert.equal(detail.context.presetKey, 'pose_2');
    assert.equal(detail.context.seed, 1001);
    assert.ok(String(detail.context.actualPrompt).includes('pose_2'));
    assert.equal(detail.image.mimeType, 'image/webp');

    // 3. Built-in agent multimodal delivery across OpenAI-compatible, Gemini, and Anthropic
    const openAiProfile = store.addLlmProfile({ name: 'OpenAI Vis', provider: 'openai-compatible', baseUrl: 'https://mock.vis.openai/v1', model: 'gpt-4.1', apiKey: 'sk-vis', streaming: false });
    const geminiProfile = store.addLlmProfile({ name: 'Gemini Vis', provider: 'gemini', baseUrl: 'https://mock.vis.gemini/v1beta', model: 'gemini-2.5-pro', apiKey: 'AIza-vis', streaming: false });
    const anthropicProfile = store.addLlmProfile({ name: 'Anthropic Vis', provider: 'anthropic', baseUrl: 'https://mock.vis.anthropic/v1', model: 'claude-sonnet-4-20250514', apiKey: 'sk-ant-vis', streaming: false });

    let openAiSawImageUrl = false;
    let geminiSawInlineData = false;
    let anthropicSawImageBlock = false;
    let openAiTurn = 0, geminiTurn = 0, anthropicTurn = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith(baseUrl)) return origFetch(input, init);
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, any>;

      if (url === 'https://mock.vis.openai/v1/chat/completions') {
        openAiTurn++;
        if (openAiTurn === 1) {
          return new Response(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'inspect_generated_assets', arguments: JSON.stringify({ projectId: proj.id }) } }] } }],
            usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const toolMsg = (body.messages as any[]).find(m => m.role === 'tool');
        assert.ok(!String(toolMsg?.content ?? '').includes(sheet.image.data.slice(0, 40)), 'Base64 must not bloat tool JSON text');
        openAiSawImageUrl = (body.messages as any[]).some(m => m.role === 'user' && Array.isArray(m.content) && m.content.some((c: any) => c.type === 'image_url' && String(c.image_url?.url).startsWith('data:image/webp;base64,')));
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'OpenAI 시각 검수 완료!' } }],
          usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url === 'https://mock.vis.gemini/v1beta/models/gemini-2.5-pro:generateContent') {
        geminiTurn++;
        if (geminiTurn === 1) {
          return new Response(JSON.stringify({
            candidates: [{ content: { role: 'model', parts: [{ functionCall: { name: 'inspect_generated_assets', args: { projectId: proj.id } } }] } }],
            usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 20, totalTokenCount: 120 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        geminiSawInlineData = (body.contents as any[]).some(c => Array.isArray(c.parts) && c.parts.some((p: any) => p.inlineData?.mimeType === 'image/webp' && typeof p.inlineData?.data === 'string'));
        return new Response(JSON.stringify({
          candidates: [{ content: { role: 'model', parts: [{ text: 'Gemini 시각 검수 완료!' }] } }],
          usageMetadata: { promptTokenCount: 200, candidatesTokenCount: 20, totalTokenCount: 220 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url === 'https://mock.vis.anthropic/v1/messages') {
        anthropicTurn++;
        if (anthropicTurn === 1) {
          return new Response(JSON.stringify({
            content: [{ type: 'tool_use', id: 'tu1', name: 'inspect_generated_assets', input: { projectId: proj.id } }],
            usage: { input_tokens: 100, output_tokens: 20 },
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        anthropicSawImageBlock = (body.messages as any[]).some(m => Array.isArray(m.content) && m.content.some((blk: any) => blk.type === 'tool_result' && Array.isArray(blk.content) && blk.content.some((sub: any) => sub.type === 'image' && sub.source?.media_type === 'image/webp')));
        return new Response(JSON.stringify({
          content: [{ type: 'text', text: 'Anthropic 시각 검수 완료!' }],
          usage: { input_tokens: 200, output_tokens: 20 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      throw new Error(`Unexpected URL: ${url}`);
    }) as typeof fetch;

    for (const [profile, expectedReply] of [
      [openAiProfile, 'OpenAI 시각 검수 완료!'],
      [geminiProfile, 'Gemini 시각 검수 완료!'],
      [anthropicProfile, 'Anthropic 시각 검수 완료!'],
    ] as const) {
      const started = await (await origFetch(`${baseUrl}/api/llm/runs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-studio-csrf': csrfToken },
        body: JSON.stringify({ profileId: profile.id, mode: 'chat', projectId: proj.id, instruction: '뽑힌 이미지 검수해 줘' }),
      })).json() as LlmRunState;
      const done = await waitForRunDone(baseUrl, started.id);
      assert.equal(done.status, 'completed', `${profile.provider} failed: ${done.error}`);
      assert.equal(done.reply, expectedReply);
    }

    assert.equal(openAiSawImageUrl, true);
    assert.equal(geminiSawInlineData, true);
    assert.equal(anthropicSawImageBlock, true);
  } finally {
    globalThis.fetch = origFetch;
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
