import { z } from 'zod';
const makeText = () => z.string().max(20000);
const makeName = () => z.string().trim().min(1).max(160);
const makeEmotionKey = () => z.string().regex(/^[a-z][a-z0-9_\-]{0,79}$/, '감정 키는 소문자 영문으로 시작하고 영문·숫자·밑줄을 사용하세요.');
const makeDesignText = () => z.string().max(20000).refine(value => value.trim().length > 0, '설계 내용을 작성하세요.');
const makeIdentityPart = () => z.object({ description: makeText().optional(), tags: makeText() }).strict();

export const text = makeText();
export const name = makeName();
export const folderIdSchema = z.string().uuid().nullable();
export const folderSchema = z.object({ name: makeName() }).strict();
export const folderListSchema = z.object({ folderId: folderIdSchema.optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(100).optional() }).strict();
export const moveProjectsSchema = z.object({ projectIds: z.array(makeName()).min(1).max(10000), folderId: folderIdSchema }).strict();
export const importCharacterFilesSchema = z.object({ paths: z.array(z.string().min(1).max(4096)).min(1).max(110), folderId: folderIdSchema.optional() }).strict();
const makeDimension = () => z.number().int().min(64).max(4096).multipleOf(64);
const makeSeed = () => z.number().int().min(0).max(4294967295);
const makeCharacterPosition = () => z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
}).strict();
export const companionCharacterSchema = z.object({
  id: makeName().optional(),
  name: makeName(),
  linkedProjectId: makeName().nullable().optional(),
  characterTags: makeText().optional(),
  characterNaturalLanguage: makeText().optional(),
  negativeTags: makeText().optional(),
}).strict();
export const presetCharacterSlotSchema = z.object({
  id: makeName().optional(),
  companionId: makeName().nullable().optional(),
  linkedProjectId: makeName().nullable().optional(),
  name: z.string().trim().max(160).optional(),
  enabled: z.boolean().optional(),
  prompt: makeText(),
  naturalLanguage: makeText().optional(),
  negativePrompt: makeText().optional(),
  position: makeCharacterPosition().nullable().optional(),
}).strict();

export const emotionKey = makeEmotionKey();
export const modelSchema = z.enum(['v4.5-full','v4.5-curated','v5-full','v5-curated']);
export const backgroundModeSchema = z.enum(['white','transparent','custom','ai']);
export const settingsSchema = z.object({
  stylePrompt: makeText(), qualityPrompt: makeText(), suffixPrompt: makeText(), negativePrompt: makeText(), addQualityTags: z.boolean(), allowAiStyleEdit: z.boolean().default(false), allowAiCharacterPosition: z.boolean().default(false), preventDuplicateFolderPresetPoses: z.boolean().default(false), folderPoseGuardMode: z.enum(['off', 'moderate', 'strict']).optional(), allowMcpAgentCall: z.boolean().default(false), agentSystemPrompt: makeText().optional(), subagentProfileId: z.string().trim().max(160).nullable().optional(), lockQueueSettingsOnEnqueue: z.boolean().default(true),
  model: modelSchema, framing: z.enum(['full_body','cowboy_shot','upper_body']), background: backgroundModeSchema, backgroundPrompt: makeText().optional(),
  width: makeDimension(), height: makeDimension(),
  steps: z.number().int().min(1).max(50), guidance: z.number().min(0).max(20), cfgRescale: z.number().min(0).max(1).default(0), sampler: z.enum(['k_euler','k_euler_ancestral','k_dpmpp_2m','k_dpmpp_2s_ancestral','k_dpmpp_sde','k_dpmpp_2m_sde','ddim_v3']),
  seed: makeSeed().nullable(), delayMs: z.number().int().min(1000).max(600000),
  autoSwitchAccounts: z.boolean(), minQuotaPercent: z.number().min(0).max(100), allowAnlas: z.boolean(),
  exportQuality: z.number().int().min(1).max(100), exportMaxSide: z.number().int().min(0).max(8192),
  githubRepo: z.string().trim().max(200).optional()
}).strict();
export const referenceSchema = z.object({ assetId: makeName(), enabled: z.boolean(), strength: z.number().min(0).max(5), fidelity: z.number().min(0).max(1), mode: z.enum(['character','style','character&style','outfit']), preferSameOutfit: z.boolean().optional() }).strict();
export const projectCreateSchema = z.object({ name: makeName(), exportName: makeName().optional(), folderId: folderIdSchema.optional(), sheet: z.string().max(1000000).optional(), characterTags: makeText().optional(), characterNaturalLanguage: makeText().optional(), negativeTags: makeText().optional(), companionCharacters: z.array(companionCharacterSchema).max(5).optional(), includeDefaultPresets: z.boolean().optional() }).strict();
export const projectPatchSchema = z.object({ name: makeName().optional(), exportName: makeName().optional(), stylePresetId: makeName().nullable().optional(), backgroundOverride: backgroundModeSchema.nullable().optional(), backgroundPromptOverride: makeText().optional(), sheet: z.string().max(1000000).optional(), characterTags: makeText().optional(), characterNaturalLanguage: makeText().optional(), negativeTags: makeText().optional(), companionCharacters: z.array(companionCharacterSchema).max(5).optional(), references: z.array(referenceSchema).max(16).optional() }).strict();
export const folderStyleSchema = z.object({
  stylePresetId: makeName().nullable().optional(),
  backgroundOverride: backgroundModeSchema.nullable().optional(),
  backgroundPromptOverride: makeText().optional(),
  overwriteExisting: z.boolean().optional(),
}).strict().refine(
  v => v.stylePresetId !== undefined || v.backgroundOverride !== undefined,
  '적용할 화풍 프리셋 또는 배경 설정을 지정하세요.',
);
export const readModuleSchema = z.object({
  moduleId: makeName().optional(),
  moduleIds: z.array(makeName()).min(1).max(30).optional(),
  allEnabled: z.boolean().optional(),
}).strict().refine(
  v => Boolean(v.moduleId || (v.moduleIds && v.moduleIds.length > 0) || v.allEnabled),
  'moduleId, moduleIds 또는 allEnabled 중 하나를 지정하세요.',
);
export const readCharacterSchema = z.object({
  projectId: makeName().optional(),
  projectIds: z.array(makeName()).min(1).max(50).optional(),
  statusFilter: z.enum(['all', 'completed', 'uncreated', 'alert']).optional(),
  presetKeys: z.array(z.string().trim().min(1).max(160)).min(1).max(256).optional(),
  presetQuery: z.string().trim().max(200).optional(),
  fields: z.enum(['full', 'compact', 'identity_only']).optional(),
  includeBrief: z.boolean().optional(),
  includeSheet: z.boolean().optional(),
  includeDesign: z.boolean().optional(),
}).strict().refine(
  v => Boolean(v.projectId || (v.projectIds && v.projectIds.length > 0)),
  'projectId 또는 projectIds를 지정하세요.',
);
export const inspectStudioSchema = z.object({
  includeFolders: z.boolean().optional(),
  folderId: folderIdSchema.optional(),
  folderName: z.string().trim().min(1).max(160).optional(),
  includeCharacters: z.boolean().optional(),
  characterQuery: z.string().trim().max(160).optional(),
  projectIds: z.array(makeName()).min(1).max(50).optional(),
  characterFields: z.enum(['identity_only', 'compact', 'full']).optional(),
  presetFilter: z.enum(['all', 'completed', 'uncreated', 'alert']).optional(),
  presetKeys: z.array(z.string().trim().min(1).max(160)).min(1).max(256).optional(),
  presetQuery: z.string().trim().max(200).optional(),
  includeBriefMeta: z.boolean().optional(),
  includeSheet: z.boolean().optional(),
  includeDesign: z.boolean().optional(),
  includeModules: z.enum(['none', 'list', 'enabled_full']).optional(),
  moduleIds: z.array(makeName()).min(1).max(30).optional(),
  includeSettings: z.boolean().optional(),
  includeQueue: z.boolean().optional(),
}).strict();
export const addPresetPackSchema = z.object({ projectId: makeName(), packId: makeName(), sourceRevision: z.number().int().positive() }).strict();
export const checkpointSchema = z.object({ label: z.string().trim().max(160).optional() }).strict();
export const rollbackProjectSchema = z.object({ snapshotId: makeName(), presetKey: makeEmotionKey().optional(), restoreImageSelections: z.boolean().optional() }).strict();
export const rollbackFolderSchema = z.object({ mode: z.enum(['last-ai', 'batch']), batchId: makeName().optional(), restoreImageSelections: z.boolean().optional() }).strict();
export const inpaintOutputModeSchema = z.enum(['full', 'cutout_transparent', 'cutout_white']);
export const presetInpaintSchema = z.object({
  enabled: z.boolean(),
  sourceMode: z.enum(['preset', 'asset']).default('preset'),
  sourceAssetId: makeName().nullable().optional(),
  maskId: makeName().nullable().optional(),
  strength: z.number().min(0.01).max(1).default(0.7),
  preserveOutside: z.boolean().default(true),
  outputMode: inpaintOutputModeSchema.default('full'),
  keepFullInHistory: z.boolean().default(true),
}).strict();
export const batchInpaintSchema = z.object({
  presetIds: z.array(makeName()).min(1).max(1000),
  enabled: z.boolean(),
  sourceMode: z.enum(['preset', 'asset']).optional(),
  sourceAssetId: makeName().nullable().optional(),
  maskId: makeName().nullable().optional(),
  strength: z.number().min(0.01).max(1).optional(),
  preserveOutside: z.boolean().optional(),
  outputMode: inpaintOutputModeSchema.optional(),
  keepFullInHistory: z.boolean().optional(),
}).strict();
export const maskSaveSchema = z.object({
  name: makeName(),
  pngBase64: z.string().min(16).max(45_000_000),
  previewAssetId: makeName().nullable().optional(),
}).strict();
export const maskUpdateSchema = z.object({
  name: makeName().optional(),
  pngBase64: z.string().min(16).max(45_000_000).optional(),
  previewAssetId: makeName().nullable().optional(),
}).strict();
export const presetSchema = z.object({ key: makeEmotionKey(), label: makeName(), prompt: makeText(), framing: makeText().optional(), background: makeText().optional(), width: makeDimension().nullable().optional(), height: makeDimension().nullable().optional(), seed: makeSeed().nullable().optional(), naturalLanguage: makeText().optional(), negativePrompt: makeText().optional(), enabled: z.boolean().optional(), detachCharacterDesign: z.boolean().optional(), characterPosition: makeCharacterPosition().nullable().optional(), basePrompt: makeText().optional(), useCharacterCoords: z.boolean().optional(), characters: z.array(presetCharacterSlotSchema).max(10).optional(), inpaint: presetInpaintSchema.nullable().optional(), interpretation: makeText().optional() }).strict();
export const batchSchema = z.object({ projectIds: z.array(makeName()).max(500).optional(), presetIds: z.array(makeName()).max(10000).optional(), force: z.boolean().optional() }).strict();
export const uiBatchSchema = z.object({ projectIds: z.array(makeName()).max(500).optional(), presetIds: z.array(makeName()).max(10000).optional(), force: z.boolean().optional(), confirmReferenceAnlas: z.boolean().optional() }).strict();
export const addReferencesFromAssetsSchema = z.object({ assetIds: z.array(makeName()).min(1).max(16), mode: z.enum(['character','style','character&style','outfit']).optional() }).strict();
export const manageReferencesSchema = z.object({
  projectIds: z.array(makeName()).min(1).max(200).optional(),
  folderId: folderIdSchema.optional(),
  pairs: z.array(z.object({
    sourceProjectId: makeName(),
    targetProjectId: makeName(),
    sourcePresetKey: makeEmotionKey().optional(),
  }).strict()).min(1).max(200).optional(),
  action: z.enum(['copy_from_character', 'add_from_assets', 'add_from_preset', 'add_from_files', 'update', 'remove']),
  sourceProjectId: makeName().optional(),
  sourcePresetKey: makeEmotionKey().optional(),
  onlyEnabledSource: z.boolean().optional(),
  assetIds: z.array(makeName()).min(1).max(16).optional(),
  imagePaths: z.array(z.string().min(1).max(4096)).min(1).max(16).optional(),
  replace: z.boolean().optional(),
  clearAll: z.boolean().optional(),
  mode: z.enum(['character', 'style', 'character&style', 'outfit']).optional(),
  strength: z.number().min(0).max(5).optional(),
  fidelity: z.number().min(0).max(1).optional(),
  preferSameOutfit: z.boolean().optional(),
  enabled: z.boolean().optional(),
}).strict();
export const pixelArtOptionsSchema = z.object({
  enabled: z.boolean(),
  gridSize: z.number().int().min(24).max(320).default(112),
  palette: z.enum(['auto', 'pico8', 'gameboy', 'nes', 'pastel']).default('auto'),
  colors: z.number().int().min(4).max(128).default(32),
  dither: z.enum(['none', 'bayer', 'floyd']).default('bayer'),
  scale: z.number().int().min(1).max(8).default(4),
  format: z.enum(['webp', 'png']).default('webp'),
  hardAlpha: z.boolean().optional(),
  outline: z.boolean().optional(),
  vividness: z.number().min(0).max(1).optional(),
}).strict();
export const pixelArtPreviewSchema = z.object({
  assetId: makeName(),
  pixelArt: pixelArtOptionsSchema,
}).strict();
export const exportSchema = z.object({ projectIds: z.array(makeName()).optional(), presetIds: z.array(makeName()).optional(), presetKeys: z.array(makeName()).optional(), assetIds: z.array(makeName()).optional(), quality: z.number().int().min(1).max(100).optional(), maxSide: z.number().int().min(0).max(8192).optional(), folders: z.boolean().optional(), pixelArt: pixelArtOptionsSchema.optional() }).strict();
const forbidden = /(?:\b(?:artist|style|quality|aesthetic|masterpiece|photorealistic|watercolor|oil painting|rendering|illustration style)\b|화풍|그림체|퀄리티)/i;
const protectedBackground = /\b(?:(?:white|black|transparent|simple|colored|colourful|colorful) background|background removal)\b/i;
export function validateAgentTags(value: string, options: { allowBackground?: boolean } = {}) {
  if (forbidden.test(value) || (!options.allowBackground && protectedBackground.test(value))) {
    throw new Error(options.allowBackground
      ? 'AI는 화풍·품질 지시를 작성할 수 없습니다. 외형·의상·구도·배경·표정·행동 태그만 전달하세요.'
      : 'AI는 화풍·품질·배경 지시를 작성할 수 없습니다. 외형·의상·구도·표정·행동 태그만 전달하세요.');
  }
  return value;
}
export const characterDesignInputSchema = z.object({
  concept: makeText().optional(),
  naturalLanguage: makeText().optional(),
  sourceFacts: z.array(makeText()).max(256).optional(),
  inferences: z.array(z.object({ decision: makeText(), reason: makeText().optional() }).strict()).max(256).optional(),
  identity: z.object({
    body: makeIdentityPart().optional(), face: makeIdentityPart().optional(), hair: makeIdentityPart().optional(),
    eyes: makeIdentityPart().optional(), skin: makeIdentityPart().optional(), outfit: makeIdentityPart().optional(),
    accessories: makeIdentityPart().optional(),
  }).strict(),
  personality: z.object({
    disposition: makeText().optional(), socialBehavior: makeText().optional(), emotionalTension: makeText().optional(),
    expressionHabits: z.array(makeText()).max(128).optional(),
  }).strict().optional(),
}).strict();
export const presetDefaultsSchema = z.object({
  framing: makeText().optional(),
  background: makeText().optional(),
  width: makeDimension().optional(),
  height: makeDimension().optional(),
  negativePrompt: makeText().optional(),
  detachCharacterDesign: z.boolean().optional(),
  useCharacterCoords: z.boolean().optional(),
  characterPosition: makeCharacterPosition().nullable().optional(),
  enabled: z.boolean().optional(),
}).strict();
export const agentPlanSchema = z.object({
  projectId: makeName(), sourceRevision: z.number().int().positive(), sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  targetModel: modelSchema, promptContextFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  exportName: makeName().optional(), negativeTags: makeText().optional(), companionCharacters: z.array(companionCharacterSchema).max(5).optional(), design: characterDesignInputSchema.optional(),
  presetDefaults: presetDefaultsSchema.optional(),
  presets: z.array(z.object({ presetId: makeName().optional(), previousKey: makeEmotionKey().optional(), key: makeEmotionKey(), label: makeName(), prompt: makeDesignText(), basePrompt: makeText().optional(), useCharacterCoords: z.boolean().optional(), characters: z.array(presetCharacterSlotSchema).max(10).optional(), framing: makeText().optional(), background: makeText().optional(), width: makeDimension().optional(), height: makeDimension().optional(), naturalLanguage: makeText().optional(), negativePrompt: makeText().optional(), enabled: z.boolean().optional(), detachCharacterDesign: z.boolean().optional(), characterPosition: makeCharacterPosition().nullable().optional(), inpaint: presetInpaintSchema.nullable().optional(), interpretation: makeText().optional() }).strict()).min(1).max(256),
}).strict();
const tagReplaceSchema = z.object({ from: makeDesignText(), to: makeText() }).strict();
export const presetPatchItemSchema = z.object({
  presetId: makeName().optional(),
  key: makeEmotionKey().optional(),
  label: makeName().optional(),
  enabled: z.boolean().optional(),
  detachCharacterDesign: z.boolean().optional(),
  prompt: makeDesignText().optional(),
  addTags: makeText().optional(),
  removeTags: z.array(makeText()).max(64).optional(),
  replaceTags: z.array(tagReplaceSchema).max(64).optional(),
  naturalLanguage: makeText().optional(),
  appendNaturalLanguage: makeText().optional(),
  negativePrompt: makeText().optional(),
  addNegativeTags: makeText().optional(),
  removeNegativeTags: z.array(makeText()).max(64).optional(),
  framing: makeText().optional(),
  background: makeText().optional(),
  basePrompt: makeText().optional(),
  width: makeDimension().nullable().optional(),
  height: makeDimension().nullable().optional(),
  useCharacterCoords: z.boolean().optional(),
  characterPosition: makeCharacterPosition().nullable().optional(),
  characters: z.array(presetCharacterSlotSchema).max(10).optional(),
  inpaint: presetInpaintSchema.nullable().optional(),
  interpretation: makeText().optional(),
}).strict();
export const patchPresetsSchema = z.object({
  projectId: makeName(),
  sourceRevision: z.number().int().positive().optional(),
  sourceFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  bulk: z.object({
    all: z.boolean().optional(),
    presetKeys: z.array(makeEmotionKey()).min(1).max(256).optional(),
    presetIds: z.array(makeName()).min(1).max(256).optional(),
    enabled: z.boolean().optional(),
    detachCharacterDesign: z.boolean().optional(),
    addTags: makeText().optional(),
    removeTags: z.array(makeText()).max(64).optional(),
    replaceTags: z.array(tagReplaceSchema).max(64).optional(),
    naturalLanguage: makeText().optional(),
    appendNaturalLanguage: makeText().optional(),
    negativePrompt: makeText().optional(),
    addNegativeTags: makeText().optional(),
    removeNegativeTags: z.array(makeText()).max(64).optional(),
    framing: makeText().optional(),
    background: makeText().optional(),
    basePrompt: makeText().optional(),
    width: makeDimension().nullable().optional(),
    height: makeDimension().nullable().optional(),
    useCharacterCoords: z.boolean().optional(),
    characterPosition: makeCharacterPosition().nullable().optional(),
    inpaint: presetInpaintSchema.nullable().optional(),
  }).strict().optional(),
  patches: z.array(presetPatchItemSchema).min(1).max(256).optional(),
}).strict();
export const previewCompiledPromptsSchema = z.object({
  projectId: makeName(),
  presetKeys: z.array(makeEmotionKey()).min(1).max(100).optional(),
  presetIds: z.array(makeName()).min(1).max(100).optional(),
  onlyWarnings: z.boolean().optional(),
  includeCompiledText: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).optional(),
}).strict();
export const renamePresetsSchema = z.object({
  projectId: makeName(),
  renames: z.array(z.object({
    presetId: makeName().optional(),
    fromKey: makeEmotionKey().optional(),
    toKey: makeEmotionKey(),
    label: makeName().optional(),
  }).strict()).min(1).max(256),
}).strict();
export const setPresetSeedSchema = z.object({
  projectId: makeName(),
  presetKey: makeEmotionKey(),
  seed: makeSeed().optional(),
}).strict();
export const updateStylePromptsSchema = z.object({
  stylePrompt: makeText().optional(),
  qualityPrompt: makeText().optional(),
  suffixPrompt: makeText().optional(),
  negativePrompt: makeText().optional(),
  addQualityTags: z.boolean().optional(),
  savePresetName: makeName().optional(),
}).strict();
export const mcpRunAgentSchema = z.object({
  mode: z.enum(['single', 'folder']),
  projectId: makeName().optional(),
  projectIds: z.array(makeName()).min(1).max(200).optional(),
  instruction: z.string().trim().min(1).max(10000),
  wait: z.boolean().optional(),
}).strict();
export const delegateSubagentSchema = z.object({
  task: z.string().trim().min(1).max(12000),
  projectIds: z.array(makeName()).max(50).optional(),
  folderId: folderIdSchema.optional(),
  readOnly: z.boolean().optional(),
}).strict();
export const deletePresetsSchema = z.object({
  projectId: makeName().optional(),
  projectIds: z.array(makeName()).min(1).max(200).optional(),
  folderId: folderIdSchema.optional(),
  all: z.boolean().optional(),
  presetIds: z.array(makeName()).min(1).max(1000).optional(),
  presetKeys: z.array(z.string().trim().min(1).max(160)).min(1).max(1000).optional(),
  keepKeys: z.array(z.string().trim().min(1).max(160)).min(1).max(1000).optional(),
}).strict();
export const refreshQueueSchema = z.object({
  scope: z.enum(['all', 'project', 'folder', 'job']).optional(),
  projectId: makeName().optional(),
  projectIds: z.array(makeName()).min(1).max(500).optional(),
  folderId: folderIdSchema.optional(),
  jobId: makeName().optional(),
}).strict();
export const manageQueueSchema = z.object({
  action: z.enum(['queue', 'pause', 'resume', 'refresh']),
  scope: z.enum(['all', 'project', 'folder', 'job']).optional(),
  projectId: makeName().optional(),
  projectIds: z.array(makeName()).max(500).optional(),
  presetIds: z.array(makeName()).max(10000).optional(),
  folderId: folderIdSchema.optional(),
  jobId: makeName().optional(),
  force: z.boolean().optional(),
}).strict();
export const clonePresetsSchema = z.object({
  sourceProjectId: makeName(),
  targetProjectId: makeName().optional(),
  targetProjectIds: z.array(makeName()).min(1).max(200).optional(),
  folderId: folderIdSchema.optional(),
  mode: z.enum(['full', 'layout_only']).default('full'),
  presetKeys: z.array(makeEmotionKey()).min(1).max(500).optional(),
  excludeKeys: z.array(makeEmotionKey()).min(1).max(500).optional(),
  pruneMissing: z.boolean().optional(),
  onlyMissing: z.boolean().optional(),
  includeFraming: z.boolean().optional(),
  addTags: makeText().optional(),
  removeTags: z.array(makeText()).max(500).optional(),
  replaceTags: z.array(tagReplaceSchema).max(500).optional(),
  replaceNaturalLanguage: z.array(tagReplaceSchema).max(500).optional(),
  copyCharacterIdentity: z.boolean().optional(),
  overrideCharacterTags: makeText().optional(),
  overrideCharacterNaturalLanguage: makeText().optional(),
  overrideNegativeTags: makeText().optional(),
}).strict();
