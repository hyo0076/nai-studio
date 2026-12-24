import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Store } from '../src/server/store.js';
import { Studio } from '../src/server/studio.js';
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
