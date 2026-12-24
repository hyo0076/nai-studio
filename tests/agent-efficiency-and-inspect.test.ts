import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
import { runAutomation } from '../src/server/index.js';
import { LlmAgentManager } from '../src/server/llm-agent.js';
import { previewCompiledPrompts } from '../src/server/prompt-audit.js';
import { buildAgentTools } from '../src/server/llm-tools.js';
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
    assert.equal(subReadTools.some(t => t.name === 'patch_presets'), false);
    assert.equal(subReadTools.some(t => t.name === 'apply_character_plan'), false);
    assert.equal(subReadTools.some(t => t.name === 'list_characters'), true);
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
                  { id: 'sub-list', type: 'function', function: { name: 'list_characters', arguments: JSON.stringify({}) } },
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
