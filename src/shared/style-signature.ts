import type { Asset, BackgroundMode, Project, ProjectFolder, Settings, StylePreset } from './types.js';

export const BACKGROUND_MODE_LABELS: Record<BackgroundMode, string> = {
  white: '하양 (흰 배경)',
  transparent: '투명 배경 · V5',
  ai: 'AI 지정 (프리셋별 자동)',
  custom: '사용자 지정 (직접 태그)',
};

export function resolveProjectEffectiveSettings(
  project: Project,
  globalSettings: Settings,
  styles: StylePreset[],
): Settings {
  const style = project.stylePresetId ? styles.find(s => s.id === project.stylePresetId) : undefined;
  const merged: Settings = style
    ? {
        ...globalSettings,
        ...(style.generation ?? {}),
        allowAiStyleEdit: globalSettings.allowAiStyleEdit,
        allowAiCharacterPosition: globalSettings.allowAiCharacterPosition,
        preventDuplicateFolderPresetPoses: globalSettings.preventDuplicateFolderPresetPoses,
        folderPoseGuardMode: globalSettings.folderPoseGuardMode,
        allowMcpAgentCall: globalSettings.allowMcpAgentCall,
        agentSystemPrompt: globalSettings.agentSystemPrompt,
        subagentProfileId: globalSettings.subagentProfileId ?? null,
        lockQueueSettingsOnEnqueue: globalSettings.lockQueueSettingsOnEnqueue !== false,
        stylePrompt: style.stylePrompt,
        qualityPrompt: style.qualityPrompt,
        suffixPrompt: style.suffixPrompt,
        negativePrompt: style.negativePrompt,
      }
    : globalSettings;
  if (!project.backgroundOverride) return merged;
  return {
    ...merged,
    background: project.backgroundOverride,
    ...(project.backgroundOverride === 'custom'
      ? { backgroundPrompt: project.backgroundPromptOverride ?? '' }
      : {}),
  };
}

export interface StylePromptFields {
  stylePrompt?: string;
  qualityPrompt?: string;
  suffixPrompt?: string;
}

export const STYLE_MISMATCH_CHARACTER_MIN_ASSETS = 5;
export const STYLE_MISMATCH_FOLDER_MIN_ASSETS = 8;
export const STYLE_MISMATCH_DOMINANT_RATIO = 0.6;

export function normalizeStyleSegment(value?: string): string {
  return (value ?? '')
    .trim()
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ');
}

export function computeStyleKey(source: StylePromptFields): string {
  return [
    normalizeStyleSegment(source.stylePrompt),
    normalizeStyleSegment(source.qualityPrompt),
    normalizeStyleSegment(source.suffixPrompt),
  ].join('\n');
}

export function computeQueueVariantKey(
  settings: Pick<Settings, 'model' | 'stylePrompt' | 'qualityPrompt' | 'suffixPrompt' | 'negativePrompt' | 'addQualityTags' | 'background' | 'backgroundPrompt' | 'width' | 'height' | 'steps' | 'guidance' | 'cfgRescale' | 'sampler'>,
  widthOverride?: number | null,
  heightOverride?: number | null,
): string {
  return JSON.stringify({
    model: settings.model,
    style: computeStyleKey(settings),
    neg: normalizeStyleSegment(settings.negativePrompt),
    aq: Boolean(settings.addQualityTags),
    bg: settings.background,
    bgPrompt: settings.background === 'custom' ? normalizeStyleSegment(settings.backgroundPrompt) : '',
    w: widthOverride ?? settings.width,
    h: heightOverride ?? settings.height,
    steps: settings.steps,
    guidance: settings.guidance,
    cfgRescale: settings.cfgRescale,
    sampler: settings.sampler,
  });
}

export function summarizeStylePrompt(stylePrompt?: string, maxLen = 44): string {
  const clean = normalizeStyleSegment(stylePrompt);
  if (!clean) return '화풍 프롬프트 없음';
  return clean.length > maxLen ? `${clean.slice(0, maxLen).trimEnd()}…` : clean;
}

export interface ResolvedStyleSummary {
  styleKey: string;
  styleName: string;
  stylePrompt: string;
  matchedStyleId: string | null;
}

export function buildStyleLookup(styles: StylePreset[]) {
  const byKey = new Map<string, StylePreset>();
  const byStylePrompt = new Map<string, StylePreset>();
  for (const s of styles) {
    const key = computeStyleKey(s);
    if (!byKey.has(key)) byKey.set(key, s);
    const sp = normalizeStyleSegment(s.stylePrompt);
    if (sp && !byStylePrompt.has(sp)) byStylePrompt.set(sp, s);
  }
  return { byKey, byStylePrompt };
}

export function resolveStyleSummary(
  source: StylePromptFields,
  styles: StylePreset[],
  options?: {
    preferredStyleId?: string | null;
    preferredStyleName?: string | null;
    lookup?: ReturnType<typeof buildStyleLookup>;
  },
): ResolvedStyleSummary {
  const styleKey = computeStyleKey(source);
  const cleanStylePrompt = normalizeStyleSegment(source.stylePrompt);
  const lookup = options?.lookup ?? buildStyleLookup(styles);

  if (options?.preferredStyleId) {
    const preferred = styles.find(s => s.id === options.preferredStyleId);
    if (preferred && computeStyleKey(preferred) === styleKey) {
      return {
        styleKey,
        styleName: preferred.name,
        stylePrompt: cleanStylePrompt.slice(0, 180),
        matchedStyleId: preferred.id,
      };
    }
  }

  const exact = lookup.byKey.get(styleKey);
  if (exact) {
    return {
      styleKey,
      styleName: exact.name,
      stylePrompt: cleanStylePrompt.slice(0, 180),
      matchedStyleId: exact.id,
    };
  }

  if (cleanStylePrompt) {
    const partial = lookup.byStylePrompt.get(cleanStylePrompt);
    if (partial) {
      return {
        styleKey,
        styleName: `${partial.name} (일부 변경)`,
        stylePrompt: cleanStylePrompt.slice(0, 180),
        matchedStyleId: partial.id,
      };
    }
  }

  if (options?.preferredStyleName?.trim()) {
    return {
      styleKey,
      styleName: options.preferredStyleName.trim(),
      stylePrompt: cleanStylePrompt.slice(0, 180),
      matchedStyleId: null,
    };
  }

  return {
    styleKey,
    styleName: summarizeStylePrompt(cleanStylePrompt, 42),
    stylePrompt: cleanStylePrompt.slice(0, 180),
    matchedStyleId: null,
  };
}

export function resolveProjectEffectiveStyle(
  project: Project,
  globalSettings: Settings,
  styles: StylePreset[],
  lookup?: ReturnType<typeof buildStyleLookup>,
): ResolvedStyleSummary & { sourceLabel: string } {
  if (project.stylePresetId) {
    const preset = styles.find(s => s.id === project.stylePresetId);
    if (preset) {
      return {
        ...resolveStyleSummary(preset, styles, { preferredStyleId: preset.id, preferredStyleName: preset.name, lookup }),
        sourceLabel: '캐릭터 전용 화풍',
      };
    }
  }
  return {
    ...resolveStyleSummary(globalSettings, styles, { lookup }),
    sourceLabel: '스튜디오 기본 화풍',
  };
}

export function assetStyleInfo(
  asset: Asset | undefined,
  styles: StylePreset[],
  lookup?: ReturnType<typeof buildStyleLookup>,
): ResolvedStyleSummary | null {
  if (!asset) return null;
  if (asset.generation) {
    return resolveStyleSummary(asset.generation.settings, styles, {
      preferredStyleId: asset.generation.stylePresetId,
      preferredStyleName: asset.generation.styleName,
      lookup,
    });
  }
  if (asset.generationSummary?.styleKey !== undefined) {
    const l = lookup ?? buildStyleLookup(styles);
    const exact = l.byKey.get(asset.generationSummary.styleKey);
    return {
      styleKey: asset.generationSummary.styleKey,
      styleName: exact?.name ?? asset.generationSummary.styleName ?? summarizeStylePrompt(asset.generationSummary.stylePrompt, 42),
      stylePrompt: asset.generationSummary.stylePrompt ?? '',
      matchedStyleId: exact?.id ?? asset.generationSummary.stylePresetId ?? null,
    };
  }
  return null;
}

export interface StyleMismatchReport {
  scope: 'character' | 'folder';
  scopeName: string;
  folderId: string | null;
  affectedProjectIds: string[];
  affectedProjectNames: string[];
  dominantStyleKey: string;
  dominantStyleName: string;
  dominantStylePrompt: string;
  dominantMatchedStyleId: string | null;
  dominantCount: number;
  totalGeneratedCount: number;
  currentStyleKey: string;
  currentStyleName: string;
  currentStylePrompt: string;
  currentStyleSource: string;
  dismissKey: string;
}

function collectDominantStyle(
  projects: Project[],
  assetMap: Map<string, Asset>,
  styles: StylePreset[],
  lookup: ReturnType<typeof buildStyleLookup>,
) {
  let total = 0;
  const counts = new Map<string, { count: number; info: ResolvedStyleSummary }>();
  for (const proj of projects) {
    for (const preset of proj.presets) {
      if (!preset.resultAssetId) continue;
      const info = assetStyleInfo(assetMap.get(preset.resultAssetId), styles, lookup);
      if (!info) continue;
      total++;
      const entry = counts.get(info.styleKey);
      if (entry) entry.count++;
      else counts.set(info.styleKey, { count: 1, info });
    }
  }
  let top: { count: number; info: ResolvedStyleSummary } | null = null;
  for (const entry of counts.values()) {
    if (!top || entry.count > top.count) top = entry;
  }
  return { total, top };
}

/**
 * Detect whether generating the target project(s) would clash with an already-established style
 * on the character (>= 5 images & >= 60% share) or its folder (>= 8 images & >= 60% share).
 * Intentionally ignores small test counts (< 5 / < 8) and unfiled folder siblings so style testing never nags.
 */
export function detectStyleMismatch(params: {
  targets: Project[];
  allProjects: Project[];
  folders: ProjectFolder[];
  assetMap: Map<string, Asset>;
  styles: StylePreset[];
  globalSettings: Settings;
  dismissedKeys?: Set<string>;
}): StyleMismatchReport | null {
  const { targets, allProjects, folders, assetMap, styles, globalSettings, dismissedKeys } = params;
  if (!targets.length) return null;
  const lookup = buildStyleLookup(styles);
  const folderNameById = new Map(folders.map(f => [f.id, f.name]));
  const folderCache = new Map<string, ReturnType<typeof collectDominantStyle>>();

  let firstReport: StyleMismatchReport | null = null;

  for (const proj of targets) {
    const effective = resolveProjectEffectiveStyle(proj, globalSettings, styles, lookup);
    const charStats = collectDominantStyle([proj], assetMap, styles, lookup);
    const charHasDominant = Boolean(
      charStats.top
      && charStats.top.count >= STYLE_MISMATCH_CHARACTER_MIN_ASSETS
      && charStats.top.count / charStats.total >= STYLE_MISMATCH_DOMINANT_RATIO,
    );

    if (charHasDominant && charStats.top) {
      if (charStats.top.info.styleKey === effective.styleKey) {
        continue;
      }
      const dismissKey = `char:${proj.id}:${charStats.top.info.styleKey}=>${effective.styleKey}`;
      if (dismissedKeys?.has(dismissKey)) continue;
      if (!firstReport) {
        firstReport = {
          scope: 'character',
          scopeName: proj.name,
          folderId: proj.folderId ?? null,
          affectedProjectIds: [proj.id],
          affectedProjectNames: [proj.name],
          dominantStyleKey: charStats.top.info.styleKey,
          dominantStyleName: charStats.top.info.styleName,
          dominantStylePrompt: charStats.top.info.stylePrompt,
          dominantMatchedStyleId: charStats.top.info.matchedStyleId,
          dominantCount: charStats.top.count,
          totalGeneratedCount: charStats.total,
          currentStyleKey: effective.styleKey,
          currentStyleName: effective.styleName,
          currentStylePrompt: effective.stylePrompt,
          currentStyleSource: effective.sourceLabel,
          dismissKey,
        };
      } else if (
        firstReport.scope === 'character'
        && firstReport.dominantStyleKey === charStats.top.info.styleKey
        && firstReport.currentStyleKey === effective.styleKey
      ) {
        firstReport.affectedProjectIds.push(proj.id);
        firstReport.affectedProjectNames.push(proj.name);
      }
      continue;
    }

    // Character itself does not yet have an established style (>= 5 images):
    // check named folder siblings (>= 8 images & >= 60%) to catch forgotten global style switches.
    if (!proj.folderId) continue;
    let folderStats = folderCache.get(proj.folderId);
    if (!folderStats) {
      const siblings = allProjects.filter(p => p.folderId === proj.folderId);
      folderStats = collectDominantStyle(siblings, assetMap, styles, lookup);
      folderCache.set(proj.folderId, folderStats);
    }
    const folderHasDominant = Boolean(
      folderStats.top
      && folderStats.top.count >= STYLE_MISMATCH_FOLDER_MIN_ASSETS
      && folderStats.top.count / folderStats.total >= STYLE_MISMATCH_DOMINANT_RATIO,
    );
    if (!folderHasDominant || !folderStats.top) continue;
    if (folderStats.top.info.styleKey === effective.styleKey) continue;

    const dismissKey = `folder:${proj.folderId}:${folderStats.top.info.styleKey}=>${effective.styleKey}`;
    if (dismissedKeys?.has(dismissKey)) continue;
    if (!firstReport) {
      firstReport = {
        scope: 'folder',
        scopeName: folderNameById.get(proj.folderId) ?? '현재 폴더',
        folderId: proj.folderId,
        affectedProjectIds: [proj.id],
        affectedProjectNames: [proj.name],
        dominantStyleKey: folderStats.top.info.styleKey,
        dominantStyleName: folderStats.top.info.styleName,
        dominantStylePrompt: folderStats.top.info.stylePrompt,
        dominantMatchedStyleId: folderStats.top.info.matchedStyleId,
        dominantCount: folderStats.top.count,
        totalGeneratedCount: folderStats.total,
        currentStyleKey: effective.styleKey,
        currentStyleName: effective.styleName,
        currentStylePrompt: effective.stylePrompt,
        currentStyleSource: effective.sourceLabel,
        dismissKey,
      };
    } else if (
      firstReport.scope === 'folder'
      && firstReport.folderId === proj.folderId
      && firstReport.dominantStyleKey === folderStats.top.info.styleKey
      && firstReport.currentStyleKey === effective.styleKey
    ) {
      firstReport.affectedProjectIds.push(proj.id);
      firstReport.affectedProjectNames.push(proj.name);
    }
  }

  return firstReport;
}
