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

test('Detached preset on a 2-character project cleanly supports 1 solo, 2 independent, 3, or up to 6 characters without leaking project companions', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'nai-multi-detach-'));
  const store = new Store(dir, randomBytes(32));
  const studio = new Studio(store, { startWorker: false });
  try {
    studio.saveSettings({ model: 'v5-full', stylePrompt: 'artist:nyoru', qualityPrompt: 'best quality', negativePrompt: 'lowres' });

    const charB = studio.createProject({
      name: '루나',
      characterTags: '1girl, silver hair, blue eyes, gothic dress',
      characterNaturalLanguage: 'Luna wears a black gothic dress.',
      negativeTags: 'hat',
      includeDefaultPresets: false,
    });
    const charC = studio.createProject({
      name: '세라',
      characterTags: '1girl, blonde hair, red eyes, blazer',
      includeDefaultPresets: false,
    });

    // 2-character project: Eris (Char 1) + Luna (default companion Char 2)
    const duoProject = studio.createProject({
      name: '에리스',
      characterTags: '1girl, pink hair, green eyes, school uniform',
      characterNaturalLanguage: 'Eris wears a school uniform.',
      negativeTags: 'glasses',
      companionCharacters: [{ name: '루나', linkedProjectId: charB.id, characterTags: 'black ribbon' }],
      includeDefaultPresets: false,
    });
    const compId = duoProject.companionCharacters![0]!.id;

    // 1. Detached 1-character solo preset (even with a dormant companion override kept for toggling back OFF)
    const soloDetached = studio.addPreset(duoProject.id, {
      key: 'solo_detached',
      label: '독립 1명',
      detachCharacterDesign: true,
      prompt: '1girl, solo, swimsuit, beach, laughing',
      naturalLanguage: 'A solo girl laughing on the beach.',
      characters: [{ companionId: compId, enabled: true, prompt: 'hidden companion prompt' }],
    });
    const composed1 = composePrompt(store.settings, studio.project(duoProject.id), soloDetached, pid => store.get<Project>('projects', pid));
    assert.equal(composed1.characterPrompts, undefined, 'Detached 1-char preset should compile as single-character without companion');
    assert.ok(composed1.prompt.includes('swimsuit, beach, laughing'));
    assert.equal(composed1.prompt.includes('school uniform'), false, 'Detached preset must exclude Character 1 shared outfit');
    assert.equal(composed1.prompt.includes('silver hair'), false, 'Detached preset must exclude project companion');
    assert.equal(composed1.prompt.includes('hidden companion prompt'), false, 'Detached preset must ignore companionId overrides');

    // 2. Detached 3-character preset (Char 1 standalone + Char 2 standalone + Char 3 linked studio character)
    const trioDetached = studio.addPreset(duoProject.id, {
      key: 'trio_detached',
      label: '독립 3명',
      detachCharacterDesign: true,
      basePrompt: '3girls, rooftop, sunset',
      prompt: '1girl, pink hair, white sundress, smiling',
      characters: [
        { companionId: compId, enabled: true, prompt: 'saved companion prompt' },
        { name: '캐릭터 2', prompt: '1girl, silver hair, blue sundress, waving' },
        { name: '세라', linkedProjectId: charC.id, prompt: 'peace sign, winking' },
      ],
    });
    const composed3 = composePrompt(store.settings, studio.project(duoProject.id), trioDetached, pid => store.get<Project>('projects', pid));
    assert.equal(composed3.characterPrompts?.length, 3);
    assert.ok(composed3.basePrompt?.includes('3girls, rooftop, sunset'));
    assert.ok(composed3.characterPrompts![0]!.prompt.includes('white sundress'));
    assert.equal(composed3.characterPrompts![0]!.prompt.includes('school uniform'), false);
    assert.ok(composed3.characterPrompts![1]!.prompt.includes('blue sundress'));
    assert.equal(composed3.characterPrompts![1]!.prompt.includes('gothic dress'), false);
    assert.ok(composed3.characterPrompts![2]!.prompt.includes('blonde hair, red eyes, blazer, peace sign, winking'));

    const payload3 = await buildPayload({
      settings: store.settings,
      prompt: composed3.prompt,
      negativePrompt: composed3.negativePrompt,
      basePrompt: composed3.basePrompt,
      baseNegativePrompt: composed3.baseNegativePrompt,
      characterPrompts: composed3.characterPrompts,
      useCoords: composed3.useCoords,
      seed: 42,
      references: [],
    });
    const v4Prompt3 = payload3.parameters.v4_prompt as { caption: { char_captions: Array<{ char_caption: string }> } };
    assert.equal(v4Prompt3.caption.char_captions.length, 3);

    // 3. Detached 6-character preset WITH preserved companion override (total 6 entries in preset.characters -> passes max(10))
    const sixDetached = studio.updatePreset(duoProject.id, soloDetached.id, {
      detachCharacterDesign: true,
      basePrompt: '6girls, stage',
      prompt: '1girl, red outfit, singing',
      characters: [
        { companionId: compId, enabled: true, prompt: 'preserved for non-detached' },
        { name: '', prompt: '1girl, blue outfit' },
        { name: '캐릭터 3', prompt: '1girl, yellow outfit' },
        { name: '캐릭터 4', prompt: '1girl, green outfit' },
        { name: '캐릭터 5', prompt: '1girl, purple outfit' },
        { name: '캐릭터 6', prompt: '1girl, white outfit' },
      ],
    });
    const composed6 = composePrompt(store.settings, studio.project(duoProject.id), sixDetached, pid => store.get<Project>('projects', pid));
    assert.equal(composed6.characterPrompts?.length, 6, 'Detached preset supports up to 6 characters even while preserving hidden companion overrides');

    // 4. Toggling detachCharacterDesign back OFF restores the original 2-character companion override cleanly
    const reattached = studio.updatePreset(duoProject.id, soloDetached.id, {
      detachCharacterDesign: false,
      characters: [{ companionId: compId, enabled: true, prompt: 'preserved for non-detached' }],
    });
    const composedReattached = composePrompt(store.settings, studio.project(duoProject.id), reattached, pid => store.get<Project>('projects', pid));
    assert.equal(composedReattached.characterPrompts?.length, 2);
    assert.ok(composedReattached.characterPrompts![0]!.prompt.includes('school uniform'));
    assert.ok(composedReattached.characterPrompts![1]!.prompt.includes('gothic dress'));
    assert.ok(composedReattached.characterPrompts![1]!.prompt.includes('preserved for non-detached'));
  } finally {
    store.close();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});
