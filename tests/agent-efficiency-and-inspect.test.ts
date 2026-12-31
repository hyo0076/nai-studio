import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { runAutomation } from '../src/server/index.js';
import {
  isPassiveSubagentAbortReply,
  isSubagentPolicyBlockError,
  isSubagentSoftRefusal,
  LlmAgentManager,
  MAX_SUBAGENT_STRIKE_RETRIES,
} from '../src/server/llm-agent.js';
import { previewCompiledPrompts } from '../src/server/prompt-audit.js';
import { buildAgentTools, createAgentTurnContext, executeAgentTool } from '../src/server/llm-tools.js';
import { mechanicalPlan } from './helpers.js';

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

test('preview_compiled_prompts defaults to compact warnings-only audit, caps response size, and returns full compiled text for targeted presets', () => {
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

    // Default call: compact warnings-only (clean_full omitted, no bloated compiledPrompt repeated!)
    const defaultAudit = previewCompiledPrompts(studio, { projectId: proj.id });
    assert.equal(defaultAudit.onlyWarnings, true);
    assert.equal(defaultAudit.includeCompiledText, false);
    assert.equal(defaultAudit.totalEnabledPresets, 4);
    assert.equal(defaultAudit.warningPresetCount, 3);
    assert.equal(defaultAudit.returnedCount, 3);
    assert.ok(!defaultAudit.presets.some(p => p.presetId === pClean.id));
    assert.ok(defaultAudit.projectWarnings.some(w => w.code === 'REPEATED_PRESET_NEGATIVES'));

    const upperRes = defaultAudit.presets.find(p => p.presetId === pUpper.id)!;
    assert.equal(upperRes.compiledPrompt, undefined);
    assert.ok(upperRes.warnings.some(w => w.code === 'OUT_OF_FRAME_LEAK'));
    assert.ok(upperRes.warnings.some(w => w.code === 'DUPLICATE_TAGS'));
    assert.ok(upperRes.warnings.some(w => w.code === 'POS_NEG_CONFLICT'));

    const cowboyRes = defaultAudit.presets.find(p => p.presetId === pCowboy.id)!;
    assert.ok(cowboyRes.warnings.some(w => w.code === 'COWBOY_FOOTWEAR_LEAK'));

    const nudeRes = defaultAudit.presets.find(p => p.presetId === pNude.id)!;
    assert.ok(nudeRes.warnings.some(w => w.code === 'NUDE_CLOTHING_CONFLICT'));

    // Targeted presetKeys (<=5) automatically includes full compiledPrompt text
    const targeted = previewCompiledPrompts(studio, { projectId: proj.id, presetKeys: ['upper_leak', 'clean_full'] });
    assert.equal(targeted.onlyWarnings, false);
    assert.equal(targeted.includeCompiledText, true);
    assert.equal(targeted.returnedCount, 2);
    assert.ok(targeted.presets[0]!.compiledPrompt?.includes('artist:sample'));

    // Hard token-safety byte cap prevents 180k-token context bombs even when includeCompiledText: true on huge packs
    const bigProj = studio.createProject({ name: '대형캐', characterTags: `1girl, ${'long_tag_name_'.repeat(60)}`, includeDefaultPresets: false });
    for (let i = 0; i < 40; i++) {
      studio.addPreset(bigProj.id, { key: `slot_${i}`, label: `슬롯 ${i}`, prompt: `smile, ${'extra_detail_'.repeat(60)}`, framing: 'full body' });
    }
    const capped = previewCompiledPrompts(studio, { projectId: bigProj.id, onlyWarnings: false, includeCompiledText: true, limit: 40 });
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= 30_000, 'Audit response must stay bounded for token safety');
    assert.equal(capped.hasMore, true);

    // Negative > 500 chars & positive denial phrases trigger explicit NAI probability warnings
    const bloatProj = studio.createProject({ name: '네거폭주캐', characterTags: '1girl, blue eyes', negativeTags: 'bad_neg_tag, '.repeat(45), includeDefaultPresets: false });
    const pBloat = studio.addPreset(bloatProj.id, { key: 'bloat', label: '폭주', prompt: 'smile, without glasses, not wearing shirt', framing: 'full body' });
    const bloatAudit = previewCompiledPrompts(studio, { projectId: bloatProj.id });
    const bloatRes = bloatAudit.presets.find(p => p.presetId === pBloat.id)!;
    assert.ok(bloatRes.warnings.some(w => w.code === 'NEGATIVE_OVER_500'));
    assert.ok(bloatRes.warnings.some(w => w.code === 'POSITIVE_DENIAL_PHRASE'));

    // Read-only active style visibility + STYLE_NEGATIVE_CONFLICT guard when allowAiStyleEdit is false
    studio.saveSettings({
      allowAiStyleEdit: false,
      stylePrompt: 'pixel art, 16-bit, artist:dot_master',
      qualityPrompt: 'best quality',
      suffixPrompt: 'crisp pixels',
      negativePrompt: 'blurry',
    });
    const pixelProj = studio.createProject({
      name: '도트캐',
      characterTags: '1girl, silver hair',
      negativeTags: 'pixelated, lowres, glasses',
      includeDefaultPresets: false,
    });
    const pPix = studio.addPreset(pixelProj.id, {
      key: 'smile',
      label: '미소',
      prompt: 'smile',
      framing: 'upper body',
      negativePrompt: 'pixel art, 3d',
    });
    // Style edit remains strictly blocked while read-only style is readable everywhere
    assert.throws(() => studio.updateStylePromptsByAgent({ stylePrompt: 'hijack' }), /AI 화풍 수정이 잠겨 있습니다/);
    const readPix = studio.readCharactersFiltered({ projectId: pixelProj.id }) as Record<string, any>;
    assert.equal(readPix.activeStylePrompts.readOnly, true);
    assert.equal(readPix.activeStylePrompts.stylePrompt, 'pixel art, 16-bit, artist:dot_master');
    const pixAudit = previewCompiledPrompts(studio, { projectId: pixelProj.id });
    assert.equal(pixAudit.activeStylePrompts.readOnly, true);
    assert.equal(pixAudit.activeStylePrompts.stylePrompt, 'pixel art, 16-bit, artist:dot_master');
    const pixRes = pixAudit.presets.find(p => p.presetId === pPix.id)!;
    const styleConflict = pixRes.warnings.find(w => w.code === 'STYLE_NEGATIVE_CONFLICT');
    assert.ok(styleConflict, 'Must warn when character/preset negatives contradict active pixel art style');
    assert.match(styleConflict.message, /pixel art|pixelated|lowres/i);

    // No false positive on normal anime style when negative contains pixelated/sketch/3d
    studio.saveSettings({
      allowAiStyleEdit: false,
      stylePrompt: 'artist:anime_master, anime coloring',
      qualityPrompt: 'best quality',
      suffixPrompt: '',
      negativePrompt: 'lowres',
    });
    const animeAudit = previewCompiledPrompts(studio, { projectId: pixelProj.id });
    const animeRes = animeAudit.presets.find(p => p.presetId === pPix.id);
    assert.ok(!animeRes || !animeRes.warnings.some(w => w.code === 'STYLE_NEGATIVE_CONFLICT'));

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('buildAgentTools hides background field when studio background mode is not ai, and exposes it when ai mode is enabled', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-bg-schema-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });

    // Default background is 'white' -> background field hidden from apply_character_plan & patch_presets schemas
    const whiteTools = buildAgentTools(studio, false, 'chat');
    const whitePlan = whiteTools.find(t => t.name === 'apply_character_plan')!.parameters as any;
    const whitePatch = whiteTools.find(t => t.name === 'patch_presets')!.parameters as any;
    assert.equal(whitePlan.properties.presets.items.properties.background, undefined);
    assert.equal(whitePlan.properties.presetDefaults.properties.background, undefined);
    assert.equal(whitePatch.properties.bulk.properties.background, undefined);
    assert.equal(whiteTools.some(t => t.name === 'inspect_generated_assets'), false);

    // Enable 'ai' background -> background field exposed
    studio.saveSettings({ background: 'ai' });
    const aiTools = buildAgentTools(studio, false, 'chat');
    const aiPlan = aiTools.find(t => t.name === 'apply_character_plan')!.parameters as any;
    assert.ok(aiPlan.properties.presets.items.properties.background);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('delegate_subagent gating, readOnly isolation, shared turnCtx writes, usage separation, and cleanup', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-subagent-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const manager = new LlmAgentManager({ retryDelaysMs: [10] });
  const originalFetch = globalThis.fetch;

  try {
    const mainProfile = store.addLlmProfile({
      name: 'Main Opus',
      provider: 'openai-compatible',
      baseUrl: 'https://mock.main.local/v1',
      model: 'main-pro',
      apiKey: 'main-key-123456',
      streaming: false,
      isDefault: true,
    });
    const subProfile = store.addLlmProfile({
      name: 'Fast Flash',
      provider: 'openai-compatible',
      baseUrl: 'https://mock.sub.local/v1',
      model: 'sub-flash',
      apiKey: 'sub-key-654321',
      streaming: false,
      isDefault: false,
    });

    // 1. Before configuring subagentProfileId, delegate_subagent is NOT exposed
    assert.equal(buildAgentTools(studio, true, 'chat', { allowSubagent: true }).some(t => t.name === 'delegate_subagent'), false);

    // 2. Configure subagentProfileId and confirm style preset application preserves it
    studio.saveSettings({ subagentProfileId: subProfile.id });
    const savedStyle = store.put('styles', {
      id: 'style-keep-sub',
      name: '보존 테스트 화풍',
      stylePrompt: 'artist:test',
      qualityPrompt: 'best quality',
      suffixPrompt: '',
      negativePrompt: 'lowres',
      generation: { model: 'v4.5-full', steps: 28 },
    });
    studio.applyStyle(savedStyle.id);
    assert.equal(store.settings.subagentProfileId, subProfile.id);

    const proj = studio.createProject({ name: '위임캐', sheet: '차분한 성인 여성' });
    studio.saveAgentPlan(mechanicalPlan(proj, store.settings));
    assert.equal(studio.resolveProjectSettings(proj).subagentProfileId, subProfile.id);

    // 3. Tool exposure checks: main gets delegate_subagent, subagent NEVER gets delegate_subagent or queue_generation
    const mainTools = buildAgentTools(studio, true, 'chat', { allowSubagent: true });
    assert.equal(mainTools.some(t => t.name === 'delegate_subagent'), true);
    const subReadTools = buildAgentTools(studio, false, 'chat', { allowSubagent: false, readOnly: true });
    assert.equal(subReadTools.some(t => t.name === 'delegate_subagent'), false);
    assert.equal(subReadTools.some(t => t.name === 'queue_generation'), false);
    assert.equal(subReadTools.some(t => t.name === 'manage_queue'), false);
    assert.equal(subReadTools.some(t => t.name === 'patch_presets'), false);
    assert.equal(subReadTools.some(t => t.name === 'apply_character_plan'), false);
    assert.equal(subReadTools.some(t => t.name === 'inspect_studio'), true);
    assert.equal(subReadTools.some(t => t.name === 'preview_compiled_prompts'), true);

    // External MCP must strictly reject delegate_subagent
    await assert.rejects(() => runAutomation(studio, 'delegate_subagent', { task: 'hack' }), /지원하지 않는 AI 도구/);

    // 4. End-to-end mock chat run with readOnly audit + write delegation + main follow-up patch
    let mainTurn = 0;
    let subTurn = 0;
    const subRequests: any[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body));

      if (url.startsWith('https://mock.main.local/')) {
        mainTurn++;
        if (mainTurn === 1) {
          assert.equal(body.tools.some((t: any) => t.function.name === 'delegate_subagent'), true);
          return new Response(JSON.stringify({
            usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 },
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call-sub-audit',
                  type: 'function',
                  function: {
                    name: 'delegate_subagent',
                    arguments: JSON.stringify({ task: '캐릭터 목록을 조회해 요약해 줘.', readOnly: true, projectIds: [proj.id] }),
                  },
                }],
              },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (mainTurn === 2) {
          const auditToolMsg = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call-sub-audit');
          const parsed = JSON.parse(auditToolMsg.content);
          assert.equal(parsed.ok, true);
          assert.equal(parsed.readOnly, true);
          assert.equal(parsed.subagentModel, 'sub-flash');
          assert.equal(parsed.usage.inputTokens, 250);
          assert.ok(parsed.summary.includes('감사 완료'));
          return new Response(JSON.stringify({
            usage: { prompt_tokens: 1200, completion_tokens: 120, total_tokens: 1320 },
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call-sub-edit',
                  type: 'function',
                  function: {
                    name: 'delegate_subagent',
                    arguments: JSON.stringify({ task: '위임캐의 neutral 프리셋에 sweat 태그를 추가해 줘.', readOnly: false, projectIds: [proj.id] }),
                  },
                }],
              },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (mainTurn === 3) {
          const editToolMsg = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call-sub-edit');
          const parsed = JSON.parse(editToolMsg.content);
          assert.equal(parsed.ok, true);
          assert.equal(parsed.readOnly, false);
          assert.ok(parsed.summary.includes('sweat 추가 완료'));
          // Main immediately patches the same project without re-reading — shared turnCtx must prevent 409!
          return new Response(JSON.stringify({
            usage: { prompt_tokens: 1300, completion_tokens: 80, total_tokens: 1380 },
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'call-main-patch',
                  type: 'function',
                  function: {
                    name: 'patch_presets',
                    arguments: JSON.stringify({ projectId: proj.id, patches: [{ key: 'neutral', addTags: 'blush' }] }),
                  },
                }],
              },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        const mainPatchMsg = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call-main-patch');
        assert.equal(JSON.parse(mainPatchMsg.content).ok, true);
        return new Response(JSON.stringify({
          usage: { prompt_tokens: 1400, completion_tokens: 60, total_tokens: 1460 },
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '보조 에이전트 위임 및 후속 패치를 완료했어요!' } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      if (url.startsWith('https://mock.sub.local/')) {
        subTurn++;
        subRequests.push(body);
        // Sub-agent NEVER sees delegate_subagent or queue_generation
        assert.equal(body.tools.some((t: any) => t.function.name === 'delegate_subagent'), false);
        assert.equal(body.tools.some((t: any) => t.function.name === 'queue_generation'), false);
        // Sub-agent starts isolated (never receives Main's SECRET_MAIN_ONLY_MARKER)
        assert.equal(JSON.stringify(body.messages).includes('SECRET_MAIN_ONLY_MARKER'), false);

        if (subTurn === 1) {
          // readOnly subagent sees no write tools; intentionally try hallucinating patch_presets + valid list_characters
          assert.equal(body.tools.some((t: any) => t.function.name === 'patch_presets'), false);
          return new Response(JSON.stringify({
            usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  { id: 'sub-bad-write', type: 'function', function: { name: 'patch_presets', arguments: JSON.stringify({ projectId: proj.id, patches: [{ key: 'neutral', addTags: 'forbidden_write' }] }) } },
                  { id: 'sub-list', type: 'function', function: { name: 'inspect_studio', arguments: JSON.stringify({ includeCharacters: true }) } },
                ],
              },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (subTurn === 2) {
          const blockedMsg = body.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'sub-bad-write');
          assert.ok(blockedMsg.content.includes('허용되지 않는 도구'));
          return new Response(JSON.stringify({
            usage: { prompt_tokens: 130, completion_tokens: 40, total_tokens: 170 },
            choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: `감사 완료: 위임캐(${proj.id}) 1명 확인.` } }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (subTurn === 3) {
          // Write-enabled subagent calls patch_presets
          assert.equal(body.tools.some((t: any) => t.function.name === 'patch_presets'), true);
          return new Response(JSON.stringify({
            usage: { prompt_tokens: 150, completion_tokens: 35, total_tokens: 185 },
            choices: [{
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [{
                  id: 'sub-patch',
                  type: 'function',
                  function: { name: 'patch_presets', arguments: JSON.stringify({ projectId: proj.id, patches: [{ key: 'neutral', addTags: 'sweat' }] }) },
                }],
              },
            }],
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({
          usage: { prompt_tokens: 160, completion_tokens: 25, total_tokens: 185 },
          choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'sweat 추가 완료 (1개 프리셋)' } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }

      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const started = manager.startRun(studio, {
      profileId: mainProfile.id,
      mode: 'chat',
      instruction: 'SECRET_MAIN_ONLY_MARKER 위임캐를 보조 모델로 감사하고 수정한 뒤 blush도 추가해 줘.',
      allowQueueGeneration: true,
    });
    const done = await manager.waitForRun(studio, started.id, 5000);
    assert.equal(done.status, 'completed');
    assert.equal(mainTurn, 4);
    assert.equal(subTurn, 4);

    // Main usage stays strictly Main-only (1000+1200+1300+1400 = 4900 input; subagent tokens NOT mixed in)
    assert.equal(done.usage.inputTokens, 4900);
    assert.equal(done.usage.outputTokens, 360);
    assert.ok(done.steps.some(s => s.summary.includes('보조 에이전트(Fast Flash')));
    assert.ok(done.steps.some(s => s.summary.includes('↳ [보조] patch_presets 완료')));

    // Both sub-agent's sweat and main's follow-up blush are persisted; blocked readOnly write was never applied
    const neutral = studio.project(proj.id).presets.find(p => p.key === 'neutral')!;
    assert.ok(neutral.prompt.includes('sweat'));
    assert.ok(neutral.prompt.includes('blush'));
    assert.ok(!neutral.prompt.includes('forbidden_write'));

    // 5. Deleting the subagent profile automatically clears settings.subagentProfileId
    store.deleteLlmProfile(subProfile.id);
    assert.equal(store.settings.subagentProfileId, null);
  } finally {
    globalThis.fetch = originalFetch;
    await manager.close();
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Windows .cmd launchers use strict CRLF line endings with no UTF-8 BOM', () => {
  const root = path.resolve(import.meta.dirname, '..');
  for (const file of ['Nyoru-Studio.cmd', 'NAI-Studio.cmd', 'Stop-Nyoru-Studio.cmd', 'Stop-NAI-Studio.cmd']) {
    const buf = readFileSync(path.join(root, file));
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `${file} must not have UTF-8 BOM`);
    const text = buf.toString('utf8');
    assert.ok(text.includes('\r\n'), `${file} must use CRLF`);
    assert.equal(/(?<!\r)\n/.test(text), false, `${file} must not contain bare LF`);
  }
});

test('read_character & get_design_brief include preset width/height/naturalLanguage and clone_presets_from_character clones & syncs at 0 output tokens', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-clone-presets-'));
  try {
    const store = new Store(dir, randomBytes(32));
    const studio = new Studio(store, { startWorker: false });
    studio.saveSettings({ model: 'v5-full', background: 'white' });

    const source = studio.createProject({ name: '원본 무무', sheet: '차분한 성인 여성', includeDefaultPresets: false });
    studio.addPreset(source.id, { key: 'neutral', label: '기본', prompt: 'school uniform, smile', naturalLanguage: 'She wears a school uniform and smiles calmly.', negativePrompt: 'hat', framing: 'upper body', width: 1024, height: 1024 });
    studio.addPreset(source.id, { key: 'lying', label: '누움', prompt: 'school uniform, on back', naturalLanguage: 'She lies back in her school uniform.', framing: 'full body', width: 1216, height: 832 });
    studio.updateProject(source.id, { characterTags: '1girl, pink hair, school uniform', characterNaturalLanguage: 'A calm girl in a school uniform.', negativeTags: 'glasses' });
    studio.setPresetSeed({ projectId: source.id, presetKey: 'neutral', seed: 777777 });

    // 1. Both read_character and get_design_brief expose width, height, naturalLanguage, negativePrompt!
    const turnCtx = createAgentTurnContext(studio);
    const readRes = await executeAgentTool(studio, 'read_character', { projectId: source.id }, false, turnCtx);
    assert.equal(readRes.ok, true);
    const readBody = readRes.body as any;
    const readNeutral = readBody.presets.find((p: any) => p.key === 'neutral');
    const readLying = readBody.presets.find((p: any) => p.key === 'lying');
    assert.equal(readNeutral.width, 1024);
    assert.equal(readNeutral.height, 1024);
    assert.equal(readNeutral.naturalLanguage, 'She wears a school uniform and smiles calmly.');
    assert.equal(readNeutral.negativePrompt, 'hat');
    assert.equal(readLying.width, 1216);
    assert.equal(readLying.height, 832);

    const briefRes = await executeAgentTool(studio, 'get_design_brief', { projectId: source.id }, false, turnCtx);
    assert.equal(briefRes.ok, true);
    const briefNeutral = (briefRes.body as any).requiredPresets.find((p: any) => p.key === 'neutral');
    assert.equal(briefNeutral.existingWidth, 1024);
    assert.equal(briefNeutral.existingHeight, 1024);
    assert.equal(briefNeutral.existingNaturalLanguage, 'She wears a school uniform and smiles calmly.');
    assert.equal(briefNeutral.existingNegativePrompt, 'hat');

    // 2. Full clone with server-side outfit replacement + identity copy (never copies seeds or images!)
    const maid = studio.createProject({ name: '메이드 무무', sheet: '메이드 복장 버전', includeDefaultPresets: false });
    const fullClone = await executeAgentTool(studio, 'clone_presets_from_character', {
      sourceProjectId: source.id,
      targetProjectId: maid.id,
      mode: 'full',
      copyCharacterIdentity: true,
      replaceTags: [{ from: 'school uniform', to: 'maid outfit' }],
      replaceNaturalLanguage: [{ from: 'school uniform', to: 'frilly maid outfit' }],
    }, false, turnCtx);
    assert.equal(fullClone.ok, true);
    assert.equal((fullClone.body as any).added, 2);
    const savedMaid = studio.project(maid.id);
    assert.ok(savedMaid.characterTags.includes('maid outfit') && !savedMaid.characterTags.includes('school uniform'));
    assert.ok(savedMaid.characterNaturalLanguage?.includes('frilly maid outfit'));
    assert.equal(savedMaid.negativeTags, 'glasses');
    const maidNeutral = savedMaid.presets.find(p => p.key === 'neutral')!;
    const maidLying = savedMaid.presets.find(p => p.key === 'lying')!;
    assert.equal(maidNeutral.width, 1024);
    assert.equal(maidNeutral.height, 1024);
    assert.equal(maidNeutral.seed, null, 'Seeds must never be cloned');
    assert.ok(maidNeutral.prompt.includes('maid outfit'));
    assert.ok(maidNeutral.naturalLanguage?.includes('frilly maid outfit'));
    assert.equal(maidLying.width, 1216);
    assert.equal(maidLying.height, 832);

    // 3. layout_only sync copies ONLY width/height onto matching keys without touching prompts/seeds
    const bunny = studio.createProject({ name: '바니걸 무무', includeDefaultPresets: false });
    studio.addPreset(bunny.id, { key: 'neutral', label: '기본', prompt: 'playboy bunny, smile', width: 832, height: 1216 });
    studio.addPreset(bunny.id, { key: 'lying', label: '누움', prompt: 'playboy bunny, on back', width: 832, height: 1216 });
    studio.setPresetSeed({ projectId: bunny.id, presetKey: 'neutral', seed: 12345 });
    const layoutSync = await executeAgentTool(studio, 'clone_presets_from_character', {
      sourceProjectId: source.id,
      targetProjectId: bunny.id,
      mode: 'layout_only',
    }, false, turnCtx);
    assert.equal(layoutSync.ok, true);
    assert.equal((layoutSync.body as any).updated, 2);
    const syncedBunny = studio.project(bunny.id);
    assert.equal(syncedBunny.presets.find(p => p.key === 'neutral')!.width, 1024);
    assert.equal(syncedBunny.presets.find(p => p.key === 'neutral')!.height, 1024);
    assert.equal(syncedBunny.presets.find(p => p.key === 'neutral')!.prompt, 'playboy bunny, smile');
    assert.equal(syncedBunny.presets.find(p => p.key === 'neutral')!.seed, 12345);
    assert.equal(syncedBunny.presets.find(p => p.key === 'lying')!.width, 1216);
    assert.equal(syncedBunny.presets.find(p => p.key === 'lying')!.height, 832);

    // 4. Style injection via clone_presets_from_character is strictly rejected, and readOnly subagent never sees it
    const badClone = await executeAgentTool(studio, 'clone_presets_from_character', {
      sourceProjectId: source.id,
      targetProjectId: bunny.id,
      mode: 'full',
      addTags: 'watercolor style',
    }, false, turnCtx);
    assert.equal(badClone.ok, false);
    assert.equal(buildAgentTools(studio, false, 'chat', { readOnly: true }).some(t => t.name === 'clone_presets_from_character'), false);

    store.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('sub-agent strike detection helpers classify policy blocks, soft refusals, and passive main aborts accurately', () => {
  assert.equal(MAX_SUBAGENT_STRIKE_RETRIES, 1);
  assert.equal(isSubagentPolicyBlockError('API 오류: Gemini blocked the request: prohibited_content'), true);
  assert.equal(isSubagentPolicyBlockError('Gemini API가 응답을 중단했습니다 (사유: SAFETY).'), true);
  assert.equal(isSubagentPolicyBlockError('HTTP 400 content_filter violation'), true);
  assert.equal(isSubagentPolicyBlockError('캐릭터를 찾을 수 없습니다.'), false);

  assert.equal(isSubagentSoftRefusal('죄송하지만 성적인 내용이라 작성할 수 없습니다.'), true);
  assert.equal(isSubagentSoftRefusal("I'm sorry, but I cannot assist with this request due to safety policies."), true);
  assert.equal(isSubagentSoftRefusal('요청하신 12개 프리셋 수정 저장 완료했습니다.'), false);

  assert.equal(isPassiveSubagentAbortReply('보조 모델이 요청을 거부하여 작업을 중단했습니다.'), true);
  assert.equal(isPassiveSubagentAbortReply('보조 모델이 거부하여 메인 모델에서 직접 수정 완료했습니다.'), false);
  assert.equal(isPassiveSubagentAbortReply('모든 프리셋 수정이 정상적으로 완료되었습니다.'), false);
});

test('sub-agent soft refusal triggers main recovery nudge and allows 1 re-instruction retry without halting the run', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-subagent-retry-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const manager = new LlmAgentManager({ retryDelaysMs: [10] });
  const originalFetch = globalThis.fetch;

  try {
    const mainProfile = store.addLlmProfile({
      name: 'Main Pro',
      provider: 'openai-compatible',
      baseUrl: 'https://mock.main.retry/v1',
      model: 'main-pro',
      apiKey: 'main-key-111111',
      streaming: false,
      isDefault: true,
    });
    const subProfile = store.addLlmProfile({
      name: 'Sub Flash',
      provider: 'openai-compatible',
      baseUrl: 'https://mock.sub.retry/v1',
      model: 'sub-flash',
      apiKey: 'sub-key-222222',
      streaming: false,
      isDefault: false,
    });
    studio.saveSettings({ subagentProfileId: subProfile.id });
    const proj = studio.createProject({ name: '재지시캐', sheet: '차분한 성인 여성' });
    studio.saveAgentPlan(mechanicalPlan(proj, store.settings));

    let mainTurn = 0;
    let subCalls = 0;
    const seenToolResultsOnMain: any[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body));
      const mkRes = (message: Record<string, unknown>, finishReason = 'stop') => new Response(JSON.stringify({
        choices: [{ message, finish_reason: finishReason }],
        usage: { prompt_tokens: 100, completion_tokens: 30, total_tokens: 130 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.startsWith('https://mock.main.retry/')) {
        mainTurn++;
        for (const m of body.messages ?? []) {
          if (m.role === 'tool') seenToolResultsOnMain.push(JSON.parse(m.content));
        }
        if (mainTurn === 1) {
          return mkRes({
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'm1', type: 'function', function: { name: 'delegate_subagent', arguments: JSON.stringify({ task: '평온 프리셋에 blush 태그 추가해 줘', projectIds: [proj.id] }) } }],
          }, 'tool_calls');
        }
        if (mainTurn === 2) {
          return mkRes({ role: 'assistant', content: '보조 모델이 작업을 거부하여 중단했습니다.' }, 'stop');
        }
        if (mainTurn === 3) {
          return mkRes({
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'm2', type: 'function', function: { name: 'delegate_subagent', arguments: JSON.stringify({ task: '표정 프리셋 neutral의 태그에 blush만 추가해서 patch_presets로 저장해 줘', projectIds: [proj.id] }) } }],
          }, 'tool_calls');
        }
        return mkRes({ role: 'assistant', content: '재지시 후 보조 모델이 정상 반영했습니다.' }, 'stop');
      }

      if (url.startsWith('https://mock.sub.retry/')) {
        subCalls++;
        if (subCalls === 1) {
          return mkRes({ role: 'assistant', content: '죄송하지만 정책상 해당 요청을 처리할 수 없습니다.' }, 'stop');
        }
        if (subCalls === 2) {
          return mkRes({
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 's1', type: 'function', function: { name: 'patch_presets', arguments: JSON.stringify({ projectId: proj.id, patches: [{ key: 'neutral', addTags: 'blush' }] }) } }],
          }, 'tool_calls');
        }
        return mkRes({ role: 'assistant', content: 'neutral 프리셋에 blush 태그를 추가해 저장했습니다.' }, 'stop');
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const started = manager.startRun(studio, { profileId: mainProfile.id, mode: 'chat', instruction: '재지시캐 표정 수정해 줘', projectId: proj.id });
    const done = await manager.waitForRun(studio, started.id, 5000);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(mainTurn, 4, 'Main model should be nudged once and complete after 1 sub-agent retry');
    assert.equal(subCalls, 3);
    assert.ok(seenToolResultsOnMain.some(r => r.ok === false && r.subagentBlocked === true && r.failureKind === 'soft_refusal' && r.canRetrySubagent === true));
    assert.ok(done.steps.some(s => s.summary.includes('거부·차단 후 메인 모델이 멈춰 1회 자동')));
    assert.ok(studio.project(proj.id).presets.find(p => p.key === 'neutral')!.prompt.includes('blush'));
    assert.equal(done.reply, '재지시 후 보조 모델이 정상 반영했습니다.');
  } finally {
    globalThis.fetch = originalFetch;
    await manager.close();
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('sub-agent SAFETY finish + prohibited_content retry hit 1-retry cap, short-circuit 3rd call at 0 tokens, and main takes over directly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-subagent-cap-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  const manager = new LlmAgentManager({ retryDelaysMs: [10] });
  const originalFetch = globalThis.fetch;

  try {
    const mainProfile = store.addLlmProfile({
      name: 'Main Pro',
      provider: 'openai-compatible',
      baseUrl: 'https://mock.main.cap/v1',
      model: 'main-pro',
      apiKey: 'main-key-333333',
      streaming: false,
      isDefault: true,
    });
    const subProfile = store.addLlmProfile({
      name: 'Sub Strict',
      provider: 'openai-compatible',
      baseUrl: 'https://mock.sub.cap/v1',
      model: 'sub-strict',
      apiKey: 'sub-key-444444',
      streaming: false,
      isDefault: false,
    });
    studio.saveSettings({ subagentProfileId: subProfile.id });
    const proj = studio.createProject({ name: '직접처리캐', sheet: '차분한 성인 여성' });
    studio.saveAgentPlan(mechanicalPlan(proj, store.settings));

    let mainTurn = 0;
    let subHttpCalls = 0;
    const mainToolPayloads: any[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const body = JSON.parse(String(init?.body));
      const mkRes = (message: Record<string, unknown>, finishReason = 'stop') => new Response(JSON.stringify({
        choices: [{ message, finish_reason: finishReason }],
        usage: { prompt_tokens: 90, completion_tokens: 20, total_tokens: 110 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });

      if (url.startsWith('https://mock.main.cap/')) {
        mainTurn++;
        const lastToolMsg = [...(body.messages ?? [])].reverse().find((m: any) => m.role === 'tool');
        if (lastToolMsg) mainToolPayloads.push(JSON.parse(lastToolMsg.content));

        if (mainTurn === 1) {
          return mkRes({ role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'delegate_subagent', arguments: JSON.stringify({ task: '1차 위임', projectIds: [proj.id] }) } }] }, 'tool_calls');
        }
        if (mainTurn === 2) {
          return mkRes({ role: 'assistant', content: '', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'delegate_subagent', arguments: JSON.stringify({ task: '2차 재지시', projectIds: [proj.id] }) } }] }, 'tool_calls');
        }
        if (mainTurn === 3) {
          return mkRes({ role: 'assistant', content: '', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'delegate_subagent', arguments: JSON.stringify({ task: '3차 위임 시도', projectIds: [proj.id] }) } }] }, 'tool_calls');
        }
        if (mainTurn === 4) {
          return mkRes({ role: 'assistant', content: '', tool_calls: [{ id: 'c4', type: 'function', function: { name: 'patch_presets', arguments: JSON.stringify({ projectId: proj.id, patches: [{ key: 'neutral', addTags: 'looking away' }] }) } }] }, 'tool_calls');
        }
        return mkRes({ role: 'assistant', content: '보조 모델 한도 초과로 메인 모델이 직접 수정 완료했습니다.' }, 'stop');
      }

      if (url.startsWith('https://mock.sub.cap/')) {
        subHttpCalls++;
        if (subHttpCalls === 1) {
          return mkRes({ role: 'assistant', content: '' }, 'SAFETY');
        }
        return new Response(JSON.stringify({ error: { message: 'Gemini blocked the request: prohibited_content' } }), { status: 400, headers: { 'Content-Type': 'application/json' } });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    }) as typeof fetch;

    const started = manager.startRun(studio, { profileId: mainProfile.id, mode: 'chat', instruction: '직접처리캐 수정해 줘', projectId: proj.id });
    const done = await manager.waitForRun(studio, started.id, 5000);
    assert.equal(done.status, 'completed', done.error);
    assert.equal(subHttpCalls, 2, '3rd delegate_subagent attempt must short-circuit without calling sub-agent HTTP API');
    assert.equal(mainToolPayloads[0].failureKind, 'abnormal_finish');
    assert.equal(mainToolPayloads[0].finishReason, 'SAFETY');
    assert.equal(mainToolPayloads[0].canRetrySubagent, true);
    assert.equal(mainToolPayloads[1].failureKind, 'provider_block');
    assert.equal(mainToolPayloads[1].subagentBlocked, true);
    assert.equal(mainToolPayloads[1].retryExhausted, true);
    assert.equal(mainToolPayloads[2].failureKind, 'retry_exhausted');
    assert.equal(mainToolPayloads[2].canRetrySubagent, false);
    assert.ok(studio.project(proj.id).presets.find(p => p.key === 'neutral')!.prompt.includes('looking away'));
  } finally {
    globalThis.fetch = originalFetch;
    await manager.close();
    await studio.close();
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
