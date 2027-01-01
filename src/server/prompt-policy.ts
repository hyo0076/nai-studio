import type { Model, Settings } from '../shared/types.js';
import type { RawCharacterDesignInput } from './design.js';
import { validateAgentTags } from './validation.js';

type PromptPlan = {
  targetModel: Model;
  design?: RawCharacterDesignInput;
  negativeTags?: string;
  companionCharacters?: { name: string; characterTags?: string; characterNaturalLanguage?: string; negativeTags?: string }[];
  presets: {
    key: string;
    prompt: string;
    basePrompt?: string;
    framing?: string;
    background?: string;
    naturalLanguage?: string;
    negativePrompt?: string;
    characters?: { prompt: string; naturalLanguage?: string; negativePrompt?: string }[];
  }[];
};
export interface PromptIssue { field: string; severity: 'error' | 'review'; message: string }

/** Inspect syntax, not whether an arbitrary phrase exists in a model's training data. */
function tagIssues(value: string, field: string, allowBackground = false): PromptIssue[] {
  const issues: PromptIssue[] = [];
  const add = (message: string, severity: PromptIssue['severity'] = 'error') => issues.push({ field, severity, message });
  if (!value.trim()) return issues;
  try { validateAgentTags(value, { allowBackground }); } catch (error) { add((error as Error).message); }
  if (/\([^()]+:\s*[-+]?\d+(?:\.\d+)?\)/.test(value)) add('Stable Diffusion의 (tag:1.2) 구문을 쓰지 마세요. 필요한 경우 NAI의 1.2::tag:: 구문을 사용하세요.');
  const pairs: Record<string, string> = { '{': '}', '[': ']' }, stack: string[] = [];
  for (const ch of value) {
    if (pairs[ch]) stack.push(pairs[ch]!);
    else if (ch === '}' || ch === ']') { if (stack.pop() !== ch) { add('태그 강조 괄호가 맞지 않습니다.'); break; } }
  }
  if (stack.length) add('태그 강조 괄호가 닫히지 않았습니다.');
  const markerCount = (value.match(/::/g) ?? []).length;
  if (markerCount % 2) add('수치 강조는 숫자::태그::처럼 시작과 끝을 모두 작성하세요.');
  else if (value.replace(/[-+]?\d+(?:\.\d+)?::(?:(?!::)[\s\S])+?::/g, '').includes('::')) add('수치 강조의 시작에는 숫자가 필요합니다. 1.2::태그::처럼 작성하세요.');
  const stripped = value.replace(/[-+]?\d+(?:\.\d+)?::/g, '').replace(/::|[{}\[\]]/g, '');
  const tags = stripped.split(',').map(tag => tag.trim()).filter(Boolean);
  if (new Set(tags).size !== tags.length) add('같은 태그가 반복돼요. 의도 없는 중복은 제거하세요.', 'review');
  return issues;
}

function naturalLanguageIssues(value: string, field: string, allowBackground = false): PromptIssue[] {
  if (!value.trim()) return [];
  const issues: PromptIssue[] = [];
  try { validateAgentTags(value, { allowBackground }); } catch (error) { issues.push({ field, severity: 'error', message: (error as Error).message }); }
  if (/\b(?:because|backstory|personality|symbolizes|symbolises|as if|rather than)\b/i.test(value)) issues.push({ field, severity: 'review', message: '배경 이야기·성격 설명·비유 대신 한 장에 실제로 보이는 눈·입·손·의상의 관계를 쓰세요.' });
  return issues;
}

function bareTags(value: string): Set<string> {
  return new Set(value.replace(/[-+]?\d+(?:\.\d+)?::|::|[{}\[\]]/g, '').split(',').map(tag => tag.trim().toLowerCase()).filter(Boolean));
}

const STYLE_NEGATIVE_FAMILIES: Array<{ styleRe: RegExp; negRe: RegExp }> = [
  {
    styleRe: /\b(?:pixel\s*art|pixelated|dot\s*art|8-?bit|16-?bit|pixel\s*sprite|sprite\s*art)\b/i,
    negRe: /\b(?:pixel\s*art|pixelated|pixels?|dot\s*art|mosaic|lowres|8-?bit|16-?bit|retro)\b/gi,
  },
  {
    styleRe: /\b(?:monochrome|greyscale|grayscale|black\s*and\s*white|spot\s*color)\b/i,
    negRe: /\b(?:monochrome|greyscale|grayscale|black\s*and\s*white)\b/gi,
  },
  {
    styleRe: /\b(?:sketch|rough\s*sketch|pencil|graphite|lineart|ink\s*drawing|oekaki)\b/i,
    negRe: /\b(?:sketch|rough\s*sketch|unfinished|pencil|lineart|messy\s*lines|oekaki)\b/gi,
  },
  {
    styleRe: /\b(?:watercolor|oil\s*painting|painterly|gouache|impasto|traditional\s*media|acrylic\s*paint)\b/i,
    negRe: /\b(?:watercolor|oil\s*painting|painterly|gouache|traditional\s*media|brushstrokes)\b/gi,
  },
  {
    styleRe: /\b(?:3d|cgi|3d\s*render|photorealistic|realistic|blender)\b/i,
    negRe: /\b(?:3d|cgi|3d\s*render|photorealistic|realistic|photo)\b/gi,
  },
  {
    styleRe: /\b(?:chibi|super\s*deformed)\b/i,
    negRe: /\b(?:chibi|super\s*deformed)\b/gi,
  },
  {
    styleRe: /\b(?:retro\s*artstyle|1980s|1990s|1970s|vintage|classic\s*anime)\b/i,
    negRe: /\b(?:retro\s*artstyle|retro|1980s|1990s|vintage)\b/gi,
  },
  {
    styleRe: /\b(?:flat\s*color|cel\s*shading)\b/i,
    negRe: /\b(?:flat\s*color|cel\s*shading)\b/gi,
  },
  {
    styleRe: /\b(?:thick\s*outlines|bold\s*lineart)\b/i,
    negRe: /\b(?:thick\s*outlines|bold\s*lineart|heavy\s*lines)\b/gi,
  },
  {
    styleRe: /\b(?:no\s*lineart|lineless)\b/i,
    negRe: /\b(?:no\s*lineart|lineless)\b/gi,
  },
  {
    styleRe: /\bsepia\b/i,
    negRe: /\bsepia\b/gi,
  },
];

/**
 * Detect character/preset negative tags that directly contradict or cancel out the user's active
 * style/quality/suffix prompts (e.g. putting "pixel art" or "pixelated" into negatives when active style is pixel art).
 */
export function findStyleNegativeConflicts(
  settings: Pick<Settings, 'stylePrompt' | 'qualityPrompt' | 'suffixPrompt'>,
  negativeText: string,
): string[] {
  const activeStyleSource = [settings.stylePrompt, settings.qualityPrompt, settings.suffixPrompt]
    .map(part => (part ?? '').trim())
    .filter(Boolean)
    .join(', ');
  if (!activeStyleSource || !negativeText.trim()) return [];
  const conflicts = new Set<string>();
  const styleBare = bareTags(activeStyleSource);
  const negBare = bareTags(negativeText);
  for (const tag of negBare) {
    if (tag.length >= 2 && styleBare.has(tag)) conflicts.add(tag);
  }
  const strippedStyle = activeStyleSource.replace(/[-+]?\d+(?:\.\d+)?::|::|[{}\[\]]/g, ' ');
  const strippedNeg = negativeText.replace(/[-+]?\d+(?:\.\d+)?::|::|[{}\[\]]/g, ' ');
  for (const family of STYLE_NEGATIVE_FAMILIES) {
    if (!family.styleRe.test(strippedStyle)) continue;
    const copy = new RegExp(family.negRe.source, family.negRe.flags);
    let m: RegExpExecArray | null;
    while ((m = copy.exec(strippedNeg)) !== null) {
      conflicts.add(m[0].trim().toLowerCase());
    }
  }
  return [...conflicts];
}

export function inspectPromptPlan(plan: PromptPlan, settings: Settings): PromptIssue[] {
  const issues: PromptIssue[] = [];
  const allowBackground = settings.background === 'ai';
  let commonTags = '';
  if (plan.design) {
    const identity = Object.entries(plan.design.identity).filter((entry): entry is [string, { description?: string; tags: string }] => Boolean(entry[1]));
    commonTags = identity.map(([, part]) => part.tags).join(', ');
    if (!commonTags.replace(/[,\s]/g, '')) issues.push({ field: 'design.identity', severity: 'error', message: '외형 전체에 실제 생성용 태그가 필요합니다. 각 블록에 없는 태그를 억지로 만들 필요는 없어요.' });
    for (const [key, part] of identity) issues.push(...tagIssues(part.tags, `design.identity.${key}.tags`));
    issues.push(...naturalLanguageIssues(plan.design.naturalLanguage ?? '', 'design.naturalLanguage'));
  }
  issues.push(...tagIssues(plan.negativeTags ?? '', 'negativeTags'));
  const charStyleNegConflicts = findStyleNegativeConflicts(settings, plan.negativeTags ?? '');
  if (charStyleNegConflicts.length > 0) {
    issues.push({
      field: 'negativeTags',
      severity: 'review',
      message: `활성 화풍·퀄리티 프롬프트와 충돌하는 태그(${charStyleNegConflicts.slice(0, 6).join(', ')})가 캐릭터 negativeTags에 들어 있습니다. 화풍이 상쇄되므로 제거하세요.`,
    });
  }
  for (const [idx, comp] of (plan.companionCharacters ?? []).entries()) {
    issues.push(
      ...tagIssues(comp.characterTags ?? '', `companionCharacters[${idx}].characterTags`),
      ...naturalLanguageIssues(comp.characterNaturalLanguage ?? '', `companionCharacters[${idx}].characterNaturalLanguage`),
      ...tagIssues(comp.negativeTags ?? '', `companionCharacters[${idx}].negativeTags`),
    );
  }
  for (const preset of plan.presets) {
    const field = `presets.${preset.key}`;
    if (!allowBackground && preset.background?.trim()) {
      issues.push({ field: `${field}.background`, severity: 'error', message: '현재 배경 설정이 ‘AI 지정’이 아니므로 프리셋별 배경 태그를 작성할 수 없습니다.' });
    }
    issues.push(
      ...tagIssues(preset.basePrompt ?? '', `${field}.basePrompt`, allowBackground),
      ...tagIssues(preset.prompt, `${field}.prompt`, allowBackground),
      ...tagIssues(preset.framing ?? '', `${field}.framing`, allowBackground),
      ...tagIssues(preset.background ?? '', `${field}.background`, allowBackground),
      ...tagIssues(preset.negativePrompt ?? '', `${field}.negativePrompt`, allowBackground),
      ...naturalLanguageIssues(preset.naturalLanguage ?? '', `${field}.naturalLanguage`, allowBackground),
    );
    for (const [cIdx, slot] of (preset.characters ?? []).entries()) {
      issues.push(
        ...tagIssues(slot.prompt, `${field}.characters[${cIdx}].prompt`, allowBackground),
        ...naturalLanguageIssues(slot.naturalLanguage ?? '', `${field}.characters[${cIdx}].naturalLanguage`, allowBackground),
        ...tagIssues(slot.negativePrompt ?? '', `${field}.characters[${cIdx}].negativePrompt`, allowBackground),
      );
    }
    const positive = bareTags(`${commonTags}, ${preset.prompt}`);
    const negative = bareTags(`${plan.negativeTags ?? ''}, ${preset.negativePrompt ?? ''}`);
    for (const tag of positive) if (negative.has(tag)) issues.push({ field, severity: 'review', message: `“${tag}”가 캐릭터의 긍정·부정 지시에 동시에 있어요. 의도한 표현인지 확인하세요.` });
    const presetStyleNegConflicts = findStyleNegativeConflicts(settings, preset.negativePrompt ?? '');
    if (presetStyleNegConflicts.length > 0) {
      issues.push({
        field: `${field}.negativePrompt`,
        severity: 'review',
        message: `활성 화풍·퀄리티 프롬프트와 충돌하는 태그(${presetStyleNegConflicts.slice(0, 6).join(', ')})가 프리셋 negativePrompt에 들어 있습니다. 화풍을 망가뜨리므로 제거하세요.`,
      });
    }
    for (const [a, b] of [['open mouth', 'closed mouth'], ['eyes closed', 'wide-eyed'], ['tareme', 'tsurime'], ['looking at viewer', 'averting eyes']]) {
      if (positive.has(a!) && positive.has(b!)) issues.push({ field, severity: 'review', message: `“${a}”와 “${b}”가 함께 있어요. 고정 구조와 일시적인 감정을 구분하고 의도한 비대칭이 아니라면 정리하세요.` });
    }
  }
  return issues;
}

export function validatePromptPlan(plan: PromptPlan, settings: Settings): void {
  const errors = inspectPromptPlan(plan, settings).filter(issue => issue.severity === 'error');
  if (errors.length) throw new Error(errors.map(issue => `${issue.field}: ${issue.message}`).join('\n'));
}
