export type Model = 'v4.5-full' | 'v4.5-curated' | 'v5-full' | 'v5-curated';
export type Framing = 'full_body' | 'cowboy_shot' | 'upper_body';
export type BackgroundMode = 'white' | 'transparent' | 'custom' | 'ai';
export type FolderPoseGuardMode = 'off' | 'moderate' | 'strict';
export interface CharacterPosition { x: number; y: number }
export interface CharacterPromptEntry { prompt: string; uc?: string; center: CharacterPosition }
export interface CompanionCharacter {
  id: string;
  name: string;
  linkedProjectId?: string | null;
  characterTags?: string;
  characterNaturalLanguage?: string;
  negativeTags?: string;
}
export interface PresetCharacterSlot {
  id: string;
  companionId?: string | null;
  linkedProjectId?: string | null;
  name?: string;
  enabled?: boolean;
  prompt: string;
  naturalLanguage?: string;
  negativePrompt?: string;
  position?: CharacterPosition | null;
}
export interface Settings {
  stylePrompt: string; qualityPrompt: string; suffixPrompt: string; negativePrompt: string; addQualityTags: boolean; allowAiStyleEdit: boolean; allowAiCharacterPosition?: boolean; preventDuplicateFolderPresetPoses?: boolean; folderPoseGuardMode?: FolderPoseGuardMode; allowMcpAgentCall?: boolean; agentSystemPrompt?: string; subagentProfileId?: string | null; lockQueueSettingsOnEnqueue?: boolean;
  model: Model; framing: Framing; background: BackgroundMode; backgroundPrompt?: string; width: number; height: number;
  steps: number; guidance: number; cfgRescale: number; sampler: string; seed: number | null;
  delayMs: number; autoSwitchAccounts: boolean; minQuotaPercent: number; allowAnlas: boolean;
  exportQuality: number; exportMaxSide: number; githubRepo?: string;
}
export type ReferenceMode = 'character' | 'style' | 'character&style' | 'outfit';
export interface Reference { assetId: string; enabled: boolean; strength: number; fidelity: number; mode: ReferenceMode; preferSameOutfit?: boolean }
export interface DesignIdentityPart { description: string; tags: string }
export interface CharacterDesignInput {
  concept: string;
  naturalLanguage?: string;
  sourceFacts: string[];
  inferences: { decision: string; reason: string }[];
  identity: {
    body: DesignIdentityPart; face: DesignIdentityPart; hair: DesignIdentityPart;
    eyes: DesignIdentityPart; skin: DesignIdentityPart; outfit: DesignIdentityPart; accessories: DesignIdentityPart;
  };
  personality: { disposition: string; socialBehavior: string; emotionalTension: string; expressionHabits: string[] };
}
export interface CharacterDesign extends CharacterDesignInput { version: 1; sourceSheetHash: string; createdAt: string; promptModel?: Model; promptPolicyVersion?: 1 }
export interface InpaintMask {
  id: string;
  name: string;
  width: number;
  height: number;
  url: string;
  previewAssetId?: string | null;
  createdAt: string;
  updatedAt: string;
}
export type InpaintSourceMode = 'preset' | 'asset';
export type InpaintOutputMode = 'full' | 'cutout_transparent' | 'cutout_white';
export interface PresetInpaintConfig {
  enabled: boolean;
  sourceMode: InpaintSourceMode;
  sourceAssetId?: string | null;
  maskId?: string | null;
  strength: number;
  preserveOutside: boolean;
  outputMode?: InpaintOutputMode;
  keepFullInHistory?: boolean;
}
export interface JobInpaintConfig {
  sourceAssetId: string;
  maskId: string;
  strength: number;
  preserveOutside: boolean;
  outputMode?: InpaintOutputMode;
  keepFullInHistory?: boolean;
}
export interface Preset {
  id: string; key: string; label: string; prompt: string; negativePrompt: string; enabled: boolean;
  resultAssetId: string | null; revision: number; suppressed: boolean; interpretation?: string; naturalLanguage?: string;
  designedByAi?: boolean;
  framing?: string; background?: string; width?: number | null; height?: number | null; seed?: number | null;
  detachCharacterDesign?: boolean;
  characterPosition?: CharacterPosition | null;
  basePrompt?: string;
  useCharacterCoords?: boolean;
  characters?: PresetCharacterSlot[];
  inpaint?: PresetInpaintConfig | null;
}
export interface Project {
  id: string; name: string; exportName: string; sheet: string; characterTags: string; negativeTags: string; characterNaturalLanguage?: string;
  folderId?: string | null; stylePresetId?: string | null;
  backgroundOverride?: BackgroundMode | null; backgroundPromptOverride?: string;
  companionCharacters?: CompanionCharacter[];
  presets: Preset[]; references: Reference[]; revision: number; createdAt: string; updatedAt: string;
  source?: string; importWarnings?: string[]; design?: CharacterDesign;
}
export interface ProjectFolder { id: string; name: string; stylePresetId?: string | null; backgroundOverride?: BackgroundMode | null; backgroundPromptOverride?: string; createdAt: string; updatedAt: string }
export type SnapshotSource = 'ai-plan' | 'manual' | 'folder-style' | 'checkpoint' | 'pre-rollback';
export interface ProjectSnapshot {
  id: string;
  projectId: string;
  folderId: string | null;
  batchId?: string | null;
  source: SnapshotSource;
  label: string;
  createdAt: string;
  project: Project;
}
export interface TrashedProjectSummary {
  id: string;
  projectId: string;
  name: string;
  folderId: string | null;
  folderName: string | null;
  presetCount: number;
  imageCount: number;
  referenceCount: number;
  deletedAt: string;
}
export interface TrashedProject extends TrashedProjectSummary {
  project: Project;
  snapshots: ProjectSnapshot[];
}
export type LlmProviderKind = 'openai-compatible' | 'gemini' | 'vertex' | 'anthropic' | 'github-copilot';
export interface CopilotAccountSummary {
  accountId: string;
  login: string;
  host: string;
  kind: string;
  authSource?: string;
  supportsInference: boolean;
  active: boolean;
}
export interface CopilotStatusSummary {
  authenticated: boolean;
  copilotAccountReady: boolean;
  login: string | null;
  authType: string | null;
  host: string | null;
  statusMessage: string | null;
  accounts: CopilotAccountSummary[];
}
export interface CopilotModelSummary {
  id: string;
  name: string;
  vendor?: string;
  supportsReasoningEffort: boolean;
  supportedServiceTiers?: string[];
}
export interface CopilotAuthFlowState {
  flowId: string;
  status: 'pending' | 'consent-required' | 'completed' | 'failed' | 'cancelled';
  userCode?: string;
  verificationUri?: string;
  expiresIn?: number;
  interval?: number;
  account?: { accountId: string; login: string; host: string };
  error?: string;
}
export type VertexAuthMode = 'api-key' | 'service-account';
export type LlmServiceTier = 'auto' | 'flex';
export type LlmReasoningEffort = 'default' | 'none' | 'low' | 'medium' | 'high';
export type GeminiSafetyThreshold = 'default' | 'BLOCK_MEDIUM_AND_ABOVE' | 'BLOCK_ONLY_HIGH' | 'BLOCK_NONE' | 'OFF';
export interface LlmProfile {
  id: string;
  name: string;
  provider: LlmProviderKind;
  baseUrl: string;
  model: string;
  keyHint: string;
  vertexAuthMode?: VertexAuthMode;
  vertexProjectId?: string;
  vertexLocation?: string;
  maxTurns: number;
  serviceTier?: LlmServiceTier;
  temperature?: number | null;
  topP?: number | null;
  maxTokens?: number | null;
  frequencyPenalty?: number | null;
  presencePenalty?: number | null;
  reasoningEffort?: LlmReasoningEffort;
  geminiSafetyThreshold?: GeminiSafetyThreshold;
  streaming?: boolean;
  isDefault: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface LlmRunStep {
  at: string;
  kind: 'info' | 'tool_call' | 'tool_result' | 'assistant' | 'error';
  projectId?: string;
  projectName?: string;
  tool?: string;
  summary: string;
}
export interface LlmChatMessage {
  role: 'user' | 'assistant';
  content: string;
  at: string;
}
export type RisuToggleControl =
  | { kind: 'group'; label: string }
  | { kind: 'groupEnd' }
  | { kind: 'divider'; label: string }
  | { kind: 'boolean'; key: string; label: string }
  | { kind: 'select'; key: string; label: string; options: string[] }
  | { kind: 'text'; key: string; label: string };
export interface RisuPromptBlock {
  type: string;
  role?: string;
  name?: string;
  text?: string;
}
export interface RisuPromptPreset {
  id: string;
  name: string;
  sourceFilename?: string;
  builtin?: boolean;
  enabled: boolean;
  controls: RisuToggleControl[];
  variables: Record<string, string>;
  blocks: RisuPromptBlock[];
  createdAt: string;
  updatedAt: string;
}
export type RisuPromptPresetSummary = Omit<RisuPromptPreset, 'blocks'> & { blockCount: number };
export interface LlmRunState {
  id: string;
  mode: 'chat' | 'single' | 'folder';
  title?: string;
  profileId: string;
  profileName: string;
  model: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted';
  startedAt: string;
  completedAt?: string;
  instruction: string;
  folderId?: string | null;
  projectId?: string;
  allowQueueGeneration: boolean;
  concurrency: number;
  targetProjectIds: string[];
  completedProjectIds: string[];
  failedProjectIds: string[];
  resumable: boolean;
  totalProjects: number;
  completedProjects: number;
  failedProjects: number;
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; cachedTokens?: number; cacheCreationTokens?: number };
  messages?: LlmChatMessage[];
  steps: LlmRunStep[];
  liveStatus?: string;
  reply: string;
  error?: string;
}
export interface Asset {
  id: string; projectId: string; presetId: string | null; filename: string; mime: string;
  width: number; height: number; size: number; createdAt: string;
  kind: 'generated' | 'imported' | 'edited' | 'reference'; url: string; stale?: boolean;
  edit?: { sourceAssetId: string; contextToken: string; summary: string; provider: 'codex-built-in' };
  generation?: { prompt: string; negativePrompt: string; seed: number; settings: Settings; accountId?: string; stylePresetId?: string | null; styleName?: string | null };
  generationSummary?: { seed: number; model: Model; accountId?: string; styleKey?: string; styleName?: string; stylePrompt?: string; stylePresetId?: string | null };
  designOutdated?: boolean;
}
export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'uncertain' | 'waiting';
export interface Job {
  id: string; batchId: string; projectId: string; presetId: string; projectName: string; presetLabel: string;
  status: JobStatus; priority?: number; error?: string; createdAt: string; startedAt?: string; completedAt?: string;
  projectRevision: number; presetRevision: number; settings: Settings; prompt: string; negativePrompt: string;
  basePrompt?: string; baseNegativePrompt?: string; characterPrompts?: CharacterPromptEntry[]; useCoords?: boolean;
  references: Reference[]; inpaint?: JobInpaintConfig; seed: number; accountId?: string; assetId?: string;
  stylePresetId?: string | null; styleName?: string | null;
}
export interface Account {
  id: string; name: string; tokenHint: string; enabled: boolean; priority: number; active: boolean | null;
  tier: number | null; quota: number | null; unavailable: boolean; anlas: number | null;
  status: 'unchecked' | 'ready' | 'exhausted' | 'invalid' | 'error'; checkedAt?: string; error?: string;
}
export type StyleGenerationSettings = Omit<Settings, 'stylePrompt' | 'qualityPrompt' | 'suffixPrompt' | 'negativePrompt'>;
export interface StylePreset { id: string; name: string; stylePrompt: string; qualityPrompt: string; suffixPrompt: string; negativePrompt: string; generation?: Partial<StyleGenerationSettings>; source?: string; raw?: unknown }
export interface GuideModule { id: string; name: string; description: string; content: string; enabled: boolean; builtin?: boolean; userEdited?: boolean; builtinVersion?: number; createdAt: string; updatedAt: string }
export interface StudioState { settings: Settings; projects: Project[]; folders: ProjectFolder[]; assets: Asset[]; jobs: Job[]; accounts: Account[]; styles: StylePreset[]; modules: GuideModule[]; masks?: InpaintMask[]; paused: boolean; activeAccountId: string | null; seenAssetIds?: string[] | null; trashedProjectCount?: number }
export type PixelArtPaletteMode = 'auto' | 'pico8' | 'gameboy' | 'nes' | 'pastel';
export type PixelArtDitherMode = 'none' | 'bayer' | 'floyd';
export type PixelArtFormat = 'webp' | 'png';
export interface PixelArtOptions {
  enabled: boolean;
  gridSize: number;
  palette: PixelArtPaletteMode;
  colors: number;
  dither: PixelArtDitherMode;
  scale: number;
  format: PixelArtFormat;
  hardAlpha?: boolean;
  outline?: boolean;
  vividness?: number;
}
export interface ExportOptions { projectIds?: string[]; presetIds?: string[]; presetKeys?: string[]; assetIds?: string[]; quality?: number; maxSide?: number; folders?: boolean; pixelArt?: PixelArtOptions }
export interface ExportFile { name: string; size: number; assetId: string }
export interface ExportResult { id: string; files: ExportFile[]; totalBytes: number; downloadUrl: string; folderPath?: string }
export interface UpdateCheckResult {
  configured: boolean; repo: string; currentVersion: string; latestVersion: string | null;
  updateAvailable: boolean; releaseUrl: string | null; releaseNotes: string | null; publishedAt: string | null; error?: string;
}
export interface StorageBucketInfo {
  count: number;
  bytes: number;
}
export interface StorageSummary {
  totalBytes: number;
  selectedAssets: StorageBucketInfo;
  referenceAssets: StorageBucketInfo;
  historyAssets: StorageBucketInfo;
  exportsCache: StorageBucketInfo;
  orphanAssets: StorageBucketInfo;
  backups: StorageBucketInfo;
  snapshots?: StorageBucketInfo;
  databaseBytes: number;
  convertibleToWebp: {
    selected: StorageBucketInfo;
    history: StorageBucketInfo;
    reference: StorageBucketInfo;
  };
}
export type StorageCleanupTarget = 'history' | 'exports' | 'orphans' | 'backups' | 'snapshots' | 'vacuum';
export interface StorageCleanupResult {
  deletedCount: number;
  freedBytes: number;
  targets: StorageCleanupTarget[];
  summary: StorageSummary;
}
export interface WebpCompressOptions {
  quality?: number;
  lossless?: boolean;
  includeSelected?: boolean;
  includeHistory?: boolean;
  includeReferences?: boolean;
}
export interface WebpCompressJobState {
  status: 'idle' | 'running' | 'completed' | 'cancelled' | 'failed';
  quality: number;
  lossless: boolean;
  total: number;
  processed: number;
  converted: number;
  skipped: number;
  failed: number;
  beforeBytes: number;
  afterBytes: number;
  freedBytes: number;
  startedAt?: string;
  completedAt?: string;
  error?: string;
}
export const WEBP_EXPORT_PRESETS = [
  { id: 'high', label: '고출력', quality: 80, maxSide: 0, summary: '품질 80 · 원본 크기', recommended: false },
  { id: 'optimized', label: '최적화', quality: 70, maxSide: 1024, summary: '품질 70 · 리사이즈 1024px', recommended: true },
  { id: 'lightweight', label: '쾌적화', quality: 50, maxSide: 768, summary: '품질 50 · 리사이즈 768px', recommended: false },
] as const;
export const DEFAULT_PIXEL_ART_OPTIONS: PixelArtOptions = {
  enabled: false,
  gridSize: 112,
  palette: 'auto',
  colors: 32,
  dither: 'bayer',
  scale: 4,
  format: 'webp',
  hardAlpha: true,
  outline: false,
  vividness: 0.35,
};
export const PIXEL_ART_PRESETS: ReadonlyArray<{
  id: string;
  label: string;
  summary: string;
  recommended?: boolean;
  options: Omit<PixelArtOptions, 'enabled'>;
}> = [
  {
    id: 'gba',
    label: 'GBA 초상화',
    summary: '112px · 32색 · Bayer · 4×',
    recommended: true,
    options: { gridSize: 112, palette: 'auto', colors: 32, dither: 'bayer', scale: 4, format: 'webp', hardAlpha: true, outline: false, vividness: 0.35 },
  },
  {
    id: 'pc98',
    label: '고화질 도트',
    summary: '160px · 48색 · Bayer · 4×',
    options: { gridSize: 160, palette: 'auto', colors: 48, dither: 'bayer', scale: 4, format: 'webp', hardAlpha: true, outline: false, vividness: 0.3 },
  },
  {
    id: 'sprite',
    label: 'RPG 스프라이트',
    summary: '72px · 24색 · 외곽선 · PNG',
    options: { gridSize: 72, palette: 'auto', colors: 24, dither: 'none', scale: 6, format: 'png', hardAlpha: true, outline: true, vividness: 0.4 },
  },
  {
    id: 'gameboy',
    label: '게임보이 4색',
    summary: '96px · DMG 4색 · Bayer',
    options: { gridSize: 96, palette: 'gameboy', colors: 4, dither: 'bayer', scale: 4, format: 'png', hardAlpha: true, outline: false, vividness: 0.45 },
  },
];
export const DEFAULT_SETTINGS: Settings = {
  stylePrompt: '', qualityPrompt: '', suffixPrompt: '', negativePrompt: '', addQualityTags: false, allowAiStyleEdit: false, allowAiCharacterPosition: false, preventDuplicateFolderPresetPoses: false, folderPoseGuardMode: 'off', allowMcpAgentCall: false, subagentProfileId: null, lockQueueSettingsOnEnqueue: true,
  model: 'v4.5-full', framing: 'upper_body', background: 'white', backgroundPrompt: '', width: 832, height: 1216,
  steps: 28, guidance: 5, cfgRescale: 0, sampler: 'k_euler_ancestral', seed: null,
  delayMs: 2000, autoSwitchAccounts: true, minQuotaPercent: 1, allowAnlas: false,
  exportQuality: 80, exportMaxSide: 0, githubRepo: 'hyo0076/nai-studio'
};
export const EMOTIONS = [
  ['neutral', '평온'], ['happy', '기쁨'], ['excited', '신남'], ['sad', '슬픔'],
  ['angry', '분노'], ['surprised', '놀람'], ['embarrassed', '부끄러움'], ['shy', '수줍음'],
  ['worried', '걱정'], ['confused', '당황'], ['disappointed', '실망'], ['contempt', '경멸'],
  ['smug', '의기양양'], ['tired', '피곤'], ['crying', '울음'], ['affectionate', '애정']
] as const;
