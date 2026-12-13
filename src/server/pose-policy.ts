import type { FolderPoseGuardMode, Preset, Project, Settings } from '../shared/types.js';

export function resolveFolderPoseGuardMode(settings: Pick<Settings, 'folderPoseGuardMode' | 'preventDuplicateFolderPresetPoses'>): FolderPoseGuardMode {
  if (settings.folderPoseGuardMode === 'off' || settings.folderPoseGuardMode === 'moderate' || settings.folderPoseGuardMode === 'strict') {
    return settings.folderPoseGuardMode;
  }
  return settings.preventDuplicateFolderPresetPoses ? 'strict' : 'off';
}

export interface PresetPoseInput {
  key: string;
  prompt: string;
  framing?: string;
  naturalLanguage?: string;
  enabled?: boolean;
}

export interface PresetPoseSignature {
  allContentTags: Set<string>;
  framingTags: Set<string>;
  baseStanceTags: Set<string>;
  distinctivePoseTags: Set<string>;
  normalizedPrompt: string;
}

export interface SiblingPresetPoseEntry {
  characterName: string;
  framing: string;
  poseTags: string[];
  promptExcerpt: string;
}

export interface SiblingPoseConflict {
  presetKey: string;
  siblingProjectId: string;
  siblingName: string;
  reason: 'distinctive_pose' | 'bare_stance' | 'prompt_similarity' | 'natural_language';
  overlappingTags: string[];
  message: string;
}

const FRAMING_TAGS = new Set([
  'upper body', 'cowboy shot', 'full body', 'portrait', 'close-up', 'close up',
  'wide shot', 'very wide shot', 'medium shot', 'bust', 'headshot', 'cropped',
  'cropped torso', 'cropped legs', 'cropped arms', 'feet out of frame',
]);

const BASE_STANCE_TAGS = new Set([
  'standing', 'sitting', 'seated',
]);

const PURE_EXPRESSION_OR_GAZE_TAGS = new Set([
  'smile', 'smiling', 'light smile', 'gentle smile', 'happy', 'grin', 'evil smile', 'smirk', 'seductive smile',
  'blush', 'blushing', 'full-face blush', 'full-body blush', 'nose blush', 'embarrassed', 'shy',
  'open mouth', 'closed mouth', 'parted lips', 'pout', 'pouting', 'frown', 'frowning', 'grimace',
  'clenched teeth', 'gritted teeth', 'tongue', 'tongue out', 'licking lips', 'drooling', 'saliva',
  'tears', 'tearing up', 'crying', 'crying with eyes open', 'streaming tears', 'sad', 'depressed', 'lonely',
  'angry', 'annoyed', 'glaring', 'scowl', 'disdain', 'contempt', 'smug', 'arrogant', 'tsundere',
  'surprised', 'shocked', 'wide-eyed', 'scared', 'nervous', 'anxious', 'worried', 'confused', 'bored',
  'expressionless', 'serious', 'stoic', 'calm', 'relaxed', 'sleepy', 'drowsy', 'tired', 'exhausted',
  'eyes closed', 'closed eyes', 'one eye closed', 'wink', 'half-closed eyes', 'narrowed eyes', 'jitome',
  'tareme', 'tsurime', 'sanpaku', 'empty eyes', 'rolling eyes', 'constricted pupils', 'dilated pupils',
  'furrowed brow', 'raised eyebrow', 'raised eyebrows', 'v-shaped eyebrows', 'thick eyebrows',
  'looking at viewer', 'looking away', 'looking down', 'looking up', 'looking to the side',
  'averting eyes', 'sideways glance', 'eye contact', 'staring', 'glancing',
  'sweat', 'sweatdrop', 'flying sweatdrops', 'vein', 'anger vein', 'heavy breathing', 'panting', 'breath',
  'ahegao', 'aroused', 'horny', 'flustered', 'panicking', 'trembling',
]);

const DISTINCTIVE_POSE_EXACT = new Set([
  // Camera & body orientation angles that strongly define pose
  'from behind', 'from side', 'from above', 'from below', 'dutch angle', 'profile',
  'looking back', 'looking over shoulder', 'turning around', 'facing away', 'turned away',
  'back view', 'side view', 'low angle', 'high angle', 'pov', 'foreshortening',
  'three-quarter view', 'over-the-shoulder', 'straight-on',
  // Distinct body postures
  'kneeling', 'crouching', 'squatting', 'lying', 'on back', 'on stomach', 'on side',
  'all fours', 'wariza', 'seiza', 'indian style', 'fetal position', 'reclining', 'lounging',
  'bent over', 'leaning', 'leaning forward', 'leaning back', 'leaning to the side',
  'arched back', 'slouching', 'contrapposto', 'stretching', 'jumping', 'running', 'walking',
  'floating', 'tiptoes', 'curtsy', 'bowing', 'pigeon-toed', 'dynamic pose', 'action pose',
  'straddling', 'sitting sideways', 'head tilt', 'tilted head', 'head back', 'head down', 'chin up',
  // Distinct hand / arm / leg gestures
  'v', 'peace sign', 'double v', 'waving', 'pointing', 'pointing at viewer', 'pointing up',
  'salute', 'shushing', 'beckoning', 'heart hands', 'finger gun', 'thumbs up', 'ok sign',
  'middle finger', 'clapping', 'praying', 'akimbo', 'open arms', 'spread arms',
  'outstretched arm', 'outstretched arms', 'outstretched hand', 'reaching', 'reaching towards viewer',
  'arms up', 'arm up', 'arms behind back', 'arm behind back', 'arms behind head', 'arm behind head',
  'arms crossed', 'crossed arms', 'arms at sides', 'arms folded', 'arm support', 'elbow rest',
  'propped up', 'chin rest', 'hands on hips', 'hand on hip', 'hands behind back', 'hands behind head',
  'hands together', 'own hands together', 'hands clasped', 'own hands clasped', 'interlocked fingers',
  'fingers interlocked', 'hands in pockets', 'hand in pocket', 'hand on own chest', 'hand on chest',
  'hand on own cheek', 'hand on cheek', 'hand on chin', 'hand on own chin', 'hand on waist',
  'hand to own mouth', 'hand over own mouth', 'hand over eyes', 'covering mouth', 'covering face',
  'covering eyes', 'covering ears', 'covering chest', 'covering breasts', 'finger to mouth',
  'finger to cheek', 'finger to chin', 'index finger raised', 'clenched hands', 'clenched hand',
  'clenched fists', 'clenched fist', 'fist', 'fists', 'fists raised', 'raised fist',
  'adjusting hair', 'hair tucking', 'twirling hair', 'playing with own hair', 'hand in own hair',
  'hand in hair', 'hair flip', 'skirt lift', 'skirt hold', 'holding skirt', 'lifting skirt',
  'dress lift', 'tugging clothes', 'pulling clothes', 'collar grab', 'tie grab',
  'hugging own legs', 'hugging self', 'hugging knees', 'crossed legs', 'legs crossed',
  'legs apart', 'spread legs', 'legs together', 'leg up', 'knee up', 'knees up',
  'knees to chest', 'knees together feet apart', 'spread fingers', 'grabbing sheets',
  'curled toes', 'pointed toes', 'trembling legs', 'interlaced fingers',
]);

const DISTINCTIVE_POSE_PATTERNS: RegExp[] = [
  /\b(?:hand|hands|arm|arms|finger|fingers|elbow|elbows|wrist|wrists|fist|fists|palm|palms)\b.*\b(?:on|in|to|over|behind|up|down|out|at|around|against|crossed|folded|clasped|together|interlaced|interlocked|raised|resting|touching|holding|grabbing|gripping|covering|pulling|tugging|lifting|reaching|pointing|supporting|propped|tucking|clenched|spread|open|akimbo|cheek|chin|mouth|chest|hip|hips|waist|lap|knee|knees|thigh|thighs|hair|shoulder|shoulders|face|eyes|ears|pocket|pockets|head|neck)\b/,
  /\b(?:leaning|kneeling|lying|crouching|squatting|lounging|reclining|bending|bent|arching|arched|stretching|turning|turned|twisting|tilting|tilted|hugging|holding|grabbing|gripping|tugging|pulling|lifting|adjusting|tucking|twirling|playing with|resting|propped|straddling|waving|beckoning|shushing|pointing|reaching|saluting|praying|clapping|bowing|curtsying)\b/,
  /\b(?:legs?|knees?|feet|foot|toes|hips?|waist|torso|shoulders?|head|neck|chin|back)\b.*\b(?:crossed|apart|spread|together|up|down|bent|tilted|turned|raised|arched|slouched|forward|back|sideways|to the side|over shoulder|to chest)\b/,
  /\bsitting on\b/,
];

function stripNaiEmphasis(raw: string): string {
  return raw
    .replace(/[-+]?\d+(?:\.\d+)?::/g, '')
    .replace(/::|[{}\[\]]/g, '');
}

export function splitNormalizedTags(raw: string): string[] {
  return stripNaiEmphasis(raw)
    .split(',')
    .map(tag => tag.trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean);
}

function isDistinctivePoseTag(tag: string): boolean {
  if (PURE_EXPRESSION_OR_GAZE_TAGS.has(tag)) return false;
  if (FRAMING_TAGS.has(tag) || BASE_STANCE_TAGS.has(tag)) return false;
  if (DISTINCTIVE_POSE_EXACT.has(tag)) return true;
  return DISTINCTIVE_POSE_PATTERNS.some(pattern => pattern.test(tag));
}

export function extractPresetPoseSignature(preset: { prompt: string; framing?: string; naturalLanguage?: string }): PresetPoseSignature {
  const promptTags = splitNormalizedTags(preset.prompt ?? '');
  const framingList = splitNormalizedTags(preset.framing ?? '');
  const allContentTags = new Set<string>([...promptTags, ...framingList]);
  const framingTags = new Set<string>();
  const baseStanceTags = new Set<string>();
  const distinctivePoseTags = new Set<string>();

  for (const tag of allContentTags) {
    if (FRAMING_TAGS.has(tag)) {
      framingTags.add(tag);
      continue;
    }
    if (BASE_STANCE_TAGS.has(tag)) {
      baseStanceTags.add(tag);
      continue;
    }
    if (isDistinctivePoseTag(tag)) {
      distinctivePoseTags.add(tag);
    }
  }

  return {
    allContentTags,
    framingTags,
    baseStanceTags,
    distinctivePoseTags,
    normalizedPrompt: [...allContentTags].sort().join(', '),
  };
}

function setIntersection(a: Set<string>, b: Set<string>): string[] {
  const out: string[] = [];
  for (const item of a) if (b.has(item)) out.push(item);
  return out.sort();
}

function jaccardSimilarity(a: Set<string>, b: Set<string>): number {
  if (!a.size && !b.size) return 0;
  let inter = 0;
  for (const item of a) if (b.has(item)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function naturalLanguageWords(text?: string): Set<string> {
  const stop = new Set(['a', 'an', 'the', 'her', 'his', 'she', 'he', 'they', 'their', 'is', 'are', 'with', 'and', 'to', 'of', 'in', 'on', 'at', 'as', 'while', 'while', 'slightly', 'gently', 'softly', 'toward', 'towards']);
  const tokens = (text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s'-]/g, ' ')
    .split(/\s+/)
    .map(w => w.trim())
    .filter(w => w.length >= 2 && !stop.has(w));
  return new Set(tokens);
}

/**
 * Compact per-preset-key summary of poses already used by sibling outfits in the same folder.
 * Injected into get_design_brief / built-in agent brief so AI plans distinct poses up-front.
 */
export function buildSiblingPresetPoseSummary(
  project: Project,
  siblings: Project[],
): Record<string, SiblingPresetPoseEntry[]> {
  if (!project.folderId || !siblings.length) return {};
  const enabledKeys = new Set(project.presets.filter(p => p.enabled).map(p => p.key));
  const summary: Record<string, SiblingPresetPoseEntry[]> = {};
  for (const sibling of siblings) {
    if (sibling.id === project.id || sibling.folderId !== project.folderId) continue;
    for (const preset of sibling.presets) {
      if (!preset.enabled || !preset.prompt.trim()) continue;
      if (enabledKeys.size > 0 && !enabledKeys.has(preset.key)) continue;
      const sig = extractPresetPoseSignature(preset);
      const poseTags = [...sig.distinctivePoseTags, ...sig.baseStanceTags];
      const list = summary[preset.key] ?? (summary[preset.key] = []);
      list.push({
        characterName: sibling.name,
        framing: (preset.framing ?? '').trim(),
        poseTags,
        promptExcerpt: preset.prompt.trim().slice(0, 140),
      });
    }
  }
  return summary;
}

/**
 * Strictly checks each enabled preset in a submitted plan against same-folder sibling presets
 * sharing the same preset key. Rejects duplicate poses, unvaried bare stances, or near-copy prompts.
 */
export function findSiblingPoseConflicts(
  project: Project,
  planPresets: PresetPoseInput[],
  siblings: Project[],
  mode: Exclude<FolderPoseGuardMode, 'off'> = 'strict',
): SiblingPoseConflict[] {
  if (!project.folderId || !siblings.length) return [];

  const siblingByKey = new Map<string, Array<{ sibling: Project; preset: Preset; sig: PresetPoseSignature }>>();
  for (const sibling of siblings) {
    if (sibling.id === project.id || sibling.folderId !== project.folderId) continue;
    for (const preset of sibling.presets) {
      if (!preset.enabled || !preset.prompt.trim()) continue;
      const list = siblingByKey.get(preset.key) ?? [];
      list.push({ sibling, preset, sig: extractPresetPoseSignature(preset) });
      siblingByKey.set(preset.key, list);
    }
  }

  const conflicts: SiblingPoseConflict[] = [];
  for (const submitted of planPresets) {
    if (submitted.enabled === false || !submitted.prompt.trim()) continue;
    const peers = siblingByKey.get(submitted.key);
    if (!peers?.length) continue;

    const sig = extractPresetPoseSignature(submitted);
    const nlWords = naturalLanguageWords(submitted.naturalLanguage);

    for (const { sibling, preset: sibPreset, sig: sibSig } of peers) {
      if (mode === 'moderate') {
        // Tier 1 (Moderate): reject when prompt+framing tag instruction or V5 natural language is >= 60% identical
        const promptJaccard = jaccardSimilarity(sig.allContentTags, sibSig.allContentTags);
        if (sig.allContentTags.size > 0 && (sig.normalizedPrompt === sibSig.normalizedPrompt || promptJaccard >= 0.6)) {
          conflicts.push({
            presetKey: submitted.key,
            siblingProjectId: sibling.id,
            siblingName: sibling.name,
            reason: 'prompt_similarity',
            overlappingTags: setIntersection(sig.allContentTags, sibSig.allContentTags),
            message: `프리셋 ‘${submitted.key}’: 같은 폴더의 ‘${sibling.name}’과 프리셋 지침이 ${Math.round(promptJaccard * 100)}% 일치합니다 (1단계 기준 60% 이상 반려). 포즈·구도·연출을 더 다르게 작성하세요.`,
          });
          break;
        }
        if (nlWords.size >= 5) {
          const sibNlWords = naturalLanguageWords(sibPreset.naturalLanguage);
          const nlJaccard = sibNlWords.size >= 5 ? jaccardSimilarity(nlWords, sibNlWords) : 0;
          if (nlJaccard >= 0.6) {
            conflicts.push({
              presetKey: submitted.key,
              siblingProjectId: sibling.id,
              siblingName: sibling.name,
              reason: 'natural_language',
              overlappingTags: [],
              message: `프리셋 ‘${submitted.key}’: 같은 폴더의 ‘${sibling.name}’과 V5 자연어 지침이 ${Math.round(nlJaccard * 100)}% 일치합니다 (1단계 기준 60% 이상 반려). 다른 동작과 구도로 새로 작성하세요.`,
            });
            break;
          }
        }
        continue;
      }

      // Tier 2 (Strict): reject on any shared distinctive pose tag, bare unvaried stance, high prompt overlap, or V5 copy
      // 1. Overlapping distinctive pose / gesture / camera-angle tags
      const sharedPoses = setIntersection(sig.distinctivePoseTags, sibSig.distinctivePoseTags);
      if (sharedPoses.length > 0) {
        conflicts.push({
          presetKey: submitted.key,
          siblingProjectId: sibling.id,
          siblingName: sibling.name,
          reason: 'distinctive_pose',
          overlappingTags: sharedPoses,
          message: `프리셋 ‘${submitted.key}’: 같은 폴더의 ‘${sibling.name}’과 동일한 포즈·동작(${sharedPoses.join(', ')})이 겹칩니다. 이 복장만의 다른 포즈·손동작·몸 각도로 변경하세요.`,
        });
        break;
      }

      // 2. Neither specifies a distinctive pose and both repeat the exact same base stance + framing
      if (sig.distinctivePoseTags.size === 0 && sibSig.distinctivePoseTags.size === 0) {
        const sameFraming = [...sig.framingTags].sort().join(',') === [...sibSig.framingTags].sort().join(',');
        const sameStance = [...sig.baseStanceTags].sort().join(',') === [...sibSig.baseStanceTags].sort().join(',');
        if (sameFraming && sameStance) {
          conflicts.push({
            presetKey: submitted.key,
            siblingProjectId: sibling.id,
            siblingName: sibling.name,
            reason: 'bare_stance',
            overlappingTags: [...sig.framingTags, ...sig.baseStanceTags],
            message: `프리셋 ‘${submitted.key}’: 같은 폴더의 ‘${sibling.name}’과 차별화된 포즈 없이 동일한 구도·기본 자세가 반복됩니다. 다른 손동작·자세·카메라 각도를 명시해 주세요.`,
          });
          break;
        }
      }

      // 3. Near-identical overall prompt + framing copy (only when both sides don't already have distinct non-overlapping poses)
      const bothHaveDistinctPoses = sig.distinctivePoseTags.size > 0 && sibSig.distinctivePoseTags.size > 0;
      const promptJaccard = jaccardSimilarity(sig.allContentTags, sibSig.allContentTags);
      if (
        sig.allContentTags.size > 0 &&
        (sig.normalizedPrompt === sibSig.normalizedPrompt || (!bothHaveDistinctPoses && promptJaccard >= 0.65))
      ) {
        conflicts.push({
          presetKey: submitted.key,
          siblingProjectId: sibling.id,
          siblingName: sibling.name,
          reason: 'prompt_similarity',
          overlappingTags: setIntersection(sig.allContentTags, sibSig.allContentTags),
          message: `프리셋 ‘${submitted.key}’: 같은 폴더의 ‘${sibling.name}’과 프롬프트 구성이 거의 동일합니다(${Math.round(promptJaccard * 100)}% 일치). 포즈·구도·연출을 다르게 작성하세요.`,
        });
        break;
      }

      // 4. V5 natural-language near-duplicate pose description
      if (nlWords.size >= 5) {
        const sibNlWords = naturalLanguageWords(sibPreset.naturalLanguage);
        if (sibNlWords.size >= 5 && jaccardSimilarity(nlWords, sibNlWords) >= 0.75) {
          conflicts.push({
            presetKey: submitted.key,
            siblingProjectId: sibling.id,
            siblingName: sibling.name,
            reason: 'natural_language',
            overlappingTags: [],
            message: `프리셋 ‘${submitted.key}’: 같은 폴더의 ‘${sibling.name}’과 V5 자연어 포즈 설명이 거의 동일합니다. 다른 동작과 구도로 새로 작성하세요.`,
          });
          break;
        }
      }
    }
  }

  return conflicts;
}
