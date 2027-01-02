import { createHash } from 'node:crypto';
import type { CharacterDesignInput, Model, Project, Settings } from '../shared/types.js';

export const IDENTITY_PARTS = ['body', 'face', 'hair', 'eyes', 'skin', 'outfit', 'accessories'] as const;

/** Exact sheet bytes, including whitespace, determine which text was designed. */
export function sourceSheetHash(sheet: string): string {
  return createHash('sha256').update(sheet, 'utf8').digest('hex');
}

export type RawCharacterDesignInput = {
  concept?: string;
  naturalLanguage?: string;
  sourceFacts?: string[];
  inferences?: { decision: string; reason?: string }[];
  identity: Partial<Record<typeof IDENTITY_PARTS[number], { description?: string; tags: string }>>;
  personality?: { disposition?: string; socialBehavior?: string; emotionalTension?: string; expressionHabits?: string[] };
};

export function normalizeCharacterDesignInput(raw: RawCharacterDesignInput): CharacterDesignInput {
  const part = (key: typeof IDENTITY_PARTS[number]) => ({
    description: raw.identity[key]?.description ?? '',
    tags: raw.identity[key]?.tags ?? '',
  });
  return {
    concept: raw.concept ?? '',
    ...(raw.naturalLanguage !== undefined ? { naturalLanguage: raw.naturalLanguage } : {}),
    sourceFacts: raw.sourceFacts ?? [],
    inferences: (raw.inferences ?? []).map(item => ({ decision: item.decision, reason: item.reason ?? '' })),
    identity: {
      body: part('body'),
      face: part('face'),
      hair: part('hair'),
      eyes: part('eyes'),
      skin: part('skin'),
      outfit: part('outfit'),
      accessories: part('accessories'),
    },
    personality: {
      disposition: raw.personality?.disposition ?? '',
      socialBehavior: raw.personality?.socialBehavior ?? '',
      emotionalTension: raw.personality?.emotionalTension ?? '',
      expressionHabits: raw.personality?.expressionHabits ?? [],
    },
  };
}

export function compileCharacterTags(design: CharacterDesignInput): string {
  return IDENTITY_PARTS.map(key => design.identity[key].tags).filter(tags => tags.trim().length > 0).join(', ');
}

/** Saved design metadata is provenance, not a score of creative or image quality. */
export function designStatus(project: Project, model?: Model, presetIds?: string[]): 'missing' | 'outdated' | 'ready' {
  if (!project.design || project.design.version !== 1) return 'missing';
  if (project.design.promptPolicyVersion !== 1 || !project.design.promptModel || (model && project.design.promptModel !== model)) return 'outdated';
  if (project.design.sourceSheetHash !== sourceSheetHash(project.sheet)) return 'outdated';
  const targetPresets = presetIds?.length
    ? project.presets.filter(preset => preset.enabled && presetIds.includes(preset.id))
    : project.presets.filter(preset => preset.enabled);
  return targetPresets.length > 0 && targetPresets.every(preset => preset.prompt.trim() && (preset.designedByAi === true || Boolean(preset.interpretation?.trim()))) ? 'ready' : 'outdated';
}

/** Generation context that changes how the agent must write the prompt. */
export function promptContextFingerprint(settings: Settings): string {
  return sourceSheetHash(JSON.stringify({
    model: settings.model, background: settings.background,
    ...(settings.background === 'custom' ? { backgroundPrompt: settings.backgroundPrompt ?? '' } : {}),
    stylePrompt: settings.stylePrompt, qualityPrompt: settings.qualityPrompt,
    suffixPrompt: settings.suffixPrompt, negativePrompt: settings.negativePrompt,
    addQualityTags: settings.addQualityTags, width: settings.width, height: settings.height,
    ...(settings.allowAiCharacterPosition ? { allowAiCharacterPosition: true } : {}),
    ...((settings.folderPoseGuardMode ?? (settings.preventDuplicateFolderPresetPoses ? 'moderate' : 'off')) !== 'off'
      ? { folderPoseGuardMode: 'moderate' }
      : {}),
  }));
}

/** Catch user edits made while an AI is reading and designing, including preset edits. */
export function designSourceFingerprint(project: Project): string {
  return sourceSheetHash(JSON.stringify({
    id: project.id, name: project.name, exportName: project.exportName, revision: project.revision,
    ...(project.stylePresetId ? { stylePresetId: project.stylePresetId } : {}),
    ...(project.backgroundOverride ? { backgroundOverride: project.backgroundOverride } : {}),
    ...(project.backgroundOverride === 'custom' && project.backgroundPromptOverride ? { backgroundPromptOverride: project.backgroundPromptOverride } : {}),
    sheet: project.sheet, characterTags: project.characterTags, characterNaturalLanguage: project.characterNaturalLanguage ?? '', negativeTags: project.negativeTags,
    ...(project.companionCharacters?.length ? { companionCharacters: project.companionCharacters } : {}),
    references: project.references.map(ref => ({ assetId: ref.assetId, enabled: ref.enabled, strength: ref.strength, fidelity: ref.fidelity, mode: ref.mode, ...(ref.preferSameOutfit !== undefined ? { preferSameOutfit: ref.preferSameOutfit } : {}) })),
    presets: project.presets.map(preset => ({
      id: preset.id, key: preset.key, label: preset.label, prompt: preset.prompt,
      ...(preset.basePrompt ? { basePrompt: preset.basePrompt } : {}),
      ...(preset.useCharacterCoords !== undefined ? { useCharacterCoords: preset.useCharacterCoords } : {}),
      ...(preset.characters?.length ? { characters: preset.characters } : {}),
      framing: preset.framing ?? '', ...(preset.background ? { background: preset.background } : {}), width: preset.width ?? null, height: preset.height ?? null,
      negativePrompt: preset.negativePrompt, naturalLanguage: preset.naturalLanguage ?? '', enabled: preset.enabled, ...(preset.detachCharacterDesign ? { detachCharacterDesign: true } : {}), ...(preset.characterPosition ? { characterPosition: preset.characterPosition } : {}),
      interpretation: preset.interpretation ?? '',
    })),
  }));
}
