import { randomInt } from 'node:crypto';
import { rmSync } from 'node:fs';
import { readFile, stat, writeFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Writable } from 'node:stream';
import sharp from 'sharp';
import { Store, id, now } from './store.js';
import { EMOTIONS, type BackgroundMode, type CharacterDesign, type CharacterPosition, type CharacterPromptEntry, type CompanionCharacter, type InpaintMask, type JobInpaintConfig, type PresetCharacterSlot, type PresetInpaintConfig, type Project, type ProjectFolder, type ProjectSnapshot, type SnapshotSource, type Preset, type Settings, type Asset, type Job, type Reference, type ExportOptions, type Account, type StylePreset, type GuideModule, type TrashedProject, type TrashedProjectSummary } from '../shared/types.js';
import { BUILTIN_PRESET_CATALOG_MODULE_ID, getPresetPack } from './preset-catalog.js';
import { addPresetPackSchema, batchInpaintSchema, companionCharacterSchema, maskSaveSchema, maskUpdateSchema, presetCharacterSlotSchema, referenceSchema } from './validation.js';
import { settingsSchema, projectCreateSchema, projectPatchSchema, presetSchema, batchSchema, uiBatchSchema, addReferencesFromAssetsSchema, manageReferencesSchema, exportSchema, agentPlanSchema, patchPresetsSchema, clonePresetsSchema, deletePresetsSchema, renamePresetsSchema, setPresetSeedSchema, updateStylePromptsSchema, folderStyleSchema, readModuleSchema, readCharacterSchema, inspectStudioSchema, checkpointSchema, rollbackProjectSchema, rollbackFolderSchema, validateAgentTags, folderSchema, folderIdSchema, moveProjectsSchema, refreshQueueSchema } from './validation.js';
import { BUILTIN_DANBOORU_OFFLINE_MODULE_ID, BUILTIN_E621_FURRY_MODULE_ID, BUILTIN_WORKFLOW_MODULE_ID, buildDesignBrief } from './design-workflow.js';
import { mcpFolderId } from './mcp-schema.js';
import { alignToInpaintSize, applyInpaintOutputMask, fetchSubscription, generateImage, NovelAIError, isFreeEligible, modelSupportsReferenceWithInpaint, modelSupportsTransparentInpaint, snapMaskToGrid } from './novelai.js';
import { parseImport } from './imports.js';
import { createExport } from './exports.js';
import { compileCharacterTags, designSourceFingerprint, designStatus, IDENTITY_PARTS, normalizeCharacterDesignInput, promptContextFingerprint, sourceSheetHash } from './design.js';
import { validatePromptPlan } from './prompt-policy.js';
import { ALLOWED_IMAGE_EXTENSIONS, UUID_PATTERN, readBoundedLocalFile, resolveInsideDir } from './path-safety.js';
import { findSiblingPoseConflicts, resolveFolderPoseGuardMode } from './pose-policy.js';
import { BACKGROUND_MODE_LABELS, computeQueueVariantKey, resolveStyleSummary } from '../shared/style-signature.js';
import { openZip64Reader, planZip64Store, streamZip64Store, type Zip64Entry, type Zip64Plan, type Zip64ReadEntry } from './zip64-stream.js';

export class StudioError extends Error { constructor(message: string, readonly status = 400) { super(message); } }
export const joinPrompt = (...parts: string[]) => parts.filter(p => p.length > 0).join(', ');
export function composePrompt(
  settings: Settings,
  project: Project,
  preset: Preset,
  resolveProject?: (projectId: string) => Project | undefined,
) {
  const isV5 = settings.model.startsWith('v5');
  const framing = preset.framing?.trim() ?? '';
  const background = settings.background === 'transparent'
    ? 'transparent background'
    : settings.background === 'custom'
      ? (settings.backgroundPrompt?.trim() ?? '')
      : settings.background === 'ai'
        ? (preset.background?.trim() ?? '')
        : 'white background';
  const detached = Boolean(preset.detachCharacterDesign);

  const presetSlots = preset.characters ?? [];
  const slotByCompanionId = new Map<string, PresetCharacterSlot>();
  const extraOnlySlots: PresetCharacterSlot[] = [];
  for (const slot of presetSlots) {
    if (slot.companionId) slotByCompanionId.set(slot.companionId, slot);
    else if (slot.enabled !== false) extraOnlySlots.push(slot);
  }

  const resolvedExtraChars: Array<{ label: string; prompt: string; uc: string; position?: CharacterPosition | null }> = [];
  const resolveExtra = (
    label: string,
    companion: CompanionCharacter | undefined,
    slot: PresetCharacterSlot | undefined,
  ) => {
    const linkedId = slot?.linkedProjectId ?? companion?.linkedProjectId ?? null;
    const linkedProj = linkedId && resolveProject ? resolveProject(linkedId) : undefined;
    const tags = joinPrompt(
      linkedProj?.characterTags ?? '',
      companion?.characterTags ?? '',
      slot?.prompt ?? '',
    );
    const descs = isV5
      ? [
          linkedProj?.characterNaturalLanguage ?? '',
          companion?.characterNaturalLanguage ?? '',
          slot?.naturalLanguage ?? '',
        ].filter(part => part.trim().length > 0)
      : [];
    const charPrompt = descs.length ? [tags, ...descs].filter(part => part.length > 0).join('\n\n') : tags;
    const charUc = joinPrompt(
      linkedProj?.negativeTags ?? '',
      companion?.negativeTags ?? '',
      slot?.negativePrompt ?? '',
    );
    if (!charPrompt.trim()) return;
    resolvedExtraChars.push({
      label,
      prompt: charPrompt,
      uc: charUc,
      position: slot?.position ?? null,
    });
  };

  if (!detached) {
    for (const comp of project.companionCharacters ?? []) {
      const override = slotByCompanionId.get(comp.id);
      if (override?.enabled === false) continue;
      resolveExtra(override?.name || comp.name, comp, override);
    }
  }
  for (const slot of extraOnlySlots) {
    resolveExtra(slot.name || '캐릭터', undefined, slot);
  }
  const extraChars = resolvedExtraChars.slice(0, 5);

  const char1Tags = joinPrompt(detached ? '' : project.characterTags, preset.prompt);
  const char1Descriptions = isV5
    ? [detached ? '' : (project.characterNaturalLanguage ?? ''), preset.naturalLanguage ?? ''].filter(part => part.trim().length > 0)
    : [];
  const char1Prompt = char1Descriptions.length
    ? [char1Tags, ...char1Descriptions].filter(part => part.length > 0).join('\n\n')
    : char1Tags;
  const char1Uc = joinPrompt(detached ? '' : project.negativeTags, preset.negativePrompt);

  if (extraChars.length > 0) {
    const basePrompt = joinPrompt(
      settings.stylePrompt,
      settings.qualityPrompt,
      settings.addQualityTags ? 'best quality, amazing quality, very aesthetic' : '',
      preset.basePrompt?.trim() ?? '',
      framing,
      background,
      settings.suffixPrompt,
    );
    const baseNegativePrompt = settings.negativePrompt;
    const hasExplicitCoord = Boolean(preset.characterPosition || extraChars.some(c => c.position));
    const useCoords = preset.useCharacterCoords !== undefined ? preset.useCharacterCoords : hasExplicitCoord;
    const characterPrompts: CharacterPromptEntry[] = [
      ...(char1Prompt.trim() ? [{
        prompt: char1Prompt,
        uc: char1Uc,
        center: preset.characterPosition ? { x: preset.characterPosition.x, y: preset.characterPosition.y } : { x: 0.5, y: 0.5 },
      }] : []),
      ...extraChars.map(c => ({
        prompt: c.prompt,
        uc: c.uc,
        center: c.position ? { x: c.position.x, y: c.position.y } : { x: 0.5, y: 0.5 },
      })),
    ];
    const displayPrompt = [
      basePrompt ? `[Base] ${basePrompt}` : '',
      ...characterPrompts.map((entry, idx) => `[Char ${idx + 1}] ${entry.prompt}`),
    ].filter(Boolean).join('\n');
    const displayNegative = [
      baseNegativePrompt ? `[Base UC] ${baseNegativePrompt}` : '',
      ...characterPrompts.map((entry, idx) => entry.uc ? `[Char ${idx + 1} UC] ${entry.uc}` : ''),
    ].filter(Boolean).join('\n') || baseNegativePrompt;
    return {
      prompt: displayPrompt,
      negativePrompt: displayNegative,
      basePrompt,
      baseNegativePrompt,
      useCoords,
      characterPrompts,
    };
  }

  const tags = joinPrompt(settings.stylePrompt, settings.qualityPrompt, settings.addQualityTags ? 'best quality, amazing quality, very aesthetic' : '', detached ? '' : project.characterTags, preset.prompt, framing, background);
  const prompt = char1Descriptions.length ? [tags, ...char1Descriptions, settings.suffixPrompt].filter(part => part.length > 0).join('\n\n') : joinPrompt(tags, settings.suffixPrompt);
  const negativePrompt = joinPrompt(settings.negativePrompt, detached ? '' : project.negativeTags, preset.negativePrompt);
  if (preset.characterPosition) {
    const basePrompt = joinPrompt(settings.stylePrompt, settings.qualityPrompt, settings.addQualityTags ? 'best quality, amazing quality, very aesthetic' : '', preset.basePrompt?.trim() ?? '', framing, background, settings.suffixPrompt);
    return {
      prompt,
      negativePrompt,
      basePrompt,
      baseNegativePrompt: settings.negativePrompt,
      useCoords: true,
      characterPrompts: [{ prompt: char1Prompt, uc: char1Uc, center: { x: preset.characterPosition.x, y: preset.characterPosition.y } }],
    };
  }
  return { prompt, negativePrompt };
}
function makePreset(key: string, label: string, prompt: string): Preset { return { id: id(), key, label, prompt, negativePrompt: '', enabled: true, resultAssetId: null, revision: 1, suppressed: false }; }
type Dependencies = { generate?: typeof generateImage; subscription?: typeof fetchSubscription; startWorker?: boolean };

export class Studio {
  private busy = false;
  private timer?: NodeJS.Timeout;
  private abort?: AbortController;
  private nextRun = 0;
  private closed = false;
  private readonly generate: typeof generateImage;
  private readonly subscription: typeof fetchSubscription;
  constructor(readonly store: Store, options: Dependencies = {}) {
    this.generate = options.generate ?? generateImage; this.subscription = options.subscription ?? fetchSubscription;
    if (options.startWorker !== false) { this.timer = setInterval(() => { void this.tick().catch(() => { this.store.paused = true; }); }, 500); this.timer.unref(); }
  }
  project(projectId: string) { const p = this.store.get<Project>('projects', projectId); if (!p) throw new StudioError('캐릭터를 찾을 수 없습니다.', 404); return p; }
  folderSiblings(project: Project): Project[] {
    if (!project.folderId) return [];
    return this.store.list<Project>('projects').filter(p => p.id !== project.id && p.folderId === project.folderId);
  }
  folder(folderId: string) { const folder = this.store.get<ProjectFolder>('folders', folderId); if (!folder) throw new StudioError('폴더를 찾을 수 없습니다.', 404); return folder; }
  listFolders() {
    const counts = new Map<string, number>();
    for (const project of this.store.list<Project>('projects')) if (project.folderId) counts.set(project.folderId, (counts.get(project.folderId) ?? 0) + 1);
    return this.store.list<ProjectFolder>('folders').map(folder => ({ ...folder, projectCount: counts.get(folder.id) ?? 0 }));
  }
  private checkFolderName(name: string, exceptId?: string) {
    const normalized = name.normalize('NFC').toLocaleLowerCase('en-US');
    if (this.store.list<ProjectFolder>('folders').some(folder => folder.id !== exceptId && folder.name.normalize('NFC').toLocaleLowerCase('en-US') === normalized)) throw new StudioError('같은 이름의 폴더가 이미 있습니다.', 409);
  }
  createFolder(input: unknown): ProjectFolder {
    const { name } = folderSchema.parse(input); this.checkFolderName(name);
    const timestamp = now(); return this.store.put('folders', { id: id(), name, createdAt: timestamp, updatedAt: timestamp });
  }
  updateFolder(folderId: string, input: unknown): ProjectFolder {
    const { name } = folderSchema.parse(input), folder = this.folder(folderId); this.checkFolderName(name, folderId);
    return this.store.put('folders', { ...folder, name, updatedAt: now() });
  }
  deleteFolder(folderId: string, deleteProjects = false) {
    return this.store.transaction(() => {
      this.folder(folderId); let moved = 0, deletedProjects = 0;
      for (const project of this.store.list<Project>('projects')) if (project.folderId === folderId) {
        if (deleteProjects) {
          this.deleteProject(project.id);
          deletedProjects++;
        } else {
          this.store.put('projects', { ...project, folderId: null, updatedAt: now() }); moved++;
        }
      }
      this.store.remove('folders', folderId); return { ok: true as const, moved, deletedProjects };
    });
  }
  moveProjects(input: unknown) {
    const { projectIds, folderId } = moveProjectsSchema.parse(input);
    return this.store.transaction(() => {
      if (folderId !== null) this.folder(folderId);
      const projects = [...new Set(projectIds)].map(projectId => this.project(projectId));
      const updatedAt = now();
      const moved = projects.map(project => (project.folderId ?? null) === folderId ? project : this.store.put('projects', { ...project, folderId, updatedAt }));
      return { projects: moved, count: moved.length, folderId };
    });
  }
  preset(project: Project, presetId: string) { const p = project.presets.find(p => p.id === presetId); if (!p) throw new StudioError('프리셋을 찾을 수 없습니다.', 404); return p; }
  resolveProjectStyle(project: Project): StylePreset | null {
    return project.stylePresetId ? this.store.get<StylePreset>('styles', project.stylePresetId) ?? null : null;
  }
  resolveProjectSettings(project: Project): Settings {
    const base = this.store.settings;
    const style = this.resolveProjectStyle(project);
    const merged: Settings = style
      ? {
          ...base,
          ...(style.generation ?? {}),
          allowAiStyleEdit: base.allowAiStyleEdit,
          allowAiCharacterPosition: base.allowAiCharacterPosition,
          preventDuplicateFolderPresetPoses: base.preventDuplicateFolderPresetPoses,
          folderPoseGuardMode: base.folderPoseGuardMode,
          allowMcpAgentCall: base.allowMcpAgentCall,
          agentSystemPrompt: base.agentSystemPrompt,
          subagentProfileId: base.subagentProfileId ?? null,
          lockQueueSettingsOnEnqueue: base.lockQueueSettingsOnEnqueue !== false,
          stylePrompt: style.stylePrompt,
          qualityPrompt: style.qualityPrompt,
          suffixPrompt: style.suffixPrompt,
          negativePrompt: style.negativePrompt,
        }
      : base;
    if (!project.backgroundOverride) return merged;
    return {
      ...merged,
      background: project.backgroundOverride,
      ...(project.backgroundOverride === 'custom'
        ? { backgroundPrompt: project.backgroundPromptOverride ?? '' }
        : {}),
    };
  }
  isModuleEnabled(moduleId: string) {
    return Boolean(this.store.get<GuideModule>('modules', moduleId)?.enabled);
  }
  tagLookupOptions() {
    return {
      useLocalDanbooru: this.isModuleEnabled(BUILTIN_DANBOORU_OFFLINE_MODULE_ID),
      useLocalE621: this.isModuleEnabled(BUILTIN_E621_FURRY_MODULE_ID),
      dataDir: this.store.dataDir,
    };
  }
  listEnabledModules() {
    return this.store.list<GuideModule>('modules')
      .filter(mod => mod.enabled && mod.id !== BUILTIN_WORKFLOW_MODULE_ID && mod.content.trim())
      .map(mod => ({ id: mod.id, name: mod.name, description: mod.description }));
  }
  listDisabledModules() {
    return this.store.list<GuideModule>('modules')
      .filter(mod => !mod.enabled && mod.id !== BUILTIN_WORKFLOW_MODULE_ID && mod.content.trim())
      .map(mod => ({ id: mod.id, name: mod.name, description: mod.description, builtin: Boolean(mod.builtin) }));
  }
  readEnabledModule(input: { moduleId: string }): { id: string; name: string; description: string; content: string };
  readEnabledModule(input: { moduleIds: string[] } | { allEnabled: true }): { modules: Array<{ id: string; name: string; description: string; content: string }>; count: number };
  readEnabledModule(input: unknown): { id: string; name: string; description: string; content: string } | { modules: Array<{ id: string; name: string; description: string; content: string }>; count: number };
  readEnabledModule(input: unknown) {
    const parsed = readModuleSchema.parse(input);
    const all = this.store.list<GuideModule>('modules');
    const resolveOne = (rawKey: string) => {
      const key = rawKey.trim();
      const mod = all.find(m => m.id === key) ?? all.find(m => m.name.trim().toLowerCase() === key.toLowerCase());
      if (mod && !mod.enabled) {
        throw new StudioError(
          `비활성화(OFF)된 모듈입니다(${mod.name} / ${mod.id}). 사용자가 켠(ON) 모듈만 읽을 수 있습니다. 현재 작업에 도움이 되는 모듈이라면 사용자에게 상단 [모듈]에서 "${mod.name}"을 켜(ON) 두면 더 많은 정보를 참고할 수 있다고 안내하세요.`,
          403,
        );
      }
      if (!mod) {
        throw new StudioError(`비활성화(OFF)되었거나 존재하지 않는 모듈입니다(${key}). 사용자가 켠(ON) 모듈만 읽을 수 있습니다.`, 403);
      }
      return { id: mod.id, name: mod.name, description: mod.description, content: mod.content };
    };
    if (parsed.allEnabled) {
      const modules = all
        .filter(mod => mod.enabled && mod.id !== BUILTIN_WORKFLOW_MODULE_ID && mod.content.trim())
        .map(mod => ({ id: mod.id, name: mod.name, description: mod.description, content: mod.content }));
      return { modules, count: modules.length };
    }
    if (parsed.moduleIds?.length) {
      const seen = new Set<string>();
      const modules: Array<{ id: string; name: string; description: string; content: string }> = [];
      for (const key of parsed.moduleIds) {
        const mod = resolveOne(key);
        if (!seen.has(mod.id)) {
          seen.add(mod.id);
          modules.push(mod);
        }
      }
      return { modules, count: modules.length };
    }
    return resolveOne(parsed.moduleId!);
  }
  private buildCharacterReadPayload(
    p: Project,
    assetIds: Set<string>,
    unseenIds: Set<string>,
    options: {
      fields: 'full' | 'compact' | 'identity_only';
      statusFilter: 'all' | 'completed' | 'uncreated' | 'alert';
      presetKeys?: string[];
      presetQuery?: string;
      includeBrief: boolean;
      includeSheet: boolean;
      includeDesign: boolean;
      includeAssetReferenceMeta: boolean;
    },
  ) {
    const settings = this.resolveProjectSettings(p);
    const fp = designSourceFingerprint(p);
    const presetStatusSummary = this.store.presetStatusSummary(p, assetIds, unseenIds);
    const keyFilter = options.presetKeys?.length
      ? new Set(options.presetKeys.map(k => k.trim().toLocaleLowerCase('en-US')))
      : null;
    const queryTerms = options.presetQuery?.trim()
      ? options.presetQuery.trim().toLocaleLowerCase('en-US').split(/\s+/).filter(Boolean)
      : [];

    const isV5 = settings.model.startsWith('v5');
    const references = p.references.map(r => {
      const asset = options.includeAssetReferenceMeta ? this.store.get<Asset>('assets', r.assetId) : undefined;
      return {
        assetId: r.assetId,
        enabled: r.enabled,
        mode: r.mode,
        strength: r.strength,
        ...(isV5
          ? { preferSameOutfit: r.preferSameOutfit ?? (r.mode === 'character&style') }
          : { fidelity: r.fidelity }),
        ...(options.includeAssetReferenceMeta
          ? {
              filename: asset?.filename ?? null,
              width: asset?.width ?? null,
              height: asset?.height ?? null,
            }
          : {}),
      };
    });

    const resolvedStyle = this.resolveProjectStyle(p);
    const activeStylePrompts = {
      readOnly: !settings.allowAiStyleEdit,
      ...(resolvedStyle ? { presetId: resolvedStyle.id, presetName: resolvedStyle.name } : {}),
      stylePrompt: settings.stylePrompt,
      qualityPrompt: settings.qualityPrompt,
      suffixPrompt: settings.suffixPrompt,
      negativePrompt: settings.negativePrompt,
      addQualityTags: settings.addQualityTags,
    };

    let briefExtras: Record<string, unknown> = {};
    if (options.includeBrief) {
      const brief = buildDesignBrief(
        p,
        settings,
        this.store.list<GuideModule>('modules'),
        resolvedStyle ? { id: resolvedStyle.id, name: resolvedStyle.name } : null,
        this.folderSiblings(p),
        { assetIds, unseenAssetIds: unseenIds },
      );
      briefExtras = {
        appliedStylePreset: brief.appliedStylePreset,
        activeStylePrompts: brief.activeStylePrompts,
        background: settings.background,
        width: settings.width,
        height: settings.height,
        allowAnlas: settings.allowAnlas,
        allowAiCharacterPosition: Boolean(settings.allowAiCharacterPosition),
        folderPoseGuardMode: resolveFolderPoseGuardMode(settings),
        ...(brief.siblingPresetPoses ? { siblingPresetPoses: brief.siblingPresetPoses } : {}),
        availableModules: brief.availableModules,
        ...(brief.disabledModules.length ? { disabledModules: brief.disabledModules } : {}),
      };
    }

    const base: Record<string, unknown> = {
      id: p.id,
      name: p.name,
      exportName: p.exportName,
      folderId: p.folderId ?? null,
      revision: p.revision,
      sourceRevision: p.revision,
      sourceFingerprint: fp,
      targetModel: settings.model,
      background: settings.background,
      ...(p.backgroundOverride ? { backgroundOverride: p.backgroundOverride } : {}),
      ...(settings.background === 'custom' && settings.backgroundPrompt ? { backgroundPrompt: settings.backgroundPrompt } : {}),
      promptContextFingerprint: promptContextFingerprint(settings),
      ...(options.fields !== 'identity_only' && !options.includeBrief ? { activeStylePrompts } : {}),
      presetCount: p.presets.length,
      presetStatusSummary,
      ...(options.includeSheet ? { sheet: p.sheet } : {}),
      characterTags: p.characterTags,
      ...(p.characterNaturalLanguage ? { characterNaturalLanguage: p.characterNaturalLanguage } : {}),
      negativeTags: p.negativeTags,
      ...(p.companionCharacters?.length ? { companionCharacters: p.companionCharacters } : {}),
      ...(options.includeDesign && p.design ? { design: p.design } : {}),
      references,
      ...briefExtras,
    };

    if (options.fields === 'identity_only') {
      return { payload: base, fingerprint: fp };
    }

    const matchedPresets = p.presets.filter(s => {
      const completed = Boolean(s.resultAssetId && assetIds.has(s.resultAssetId));
      const hasAlert = Boolean(completed && s.resultAssetId && unseenIds.has(s.resultAssetId));
      if (options.statusFilter === 'completed' && !completed) return false;
      if (options.statusFilter === 'uncreated' && completed) return false;
      if (options.statusFilter === 'alert' && !hasAlert) return false;
      if (keyFilter && !keyFilter.has(s.key.toLocaleLowerCase('en-US')) && !keyFilter.has(s.label.trim().toLocaleLowerCase('en-US'))) {
        return false;
      }
      if (queryTerms.length) {
        const hay = `${s.key} ${s.label} ${s.prompt} ${s.naturalLanguage ?? ''} ${s.framing ?? ''} ${s.width ?? ''}x${s.height ?? ''}`.toLocaleLowerCase('en-US');
        if (!queryTerms.every(term => hay.includes(term))) return false;
      }
      return true;
    });

    base.matchedPresetCount = matchedPresets.length;
    base.presets = matchedPresets.map(s => {
      const completed = Boolean(s.resultAssetId && assetIds.has(s.resultAssetId));
      const hasAlert = Boolean(completed && s.resultAssetId && unseenIds.has(s.resultAssetId));
      if (options.fields === 'compact') {
        return {
          id: s.id,
          key: s.key,
          label: s.label,
          enabled: s.enabled,
          hasImage: completed,
          assetStatus: completed ? ('completed' as const) : ('uncreated' as const),
          hasAlert,
          framing: s.framing ?? '',
          width: s.width ?? null,
          height: s.height ?? null,
          prompt: s.prompt,
          ...(s.detachCharacterDesign ? { detachCharacterDesign: true } : {}),
          ...(s.naturalLanguage ? { naturalLanguage: s.naturalLanguage } : {}),
          ...(s.negativePrompt ? { negativePrompt: s.negativePrompt } : {}),
        };
      }
      return {
        ...s,
        hasImage: completed,
        assetStatus: completed ? ('completed' as const) : ('uncreated' as const),
        hasAlert,
      };
    });
    return { payload: base, fingerprint: fp };
  }
  readCharactersFiltered(
    input: unknown,
    options: { includeAssetReferenceMeta?: boolean; onFingerprint?: (projectId: string, fp: string) => void } = {},
  ) {
    const parsed = readCharacterSchema.parse(input);
    const assetIds = this.store.listAssetIds();
    const unseenIds = this.store.unseenAssetIdSet(assetIds);
    const isBatch = Boolean(parsed.projectIds?.length);
    const targetIds = isBatch ? [...new Set(parsed.projectIds!)] : [parsed.projectId!];
    const fields = parsed.fields ?? (isBatch ? 'compact' : 'full');
    const includeSheet = parsed.includeSheet ?? (fields === 'full');
    const includeDesign = parsed.includeDesign ?? (fields === 'full');
    const opts = {
      fields,
      statusFilter: parsed.statusFilter ?? ('all' as const),
      presetKeys: parsed.presetKeys,
      presetQuery: parsed.presetQuery,
      includeBrief: Boolean(parsed.includeBrief),
      includeSheet,
      includeDesign,
      includeAssetReferenceMeta: Boolean(options.includeAssetReferenceMeta),
    };
    const results = targetIds.map(pid => {
      const p = this.project(pid);
      const built = this.buildCharacterReadPayload(p, assetIds, unseenIds, opts);
      options.onFingerprint?.(p.id, built.fingerprint);
      return built.payload;
    });
    if (!isBatch) return results[0]!;
    return {
      characters: results,
      count: results.length,
      fields,
      ...(parsed.statusFilter && parsed.statusFilter !== 'all' ? { statusFilter: parsed.statusFilter } : {}),
    };
  }
  inspectStudio(
    input: unknown,
    options: { maxResponseBytes?: number; includeAssetReferenceMeta?: boolean; onFingerprint?: (projectId: string, fp: string) => void } = {},
  ) {
    const parsed = inspectStudioSchema.extend({ folderId: mcpFolderId.optional() }).parse(input ?? {});
    const maxBytes = options.maxResponseBytes ?? 140_000;
    const allFolders = this.listFolders();
    const folderNames = new Map(allFolders.map(f => [f.id, f.name]));
    const allProjects = this.store.list<Project>('projects');
    const assetIds = this.store.listAssetIds();
    const unseenIds = this.store.unseenAssetIdSet(assetIds);

    const out: Record<string, unknown> = {};
    let resolvedFolderId: string | null | undefined = parsed.folderId;

    if (parsed.folderName && resolvedFolderId === undefined) {
      const needle = parsed.folderName.normalize('NFC').toLocaleLowerCase('en-US');
      if (needle === '미분류' || needle === 'unfiled') {
        resolvedFolderId = null;
        out.resolvedFolder = { id: null, name: '미분류' };
      } else {
        const exact = allFolders.find(f => f.name.normalize('NFC').toLocaleLowerCase('en-US') === needle);
        if (exact) {
          resolvedFolderId = exact.id;
          out.resolvedFolder = { id: exact.id, name: exact.name, projectCount: exact.projectCount };
        } else {
          const partial = allFolders.filter(f => f.name.normalize('NFC').toLocaleLowerCase('en-US').includes(needle));
          if (partial.length === 1) {
            resolvedFolderId = partial[0]!.id;
            out.resolvedFolder = { id: partial[0]!.id, name: partial[0]!.name, projectCount: partial[0]!.projectCount };
          } else if (partial.length > 1) {
            out.matchedFolders = partial.map(f => ({ id: f.id, name: f.name, projectCount: f.projectCount }));
            out.folderAmbiguousNote = `“${parsed.folderName}”과 일치하는 폴더가 ${partial.length}개입니다. matchedFolders에서 정확한 folderId를 지정하세요.`;
          } else {
            throw new StudioError(`“${parsed.folderName}” 이름의 폴더를 찾을 수 없습니다. 사용 가능한 폴더: ${allFolders.map(f => f.name).join(', ') || '없음'}`, 404);
          }
        }
      }
    } else if (resolvedFolderId !== undefined) {
      if (resolvedFolderId === null) {
        out.resolvedFolder = { id: null, name: '미분류' };
      } else {
        const found = this.folder(resolvedFolderId);
        out.resolvedFolder = { id: found.id, name: found.name, projectCount: allProjects.filter(p => p.folderId === found.id).length };
      }
    }

    const explicitAny = Boolean(
      parsed.includeFolders || parsed.includeCharacters || parsed.characterQuery || parsed.projectIds?.length
      || parsed.folderId !== undefined || parsed.folderName || (parsed.includeModules && parsed.includeModules !== 'none')
      || parsed.moduleIds?.length || parsed.includeSettings || parsed.includeQueue,
    );

    if (parsed.includeFolders || !explicitAny) {
      const unfiledCount = allProjects.filter(p => !p.folderId).length;
      out.folders = allFolders.map(f => ({
        id: f.id,
        name: f.name,
        projectCount: f.projectCount,
        ...(f.stylePresetId ? { stylePresetId: f.stylePresetId } : {}),
        ...(f.backgroundOverride ? { backgroundOverride: f.backgroundOverride } : {}),
      }));
      out.unfiledProjectCount = unfiledCount;
    }

    if (parsed.includeSettings) {
      const s = this.store.settings;
      out.settings = {
        model: s.model,
        framing: s.framing,
        background: s.background,
        ...(s.background === 'custom' ? { backgroundPrompt: s.backgroundPrompt ?? '' } : {}),
        width: s.width,
        height: s.height,
        steps: s.steps,
        guidance: s.guidance,
        allowAnlas: s.allowAnlas,
        allowAiStyleEdit: s.allowAiStyleEdit,
        styleReadOnly: !s.allowAiStyleEdit,
        allowAiCharacterPosition: Boolean(s.allowAiCharacterPosition),
        folderPoseGuardMode: resolveFolderPoseGuardMode(s),
        lockQueueSettingsOnEnqueue: s.lockQueueSettingsOnEnqueue !== false,
        stylePrompt: s.stylePrompt,
        qualityPrompt: s.qualityPrompt,
        suffixPrompt: s.suffixPrompt,
        negativePrompt: s.negativePrompt,
        addQualityTags: s.addQualityTags,
      };
    }

    if (parsed.includeQueue) {
      const jobs = this.store.list<Job>('jobs');
      const projectById = new Map(allProjects.map(p => [p.id, p]));
      const presetMapByProject = new Map<string, Map<string, Preset>>();
      const resolvedSettingsByProject = new Map<string, Settings>();
      const getProjectPreset = (pid: string, presetId: string) => {
        let map = presetMapByProject.get(pid);
        if (!map) {
          const p = projectById.get(pid);
          map = new Map((p?.presets ?? []).map(pr => [pr.id, pr]));
          presetMapByProject.set(pid, map);
        }
        return map.get(presetId);
      };
      const getResolvedSettings = (p: Project) => {
        let s = resolvedSettingsByProject.get(p.id);
        if (!s) {
          s = this.resolveProjectSettings(p);
          resolvedSettingsByProject.set(p.id, s);
        }
        return s;
      };
      const lockQueueSettings = this.store.settings.lockQueueSettingsOnEnqueue !== false;
      const isPendingOutdated = (j: Job) => {
        if (j.status !== 'queued' && j.status !== 'waiting') return false;
        const p = projectById.get(j.projectId);
        const pr = p ? getProjectPreset(p.id, j.presetId) : undefined;
        if (!p || !pr || !pr.enabled || pr.suppressed) return true;
        if (p.revision !== j.projectRevision || pr.revision !== j.presetRevision) return true;
        if (lockQueueSettings) return false;
        const cur = getResolvedSettings(p);
        return (
          cur.model !== j.settings.model
          || cur.stylePrompt !== j.settings.stylePrompt
          || cur.qualityPrompt !== j.settings.qualityPrompt
          || cur.suffixPrompt !== j.settings.suffixPrompt
          || cur.negativePrompt !== j.settings.negativePrompt
          || cur.addQualityTags !== j.settings.addQualityTags
          || cur.background !== j.settings.background
          || (cur.background === 'custom' && (cur.backgroundPrompt ?? '') !== (j.settings.backgroundPrompt ?? ''))
          || cur.steps !== j.settings.steps
          || cur.guidance !== j.settings.guidance
          || cur.sampler !== j.settings.sampler
        );
      };
      const counts = { queued: 0, running: 0, waiting: 0, failed: 0, uncertain: 0, completed: 0, cancelled: 0 };
      let outdatedCount = 0;
      const activeGrouped = new Map<string, { projectId: string; projectName: string; count: number; outdatedCount: number; presetKeys: string[] }>();
      const activeList: Job[] = [];
      const failedList: Job[] = [];
      for (const j of jobs) {
        if (j.status in counts) counts[j.status as keyof typeof counts]++;
        if (j.status === 'queued' || j.status === 'running' || j.status === 'waiting') {
          activeList.push(j);
          const outdated = isPendingOutdated(j);
          if (outdated) outdatedCount++;
          const pr = getProjectPreset(j.projectId, j.presetId);
          let grp = activeGrouped.get(j.projectId);
          if (!grp) {
            grp = { projectId: j.projectId, projectName: projectById.get(j.projectId)?.name ?? j.projectName, count: 0, outdatedCount: 0, presetKeys: [] };
            activeGrouped.set(j.projectId, grp);
          }
          grp.count++;
          if (outdated) grp.outdatedCount++;
          if (pr?.key && grp.presetKeys.length < 100) grp.presetKeys.push(pr.key);
        } else if (j.status === 'failed' || j.status === 'uncertain') {
          failedList.push(j);
        }
      }
      activeList.sort((a, b) => {
        if (a.status === 'running' && b.status !== 'running') return -1;
        if (b.status === 'running' && a.status !== 'running') return 1;
        return (b.priority ?? 0) - (a.priority ?? 0);
      });
      out.queue = {
        paused: this.store.paused,
        lockQueueSettingsOnEnqueue: lockQueueSettings,
        counts,
        outdatedCount,
        ...(outdatedCount > 0 ? { outdatedNote: `수정되어 갱신이 필요한 대기 작업이 ${outdatedCount}개 있습니다. 프리셋 수정 완료 후 refresh_queue로 최신 프롬프트·설정을 대기열에 반영할 수 있습니다.` } : {}),
        activeByProject: [...activeGrouped.values()],
        activeJobs: activeList.slice(0, 30).map(j => {
          const pr = getProjectPreset(j.projectId, j.presetId);
          const outdated = isPendingOutdated(j);
          return {
            id: j.id,
            projectId: j.projectId,
            presetId: j.presetId,
            ...(pr?.key ? { presetKey: pr.key } : {}),
            projectName: j.projectName,
            presetLabel: j.presetLabel,
            status: j.status,
            model: j.settings.model,
            background: j.settings.background,
            ...(j.styleName ? { styleName: j.styleName } : {}),
            ...((j.priority ?? 0) > 0 ? { priority: j.priority } : {}),
            ...(outdated ? { outdated: true } : {}),
            ...(j.error ? { error: j.error } : {}),
          };
        }),
        ...(failedList.length > 0 ? {
          recentFailedJobs: failedList.slice(-10).reverse().map(j => {
            const pr = getProjectPreset(j.projectId, j.presetId);
            return {
              id: j.id,
              projectId: j.projectId,
              presetId: j.presetId,
              ...(pr?.key ? { presetKey: pr.key } : {}),
              projectName: j.projectName,
              presetLabel: j.presetLabel,
              status: j.status,
              ...(j.error ? { error: j.error } : {}),
            };
          }),
        } : {}),
        accounts: this.store.accounts().map(a => ({ id: a.id, name: a.name, enabled: a.enabled, status: a.status, quota: a.quota })),
      };
    }

    let includedModulesSection = false;
    if (parsed.moduleIds?.length) {
      out.modules = (this.readEnabledModule({ moduleIds: parsed.moduleIds }) as { modules: unknown[] }).modules;
      includedModulesSection = true;
    } else if (parsed.includeModules === 'enabled_full') {
      out.modules = (this.readEnabledModule({ allEnabled: true }) as { modules: unknown[] }).modules;
      includedModulesSection = true;
    } else if (parsed.includeModules === 'list' || !explicitAny) {
      out.modules = this.listEnabledModules();
      includedModulesSection = true;
    }
    if (includedModulesSection) {
      const disabledModules = this.listDisabledModules();
      if (disabledModules.length > 0) {
        out.disabledModules = disabledModules;
        out.disabledModulesNote = '현재 OFF(비활성) 상태인 모듈 메타데이터(본문 비공개)입니다. 현재 작업이나 문제 해결(NSFW·의복 역학, 수인/퍼리, 프리셋 묶음, 오프라인 태그 사전 등)에 도움이 되는 모듈이 OFF라면 사용자에게 상단 [모듈]에서 켜(ON) 두면 더 많은 정보를 참고할 수 있다고 안내하세요.';
      }
    }

    const wantCharactersList = parsed.includeCharacters
      || Boolean(parsed.characterQuery)
      || ((parsed.folderId !== undefined || Boolean(parsed.folderName)) && !parsed.projectIds?.length && !out.folderAmbiguousNote);

    if (wantCharactersList && !out.folderAmbiguousNote) {
      const queryLower = parsed.characterQuery?.trim().toLocaleLowerCase('en-US') ?? '';
      const filtered = allProjects.filter(p => {
        if (resolvedFolderId !== undefined && (p.folderId ?? null) !== resolvedFolderId) return false;
        if (queryLower) {
          const hay = `${p.name} ${p.exportName}`.toLocaleLowerCase('en-US');
          if (!hay.includes(queryLower)) return false;
        }
        return true;
      });
      const list: unknown[] = [];
      let truncatedCount = 0;
      for (const p of filtered) {
        const summary = this.store.presetStatusSummary(p, assetIds, unseenIds);
        const item = {
          id: p.id,
          name: p.name,
          exportName: p.exportName,
          folderId: p.folderId ?? null,
          folderName: p.folderId ? (folderNames.get(p.folderId) ?? null) : null,
          ...(p.stylePresetId ? { stylePresetId: p.stylePresetId } : {}),
          ...(p.backgroundOverride ? { backgroundOverride: p.backgroundOverride } : {}),
          presetCount: p.presets.length,
          completedPresetCount: summary.completed,
          uncreatedPresetCount: summary.uncreated,
          alertPresetCount: summary.alert,
          ...(summary.alertKeys.length ? { alertPresetKeys: summary.alertKeys } : {}),
          referenceCount: p.references.length,
          activeReferenceCount: p.references.filter(r => r.enabled).length,
        };
        list.push(item);
        if (list.length % 20 === 0 && Buffer.byteLength(JSON.stringify({ ...out, characters: list }), 'utf8') > maxBytes * 0.7) {
          truncatedCount = filtered.length - list.length;
          break;
        }
      }
      out.characters = list;
      out.totalMatchingCharacters = filtered.length;
      if (truncatedCount > 0) {
        out.charactersTruncated = truncatedCount;
        out.hint = `캐릭터 목록이 커서 ${list.length}/${filtered.length}명만 반환했습니다. folderName/folderId 또는 characterQuery로 범위를 좁히세요.`;
      }
    }

    if (parsed.projectIds?.length) {
      const uniqueIds = [...new Set(parsed.projectIds)];
      const fields = parsed.characterFields ?? (uniqueIds.length > 1 ? 'compact' : 'full');
      const includeSheet = parsed.includeSheet ?? (fields === 'full');
      const includeDesign = parsed.includeDesign ?? (fields === 'full');
      const detailList: unknown[] = [];
      let omittedIds: string[] = [];
      const baseBytes = Buffer.byteLength(JSON.stringify(out), 'utf8');
      let usedBytes = baseBytes;

      for (let i = 0; i < uniqueIds.length; i++) {
        const pid = uniqueIds[i]!;
        const p = this.project(pid);
        const built = this.buildCharacterReadPayload(p, assetIds, unseenIds, {
          fields,
          statusFilter: parsed.presetFilter ?? 'all',
          presetKeys: parsed.presetKeys,
          presetQuery: parsed.presetQuery,
          includeBrief: Boolean(parsed.includeBriefMeta),
          includeSheet,
          includeDesign,
          includeAssetReferenceMeta: Boolean(options.includeAssetReferenceMeta),
        });
        const itemBytes = Buffer.byteLength(JSON.stringify(built.payload), 'utf8');
        if (detailList.length > 0 && usedBytes + itemBytes > maxBytes) {
          omittedIds = uniqueIds.slice(i);
          break;
        }
        options.onFingerprint?.(p.id, built.fingerprint);
        detailList.push(built.payload);
        usedBytes += itemBytes;
      }
      out.characterDetails = detailList;
      if (omittedIds.length) {
        out.omittedProjectIds = omittedIds;
        out.hint = `응답 크기 보호(${Math.round(maxBytes / 1024)}KB 상한)로 ${detailList.length}/${uniqueIds.length}명만 상세 포함했습니다. 누락된 ${omittedIds.length}명은 characterFields: "identity_only" 또는 presetFilter/presetKeys로 범위를 좁혀 조회하세요.`;
      }
    }

    return out;
  }
  addPresetPack(input: unknown) {
    const data = addPresetPackSchema.parse(input);
    if (!this.isModuleEnabled(BUILTIN_PRESET_CATALOG_MODULE_ID)) {
      throw new StudioError('프리셋 묶음 카탈로그 모듈이 OFF입니다. 사용자가 모듈을 ON으로 켠 뒤 사용할 수 있습니다.', 403);
    }
    const pack = getPresetPack(data.packId);
    if (!pack) throw new StudioError('알 수 없는 묶음입니다. read_module로 카탈로그의 packId를 확인하세요.', 400);
    return this.store.transaction(() => {
      const project = this.project(data.projectId);
      if (project.revision !== data.sourceRevision) {
        throw new StudioError('프리셋을 읽은 뒤 캐릭터가 수정되었습니다. 최신 캐릭터를 다시 읽고 추가하세요.', 409);
      }
      const existingKeys = new Set(project.presets.map(preset => preset.key));
      const missing = pack.slots.filter(slot => !existingKeys.has(slot.key));
      if (missing.length) {
        this.recordSnapshot(project, 'manual', `${pack.label} 빈 묶음 추가 전 (rev ${project.revision})`);
        project.presets.push(...missing.map(slot => ({
          ...makePreset(slot.key, slot.label, ''), naturalLanguage: '', interpretation: '', basePrompt: '',
        })));
        project.revision++;
        project.updatedAt = now();
        this.store.put('projects', project);
      }
      return {
        projectId: project.id, packId: pack.id, added: missing.length, skipped: pack.slots.length - missing.length,
        addedKeys: missing.map(slot => slot.key), sourceRevision: project.revision, sourceFingerprint: designSourceFingerprint(project),
      };
    });
  }
  private recordSnapshot(project: Project, source: SnapshotSource, label: string, batchId?: string | null): ProjectSnapshot {
    if (source === 'manual' && !batchId) {
      const latest = this.store.listProjectSnapshots(project.id)[0];
      if (latest && latest.source === 'manual' && latest.label === label && Date.now() - Date.parse(latest.createdAt) < 15_000) {
        return latest;
      }
    }
    return this.store.addSnapshot({
      id: id(),
      projectId: project.id,
      folderId: project.folderId ?? null,
      batchId: batchId ?? null,
      source,
      label,
      createdAt: now(),
      project: structuredClone(project),
    });
  }
  applyFolderStyle(folderId: string | null, input: unknown) {
    const data = folderStyleSchema.parse(input);
    const folder = folderId ? this.folder(folderId) : null;
    const hasStyleInput = data.stylePresetId !== undefined;
    const hasBgInput = data.backgroundOverride !== undefined;
    const style = data.stylePresetId ? this.store.get<StylePreset>('styles', data.stylePresetId) : null;
    if (data.stylePresetId && !style) throw new StudioError('그림체 프리셋을 찾을 수 없습니다.', 404);
    const overwriteExisting = data.overwriteExisting === true;
    const nextBgPromptInput = data.backgroundOverride === 'custom' ? (data.backgroundPromptOverride ?? '') : '';
    const labelParts: string[] = [];
    if (hasStyleInput) labelParts.push(style ? `화풍 ‘${style.name}’` : '화풍 기본값 초기화');
    if (hasBgInput) labelParts.push(data.backgroundOverride ? `배경 ‘${BACKGROUND_MODE_LABELS[data.backgroundOverride]}’` : '배경 기본값 초기화');
    const label = `폴더 ${labelParts.join(' · ')} 일괄 적용 전`;
    return this.store.transaction(() => {
      const timestamp = now();
      if (folder) {
        this.store.put<ProjectFolder>('folders', {
          ...folder,
          ...(hasStyleInput ? { stylePresetId: data.stylePresetId ?? null } : {}),
          ...(hasBgInput ? { backgroundOverride: data.backgroundOverride ?? null, backgroundPromptOverride: nextBgPromptInput } : {}),
          updatedAt: timestamp,
        });
      }
      const scoped = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
      const batchId = id();
      let updated = 0, skipped = 0;
      const updatedProjectIds: string[] = [];
      for (const p of scoped) {
        let nextStyleId = p.stylePresetId ?? null;
        let nextBg = p.backgroundOverride ?? null;
        let nextBgPrompt = p.backgroundPromptOverride ?? '';
        let changed = false;

        if (hasStyleInput) {
          const hasValidStyle = !!p.stylePresetId && !!this.store.get<StylePreset>('styles', p.stylePresetId);
          if (overwriteExisting || !hasValidStyle) {
            const desiredStyle = data.stylePresetId ?? null;
            if (nextStyleId !== desiredStyle) {
              nextStyleId = desiredStyle;
              changed = true;
            }
          }
        }
        if (hasBgInput) {
          const hasExistingBg = Boolean(p.backgroundOverride);
          if (overwriteExisting || !hasExistingBg) {
            const desiredBg = data.backgroundOverride ?? null;
            if (nextBg !== desiredBg || nextBgPrompt !== nextBgPromptInput) {
              nextBg = desiredBg;
              nextBgPrompt = nextBgPromptInput;
              changed = true;
            }
          }
        }

        if (!changed) { skipped++; continue; }
        this.recordSnapshot(p, 'folder-style', label, batchId);
        const savedProj = this.store.put<Project>('projects', {
          ...p,
          stylePresetId: nextStyleId,
          backgroundOverride: nextBg,
          backgroundPromptOverride: nextBgPrompt,
          revision: p.revision + 1,
          updatedAt: timestamp,
        });
        updatedProjectIds.push(savedProj.id);
        if (this.store.settings.lockQueueSettingsOnEnqueue !== false) {
          this.syncLockedPendingJobsProjectRevision(savedProj.id, p.revision, savedProj.revision);
        }
        updated++;
      }
      if (updatedProjectIds.length > 0 && this.store.settings.lockQueueSettingsOnEnqueue === false) {
        this.refreshQueue({ scope: 'project', projectIds: updatedProjectIds });
      }
      return {
        ok: true as const,
        folderId,
        ...(hasStyleInput ? { stylePresetId: data.stylePresetId ?? null } : {}),
        ...(hasBgInput ? { backgroundOverride: data.backgroundOverride ?? null, backgroundPromptOverride: nextBgPromptInput } : {}),
        updated,
        skipped,
        batchId: updated > 0 ? batchId : null,
      };
    });
  }
  listProjectSnapshots(projectId: string) {
    this.project(projectId);
    return this.store.listProjectSnapshots(projectId);
  }
  createProjectCheckpoint(projectId: string, input?: unknown) {
    const data = checkpointSchema.parse(input ?? {});
    const p = this.project(projectId);
    return this.recordSnapshot(p, 'checkpoint', data.label || `수동 백업 (rev ${p.revision})`);
  }
  createFolderCheckpoint(folderId: string | null, input?: unknown) {
    const data = checkpointSchema.parse(input ?? {});
    const folder = folderId ? this.folder(folderId) : null;
    const scoped = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
    if (!scoped.length) throw new StudioError('백업할 캐릭터가 이 폴더에 없습니다.');
    const batchId = id();
    const label = data.label || `${folder ? folder.name : '미분류'} 폴더 백업`;
    return this.store.transaction(() => {
      for (const p of scoped) this.recordSnapshot(p, 'checkpoint', label, batchId);
      return { ok: true as const, batchId, label, count: scoped.length, createdAt: now() };
    });
  }
  listFolderRollbackSummary(folderId: string | null) {
    if (folderId) this.folder(folderId);
    const scoped = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
    const ids = scoped.map(p => p.id);
    const allSnaps = this.store.listSnapshotsByProjectIds(ids);
    const lastAiByProject = new Map<string, ProjectSnapshot>();
    const batches = new Map<string, { batchId: string; label: string; source: SnapshotSource; createdAt: string; count: number; projectNames: string[] }>();
    for (const snap of allSnaps) {
      if (snap.source === 'ai-plan' && !lastAiByProject.has(snap.projectId)) lastAiByProject.set(snap.projectId, snap);
      if (snap.batchId) {
        const existing = batches.get(snap.batchId);
        if (existing) {
          existing.count++;
          if (!existing.projectNames.includes(snap.project.name)) existing.projectNames.push(snap.project.name);
        } else {
          batches.set(snap.batchId, { batchId: snap.batchId, label: snap.label, source: snap.source, createdAt: snap.createdAt, count: 1, projectNames: [snap.project.name] });
        }
      }
    }
    return {
      projectCount: scoped.length,
      lastAiEligible: [...lastAiByProject.values()].map(s => ({ projectId: s.projectId, projectName: s.project.name, snapshotId: s.id, createdAt: s.createdAt })),
      batches: [...batches.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    };
  }
  private restoreProjectFromSnapshot(current: Project, snap: ProjectSnapshot, restoreImageSelections: boolean): Project {
    const validAssets = new Set(this.store.list<Asset>('assets').filter(a => a.projectId === current.id).map(a => a.id));
    const currentById = new Map(current.presets.map(p => [p.id, p]));
    const currentByKey = new Map(current.presets.map(p => [p.key, p]));
    const restoredPresets: Preset[] = snap.project.presets.map(sp => {
      const cur = currentById.get(sp.id) ?? currentByKey.get(sp.key);
      const keepResult = restoreImageSelections
        ? (sp.resultAssetId && validAssets.has(sp.resultAssetId) ? sp.resultAssetId : cur?.resultAssetId ?? null)
        : (cur?.resultAssetId ?? (sp.resultAssetId && validAssets.has(sp.resultAssetId) ? sp.resultAssetId : null));
      return {
        ...structuredClone(sp),
        id: cur?.id ?? sp.id,
        resultAssetId: keepResult,
        revision: Math.max(cur?.revision ?? 0, sp.revision) + 1,
      };
    });
    const stylePresetId = snap.project.stylePresetId && this.store.get<StylePreset>('styles', snap.project.stylePresetId)
      ? snap.project.stylePresetId
      : null;
    const references = snap.project.references.filter(r => validAssets.has(r.assetId)).map(r => ({ ...r }));
    return this.store.put<Project>('projects', {
      ...current,
      name: snap.project.name,
      exportName: snap.project.exportName,
      sheet: snap.project.sheet,
      characterTags: snap.project.characterTags,
      characterNaturalLanguage: snap.project.characterNaturalLanguage ?? '',
      negativeTags: snap.project.negativeTags,
      design: snap.project.design ? structuredClone(snap.project.design) : undefined,
      companionCharacters: snap.project.companionCharacters ? structuredClone(snap.project.companionCharacters) : undefined,
      stylePresetId,
      backgroundOverride: snap.project.backgroundOverride ?? null,
      backgroundPromptOverride: snap.project.backgroundOverride === 'custom' ? (snap.project.backgroundPromptOverride ?? '') : '',
      references,
      presets: restoredPresets,
      revision: current.revision + 1,
      updatedAt: now(),
    });
  }
  rollbackProject(projectId: string, input: unknown) {
    const data = rollbackProjectSchema.parse(input);
    const snap = this.store.getSnapshot(data.snapshotId);
    if (!snap || snap.projectId !== projectId) throw new StudioError('롤백할 스냅샷을 찾을 수 없습니다.', 404);
    const restoreImageSelections = data.restoreImageSelections === true;
    return this.store.transaction(() => {
      const current = this.project(projectId);
      const backup = this.recordSnapshot(current, 'pre-rollback', data.presetKey ? `프리셋 ‘${data.presetKey}’ 롤백 직전 자동 백업` : '캐릭터 롤백 직전 자동 백업');
      if (data.presetKey) {
        const snapPreset = snap.project.presets.find(p => p.key === data.presetKey);
        if (!snapPreset) throw new StudioError('해당 스냅샷에 선택한 프리셋이 존재하지 않습니다.', 404);
        const validAssets = new Set(this.store.list<Asset>('assets').filter(a => a.projectId === current.id).map(a => a.id));
        const existingIdx = current.presets.findIndex(p => p.id === snapPreset.id || p.key === data.presetKey);
        const cur = existingIdx >= 0 ? current.presets[existingIdx]! : undefined;
        const keepResult = restoreImageSelections
          ? (snapPreset.resultAssetId && validAssets.has(snapPreset.resultAssetId) ? snapPreset.resultAssetId : cur?.resultAssetId ?? null)
          : (cur?.resultAssetId ?? (snapPreset.resultAssetId && validAssets.has(snapPreset.resultAssetId) ? snapPreset.resultAssetId : null));
        const restoredPreset: Preset = {
          ...structuredClone(snapPreset),
          id: cur?.id ?? snapPreset.id,
          resultAssetId: keepResult,
          revision: Math.max(cur?.revision ?? 0, snapPreset.revision) + 1,
        };
        const nextPresets = existingIdx >= 0
          ? current.presets.map((p, i) => i === existingIdx ? restoredPreset : p)
          : [...current.presets, restoredPreset];
        const updated = this.store.put<Project>('projects', { ...current, presets: nextPresets, revision: current.revision + 1, updatedAt: now() });
        return { project: updated, backupSnapshotId: backup.id, presetKey: data.presetKey };
      }
      const updated = this.restoreProjectFromSnapshot(current, snap, restoreImageSelections);
      return { project: updated, backupSnapshotId: backup.id };
    });
  }
  rollbackFolder(folderId: string | null, input: unknown) {
    const data = rollbackFolderSchema.parse(input);
    if (folderId) this.folder(folderId);
    const restoreImageSelections = data.restoreImageSelections === true;
    return this.store.transaction(() => {
      const scoped = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
      const targets: { project: Project; snap: ProjectSnapshot }[] = [];
      if (data.mode === 'last-ai') {
        const allSnaps = this.store.listSnapshotsByProjectIds(scoped.map(p => p.id));
        const latestAi = new Map<string, ProjectSnapshot>();
        for (const s of allSnaps) if (s.source === 'ai-plan' && !latestAi.has(s.projectId)) latestAi.set(s.projectId, s);
        for (const p of scoped) {
          const snap = latestAi.get(p.id);
          if (snap) targets.push({ project: p, snap });
        }
      } else {
        if (!data.batchId) throw new StudioError('롤백할 폴더 백업 시점을 선택하세요.');
        const batchSnaps = this.store.listBatchSnapshots(data.batchId);
        const byProject = new Map(batchSnaps.map(s => [s.projectId, s]));
        for (const p of scoped) {
          const snap = byProject.get(p.id);
          if (snap) targets.push({ project: p, snap });
        }
      }
      if (!targets.length) throw new StudioError('이 폴더에서 롤백할 수 있는 스냅샷 기록이 없습니다.');
      const backupBatchId = id();
      for (const { project } of targets) this.recordSnapshot(project, 'pre-rollback', '폴더 롤백 직전 자동 백업', backupBatchId);
      for (const { project, snap } of targets) this.restoreProjectFromSnapshot(project, snap, restoreImageSelections);
      return { ok: true as const, restored: targets.length, skipped: scoped.length - targets.length, backupBatchId };
    });
  }
  private normalizeCompanions(list?: Array<Omit<CompanionCharacter, 'id'> & { id?: string }>): CompanionCharacter[] | undefined {
    if (!list) return undefined;
    return list.map(item => {
      if (item.linkedProjectId) this.project(item.linkedProjectId);
      return {
        id: item.id?.trim() || id(),
        name: item.name,
        ...(item.linkedProjectId !== undefined ? { linkedProjectId: item.linkedProjectId } : {}),
        ...(item.characterTags !== undefined ? { characterTags: item.characterTags } : {}),
        ...(item.characterNaturalLanguage !== undefined ? { characterNaturalLanguage: item.characterNaturalLanguage } : {}),
        ...(item.negativeTags !== undefined ? { negativeTags: item.negativeTags } : {}),
      };
    });
  }
  private normalizePresetCharacters(list?: Array<Omit<PresetCharacterSlot, 'id'> & { id?: string }>): PresetCharacterSlot[] | undefined {
    if (!list) return undefined;
    return list.map(item => {
      if (item.linkedProjectId) this.project(item.linkedProjectId);
      return {
        id: item.id?.trim() || id(),
        ...(item.companionId !== undefined ? { companionId: item.companionId } : {}),
        ...(item.linkedProjectId !== undefined ? { linkedProjectId: item.linkedProjectId } : {}),
        ...(item.name !== undefined ? { name: item.name } : {}),
        ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
        prompt: item.prompt,
        ...(item.naturalLanguage !== undefined ? { naturalLanguage: item.naturalLanguage } : {}),
        ...(item.negativePrompt !== undefined ? { negativePrompt: item.negativePrompt } : {}),
        ...(item.position !== undefined ? { position: item.position } : {}),
      };
    });
  }
  createProject(input: unknown): Project {
    const data = projectCreateSchema.parse(input);
    const folder = data.folderId ? this.folder(data.folderId) : null;
    const inheritedStyle = folder?.stylePresetId && this.store.get<StylePreset>('styles', folder.stylePresetId) ? folder.stylePresetId : null;
    const inheritedBg = folder?.backgroundOverride ?? null;
    const inheritedBgPrompt = inheritedBg === 'custom' ? (folder?.backgroundPromptOverride ?? '') : '';
    const companions = this.normalizeCompanions(data.companionCharacters);
    const includeDefaults = data.includeDefaultPresets !== false;
    const p: Project = {
      id: id(),
      name: data.name,
      exportName: data.exportName ?? data.name,
      folderId: data.folderId ?? null,
      stylePresetId: inheritedStyle,
      ...(inheritedBg ? { backgroundOverride: inheritedBg } : {}),
      ...(inheritedBgPrompt ? { backgroundPromptOverride: inheritedBgPrompt } : {}),
      sheet: data.sheet ?? '',
      characterTags: data.characterTags ?? '',
      characterNaturalLanguage: data.characterNaturalLanguage ?? '',
      negativeTags: data.negativeTags ?? '',
      ...(companions?.length ? { companionCharacters: companions } : {}),
      presets: includeDefaults ? EMOTIONS.map(([key,label]) => makePreset(key,label,'')) : [],
      references: [],
      revision: 1,
      createdAt: now(),
      updatedAt: now(),
    };
    return this.store.put('projects', p);
  }
  private syncLockedPendingJobsProjectRevision(projectId: string, prevRevision: number, nextRevision: number) {
    for (const j of this.store.list<Job>('jobs')) {
      if (j.projectId === projectId && (j.status === 'queued' || j.status === 'waiting' || j.status === 'running') && j.projectRevision === prevRevision) {
        this.store.put<Job>('jobs', { ...j, projectRevision: nextRevision });
      }
    }
  }
  updateProject(projectId: string, input: unknown) {
    const data = projectPatchSchema.parse(input), p = this.project(projectId);
    if (data.stylePresetId) {
      const style = this.store.get<StylePreset>('styles', data.stylePresetId);
      if (!style) throw new StudioError('선택한 화풍 프리셋을 찾을 수 없습니다.', 404);
    }
    if (data.references) for (const ref of data.references) { const a = this.store.get<Asset>('assets', ref.assetId); if (!a || a.projectId !== projectId) throw new StudioError('이 캐릭터에 등록한 이미지로 레퍼런스를 선택하세요.'); }
    const companionCharacters = data.companionCharacters !== undefined ? this.normalizeCompanions(data.companionCharacters) : undefined;
    const patchKeys = Object.keys(data);
    const isStyleOrBgOnlyChange = patchKeys.length > 0 && patchKeys.every(
      k => k === 'stylePresetId' || k === 'backgroundOverride' || k === 'backgroundPromptOverride',
    );
    const normalizedBgPatch = data.backgroundOverride !== undefined && data.backgroundOverride !== 'custom' && data.backgroundPromptOverride === undefined
      ? { backgroundPromptOverride: '' }
      : {};
    this.recordSnapshot(p, 'manual', '캐릭터 수정 전');
    const saved = this.store.put('projects', { ...p, ...data, ...normalizedBgPatch, ...(companionCharacters !== undefined ? { companionCharacters } : {}), revision: p.revision + 1, updatedAt: now() });
    if (isStyleOrBgOnlyChange) {
      if (this.store.settings.lockQueueSettingsOnEnqueue !== false) {
        this.syncLockedPendingJobsProjectRevision(saved.id, p.revision, saved.revision);
      } else {
        this.refreshQueue({ scope: 'project', projectId: saved.id });
      }
    }
    return saved;
  }
  async addReferencesFromAssets(projectId: string, input: unknown) {
    const data = addReferencesFromAssetsSchema.parse(input);
    const p = this.project(projectId);
    const uniqueIds = [...new Set(data.assetIds)];
    if (p.references.length + uniqueIds.length > 16) throw new StudioError('참고 이미지는 캐릭터당 최대 16개까지 보관할 수 있습니다.');
    const sources = uniqueIds.map(assetId => {
      const a = this.store.get<Asset>('assets', assetId);
      if (!a) throw new StudioError('레퍼런스에 추가할 이미지를 찾을 수 없습니다.', 404);
      return a;
    });
    const createdAssets: Asset[] = [];
    for (const src of sources) {
      const bytes = await readFile(this.assetPath(src.id));
      createdAssets.push(await this.saveAsset(projectId, null, bytes, 'reference', src.filename || 'reference.png', false));
    }
    const mode = data.mode ?? 'character';
    let enabledAdded = 0;
    const updated = this.store.transaction(() => {
      const current = this.project(projectId);
      let activeCount = current.references.filter(r => r.enabled).length;
      const nextRefs = [...current.references];
      for (const refAsset of createdAssets) {
        const enabled = activeCount < 8;
        if (enabled) { activeCount++; enabledAdded++; }
        nextRefs.push({ assetId: refAsset.id, enabled, strength: 1, fidelity: 1, mode });
      }
      return this.store.put('projects', { ...current, references: nextRefs, revision: current.revision + 1, updatedAt: now() });
    });
    return { project: updated, added: createdAssets.length, enabledAdded };
  }
  async manageReferences(input: unknown) {
    const data = manageReferencesSchema.parse(input);
    const hasPairs = Boolean(data.pairs?.length);
    let targets: Project[] = [];
    if (!hasPairs) {
      if (data.projectIds?.length) {
        targets = [...new Set(data.projectIds)].map(pid => this.project(pid));
      } else if (data.folderId !== undefined) {
        if (data.folderId !== null) this.folder(data.folderId);
        targets = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === data.folderId);
      } else {
        throw new StudioError('대상 캐릭터(projectIds), 폴더(folderId), 또는 1:1 매핑(pairs)을 지정하세요.');
      }
      if (!targets.length) throw new StudioError('대상 폴더에 캐릭터가 없습니다.');
    }

    const batchId = (hasPairs ? data.pairs!.length : targets.length) > 1 ? id() : null;
    const summary: Array<{ projectId: string; projectName: string; referenceCount: number; activeCount: number; skipped?: string }> = [];

    const readValidatedLocalImage = async (filename: string) => {
      try {
        const { buffer, realPath } = await readBoundedLocalFile(filename, {
          allowedExtRe: /\.(png|jpe?g|webp)$/i,
          maxBytes: 32 * 1024 * 1024,
          messages: {
            invalidPath: '이미지 파일은 이 PC의 절대 경로로 지정하세요.',
            invalidExt: 'PNG, JPEG, WebP 이미지 파일만 레퍼런스로 등록할 수 있습니다.',
            notFound: '이미지 파일을 찾을 수 없습니다.',
            invalidTarget: 'PNG, JPEG, WebP 이미지 파일만 레퍼런스로 등록할 수 있습니다.',
            tooLarge: '32MB 이하의 일반 이미지 파일만 사용할 수 있습니다.',
            changed: '이미지 파일이 읽는 도중 변경되었습니다. 다시 시도하세요.',
          },
        });
        if (!buffer.length) throw new StudioError('32MB 이하의 일반 이미지 파일만 사용할 수 있습니다.');
        return { bytes: buffer, filename: path.basename(realPath) };
      } catch (error) {
        if (error instanceof StudioError) throw error;
        const status = (error as { status?: number }).status;
        if (status) throw new StudioError(error instanceof Error ? error.message : '이미지 파일을 읽을 수 없습니다.', status);
        throw error;
      }
    };

    const applyNewRefs = async (
      target: Project,
      entries: Array<{ bytes: Buffer; filename: string; mode: Reference['mode']; strength: number; fidelity: number; enabled: boolean; preferSameOutfit?: boolean }>,
      replace: boolean,
      snapshotLabel: string,
    ) => {
      const existingBase = replace ? [] : target.references;
      if (existingBase.length + entries.length > 16) {
        throw new StudioError(`${target.name}: 참고 이미지는 캐릭터당 최대 16개까지 보관할 수 있습니다.`);
      }
      const createdAssets: Array<{ asset: Asset; spec: (typeof entries)[number] }> = [];
      for (const spec of entries) {
        const savedAsset = await this.saveAsset(target.id, null, spec.bytes, 'reference', spec.filename || 'reference.png', false);
        createdAssets.push({ asset: savedAsset, spec });
      }
      const updated = this.store.transaction(() => {
        const current = this.project(target.id);
        this.recordSnapshot(current, 'manual', snapshotLabel, batchId);
        const nextRefs: Reference[] = replace ? [] : [...current.references];
        let activeCount = nextRefs.filter(r => r.enabled).length;
        for (const { asset, spec } of createdAssets) {
          const canEnable = spec.enabled && activeCount < 8;
          if (canEnable) activeCount++;
          nextRefs.push({
            assetId: asset.id,
            enabled: canEnable,
            strength: spec.strength,
            fidelity: spec.fidelity,
            mode: spec.mode,
            ...(spec.preferSameOutfit !== undefined ? { preferSameOutfit: spec.preferSameOutfit } : {}),
          });
        }
        return this.store.put<Project>('projects', { ...current, references: nextRefs, revision: current.revision + 1, updatedAt: now() });
      });
      summary.push({ projectId: updated.id, projectName: updated.name, referenceCount: updated.references.length, activeCount: updated.references.filter(r => r.enabled).length });
    };

    if (hasPairs) {
      if (!['add_from_preset', 'copy_from_character'].includes(data.action)) {
        throw new StudioError('1:1 매핑(pairs)은 add_from_preset 또는 copy_from_character 액션에서만 사용할 수 있습니다.');
      }
      const resolvedPairs = data.pairs!.map(pair => ({
        source: this.project(pair.sourceProjectId),
        target: this.project(pair.targetProjectId),
        presetKey: pair.sourcePresetKey ?? data.sourcePresetKey ?? 'neutral',
      }));
      for (const { source, target, presetKey } of resolvedPairs) {
        const freshTarget = this.project(target.id);
        if (data.action === 'add_from_preset') {
          const preset = source.presets.find(p => p.key === presetKey);
          const asset = preset?.resultAssetId ? this.store.get<Asset>('assets', preset.resultAssetId) : undefined;
          if (!asset) {
            summary.push({ projectId: freshTarget.id, projectName: freshTarget.name, referenceCount: freshTarget.references.length, activeCount: freshTarget.references.filter(r => r.enabled).length, skipped: `‘${source.name}/${presetKey}’ 이미지 없음` });
            continue;
          }
          const bytes = await readFile(this.assetPath(asset.id));
          await applyNewRefs(freshTarget, [{
            bytes,
            filename: asset.filename || `${presetKey}.png`,
            mode: data.mode ?? ('character' as const),
            strength: data.strength ?? 1,
            fidelity: data.fidelity ?? 1,
            enabled: data.enabled ?? true,
            ...(data.preferSameOutfit !== undefined ? { preferSameOutfit: data.preferSameOutfit } : {}),
          }], data.replace === true, `‘${source.name}/${presetKey}’ 1:1 레퍼런스 등록 전`);
        } else {
          if (source.id === freshTarget.id) {
            summary.push({ projectId: freshTarget.id, projectName: freshTarget.name, referenceCount: freshTarget.references.length, activeCount: freshTarget.references.filter(r => r.enabled).length, skipped: '원본 캐릭터 본인 제외' });
            continue;
          }
          const sourceRefs = data.onlyEnabledSource ? source.references.filter(r => r.enabled) : source.references;
          if (!sourceRefs.length) {
            summary.push({ projectId: freshTarget.id, projectName: freshTarget.name, referenceCount: freshTarget.references.length, activeCount: freshTarget.references.filter(r => r.enabled).length, skipped: `‘${source.name}’ 레퍼런스 없음` });
            continue;
          }
          const loadedSources = await Promise.all(sourceRefs.map(async ref => {
            const asset = this.store.get<Asset>('assets', ref.assetId);
            if (!asset) throw new StudioError('원본 레퍼런스 이미지 파일을 찾을 수 없습니다.', 404);
            return {
              bytes: await readFile(this.assetPath(asset.id)),
              filename: asset.filename || 'reference.png',
              mode: data.mode ?? ref.mode,
              strength: data.strength ?? ref.strength,
              fidelity: data.fidelity ?? ref.fidelity,
              enabled: data.enabled ?? ref.enabled,
              preferSameOutfit: data.preferSameOutfit ?? ref.preferSameOutfit,
            };
          }));
          await applyNewRefs(freshTarget, loadedSources, data.replace === true, `‘${source.name}’ 1:1 레퍼런스 복사 전`);
        }
      }
      const hasV5Target = targets.some(t => this.resolveProjectSettings(t).model.startsWith('v5'));
      return {
        ok: true as const,
        action: data.action,
        updated: summary.filter(s => !s.skipped).length,
        targets: summary,
        ...(data.fidelity !== undefined && hasV5Target ? { note: 'V5 모델은 fidelity(충실도)를 사용하지 않으며 강도(strength, 0~5)와 preferSameOutfit만 적용됩니다.' } : {}),
      };
    }

    if (data.action === 'copy_from_character') {
      if (!data.sourceProjectId) throw new StudioError('복사할 원본 캐릭터(sourceProjectId)를 지정하세요.');
      const source = this.project(data.sourceProjectId);
      const sourceRefs = data.onlyEnabledSource ? source.references.filter(r => r.enabled) : source.references;
      if (!sourceRefs.length) throw new StudioError(`원본 캐릭터 ‘${source.name}’에 복사할 레퍼런스 이미지가 없습니다.`);
      const loadedSources = await Promise.all(sourceRefs.map(async ref => {
        const asset = this.store.get<Asset>('assets', ref.assetId);
        if (!asset) throw new StudioError('원본 레퍼런스 이미지 파일을 찾을 수 없습니다.', 404);
        const bytes = await readFile(this.assetPath(asset.id));
        return {
          bytes,
          filename: asset.filename || 'reference.png',
          mode: data.mode ?? ref.mode,
          strength: data.strength ?? ref.strength,
          fidelity: data.fidelity ?? ref.fidelity,
          enabled: data.enabled ?? ref.enabled,
          preferSameOutfit: data.preferSameOutfit ?? ref.preferSameOutfit,
        };
      }));
      for (const target of targets) {
        if (target.id === source.id) {
          summary.push({ projectId: target.id, projectName: target.name, referenceCount: target.references.length, activeCount: target.references.filter(r => r.enabled).length, skipped: '원본 캐릭터 본인 제외' });
          continue;
        }
        await applyNewRefs(target, loadedSources, data.replace === true, `‘${source.name}’ 레퍼런스 복사 전`);
      }
      const hasV5Target = targets.some(t => this.resolveProjectSettings(t).model.startsWith('v5'));
      return {
        ok: true as const,
        action: data.action,
        updated: summary.filter(s => !s.skipped).length,
        targets: summary,
        ...(data.fidelity !== undefined && hasV5Target ? { note: 'V5 모델은 fidelity(충실도)를 사용하지 않으며 강도(strength, 0~5)와 preferSameOutfit만 적용됩니다.' } : {}),
      };
    }

    if (data.action === 'add_from_assets') {
      if (!data.assetIds?.length) throw new StudioError('레퍼런스로 추가할 assetIds를 1개 이상 지정하세요.');
      const uniqueAssetIds = [...new Set(data.assetIds)];
      const loaded = await Promise.all(uniqueAssetIds.map(async assetId => {
        const asset = this.store.get<Asset>('assets', assetId);
        if (!asset) throw new StudioError(`이미지(${assetId})를 찾을 수 없습니다.`, 404);
        return {
          bytes: await readFile(this.assetPath(asset.id)),
          filename: asset.filename || 'reference.png',
          mode: data.mode ?? ('character' as const),
          strength: data.strength ?? 1,
          fidelity: data.fidelity ?? 1,
          enabled: data.enabled ?? true,
          ...(data.preferSameOutfit !== undefined ? { preferSameOutfit: data.preferSameOutfit } : {}),
        };
      }));
      for (const target of targets) {
        await applyNewRefs(target, loaded, data.replace === true, '레퍼런스 이미지 추가 전');
      }
      return { ok: true as const, action: data.action, updated: summary.length, targets: summary };
    }

    if (data.action === 'add_from_preset') {
      const presetKey = data.sourcePresetKey ?? 'neutral';
      if (data.sourceProjectId) {
        const source = this.project(data.sourceProjectId);
        const preset = source.presets.find(p => p.key === presetKey);
        if (!preset || !preset.resultAssetId) throw new StudioError(`원본 캐릭터 ‘${source.name}’의 ‘${presetKey}’ 프리셋에 생성된 이미지가 없습니다.`, 404);
        const asset = this.store.get<Asset>('assets', preset.resultAssetId);
        if (!asset) throw new StudioError('프리셋 결과 이미지를 찾을 수 없습니다.', 404);
        const entry = [{
          bytes: await readFile(this.assetPath(asset.id)),
          filename: asset.filename || `${presetKey}.png`,
          mode: data.mode ?? ('character' as const),
          strength: data.strength ?? 1,
          fidelity: data.fidelity ?? 1,
          enabled: data.enabled ?? true,
          ...(data.preferSameOutfit !== undefined ? { preferSameOutfit: data.preferSameOutfit } : {}),
        }];
        for (const target of targets) {
          await applyNewRefs(target, entry, data.replace === true, `‘${source.name}/${presetKey}’ 레퍼런스 등록 전`);
        }
      } else {
        for (const target of targets) {
          const preset = target.presets.find(p => p.key === presetKey);
          const asset = preset?.resultAssetId ? this.store.get<Asset>('assets', preset.resultAssetId) : undefined;
          if (!asset) {
            summary.push({ projectId: target.id, projectName: target.name, referenceCount: target.references.length, activeCount: target.references.filter(r => r.enabled).length, skipped: `‘${presetKey}’ 이미지 없음` });
            continue;
          }
          const bytes = await readFile(this.assetPath(asset.id));
          await applyNewRefs(target, [{
            bytes,
            filename: asset.filename || `${presetKey}.png`,
            mode: data.mode ?? ('character' as const),
            strength: data.strength ?? 1,
            fidelity: data.fidelity ?? 1,
            enabled: data.enabled ?? true,
            ...(data.preferSameOutfit !== undefined ? { preferSameOutfit: data.preferSameOutfit } : {}),
          }], data.replace === true, `‘${presetKey}’ 레퍼런스 등록 전`);
        }
      }
      const hasV5Target = targets.some(t => this.resolveProjectSettings(t).model.startsWith('v5'));
      return {
        ok: true as const,
        action: data.action,
        updated: summary.filter(s => !s.skipped).length,
        targets: summary,
        ...(data.fidelity !== undefined && hasV5Target ? { note: 'V5 모델은 fidelity(충실도)를 사용하지 않으며 강도(strength, 0~5)와 preferSameOutfit만 적용됩니다.' } : {}),
      };
    }

    if (data.action === 'add_from_files') {
      if (!data.imagePaths?.length) throw new StudioError('레퍼런스로 추가할 로컬 파일 경로(imagePaths)를 지정하세요.');
      const loaded = await Promise.all(data.imagePaths.map(async filePath => {
        const file = await readValidatedLocalImage(filePath);
        return {
          bytes: file.bytes,
          filename: file.filename,
          mode: data.mode ?? ('character' as const),
          strength: data.strength ?? 1,
          fidelity: data.fidelity ?? 1,
          enabled: data.enabled ?? true,
          ...(data.preferSameOutfit !== undefined ? { preferSameOutfit: data.preferSameOutfit } : {}),
        };
      }));
      for (const target of targets) {
        await applyNewRefs(target, loaded, data.replace === true, '로컬 파일 레퍼런스 추가 전');
      }
      return { ok: true as const, action: data.action, updated: summary.length, targets: summary };
    }

    if (data.action === 'update') {
      const targetAssetSet = data.assetIds?.length ? new Set(data.assetIds) : null;
      this.store.transaction(() => {
        for (const target of targets) {
          const current = this.project(target.id);
          if (!current.references.length) {
            summary.push({ projectId: current.id, projectName: current.name, referenceCount: 0, activeCount: 0, skipped: '등록된 레퍼런스 없음' });
            continue;
          }
          this.recordSnapshot(current, 'manual', '레퍼런스 설정 변경 전', batchId);
          let activeCount = 0;
          const nextRefs = current.references.map(ref => {
            const matched = !targetAssetSet || targetAssetSet.has(ref.assetId);
            const next: Reference = matched
              ? {
                  ...ref,
                  ...(data.mode !== undefined ? { mode: data.mode } : {}),
                  ...(data.strength !== undefined ? { strength: data.strength } : {}),
                  ...(data.fidelity !== undefined ? { fidelity: data.fidelity } : {}),
                  ...(data.preferSameOutfit !== undefined ? { preferSameOutfit: data.preferSameOutfit } : {}),
                  ...(data.enabled !== undefined ? { enabled: data.enabled } : {}),
                }
              : { ...ref };
            if (next.enabled) {
              if (activeCount < 8) activeCount++;
              else next.enabled = false;
            }
            return next;
          });
          const saved = this.store.put<Project>('projects', { ...current, references: nextRefs, revision: current.revision + 1, updatedAt: now() });
          summary.push({ projectId: saved.id, projectName: saved.name, referenceCount: saved.references.length, activeCount: saved.references.filter(r => r.enabled).length });
        }
      });
      const hasV5Target = targets.some(t => this.resolveProjectSettings(t).model.startsWith('v5'));
      return {
        ok: true as const,
        action: data.action,
        updated: summary.filter(s => !s.skipped).length,
        targets: summary,
        ...(data.fidelity !== undefined && hasV5Target ? { note: 'V5 모델은 fidelity(충실도)를 사용하지 않으며 강도(strength, 0~5)와 preferSameOutfit만 적용됩니다.' } : {}),
      };
    }

    // action === 'remove'
    if (!data.clearAll && !data.assetIds?.length) {
      throw new StudioError('삭제할 레퍼런스의 assetIds 또는 clearAll: true를 지정하세요.');
    }
    const removeSet = new Set(data.assetIds ?? []);
    this.store.transaction(() => {
      for (const target of targets) {
        const current = this.project(target.id);
        this.recordSnapshot(current, 'manual', '레퍼런스 제거 전', batchId);
        const nextRefs = data.clearAll ? [] : current.references.filter(r => !removeSet.has(r.assetId));
        const saved = this.store.put<Project>('projects', { ...current, references: nextRefs, revision: current.revision + 1, updatedAt: now() });
        summary.push({ projectId: saved.id, projectName: saved.name, referenceCount: saved.references.length, activeCount: saved.references.filter(r => r.enabled).length });
      }
    });
    return { ok: true as const, action: data.action, updated: summary.length, targets: summary };
  }
  deleteProject(projectId: string) {
    return this.store.transaction(() => {
      const proj = this.project(projectId);
      for (const j of this.store.list<Job>('jobs')) if (j.projectId === projectId && ['queued','waiting','running'].includes(j.status)) this.cancelJob(j.id);
      const snapshots = this.store.listProjectSnapshots(projectId);
      const folderName = proj.folderId ? (this.store.get<ProjectFolder>('folders', proj.folderId)?.name ?? null) : null;
      const assetIds = new Set(this.store.list<Asset>('assets').map(a => a.id));
      const imageCount = proj.presets.filter(p => Boolean(p.resultAssetId && assetIds.has(p.resultAssetId))).length;
      const trashId = id();
      const entry: TrashedProject = {
        id: trashId,
        projectId: proj.id,
        name: proj.name,
        folderId: proj.folderId ?? null,
        folderName,
        presetCount: proj.presets.length,
        imageCount,
        referenceCount: proj.references.length,
        deletedAt: now(),
        project: structuredClone(proj),
        snapshots,
      };
      this.store.saveTrashedProject(entry);
      this.store.remove('projects', projectId);
      this.store.deleteProjectSnapshots(projectId);
      return { ok: true as const, trashId, projectId: proj.id, name: proj.name };
    });
  }
  listTrashedProjects(): TrashedProjectSummary[] {
    return this.store.listTrashedProjects().map(({ project: _p, snapshots: _s, ...summary }) => summary);
  }
  restoreTrashedProject(trashId: string): Project {
    return this.store.transaction(() => {
      const entry = this.store.getTrashedProject(trashId);
      if (!entry) throw new StudioError('휴지통에서 해당 캐릭터를 찾을 수 없습니다.', 404);
      const folderExists = entry.project.folderId ? Boolean(this.store.get<ProjectFolder>('folders', entry.project.folderId)) : false;
      const restored: Project = {
        ...structuredClone(entry.project),
        folderId: folderExists ? entry.project.folderId : null,
        updatedAt: now(),
      };
      if (this.store.get<Project>('projects', restored.id)) {
        throw new StudioError('같은 ID의 캐릭터가 이미 작업실에 존재합니다.', 409);
      }
      this.store.put('projects', restored);
      for (const snap of [...(entry.snapshots ?? [])].reverse()) {
        this.store.addSnapshot({ ...snap, folderId: restored.folderId ?? null });
      }
      this.store.removeTrashedProject(trashId);
      return restored;
    });
  }
  private purgeTrashedEntryInternal(entry: TrashedProject, keepAssetIds: Set<string>) {
    const projectAssets = this.store.list<Asset>('assets').filter(a => a.projectId === entry.projectId);
    for (const asset of projectAssets) {
      if (keepAssetIds.has(asset.id)) continue;
      const filePath = this.assetPath(asset.id);
      this.store.remove('assets', asset.id);
      try { rmSync(filePath, { force: true }); } catch { /* ignore */ }
    }
    this.store.removeTrashedProject(entry.id);
  }
  private collectProtectedAssetIds(excludeTrashIds: Set<string>): Set<string> {
    const keep = new Set<string>();
    for (const proj of this.store.list<Project>('projects')) {
      for (const p of proj.presets) {
        if (p.resultAssetId) keep.add(p.resultAssetId);
        if (p.inpaint?.sourceAssetId) keep.add(p.inpaint.sourceAssetId);
      }
      for (const r of proj.references ?? []) if (r.assetId) keep.add(r.assetId);
    }
    for (const trashed of this.store.listTrashedProjects()) {
      if (excludeTrashIds.has(trashed.id)) continue;
      for (const p of trashed.project.presets) {
        if (p.resultAssetId) keep.add(p.resultAssetId);
        if (p.inpaint?.sourceAssetId) keep.add(p.inpaint.sourceAssetId);
      }
      for (const r of trashed.project.references ?? []) if (r.assetId) keep.add(r.assetId);
    }
    for (const j of this.store.list<Job>('jobs')) {
      if (j.assetId && ['queued', 'waiting', 'running'].includes(j.status)) keep.add(j.assetId);
      if (j.inpaint?.sourceAssetId && ['queued', 'waiting', 'running'].includes(j.status)) keep.add(j.inpaint.sourceAssetId);
    }
    return keep;
  }
  purgeTrashedProject(trashId: string) {
    return this.store.transaction(() => {
      const entry = this.store.getTrashedProject(trashId);
      if (!entry) throw new StudioError('휴지통에서 해당 캐릭터를 찾을 수 없습니다.', 404);
      const keep = this.collectProtectedAssetIds(new Set([trashId]));
      this.purgeTrashedEntryInternal(entry, keep);
      return { ok: true as const, purged: 1 };
    });
  }
  emptyTrash() {
    return this.store.transaction(() => {
      const entries = this.store.listTrashedProjects();
      if (!entries.length) return { ok: true as const, purged: 0 };
      const keep = this.collectProtectedAssetIds(new Set(entries.map(e => e.id)));
      for (const entry of entries) this.purgeTrashedEntryInternal(entry, keep);
      return { ok: true as const, purged: entries.length };
    });
  }
  addPreset(projectId: string, input: unknown) {
    const { characters: rawChars, ...data } = presetSchema.parse(input), p = this.project(projectId);
    if (p.presets.some(x => x.key === data.key)) throw new StudioError('이미 존재하는 감정 키입니다.');
    const characters = rawChars !== undefined ? this.normalizePresetCharacters(rawChars) : undefined;
    const preset: Preset = { ...makePreset(data.key,data.label,data.prompt), ...data, ...(characters !== undefined ? { characters } : {}) };
    p.presets.push(preset); p.updatedAt = now(); this.store.put('projects', p); return preset;
  }
  updatePreset(projectId: string, presetId: string, input: unknown) {
    const { characters: rawChars, ...data } = presetSchema.partial().parse(input), p = this.project(projectId), preset = this.preset(p, presetId);
    if (data.key && p.presets.some(x => x.id !== presetId && x.key === data.key)) throw new StudioError('이미 존재하는 감정 키입니다.');
    const characters = rawChars !== undefined ? this.normalizePresetCharacters(rawChars) : undefined;
    this.recordSnapshot(p, 'manual', `프리셋 ‘${preset.label}’ 수정 전`);
    Object.assign(preset, data, ...(characters !== undefined ? [{ characters }] : []), { revision: preset.revision + 1 }); p.updatedAt = now(); this.store.put('projects', p); return preset;
  }
  deletePreset(projectId: string, presetId: string) {
    const p = this.project(projectId), preset = this.preset(p,presetId);
    this.recordSnapshot(p, 'manual', `프리셋 ‘${preset.label}’ 삭제 전`);
    for (const j of this.store.list<Job>('jobs')) if (j.presetId === presetId && ['queued','waiting','running'].includes(j.status)) this.cancelJob(j.id);
    p.presets = p.presets.filter(x => x.id !== presetId); p.revision++; p.updatedAt = now(); this.store.put('projects', p);
  }
  deletePresets(projectId: string, options: { all?: boolean; presetIds?: string[]; presetKeys?: string[]; keepKeys?: string[]; batchId?: string | null }) {
    return this.store.transaction(() => {
      const p = this.project(projectId);
      let targets: Preset[] = [];
      const skippedMissingKeys: string[] = [];
      if (options.all) {
        targets = [...p.presets];
      } else if (options.keepKeys?.length) {
        const keepSet = new Set(options.keepKeys.map(k => k.trim().toLocaleLowerCase('en-US')));
        targets = p.presets.filter(x => !keepSet.has(x.key.toLocaleLowerCase('en-US')));
      } else if (options.presetKeys?.length) {
        const byLowerKey = new Map(p.presets.map(x => [x.key.toLocaleLowerCase('en-US'), x]));
        const chosen = new Map<string, Preset>();
        for (const rawKey of options.presetKeys) {
          const lower = rawKey.trim().toLocaleLowerCase('en-US');
          const found = byLowerKey.get(lower);
          if (found) chosen.set(found.id, found);
          else if (!skippedMissingKeys.includes(rawKey)) skippedMissingKeys.push(rawKey);
        }
        if (options.presetIds?.length) {
          for (const pid of [...new Set(options.presetIds)]) {
            const found = this.preset(p, pid);
            chosen.set(found.id, found);
          }
        }
        targets = [...chosen.values()];
      } else {
        targets = [...new Set(options.presetIds ?? [])].map(presetId => this.preset(p, presetId));
      }
      if (!targets.length) {
        return {
          ok: true as const,
          deleted: 0,
          remainingCount: p.presets.length,
          ...(skippedMissingKeys.length ? { skippedMissingKeys } : {}),
        };
      }
      const targetIds = new Set(targets.map(t => t.id));
      this.recordSnapshot(
        p,
        'manual',
        options.all ? `프리셋 전체(${targets.length}개) 삭제 전` : `선택 프리셋 ${targets.length}개 삭제 전`,
        options.batchId ?? null,
      );
      for (const j of this.store.list<Job>('jobs')) {
        if (j.projectId === projectId && targetIds.has(j.presetId) && ['queued', 'waiting', 'running'].includes(j.status)) this.cancelJob(j.id);
      }
      p.presets = p.presets.filter(x => !targetIds.has(x.id));
      p.revision++;
      p.updatedAt = now();
      this.store.put('projects', p);
      return {
        ok: true as const,
        deleted: targets.length,
        remainingCount: p.presets.length,
        ...(skippedMissingKeys.length ? { skippedMissingKeys } : {}),
      };
    });
  }
  deletePresetsBatch(input: unknown) {
    const spec = deletePresetsSchema.extend({ folderId: mcpFolderId.optional() }).parse(input);
    if (!spec.projectId && !spec.projectIds?.length && spec.folderId === undefined) {
      throw new StudioError('대상 캐릭터(projectId/projectIds) 또는 폴더(folderId)를 지정하세요.');
    }
    if (spec.all !== true && !spec.presetIds?.length && !spec.presetKeys?.length && !spec.keepKeys?.length) {
      throw new StudioError('삭제할 범위(all, presetIds, presetKeys, keepKeys 중 하나)를 지정하세요.');
    }
    const isSingle = Boolean(spec.projectId && !spec.projectIds?.length && spec.folderId === undefined);
    let targetProjects: Project[];
    if (isSingle) {
      targetProjects = [this.project(spec.projectId!)];
    } else if (spec.projectIds?.length) {
      targetProjects = [...new Set(spec.projectIds)].map(pid => this.project(pid));
    } else {
      if (spec.folderId !== null && spec.folderId !== undefined) this.folder(spec.folderId);
      targetProjects = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === (spec.folderId ?? null));
    }
    if (!targetProjects.length) throw new StudioError('대상 폴더에 캐릭터가 없습니다.');

    if (isSingle) {
      const res = this.deletePresets(targetProjects[0]!.id, {
        all: spec.all,
        presetIds: spec.presetIds,
        presetKeys: spec.presetKeys,
        keepKeys: spec.keepKeys,
      });
      const latest = this.project(targetProjects[0]!.id);
      return {
        ...res,
        projectId: latest.id,
        sourceRevision: latest.revision,
        sourceFingerprint: designSourceFingerprint(latest),
      };
    }

    const batchId = id();
    return this.store.transaction(() => {
      let totalDeleted = 0;
      const results = targetProjects.map(proj => {
        const res = this.deletePresets(proj.id, {
          all: spec.all,
          presetIds: spec.presetIds,
          presetKeys: spec.presetKeys,
          keepKeys: spec.keepKeys,
          batchId,
        });
        totalDeleted += res.deleted;
        const latest = this.project(proj.id);
        return {
          projectId: latest.id,
          projectName: latest.name,
          deleted: res.deleted,
          remainingCount: res.remainingCount,
          sourceRevision: latest.revision,
          sourceFingerprint: designSourceFingerprint(latest),
          ...(res.skippedMissingKeys?.length ? { skippedMissingKeys: res.skippedMissingKeys } : {}),
        };
      });
      return {
        ok: true as const,
        targetCount: results.length,
        deleted: totalDeleted,
        results,
      };
    });
  }
  saveSettings(input: unknown) {
    const prev = this.store.settings;
    const patch = settingsSchema.partial().parse(input);
    const merged = { ...prev, ...patch };
    if (patch.folderPoseGuardMode !== undefined) {
      merged.folderPoseGuardMode = patch.folderPoseGuardMode === 'off' ? 'off' : 'moderate';
      merged.preventDuplicateFolderPresetPoses = merged.folderPoseGuardMode !== 'off';
    } else if (patch.preventDuplicateFolderPresetPoses !== undefined) {
      merged.folderPoseGuardMode = patch.preventDuplicateFolderPresetPoses ? 'moderate' : 'off';
    } else {
      merged.folderPoseGuardMode = resolveFolderPoseGuardMode(merged);
      merged.preventDuplicateFolderPresetPoses = merged.folderPoseGuardMode !== 'off';
    }
    const settings = settingsSchema.parse(merged);
    if (settings.width * settings.height > 4194304) throw new StudioError('이미지 크기는 최대 4 메가픽셀입니다.');
    this.store.setMeta('settings', settings);
    const naiSettingsChanged =
      prev.stylePrompt !== settings.stylePrompt
      || prev.qualityPrompt !== settings.qualityPrompt
      || prev.suffixPrompt !== settings.suffixPrompt
      || prev.negativePrompt !== settings.negativePrompt
      || prev.addQualityTags !== settings.addQualityTags
      || prev.model !== settings.model
      || prev.background !== settings.background
      || (prev.backgroundPrompt ?? '') !== (settings.backgroundPrompt ?? '')
      || prev.width !== settings.width
      || prev.height !== settings.height
      || prev.steps !== settings.steps
      || prev.guidance !== settings.guidance
      || prev.cfgRescale !== settings.cfgRescale
      || prev.sampler !== settings.sampler
      || prev.seed !== settings.seed;
    if (naiSettingsChanged && settings.lockQueueSettingsOnEnqueue === false) {
      this.refreshQueue({ scope: 'all' });
    }
    return settings;
  }
  applyStyle(styleId: string) { const s = this.store.get<StylePreset>('styles',styleId); if (!s) throw new StudioError('그림체 프리셋을 찾을 수 없습니다.',404); const cur = this.store.settings; return this.saveSettings({ ...(s.generation ?? {}), allowAiStyleEdit: cur.allowAiStyleEdit, allowAiCharacterPosition: cur.allowAiCharacterPosition, preventDuplicateFolderPresetPoses: cur.preventDuplicateFolderPresetPoses, folderPoseGuardMode: resolveFolderPoseGuardMode(cur), allowMcpAgentCall: cur.allowMcpAgentCall, agentSystemPrompt: cur.agentSystemPrompt, subagentProfileId: cur.subagentProfileId ?? null, lockQueueSettingsOnEnqueue: cur.lockQueueSettingsOnEnqueue !== false, stylePrompt: s.stylePrompt, qualityPrompt: s.qualityPrompt, suffixPrompt: s.suffixPrompt, negativePrompt: s.negativePrompt }); }
  saveAgentPlan(input: unknown) {
    const rawPlan = agentPlanSchema.parse(input);
    const defaults = rawPlan.presetDefaults;
    const mergedPresets = rawPlan.presets.map(preset => (
      defaults
        ? {
            ...preset,
            ...(preset.framing === undefined && defaults.framing !== undefined ? { framing: defaults.framing } : {}),
            ...(preset.background === undefined && defaults.background !== undefined ? { background: defaults.background } : {}),
            ...(preset.width === undefined && defaults.width !== undefined ? { width: defaults.width } : {}),
            ...(preset.height === undefined && defaults.height !== undefined ? { height: defaults.height } : {}),
            ...(preset.negativePrompt === undefined && defaults.negativePrompt !== undefined ? { negativePrompt: defaults.negativePrompt } : {}),
            ...(preset.detachCharacterDesign === undefined && defaults.detachCharacterDesign !== undefined ? { detachCharacterDesign: defaults.detachCharacterDesign } : {}),
            ...(preset.useCharacterCoords === undefined && defaults.useCharacterCoords !== undefined ? { useCharacterCoords: defaults.useCharacterCoords } : {}),
            ...(preset.characterPosition === undefined && defaults.characterPosition !== undefined ? { characterPosition: defaults.characterPosition } : {}),
            ...(preset.enabled === undefined && defaults.enabled !== undefined ? { enabled: defaults.enabled } : {}),
          }
        : preset
    ));
    const normalizedDesign = rawPlan.design ? normalizeCharacterDesignInput(rawPlan.design) : undefined;
    const plan = { ...rawPlan, design: normalizedDesign, presets: mergedPresets };
    const initialProject = this.project(plan.projectId);
    const settings = this.resolveProjectSettings(initialProject);
    const currentCtxFp = promptContextFingerprint(settings);
    if (plan.targetModel !== settings.model || plan.promptContextFingerprint !== currentCtxFp) {
      throw new StudioError(`설계 중 모델 또는 생성 설정이 수정되었습니다. 최신 모델별 설계 자료를 다시 읽고 반영하세요. (현재 targetModel=${settings.model}, promptContextFingerprint=${currentCtxFp})`, 409);
    }
    if (!plan.design && !initialProject.design) throw new StudioError('최초 설계에는 design(외형 설계)을 함께 전달하세요.');
    validatePromptPlan(plan, settings);
    if (plan.negativeTags !== undefined) validateAgentTags(plan.negativeTags);
    let characterTags: string | null = null;
    if (plan.design) {
      validateAgentTags(plan.design.naturalLanguage ?? '');
      for (const part of IDENTITY_PARTS) validateAgentTags(plan.design.identity[part].tags);
      characterTags = compileCharacterTags(plan.design);
      projectPatchSchema.parse({ characterTags });
    }
    const keys = new Set<string>();
    const allowBackground = settings.background === 'ai';
    const allowPosition = Boolean(settings.allowAiCharacterPosition);
    const normalizedCompanions = plan.companionCharacters !== undefined ? this.normalizeCompanions(plan.companionCharacters) : undefined;
    if (plan.companionCharacters) {
      for (const comp of plan.companionCharacters) {
        validateAgentTags(comp.characterTags ?? '');
        validateAgentTags(comp.characterNaturalLanguage ?? '');
        validateAgentTags(comp.negativeTags ?? '');
      }
    }
    for (const preset of plan.presets) {
      if (keys.has(preset.key)) throw new StudioError('계획에 감정 키가 중복되어 있습니다.');
      keys.add(preset.key);
      if (!allowBackground && preset.background?.trim()) throw new StudioError(`${preset.key}: 현재 배경 설정이 ‘AI 지정’이 아니므로 프리셋별 배경 태그를 작성할 수 없습니다.`);
      if (!allowPosition && preset.characterPosition !== undefined && preset.characterPosition !== null) throw new StudioError(`${preset.key}: 현재 설정에서 ‘AI에게 인물 위치 조절 위임’이 꺼져 있으므로 characterPosition을 지정할 수 없습니다.`);
      if (!allowPosition && (preset.useCharacterCoords === true || (preset.characters ?? []).some(c => c.position !== undefined && c.position !== null))) {
        throw new StudioError(`${preset.key}: 현재 설정에서 ‘AI에게 인물 위치 조절 위임’이 꺼져 있으므로 캐릭터 위치 좌표(position / useCharacterCoords)를 지정할 수 없습니다.`);
      }
      validateAgentTags(preset.basePrompt ?? '', { allowBackground });
      validateAgentTags(preset.prompt, { allowBackground });
      validateAgentTags(preset.framing ?? '', { allowBackground });
      validateAgentTags(preset.background ?? '', { allowBackground });
      validateAgentTags(preset.negativePrompt ?? '', { allowBackground });
      validateAgentTags(preset.naturalLanguage ?? '', { allowBackground });
      for (const slot of preset.characters ?? []) {
        validateAgentTags(slot.prompt, { allowBackground });
        validateAgentTags(slot.naturalLanguage ?? '', { allowBackground });
        validateAgentTags(slot.negativePrompt ?? '', { allowBackground });
      }
      if (preset.width !== undefined || preset.height !== undefined) {
        const w = preset.width ?? settings.width, h = preset.height ?? settings.height;
        if (w * h > 4194304) throw new StudioError(`${preset.key}: 이미지 크기는 최대 4 메가픽셀입니다.`);
        if (!settings.allowAnlas && w * h > 1024 * 1024) throw new StudioError(`${preset.key}: 무료 할당량 범위(최대 1,048,576 픽셀, 예: 832×1216, 1216×832, 1024×1024)를 초과했습니다. 더 큰 크기를 허용하려면 설정에서 ‘무료 범위 초과 생성 허용(Anlas 사용)’을 켜 주세요.`);
      }
    }
    return this.store.transaction(() => {
      const project = this.project(plan.projectId);
      const currentSourceFp = designSourceFingerprint(project);
      if (project.revision !== plan.sourceRevision || currentSourceFp !== plan.sourceFingerprint) {
        throw new StudioError(`설계 중 시트나 프리셋이 수정되었습니다. 최신 캐릭터 설계 자료를 다시 읽고 반영하세요. (현재 sourceRevision=${project.revision}, sourceFingerprint=${currentSourceFp})`, 409);
      }
      const poseGuardMode = resolveFolderPoseGuardMode(settings);
      if (poseGuardMode !== 'off' && project.folderId) {
        const poseConflicts = findSiblingPoseConflicts(project, plan.presets, this.folderSiblings(project), poseGuardMode);
        if (poseConflicts.length) {
          throw new StudioError(
            `같은 폴더 내 다른 복장과 프리셋 포즈·지침이 70% 이상 일치해 저장이 차단되었습니다 (3개 복장마다 자동 리셋). 아래 프리셋의 포즈·구도·연출을 더 다르게 수정해 다시 제출하세요:\n${poseConflicts.map(c => `- ${c.message}`).join('\n')}`,
            400,
          );
        }
      }
      this.recordSnapshot(project, 'ai-plan', `AI 디자인 적용 전 (rev ${project.revision})`);
      const timestamp = now();
      if (plan.design && characterTags !== null) {
        project.characterTags = characterTags;
        project.characterNaturalLanguage = plan.design.naturalLanguage ?? '';
        project.design = { ...plan.design, naturalLanguage: plan.design.naturalLanguage ?? '', version: 1, sourceSheetHash: sourceSheetHash(project.sheet), createdAt: timestamp, promptModel: plan.targetModel, promptPolicyVersion: 1 };
      } else if (project.design) {
        project.design = { ...project.design, promptModel: plan.targetModel, promptPolicyVersion: 1 };
      }
      if (plan.negativeTags !== undefined) project.negativeTags = plan.negativeTags;
      if (plan.exportName !== undefined) project.exportName = plan.exportName;
      if (normalizedCompanions !== undefined) project.companionCharacters = normalizedCompanions;
      const matchedExistingIds = new Set<string>();
      const plannedTargets = plan.presets.map(spec => {
        let existing: Preset | undefined;
        if (spec.presetId) {
          existing = project.presets.find(preset => preset.id === spec.presetId);
          if (!existing) throw new StudioError(`프리셋 ID(${spec.presetId})를 찾을 수 없습니다.`, 404);
        } else if (spec.previousKey) {
          existing = project.presets.find(preset => preset.key === spec.previousKey);
          if (!existing) throw new StudioError(`기존 프리셋 키(${spec.previousKey})를 찾을 수 없습니다.`, 404);
        } else {
          existing = project.presets.find(preset => preset.key === spec.key);
        }
        if (existing) {
          if (matchedExistingIds.has(existing.id)) throw new StudioError(`같은 프리셋(${existing.key})을 중복 수정할 수 없습니다.`);
          matchedExistingIds.add(existing.id);
        }
        return { spec, existing };
      });
      for (const { spec, existing } of plannedTargets) {
        const { presetId: _presetId, previousKey: _previousKey, characters: rawChars, inpaint: rawInpaint, ...patch } = spec;
        const normalizedChars = rawChars !== undefined ? this.normalizePresetCharacters(rawChars) : undefined;
        if (rawInpaint && rawInpaint.enabled) {
          if (rawInpaint.maskId && !this.store.get<InpaintMask>('masks', rawInpaint.maskId)) {
            throw new StudioError(`마스크(${rawInpaint.maskId})를 찾을 수 없습니다.`, 404);
          }
          if (rawInpaint.sourceMode === 'asset' && rawInpaint.sourceAssetId && !this.store.get<Asset>('assets', rawInpaint.sourceAssetId)) {
            throw new StudioError(`인페인트 원본 이미지(${rawInpaint.sourceAssetId})를 찾을 수 없습니다.`, 404);
          }
        }
        const isV5 = settings.model.startsWith('v5');
        if (existing) {
          const nextNl = isV5
            ? (patch.naturalLanguage !== undefined ? patch.naturalLanguage : (existing.naturalLanguage ?? ''))
            : '';
          Object.assign(
            existing,
            patch,
            ...(normalizedChars !== undefined ? [{ characters: normalizedChars }] : []),
            ...(rawInpaint !== undefined ? [{ inpaint: rawInpaint }] : []),
            { seed: existing.seed ?? null, naturalLanguage: nextNl, designedByAi: true, revision: existing.revision + 1 },
          );
        } else {
          project.presets.push({
            ...makePreset(patch.key, patch.label, patch.prompt),
            ...patch,
            ...(normalizedChars !== undefined ? { characters: normalizedChars } : {}),
            ...(rawInpaint !== undefined ? { inpaint: rawInpaint } : {}),
            naturalLanguage: isV5 ? (patch.naturalLanguage ?? '') : '',
            designedByAi: true,
          });
        }
      }
      const finalKeys = new Set<string>();
      for (const preset of project.presets) {
        if (finalKeys.has(preset.key)) throw new StudioError(`이미 존재하는 감정 키입니다: ${preset.key}`);
        finalKeys.add(preset.key);
      }
      project.revision++; project.updatedAt = timestamp;
      return this.store.put('projects', project);
    });
  }
  private applyTagMutations(
    current: string,
    ops: { addTags?: string; removeTags?: string[]; replaceTags?: Array<{ from: string; to: string }> },
  ): string {
    const stripBare = (raw: string) => raw.replace(/[-+]?\d+(?:\.\d+)?::|::|[{}\[\]]/g, '').trim().toLowerCase();
    const splitTags = (raw: string) => raw.split(',').map(t => t.trim()).filter(Boolean);
    let tags = splitTags(current);
    if (ops.replaceTags?.length) {
      for (const rep of ops.replaceTags) {
        const fromBare = stripBare(rep.from);
        const fromLower = rep.from.trim().toLowerCase();
        const toClean = rep.to.trim();
        const next: string[] = [];
        for (const t of tags) {
          if (t.toLowerCase() === fromLower || (fromBare && stripBare(t) === fromBare)) {
            if (toClean) next.push(...splitTags(toClean));
          } else {
            next.push(t);
          }
        }
        tags = next;
      }
    }
    if (ops.removeTags?.length) {
      const removeSet = new Set<string>();
      for (const r of ops.removeTags) {
        for (const piece of splitTags(r)) {
          removeSet.add(piece.toLowerCase());
          const bare = stripBare(piece);
          if (bare) removeSet.add(bare);
        }
      }
      tags = tags.filter(t => !removeSet.has(t.toLowerCase()) && !removeSet.has(stripBare(t)));
    }
    if (ops.addTags?.trim()) {
      const existingLower = new Set(tags.map(t => t.toLowerCase()));
      const existingBare = new Set(tags.map(stripBare).filter(Boolean));
      for (const added of splitTags(ops.addTags)) {
        const low = added.toLowerCase();
        const bare = stripBare(added);
        if (existingLower.has(low) || (bare && existingBare.has(bare))) continue;
        tags.push(added);
        existingLower.add(low);
        if (bare) existingBare.add(bare);
      }
    }
    return tags.join(', ');
  }
  patchPresets(input: unknown) {
    const data = patchPresetsSchema.parse(input);
    if (!data.bulk && (!data.patches || data.patches.length === 0)) {
      throw new StudioError('bulk 또는 patches 중 하나 이상을 지정하세요.');
    }
    const initialProject = this.project(data.projectId);
    const settings = this.resolveProjectSettings(initialProject);
    const allowBackground = settings.background === 'ai';
    const allowPosition = Boolean(settings.allowAiCharacterPosition);
    const isV5 = settings.model.startsWith('v5');

    return this.store.transaction(() => {
      const project = this.project(data.projectId);
      if (data.sourceRevision !== undefined || data.sourceFingerprint !== undefined) {
        const currentFp = designSourceFingerprint(project);
        if (
          (data.sourceRevision !== undefined && project.revision !== data.sourceRevision)
          || (data.sourceFingerprint !== undefined && currentFp !== data.sourceFingerprint)
        ) {
          throw new StudioError(`수정 중 캐릭터가 변경되었습니다. 최신 상태를 다시 확인하세요. (현재 sourceRevision=${project.revision}, sourceFingerprint=${currentFp})`, 409);
        }
      }

      const working = new Map<string, Preset>();
      const getWorking = (preset: Preset): Preset => {
        const existing = working.get(preset.id);
        if (existing) return existing;
        const cloned = structuredClone(preset);
        working.set(preset.id, cloned);
        return cloned;
      };

      const applyFieldPatch = (target: Preset, patch: {
        label?: string;
        enabled?: boolean;
        detachCharacterDesign?: boolean;
        prompt?: string;
        addTags?: string;
        removeTags?: string[];
        replaceTags?: Array<{ from: string; to: string }>;
        naturalLanguage?: string;
        appendNaturalLanguage?: string;
        negativePrompt?: string;
        addNegativeTags?: string;
        removeNegativeTags?: string[];
        framing?: string;
        background?: string;
        basePrompt?: string;
        width?: number | null;
        height?: number | null;
        useCharacterCoords?: boolean;
        characterPosition?: CharacterPosition | null;
        characters?: Array<{
          id?: string;
          companionId?: string | null;
          linkedProjectId?: string | null;
          name?: string;
          enabled?: boolean;
          prompt: string;
          naturalLanguage?: string;
          negativePrompt?: string;
          position?: CharacterPosition | null;
        }>;
        inpaint?: PresetInpaintConfig | null;
        interpretation?: string;
      }) => {
        if (patch.label !== undefined) target.label = patch.label;
        if (patch.enabled !== undefined) target.enabled = patch.enabled;
        if (patch.detachCharacterDesign !== undefined) target.detachCharacterDesign = patch.detachCharacterDesign;
        if (patch.prompt !== undefined) target.prompt = patch.prompt;
        if (patch.addTags !== undefined || patch.removeTags !== undefined || patch.replaceTags !== undefined) {
          target.prompt = this.applyTagMutations(target.prompt, {
            addTags: patch.addTags,
            removeTags: patch.removeTags,
            replaceTags: patch.replaceTags,
          });
        }
        if (patch.naturalLanguage !== undefined) {
          target.naturalLanguage = isV5 ? patch.naturalLanguage : '';
        }
        if (patch.appendNaturalLanguage !== undefined && patch.appendNaturalLanguage.trim()) {
          if (isV5) {
            const cur = (target.naturalLanguage ?? '').trim();
            target.naturalLanguage = cur ? `${cur} ${patch.appendNaturalLanguage.trim()}` : patch.appendNaturalLanguage.trim();
          }
        }
        if (patch.negativePrompt !== undefined) target.negativePrompt = patch.negativePrompt;
        if (patch.addNegativeTags !== undefined || patch.removeNegativeTags !== undefined) {
          target.negativePrompt = this.applyTagMutations(target.negativePrompt ?? '', {
            addTags: patch.addNegativeTags,
            removeTags: patch.removeNegativeTags,
          });
        }
        if (patch.framing !== undefined) target.framing = patch.framing;
        if (patch.background !== undefined) target.background = patch.background;
        if (patch.basePrompt !== undefined) target.basePrompt = patch.basePrompt;
        if (patch.width !== undefined) target.width = patch.width;
        if (patch.height !== undefined) target.height = patch.height;
        if (patch.useCharacterCoords !== undefined) target.useCharacterCoords = patch.useCharacterCoords;
        if (patch.characterPosition !== undefined) target.characterPosition = patch.characterPosition;
        if (patch.characters !== undefined) target.characters = this.normalizePresetCharacters(patch.characters);
        if (patch.inpaint !== undefined) target.inpaint = patch.inpaint;
        if (patch.interpretation !== undefined) target.interpretation = patch.interpretation;
      };

      if (data.bulk) {
        const b = data.bulk;
        let bulkTargets: Preset[];
        if (b.all) {
          bulkTargets = project.presets;
        } else if (b.presetIds?.length) {
          const idSet = new Set(b.presetIds);
          bulkTargets = project.presets.filter(p => idSet.has(p.id));
        } else if (b.presetKeys?.length) {
          const keySet = new Set(b.presetKeys);
          bulkTargets = project.presets.filter(p => keySet.has(p.key));
        } else {
          throw new StudioError('bulk 대상(all: true, presetKeys, 또는 presetIds)을 지정하세요.');
        }
        if (!bulkTargets.length) throw new StudioError('bulk 패치에 일치하는 프리셋이 없습니다.', 404);
        for (const p of bulkTargets) applyFieldPatch(getWorking(p), b);
      }

      if (data.patches?.length) {
        for (const item of data.patches) {
          if (!item.presetId && !item.key) throw new StudioError('patches 항목마다 presetId 또는 key를 지정하세요.');
          const found = item.presetId
            ? project.presets.find(p => p.id === item.presetId)
            : project.presets.find(p => p.key === item.key);
          if (!found) throw new StudioError(`프리셋(${item.presetId ?? item.key})을 찾을 수 없습니다.`, 404);
          applyFieldPatch(getWorking(found), item);
        }
      }

      const patchedList = [...working.values()];
      if (!patchedList.length) throw new StudioError('수정할 프리셋이 없습니다.');

      // Full safety validation parity with saveAgentPlan
      for (const preset of patchedList) {
        if (!allowBackground && preset.background?.trim()) {
          throw new StudioError(`${preset.key}: 현재 배경 설정이 ‘AI 지정’이 아니므로 프리셋별 배경 태그를 작성할 수 없습니다.`);
        }
        if (!allowPosition && preset.characterPosition !== undefined && preset.characterPosition !== null) {
          throw new StudioError(`${preset.key}: 현재 설정에서 ‘AI에게 인물 위치 조절 위임’이 꺼져 있으므로 characterPosition을 지정할 수 없습니다.`);
        }
        if (!allowPosition && (preset.useCharacterCoords === true || (preset.characters ?? []).some(c => c.position !== undefined && c.position !== null))) {
          throw new StudioError(`${preset.key}: 현재 설정에서 ‘AI에게 인물 위치 조절 위임’이 꺼져 있으므로 캐릭터 위치 좌표(position / useCharacterCoords)를 지정할 수 없습니다.`);
        }
        validateAgentTags(preset.basePrompt ?? '', { allowBackground });
        validateAgentTags(preset.prompt, { allowBackground });
        validateAgentTags(preset.framing ?? '', { allowBackground });
        validateAgentTags(preset.background ?? '', { allowBackground });
        validateAgentTags(preset.negativePrompt ?? '', { allowBackground });
        validateAgentTags(preset.naturalLanguage ?? '', { allowBackground });
        for (const slot of preset.characters ?? []) {
          validateAgentTags(slot.prompt, { allowBackground });
          validateAgentTags(slot.naturalLanguage ?? '', { allowBackground });
          validateAgentTags(slot.negativePrompt ?? '', { allowBackground });
        }
        if (preset.width !== undefined && preset.width !== null || preset.height !== undefined && preset.height !== null) {
          const w = preset.width ?? settings.width, h = preset.height ?? settings.height;
          if (w * h > 4194304) throw new StudioError(`${preset.key}: 이미지 크기는 최대 4 메가픽셀입니다.`);
          if (!settings.allowAnlas && w * h > 1024 * 1024) {
            throw new StudioError(`${preset.key}: 무료 할당량 범위(최대 1,048,576 픽셀)를 초과했습니다.`);
          }
        }
        if (preset.inpaint && preset.inpaint.enabled) {
          if (preset.inpaint.maskId && !this.store.get<InpaintMask>('masks', preset.inpaint.maskId)) {
            throw new StudioError(`마스크(${preset.inpaint.maskId})를 찾을 수 없습니다.`, 404);
          }
          if (preset.inpaint.sourceMode === 'asset' && preset.inpaint.sourceAssetId && !this.store.get<Asset>('assets', preset.inpaint.sourceAssetId)) {
            throw new StudioError(`인페인트 원본 이미지(${preset.inpaint.sourceAssetId})를 찾을 수 없습니다.`, 404);
          }
        }
      }

      validatePromptPlan({
        targetModel: settings.model,
        negativeTags: project.negativeTags,
        presets: patchedList.map(p => ({
          key: p.key,
          prompt: p.prompt,
          basePrompt: p.basePrompt,
          framing: p.framing,
          background: p.background,
          naturalLanguage: p.naturalLanguage,
          negativePrompt: p.negativePrompt,
          characters: p.characters,
        })),
      }, settings);

      const poseGuardMode = resolveFolderPoseGuardMode(settings);
      if (poseGuardMode !== 'off' && project.folderId) {
        const poseConflicts = findSiblingPoseConflicts(project, patchedList, this.folderSiblings(project), poseGuardMode);
        if (poseConflicts.length) {
          throw new StudioError(
            `같은 폴더 내 다른 복장과 프리셋 포즈·지침이 70% 이상 일치해 저장이 차단되었습니다 (3개 복장마다 자동 리셋):\n${poseConflicts.map(c => `- ${c.message}`).join('\n')}`,
            400,
          );
        }
      }

      this.recordSnapshot(project, 'ai-plan', `AI 부분 패치 전 (${patchedList.length}개 · rev ${project.revision})`);
      const timestamp = now();
      for (const updated of patchedList) {
        const idx = project.presets.findIndex(p => p.id === updated.id);
        if (idx >= 0) {
          project.presets[idx] = {
            ...updated,
            designedByAi: updated.prompt.trim() ? true : updated.designedByAi,
            revision: updated.revision + 1,
          };
        }
      }
      if (project.design) {
        project.design = { ...project.design, promptModel: settings.model, promptPolicyVersion: 1 };
      }
      project.revision++;
      project.updatedAt = timestamp;
      const saved = this.store.put('projects', project);
      return {
        project: saved,
        patchedCount: patchedList.length,
        patchedKeys: patchedList.map(p => p.key),
      };
    });
  }
  clonePresetsFromCharacter(input: unknown) {
    const data = clonePresetsSchema.extend({ folderId: mcpFolderId.optional() }).parse(input);
    if (!data.targetProjectId && !data.targetProjectIds?.length && data.folderId === undefined) {
      throw new StudioError('대상 캐릭터(targetProjectId/targetProjectIds) 또는 폴더(folderId)를 지정하세요.');
    }
    const isSingle = Boolean(data.targetProjectId && !data.targetProjectIds?.length && data.folderId === undefined);
    let targetIds: string[];
    if (isSingle) {
      if (data.sourceProjectId === data.targetProjectId) {
        throw new StudioError('원본 캐릭터와 대상 캐릭터가 같습니다. 서로 다른 캐릭터를 지정하세요.');
      }
      targetIds = [data.targetProjectId!];
    } else if (data.targetProjectIds?.length) {
      targetIds = [...new Set(data.targetProjectIds)].filter(pid => pid !== data.sourceProjectId);
      if (!targetIds.length) throw new StudioError('원본 캐릭터와 다른 대상 캐릭터를 1명 이상 지정하세요.');
    } else {
      if (data.folderId !== null && data.folderId !== undefined) this.folder(data.folderId);
      targetIds = this.store.list<Project>('projects')
        .filter(p => (p.folderId ?? null) === (data.folderId ?? null) && p.id !== data.sourceProjectId)
        .map(p => p.id);
      if (!targetIds.length) throw new StudioError('대상 폴더에 원본 외 동기화할 캐릭터가 없습니다.');
    }

    const batchId = targetIds.length > 1 ? id() : null;

    return this.store.transaction(() => {
      const source = this.project(data.sourceProjectId);
      const includeSet = data.presetKeys?.length ? new Set(data.presetKeys) : null;
      const excludeSet = data.excludeKeys?.length ? new Set(data.excludeKeys) : null;
      const sourcePresets = source.presets.filter(p => (!includeSet || includeSet.has(p.key)) && (!excludeSet || !excludeSet.has(p.key)));
      if (!sourcePresets.length) {
        throw new StudioError('복사할 원본 프리셋이 없습니다.', 404);
      }
      const sourceKeySet = new Set(sourcePresets.map(p => p.key));

      const applyTextReplacements = (text: string, replacements?: Array<{ from: string; to: string }>): string => {
        if (!text || !replacements?.length) return text;
        let out = text;
        for (const rep of replacements) {
          const from = rep.from.trim();
          if (!from) continue;
          const escaped = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          out = out.replace(new RegExp(escaped, 'gi'), rep.to);
        }
        return out.replace(/\s{2,}/g, ' ').trim();
      };

      const cloneIntoOne = (targetId: string) => {
        const target = this.project(targetId);
        const targetSettings = this.resolveProjectSettings(target);
        const isV5 = targetSettings.model.startsWith('v5');
        const allowBackground = targetSettings.background === 'ai';
        const allowPosition = Boolean(targetSettings.allowAiCharacterPosition);

        // Strict style/background guard on all AI-supplied mutation inputs
        validateAgentTags(data.addTags ?? '', { allowBackground });
        for (const r of data.replaceTags ?? []) validateAgentTags(r.to, { allowBackground });
        for (const r of data.replaceNaturalLanguage ?? []) validateAgentTags(r.to, { allowBackground });
        validateAgentTags(data.overrideCharacterTags ?? '', { allowBackground });
        validateAgentTags(data.overrideCharacterNaturalLanguage ?? '', { allowBackground });
        validateAgentTags(data.overrideNegativeTags ?? '', { allowBackground });

        const checkDimensions = (key: string, width?: number | null, height?: number | null) => {
          if ((width !== undefined && width !== null) || (height !== undefined && height !== null)) {
            const w = width ?? targetSettings.width;
            const h = height ?? targetSettings.height;
            if (w * h > 4194304) throw new StudioError(`${key}: 이미지 크기는 최대 4 메가픽셀입니다.`);
            if (!targetSettings.allowAnlas && w * h > 1024 * 1024) {
              throw new StudioError(`${key}: 무료 할당량 범위(최대 1,048,576 픽셀)를 초과했습니다.`);
            }
          }
        };

        const cancelJobsForPruned = (prunedIds: Set<string>) => {
          if (!prunedIds.size) return;
          for (const j of this.store.list<Job>('jobs')) {
            if (j.projectId === target.id && prunedIds.has(j.presetId) && ['queued', 'waiting', 'running'].includes(j.status)) {
              this.cancelJob(j.id);
            }
          }
        };

        const timestamp = now();

        if (data.mode === 'layout_only') {
          const srcByKey = new Map(sourcePresets.map(p => [p.key, p]));
          let matched = 0;
          let updated = 0;
          let skipped = 0;
          const prunedIds = new Set<string>();
          const nextPresets: Preset[] = [];
          for (const cur of target.presets) {
            const src = srcByKey.get(cur.key);
            if (!src) {
              if (data.pruneMissing) {
                prunedIds.add(cur.id);
              } else {
                skipped++;
                nextPresets.push(cur);
              }
              continue;
            }
            matched++;
            const nextW = src.width ?? null;
            const nextH = src.height ?? null;
            const nextFraming = data.includeFraming ? (src.framing ?? '') : cur.framing;
            checkDimensions(cur.key, nextW, nextH);
            const changed = (cur.width ?? null) !== nextW
              || (cur.height ?? null) !== nextH
              || (data.includeFraming && (cur.framing ?? '') !== (nextFraming ?? ''));
            if (changed) {
              updated++;
              nextPresets.push({
                ...cur,
                width: nextW,
                height: nextH,
                ...(data.includeFraming ? { framing: nextFraming } : {}),
                revision: cur.revision + 1,
              });
            } else {
              nextPresets.push(cur);
            }
          }
          if (updated > 0 || prunedIds.size > 0) {
            this.recordSnapshot(target, 'ai-plan', `‘${source.name}’ 크기·구도 동기화 전 (수정 ${updated} / 정리 ${prunedIds.size} · rev ${target.revision})`, batchId);
            cancelJobsForPruned(prunedIds);
            target.presets = nextPresets;
            target.revision++;
            target.updatedAt = timestamp;
            const saved = this.store.put('projects', target);
            return {
              project: saved,
              mode: 'layout_only' as const,
              matched,
              updated,
              added: 0,
              skipped,
              pruned: prunedIds.size,
              totalPresets: saved.presets.length,
            };
          }
          return {
            project: target,
            mode: 'layout_only' as const,
            matched,
            updated: 0,
            added: 0,
            skipped,
            pruned: 0,
            totalPresets: target.presets.length,
          };
        }

        // mode === 'full'
        this.recordSnapshot(target, 'ai-plan', `‘${source.name}’ 프리셋 복제 전 (${sourcePresets.length}개 · rev ${target.revision})`, batchId);

        if (data.copyCharacterIdentity) {
          target.characterTags = this.applyTagMutations(source.characterTags, {
            addTags: data.addTags,
            removeTags: data.removeTags,
            replaceTags: data.replaceTags,
          });
          target.characterNaturalLanguage = isV5
            ? applyTextReplacements(source.characterNaturalLanguage ?? '', data.replaceNaturalLanguage)
            : '';
          target.negativeTags = source.negativeTags;
          if (source.companionCharacters?.length) {
            target.companionCharacters = structuredClone(source.companionCharacters);
          }
          if (source.design) {
            const clonedDesign = structuredClone(source.design);
            if (clonedDesign.identity?.outfit?.tags) {
              clonedDesign.identity.outfit.tags = this.applyTagMutations(clonedDesign.identity.outfit.tags, {
                addTags: data.addTags,
                removeTags: data.removeTags,
                replaceTags: data.replaceTags,
              });
            }
            clonedDesign.sourceSheetHash = sourceSheetHash(target.sheet);
            clonedDesign.promptModel = targetSettings.model;
            clonedDesign.promptPolicyVersion = 1;
            target.design = clonedDesign;
          }
        }
        if (data.overrideCharacterTags !== undefined) target.characterTags = data.overrideCharacterTags;
        if (data.overrideCharacterNaturalLanguage !== undefined) target.characterNaturalLanguage = isV5 ? data.overrideCharacterNaturalLanguage : '';
        if (data.overrideNegativeTags !== undefined) target.negativeTags = data.overrideNegativeTags;

        let pruned = 0;
        if (data.pruneMissing) {
          const prunedIds = new Set<string>();
          target.presets = target.presets.filter(cur => {
            if (sourceKeySet.has(cur.key)) return true;
            prunedIds.add(cur.id);
            return false;
          });
          pruned = prunedIds.size;
          cancelJobsForPruned(prunedIds);
        }

        const existingIdxByKey = new Map(target.presets.map((p, i) => [p.key, i]));
        let added = 0;
        let updated = 0;
        let skipped = 0;
        for (const src of sourcePresets) {
          const existingIdx = existingIdxByKey.get(src.key);
          if (existingIdx !== undefined && data.onlyMissing) {
            skipped++;
            continue;
          }
          checkDimensions(src.key, src.width, src.height);
          const nextPrompt = this.applyTagMutations(src.prompt, {
            addTags: data.addTags,
            removeTags: data.removeTags,
            replaceTags: data.replaceTags,
          });
          const nextNl = isV5
            ? applyTextReplacements(src.naturalLanguage ?? '', data.replaceNaturalLanguage)
            : '';
          const nextChars = src.characters?.length
            ? src.characters.map(c => ({
                ...structuredClone(c),
                position: allowPosition ? (c.position ?? null) : null,
              }))
            : undefined;
          const baseFields: Omit<Preset, 'id' | 'resultAssetId' | 'seed' | 'suppressed' | 'inpaint' | 'revision'> = {
            key: src.key,
            label: src.label,
            prompt: nextPrompt,
            negativePrompt: src.negativePrompt ?? '',
            enabled: src.enabled,
            naturalLanguage: nextNl,
            interpretation: src.interpretation ?? '',
            designedByAi: Boolean(src.designedByAi || nextPrompt.trim()),
            framing: src.framing ?? '',
            background: allowBackground ? (src.background ?? '') : '',
            width: src.width ?? null,
            height: src.height ?? null,
            detachCharacterDesign: Boolean(src.detachCharacterDesign),
            characterPosition: allowPosition ? (src.characterPosition ?? null) : null,
            basePrompt: src.basePrompt ?? '',
            useCharacterCoords: allowPosition ? src.useCharacterCoords : undefined,
            ...(nextChars ? { characters: nextChars } : {}),
          };
          if (existingIdx !== undefined) {
            const cur = target.presets[existingIdx]!;
            target.presets[existingIdx] = {
              ...baseFields,
              id: cur.id,
              resultAssetId: cur.resultAssetId,
              seed: cur.seed ?? null,
              suppressed: cur.suppressed,
              inpaint: cur.inpaint ?? null,
              revision: cur.revision + 1,
            };
            updated++;
          } else {
            const createdPreset: Preset = {
              ...baseFields,
              id: id(),
              resultAssetId: null,
              seed: null,
              suppressed: false,
              inpaint: null,
              revision: 1,
            };
            existingIdxByKey.set(createdPreset.key, target.presets.length);
            target.presets.push(createdPreset);
            added++;
          }
        }

        if (target.design) {
          target.design = {
            ...target.design,
            sourceSheetHash: sourceSheetHash(target.sheet),
            promptModel: targetSettings.model,
            promptPolicyVersion: 1,
          };
        }
        target.revision++;
        target.updatedAt = timestamp;
        const saved = this.store.put('projects', target);
        return {
          project: saved,
          mode: 'full' as const,
          matched: updated,
          updated,
          added,
          skipped,
          pruned,
          totalPresets: saved.presets.length,
          ...(resolveFolderPoseGuardMode(targetSettings) !== 'off' && target.folderId
            ? { poseGuardNote: '폴더 포즈 중복 금지 모드가 ON입니다. 복제된 프리셋 중 같은 폴더 복장과 포즈를 다르게 바꾸고 싶은 슬롯만 patch_presets로 수정하세요.' }
            : {}),
        };
      };

      if (isSingle) {
        return cloneIntoOne(targetIds[0]!);
      }
      const results = targetIds.map(tid => {
        const one = cloneIntoOne(tid);
        return {
          projectId: one.project.id,
          projectName: one.project.name,
          matched: one.matched,
          updated: one.updated,
          added: one.added,
          skipped: one.skipped,
          pruned: one.pruned,
          totalPresets: one.totalPresets,
          revision: one.project.revision,
          sourceRevision: one.project.revision,
          sourceFingerprint: designSourceFingerprint(one.project),
        };
      });
      return {
        batch: true as const,
        mode: data.mode,
        targetCount: results.length,
        results,
      };
    });
  }
  renamePresets(input: unknown) {
    const data = renamePresetsSchema.parse(input);
    return this.store.transaction(() => {
      const project = this.project(data.projectId);
      const targets: Array<{ preset: Preset; toKey: string; label?: string }> = [];
      const seenIds = new Set<string>();
      for (const item of data.renames) {
        if (!item.presetId && !item.fromKey) throw new StudioError('키를 변경할 프리셋의 presetId 또는 fromKey를 지정하세요.');
        const preset = item.presetId
          ? project.presets.find(p => p.id === item.presetId)
          : project.presets.find(p => p.key === item.fromKey);
        if (!preset) throw new StudioError(`프리셋(${item.presetId ?? item.fromKey})을 찾을 수 없습니다.`, 404);
        if (seenIds.has(preset.id)) throw new StudioError(`같은 프리셋(${preset.key})을 중복 변경할 수 없습니다.`);
        seenIds.add(preset.id);
        targets.push({ preset, toKey: item.toKey, label: item.label });
      }
      this.recordSnapshot(project, 'manual', `프리셋 키 ${targets.length}개 변경 전`);
      for (const { preset, toKey, label } of targets) {
        preset.key = toKey;
        if (label !== undefined) preset.label = label;
        preset.revision++;
      }
      const finalKeys = new Set<string>();
      for (const preset of project.presets) {
        if (finalKeys.has(preset.key)) throw new StudioError(`이미 존재하는 감정 키입니다: ${preset.key}`);
        finalKeys.add(preset.key);
      }
      project.revision++;
      project.updatedAt = now();
      const saved = this.store.put('projects', project);
      return { project: saved, renamed: targets.length };
    });
  }
  setPresetSeed(input: unknown) {
    const { projectId, presetKey, seed } = setPresetSeedSchema.parse(input);
    return this.store.transaction(() => {
      const project = this.project(projectId);
      const preset = project.presets.find(item => item.key === presetKey);
      if (!preset) throw new StudioError('프리셋을 찾을 수 없습니다.', 404);
      preset.seed = seed ?? null;
      preset.revision++;
      project.updatedAt = now();
      this.store.put('projects', project);
      return preset;
    });
  }
  updateStylePromptsByAgent(input: unknown) {
    const data = updateStylePromptsSchema.parse(input);
    if (!this.store.settings.allowAiStyleEdit) {
      throw new StudioError('현재 스튜디오 설정에서 AI 화풍 수정이 잠겨 있습니다. 사용자가 [설정 → 화풍·퀄리티 → AI가 화풍·퀄리티 수정 가능하게 허용] 체크박스를 켠 뒤에만 변경할 수 있습니다.', 403);
    }
    const current = this.store.settings;
    const next = this.saveSettings({
      ...current,
      ...(data.stylePrompt !== undefined ? { stylePrompt: data.stylePrompt } : {}),
      ...(data.qualityPrompt !== undefined ? { qualityPrompt: data.qualityPrompt } : {}),
      ...(data.suffixPrompt !== undefined ? { suffixPrompt: data.suffixPrompt } : {}),
      ...(data.negativePrompt !== undefined ? { negativePrompt: data.negativePrompt } : {}),
      ...(data.addQualityTags !== undefined ? { addQualityTags: data.addQualityTags } : {}),
    });
    let savedPreset: StylePreset | null = null;
    if (data.savePresetName) {
      const { stylePrompt, qualityPrompt, suffixPrompt, negativePrompt, ...generation } = next;
      savedPreset = this.store.put<StylePreset>('styles', {
        id: id(),
        name: data.savePresetName,
        stylePrompt,
        qualityPrompt,
        suffixPrompt,
        negativePrompt,
        generation,
      });
    }
    return { settings: next, savedPreset };
  }
  enqueueAgent(input: unknown) {
    const data = batchSchema.parse(input);
    const projects = data.projectIds ? [...new Set(data.projectIds)].map(projectId => this.project(projectId)) : this.store.list<Project>('projects');
    for (const project of projects) {
      const projectSettings = this.resolveProjectSettings(project);
      const status = designStatus(project, projectSettings.model, data.presetIds);
      if (status === 'missing') throw new StudioError(`${project.name}: 시트를 읽고 캐릭터 디자인과 생성할 프리셋을 설계한 뒤 생성하세요.`);
      if (status === 'outdated') throw new StudioError(`${project.name}: 시트가 바뀌었거나 아직 해석하지 않은 감정·프리셋, 모델·프롬프트 작성 기준 변경이 있습니다. 최신 자료로 디자인을 보완한 뒤 생성하세요.`);
      for (const preset of project.presets.filter(preset => preset.enabled && (!data.presetIds || data.presetIds.includes(preset.id)))) {
        if (!preset.prompt.trim() || (!preset.designedByAi && !preset.interpretation?.trim())) throw new StudioError(`${project.name} · ${preset.label}: 감정 프롬프트를 먼저 설계하세요.`);
      }
    }
    return this.enqueue(data);
  }
  maskPath(maskId: string) {
    if (!UUID_PATTERN.test(maskId)) throw new StudioError('허용되지 않은 마스크 파일 경로입니다.', 400);
    return resolveInsideDir(this.store.masksDir, `${maskId}.png`);
  }
  private async normalizeMaskPng(pngBase64: string): Promise<{ buffer: Buffer; width: number; height: number }> {
    const clean = pngBase64.replace(/^data:image\/[a-z0-9+.-]+;base64,/i, '').trim();
    const inputBuf = Buffer.from(clean, 'base64');
    if (!inputBuf.length || inputBuf.length > 32 * 1024 * 1024) throw new StudioError('마스크 이미지는 32MB 이하의 유효한 파일이어야 합니다.');
    const raw = await sharp(inputBuf, { limitInputPixels: 40_000_000, animated: false })
      .flatten({ background: '#000000' })
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { rgba, hasWhite } = snapMaskToGrid(raw.data, raw.info.width, raw.info.height);
    if (!hasWhite) throw new StudioError('마스크에 수정할 영역을 최소 한 곳 이상 칠해 주세요.');
    const buffer = await sharp(rgba, { raw: { width: raw.info.width, height: raw.info.height, channels: 4 } })
      .png()
      .toBuffer();
    return { buffer, width: raw.info.width, height: raw.info.height };
  }
  async createMask(input: unknown): Promise<InpaintMask> {
    const data = maskSaveSchema.parse(input);
    const { buffer, width, height } = await this.normalizeMaskPng(data.pngBase64);
    const maskId = id();
    const ts = now();
    await writeFile(this.maskPath(maskId), buffer);
    const mask: InpaintMask = {
      id: maskId,
      name: data.name,
      width,
      height,
      url: `/masks-store/${maskId}.png?v=${Date.now()}`,
      previewAssetId: data.previewAssetId ?? null,
      createdAt: ts,
      updatedAt: ts,
    };
    return this.store.put('masks', mask);
  }
  async updateMask(maskId: string, input: unknown): Promise<InpaintMask> {
    const existing = this.store.get<InpaintMask>('masks', maskId);
    if (!existing) throw new StudioError('마스크를 찾을 수 없습니다.', 404);
    const data = maskUpdateSchema.parse(input);
    let width = existing.width;
    let height = existing.height;
    let url = existing.url;
    if (data.pngBase64) {
      const normalized = await this.normalizeMaskPng(data.pngBase64);
      await writeFile(this.maskPath(maskId), normalized.buffer);
      width = normalized.width;
      height = normalized.height;
      url = `/masks-store/${maskId}.png?v=${Date.now()}`;
    }
    const updated: InpaintMask = {
      ...existing,
      name: data.name ?? existing.name,
      width,
      height,
      url,
      previewAssetId: data.previewAssetId !== undefined ? data.previewAssetId : existing.previewAssetId,
      updatedAt: now(),
    };
    return this.store.put('masks', updated);
  }
  deleteMask(maskId: string) {
    return this.store.transaction(() => {
      const existing = this.store.get<InpaintMask>('masks', maskId);
      if (!existing) throw new StudioError('마스크를 찾을 수 없습니다.', 404);
      for (const proj of this.store.list<Project>('projects')) {
        let dirty = false;
        for (const preset of proj.presets) {
          if (preset.inpaint?.maskId === maskId) {
            preset.inpaint = { ...preset.inpaint, enabled: false, maskId: null };
            preset.revision++;
            dirty = true;
          }
        }
        if (dirty) {
          proj.updatedAt = now();
          this.store.put('projects', proj);
        }
      }
      this.store.remove('masks', maskId);
      try { rmSync(this.maskPath(maskId), { force: true }); } catch { /* ignore */ }
      return { ok: true as const };
    });
  }
  applyInpaintBatch(projectId: string, input: unknown) {
    const data = batchInpaintSchema.parse(input);
    return this.store.transaction(() => {
      const p = this.project(projectId);
      const uniqueIds = [...new Set(data.presetIds)];
      const targets = uniqueIds.map(pid => this.preset(p, pid));
      if (data.enabled) {
        if (!data.maskId || !this.store.get<InpaintMask>('masks', data.maskId)) {
          throw new StudioError('적용할 마스크를 먼저 선택하거나 저장해 주세요.');
        }
        const sourceMode = data.sourceMode ?? 'preset';
        if (sourceMode === 'asset' && (!data.sourceAssetId || !this.store.get<Asset>('assets', data.sourceAssetId))) {
          throw new StudioError('공통 원본 이미지를 찾을 수 없습니다.');
        }
      }
      this.recordSnapshot(p, 'manual', data.enabled ? `프리셋 ${targets.length}개 인페인트 마스크 적용 전` : `프리셋 ${targets.length}개 인페인트 마스크 끄기 전`);
      for (const preset of targets) {
        if (!data.enabled) {
          preset.inpaint = preset.inpaint ? { ...preset.inpaint, enabled: false } : null;
        } else {
          const sourceMode = data.sourceMode ?? preset.inpaint?.sourceMode ?? 'preset';
          const nextInpaint: PresetInpaintConfig = {
            enabled: true,
            sourceMode,
            sourceAssetId: sourceMode === 'asset' ? (data.sourceAssetId ?? preset.inpaint?.sourceAssetId ?? null) : null,
            maskId: data.maskId ?? preset.inpaint?.maskId ?? null,
            strength: data.strength ?? preset.inpaint?.strength ?? 0.7,
            preserveOutside: data.preserveOutside ?? preset.inpaint?.preserveOutside ?? true,
            outputMode: data.outputMode ?? preset.inpaint?.outputMode ?? 'full',
            keepFullInHistory: data.keepFullInHistory ?? preset.inpaint?.keepFullInHistory ?? true,
          };
          preset.inpaint = nextInpaint;
        }
        preset.revision++;
      }
      p.updatedAt = now();
      const saved = this.store.put('projects', p);
      return { ok: true as const, updated: targets.length, project: saved };
    });
  }
  enqueue(input: unknown) {
    const data = uiBatchSchema.parse(input);
    const projects = data.projectIds ? [...new Set(data.projectIds)].map(pid => this.project(pid)) : this.store.list<Project>('projects');
    if (!projects.length) throw new StudioError('먼저 캐릭터를 추가하세요.');
    const active = this.store.list<Job>('jobs').filter(j => ['queued','running','waiting'].includes(j.status));
    const candidates: { p: Project; preset: Preset; refs: Reference[]; projectSettings: Settings; inpaint?: JobInpaintConfig; inpaintSize?: { width: number; height: number } }[] = [];
    for (const p of projects) {
      const projectSettings = this.resolveProjectSettings(p);
      if (projectSettings.background === 'transparent' && !projectSettings.model.startsWith('v5')) throw new StudioError(`${p.name}: 투명 생성은 V5에서 지원됩니다. 모델 또는 배경 설정을 바꿔 주세요.`);
      if (projectSettings.model.startsWith('v5') && (projectSettings.guidance>10||projectSettings.sampler==='ddim_v3')) throw new StudioError(`${p.name}: V5는 Guidance 0~10을 사용하며 ddim_v3 샘플러는 지원하지 않습니다. 생성 설정을 수정해 주세요.`);
      const refs = p.references.filter(x => x.enabled);
      if(refs.length>8)throw new StudioError(`${p.name}: 동시에 사용할 수 있는 참고 이미지는 최대 8개입니다.`);
      if (!projectSettings.model.startsWith('v5')) {
        if (refs.some(r => r.mode === 'outfit')) throw new StudioError(`${p.name}: 의상(Outfit) 레퍼런스는 V5에서만 지원됩니다. 모델을 V5로 바꾸거나 참조 유형을 변경하세요.`);
        if (refs.some(r => r.strength > 1)) throw new StudioError(`${p.name}: V4.5에서 참조 강도는 최대 1까지 사용할 수 있습니다. 모델을 V5로 바꾸거나 강도를 1 이하로 낮추세요.`);
      }
      const allowMultiVariantQueue = Boolean(data.force && this.store.settings.lockQueueSettingsOnEnqueue !== false);
      for (const preset of p.presets) {
        if (!preset.enabled || (data.presetIds && !data.presetIds.includes(preset.id))) continue;
        if (!data.force && (preset.resultAssetId || preset.suppressed)) continue;
        if (!allowMultiVariantQueue) {
          if (active.some(j => j.projectId === p.id && j.presetId === preset.id)) continue;
        }
        if (!preset.detachCharacterDesign && !p.characterTags.trim()) throw new StudioError(`${p.name}: 캐릭터 외형 태그가 비어 있습니다. 시트로 디자인을 설계하거나 외형 태그를 직접 작성하세요.`);
        if (!preset.prompt.trim()) throw new StudioError(`${p.name} · ${preset.label}: 감정 프리셋이 아직 비어 있습니다. 캐릭터에 맞는 표정·행동을 설계하거나 직접 작성하세요.`);

        let jobInpaint: JobInpaintConfig | undefined;
        let inpaintSize: { width: number; height: number } | undefined;
        let effectiveRefs = refs;
        if (preset.inpaint?.enabled) {
          if (projectSettings.background === 'transparent' && !modelSupportsTransparentInpaint(projectSettings.model)) {
            throw new StudioError(`${p.name} · ${preset.label}: 투명 배경 인페인팅은 V5 Full 모델에서만 지원합니다.`);
          }
          if (!preset.inpaint.maskId || !this.store.get<InpaintMask>('masks', preset.inpaint.maskId)) {
            throw new StudioError(`${p.name} · ${preset.label}: 인페인트 마스크가 지정되지 않았거나 삭제되었습니다. 마스크를 선택하거나 끄기 버튼을 눌러 주세요.`);
          }
          const sourceAssetId = preset.inpaint.sourceMode === 'asset' ? preset.inpaint.sourceAssetId : preset.resultAssetId;
          const sourceAsset = sourceAssetId ? this.store.get<Asset>('assets', sourceAssetId) : undefined;
          if (!sourceAsset) {
            throw new StudioError(`${p.name} · ${preset.label}: 인페인트 기준 이미지가 없습니다. 먼저 이미지를 생성하거나 ‘공통 원본 이미지’를 지정해 주세요.`);
          }
          jobInpaint = {
            sourceAssetId: sourceAsset.id,
            maskId: preset.inpaint.maskId,
            strength: preset.inpaint.strength,
            preserveOutside: preset.inpaint.preserveOutside,
            outputMode: preset.inpaint.outputMode ?? 'full',
            keepFullInHistory: preset.inpaint.keepFullInHistory ?? true,
          };
          inpaintSize = alignToInpaintSize(sourceAsset.width, sourceAsset.height);
          if (!modelSupportsReferenceWithInpaint(projectSettings.model)) {
            effectiveRefs = [];
          }
        }
        if (allowMultiVariantQueue) {
          const nextW = inpaintSize ? inpaintSize.width : (preset.width ?? projectSettings.width);
          const nextH = inpaintSize ? inpaintSize.height : (preset.height ?? projectSettings.height);
          const nextVariant = computeQueueVariantKey(projectSettings, nextW, nextH);
          if (active.some(j => j.projectId === p.id && j.presetId === preset.id && computeQueueVariantKey(j.settings) === nextVariant)) {
            continue;
          }
        }
        candidates.push({ p, preset, refs: effectiveRefs, projectSettings, inpaint: jobInpaint, inpaintSize });
      }
    }
    if (!candidates.length) return { batchId: null, queued: 0, message: '추가할 작업이 없습니다. 기존 이미지는 직접 재생성할 수 있습니다.' };
    const resolveSettings = (base: Settings, preset: Preset, inpaintSize?: { width: number; height: number }): Settings => ({
      ...base,
      width: inpaintSize ? inpaintSize.width : (preset.width ?? base.width),
      height: inpaintSize ? inpaintSize.height : (preset.height ?? base.height),
    });
    for (const { preset, projectSettings, inpaintSize } of candidates) { const s = resolveSettings(projectSettings, preset, inpaintSize); if (s.width * s.height > 4194304) throw new StudioError(`${preset.label}: 이미지 크기는 최대 4 메가픽셀입니다.`); }
    if (candidates.some(x => !isFreeEligible(resolveSettings(x.projectSettings, x.preset, x.inpaintSize), false) && !x.projectSettings.allowAnlas)) throw new StudioError('현재 해상도·스텝 설정은 Anlas를 사용할 수 있습니다. 무료 조건으로 바꾸거나 설정에서 Anlas 사용을 켜 주세요.');
    if (candidates.some(x => x.refs.length > 0 && !x.projectSettings.allowAnlas) && !data.confirmReferenceAnlas) throw new StudioError('레퍼런스 생성에는 Anlas가 사용됩니다. 확인 후 진행하거나 설정에서 Anlas 사용을 켜 주세요.');
    const batchId = id();
    const allStyles = this.store.list<StylePreset>('styles');
    this.store.transaction(() => { for (const { p, preset, refs, projectSettings, inpaint, inpaintSize } of candidates) {
      if (data.force && preset.suppressed) { preset.suppressed = false; this.store.put('projects',p); }
      const jobSettings: Settings = { ...resolveSettings(projectSettings, preset, inpaintSize), ...(refs.length > 0 && data.confirmReferenceAnlas ? { allowAnlas: true } : {}) };
      const projectStyle = this.resolveProjectStyle(p);
      const styleMeta = resolveStyleSummary(jobSettings, allStyles, { preferredStyleId: projectStyle?.id ?? null, preferredStyleName: projectStyle?.name ?? null });
      this.store.put<Job>('jobs',{ id: id(), batchId, projectId:p.id,presetId:preset.id,projectName:p.name,presetLabel:preset.label,status:'queued',createdAt:now(),projectRevision:p.revision,presetRevision:preset.revision,settings:jobSettings,...composePrompt(jobSettings,p,preset,pid=>this.store.get<Project>('projects',pid)),references:refs.map(r=>({...r})),...(inpaint ? { inpaint } : {}),seed:preset.seed ?? projectSettings.seed ?? randomInt(0,4294967296),stylePresetId:styleMeta.matchedStyleId,styleName:styleMeta.styleName });
    } this.store.paused = false; });
    return { batchId, queued: candidates.length };
  }
  pause() { this.store.paused = true; return { paused: true }; }
  resume() { for (const j of this.store.list<Job>('jobs')) if (j.status === 'waiting') this.store.put('jobs',{...j,status:'queued',error:undefined}); this.nextRun = 0; this.store.paused = false; return { paused: false }; }
  cancelJob(jobId: string) { const j = this.store.get<Job>('jobs',jobId); if (!j) throw new StudioError('작업을 찾을 수 없습니다.',404); if (['completed','cancelled'].includes(j.status)) return j; this.store.put('jobs',{...j,status:'cancelled',completedAt:now()}); if (j.status === 'running') this.abort?.abort(); return this.store.get<Job>('jobs',jobId); }
  deleteJob(jobId: string) {
    const j = this.store.get<Job>('jobs', jobId);
    if (!j) throw new StudioError('작업을 찾을 수 없습니다.', 404);
    if (j.status === 'running') this.abort?.abort();
    this.store.remove('jobs', jobId);
    return { ok: true as const, deleted: 1 };
  }
  clearJobs(options: { scope: 'all' | 'active' | 'history' | 'project' | 'folder'; projectId?: string; folderId?: string | null; activeOnly?: boolean }) {
    return this.store.transaction(() => {
      const allJobs = this.store.list<Job>('jobs');
      const isActive = (j: Job) => ['queued', 'waiting', 'running'].includes(j.status);
      let targets: Job[] = [];
      if (options.scope === 'all') {
        targets = allJobs;
      } else if (options.scope === 'active') {
        targets = allJobs.filter(isActive);
      } else if (options.scope === 'history') {
        targets = allJobs.filter(j => ['completed', 'failed', 'cancelled', 'uncertain'].includes(j.status));
      } else if (options.scope === 'project') {
        if (!options.projectId) throw new StudioError('삭제할 캐릭터 ID를 지정하세요.');
        targets = allJobs.filter(j => j.projectId === options.projectId && (!options.activeOnly || isActive(j)));
      } else if (options.scope === 'folder') {
        const targetFolder = options.folderId ?? null;
        if (targetFolder !== null) this.folder(targetFolder);
        const folderProjectIds = new Set(this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === targetFolder).map(p => p.id));
        targets = allJobs.filter(j => folderProjectIds.has(j.projectId) && (!options.activeOnly || isActive(j)));
      }
      let abortRunning = false;
      for (const job of targets) {
        if (job.status === 'running') abortRunning = true;
        this.store.remove('jobs', job.id);
      }
      if (abortRunning) this.abort?.abort();
      return { ok: true as const, deleted: targets.length };
    });
  }
  private buildJobSnapshot(
    p: Project,
    preset: Preset,
    options: { confirmReferenceAnlas?: boolean; fallbackSeed?: number } = {},
  ) {
    const projectSettings = this.resolveProjectSettings(p);
    if (projectSettings.background === 'transparent' && !projectSettings.model.startsWith('v5')) {
      throw new StudioError(`${p.name}: 투명 생성은 V5에서 지원됩니다. 모델 또는 배경 설정을 바꿔 주세요.`);
    }
    if (projectSettings.model.startsWith('v5') && (projectSettings.guidance > 10 || projectSettings.sampler === 'ddim_v3')) {
      throw new StudioError(`${p.name}: V5는 Guidance 0~10을 사용하며 ddim_v3 샘플러는 지원하지 않습니다. 생성 설정을 수정해 주세요.`);
    }
    const refs = p.references.filter(x => x.enabled);
    if (refs.length > 8) throw new StudioError(`${p.name}: 동시에 사용할 수 있는 참고 이미지는 최대 8개입니다.`);
    if (!projectSettings.model.startsWith('v5')) {
      if (refs.some(r => r.mode === 'outfit')) throw new StudioError(`${p.name}: 의상(Outfit) 레퍼런스는 V5에서만 지원됩니다. 모델을 V5로 바꾸거나 참조 유형을 변경하세요.`);
      if (refs.some(r => r.strength > 1)) throw new StudioError(`${p.name}: V4.5에서 참조 강도는 최대 1까지 사용할 수 있습니다. 모델을 V5로 바꾸거나 강도를 1 이하로 낮추세요.`);
    }
    if (!preset.detachCharacterDesign && !p.characterTags.trim()) {
      throw new StudioError(`${p.name}: 캐릭터 외형 태그가 비어 있습니다. 시트로 디자인을 설계하거나 외형 태그를 직접 작성하세요.`);
    }
    if (!preset.prompt.trim()) {
      throw new StudioError(`${p.name} · ${preset.label}: 감정 프리셋이 아직 비어 있습니다. 캐릭터에 맞는 표정·행동을 설계하거나 직접 작성하세요.`);
    }

    let jobInpaint: JobInpaintConfig | undefined;
    let inpaintSize: { width: number; height: number } | undefined;
    let effectiveRefs = refs;
    if (preset.inpaint?.enabled) {
      if (projectSettings.background === 'transparent' && !modelSupportsTransparentInpaint(projectSettings.model)) {
        throw new StudioError(`${p.name} · ${preset.label}: 투명 배경 인페인팅은 V5 Full 모델에서만 지원합니다.`);
      }
      if (!preset.inpaint.maskId || !this.store.get<InpaintMask>('masks', preset.inpaint.maskId)) {
        throw new StudioError(`${p.name} · ${preset.label}: 인페인트 마스크가 지정되지 않았거나 삭제되었습니다. 마스크를 선택하거나 끄기 버튼을 눌러 주세요.`);
      }
      const sourceAssetId = preset.inpaint.sourceMode === 'asset' ? preset.inpaint.sourceAssetId : preset.resultAssetId;
      const sourceAsset = sourceAssetId ? this.store.get<Asset>('assets', sourceAssetId) : undefined;
      if (!sourceAsset) {
        throw new StudioError(`${p.name} · ${preset.label}: 인페인트 기준 이미지가 없습니다. 먼저 이미지를 생성하거나 ‘공통 원본 이미지’를 지정해 주세요.`);
      }
      jobInpaint = {
        sourceAssetId: sourceAsset.id,
        maskId: preset.inpaint.maskId,
        strength: preset.inpaint.strength,
        preserveOutside: preset.inpaint.preserveOutside,
        outputMode: preset.inpaint.outputMode ?? 'full',
        keepFullInHistory: preset.inpaint.keepFullInHistory ?? true,
      };
      inpaintSize = alignToInpaintSize(sourceAsset.width, sourceAsset.height);
      if (!modelSupportsReferenceWithInpaint(projectSettings.model)) {
        effectiveRefs = [];
      }
    }

    const baseJobSettings: Settings = {
      ...projectSettings,
      width: inpaintSize ? inpaintSize.width : (preset.width ?? projectSettings.width),
      height: inpaintSize ? inpaintSize.height : (preset.height ?? projectSettings.height),
    };
    if (baseJobSettings.width * baseJobSettings.height > 4194304) {
      throw new StudioError(`${preset.label}: 이미지 크기는 최대 4 메가픽셀입니다.`);
    }
    if (!isFreeEligible(baseJobSettings, false) && !baseJobSettings.allowAnlas) {
      throw new StudioError('현재 해상도·스텝 설정은 Anlas를 사용할 수 있습니다. 무료 조건으로 바꾸거나 설정에서 Anlas 사용을 켜 주세요.');
    }
    if (effectiveRefs.length > 0 && !projectSettings.allowAnlas && !options.confirmReferenceAnlas) {
      throw new StudioError('레퍼런스 생성에는 Anlas가 사용됩니다. 확인 후 진행하거나 설정에서 Anlas 사용을 켜 주세요.');
    }

    const jobSettings: Settings = {
      ...baseJobSettings,
      ...(effectiveRefs.length > 0 && options.confirmReferenceAnlas ? { allowAnlas: true } : {}),
    };
    const composed = composePrompt(jobSettings, p, preset, pid => this.store.get<Project>('projects', pid));
    const seed = preset.seed ?? projectSettings.seed ?? options.fallbackSeed ?? randomInt(0, 4294967296);
    const projectStyle = this.resolveProjectStyle(p);
    const styleMeta = resolveStyleSummary(jobSettings, this.store.list<StylePreset>('styles'), {
      preferredStyleId: projectStyle?.id ?? null,
      preferredStyleName: projectStyle?.name ?? null,
    });
    return {
      projectName: p.name,
      presetLabel: preset.label,
      projectRevision: p.revision,
      presetRevision: preset.revision,
      settings: jobSettings,
      prompt: composed.prompt,
      negativePrompt: composed.negativePrompt,
      basePrompt: composed.basePrompt,
      baseNegativePrompt: composed.baseNegativePrompt,
      characterPrompts: composed.characterPrompts,
      useCoords: composed.useCoords,
      references: effectiveRefs.map(r => ({ ...r })),
      inpaint: jobInpaint,
      seed,
      stylePresetId: styleMeta.matchedStyleId,
      styleName: styleMeta.styleName,
    };
  }
  refreshQueue(input?: unknown) {
    const parsed = refreshQueueSchema.parse(input ?? {});
    const scope = parsed.scope
      ?? (parsed.jobId ? 'job'
        : (parsed.projectId || parsed.projectIds?.length) ? 'project'
        : parsed.folderId !== undefined ? 'folder'
        : 'all');

    return this.store.transaction(() => {
      const allJobs = this.store.list<Job>('jobs');
      const isPending = (j: Job) => j.status === 'queued' || j.status === 'waiting';
      let targets: Job[] = [];

      if (scope === 'job') {
        if (!parsed.jobId) throw new StudioError('갱신할 작업 ID를 지정하세요.');
        const found = allJobs.find(j => j.id === parsed.jobId);
        if (!found) throw new StudioError('작업을 찾을 수 없습니다.', 404);
        if (found.status === 'running') {
          return {
            ok: true as const,
            scope,
            totalChecked: 1,
            updated: 0,
            unchanged: 1,
            cancelled: 0,
            skipped: [{ jobId: found.id, projectId: found.projectId, projectName: found.projectName, presetLabel: found.presetLabel, reason: '현재 생성 중인 작업은 갱신할 수 없습니다.' }],
            paused: this.store.paused,
            refreshedJobIds: [] as string[],
          };
        }
        if (!isPending(found)) throw new StudioError('대기 중(queued/waiting)인 작업만 갱신할 수 있습니다.');
        targets = [found];
      } else if (scope === 'project') {
        const pidSet = new Set<string>([...(parsed.projectIds ?? []), ...(parsed.projectId ? [parsed.projectId] : [])]);
        if (!pidSet.size) throw new StudioError('갱신할 캐릭터 ID를 지정하세요.');
        for (const pid of pidSet) this.project(pid);
        targets = allJobs.filter(j => isPending(j) && pidSet.has(j.projectId));
      } else if (scope === 'folder') {
        const targetFolder = parsed.folderId ?? null;
        if (targetFolder !== null) this.folder(targetFolder);
        const folderProjectIds = new Set(
          this.store.list<Project>('projects')
            .filter(p => (p.folderId ?? null) === targetFolder)
            .map(p => p.id),
        );
        targets = allJobs.filter(j => isPending(j) && folderProjectIds.has(j.projectId));
      } else {
        targets = allJobs.filter(isPending);
      }

      let updated = 0;
      let unchanged = 0;
      let cancelled = 0;
      const skipped: Array<{ jobId: string; projectId: string; projectName: string; presetLabel: string; reason: string }> = [];
      const refreshedJobIds: string[] = [];

      const jobCompareKey = (j: Job) => JSON.stringify({
        projectName: j.projectName,
        presetLabel: j.presetLabel,
        projectRevision: j.projectRevision,
        presetRevision: j.presetRevision,
        settings: j.settings,
        prompt: j.prompt,
        negativePrompt: j.negativePrompt,
        basePrompt: j.basePrompt ?? null,
        baseNegativePrompt: j.baseNegativePrompt ?? null,
        characterPrompts: j.characterPrompts ?? null,
        useCoords: j.useCoords ?? null,
        references: j.references,
        inpaint: j.inpaint ?? null,
        seed: j.seed,
      });

      for (const job of targets) {
        const project = this.store.get<Project>('projects', job.projectId);
        const preset = project?.presets.find(pr => pr.id === job.presetId);
        if (!project || !preset || !preset.enabled || preset.suppressed) {
          this.store.put<Job>('jobs', {
            ...job,
            status: 'cancelled',
            completedAt: now(),
            error: '대기열 갱신 시 삭제되었거나 비활성화된 프리셋이어서 취소되었습니다.',
          });
          cancelled++;
          continue;
        }

        let snapshot: ReturnType<Studio['buildJobSnapshot']>;
        try {
          snapshot = this.buildJobSnapshot(project, preset, {
            confirmReferenceAnlas: job.references.length > 0 && job.settings.allowAnlas,
            fallbackSeed: job.seed,
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : '갱신 조건 검증 실패';
          if (scope === 'job') throw err;
          skipped.push({
            jobId: job.id,
            projectId: job.projectId,
            projectName: project.name,
            presetLabel: preset.label,
            reason,
          });
          continue;
        }

        const nextJob: Job = {
          id: job.id,
          batchId: job.batchId,
          projectId: job.projectId,
          presetId: job.presetId,
          projectName: snapshot.projectName,
          presetLabel: snapshot.presetLabel,
          status: job.status,
          ...(job.priority !== undefined ? { priority: job.priority } : {}),
          ...(job.status === 'waiting' && job.error ? { error: job.error } : {}),
          createdAt: job.createdAt,
          projectRevision: snapshot.projectRevision,
          presetRevision: snapshot.presetRevision,
          settings: snapshot.settings,
          prompt: snapshot.prompt,
          negativePrompt: snapshot.negativePrompt,
          ...(snapshot.basePrompt !== undefined ? { basePrompt: snapshot.basePrompt } : {}),
          ...(snapshot.baseNegativePrompt !== undefined ? { baseNegativePrompt: snapshot.baseNegativePrompt } : {}),
          ...(snapshot.characterPrompts !== undefined ? { characterPrompts: snapshot.characterPrompts } : {}),
          ...(snapshot.useCoords !== undefined ? { useCoords: snapshot.useCoords } : {}),
          references: snapshot.references,
          ...(snapshot.inpaint !== undefined ? { inpaint: snapshot.inpaint } : {}),
          seed: snapshot.seed,
          stylePresetId: snapshot.stylePresetId,
          styleName: snapshot.styleName,
        };

        if (jobCompareKey(job) !== jobCompareKey(nextJob)) {
          this.store.put<Job>('jobs', nextJob);
          updated++;
          refreshedJobIds.push(job.id);
        } else {
          unchanged++;
        }
      }

      return {
        ok: true as const,
        scope,
        totalChecked: targets.length,
        updated,
        unchanged,
        cancelled,
        skipped,
        paused: this.store.paused,
        refreshedJobIds: refreshedJobIds.slice(0, 100),
      };
    });
  }
  prioritizeJobs(options: { scope: 'job' | 'project'; jobId?: string; projectId?: string }) {
    return this.store.transaction(() => {
      const allJobs = this.store.list<Job>('jobs');
      const promotable = allJobs.filter(j => j.status === 'queued' || j.status === 'waiting');
      const maxPriority = promotable.reduce((max, j) => Math.max(max, j.priority ?? 0), 0);
      const nextPriority = maxPriority + 1;

      if (options.scope === 'job') {
        if (!options.jobId) throw new StudioError('우선순위를 올릴 작업 ID를 지정하세요.');
        const target = allJobs.find(j => j.id === options.jobId);
        if (!target) throw new StudioError('작업을 찾을 수 없습니다.', 404);
        if (target.status === 'running') return { ok: true as const, updated: 0, priority: target.priority ?? 0 };
        if (target.status !== 'queued' && target.status !== 'waiting') {
          throw new StudioError('대기 중인 작업만 1순위로 올릴 수 있습니다.');
        }
        this.store.put('jobs', { ...target, priority: nextPriority });
        return { ok: true as const, updated: 1, priority: nextPriority };
      }

      if (!options.projectId) throw new StudioError('우선순위를 올릴 캐릭터 ID를 지정하세요.');
      const targets = promotable.filter(j => j.projectId === options.projectId);
      if (!targets.length) return { ok: true as const, updated: 0, priority: maxPriority };
      for (const target of targets) {
        this.store.put('jobs', { ...target, priority: nextPriority });
      }
      return { ok: true as const, updated: targets.length, priority: nextPriority };
    });
  }
  private pruneOldFinishedJobs(maxFinished = 150) {
    const finished = this.store.list<Job>('jobs').filter(j => j.status === 'completed' || j.status === 'cancelled');
    if (finished.length <= maxFinished) return;
    const excess = finished.slice(0, finished.length - maxFinished);
    for (const j of excess) this.store.remove('jobs', j.id);
  }
  retryJob(jobId: string) { const j = this.store.get<Job>('jobs',jobId); if (!j) throw new StudioError('작업을 찾을 수 없습니다.',404); if (['running','queued','waiting'].includes(j.status)) throw new StudioError('이미 대기 중이거나 실행 중입니다.'); return this.enqueue({projectIds:[j.projectId],presetIds:[j.presetId],force:true,confirmReferenceAnlas:j.references.length>0}); }
  async checkAccount(accountId: string) {
    try { const s = await this.subscription(this.store.token(accountId)); this.store.updateAccount(accountId,{active:s.active,tier:s.tier,quota:s.quota,unavailable:s.unavailable,anlas:s.anlas,status:!s.active ? 'invalid' : s.unavailable ? 'exhausted' : 'ready',checkedAt:now(),error:undefined}); }
    catch (e) { this.store.updateAccount(accountId,{status:e instanceof NovelAIError && e.kind === 'auth' ? 'invalid' : 'error',checkedAt:now(),error:e instanceof Error ? e.message : '사용량 조회 실패'}); }
    return this.store.accounts().find(x=>x.id===accountId)!;
  }
  private async chooseAccount(job: Job): Promise<Account | null> {
    const current = this.store.meta<string>('activeAccountId');
    const enabled = this.store.accounts().filter(a=>a.enabled).sort((a,b) => a.id===current ? -1 : b.id===current ? 1 : a.priority-b.priority);
    const candidates = job.settings.autoSwitchAccounts ? enabled : enabled.filter(a=>a.id===current).slice(0,1);
    for (let account of candidates) {
      account = await this.checkAccount(account.id);
      if (account.status === 'error') throw new StudioError(`${account.name}: 할당량을 확인하지 못했습니다. 계정 상태를 확인한 뒤 재개하세요.`);
      if (!account.active || account.tier !== 3 || account.status === 'invalid') continue;
      if (job.settings.model.startsWith('v5') && !job.settings.allowAnlas) {
        if (account.quota === null) throw new StudioError(`${account.name}: V5 잔량을 확인하지 못했습니다.`);
        if (account.unavailable || account.quota < Math.max(1,job.settings.minQuotaPercent)) continue;
      }
      this.store.setMeta('activeAccountId',account.id); return account;
    }
    return null;
  }
  async tick() {
    if (this.closed || this.busy || this.store.paused || Date.now() < this.nextRun) return;
    const queuedJobs = this.store.list<Job>('jobs').filter(j => j.status === 'queued');
    queuedJobs.sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
    const job = queuedJobs[0]; if (!job) return;
    this.busy=true;
    try {
      const project = this.store.get<Project>('projects',job.projectId), preset = project?.presets.find(p=>p.id===job.presetId);
      if (!project || !preset || !preset.enabled || preset.suppressed) { this.store.put('jobs',{...job,status:'cancelled',completedAt:now()}); return; }
      // Each queued request keeps its start-of-batch settings; manual changes are never silently overwritten.
      if (project.revision!==job.projectRevision || preset.revision!==job.presetRevision) { this.store.put('jobs',{...job,status:'failed',error:'예약 후 설정이 수정되었습니다. 최신 설정으로 직접 재생성하세요.',completedAt:now()}); return; }
      const account = await this.chooseAccount(job);
      if (this.store.get<Job>('jobs',job.id)?.status !== 'queued') return;
      if (!account) { this.store.put('jobs',{...job,status:'waiting',error:'사용 가능한 Opus 계정 또는 할당량이 없습니다. 계정을 확인한 뒤 재개하세요.'}); this.store.paused=true; return; }
      const refs = await Promise.all(job.references.map(async r=>({data:await readFile(this.assetPath(r.assetId)),strength:r.strength,fidelity:r.fidelity,mode:r.mode,preferSameOutfit:r.preferSameOutfit})));
      const inpaintPayload = job.inpaint
        ? {
            image: await readFile(this.assetPath(job.inpaint.sourceAssetId)),
            mask: await readFile(this.maskPath(job.inpaint.maskId)),
            strength: job.inpaint.strength,
            addOriginalImage: job.inpaint.preserveOutside,
          }
        : undefined;
      if (this.store.paused || this.store.get<Job>('jobs',job.id)?.status !== 'queued') return;
      this.abort=new AbortController();
      this.store.put('jobs',{...job,status:'running',startedAt:now(),accountId:account.id});
      const result=await this.generate({token:this.store.token(account.id),settings:job.settings,prompt:job.prompt,negativePrompt:job.negativePrompt,basePrompt:job.basePrompt,baseNegativePrompt:job.baseNegativePrompt,characterPrompts:job.characterPrompts,useCoords:job.useCoords,seed:job.seed,references:refs,inpaint:inpaintPayload,signal:this.abort.signal});
      const afterGen = this.store.get<Job>('jobs',job.id);
      if (this.closed || !afterGen || afterGen.status==='cancelled') return;
      const latest = this.store.get<Project>('projects',job.projectId), latestPreset=latest?.presets.find(x=>x.id===job.presetId);
      if (!latest || !latestPreset) return;
      const effectiveProjectRev = afterGen.projectRevision;
      const stale=latest.revision!==effectiveProjectRev || latestPreset.revision!==job.presetRevision || latestPreset.suppressed;
      const genMeta = {
        prompt: job.prompt,
        negativePrompt: job.negativePrompt,
        seed: job.seed,
        settings: job.settings,
        accountId: account.id,
        ...(job.stylePresetId !== undefined ? { stylePresetId: job.stylePresetId } : {}),
        ...(job.styleName !== undefined ? { styleName: job.styleName } : {}),
      };
      const guard = { projectRevision: effectiveProjectRev, presetRevision: job.presetRevision, jobId: job.id };
      const outputMode = job.inpaint?.outputMode ?? 'full';
      let primaryBuffer = result.buffer;
      if (job.inpaint && inpaintPayload && outputMode !== 'full') {
        primaryBuffer = await applyInpaintOutputMask(result.buffer, inpaintPayload.mask, outputMode);
        const midCheck = this.store.get<Job>('jobs', job.id);
        if (this.closed || !midCheck || midCheck.status === 'cancelled') return;
        if (job.inpaint.keepFullInHistory !== false) {
          await this.saveAsset(job.projectId, job.presetId, result.buffer, 'generated', `${job.presetLabel} (전체합성).png`, false, genMeta, stale, guard);
        }
      }
      const asset=await this.saveAsset(job.projectId,job.presetId,primaryBuffer,'generated',`${job.presetLabel}.png`,!stale,genMeta,stale,guard);
      const afterSave = this.store.get<Job>('jobs',job.id);
      if(!afterSave || afterSave.status==='cancelled')return;
      this.store.put('jobs',{...afterSave,status:'completed',assetId:asset.id,completedAt:now(),...(asset.stale?{error:'생성 중 수동 수정이 있어 이전 결과를 기록에만 보관했습니다.'}:{})});
      this.pruneOldFinishedJobs();
    } catch(e) {
      const currentJob = this.store.get<Job>('jobs',job.id);
      if (!this.closed && currentJob && currentJob.status!=='cancelled') {
        const kind=e instanceof NovelAIError?e.kind:'invalid';
        let status: Job['status'] = kind==='uncertain'?'uncertain':kind==='rate_limit'||kind==='quota'||kind==='server'||e instanceof StudioError?'waiting':'failed';
        this.store.put('jobs',{...currentJob,status,error:e instanceof Error?e.message:'생성에 실패했습니다.',completedAt:status==='waiting'?undefined:now()});
        // Definite quota failures may rotate on the next dispatch; unknown outcomes never auto-retry.
        if (kind==='quota' && job.settings.autoSwitchAccounts) {
          const activeId=this.store.meta<string>('activeAccountId'); if(activeId)this.store.updateAccount(activeId,{unavailable:true,status:'exhausted',quota:0});
          const next=this.store.accounts().filter(a=>a.enabled&&a.id!==activeId&&a.status!=='invalid'&&a.status!=='exhausted').sort((a,b)=>a.priority-b.priority)[0];
          if(next){this.store.setMeta('activeAccountId',next.id);this.store.put('jobs',{...this.store.get<Job>('jobs',job.id)!,status:'queued'});}else this.store.paused=true;
        } else if (['waiting','uncertain'].includes(status)) this.store.paused=true;
      }
    } finally { this.abort=undefined; this.busy=false; this.nextRun=Date.now()+job.settings.delayMs; }
  }
  assetPath(assetId: string) {
    const a=this.store.get<Asset>('assets',assetId);
    if(!a)throw new StudioError('이미지를 찾을 수 없습니다.',404);
    const ext=path.extname(a.url).toLowerCase();
    if(!UUID_PATTERN.test(a.id)||!ALLOWED_IMAGE_EXTENSIONS.has(ext))throw new StudioError('허용되지 않은 이미지 파일 경로입니다.',400);
    return resolveInsideDir(this.store.assetsDir,`${a.id}${ext}`);
  }
  async saveAsset(projectId:string,presetId:string|null,buffer:Buffer,kind:Asset['kind'],filename:string,attach=true,generation?:Asset['generation'],stale=false,guard?:{projectRevision:number;presetRevision:number;jobId:string}):Promise<Asset> {
    const p=this.project(projectId); if(presetId)this.preset(p,presetId);
    const meta=await sharp(buffer,{limitInputPixels:40000000}).metadata();
    if(!['png','webp','jpeg'].includes(meta.format??'')||!meta.width||!meta.height||meta.width*meta.height>40000000)throw new StudioError('PNG, WebP, JPEG 이미지만 사용할 수 있습니다.');
    const assetId=id(),ext=meta.format==='jpeg'?'.jpg':'.'+meta.format;
    const safeFilename=(filename.replaceAll('\\','/').replace(/[\x00-\x1f]/gu,'').split('/').pop()||'').slice(0,255)||`image${ext}`;
    const diskPath=resolveInsideDir(this.store.assetsDir,assetId+ext);
    const a:Asset={id:assetId,projectId,presetId,filename:safeFilename,mime:`image/${meta.format}`,width:meta.width,height:meta.height,size:buffer.length,createdAt:now(),kind,url:`/assets-store/${assetId}${ext}`,generation,stale};
    await writeFile(diskPath,buffer,{flag:'wx'});
    try{this.store.transaction(()=>{
      const current=this.project(projectId),preset=presetId?current.presets.find(x=>x.id===presetId):undefined;
      if(guard&&(!preset||preset.suppressed||current.revision!==guard.projectRevision||preset.revision!==guard.presetRevision||this.store.get<Job>('jobs',guard.jobId)?.status!=='running')){a.stale=true;attach=false;}
      this.store.put('assets',a);
      if(attach&&preset){preset.resultAssetId=a.id;preset.suppressed=false;if(kind!=='generated')preset.revision++;current.updatedAt=now();this.store.put('projects',current);}
    });}catch(error){await unlink(diskPath).catch(()=>{});throw error;}return a;
  }
  selectAsset(assetId:string) {const a=this.store.get<Asset>('assets',assetId);if(!a||!a.presetId)throw new StudioError('감정 프리셋에 속한 이미지가 아닙니다.');const p=this.project(a.projectId),preset=this.preset(p,a.presetId);preset.resultAssetId=a.id;preset.suppressed=false;preset.revision++;this.store.put('projects',p);return a;}
  async deleteAsset(assetId:string) {
    const a=this.store.get<Asset>('assets',assetId);if(!a)throw new StudioError('이미지를 찾을 수 없습니다.',404);const file=this.assetPath(assetId);
    for(const proj of this.store.list<Project>('projects')){
      let dirty=false;
      for(const preset of proj.presets){
        if(preset.resultAssetId===assetId){preset.resultAssetId=null;preset.suppressed=true;preset.revision++;dirty=true;for(const j of this.store.list<Job>('jobs'))if(j.presetId===preset.id&&['queued','running','waiting'].includes(j.status))this.cancelJob(j.id);}
        if(preset.inpaint?.sourceAssetId===assetId){preset.inpaint={...preset.inpaint,enabled:false,sourceAssetId:null};preset.revision++;dirty=true;}
      }
      if(proj.references.some(r=>r.assetId===assetId)){proj.references=proj.references.filter(r=>r.assetId!==assetId);dirty=true;}
      if(dirty)this.store.put('projects',proj);
    }
    this.store.remove('assets',assetId);await unlink(file).catch(()=>{});
  }
  async deleteAssets(assetIds: readonly string[]) {
    if (!Array.isArray(assetIds) || assetIds.length < 1 || assetIds.length > 1000 || assetIds.some(assetId => typeof assetId !== 'string' || !assetId.trim() || assetId.length > 160)) throw new StudioError('삭제할 이미지 ID를 1~1000개 지정하세요.');
    const unique = [...new Set(assetIds)];
    // Validate the entire selection before any image, selected result, or queued job is changed.
    for (const assetId of unique) if (!this.store.get<Asset>('assets',assetId)) throw new StudioError('이미지를 찾을 수 없습니다. 선택을 새로고침한 뒤 다시 시도하세요.',404);
    for (const assetId of unique) await this.deleteAsset(assetId);
    return { deleted: unique, count: unique.length };
  }
  async clearProjectImages(projectId: string) {
    const p = this.project(projectId);
    const inpaintBaseIds = new Set<string>();
    for (const proj of this.store.list<Project>('projects')) {
      for (const preset of proj.presets) {
        if (preset.inpaint?.sourceAssetId) inpaintBaseIds.add(preset.inpaint.sourceAssetId);
      }
    }
    const targets = this.store.list<Asset>('assets').filter(a => a.projectId === projectId && a.kind !== 'reference' && !inpaintBaseIds.has(a.id));
    const targetIds = new Set(targets.map(a => a.id));
    let changed = false;
    for (const preset of p.presets) {
      if (preset.resultAssetId || preset.suppressed) {
        if (preset.resultAssetId && !targetIds.has(preset.resultAssetId) && this.store.get<Asset>('assets', preset.resultAssetId)?.kind === 'reference') continue;
        preset.resultAssetId = null;
        preset.suppressed = false;
        preset.revision++;
        changed = true;
      }
      for (const j of this.store.list<Job>('jobs')) {
        if (j.projectId === projectId && j.presetId === preset.id && ['queued', 'running', 'waiting'].includes(j.status)) {
          this.cancelJob(j.id);
        }
      }
    }
    if (changed) {
      p.updatedAt = now();
      this.store.put('projects', p);
    }
    for (const asset of targets) {
      const file = this.assetPath(asset.id);
      this.store.remove('assets', asset.id);
      await unlink(file).catch(() => {});
    }
    return { ok: true as const, count: targets.length };
  }
  private sanitizeBackupSegment(raw: string, fallback: string) {
    let safe = (raw || fallback).replace(/[<>:"/\\|?*\x00-\x1f]/gu, '_').replace(/[. ]+$/u, '').trim();
    if (!safe || safe === '.' || safe === '..') safe = fallback;
    if (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(safe)) safe = `_${safe}`;
    while (Buffer.byteLength(safe, 'utf8') > 100) safe = [...safe].slice(0, -1).join('');
    return safe || fallback;
  }
  private restoreBackupDesign(raw: unknown, sheet: string): CharacterDesign | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
    const obj = raw as Record<string, unknown>;
    if (!obj.identity || typeof obj.identity !== 'object' || Array.isArray(obj.identity)) return undefined;
    try {
      const normalized = normalizeCharacterDesignInput({
        concept: typeof obj.concept === 'string' ? obj.concept : '',
        ...(typeof obj.naturalLanguage === 'string' ? { naturalLanguage: obj.naturalLanguage } : {}),
        sourceFacts: Array.isArray(obj.sourceFacts) ? obj.sourceFacts.filter((v): v is string => typeof v === 'string') : [],
        inferences: Array.isArray(obj.inferences)
          ? obj.inferences
              .filter((v): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v))
              .map(v => ({ decision: typeof v.decision === 'string' ? v.decision : '', reason: typeof v.reason === 'string' ? v.reason : '' }))
          : [],
        identity: obj.identity as Record<string, { description?: string; tags: string }>,
        personality: obj.personality && typeof obj.personality === 'object' && !Array.isArray(obj.personality)
          ? obj.personality as { disposition?: string; socialBehavior?: string; emotionalTension?: string; expressionHabits?: string[] }
          : undefined,
      });
      return {
        ...normalized,
        version: 1,
        sourceSheetHash: typeof obj.sourceSheetHash === 'string' && obj.sourceSheetHash ? obj.sourceSheetHash : sourceSheetHash(sheet),
        createdAt: typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : now(),
        ...(typeof obj.promptModel === 'string' && ['v4.5-full', 'v4.5-curated', 'v5-full', 'v5-curated'].includes(obj.promptModel)
          ? { promptModel: obj.promptModel as CharacterDesign['promptModel'] }
          : {}),
        ...(obj.promptPolicyVersion === 1 ? { promptPolicyVersion: 1 as const } : {}),
      };
    } catch {
      return undefined;
    }
  }
  private sanitizeBackupReferenceMeta(raw: unknown): Omit<Reference, 'assetId'> {
    const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    const mode = obj && typeof obj.mode === 'string' && ['character', 'style', 'character&style', 'outfit'].includes(obj.mode)
      ? (obj.mode as Reference['mode'])
      : 'character';
    const strength = obj && typeof obj.strength === 'number' && Number.isFinite(obj.strength)
      ? Math.min(5, Math.max(0, obj.strength))
      : 0.6;
    const fidelity = obj && typeof obj.fidelity === 'number' && Number.isFinite(obj.fidelity)
      ? Math.min(1, Math.max(0, obj.fidelity))
      : 0.6;
    const enabled = obj && typeof obj.enabled === 'boolean' ? obj.enabled : false;
    const preferSameOutfit = obj && typeof obj.preferSameOutfit === 'boolean' ? obj.preferSameOutfit : undefined;
    return {
      enabled,
      strength,
      fidelity,
      mode,
      ...(preferSameOutfit !== undefined ? { preferSameOutfit } : {}),
    };
  }
  private sanitizeBackupStylePreset(raw: unknown, source: string): Omit<StylePreset, 'id'> | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.name !== 'string' || !obj.name.trim() || typeof obj.stylePrompt !== 'string') return null;
    const genSchema = settingsSchema.omit({ stylePrompt: true, qualityPrompt: true, suffixPrompt: true, negativePrompt: true }).partial();
    const parsedGen = obj.generation && typeof obj.generation === 'object' && !Array.isArray(obj.generation)
      ? genSchema.safeParse(obj.generation)
      : null;
    return {
      name: obj.name.trim().slice(0, 160),
      stylePrompt: obj.stylePrompt,
      qualityPrompt: typeof obj.qualityPrompt === 'string' ? obj.qualityPrompt : '',
      suffixPrompt: typeof obj.suffixPrompt === 'string' ? obj.suffixPrompt : '',
      negativePrompt: typeof obj.negativePrompt === 'string' ? obj.negativePrompt : '',
      ...(parsedGen?.success ? { generation: parsedGen.data } : {}),
      source,
    };
  }
  private sanitizeBackupPreset(
    raw: Record<string, unknown>,
    index: number,
    usedKeys: Set<string>,
    keyMap: Map<string, string>,
    warnings: string[],
    projectName: string,
    companionIdMap: Map<string, string>,
  ): { preset: Preset; pendingLinks: Array<{ slotId: string; oldLinkedProjectId: string }>; hadInpaint: boolean } {
    const original = typeof raw.key === 'string' && raw.key.trim() ? raw.key.trim() : `scene_${String(index + 1).padStart(3, '0')}`;
    let key = /^[a-z][a-z0-9_\-]{0,79}$/.test(original)
      ? original
      : EMOTIONS.find(([, label]) => label === original)?.[0] ?? `scene_${String(index + 1).padStart(3, '0')}`;
    const baseKey = key;
    let suffix = 2;
    while (usedKeys.has(key)) key = `${baseKey.slice(0, 72)}_${suffix++}`;
    usedKeys.add(key);
    if (!keyMap.has(original)) keyMap.set(original, key);
    if (key !== original) warnings.push(`${projectName}: 감정 키 “${original}”을 “${key}”로 가져왔습니다.`);
    const label = (typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : key).slice(0, 160);
    const dimOrNull = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 64 && v <= 4096 && v % 64 === 0 ? v : null;
    const seedOrNull = (v: unknown) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 4294967295 ? v : null;
    const posRaw = raw.characterPosition && typeof raw.characterPosition === 'object' && !Array.isArray(raw.characterPosition)
      ? raw.characterPosition as Record<string, unknown>
      : null;
    const characterPosition = posRaw && typeof posRaw.x === 'number' && typeof posRaw.y === 'number'
      && posRaw.x >= 0 && posRaw.x <= 1 && posRaw.y >= 0 && posRaw.y <= 1
      ? { x: posRaw.x, y: posRaw.y }
      : (raw.characterPosition === null ? null : undefined);

    const pendingLinks: Array<{ slotId: string; oldLinkedProjectId: string }> = [];
    let characters: PresetCharacterSlot[] | undefined;
    if (Array.isArray(raw.characters) && raw.characters.length) {
      characters = [];
      for (const entry of raw.characters.slice(0, 10)) {
        const parsed = presetCharacterSlotSchema.safeParse(entry);
        if (!parsed.success) continue;
        const slotId = id();
        const mappedComp = parsed.data.companionId ? (companionIdMap.get(parsed.data.companionId) ?? null) : (parsed.data.companionId ?? undefined);
        if (parsed.data.linkedProjectId) pendingLinks.push({ slotId, oldLinkedProjectId: parsed.data.linkedProjectId });
        characters.push({
          id: slotId,
          ...(mappedComp !== undefined ? { companionId: mappedComp } : {}),
          ...(parsed.data.linkedProjectId !== undefined ? { linkedProjectId: null } : {}),
          ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
          ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
          prompt: parsed.data.prompt,
          ...(parsed.data.naturalLanguage !== undefined ? { naturalLanguage: parsed.data.naturalLanguage } : {}),
          ...(parsed.data.negativePrompt !== undefined ? { negativePrompt: parsed.data.negativePrompt } : {}),
          ...(parsed.data.position !== undefined ? { position: parsed.data.position } : {}),
        });
      }
    }
    const hadInpaint = Boolean(raw.inpaint && typeof raw.inpaint === 'object' && (raw.inpaint as Record<string, unknown>).enabled);
    const preset: Preset = {
      ...makePreset(key, label, typeof raw.prompt === 'string' ? raw.prompt.slice(0, 20000) : ''),
      negativePrompt: typeof raw.negativePrompt === 'string' ? raw.negativePrompt.slice(0, 20000) : '',
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : true,
      ...(typeof raw.framing === 'string' ? { framing: raw.framing.slice(0, 20000) } : {}),
      ...(typeof raw.background === 'string' ? { background: raw.background.slice(0, 20000) } : {}),
      ...(raw.width !== undefined ? { width: dimOrNull(raw.width) } : {}),
      ...(raw.height !== undefined ? { height: dimOrNull(raw.height) } : {}),
      ...(raw.seed !== undefined ? { seed: seedOrNull(raw.seed) } : {}),
      ...(typeof raw.naturalLanguage === 'string' ? { naturalLanguage: raw.naturalLanguage.slice(0, 20000) } : {}),
      ...(typeof raw.interpretation === 'string' ? { interpretation: raw.interpretation.slice(0, 20000) } : {}),
      ...(typeof raw.designedByAi === 'boolean' ? { designedByAi: raw.designedByAi } : {}),
      ...(typeof raw.detachCharacterDesign === 'boolean' ? { detachCharacterDesign: raw.detachCharacterDesign } : {}),
      ...(characterPosition !== undefined ? { characterPosition } : {}),
      ...(typeof raw.basePrompt === 'string' ? { basePrompt: raw.basePrompt.slice(0, 20000) } : {}),
      ...(typeof raw.useCharacterCoords === 'boolean' ? { useCharacterCoords: raw.useCharacterCoords } : {}),
      ...(characters?.length ? { characters } : {}),
      inpaint: null,
    };
    return { preset, pendingLinks, hadInpaint };
  }
  async importFile(filename:string,buffer:Buffer,folderId?:string|null) {
    const destination = folderIdSchema.parse(folderId ?? null);
    if(destination)this.folder(destination);
    const result=await parseImport(filename,buffer),projects:Project[]=[],styles:StylePreset[]=[];
    // SDStudio scene names are free text; our export keys are stable ASCII identifiers.
    // Validate the entire metadata payload before creating any project.
    const prepared=result.projects.map(spec=>{
      const data=projectCreateSchema.parse({
        name:spec.name,
        exportName:spec.exportName||spec.name,
        folderId:destination,
        sheet:spec.sheet,
        characterTags:spec.characterTags??'',
        characterNaturalLanguage:spec.characterNaturalLanguage??'',
        negativeTags:spec.negativeTags??'',
      });
      const keyMap=new Map<string,string>(),used=new Set<string>(),companionIdMap=new Map<string,string>();
      const pendingCompLinks: Array<{ companionId: string; oldLinkedProjectId: string }> = [];
      let companions: CompanionCharacter[] | undefined;
      if (spec.isNyoruBackup && Array.isArray(spec.companionCharacters) && spec.companionCharacters.length) {
        companions = [];
        for (const rawComp of spec.companionCharacters.slice(0, 5)) {
          const parsed = companionCharacterSchema.safeParse(rawComp);
          if (!parsed.success) continue;
          const newId = id();
          if (parsed.data.id) companionIdMap.set(parsed.data.id, newId);
          if (parsed.data.linkedProjectId) pendingCompLinks.push({ companionId: newId, oldLinkedProjectId: parsed.data.linkedProjectId });
          companions.push({
            id: newId,
            name: parsed.data.name,
            ...(parsed.data.linkedProjectId !== undefined ? { linkedProjectId: null } : {}),
            ...(parsed.data.characterTags !== undefined ? { characterTags: parsed.data.characterTags } : {}),
            ...(parsed.data.characterNaturalLanguage !== undefined ? { characterNaturalLanguage: parsed.data.characterNaturalLanguage } : {}),
            ...(parsed.data.negativeTags !== undefined ? { negativeTags: parsed.data.negativeTags } : {}),
          });
        }
      }
      const pendingSlotLinks: Array<{ presetId: string; slotId: string; oldLinkedProjectId: string }> = [];
      const presets = spec.isNyoruBackup
        ? (spec.presets ?? []).map((item, index) => {
            const { preset, pendingLinks } = this.sanitizeBackupPreset(item as unknown as Record<string, unknown>, index, used, keyMap, result.warnings, spec.name, companionIdMap);
            for (const link of pendingLinks) pendingSlotLinks.push({ presetId: preset.id, ...link });
            return preset;
          })
        : spec.presets?.map((item,index)=>{
            const original=item.key;
            let key=/^[a-z][a-z0-9_\-]{0,79}$/.test(original)?original:EMOTIONS.find(([,label])=>label===original)?.[0]??`scene_${String(index+1).padStart(3,'0')}`;
            const base=key;let suffix=2;while(used.has(key))key=`${base.slice(0,72)}_${suffix++}`;
            used.add(key);if(!keyMap.has(original))keyMap.set(original,key);
            if(key!==original)result.warnings.push(`${spec.name}: 감정 키 “${original}”을 “${key}”로 가져왔습니다. 원본 이름과 파일은 보관됩니다.`);
            return presetSchema.parse({...item,key});
          });
      const design = spec.isNyoruBackup ? this.restoreBackupDesign(spec.design, spec.sheet) : undefined;
      return {spec,data,keyMap,presets,companions,design,pendingCompLinks,pendingSlotLinks};
    });
    // Preserve the original import separately; imports never mutate the active style or execute jobs.
    if(destination)this.folder(destination);
    const baseImportName=(filename.replaceAll('\\','/').split('/').pop()||'import').replace(/[^\p{L}\p{N}._ -]/gu,'_').slice(0,120)||'import';
    const importPath=resolveInsideDir(this.store.importsDir,`${id()}-${baseImportName}`);
    await writeFile(importPath,buffer,{flag:'wx'});
    // Recheck after IO, then create all metadata without yielding. Deleting the folder later
    // safely moves every imported character to unfiled; no stale local copy restores it.
    let created: Array<{ p: Project; spec: (typeof prepared)[number]['spec']; keyMap: Map<string,string>; pendingCompLinks: Array<{ companionId: string; oldLinkedProjectId: string }>; pendingSlotLinks: Array<{ presetId: string; slotId: string; oldLinkedProjectId: string }> }>;
    try{created=this.store.transaction(()=>{
      if(destination)this.folder(destination);
      for(const s of result.styles)styles.push(this.store.put('styles',{...s,id:id()}));
      const oldToNewId = new Map<string, string>();
      const rows = prepared.map(({spec,data,keyMap,presets,companions,design,pendingCompLinks,pendingSlotLinks})=>{
        const p=this.createProject({...data, ...(spec.isNyoruBackup ? { includeDefaultPresets: false } : {})});
        if (spec.originalId) oldToNewId.set(spec.originalId, p.id);
        if (spec.isNyoruBackup) {
          p.presets = (presets as Preset[] | undefined) ?? [];
          if (design) p.design = design;
          if (companions?.length) p.companionCharacters = companions;
          if (spec.backgroundOverride) {
            p.backgroundOverride = spec.backgroundOverride;
            p.backgroundPromptOverride = spec.backgroundOverride === 'custom' ? (spec.backgroundPromptOverride ?? '') : '';
          }
        } else if(presets?.length) {
          p.presets=(presets as ReturnType<typeof presetSchema.parse>[]).map(({characters:rawChars,...item})=>({...makePreset(item.key,item.label,item.prompt),...item,...(rawChars!==undefined?{characters:this.normalizePresetCharacters(rawChars)}:{})}));
        }
        p.source=spec.source??filename;p.importWarnings=result.warnings;this.store.put('projects',p);
        return {p,spec,keyMap,pendingCompLinks,pendingSlotLinks};
      });
      // Remap intra-backup linkedProjectId references once all projects in this import exist
      for (const row of rows) {
        if (!row.pendingCompLinks.length && !row.pendingSlotLinks.length) continue;
        let dirty = false;
        for (const link of row.pendingCompLinks) {
          const mapped = oldToNewId.get(link.oldLinkedProjectId) ?? null;
          const comp = row.p.companionCharacters?.find(c => c.id === link.companionId);
          if (comp) { comp.linkedProjectId = mapped; dirty = true; }
        }
        for (const link of row.pendingSlotLinks) {
          const mapped = oldToNewId.get(link.oldLinkedProjectId) ?? null;
          const slot = row.p.presets.find(pr => pr.id === link.presetId)?.characters?.find(c => c.id === link.slotId);
          if (slot) { slot.linkedProjectId = mapped; dirty = true; }
        }
        if (dirty) this.store.put('projects', row.p);
      }
      return rows;
    });}catch(error){await unlink(importPath).catch(()=>{});throw error;}
    for(const {p,spec,keyMap} of created){
      if(spec.raw!==undefined)await writeFile(resolveInsideDir(this.store.importsDir,`${p.id}.json`),JSON.stringify(spec.raw,null,2));
      const restoredRefs: Reference[] = [];
      for(const img of spec.images??[]){
        try{
          if (spec.isNyoruBackup && img.kind === 'reference') {
            const asset = await this.saveAsset(p.id, null, img.buffer, 'reference', img.filename, false);
            if (restoredRefs.length < 16) {
              const rawRef = img.referenceIndex !== undefined ? spec.references?.[img.referenceIndex] : undefined;
              const meta = this.sanitizeBackupReferenceMeta(rawRef);
              restoredRefs.push(referenceSchema.parse({ assetId: asset.id, ...meta }));
            }
            continue;
          }
          const preset=p.presets.find(x=>x.key===(keyMap.get(img.presetKey??'')??img.presetKey));
          const shouldAttach = Boolean(spec.isNyoruBackup && img.attach && preset);
          await this.saveAsset(p.id,preset?.id??null,img.buffer,img.kind??'imported',img.filename,shouldAttach);
        }catch(e){result.warnings.push(`${img.filename}: ${e instanceof Error?e.message:'이미지 저장 실패'}`);}
      }
      if (restoredRefs.length) {
        const latest = this.project(p.id);
        latest.references = restoredRefs;
        latest.updatedAt = now();
        this.store.put('projects', latest);
      }
      projects.push(this.project(p.id));
    }
    return {projects,styles:styles.map(({raw:_,...s})=>s),warnings:result.warnings};
  }
  async export(input:unknown) {
    const options:ExportOptions=exportSchema.parse(input),settings=this.store.settings;
    const keyFilter = options.presetKeys ? new Set(options.presetKeys.map(k => k.trim().toLowerCase())) : null;
    const items=this.store.list<Project>('projects').filter(p=>!options.projectIds||options.projectIds.includes(p.id)).flatMap(project=>project.presets.flatMap(preset=>{
      if(options.presetIds&&!options.presetIds.includes(preset.id))return[];
      if(keyFilter&&!keyFilter.has(preset.key.toLowerCase())&&!keyFilter.has(preset.label.trim().toLowerCase()))return[];
      const asset=preset.resultAssetId?this.store.get<Asset>('assets',preset.resultAssetId):undefined;
      if(!asset||(options.assetIds&&!options.assetIds.includes(asset.id)))return[];
      return [{asset,project,preset,filePath:this.assetPath(asset.id)}];
    }));
    if(!items.length)throw new StudioError('내보낼 현재 이미지가 없습니다.');
    return createExport(items,{quality:settings.exportQuality,maxSide:settings.exportMaxSide,...options},this.store.exportsDir);
  }
  async prepareFolderBundle(folderId: string | null): Promise<{
    filename: string;
    folderName: string;
    characterCount: number;
    fileCount: number;
    totalBytes: bigint;
    useZip64: boolean;
    plan: Zip64Plan;
  }> {
    const folder = folderId ? this.folder(folderId) : null;
    const folderName = folder ? folder.name : '미분류';
    const projects = this.store.list<Project>('projects').filter(p => (p.folderId ?? null) === folderId);
    if (!projects.length) throw new StudioError('이 폴더에 내보낼 캐릭터가 없습니다.');
    const entries: Zip64Entry[] = [];
    const seenPaths = new Set<string>();
    const reservePath = (candidate: string): string => {
      const lower = candidate.toLocaleLowerCase('en-US');
      if (!seenPaths.has(lower)) { seenPaths.add(lower); return candidate; }
      const ext = path.extname(candidate);
      const base = ext ? candidate.slice(0, -ext.length) : candidate;
      let suffix = 2;
      while (seenPaths.has(`${base}_${suffix}${ext}`.toLocaleLowerCase('en-US'))) suffix++;
      const unique = `${base}_${suffix}${ext}`;
      seenPaths.add(unique.toLocaleLowerCase('en-US'));
      return unique;
    };

    const appliedStyle = folder?.stylePresetId ? this.store.get<StylePreset>('styles', folder.stylePresetId) ?? null : null;
    const safeStyle = appliedStyle ? (({ raw: _, ...rest }) => rest)(appliedStyle) : null;
    entries.push({
      name: reservePath('folder.json'),
      kind: 'buffer',
      data: Buffer.from(JSON.stringify({
        format: 'nyoru-studio-folder-backup',
        version: 1,
        exportedAt: now(),
        folder: folder ?? { id: null, name: folderName },
        stylePreset: safeStyle,
        characterCount: projects.length,
      }, null, 2), 'utf8'),
    });
    const usedDirNames = new Set<string>();
    const fileCandidates: Array<{ entryName: string; filePath: string }> = [];

    for (const p of projects) {
      const baseDir = this.sanitizeBackupSegment(p.exportName || p.name, p.id);
      let dir = baseDir;
      let suffix = 2;
      while (usedDirNames.has(dir.toLowerCase())) dir = `${baseDir}_${suffix++}`;
      usedDirNames.add(dir.toLowerCase());
      entries.push({
        name: reservePath(`${dir}/character.json`),
        kind: 'buffer',
        data: Buffer.from(JSON.stringify(p, null, 2), 'utf8'),
      });
      if (p.sheet?.trim()) {
        entries.push({
          name: reservePath(`${dir}/sheet.txt`),
          kind: 'buffer',
          data: Buffer.from(p.sheet, 'utf8'),
        });
      }
      for (const preset of p.presets) {
        if (!preset.resultAssetId) continue;
        const asset = this.store.get<Asset>('assets', preset.resultAssetId);
        if (!asset) continue;
        const ext = path.extname(asset.url).toLowerCase();
        if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) continue;
        const entryName = reservePath(`${dir}/images/${this.sanitizeBackupSegment(preset.key, preset.id)}${ext}`);
        fileCandidates.push({ entryName, filePath: this.assetPath(asset.id) });
      }
      for (let i = 0; i < p.references.length; i++) {
        const ref = p.references[i]!;
        const asset = this.store.get<Asset>('assets', ref.assetId);
        if (!asset) continue;
        const ext = path.extname(asset.url).toLowerCase();
        if (!ALLOWED_IMAGE_EXTENSIONS.has(ext)) continue;
        const entryName = reservePath(`${dir}/references/ref_${i + 1}${ext}`);
        fileCandidates.push({ entryName, filePath: this.assetPath(asset.id) });
      }
    }

    // Stat files with bounded concurrency — never read image bytes into RAM during planning.
    const statResults = new Array<{ size: number; mtime: Date } | null>(fileCandidates.length).fill(null);
    const statConcurrency = Math.min(32, Math.max(1, fileCandidates.length));
    let nextIdx = 0;
    await Promise.all(Array.from({ length: statConcurrency }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= fileCandidates.length) return;
        const item = fileCandidates[idx]!;
        try {
          const st = await stat(item.filePath);
          if (st.isFile()) statResults[idx] = { size: st.size, mtime: st.mtime };
        } catch { /* skip missing asset file */ }
      }
    }));

    for (let i = 0; i < fileCandidates.length; i++) {
      const info = statResults[i];
      if (!info) continue;
      entries.push({
        name: fileCandidates[i]!.entryName,
        kind: 'file',
        filePath: fileCandidates[i]!.filePath,
        size: info.size,
        mtime: info.mtime,
      });
    }

    const plan = planZip64Store(entries);
    return {
      filename: `${this.sanitizeBackupSegment(folderName, 'folder')}-full-backup.zip`,
      folderName,
      characterCount: projects.length,
      fileCount: entries.length,
      totalBytes: plan.totalBytes,
      useZip64: plan.useZip64,
      plan,
    };
  }
  async exportFolderBundle(folderId: string | null) {
    const bundle = await this.prepareFolderBundle(folderId);
    if (bundle.totalBytes > BigInt(1024 * 1024 * 1024)) {
      throw new StudioError('1 GB를 넘는 폴더 백업은 메모리 버퍼 대신 스트리밍 다운로드를 사용하세요.');
    }
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk, _encoding, callback) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        callback();
      },
    });
    await streamZip64Store(bundle.plan, sink, { endStream: true });
    return {
      filename: bundle.filename,
      buffer: Buffer.concat(chunks),
    };
  }
  async restoreFolderBundleFromFile(
    zipPath: string,
    options: { folderId?: string | null; createFolderFromBackup?: boolean; originalFilename?: string } = {},
  ): Promise<{
    folder: ProjectFolder | null;
    folderId: string | null;
    projects: Project[];
    styles: Array<Omit<StylePreset, 'raw'>>;
    restoredImages: number;
    restoredReferences: number;
    warnings: string[];
  }> {
    const warnings: string[] = [];
    const reader = await openZip64Reader(zipPath);
    try {
      const charEntries = reader.entries
        .filter(e => !e.directory && /(?:^|\/)character\.json$/iu.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name, 'en-US'));
      if (!charEntries.length) {
        throw new StudioError('Nyoru Studio 폴더 백업(character.json)을 찾을 수 없는 ZIP 파일입니다.');
      }
      if (charEntries.length > 1000) {
        throw new StudioError('한 번에 복원할 캐릭터는 최대 1,000명입니다.');
      }

      // Read optional folder.json
      const folderJsonEntry = reader.entries.find(e => !e.directory && /(?:^|\/)folder\.json$/iu.test(e.name));
      let backupFolderName = '';
      let backupHadFolderStyle = false;
      let backupFolderBgOverride: BackgroundMode | null = null;
      let backupFolderBgPrompt = '';
      let backupStyleCandidate: Omit<StylePreset, 'id'> | null = null;
      if (folderJsonEntry) {
        try {
          const parsed = JSON.parse((await reader.readEntry(folderJsonEntry, 16 * 1024 * 1024)).toString('utf8').replace(/^\uFEFF/u, '')) as Record<string, unknown>;
          const fObj = parsed.folder && typeof parsed.folder === 'object' && !Array.isArray(parsed.folder)
            ? parsed.folder as Record<string, unknown>
            : null;
          if (fObj && typeof fObj.name === 'string') backupFolderName = fObj.name.trim();
          if (fObj && typeof fObj.stylePresetId === 'string' && fObj.stylePresetId.trim()) backupHadFolderStyle = true;
          if (fObj && typeof fObj.backgroundOverride === 'string' && ['white', 'transparent', 'custom', 'ai'].includes(fObj.backgroundOverride)) {
            backupFolderBgOverride = fObj.backgroundOverride as BackgroundMode;
            if (backupFolderBgOverride === 'custom' && typeof fObj.backgroundPromptOverride === 'string') {
              backupFolderBgPrompt = fObj.backgroundPromptOverride.slice(0, 20000);
            }
          }
          if (parsed.stylePreset) {
            backupStyleCandidate = this.sanitizeBackupStylePreset(parsed.stylePreset, options.originalFilename || path.basename(zipPath));
          }
        } catch (err) {
          warnings.push(`folder.json을 읽지 못해 기본 폴더 정보로 복원합니다: ${err instanceof Error ? err.message : '파싱 오류'}`);
        }
      }

      // Validate explicit destination folder BEFORE reading character payloads
      const createNewFolder = options.createFolderFromBackup === true;
      const explicitDestination = createNewFolder ? null : folderIdSchema.parse(options.folderId ?? null);
      if (explicitDestination) this.folder(explicitDestination);

      const imageExtRe = /\.(png|jpe?g|webp|gif|avif)$/iu;
      const parsedChars: Array<{
        prefix: string;
        originalId?: string;
        data: ReturnType<typeof projectCreateSchema.parse>;
        backgroundOverride?: BackgroundMode | null;
        backgroundPromptOverride?: string;
        presets: Preset[];
        stemToPresetId: Map<string, string>;
        companions?: CompanionCharacter[];
        design?: CharacterDesign;
        rawReferences: unknown[];
        pendingCompLinks: Array<{ companionId: string; oldLinkedProjectId: string }>;
        pendingSlotLinks: Array<{ presetId: string; slotId: string; oldLinkedProjectId: string }>;
        imageEntries: Zip64ReadEntry[];
        refEntries: Array<{ index: number; entry: Zip64ReadEntry }>;
      }> = [];

      for (const charEntry of charEntries) {
        const prefix = charEntry.name.includes('/') ? charEntry.name.slice(0, charEntry.name.lastIndexOf('/') + 1) : '';
        let rawObj: Record<string, unknown>;
        try {
          const buf = await reader.readEntry(charEntry, 16 * 1024 * 1024);
          const jsonVal = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/u, ''));
          if (!jsonVal || typeof jsonVal !== 'object' || Array.isArray(jsonVal)) {
            warnings.push(`${charEntry.name}: 올바른 캐릭터 JSON 객체가 아니어서 건너뛰었습니다.`);
            continue;
          }
          rawObj = jsonVal as Record<string, unknown>;
        } catch (err) {
          warnings.push(`${charEntry.name}: 읽지 못해 건너뛰었습니다 (${err instanceof Error ? err.message : '파싱 오류'}).`);
          continue;
        }

        const dirStem = prefix.replace(/\/+$/u, '').split('/').pop() || '복원 캐릭터';
        const charName = (typeof rawObj.name === 'string' && rawObj.name.trim() ? rawObj.name.trim() : dirStem).slice(0, 160);
        const exportName = (typeof rawObj.exportName === 'string' && rawObj.exportName.trim() ? rawObj.exportName.trim() : charName).slice(0, 160);
        let sheet = typeof rawObj.sheet === 'string' ? rawObj.sheet : '';
        if (!sheet.trim()) {
          const sheetEntry = reader.byName.get(`${prefix}sheet.txt`);
          if (sheetEntry) {
            try { sheet = (await reader.readEntry(sheetEntry, 4 * 1024 * 1024)).toString('utf8').replace(/^\uFEFF/u, ''); }
            catch { /* ignore sheet.txt fallback error */ }
          }
        }
        const data = projectCreateSchema.parse({
          name: charName,
          exportName,
          folderId: explicitDestination,
          sheet: sheet.slice(0, 1_000_000),
          characterTags: typeof rawObj.characterTags === 'string' ? rawObj.characterTags.slice(0, 20000) : '',
          characterNaturalLanguage: typeof rawObj.characterNaturalLanguage === 'string' ? rawObj.characterNaturalLanguage.slice(0, 20000) : '',
          negativeTags: typeof rawObj.negativeTags === 'string' ? rawObj.negativeTags.slice(0, 20000) : '',
          includeDefaultPresets: false,
        });

        const companionIdMap = new Map<string, string>();
        const pendingCompLinks: Array<{ companionId: string; oldLinkedProjectId: string }> = [];
        let companions: CompanionCharacter[] | undefined;
        if (Array.isArray(rawObj.companionCharacters) && rawObj.companionCharacters.length) {
          companions = [];
          for (const rawComp of rawObj.companionCharacters.slice(0, 5)) {
            const parsed = companionCharacterSchema.safeParse(rawComp);
            if (!parsed.success) continue;
            const newId = id();
            if (parsed.data.id) companionIdMap.set(parsed.data.id, newId);
            if (parsed.data.linkedProjectId) pendingCompLinks.push({ companionId: newId, oldLinkedProjectId: parsed.data.linkedProjectId });
            companions.push({
              id: newId,
              name: parsed.data.name,
              ...(parsed.data.linkedProjectId !== undefined ? { linkedProjectId: null } : {}),
              ...(parsed.data.characterTags !== undefined ? { characterTags: parsed.data.characterTags } : {}),
              ...(parsed.data.characterNaturalLanguage !== undefined ? { characterNaturalLanguage: parsed.data.characterNaturalLanguage } : {}),
              ...(parsed.data.negativeTags !== undefined ? { negativeTags: parsed.data.negativeTags } : {}),
            });
          }
        }

        const usedKeys = new Set<string>();
        const keyMap = new Map<string, string>();
        const stemToPresetId = new Map<string, string>();
        const presets: Preset[] = [];
        const pendingSlotLinks: Array<{ presetId: string; slotId: string; oldLinkedProjectId: string }> = [];
        let hadAnyInpaint = false;
        const rawPresets = Array.isArray(rawObj.presets) ? rawObj.presets : [];
        for (let i = 0; i < rawPresets.length; i++) {
          const item = rawPresets[i];
          if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
          const rawP = item as Record<string, unknown>;
          const { preset, pendingLinks, hadInpaint } = this.sanitizeBackupPreset(rawP, i, usedKeys, keyMap, warnings, charName, companionIdMap);
          if (hadInpaint) hadAnyInpaint = true;
          for (const link of pendingLinks) pendingSlotLinks.push({ presetId: preset.id, ...link });
          presets.push(preset);
          const origKey = typeof rawP.key === 'string' && rawP.key.trim() ? rawP.key.trim() : preset.key;
          const origId = typeof rawP.id === 'string' && rawP.id.trim() ? rawP.id.trim() : origKey;
          stemToPresetId.set(this.sanitizeBackupSegment(origKey, origId).toLocaleLowerCase('en-US'), preset.id);
          stemToPresetId.set(origKey.toLocaleLowerCase('en-US'), preset.id);
          stemToPresetId.set(preset.key.toLocaleLowerCase('en-US'), preset.id);
        }
        if (hadAnyInpaint) {
          warnings.push(`${charName}: 다른 DB에 저장된 인페인트 마스크 연결은 안전을 위해 해제했습니다.`);
        }

        const imgPrefix = `${prefix}images/`;
        const refPrefix = `${prefix}references/`;
        const imageEntries: Zip64ReadEntry[] = [];
        const refEntries: Array<{ index: number; entry: Zip64ReadEntry }> = [];
        for (const entry of reader.entries) {
          if (entry.directory || !imageExtRe.test(entry.name)) continue;
          if (entry.name.startsWith(imgPrefix)) {
            const rel = entry.name.slice(imgPrefix.length);
            if (rel && !rel.includes('/')) imageEntries.push(entry);
          } else if (entry.name.startsWith(refPrefix)) {
            const rel = entry.name.slice(refPrefix.length);
            if (rel && !rel.includes('/')) {
              const m = /^ref_(\d+)\.[^.]+$/iu.exec(rel);
              refEntries.push({ index: m ? Number(m[1]) - 1 : refEntries.length, entry });
            }
          }
        }
        refEntries.sort((a, b) => a.index - b.index);

        const charBgOverride = typeof rawObj.backgroundOverride === 'string' && ['white', 'transparent', 'custom', 'ai'].includes(rawObj.backgroundOverride)
          ? (rawObj.backgroundOverride as BackgroundMode)
          : null;
        const charBgPrompt = charBgOverride === 'custom' && typeof rawObj.backgroundPromptOverride === 'string'
          ? rawObj.backgroundPromptOverride.slice(0, 20000)
          : '';
        parsedChars.push({
          prefix,
          originalId: typeof rawObj.id === 'string' && rawObj.id.trim() ? rawObj.id.trim() : undefined,
          data,
          ...(charBgOverride ? { backgroundOverride: charBgOverride, backgroundPromptOverride: charBgPrompt } : {}),
          presets,
          stemToPresetId,
          companions,
          design: this.restoreBackupDesign(rawObj.design, sheet),
          rawReferences: Array.isArray(rawObj.references) ? rawObj.references : [],
          pendingCompLinks,
          pendingSlotLinks,
          imageEntries,
          refEntries,
        });
      }

      if (!parsedChars.length) {
        throw new StudioError('백업 파일에서 복원할 수 있는 캐릭터를 찾지 못했습니다.');
      }

      // Create folder (if requested), candidate style, and all project shells atomically
      let restoredFolder: ProjectFolder | null = null;
      let targetFolderId: string | null = explicitDestination;
      const savedStyles: StylePreset[] = [];
      const createdRows = this.store.transaction(() => {
        if (createNewFolder) {
          const fallbackBase = (options.originalFilename || path.basename(zipPath))
            .replace(/\.zip$/iu, '')
            .replace(/-full-backup$/iu, '')
            .trim();
          const rawBase = (backupFolderName && backupFolderName !== '미분류' ? backupFolderName : fallbackBase || '복원된 폴더').slice(0, 140);
          const existingNames = new Set(this.store.list<ProjectFolder>('folders').map(f => f.name.normalize('NFC').toLocaleLowerCase('en-US')));
          let candidate = rawBase;
          let suffix = 1;
          while (existingNames.has(candidate.normalize('NFC').toLocaleLowerCase('en-US'))) {
            candidate = suffix === 1 ? `${rawBase} (복원)` : `${rawBase} (복원 ${suffix})`;
            suffix++;
          }
          restoredFolder = this.createFolder({ name: candidate });
          targetFolderId = restoredFolder.id;
        } else if (targetFolderId) {
          this.folder(targetFolderId);
        }

        let restoredStyleId: string | null = null;
        if (backupStyleCandidate) {
          const saved = this.store.put<StylePreset>('styles', { ...backupStyleCandidate, id: id() });
          savedStyles.push(saved);
          restoredStyleId = saved.id;
          if (restoredFolder && backupHadFolderStyle) {
            restoredFolder = this.store.put<ProjectFolder>('folders', { ...restoredFolder, stylePresetId: saved.id, updatedAt: now() });
          } else {
            warnings.push(`백업에 포함된 화풍 프리셋 “${saved.name}”을 후보 보관함에 저장했습니다. 전역 활성 화풍은 변경하지 않았습니다.`);
          }
        }

        if (restoredFolder && backupFolderBgOverride) {
          restoredFolder = this.store.put<ProjectFolder>('folders', {
            ...restoredFolder,
            backgroundOverride: backupFolderBgOverride,
            backgroundPromptOverride: backupFolderBgPrompt,
            updatedAt: now(),
          });
        }

        const oldToNewId = new Map<string, string>();
        const rows = parsedChars.map(item => {
          const p = this.createProject({ ...item.data, folderId: targetFolderId, includeDefaultPresets: false });
          if (item.originalId) oldToNewId.set(item.originalId, p.id);
          p.presets = item.presets;
          if (item.design) p.design = item.design;
          if (item.companions?.length) p.companionCharacters = item.companions;
          if (restoredFolder && restoredStyleId && backupHadFolderStyle) p.stylePresetId = restoredStyleId;
          if (item.backgroundOverride) {
            p.backgroundOverride = item.backgroundOverride;
            p.backgroundPromptOverride = item.backgroundPromptOverride ?? '';
          }
          p.source = options.originalFilename || path.basename(zipPath);
          this.store.put('projects', p);
          return { p, item };
        });

        for (const { p, item } of rows) {
          if (!item.pendingCompLinks.length && !item.pendingSlotLinks.length) continue;
          let dirty = false;
          for (const link of item.pendingCompLinks) {
            const mapped = oldToNewId.get(link.oldLinkedProjectId) ?? null;
            const comp = p.companionCharacters?.find(c => c.id === link.companionId);
            if (comp) { comp.linkedProjectId = mapped; dirty = true; }
          }
          for (const link of item.pendingSlotLinks) {
            const mapped = oldToNewId.get(link.oldLinkedProjectId) ?? null;
            const slot = p.presets.find(pr => pr.id === link.presetId)?.characters?.find(c => c.id === link.slotId);
            if (slot) { slot.linkedProjectId = mapped; dirty = true; }
          }
          if (dirty) this.store.put('projects', p);
        }
        return rows;
      });

      // Stream images and references one entry at a time from disk (O(1) RAM even for 2GB-10GB+ backups!)
      let restoredImages = 0;
      let restoredReferences = 0;
      for (const { p, item } of createdRows) {
        for (const entry of item.imageEntries) {
          try {
            const buf = await reader.readEntry(entry, 64 * 1024 * 1024);
            const base = entry.name.split('/').pop() || 'image.png';
            const stem = base.replace(/\.[^.]+$/u, '').toLocaleLowerCase('en-US');
            const presetId = item.stemToPresetId.get(stem) ?? null;
            await this.saveAsset(p.id, presetId, buf, 'imported', base, Boolean(presetId));
            restoredImages++;
          } catch (err) {
            warnings.push(`${entry.name}: ${err instanceof Error ? err.message : '이미지 복원 실패'}`);
          }
        }
        const restoredRefs: Reference[] = [];
        for (const refItem of item.refEntries) {
          if (restoredRefs.length >= 16) break;
          try {
            const buf = await reader.readEntry(refItem.entry, 64 * 1024 * 1024);
            const base = refItem.entry.name.split('/').pop() || `ref_${refItem.index + 1}.png`;
            const asset = await this.saveAsset(p.id, null, buf, 'reference', base, false);
            const meta = this.sanitizeBackupReferenceMeta(item.rawReferences[refItem.index]);
            restoredRefs.push(referenceSchema.parse({ assetId: asset.id, ...meta }));
            restoredReferences++;
          } catch (err) {
            warnings.push(`${refItem.entry.name}: ${err instanceof Error ? err.message : '참고 이미지 복원 실패'}`);
          }
        }
        if (restoredRefs.length) {
          const latest = this.project(p.id);
          latest.references = restoredRefs;
          latest.updatedAt = now();
          this.store.put('projects', latest);
        }
      }

      const finalProjects = createdRows.map(({ p }) => this.project(p.id));
      return {
        folder: restoredFolder,
        folderId: targetFolderId,
        projects: finalProjects,
        styles: savedStyles.map(({ raw: _, ...s }) => s),
        restoredImages,
        restoredReferences,
        warnings,
      };
    } finally {
      await reader.close();
    }
  }
  async close() { this.closed=true;if(this.timer)clearInterval(this.timer);this.abort?.abort();while(this.busy)await new Promise(r=>setTimeout(r,25)); }
}
