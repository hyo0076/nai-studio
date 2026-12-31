import { z } from 'zod';
import type { Asset, GuideModule, Job, Project, StylePreset } from '../shared/types.js';
import { Studio, StudioError } from './studio.js';
import { buildDesignBrief, DESIGN_WORKFLOW } from './design-workflow.js';
import { designSourceFingerprint, promptContextFingerprint } from './design.js';
import { inlineToolSchema, mcpFolderId } from './mcp-schema.js';
import {
  addPresetPackSchema,
  agentPlanSchema,
  batchSchema,
  clonePresetsSchema,
  delegateSubagentSchema,
  exportSchema,
  folderListSchema,
  folderSchema,
  inspectStudioSchema,
  manageReferencesSchema,
  moveProjectsSchema,
  patchPresetsSchema,
  previewCompiledPromptsSchema,
  projectCreateSchema,
  readCharacterSchema,
  readModuleSchema,
  renamePresetsSchema,
  setPresetSeedSchema,
  updateStylePromptsSchema,
  validateAgentTags,
} from './validation.js';
import { BUILTIN_PRESET_CATALOG_MODULE_ID } from './preset-catalog.js';
import { lookupPromptTags, tagLookupSchema } from './tag-lookup.js';
import { inspectPromptPlan } from './prompt-policy.js';
import { resolveFolderPoseGuardMode } from './pose-policy.js';
import { previewCompiledPrompts } from './prompt-audit.js';
import type { ToolDef } from './llm-providers.js';

export function prependTopSystemPrompt(studio: Studio, body: string): string {
  const top = studio.store.settings.agentSystemPrompt?.trim();
  return top ? `${top}\n\n---\n\n${body}` : body;
}

export function buildCompactBriefForAgent(studio: Studio, project: Project) {
  const settings = studio.resolveProjectSettings(project);
  const style = studio.resolveProjectStyle(project);
  const assetIds = studio.store.listAssetIds();
  const unseenAssetIds = studio.store.unseenAssetIdSet(assetIds);
  const presetStatusSummary = studio.store.presetStatusSummary(project, assetIds, unseenAssetIds);
  const brief = buildDesignBrief(
    project,
    settings,
    studio.store.list<GuideModule>('modules'),
    style ? { id: style.id, name: style.name } : null,
    studio.folderSiblings(project),
    { assetIds, unseenAssetIds },
  );
  return {
    systemPrompt: prependTopSystemPrompt(
      studio,
      `${brief.instructions}\n\n[Model Prompt Rules (${brief.targetModel})]\n- Mode: ${brief.promptPolicy.mode}\n- Tag rules: ${brief.promptPolicy.tagRules.join(' ')}\n- Natural language: ${JSON.stringify(brief.promptPolicy.naturalLanguage)}\n- Eyes: ${brief.promptPolicy.eyes.join(' ')}\n\nYou are running inside Nyoru Studio's fast built-in agent. The target character's complete brief is ALREADY provided in the user message — do NOT waste turns calling list_characters/get_design_brief unless the user asks about a different character. Call read_module only when requested or relevant, lookup_prompt_tags only for uncertain tags. OUTPUT TOKEN EFFICIENCY (CRITICAL): (1) Use patch_presets instead of apply_character_plan whenever editing existing presets (addTags/removeTags/replaceTags or updating specific fields without re-outputting unchanged naturalLanguage/negativePrompt). (2) Put shared negative exclusions ONCE in top-level negativeTags and shared framing/size/background in presetDefaults — NEVER repeat identical negativePrompt across presets. (3) Non-NAI prose (design descriptions/personality & presets[].interpretation) is optional — omit or keep ultra-brief to save output tokens; keep V5 naturalLanguage concise (1-2 sentences). (4) If creating/updating 30+ presets, split into sequential batches of 20-25 presets per apply_character_plan call (Batch 2+: omit design). (5) Keep final Korean summary under 5-10 lines (never reprint a giant table of every preset).`,
    ),
    compactBrief: {
      projectId: brief.projectId,
      name: brief.name,
      exportName: brief.exportName,
      sourceRevision: brief.sourceRevision,
      sourceFingerprint: brief.sourceFingerprint,
      targetModel: brief.targetModel,
      promptContextFingerprint: brief.promptContextFingerprint,
      appliedStylePreset: brief.appliedStylePreset,
      settingsSummary: {
        model: settings.model,
        width: settings.width,
        height: settings.height,
        background: settings.background,
        ...(settings.background === 'custom' ? { backgroundPrompt: settings.backgroundPrompt ?? '' } : {}),
        allowAnlas: settings.allowAnlas,
        allowAiStyleEdit: settings.allowAiStyleEdit,
        allowAiCharacterPosition: Boolean(settings.allowAiCharacterPosition),
        preventDuplicateFolderPresetPoses: resolveFolderPoseGuardMode(settings) !== 'off',
        folderPoseGuardMode: resolveFolderPoseGuardMode(settings),
      },
      sheet: brief.sheet,
      existingCharacterTags: brief.existingCharacterTags,
      existingCharacterNaturalLanguage: brief.existingCharacterNaturalLanguage,
      existingNegativeTags: brief.existingNegativeTags,
      existingCompanionCharacters: brief.existingCompanionCharacters,
      existingDesign: brief.existingDesign,
      ...(brief.siblingPresetPoses ? { siblingPresetPoses: brief.siblingPresetPoses } : {}),
      presetStatusSummary,
      requiredPresets: brief.requiredPresets,
      availableModules: brief.availableModules,
    },
  };
}

/**
 * 100% static system prompt for chat mode so switching selected character/folder or toggling modules
 * between follow-up turns NEVER invalidates provider prefix caches!
 */
export function buildStaticChatSystemPrompt(studio: Studio): string {
  const body = `You are Nyoru Studio's full-capability built-in AI Agent. You can handle end-to-end A-to-Z requests across folders, characters, designs, presets, references, modules, styles, generation queue, and exports using the provided tools.

[Core Design Rules]
${DESIGN_WORKFLOW}

Always read get_design_brief before calling apply_character_plan for any character so sourceRevision/sourceFingerprint/promptContextFingerprint are fresh.
IMPORTANT TOKEN EFFICIENCY & TIMEOUT PREVENTION:
- OUTPUT TOKEN SAVING (CRITICAL):
  1) Creating an outfit variant from an existing character OR syncing preset sizes (width/height) between characters? ALWAYS call clone_presets_from_character FIRST (mode: 'layout_only' for 0-token instant size sync; mode: 'full' with copyCharacterIdentity/overrideCharacterTags/replaceTags/replaceNaturalLanguage for instant 0-token cloning of 50-200 presets!), then call patch_presets ONLY on the specific presets that need bespoke tweaks. NEVER re-type 50-200 cloned presets from scratch via apply_character_plan!
  2) Editing existing presets? ALWAYS use patch_presets (bulk addTags/removeTags/replaceTags or per-preset partial patches) instead of re-emitting all presets via apply_character_plan!
  3) Creating brand-new presets? Put shared framing/background/width/height/negativePrompt in presetDefaults, and put shared character exclusions ONCE in top-level negativeTags — NEVER copy-paste identical negativePrompt boilerplate into every preset.
  4) Non-NAI explanation fields (design prose & presets[].interpretation) are OPTIONAL — omit them or keep them minimal on large packs/outfit variants, and keep V5 naturalLanguage tight (1–2 concrete visual sentences).
  5) Final reply in Korean MUST be concise (5–10 lines summarizing key changes only — NEVER reprint every preset in a long list/table after saving).
- NO REDUNDANT READS (CRITICAL FOR COST):
  - Check [Current Studio Context] in the latest user message FIRST — it ALREADY includes all folder IDs and the characters in the currently open folder, so skip list_folders/list_characters whenever the ID is already shown there!
  - Whenever you need multiple pieces of studio info (another folder by folderName, multiple characters' identity/outfit tags, filtered alert/uncreated presets, multiple ON modules, settings/queue), call inspect_studio ONCE instead of chaining 3-6 separate list/read calls! Use characterFields: 'identity_only' when only checking outfit/identity tags across many characters, and presetFilter ('alert'/'uncreated') or presetKeys when checking specific presets!
  - read_character also supports batch projectIds[], fields ('identity_only'|'compact'|'full'), statusFilter, presetKeys, and includeBrief; read_module supports moduleIds[] or allEnabled: true.
  - Both read_character AND get_design_brief ALREADY return every preset's width, height, framing, prompt, naturalLanguage, and negativePrompt. NEVER call both read_character and get_design_brief on the same character, and NEVER call preview_compiled_prompts just to inspect sizes or paginate all presets!
  - Call preview_compiled_prompts ONLY in compact warnings-only mode (default onlyWarnings: true) for pre-flight conflict checks, or with 1-5 specific presetKeys when debugging.
- SUB-AGENT DELEGATION (when delegate_subagent is available):
  - If a task can be finished in 1-2 direct calls with clone_presets_from_character + patch_presets, do it directly instead of delegating (avoids cold cache restart overhead!).
  - When auditing/inspecting 3+ characters (readOnly: true) or doing large bespoke multi-preset rewrites, delegate ONE coarse subtask per character (do NOT split one character across 3-5 separate delegate_subagent calls).
- When designing multiple characters, process ONE character at a time (get_design_brief -> apply_character_plan) — NEVER call get_design_brief for many characters in a row before saving plans, or context tokens will snowball! For bulk folder design, the user can also use the "폴더 일괄 설계" tab where each character runs in an isolated minimal-token context.
- LARGE PRESET BATCHING (CRITICAL): NEVER generate more than ~25 presets in a single apply_character_plan call! Trying to output 50–250 presets in one tool call causes upstream API/OpenRouter timeouts (~8 min limit). Whenever creating or updating 30+ presets, ALWAYS split them into sequential batches of 20–25 presets per apply_character_plan call:
  1) Batch 1: save character design + first 20–25 presets (using presetDefaults & slim optional prose).
  2) Batch 2+: omit design (already saved) and pass the next 20–25 presets directly using the sourceRevision/sourceFingerprint returned by the previous apply_character_plan call (no need to re-call get_design_brief between batches).
  3) Continue 20–25 presets per call until every requested preset is saved, then give a brief 5–10 line Korean summary.`;
  return prependTopSystemPrompt(studio, body);
}

/**
 * Dynamic per-turn studio state snapshot attached ONLY to the latest user message,
 * keeping system + tools + prior conversation prefix 100% cache-stable!
 */
export function buildDynamicChatContextNote(studio: Studio, context: { folderId?: string | null; projectId?: string }): string {
  const settings = studio.store.settings;
  const enabledModules = studio.listEnabledModules();
  const allFolders = studio.listFolders();
  const allProjects = studio.store.list<Project>('projects');
  const activeFolder = context.folderId ? allFolders.find(f => f.id === context.folderId) : null;
  let activeProjectSummary = '없음';
  if (context.projectId) {
    try {
      const p = studio.project(context.projectId);
      activeProjectSummary = `${p.name} (projectId: ${p.id}, folderId: ${p.folderId ?? 'unfiled'}, presets: ${p.presets.length})`;
    } catch { /* ignore */ }
  }
  const openFolderId = context.folderId ?? null;
  const openFolderProjects = allProjects.filter(p => (p.folderId ?? null) === openFolderId);
  const maxListedChars = 80;
  const openFolderCharsLine = openFolderProjects.length
    ? openFolderProjects
        .slice(0, maxListedChars)
        .map(p => `${p.name}[${p.presets.length}, id:${p.id}]`)
        .join(' | ')
      + (openFolderProjects.length > maxListedChars ? ` | ...(+${openFolderProjects.length - maxListedChars} more; use inspect_studio)` : '')
    : '없음';
  const unfiledCount = allProjects.filter(p => !p.folderId).length;
  const foldersLine = allFolders.length
    ? allFolders
        .slice(0, 40)
        .map(f => `${f.name}(${f.projectCount}, id:${f.id})`)
        .join(' | ')
      + (allFolders.length > 40 ? ` | ...(+${allFolders.length - 40} more)` : '')
      + (unfiledCount > 0 ? ` | 미분류(${unfiledCount}, id:unfiled)` : '')
    : (unfiledCount > 0 ? `미분류(${unfiledCount}, id:unfiled)` : '없음');
  return `[Current Studio Context]
- Model: ${settings.model} (${settings.model.startsWith('v5') ? 'V5: tags + separate naturalLanguage' : 'V4.5: tags-only'})
- Background mode: ${settings.background}${settings.background === 'custom' ? ` (${settings.backgroundPrompt ?? ''})` : ''}
- Recommended size: ${settings.width}x${settings.height} · Allow Anlas: ${settings.allowAnlas}
- AI Style Edit Allowed: ${settings.allowAiStyleEdit}
- Folder Outfit Pose-Uniqueness Mode: ${resolveFolderPoseGuardMode(settings) !== 'off' ? 'ON (same-folder same-preset >= 70% instruction overlap is rejected by server; resets every 3 outfits)' : 'OFF'}
- Currently open folder: ${activeFolder ? `${activeFolder.name} (folderId: ${activeFolder.id})` : '미분류 (unfiled)'}
- Currently selected character: ${activeProjectSummary}
- Characters in open folder (${openFolderProjects.length}): ${openFolderCharsLine}
- All folders: ${foldersLine}
- Enabled (ON) guide modules: ${enabledModules.length ? enabledModules.map(m => `${m.name} (${m.id}): ${m.description}`).join(' | ') : '없음'}`;
}

export function buildSubagentSystemPrompt(studio: Studio, readOnly: boolean): string {
  const modeRule = readOnly
    ? 'READ-ONLY AUDIT/LOOKUP MODE: You may ONLY inspect characters, briefs, modules, tags, and compiled prompts. Do NOT attempt any write operations. Return a concise, structured Korean summary (under 1,500 chars) containing exact projectId/preset keys, counts, and concrete findings so the main agent can act immediately without re-reading everything.'
    : 'FOCUSED EXECUTION MODE: Complete ONLY the delegated edit/lookup task accurately using patch_presets (preferred for partial/bulk edits) or slim apply_character_plan (batches of 20-25 if 30+ presets, omit optional prose, put shared values in presetDefaults/negativeTags). Never modify characters or fields outside the delegated scope, and never invent style/quality/protected background tags. Return a concise Korean summary (under 1,500 chars) with exact modified projectIds, preset counts/keys, and any warnings or blockers.';
  const body = `You are a fast, lightweight sub-agent worker inside Nyoru Studio, delegated a scoped subtask by the main AI agent.

[Core Design Rules]
${DESIGN_WORKFLOW}

[Sub-Agent Directive]
${modeRule}
- CRITICAL TOKEN DISCIPLINE:
  1) Use inspect_studio to fetch multiple characters/modules/filtered presets in ONE call (use characterFields: 'identity_only' when only checking outfit tags, presetFilter/presetKeys for targeted presets, read_module with moduleIds[] or allEnabled: true).
  2) Both read_character and get_design_brief ALREADY include every preset's width, height, framing, prompt, naturalLanguage, and negativePrompt. NEVER call both on the same character, and NEVER paginate preview_compiled_prompts to check sizes!
  3) For outfit variants or size syncing from another character, ALWAYS call clone_presets_from_character FIRST (0 output tokens!), then call patch_presets ONLY on presets that truly need custom edits.
  4) Keep your final reply compact, factual, and free of filler.`;
  return prependTopSystemPrompt(studio, body);
}

const READ_ONLY_AGENT_TOOLS = new Set([
  'inspect_studio',
  'list_folders',
  'list_characters',
  'read_character',
  'get_design_brief',
  'preview_compiled_prompts',
  'lookup_prompt_tags',
  'list_modules',
  'read_module',
  'get_generation_settings',
  'get_queue_status',
]);

function stripBackgroundFromSchema(schema: Record<string, unknown>, keepBackground: boolean): Record<string, unknown> {
  if (keepBackground) return schema;
  const clone = structuredClone(schema) as Record<string, any>;
  const dropBg = (node: any) => {
    if (!node || typeof node !== 'object') return;
    if (node.properties && typeof node.properties === 'object') {
      delete node.properties.background;
      for (const child of Object.values(node.properties)) dropBg(child);
    }
    if (node.items) dropBg(node.items);
  };
  dropBg(clone);
  return clone;
}

export function buildAgentTools(
  studio: Studio,
  allowQueueGeneration: boolean,
  mode: 'chat' | 'single' | 'folder' = 'single',
  options: { allowSubagent?: boolean; readOnly?: boolean } = {},
): ToolDef[] {
  const empty = z.object({}).strict();
  const readOnly = options.readOnly === true;
  const aiBgEnabled = studio.store.settings.background === 'ai'
    || studio.store.list<StylePreset>('styles').some(s => s.generation?.background === 'ai');
  const tools: ToolDef[] = [
    {
      name: 'apply_character_plan',
      description: `캐릭터 신규 설계 또는 다수 프리셋 작성 저장. ★출력 토큰 절약: design 상세 해설·presets[].interpretation은 생략 가능, 공통 framing/width/height/negativePrompt는 최상위 presetDefaults에 1번만 작성, 공통 네거티브는 negativeTags에 1번만 작성.${aiBgEnabled ? '' : ' 현재 배경 모드가 AI 지정이 아니므로 background 필드는 절대 넣지 마세요.'} 기존 프리셋 일부 수정·태그 추가/삭제는 patch_presets 사용! 30개 이상은 20~25개씩 나눠 호출(2회차부터 design 생략). 멀티 캐릭터(1~6명)는 companionCharacters + presets[].basePrompt + presets[].characters[], 1명 단독·독립 장면은 detachCharacterDesign: true`,
      parameters: stripBackgroundFromSchema(inlineToolSchema(agentPlanSchema) as Record<string, unknown>, aiBgEnabled),
    },
    {
      name: 'patch_presets',
      description: `기존 프리셋을 최소 출력 토큰으로 부분/일괄 수정 (생략한 prompt·naturalLanguage·negativePrompt·interpretation 100% 보존!). bulk(all/presetKeys/presetIds)로 태그 일괄 추가(addTags)·삭제(removeTags)·치환(replaceTags)·구도·크기·인페인트 일괄 적용, patches[]로 개별 프리셋의 바꿀 필드만 핀포인트 수정.${aiBgEnabled ? '' : ' 현재 배경 모드가 AI 지정이 아니므로 background는 넣지 마세요.'} 수정 전 자동 롤백 스냅샷 저장`,
      parameters: stripBackgroundFromSchema(inlineToolSchema(patchPresetsSchema) as Record<string, unknown>, aiBgEnabled),
    },
    {
      name: 'clone_presets_from_character',
      description: '★초저비용 0토큰 복제/동기화 도구: 다른 캐릭터(sourceProjectId)의 프리셋(키·라벨·width/height·framing·prompt·naturalLanguage·negativePrompt 등)을 대상 캐릭터(targetProjectId)로 서버에서 즉시 복제(mode: "full", 의상 태그/자연어 일괄 치환 및 외형 복사 옵션 포함)하거나, 이미지 크기(width/height)만 1:1 동기화(mode: "layout_only")합니다. 복장 바리에이션 제작·크기 맞추기 시 수백 개 프리셋을 생으로 다시 쓰지 말고 반드시 이 도구를 먼저 쓰세요! (이미지·시드·레퍼런스는 복사하지 않음, 자동 롤백 스냅샷 저장)',
      parameters: inlineToolSchema(clonePresetsSchema),
    },
    {
      name: 'preview_compiled_prompts',
      description: '실제 NovelAI API로 전송될 최종 조립 프롬프트의 충돌(구도 밖 하의/신발 누출·누드+의상 충돌·중복 태그·중복 negativePrompt·토큰 예산 초과)을 읽기 전용으로 사전 진단. 기본은 경고 있는 슬롯만 간결 조회(onlyWarnings: true)하며, 특정 1~5개 프리셋의 실제 조립 전문을 보려면 presetKeys를 지정하세요',
      parameters: inlineToolSchema(previewCompiledPromptsSchema),
    },
    {
      name: 'rename_presets',
      description: '기존 프리셋의 파일명 key(및 선택적으로 label)를 생성된 이미지·기록을 100% 유지한 채 변경. 키 변경 시 절대 delete_presets 후 새로 만들지 말고 이 도구를 사용하세요.',
      parameters: inlineToolSchema(renamePresetsSchema),
    },
    {
      name: 'manage_references',
      description: '사용자가 명시적으로 요청했을 때 캐릭터 레퍼런스(참고 이미지)를 관리. 다른 캐릭터의 레퍼런스 복사(copy_from_character), 프리셋 결과 이미지 등록(add_from_preset), 스튜디오 에셋 ID로 추가(add_from_assets), 로컬 이미지 파일 추가(add_from_files), 모드·강도·충실도·같은 의상·활성화 변경(update), 제거(remove). projectIds 또는 folderId(폴더 UUID 또는 unfiled)로 여러 캐릭터에 일괄 적용 가능. 요청이 없으면 임의로 건드리지 말 것',
      parameters: inlineToolSchema(manageReferencesSchema.extend({ folderId: mcpFolderId.optional() })),
    },
    {
      name: 'lookup_prompt_tags',
      description: '불확실한 NAI/Danbooru 태그(1~30개)의 정확한 표기·뜻·별칭 조회',
      parameters: inlineToolSchema(tagLookupSchema),
    },
    {
      name: 'inspect_studio',
      description: '★통합 배치 조회 (1회 호출로 여러 조회 묶기): 폴더 목록(includeFolders), 폴더 이름/ID별 캐릭터 요약(folderName/folderId/characterQuery), 여러 캐릭터 상세·외형·필터링된 프리셋(projectIds[], characterFields: "identity_only"|"compact"|"full", presetFilter: "alert"|"uncreated"|"completed", presetKeys, presetQuery, includeBriefMeta), ON 모듈 본문(includeModules: "list"|"enabled_full" 또는 moduleIds[]), 설정(includeSettings), 대기열(includeQueue)을 한 번에 조회해 호출 횟수와 토큰 절감',
      parameters: inlineToolSchema(inspectStudioSchema.extend({ folderId: mcpFolderId.optional() })),
    },
    {
      name: 'read_character',
      description: '캐릭터 1명(projectId) 또는 여러 명(projectIds[])의 시트·외형 태그·프리셋 및 완성(completed)/미생성(uncreated)/알림(hasAlert) 상태 조회. statusFilter("alert"|"uncreated"|"completed"), presetKeys[], presetQuery, fields("full"|"compact"|"identity_only"), includeBrief 옵션으로 필요한 부분만 가볍게 필터링 가능',
      parameters: inlineToolSchema(readCharacterSchema),
    },
    {
      name: 'list_characters',
      description: '캐릭터 ID·이름·폴더·설계 상태·완성/미생성/알림 프리셋 개수 및 alertPresetKeys 요약 목록 조회 (folderId 생략 시 전체, 미분류는 unfiled)',
      parameters: inlineToolSchema(folderListSchema.extend({ folderId: mcpFolderId.optional() })),
    },
  ];
  if (mode === 'chat') {
    tools.unshift(
      { name: 'list_folders', description: '폴더 목록과 캐릭터 수 조회', parameters: inlineToolSchema(empty) },
      { name: 'create_folder', description: '새 폴더 만들기', parameters: inlineToolSchema(folderSchema) },
      { name: 'move_characters', description: '지정한 캐릭터들을 폴더(또는 unfiled)로 이동', parameters: inlineToolSchema(moveProjectsSchema.extend({ folderId: mcpFolderId })) },
      { name: 'create_character', description: '새 캐릭터 생성 (이름·시트·폴더 지정 가능. 기본은 빈 프리셋으로 생성, 기본 16개 감정이 필요하면 includeDefaultPresets: true)', parameters: inlineToolSchema(projectCreateSchema.extend({ folderId: mcpFolderId.optional() })) },
      { name: 'get_design_brief', description: '특정 캐릭터의 시트·모델 규칙·지문·활성 프리셋·ON 모듈 목록 조회 (apply_character_plan 전 필수)', parameters: inlineToolSchema(z.object({ projectId: z.string() }).strict()) },
      { name: 'delete_presets', description: '캐릭터의 불필요한 프리셋 삭제 (all: true로 전체 삭제 또는 presetIds 배열로 선택 삭제)', parameters: inlineToolSchema(z.object({ projectId: z.string().min(1), all: z.boolean().optional(), presetIds: z.array(z.string().min(1)).min(1).max(1000).optional() }).strict()) },
      { name: 'set_preset_seed', description: '사용자가 요청한 경우 특정 프리셋 시드 고정/해제', parameters: inlineToolSchema(setPresetSeedSchema) },
      { name: 'get_generation_settings', description: '현재 스튜디오 생성 설정·화풍·모델 확인', parameters: inlineToolSchema(empty) },
      { name: 'get_queue_status', description: '생성 대기열·계정 잔량 상태 조회', parameters: inlineToolSchema(empty) },
      { name: 'export_assets', description: '완성된 에셋 WebP ZIP 내보내기 (projectIds, presetKeys 예: ["eating","drinking"], presetIds, assetIds로 특정 프리셋만 필터링 가능)', parameters: inlineToolSchema(exportSchema) },
    );
  }
  if (studio.listEnabledModules().length > 0) {
    tools.unshift(
      {
        name: 'read_module',
        description: 'ON 가이드 모듈 1개(moduleId), 여러 개(moduleIds[]), 또는 켜진 전체(allEnabled: true)의 본문을 한 번에 읽기 (OFF 모듈은 차단됨)',
        parameters: inlineToolSchema(readModuleSchema),
      },
      ...(mode === 'chat' ? [{
        name: 'list_modules',
        description: '현재 ON(활성) 상태인 가이드 모듈 목록 조회',
        parameters: inlineToolSchema(empty),
      }] : []),
    );
  }
  if (studio.isModuleEnabled(BUILTIN_PRESET_CATALOG_MODULE_ID)) {
    tools.push({
      name: 'add_preset_pack',
      description: 'ON 카탈로그의 빈 프리셋 묶음 추가. read_module에서 packId 확인 후 최신 projectId/sourceRevision 전달. 기존 슬롯·이미지 보존, 프롬프트 작성·이미지 생성 없음',
      parameters: inlineToolSchema(addPresetPackSchema),
    });
  }
  if (studio.store.settings.allowAiStyleEdit) {
    tools.push({
      name: 'update_style_prompts',
      description: '사용자가 화풍/퀄리티 수정을 허용했으므로 요청 시 공통 화풍·퀄리티 수정 및 프리셋 저장',
      parameters: inlineToolSchema(updateStylePromptsSchema),
    });
  }
  if (allowQueueGeneration && !readOnly) {
    tools.push({
      name: 'queue_generation',
      description: '사용자가 자동 생성 예약을 허용한 경우 빈 프리셋 생성 예약',
      parameters: inlineToolSchema(batchSchema),
    });
    if (mode === 'chat') {
      tools.push(
        { name: 'pause_generation', description: '생성 대기열 일시정지', parameters: inlineToolSchema(empty) },
        { name: 'resume_generation', description: '생성 대기열 재개', parameters: inlineToolSchema(empty) },
      );
    }
  }
  if (readOnly) {
    return tools.filter(t => READ_ONLY_AGENT_TOOLS.has(t.name));
  }
  if (options.allowSubagent) {
    const subId = studio.store.settings.subagentProfileId?.trim();
    const subProfile = subId ? studio.store.getLlmProfile(subId) : undefined;
    if (subProfile) {
      tools.push({
        name: 'delegate_subagent',
        description: `사용자가 지정한 경량 보조 모델(${subProfile.name} · ${subProfile.model})에게 대량 조회·검수(readOnly: true) 또는 반복적 의상 치환·문구 다듬기·태그 정리를 독립 컨텍스트로 위임하고 간결한 요약만 돌려받습니다. 메인 대화 컨텍스트 폭발과 비용을 줄일 때 유용합니다. 단순 1~2개 필드 수정은 patch_presets를 직접 쓰고, 여러 캐릭터/수십 프리셋의 전수 조회·감사·반복 치환일 때 굵직한 단위로 위임하세요. (보조 에이전트는 이미지 생성 예약 불가)`,
        parameters: inlineToolSchema(delegateSubagentSchema.extend({ folderId: mcpFolderId.optional() })),
      });
    }
  }
  return tools;
}

export interface AgentTurnContext {
  initialFingerprints: Map<string, string>;
  agentMutatedFingerprints: Map<string, string>;
}

export function createAgentTurnContext(studio: Studio): AgentTurnContext {
  const initialFingerprints = new Map<string, string>();
  for (const proj of studio.store.list<Project>('projects')) {
    initialFingerprints.set(proj.id, designSourceFingerprint(proj));
  }
  return { initialFingerprints, agentMutatedFingerprints: new Map() };
}

export interface AgentToolExecutionResult {
  ok: boolean;
  body: unknown;
}

export async function executeAgentTool(
  studio: Studio,
  tool: string,
  args: Record<string, unknown>,
  allowQueueGeneration: boolean,
  turnCtx?: AgentTurnContext,
): Promise<AgentToolExecutionResult> {
  try {
    switch (tool) {
      case 'list_folders':
        return { ok: true, body: studio.listFolders() };
      case 'create_folder':
        return { ok: true, body: studio.createFolder(args) };
      case 'move_characters': {
        const parsed = moveProjectsSchema.extend({ folderId: mcpFolderId }).parse(args);
        return { ok: true, body: studio.moveProjects(parsed) };
      }
      case 'create_character': {
        const spec = projectCreateSchema.extend({ folderId: mcpFolderId.optional() }).parse(args);
        validateAgentTags(spec.characterTags ?? '');
        validateAgentTags(spec.negativeTags ?? '');
        validateAgentTags(spec.characterNaturalLanguage ?? '');
        for (const c of spec.companionCharacters ?? []) {
          validateAgentTags(c.characterTags ?? '');
          validateAgentTags(c.characterNaturalLanguage ?? '');
          validateAgentTags(c.negativeTags ?? '');
        }
        const created = studio.createProject({ ...spec, includeDefaultPresets: spec.includeDefaultPresets ?? false });
        const settings = studio.resolveProjectSettings(created);
        const fp = designSourceFingerprint(created);
        turnCtx?.agentMutatedFingerprints.set(created.id, fp);
        return { ok: true, body: { ...created, sourceRevision: created.revision, sourceFingerprint: fp, targetModel: settings.model, promptContextFingerprint: promptContextFingerprint(settings) } };
      }
      case 'get_design_brief': {
        const { projectId } = z.object({ projectId: z.string().min(1) }).strict().parse(args);
        const proj = studio.project(projectId);
        const settings = studio.resolveProjectSettings(proj);
        const st = studio.resolveProjectStyle(proj);
        const assetIds = studio.store.listAssetIds();
        const unseenAssetIds = studio.store.unseenAssetIdSet(assetIds);
        const presetStatusSummary = studio.store.presetStatusSummary(proj, assetIds, unseenAssetIds);
        const brief = buildDesignBrief(proj, settings, studio.store.list<GuideModule>('modules'), st ? { id: st.id, name: st.name } : null, studio.folderSiblings(proj), { assetIds, unseenAssetIds });
        turnCtx?.agentMutatedFingerprints.set(proj.id, brief.sourceFingerprint);
        return {
          ok: true,
          body: {
            projectId: brief.projectId,
            name: brief.name,
            exportName: brief.exportName,
            sourceRevision: brief.sourceRevision,
            sourceFingerprint: brief.sourceFingerprint,
            targetModel: brief.targetModel,
            promptContextFingerprint: brief.promptContextFingerprint,
            appliedStylePreset: brief.appliedStylePreset,
            background: settings.background,
            width: settings.width,
            height: settings.height,
            allowAnlas: settings.allowAnlas,
            allowAiCharacterPosition: Boolean(settings.allowAiCharacterPosition),
            preventDuplicateFolderPresetPoses: resolveFolderPoseGuardMode(settings) !== 'off',
            folderPoseGuardMode: resolveFolderPoseGuardMode(settings),
            ...(brief.siblingPresetPoses ? { siblingPresetPoses: brief.siblingPresetPoses } : {}),
            presetStatusSummary,
            sheet: brief.sheet,
            existingCharacterTags: brief.existingCharacterTags,
            existingCharacterNaturalLanguage: brief.existingCharacterNaturalLanguage,
            existingNegativeTags: brief.existingNegativeTags,
            existingCompanionCharacters: brief.existingCompanionCharacters,
            existingDesign: brief.existingDesign,
            requiredPresets: brief.requiredPresets.map(p => ({
              id: p.id,
              key: p.key,
              label: p.label,
              existingBasePrompt: p.existingBasePrompt,
              existingPrompt: p.existingPrompt,
              existingFraming: p.existingFraming,
              existingBackground: p.existingBackground,
              existingWidth: p.existingWidth,
              existingHeight: p.existingHeight,
              ...(p.existingNaturalLanguage ? { existingNaturalLanguage: p.existingNaturalLanguage } : {}),
              ...(p.existingNegativePrompt ? { existingNegativePrompt: p.existingNegativePrompt } : {}),
              detachCharacterDesign: p.detachCharacterDesign,
              characterPosition: p.characterPosition,
              useCharacterCoords: p.useCharacterCoords,
              existingCharacters: p.existingCharacters,
              hasImage: p.hasImage,
              assetStatus: p.assetStatus,
              hasAlert: p.hasAlert,
            })),
            availableModules: brief.availableModules,
          },
        };
      }
      case 'delete_presets': {
        const parsed = z.object({ projectId: z.string().min(1), all: z.boolean().optional(), presetIds: z.array(z.string().min(1)).min(1).max(1000).optional() }).strict().parse(args);
        const res = studio.deletePresets(parsed.projectId, { all: parsed.all, presetIds: parsed.presetIds });
        const latest = studio.project(parsed.projectId);
        const fp = designSourceFingerprint(latest);
        turnCtx?.agentMutatedFingerprints.set(latest.id, fp);
        return { ok: true, body: { ...res, sourceRevision: latest.revision, sourceFingerprint: fp } };
      }
      case 'rename_presets': {
        const res = studio.renamePresets(args);
        const fp = designSourceFingerprint(res.project);
        turnCtx?.agentMutatedFingerprints.set(res.project.id, fp);
        return { ok: true, body: { ok: true, projectId: res.project.id, renamed: res.renamed, sourceRevision: res.project.revision, sourceFingerprint: fp } };
      }
      case 'manage_references': {
        const parsed = manageReferencesSchema.extend({ folderId: mcpFolderId.optional() }).parse(args);
        const res = await studio.manageReferences(parsed);
        for (const t of res.targets) {
          if (t.skipped) continue;
          try {
            const latest = studio.project(t.projectId);
            turnCtx?.agentMutatedFingerprints.set(latest.id, designSourceFingerprint(latest));
          } catch { /* ignore */ }
        }
        return { ok: true, body: res };
      }
      case 'set_preset_seed': {
        const parsed = setPresetSeedSchema.parse(args);
        const preset = studio.setPresetSeed(parsed);
        const latest = studio.project(parsed.projectId);
        const fp = designSourceFingerprint(latest);
        turnCtx?.agentMutatedFingerprints.set(latest.id, fp);
        return { ok: true, body: { preset, sourceRevision: latest.revision, sourceFingerprint: fp } };
      }
      case 'list_modules':
        return { ok: true, body: { modules: studio.listEnabledModules() } };
      case 'read_module':
        return { ok: true, body: studio.readEnabledModule(args) };
      case 'add_preset_pack': {
        const result = studio.addPresetPack(args);
        turnCtx?.agentMutatedFingerprints.set(result.projectId, result.sourceFingerprint);
        return { ok: true, body: result };
      }
      case 'lookup_prompt_tags':
        return { ok: true, body: await lookupPromptTags(tagLookupSchema.parse(args), fetch, studio.tagLookupOptions()) };
      case 'apply_character_plan': {
        let candidateArgs: Record<string, unknown> = args;
        if (turnCtx && typeof args.projectId === 'string' && args.projectId.trim()) {
          try {
            const live = studio.project(args.projectId.trim());
            const liveFp = designSourceFingerprint(live);
            const expectedFp = turnCtx.agentMutatedFingerprints.get(live.id) ?? turnCtx.initialFingerprints.get(live.id);
            const externallyModified = expectedFp !== undefined && expectedFp !== liveFp;
            if (!externallyModified) {
              const liveSettings = studio.resolveProjectSettings(live);
              candidateArgs = {
                ...args,
                sourceRevision: live.revision,
                sourceFingerprint: liveFp,
                targetModel: liveSettings.model,
                promptContextFingerprint: promptContextFingerprint(liveSettings),
              };
            }
          } catch { /* let agentPlanSchema / studio.project report 404 normally */ }
        }
        const plan = agentPlanSchema.parse(candidateArgs);
        const saved = studio.saveAgentPlan(plan);
        const savedFp = designSourceFingerprint(saved);
        turnCtx?.agentMutatedFingerprints.set(saved.id, savedFp);
        return { ok: true, body: { ok: true, projectId: saved.id, revision: saved.revision, sourceRevision: saved.revision, sourceFingerprint: savedFp, presetCount: saved.presets.length, promptReview: inspectPromptPlan(plan, studio.resolveProjectSettings(saved)) } };
      }
      case 'patch_presets': {
        let candidateArgs: Record<string, unknown> = args;
        if (turnCtx && typeof args.projectId === 'string' && args.projectId.trim()) {
          try {
            const live = studio.project(args.projectId.trim());
            const liveFp = designSourceFingerprint(live);
            const expectedFp = turnCtx.agentMutatedFingerprints.get(live.id) ?? turnCtx.initialFingerprints.get(live.id);
            const externallyModified = expectedFp !== undefined && expectedFp !== liveFp;
            if (!externallyModified) {
              candidateArgs = {
                ...args,
                sourceRevision: live.revision,
                sourceFingerprint: liveFp,
              };
            }
          } catch { /* let patchPresetsSchema / studio.project report normally */ }
        }
        const res = studio.patchPresets(candidateArgs);
        const savedFp = designSourceFingerprint(res.project);
        turnCtx?.agentMutatedFingerprints.set(res.project.id, savedFp);
        return {
          ok: true,
          body: {
            ok: true,
            projectId: res.project.id,
            patchedCount: res.patchedCount,
            patchedKeys: res.patchedKeys,
            revision: res.project.revision,
            sourceRevision: res.project.revision,
            sourceFingerprint: savedFp,
          },
        };
      }
      case 'clone_presets_from_character': {
        const res = studio.clonePresetsFromCharacter(args);
        const savedFp = designSourceFingerprint(res.project);
        turnCtx?.agentMutatedFingerprints.set(res.project.id, savedFp);
        return {
          ok: true,
          body: {
            ok: true,
            projectId: res.project.id,
            mode: res.mode,
            matched: res.matched,
            updated: res.updated,
            added: res.added,
            skipped: res.skipped,
            totalPresets: res.totalPresets,
            revision: res.project.revision,
            sourceRevision: res.project.revision,
            sourceFingerprint: savedFp,
            ...('poseGuardNote' in res && res.poseGuardNote ? { poseGuardNote: res.poseGuardNote } : {}),
          },
        };
      }
      case 'inspect_studio':
        return {
          ok: true,
          body: studio.inspectStudio(args, {
            maxResponseBytes: 140_000,
            includeAssetReferenceMeta: true,
            onFingerprint: (pid, fp) => { turnCtx?.agentMutatedFingerprints.set(pid, fp); },
          }),
        };
      case 'preview_compiled_prompts':
        return { ok: true, body: previewCompiledPrompts(studio, args) };
      case 'read_character':
        return {
          ok: true,
          body: studio.readCharactersFiltered(args, {
            includeAssetReferenceMeta: true,
            onFingerprint: (pid, fp) => { turnCtx?.agentMutatedFingerprints.set(pid, fp); },
          }),
        };
      case 'list_characters': {
        const input = folderListSchema.extend({ folderId: mcpFolderId.optional() }).parse(args ?? {});
        const matching = studio.store.list<Project>('projects').filter(p => input.folderId === undefined || (p.folderId ?? null) === input.folderId);
        const offset = input.offset ?? 0;
        const sliced = matching.slice(offset, input.limit === undefined ? undefined : offset + input.limit);
        const assetIds = studio.store.listAssetIds();
        const unseenIds = studio.store.unseenAssetIdSet(assetIds);
        return {
          ok: true,
          body: sliced.map(p => {
            const summary = studio.store.presetStatusSummary(p, assetIds, unseenIds);
            return {
              id: p.id,
              name: p.name,
              folderId: p.folderId ?? null,
              presetCount: p.presets.length,
              imageCount: summary.completed,
              completedPresetCount: summary.completed,
              uncreatedPresetCount: summary.uncreated,
              alertPresetCount: summary.alert,
              ...(summary.alertKeys.length ? { alertPresetKeys: summary.alertKeys } : {}),
              referenceCount: p.references.length,
              activeReferenceCount: p.references.filter(r => r.enabled).length,
            };
          }),
        };
      }
      case 'get_generation_settings':
        return { ok: true, body: studio.store.settings };
      case 'get_queue_status':
        return { ok: true, body: { paused: studio.store.paused, jobs: studio.store.list<Job>('jobs').slice(-30).map(j => ({ id: j.id, projectName: j.projectName, presetLabel: j.presetLabel, status: j.status, error: j.error })) } };
      case 'update_style_prompts':
        return { ok: true, body: studio.updateStylePromptsByAgent(args) };
      case 'queue_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 예약을 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.enqueueAgent(batchSchema.parse(args)) };
      case 'pause_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 제어를 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.pause() };
      case 'resume_generation':
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 제어를 허용하지 않았습니다.', 403);
        return { ok: true, body: studio.resume() };
      case 'export_assets':
        return { ok: true, body: await studio.export(exportSchema.parse(args)) };
      default:
        throw new StudioError(`내장 에이전트에서 허용되지 않는 도구입니다: ${tool}`, 403);
    }
  } catch (error) {
    return { ok: false, body: { error: error instanceof Error ? error.message : '도구 실행 실패' } };
  }
}
