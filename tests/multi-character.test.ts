import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { Store } from '../src/server/store.js';
import { Studio, composePrompt } from '../src/server/studio.js';
import { buildPayload } from '../src/server/novelai.js';
import { runAutomation } from '../src/server/index.js';
import { designSourceFingerprint, promptContextFingerprint } from '../src/server/design.js';
import type { Project } from '../src/shared/types.js';

const baseDesign = {
  concept: '분홍 단발의 발랄한 마법사.',
  naturalLanguage: '',
  sourceFacts: ['분홍 단발'],
  inferences: [{ decision: '초록 눈', reason: '대비감' }],
  identity: {
    body: { description: '보통 체형', tags: '1girl' },
    face: { description: '부드러운 인상', tags: '' },
    hair: { description: '분홍 단발', tags: 'pink hair, short hair' },
    eyes: { description: '초록 눈', tags: 'green eyes' },
    skin: { description: '밝은 피부', tags: '' },
    outfit: { description: '교복', tags: 'school uniform' },
    accessories: { description: '없음', tags: '' },
  },
  personality: {
    disposition: '밝음',
    socialBehavior: '친근함',
    emotionalTension: '없음',
    expressionHabits: ['미소'],
  },
};

test('MCP create_character creates empty presets by default and supports includeDefaultPresets opt-in', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-mcp-empty-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  try {
    const emptyChar = await runAutomation(studio, 'create_character', {
      name: '빈프리셋캐',
      sheet: '파란 머리의 검사.',
    }) as Project;
    assert.equal(emptyChar.presets.length, 0, 'MCP create_character should default to empty presets');

    const withDefaults = await runAutomation(studio, 'create_character', {
      name: '기본16캐',
      sheet: '빨간 머리의 마법사.',
      includeDefaultPresets: true,
    }) as Project;
    assert.equal(withDefaults.presets.length, 16, 'includeDefaultPresets: true should create 16 default slots');
  } finally {
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('Hybrid multi-character compiles Base + Char 1..N into NovelAI v4_prompt without moving linked character references', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-multi-char-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  try {
    studio.saveSettings({ model: 'v5-full', stylePrompt: 'artist:nyoru', qualityPrompt: 'best quality', negativePrompt: 'lowres' });
    const png = await sharp({ create: { width: 64, height: 64, channels: 4, background: '#ff88bb' } }).png().toBuffer();

    // Create Character B (Luna) WITH a reference image of her own
    const luna = studio.createProject({
      name: '루나',
      characterTags: '1girl, silver hair, blue eyes, black dress',
      characterNaturalLanguage: 'She has long straight silver hair reaching her waist.',
      negativeTags: 'hat',
      includeDefaultPresets: false,
    });
    const lunaRef = await studio.saveAsset(luna.id, null, png, 'reference', 'luna-ref.png', false);
    studio.updateProject(luna.id, {
      references: [{ assetId: lunaRef.id, enabled: true, strength: 1, fidelity: 1, mode: 'character' }],
    });

    // Create Character A (Eris) with Luna registered as a default companionCharacter
    const eris = studio.createProject({
      name: '에리스',
      characterTags: '1girl, pink hair, green eyes, white blouse',
      characterNaturalLanguage: 'She has fluffy pink bob hair.',
      negativeTags: 'glasses',
      companionCharacters: [{ name: '루나', linkedProjectId: luna.id, characterTags: 'ribbon' }],
      includeDefaultPresets: false,
    });
    const compId = eris.companionCharacters![0]!.id;

    // 1. Duo preset inheriting companion Luna (AI auto placement: use_coords=false)
    const duoPreset = studio.addPreset(eris.id, {
      key: 'hug',
      label: '포옹 투샷',
      basePrompt: '2girls, cafe, warm sunlight',
      framing: 'cowboy shot',
      prompt: 'smile, source#hugging',
      naturalLanguage: 'Eris wraps her arms around Luna cheerfully.',
      negativePrompt: 'frown',
      characters: [{ companionId: compId, prompt: 'blush, target#hugging', naturalLanguage: 'Luna blushes slightly as she leans in.', negativePrompt: 'angry' }],
    });

    const latestEris = studio.project(eris.id);
    const composedDuo = composePrompt(store.settings, latestEris, duoPreset, pid => store.get<Project>('projects', pid));
    assert.equal(composedDuo.useCoords, false, 'Without explicit coordinates, multi-character uses AI auto placement');
    assert.equal(composedDuo.characterPrompts?.length, 2);
    assert.ok(composedDuo.basePrompt?.includes('2girls, cafe, warm sunlight'));
    assert.ok(composedDuo.characterPrompts![0]!.prompt.includes('pink hair'));
    assert.ok(composedDuo.characterPrompts![0]!.prompt.includes('source#hugging'));
    assert.ok(composedDuo.characterPrompts![1]!.prompt.includes('silver hair, blue eyes, black dress, ribbon, blush, target#hugging'));
    assert.ok(composedDuo.characterPrompts![1]!.prompt.includes('She has long straight silver hair reaching her waist.'));
    assert.ok(composedDuo.characterPrompts![1]!.uc?.includes('hat'));
    assert.ok(composedDuo.characterPrompts![1]!.uc?.includes('angry'));

    // Build actual NovelAI payload and verify char_captions
    const payload = await buildPayload({
      settings: store.settings,
      prompt: composedDuo.prompt,
      negativePrompt: composedDuo.negativePrompt,
      basePrompt: composedDuo.basePrompt,
      baseNegativePrompt: composedDuo.baseNegativePrompt,
      characterPrompts: composedDuo.characterPrompts,
      useCoords: composedDuo.useCoords,
      seed: 12345,
      references: [],
    });
    const v4Prompt = payload.parameters.v4_prompt as { use_coords: boolean; caption: { base_caption: string; char_captions: Array<{ char_caption: string; centers: Array<{ x: number; y: number }> }> } };
    assert.equal(v4Prompt.use_coords, false);
    assert.equal(v4Prompt.caption.char_captions.length, 2);
    assert.ok(v4Prompt.caption.base_caption.includes('2girls, cafe, warm sunlight'));
    assert.ok(v4Prompt.caption.char_captions[1]!.char_caption.includes('silver hair'));

    // Enqueue job and verify Luna's reference was NEVER moved/copied into Eris's job
    studio.enqueue({ projectIds: [eris.id], presetIds: [duoPreset.id] });
    const jobs = store.list<{ references: unknown[]; characterPrompts?: unknown[] }>('jobs');
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0]!.references.length, 0, 'Linked companion references must NOT be copied/merged automatically');
    assert.equal(jobs[0]!.characterPrompts?.length, 2);

    // 2. Solo preset disabling the default companion (enabled: false) + adding a preset-only extra character with manual coords
    const soloPreset = studio.addPreset(eris.id, {
      key: 'solo',
      label: '단독 컷',
      prompt: 'peace sign, smile',
      characters: [{ companionId: compId, enabled: false, prompt: '' }],
    });
    const composedSolo = composePrompt(store.settings, studio.project(eris.id), soloPreset, pid => store.get<Project>('projects', pid));
    assert.equal(composedSolo.characterPrompts, undefined, 'Disabling all companions cleanly reverts preset to single-character mode');

    // 3. Preset-only extra character with manual coordinates
    const manualPreset = studio.addPreset(eris.id, {
      key: 'trio',
      label: '수동 배치 투샷',
      basePrompt: '1girl, 1boy',
      characterPosition: { x: 0.3, y: 0.5 },
      useCharacterCoords: true,
      prompt: 'smile, waving',
      characters: [
        { companionId: compId, enabled: false, prompt: '' },
        { name: '남주', prompt: '1boy, black hair, suit, calm', position: { x: 0.7, y: 0.5 } },
      ],
    });
    const composedManual = composePrompt(store.settings, studio.project(eris.id), manualPreset, pid => store.get<Project>('projects', pid));
    assert.equal(composedManual.useCoords, true);
    assert.equal(composedManual.characterPrompts?.length, 2);
    assert.deepEqual(composedManual.characterPrompts![0]!.center, { x: 0.3, y: 0.5 });
    assert.deepEqual(composedManual.characterPrompts![1]!.center, { x: 0.7, y: 0.5 });
  } finally {
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

test('AI apply_character_plan supports multi-character splitting and respects allowAiCharacterPosition gate', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-multi-ai-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  try {
    const partner = studio.createProject({ name: '파트너', characterTags: '1boy, black hair', includeDefaultPresets: false });
    const main = await runAutomation(studio, 'create_character', { name: '주인공', sheet: '분홍 단발 소녀.' }) as Project;
    assert.equal(main.presets.length, 0);

    // 1. With allowAiCharacterPosition=false, AI CAN split characters (AI auto-placement)
    const planNoCoords = {
      projectId: main.id,
      sourceRevision: main.revision,
      sourceFingerprint: designSourceFingerprint(main),
      targetModel: store.settings.model,
      promptContextFingerprint: promptContextFingerprint(store.settings),
      companionCharacters: [{ name: '파트너', linkedProjectId: partner.id }],
      design: baseDesign,
      presets: [{
        key: 'date',
        label: '데이트',
        interpretation: '둘이 손을 잡고 웃는다.',
        basePrompt: '1girl, 1boy, holding hands',
        framing: 'cowboy shot',
        prompt: 'smile, source#holding hands',
        characters: [{ linkedProjectId: partner.id, name: '파트너', prompt: 'gentle smile, target#holding hands' }],
      }],
    };
    const saved = studio.saveAgentPlan(planNoCoords);
    assert.equal(saved.companionCharacters?.length, 1);
    assert.equal(saved.presets.length, 1);
    assert.equal(saved.presets[0]!.basePrompt, '1girl, 1boy, holding hands');
    assert.equal(saved.presets[0]!.characters?.length, 1);

    // 2. With allowAiCharacterPosition=false, AI trying to set character slot position MUST fail
    const badPosPlan = {
      ...planNoCoords,
      sourceRevision: saved.revision,
      sourceFingerprint: designSourceFingerprint(saved),
      presets: [{
        ...planNoCoords.presets[0]!,
        characters: [{ linkedProjectId: partner.id, name: '파트너', prompt: 'smile', position: { x: 0.7, y: 0.5 } }],
      }],
    };
    assert.throws(() => studio.saveAgentPlan(badPosPlan), /인물 위치 조절 위임/);

    // 3. Turn ON allowAiCharacterPosition=true -> AI can set per-character coords & useCharacterCoords
    studio.saveSettings({ allowAiCharacterPosition: true });
    const latest = studio.project(main.id);
    const okPosPlan = {
      ...planNoCoords,
      sourceRevision: latest.revision,
      sourceFingerprint: designSourceFingerprint(latest),
      promptContextFingerprint: promptContextFingerprint(store.settings),
      presets: [{
        ...planNoCoords.presets[0]!,
        characterPosition: { x: 0.3, y: 0.5 },
        useCharacterCoords: true,
        characters: [{ linkedProjectId: partner.id, name: '파트너', prompt: 'smile', position: { x: 0.7, y: 0.5 } }],
      }],
    };
    const savedWithCoords = studio.saveAgentPlan(okPosPlan);
    assert.equal(savedWithCoords.presets[0]!.useCharacterCoords, true);
    assert.deepEqual(savedWithCoords.presets[0]!.characters![0]!.position, { x: 0.7, y: 0.5 });
  } finally {
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
