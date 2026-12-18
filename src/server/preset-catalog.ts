import { EMOTIONS, type GuideModule } from '../shared/types.js';
import reviewedCatalog from './preset-catalog-data.json' with { type: 'json' };

export const BUILTIN_PRESET_CATALOG_MODULE_ID = 'builtin-preset-catalog';
export const INTENSITY_LEVELS = ['low', 'medium', 'high'] as const;
const intensityLabels = { low: '약함', medium: '보통', high: '강함' };
type CatalogItem = { key: string; label: string };
type CatalogGroup = { id: string; label: string; items: CatalogItem[] };
type CatalogPack = { id: string; label: string; groups: string[]; intensityLevels?: readonly string[] };

// These are slot identifiers and titles, not NovelAI prompt tags.
const extraEmotions: CatalogItem[] = [
  ['afraid', '공포'], ['anxious', '불안'], ['relieved', '안도'], ['curious', '호기심'],
  ['suspicious', '의심'], ['serious', '진지함'], ['determined', '결의'], ['confident', '자신감'],
  ['jealous', '질투'], ['lonely', '외로움'], ['longing', '그리움'], ['guilty', '죄책감'],
  ['regretful', '후회'], ['moved', '감동'], ['bored', '지루함'], ['disgusted', '혐오'],
].map(([key, label]) => ({ key, label }));

export const PRESET_CATALOG_GROUPS: CatalogGroup[] = [
  { id: 'emotion_basic', label: '기본 감정', items: EMOTIONS.map(([key, label]) => ({ key, label })) },
  { id: 'emotion_extra', label: '메가 추가 감정', items: extraEmotions },
  { id: 'action_basic', label: '기본 행동', items: reviewedCatalog.actions.basic },
  { id: 'action_extra', label: '메가 행동 전용', items: reviewedCatalog.actions.megaOnly },
  // Existing user-supplied titles/keys only. No source character IDs, prompts or images ship here.
  ...reviewedCatalog.groups,
];

export const PRESET_CATALOG_PACKS: CatalogPack[] = [
  { id: 'emotion_basic', label: '기본 감정', groups: ['emotion_basic'] },
  { id: 'emotion_basic_gradient', label: '기본 감정 그라데이션', groups: ['emotion_basic'], intensityLevels: INTENSITY_LEVELS },
  { id: 'emotion_mega', label: '메가 감정', groups: ['emotion_basic', 'emotion_extra'] },
  { id: 'emotion_mega_gradient', label: '메가 감정 그라데이션', groups: ['emotion_basic', 'emotion_extra'], intensityLevels: INTENSITY_LEVELS },
  { id: 'action_basic', label: '기본 행동', groups: ['action_basic'] },
  { id: 'action_basic_gradient', label: '기본 행동 그라데이션', groups: ['action_basic'], intensityLevels: INTENSITY_LEVELS },
  { id: 'action_mega', label: '메가 행동', groups: ['action_basic', 'action_extra'] },
  { id: 'action_mega_gradient', label: '메가 행동 그라데이션', groups: ['action_basic', 'action_extra'], intensityLevels: INTENSITY_LEVELS },
  ...reviewedCatalog.packs,
];

export function getPresetPack(packId: string) {
  const pack = PRESET_CATALOG_PACKS.find(item => item.id === packId);
  if (!pack) return undefined;
  const unique = new Map<string, CatalogItem>();
  for (const groupId of pack.groups) {
    const group = PRESET_CATALOG_GROUPS.find(item => item.id === groupId);
    if (!group) throw new Error(`Missing preset catalog group: ${groupId}`);
    for (const item of group.items) unique.set(item.key, item);
  }
  const slots = [...unique.values()].flatMap(item => pack.intensityLevels
    ? INTENSITY_LEVELS.map(level => ({ key: `${item.key}_${level}`, label: `${item.label} · ${intensityLabels[level]}` }))
    : [{ ...item }]);
  return { id: pack.id, label: pack.label, slots };
}

const framingGuide = `## Include Only Visible Elements Within the Requested Framing
An NAI prompt is a visual request for what to draw, not a work specification or biography. Writing out-of-frame objects or body parts forces the model to widen the shot, distort posture (e.g., making the character sit or zoom out to full body just to show shoes), or dilute focus. Even though no single word is guaranteed to appear, treat every visual element you write as an instruction to render it in-frame.

- upper body: Do NOT mention shoes, feet, ankles, socks, full lower-body garments, or objects resting on the floor. Keep only face, eyes, hair, upper-body clothing, and hand gestures that actually belong inside the frame.
- cowboy shot / mid-shot: Do NOT mention shoes, feet, or ankle-level details that fall below the cut line.
- face close-up: Do NOT mention lower body, legs, shoes, full-body outfits, or full-body postures. Focus strictly on face, eyes, expression, and hair/accessories visible near the face.
- detail close-up (macro): Keep only the chosen focal subject and minimal directly connected surrounding details visible inside the frame. Do NOT dilute the subject with full character introductions, out-of-frame face/body parts/clothing, or room descriptions (e.g., an eye close-up should describe only iris, pupil, eyelashes, eyelids, and immediate tear/skin details).
- Preserve full-body facts in the character sheet and design notes, but select generation tags and V5 naturalLanguage strictly for the actual camera framing. Never copy meta-instructions like "omit out-of-frame parts" into the generation prompt itself.
- Do NOT inspect only individual preset.prompt fields — inspect the ENTIRE final assembled input sent to the model (shared characterTags, characterNaturalLanguage, basePrompt, linked companion characters, etc.). If shoes remain inside shared characterTags, adding \`upper body\` to a preset will NOT fix the framing leak.
- Do NOT erase shared character design or modify locked global style/quality/background settings. When a separate prompt-writing task needs framing-specific isolation, use the existing \`detachCharacterDesign: true\` flag on that preset and write only the visible appearance for that frame. During the blank-pack addition step, leave all prompt fields and detach flags untouched.
- Do NOT try to hide out-of-frame anatomy by adding negative phrases like \`no legs\` or \`no shoes\` or stuffing body parts into UC. First omit unnecessary positive tags/prose, then verify that every remaining element fits the framing.
- For V4.5, use only verified NAI/Danbooru tags per studio policy. For V5, use tags plus separate \`naturalLanguage\`, and keep BOTH within the exact same framing scope. The keys listed below are filename identifiers, NOT verified generation tags.`;

const catalogGuide = `# Preset Pack Catalog & Framing Guide
This module is optional and defaults to OFF. Consult it only when ON. Turning it ON never modifies existing characters, presets, images, or settings.

## New Characters & Blank Slots
- When creating a new character with no explicit preset instructions, pass \`includeDefaultPresets: true\` to \`create_character\` to seed the 16 default emotions first. Never add packs merely while reading an existing character. If the user explicitly excludes defaults or names specific packs, follow the user's instruction first.
- After creating the base set, briefly list the available optional packs (names and slot counts) in chat. Never dump all emotion/action/NSFW/close-up packs at once — call \`add_preset_pack\` only for packs the user selects.
- \`add_preset_pack\` takes \`projectId\`, \`packId\`, and \`sourceRevision\`. Check the target and latest revision with \`read_character\` or \`get_design_brief\`, and pass the returned \`sourceRevision\` into the next call. Existing matching keys keep their prompts and images untouched; only missing slots are added.
- Every newly added blank slot has empty strings for \`prompt\`, \`naturalLanguage\`, \`negativePrompt\`, \`interpretation\`, and \`basePrompt\`. Never auto-fill generation tags, sentences, emotion notes, or scene descriptions, and never call \`queue_generation\` just because slots are empty. Put guidance in chat only.
- Always use \`add_preset_pack\` for blank slot packs. \`apply_character_plan\` is for completed designs — never insert placeholder tags or filler text just to pass validation. Simply reading this module does not authorize prompt authoring or image generation.

## Mega & Gradient Rules
- Mega packs are inclusive supersets of their Basic packs. Emotion Mega adds finer-grained emotion categories (not merely stronger versions of the same emotions). \`chin_hold\` and \`choking_calm\` belong to Action Mega only, not Action Basic.
- Gradient packs divide EVERY item without exception into 3 intensity levels (\`low\`, \`medium\`, \`high\`), including \`neutral\` and \`sleeping\`. Always use \`_low\`, \`_medium\`, \`_high\` suffixes — never omit \`_medium\` and never use \`_middle\` (e.g., \`surprised_low\`, \`surprised_medium\`, \`surprised_high\`).
- Intensity levels classify emotional/expressive intensity of the slot, not physical force or danger. Never auto-map legacy 4-stage progression/aftermath keys onto these 3 levels.
- Overlapping keys between Basic and Mega are deduplicated automatically. Gradient keys are distinct from base keys, so never auto-rename or delete existing ungraded slots unless the user asks (and when replacing/renaming, preserve images and history).
- Location/furniture variants are excluded from this catalog. Adult/NSFW items here are classification keys and titles only — no generation prose or explicit close-up writing instructions are bundled here. Separately reviewed progression/aftermath and DV items are excluded from packs.
- Exports follow the standard naming convention (e.g., \`Gwak Mijeong_surprised_medium.webp\`). Never copy slot keys verbatim as NAI prompt tags.

${framingGuide}

## Available Packs (Mega includes Basic; Gradient totals all 3 levels)
${PRESET_CATALOG_PACKS.map(pack => `- ${pack.label}: ${getPresetPack(pack.id)!.slots.length} slots / packId=${pack.id}`).join('\n')}

## Slot Ledger (key: label, NOT generation tags)
${PRESET_CATALOG_GROUPS.map(group => `### ${group.label}\n${group.items.map(item => `- ${item.key}: ${item.label}`).join('\n')}`).join('\n\n')}`;

export const PRESET_CATALOG_MODULE: Omit<GuideModule, 'createdAt' | 'updatedAt'> = {
  id: BUILTIN_PRESET_CATALOG_MODULE_ID,
  name: '프리셋 묶음 카탈로그·구도 가이드',
  description: 'Optional blank-slot preset pack catalog (default 16 emotions + extra emotion/action/NSFW/close-up packs via add_preset_pack), Mega & 3-level gradient (_low/_medium/_high) rules, and strict visible-framing prompt discipline. Default OFF.',
  content: catalogGuide,
  enabled: false,
  builtin: true,
};
