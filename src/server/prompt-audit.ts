import type { Project, Settings } from '../shared/types.js';
import { composePrompt, Studio } from './studio.js';
import { findStyleNegativeConflicts } from './prompt-policy.js';
import { previewCompiledPromptsSchema } from './validation.js';

export interface CompiledPromptWarning {
  code:
    | 'OUT_OF_FRAME_LEAK'
    | 'COWBOY_FOOTWEAR_LEAK'
    | 'NUDE_CLOTHING_CONFLICT'
    | 'POS_NEG_CONFLICT'
    | 'STYLE_NEGATIVE_CONFLICT'
    | 'NEGATIVE_OVER_500'
    | 'POSITIVE_DENIAL_PHRASE'
    | 'DUPLICATE_TAGS'
    | 'TOKEN_BUDGET_HIGH'
    | 'MISSING_PROMPT'
    | 'MISSING_CHARACTER_TAGS'
    | 'REPEATED_PRESET_NEGATIVES';
  severity: 'warn' | 'info';
  message: string;
}

const POSITIVE_DENIAL_RE = /\b(?:no|without|not wearing|never|don't|do not)\s+(?:glasses|hat|shoes|footwear|clothes|clothing|shirt|pants|jeans|skirt|jacket|hoodie|bra|panties|underwear|background|people|weapon|eyes|light|lighting|hands|legs|feet|upper body|full body)\b/gi;

const UPPER_FRAMING_RE = /\b(?:upper body|portrait|close-?up|bust|headshot|face focus|shoulders up|chest up)\b/i;
const FULL_BODY_RE = /\b(?:full body|wide shot|very wide shot|cowboy shot)\b/i;
const COWBOY_FRAMING_RE = /\bcowboy shot\b/i;

const FOOTWEAR_FEET_RE = /\b(?:shoes|boots|sneakers|loafers|high heels|heels|sandals|slippers|footwear|mary janes|uwabaki|barefoot|feet|foot|toes|ankles|anklet|anklets)\b/gi;
const LOWER_BODY_RE = /\b(?:shoes|boots|sneakers|loafers|high heels|heels|sandals|slippers|footwear|mary janes|uwabaki|barefoot|feet|foot|toes|ankles|anklet|anklets|socks|kneehighs|thighhighs|over-kneehighs|pantyhose|stockings|tights|legwear|miniskirt|pleated skirt|skirt|shorts|jeans|pants|trousers|panties|garter belt|garter straps)\b/gi;

const NUDE_RE = /\b(?:nude|completely nude|naked|topless|bottomless|nipples|pussy|vaginal|penis)\b/gi;
const HEAVY_CLOTHING_RE = /\b(?:school uniform|serafuku|sailor uniform|blazer|jacket|coat|trench coat|dress|wedding dress|sweater|hoodie|business suit|cardigan|military uniform|maid headdress|apron)\b/gi;

function extractMatches(text: string, re: RegExp): string[] {
  const found = new Set<string>();
  const copy = new RegExp(re.source, re.flags);
  let m: RegExpExecArray | null;
  while ((m = copy.exec(text)) !== null) {
    found.add(m[0].toLowerCase());
  }
  return [...found];
}

function splitBareTags(text: string): string[] {
  return text
    .replace(/[-+]?\d+(?:\.\d+)?::|::|[{}\[\]]/g, '')
    .split(',')
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
}

function estimateApproxTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const wordLike = trimmed.split(/[\s,]+/).filter(Boolean).length;
  const charBased = Math.ceil(trimmed.length / 4);
  return Math.max(Math.ceil(wordLike * 1.15), charBased);
}

function modelTokenBudget(model: Settings['model']): number {
  if (model === 'v5-full') return 1471;
  if (model === 'v5-curated') return 703;
  return 512;
}

/**
 * Assemble the EXACT final NovelAI prompt per preset and run static pre-flight conflict checks
 * (out-of-frame leaks, nude+clothing leaks, pos/neg conflicts, duplicate tags, repeated negative boilerplate, token budget).
 */
export function previewCompiledPrompts(studio: Studio, rawArgs: unknown) {
  const input = previewCompiledPromptsSchema.parse(rawArgs);
  const project = studio.project(input.projectId);
  const settings = studio.resolveProjectSettings(project);
  const budget = modelTokenBudget(settings.model);
  const resolveProj = (pid: string) => studio.store.get<Project>('projects', pid);

  const keyFilter = input.presetKeys ? new Set(input.presetKeys) : null;
  const idFilter = input.presetIds ? new Set(input.presetIds) : null;
  const enabledPresets = project.presets.filter(p => p.enabled);

  // Project-wide repeated negativePrompt check (output-token waste detector)
  const projectWarnings: CompiledPromptWarning[] = [];
  const negCounts = new Map<string, number>();
  for (const p of enabledPresets) {
    const neg = (p.negativePrompt ?? '').trim();
    if (neg.length >= 30) negCounts.set(neg, (negCounts.get(neg) ?? 0) + 1);
  }
  const repeatedNegEntry = [...negCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  if (repeatedNegEntry && repeatedNegEntry[1] >= 3) {
    projectWarnings.push({
      code: 'REPEATED_PRESET_NEGATIVES',
      severity: 'info',
      message: `동일한 긴 negativePrompt(${repeatedNegEntry[0].length}자)가 ${repeatedNegEntry[1]}개 프리셋에 중복 저장되어 있습니다. 공통 제외 태그는 캐릭터 negativeTags에 한 번만 두고 개별 프리셋은 비워두면 프롬프트와 AI 출력 토큰을 크게 줄일 수 있습니다.`,
    });
  }

  const matchedPresets = enabledPresets.filter(p => {
    if (keyFilter && !keyFilter.has(p.key)) return false;
    if (idFilter && !idFilter.has(p.id)) return false;
    return true;
  });

  const auditedAll = matchedPresets.map(preset => {
    const compiled = composePrompt(settings, project, preset, resolveProj);
    const warnings: CompiledPromptWarning[] = [];
    const detached = Boolean(preset.detachCharacterDesign);
    const effectiveFraming = (preset.framing ?? '').trim();
    const char1TagSource = [detached ? '' : project.characterTags, preset.prompt].filter(Boolean).join(', ');
    const char1FullSource = [
      char1TagSource,
      settings.model.startsWith('v5') && !detached ? (project.characterNaturalLanguage ?? '') : '',
      settings.model.startsWith('v5') ? (preset.naturalLanguage ?? '') : '',
    ].filter(Boolean).join('\n');

    if (!preset.prompt.trim()) {
      warnings.push({ code: 'MISSING_PROMPT', severity: 'warn', message: '프리셋 prompt가 비어 있어 생성할 수 없습니다.' });
    }
    if (!detached && !project.characterTags.trim()) {
      warnings.push({ code: 'MISSING_CHARACTER_TAGS', severity: 'warn', message: '공통 외형 태그(characterTags)가 비어 있습니다. 독립 프리셋이라면 detachCharacterDesign: true를 설정하세요.' });
    }

    // 1. Out-of-frame object leaks
    const isUpperFraming = UPPER_FRAMING_RE.test(effectiveFraming) && !FULL_BODY_RE.test(effectiveFraming);
    const isCowboyFraming = COWBOY_FRAMING_RE.test(effectiveFraming) && !/\bfull body\b/i.test(effectiveFraming);
    if (isUpperFraming) {
      const leaked = extractMatches(char1FullSource, LOWER_BODY_RE);
      if (leaked.length > 0) {
        const fromShared = !detached && extractMatches(`${project.characterTags}\n${project.characterNaturalLanguage ?? ''}`, LOWER_BODY_RE).length > 0;
        warnings.push({
          code: 'OUT_OF_FRAME_LEAK',
          severity: 'warn',
          message: `상반신/얼굴 구도(${effectiveFraming})인데 화면 밖 하의·신발·발 관련 표현(${leaked.slice(0, 6).join(', ')})이 포함되어 있습니다. NAI가 이를 억지로 그리려다 전신/앉은 자세로 구도가 망가질 수 있습니다.${fromShared ? ' 공통 characterTags에서 유입되었으므로 detachCharacterDesign: true 또는 공통 태그 정리를 검토하세요.' : ''}`,
        });
      }
    } else if (isCowboyFraming) {
      const leaked = extractMatches(char1FullSource, FOOTWEAR_FEET_RE);
      if (leaked.length > 0) {
        const fromShared = !detached && extractMatches(`${project.characterTags}\n${project.characterNaturalLanguage ?? ''}`, FOOTWEAR_FEET_RE).length > 0;
        warnings.push({
          code: 'COWBOY_FOOTWEAR_LEAK',
          severity: 'warn',
          message: `허벅지 이상 구도(${effectiveFraming})인데 신발·발 관련 표현(${leaked.slice(0, 6).join(', ')})이 포함되어 구도가 전신으로 밀릴 수 있습니다.${fromShared ? ' 공통 characterTags에서 유입되었습니다.' : ''}`,
        });
      }
    }

    // 2. Nude vs clothing conflict
    const nudeTerms = extractMatches(char1FullSource, NUDE_RE);
    const clothingTerms = extractMatches(char1FullSource, HEAVY_CLOTHING_RE);
    if (nudeTerms.length > 0 && clothingTerms.length > 0) {
      warnings.push({
        code: 'NUDE_CLOTHING_CONFLICT',
        severity: 'warn',
        message: `노출 태그(${nudeTerms.slice(0, 4).join(', ')})와 의상 태그(${clothingTerms.slice(0, 4).join(', ')})가 동시에 포함되어 있습니다.${!detached ? ' detachCharacterDesign: true가 누락되어 공통 의상이 섞였을 가능성이 높습니다.' : ''}`,
      });
    }

    // 3. Duplicate tags across shared characterTags + preset.prompt
    const barePosList = splitBareTags(char1TagSource);
    const seenPos = new Set<string>();
    const dupPos = new Set<string>();
    for (const t of barePosList) {
      if (seenPos.has(t)) dupPos.add(t);
      else seenPos.add(t);
    }
    if (dupPos.size > 0) {
      warnings.push({
        code: 'DUPLICATE_TAGS',
        severity: 'info',
        message: `공통 외형과 프리셋 사이에 중복 태그가 있습니다: ${[...dupPos].slice(0, 8).join(', ')}`,
      });
    }

    // 4. Positive vs Negative contradiction
    const customNegRaw = [detached ? '' : project.negativeTags, preset.negativePrompt].filter(Boolean).join(', ');
    const bareNegSet = new Set(splitBareTags(customNegRaw));
    const bothPosNeg = [...seenPos].filter(t => bareNegSet.has(t));
    if (bothPosNeg.length > 0) {
      warnings.push({
        code: 'POS_NEG_CONFLICT',
        severity: 'warn',
        message: `긍정·부정(UC) 프롬프트에 동시에 들어간 태그가 있습니다: ${bothPosNeg.slice(0, 6).join(', ')}`,
      });
    }

    // 4a. Active Style vs Character/Preset Negative contradiction (e.g. pixel art in style + pixel art/pixelated in negative)
    const styleNegConflicts = findStyleNegativeConflicts(settings, customNegRaw);
    if (styleNegConflicts.length > 0) {
      warnings.push({
        code: 'STYLE_NEGATIVE_CONFLICT',
        severity: 'warn',
        message: `활성 화풍·퀄리티 프롬프트(stylePrompt/qualityPrompt/suffixPrompt)와 충돌하는 태그(${styleNegConflicts.slice(0, 6).join(', ')})가 캐릭터/프리셋 네거티브에 포함되어 화풍을 상쇄할 수 있습니다. 네거티브에서 해당 스타일 태그를 제거하세요.`,
      });
    }

    // 4b. Negative prompt bloat (>500 chars on character+preset negatives breaks NAI probability manifold)
    if (customNegRaw.length > 500) {
      warnings.push({
        code: 'NEGATIVE_OVER_500',
        severity: 'warn',
        message: `캐릭터+프리셋 네거티브 길이(${customNegRaw.length}자)가 500자를 초과했습니다. 네거티브에 금지어를 잔뜩 쌓으면 NAI 확률 분포가 망가져 기괴한 해부학·구도 오류가 발생합니다. 네거티브는 500자 이내(편향 억제용 최소 태그만)로 줄이고, 먼저 포지티브에서 충돌 묘사를 지워 정리하세요.`,
      });
    }

    // 4c. Positive denial phrasing ("no X", "without X", "not wearing X") disrupts NAI diffusion probability
    const denialHits = extractMatches(char1FullSource, POSITIVE_DENIAL_RE);
    if (denialHits.length > 0) {
      warnings.push({
        code: 'POSITIVE_DENIAL_PHRASE',
        severity: 'warn',
        message: `포지티브/자연어에 부정 표현(${denialHits.slice(0, 4).join(', ')})이 포함되어 있습니다. NAI에서 포지티브에 부정어를 적으면 확률 경로가 깨져 그림이 망가질 수 있으니, 나오면 안 되는 요소는 포지티브에서 언급 자체를 삭제하세요.`,
      });
    }

    // 5. Approximate token budget check
    const combinedForEstimate = compiled.characterPrompts?.length
      ? `${compiled.basePrompt ?? ''}\n${compiled.characterPrompts.map(c => c.prompt).join('\n')}`
      : compiled.prompt;
    const estimatedTokens = estimateApproxTokens(combinedForEstimate);
    const ratio = +(estimatedTokens / budget).toFixed(2);
    if (estimatedTokens > budget) {
      warnings.push({
        code: 'TOKEN_BUDGET_HIGH',
        severity: 'warn',
        message: `추정 프롬프트 길이(${estimatedTokens} tok)가 ${settings.model} 대략적 예산(${budget} tok)을 초과합니다. 중복 태그나 장황한 자연어를 줄이세요.`,
      });
    } else if (estimatedTokens > Math.round(budget * 0.85)) {
      warnings.push({
        code: 'TOKEN_BUDGET_HIGH',
        severity: 'info',
        message: `추정 프롬프트 길이(${estimatedTokens} tok)가 ${settings.model} 예산(${budget} tok)의 ${Math.round(ratio * 100)}%에 근접합니다.`,
      });
    }

    return {
      presetId: preset.id,
      key: preset.key,
      label: preset.label,
      width: preset.width ?? settings.width,
      height: preset.height ?? settings.height,
      framing: effectiveFraming,
      background: settings.background === 'ai' ? (preset.background ?? '') : settings.background,
      detachCharacterDesign: detached,
      estimatedTokens,
      tokenBudgetRatio: ratio,
      compiledPrompt: compiled.prompt,
      compiledNegativePrompt: compiled.negativePrompt,
      ...(compiled.characterPrompts?.length ? {
        basePrompt: compiled.basePrompt,
        useCoords: compiled.useCoords,
        characterPrompts: compiled.characterPrompts,
      } : {}),
      warnings,
    };
  });

  const warningPresetCount = auditedAll.filter(item => item.warnings.length > 0).length;
  const isTargeted = Boolean(input.presetKeys?.length || input.presetIds?.length);
  const onlyWarnings = input.onlyWarnings !== undefined ? input.onlyWarnings : !isTargeted;
  const filtered = onlyWarnings ? auditedAll.filter(item => item.warnings.length > 0) : auditedAll;
  const offset = input.offset ?? 0;
  const limit = Math.min(50, input.limit ?? 20);
  const slice = filtered.slice(offset, offset + limit);
  const includeCompiledText = input.includeCompiledText !== undefined
    ? input.includeCompiledText
    : (isTargeted && slice.length <= 5);

  const MAX_RESPONSE_BYTES = 28_000;
  const page: Array<Record<string, unknown>> = [];
  let runningBytes = 600 + Buffer.byteLength(JSON.stringify(projectWarnings), 'utf8');
  let truncatedForTokenSafety = false;

  for (const item of slice) {
    const entry: Record<string, unknown> = includeCompiledText
      ? item
      : {
          presetId: item.presetId,
          key: item.key,
          label: item.label,
          width: item.width,
          height: item.height,
          framing: item.framing,
          background: item.background,
          detachCharacterDesign: item.detachCharacterDesign,
          estimatedTokens: item.estimatedTokens,
          tokenBudgetRatio: item.tokenBudgetRatio,
          warnings: item.warnings,
        };
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (page.length > 0 && runningBytes + entryBytes > MAX_RESPONSE_BYTES) {
      truncatedForTokenSafety = true;
      break;
    }
    page.push(entry);
    runningBytes += entryBytes;
  }

  const resolvedStyle = studio.resolveProjectStyle(project);
  return {
    projectId: project.id,
    projectName: project.name,
    model: settings.model,
    activeStylePrompts: {
      readOnly: !settings.allowAiStyleEdit,
      ...(resolvedStyle ? { presetId: resolvedStyle.id, presetName: resolvedStyle.name } : {}),
      stylePrompt: settings.stylePrompt,
      qualityPrompt: settings.qualityPrompt,
      suffixPrompt: settings.suffixPrompt,
      negativePrompt: settings.negativePrompt,
      addQualityTags: settings.addQualityTags,
    },
    tokenBudget: budget,
    studioHasExactTokenizer: false,
    onlyWarnings,
    includeCompiledText,
    totalEnabledPresets: enabledPresets.length,
    matchedCount: matchedPresets.length,
    warningPresetCount,
    offset,
    returnedCount: page.length,
    hasMore: offset + page.length < filtered.length,
    ...(truncatedForTokenSafety ? { truncatedForTokenSafety: true } : {}),
    projectWarnings,
    presets: page as typeof slice,
  };
}
