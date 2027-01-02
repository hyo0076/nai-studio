import { z } from 'zod';
import type { Asset, GuideModule, Job, Project, ProjectFolder, StylePreset } from '../shared/types.js';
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
  deletePresetsSchema,
  exportSchema,
  folderListSchema,
  folderSchema,
  inspectStudioSchema,
  manageQueueSchema,
  manageReferencesSchema,
  moveProjectsSchema,
  patchPresetsSchema,
  previewCompiledPromptsSchema,
  projectCreateSchema,
  readCharacterSchema,
  readModuleSchema,
  refreshQueueSchema,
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
      `${brief.instructions}\n\n[Model Prompt Rules (${brief.targetModel})]\n- Mode: ${brief.promptPolicy.mode}\n- Tag rules: ${brief.promptPolicy.tagRules.join(' ')}\n- Natural language: ${JSON.stringify(brief.promptPolicy.naturalLanguage)}\n- Eyes: ${brief.promptPolicy.eyes.join(' ')}\n\nYou are running inside Nyoru Studio's fast built-in agent. The target character's complete brief is ALREADY provided in the user message — do NOT waste turns calling list_characters/get_design_brief unless the user asks about a different character. Call read_module only when requested or relevant, lookup_prompt_tags only for uncertain tags. OUTPUT TOKEN EFFICIENCY (CRITICAL): (1) Use patch_presets instead of apply_character_plan whenever editing existing presets (addTags/removeTags/replaceTags or updating specific fields without re-outputting unchanged naturalLanguage/negativePrompt). (2) Put shared negative exclusions ONCE in top-level negativeTags and shared framing/size/background in presetDefaults — NEVER repeat identical negativePrompt across presets. (3) Non-NAI prose (design descriptions/personality & presets[].interpretation) is optional — omit or keep ultra-brief to save output tokens; keep V5 naturalLanguage concise (1-2 sentences). (4) If creating/updating 30+ presets, split into sequential batches of 20-25 presets per apply_character_plan call (Batch 2+: omit design). (5) If delegate_subagent returns subagentBlocked/refusal/abnormal finish, DO NOT halt the run: either narrow/clarify the delegated task in neutral technical terms and retry delegate_subagent at most ONCE, or finish directly yourself using studio tools (and stop delegating if retryExhausted is true). (6) Keep final Korean summary under 5-10 lines (never reprint a giant table of every preset).`,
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
      activeStylePrompts: brief.activeStylePrompts,
      settingsSummary: {
        model: settings.model,
        width: settings.width,
        height: settings.height,
        background: settings.background,
        ...(settings.background === 'custom' ? { backgroundPrompt: settings.backgroundPrompt ?? '' } : {}),
        allowAnlas: settings.allowAnlas,
        allowAiStyleEdit: settings.allowAiStyleEdit,
        stylePrompt: settings.stylePrompt,
        qualityPrompt: settings.qualityPrompt,
        suffixPrompt: settings.suffixPrompt,
        negativePrompt: settings.negativePrompt,
        addQualityTags: settings.addQualityTags,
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
      ...(brief.disabledModules.length ? { disabledModules: brief.disabledModules } : {}),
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

Always read read_character(includeBrief: true) or inspect_studio(includeBriefMeta: true) before calling apply_character_plan for any character so sourceRevision/sourceFingerprint/promptContextFingerprint are fresh.
IMPORTANT TOKEN EFFICIENCY & TIMEOUT PREVENTION:
- OUTPUT TOKEN SAVING & 1-CALL BATCH TOOLS (CRITICAL):
  1) Creating outfit variants from an existing character OR syncing preset sizes/keys across 1..200 characters? ALWAYS call clone_presets_from_character FIRST (supports targetProjectIds[] / folderId, excludeKeys[], pruneMissing: true, replaceTags up to 500 — 0 output tokens!), then call patch_presets ONLY on specific presets needing bespoke tweaks.
  2) Deleting presets across 1..200 characters? ALWAYS call delete_presets with projectIds[] (or folderId) + presetKeys[] (or keepKeys[]) in ONE call — NEVER read every character just to look up UUIDs!
  3) Assigning references 1:1 across pairs of characters (e.g. each SFW outfit -> its matching NSFW character)? ALWAYS call manage_references with pairs: [{ sourceProjectId, targetProjectId, sourcePresetKey }] in ONE call!
  4) Editing existing presets? ALWAYS use patch_presets (bulk addTags/removeTags/replaceTags or per-preset partial patches) instead of re-emitting all presets via apply_character_plan!
  5) Creating brand-new presets? Put shared framing/background/width/height/negativePrompt in presetDefaults, and put shared character exclusions ONCE in top-level negativeTags — NEVER copy-paste identical negativePrompt boilerplate into every preset.
  6) Non-NAI explanation fields (design prose & presets[].interpretation) are OPTIONAL — omit them or keep them minimal on large packs/outfit variants, and keep V5 naturalLanguage tight (1–2 concrete visual sentences).
  7) Final reply in Korean MUST be concise (5–10 lines summarizing key changes only — NEVER reprint every preset in a long list/table after saving).
- NO REDUNDANT READS (CRITICAL FOR COST):
  - Check [Current Studio Context] in the latest user message FIRST — it ALREADY includes all folder IDs and the characters in the currently open folder!
  - Use inspect_studio ONCE to gather folders, folder-filtered characters (by folderName/folderId), multiple characters' identity/outfit tags (characterFields: 'identity_only'), filtered alert/uncreated presets (presetFilter/presetKeys), ON modules (includeModules: 'enabled_full'), settings, and queue in 1 call!
  - lookup_prompt_tags supports up to 300 tags in ONE call when the local offline Danbooru dictionary is ON (30 tags for remote fallback) — batch all uncertain tags together instead of calling it 10-20 times!
  - Call preview_compiled_prompts ONLY in compact warnings-only mode (default onlyWarnings: true) for pre-flight conflict checks, or with 1-5 specific presetKeys when debugging.
- SUB-AGENT DELEGATION (when delegate_subagent is available):
  - NEVER delegate tasks solvable in 1 direct batch tool call! (Size sync / outfit clone / key pruning -> clone_presets_from_character; multi-character key deletion -> delete_presets(projectIds, presetKeys); 1:1 reference mapping -> manage_references(pairs); bulk tag replace -> patch_presets(bulk)).
  - Use delegate_subagent ONLY for genuinely large multi-character read-only audits (readOnly: true) or heavy bespoke creative rewrites across 3+ characters, delegating ONE coarse subtask per character.
  - SUB-AGENT STRIKE / REFUSAL RECOVERY: If delegate_subagent fails with subagentBlocked, refusal, or abnormal finish, NEVER stop the whole run and waste cached context! First either narrow/re-scope the delegated task with concise neutral technical instructions and re-delegate AT MOST ONCE (maxSubagentRetries: 1), OR take over directly as the main model using studio batch tools (patch_presets / apply_character_plan / clone_presets_from_character). Once retryExhausted is true, do NOT call delegate_subagent again — finish directly.
- When designing multiple characters, process ONE character at a time (read_character(includeBrief: true) -> apply_character_plan) — NEVER load full 150-preset dumps for many characters at once!
- LARGE PRESET BATCHING (CRITICAL): NEVER generate more than ~25 presets in a single apply_character_plan call! Trying to output 50–250 presets in one tool call causes upstream API/OpenRouter timeouts (~8 min limit). Whenever creating or updating 30+ presets, ALWAYS split them into sequential batches of 20–25 presets per apply_character_plan call:
  1) Batch 1: save character design + first 20–25 presets (using presetDefaults & slim optional prose).
  2) Batch 2+: omit design (already saved) and pass the next 20–25 presets directly using the sourceRevision/sourceFingerprint returned by the previous apply_character_plan call (no need to re-read between batches).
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
  const disabledModules = studio.listDisabledModules();
  const allFolders = studio.listFolders();
  const allProjects = studio.store.list<Project>('projects');
  const activeFolder = context.folderId ? allFolders.find(f => f.id === context.folderId) : null;
  let activeProject: Project | null = null;
  let activeProjectSummary = '없음';
  if (context.projectId) {
    try {
      const p = studio.project(context.projectId);
      activeProject = p;
      activeProjectSummary = `${p.name} (projectId: ${p.id}, folderId: ${p.folderId ?? 'unfiled'}, presets: ${p.presets.length})`;
    } catch { /* ignore */ }
  }
  const activeStyleInfo = (() => {
    if (activeProject) {
      const resolved = studio.resolveProjectSettings(activeProject);
      const preset = studio.resolveProjectStyle(activeProject);
      return {
        label: preset ? `캐릭터 화풍: ${preset.name}` : '전역 화풍',
        stylePrompt: resolved.stylePrompt,
        qualityPrompt: resolved.qualityPrompt,
        suffixPrompt: resolved.suffixPrompt,
        negativePrompt: resolved.negativePrompt,
      };
    }
    const folderStyle = activeFolder?.stylePresetId ? studio.store.get<StylePreset>('styles', activeFolder.stylePresetId) : null;
    if (folderStyle) {
      return {
        label: `폴더 화풍: ${folderStyle.name}`,
        stylePrompt: folderStyle.stylePrompt,
        qualityPrompt: folderStyle.qualityPrompt,
        suffixPrompt: folderStyle.suffixPrompt,
        negativePrompt: folderStyle.negativePrompt,
      };
    }
    return {
      label: '전역 화풍',
      stylePrompt: settings.stylePrompt,
      qualityPrompt: settings.qualityPrompt,
      suffixPrompt: settings.suffixPrompt,
      negativePrompt: settings.negativePrompt,
    };
  })();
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
  const clipStyle = (v: string) => {
    const trimmed = v.trim();
    if (!trimmed) return '(없음)';
    return trimmed.length > 260 ? `${trimmed.slice(0, 260)}...` : trimmed;
  };
  const activeBgInfo = (() => {
    if (activeProject) {
      const resolved = studio.resolveProjectSettings(activeProject);
      const tag = activeProject.backgroundOverride ? ' (캐릭터 강제 지정)' : '';
      return `${resolved.background}${resolved.background === 'custom' ? ` (${resolved.backgroundPrompt ?? ''})` : ''}${tag}`;
    }
    if (activeFolder?.backgroundOverride) {
      return `${activeFolder.backgroundOverride}${activeFolder.backgroundOverride === 'custom' ? ` (${activeFolder.backgroundPromptOverride ?? ''})` : ''} (폴더 강제 지정)`;
    }
    return `${settings.background}${settings.background === 'custom' ? ` (${settings.backgroundPrompt ?? ''})` : ''}`;
  })();
  return `[Current Studio Context]
- Model: ${settings.model} (${settings.model.startsWith('v5') ? 'V5: tags + separate naturalLanguage' : 'V4.5: tags-only'})
- Background mode: ${activeBgInfo}
- Recommended size: ${settings.width}x${settings.height} · Allow Anlas: ${settings.allowAnlas}
- AI Style Edit Allowed: ${settings.allowAiStyleEdit} (${settings.allowAiStyleEdit ? 'editable via update_style_prompts only if user asks' : 'READ-ONLY — do NOT modify, and NEVER negate active style terms in character/preset negatives!'})
- Active Style Prompts (${activeStyleInfo.label}, read-only reference): stylePrompt="${clipStyle(activeStyleInfo.stylePrompt)}" | qualityPrompt="${clipStyle(activeStyleInfo.qualityPrompt)}" | suffixPrompt="${clipStyle(activeStyleInfo.suffixPrompt)}" | globalNegative="${clipStyle(activeStyleInfo.negativePrompt)}"
- Folder Outfit Pose-Uniqueness Mode: ${resolveFolderPoseGuardMode(settings) !== 'off' ? 'ON (same-folder same-preset >= 70% instruction overlap is rejected by server; resets every 3 outfits)' : 'OFF'}
- Currently open folder: ${activeFolder ? `${activeFolder.name} (folderId: ${activeFolder.id})` : '미분류 (unfiled)'}
- Currently selected character: ${activeProjectSummary}
- Characters in open folder (${openFolderProjects.length}): ${openFolderCharsLine}
- All folders: ${foldersLine}
- Enabled (ON) guide modules: ${enabledModules.length ? enabledModules.map(m => `${m.name} (${m.id}): ${m.description}`).join(' | ') : '없음'}
- Disabled (OFF) guide modules (unreadable until user turns ON in [모듈] — proactively notify user if relevant to their task/troubleshooting): ${disabledModules.length ? disabledModules.map(m => `${m.name} (${m.id}): ${m.description}`).join(' | ') : '없음'}`;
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
  1) Use inspect_studio to fetch folders, characters, modules, settings, and filtered presets in ONE call (characterFields: 'identity_only' for outfit tags, presetFilter/presetKeys for targeted presets, read_module with moduleIds[]/allEnabled: true).
  2) Use batch tools directly: clone_presets_from_character(targetProjectIds[], pruneMissing), delete_presets(projectIds[], presetKeys[]), manage_references(pairs[]), patch_presets(bulk), lookup_prompt_tags(up to 300 offline tags in 1 call).
  3) NEVER call preview_compiled_prompts to paginate preset sizes (read_character & inspect_studio already include width/height/framing/naturalLanguage).
  4) Keep your final reply compact, factual, and free of filler.`;
  return prependTopSystemPrompt(studio, body);
}

const READ_ONLY_AGENT_TOOLS = new Set([
  'inspect_studio',
  'read_character',
  'preview_compiled_prompts',
  'lookup_prompt_tags',
  'read_module',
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
  const readOnly = options.readOnly === true;
  const aiBgEnabled = studio.store.settings.background === 'ai'
    || studio.store.list<StylePreset>('styles').some(s => s.generation?.background === 'ai')
    || studio.store.list<Project>('projects').some(p => p.backgroundOverride === 'ai')
    || studio.store.list<ProjectFolder>('folders').some(f => f.backgroundOverride === 'ai');
  const tools: ToolDef[] = [
    {
      name: 'inspect_studio',
      description: '★통합 배치 조회 (폴더·캐릭터 목록·여러 캐릭터 상세·ON 모듈+OFF 추천 모듈 목록·읽기 전용 화풍 포함 설정·대기열을 1회 호출로 조회): includeFolders, folderName/folderId/characterQuery, projectIds[] + characterFields("identity_only"|"compact"|"full") + presetFilter("alert"|"uncreated"|"completed")/presetKeys/presetQuery + includeBriefMeta, includeModules("list"|"enabled_full")/moduleIds[], includeSettings, includeQueue 지원',
      parameters: inlineToolSchema(inspectStudioSchema.extend({ folderId: mcpFolderId.optional() })),
    },
    {
      name: 'read_character',
      description: '캐릭터 1명(projectId) 또는 여러 명(projectIds[])의 시트·외형 태그·프리셋·레퍼런스·적용된 화풍(읽기 전용 activeStylePrompts) 및 완성/미생성/알림 상태 조회. statusFilter("alert"|"uncreated"|"completed"), presetKeys[], presetQuery, fields("full"|"compact"|"identity_only"), includeBrief: true(모델·규칙·형제포즈·ON/OFF 모듈 안내 포함) 지원',
      parameters: inlineToolSchema(readCharacterSchema),
    },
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
      description: '★초저비용 0토큰 복제/동기화 도구: 원본(sourceProjectId)의 프리셋을 단일(targetProjectId) 또는 다중(targetProjectIds[]/folderId) 캐릭터로 즉시 복제(mode: "full", excludeKeys/presetKeys/의상 치환 최대 500개)하거나 크기·구도만 동기화(mode: "layout_only")하며, pruneMissing: true로 원본에 없는 키도 일괄 정리 가능! 복장 바리에이션 제작·크기/키 통일 시 보조 에이전트 대신 반드시 이 도구를 먼저 쓰세요. (이미지·시드·레퍼런스 미복사, 자동 롤백 스냅샷 저장)',
      parameters: inlineToolSchema(clonePresetsSchema.extend({ folderId: mcpFolderId.optional() })),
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
      description: '사용자가 명시적으로 요청했을 때 캐릭터 레퍼런스(참고 이미지)를 관리. copy_from_character, add_from_preset, add_from_assets, add_from_files, update, remove 지원. projectIds/folderId 일괄 적용 외에 pairs: [{ sourceProjectId, targetProjectId, sourcePresetKey? }]로 여러 캐릭터 간 1:1 매핑 등록·복사도 1회 호출로 처리! ※ 모델별 수치: V5는 강도(strength 0~5, 기본 1)와 preferSameOutfit만 사용(fidelity 없음·무시됨), V4.5는 strength(0~1)와 fidelity(0~1) 사용 — V5에서 사용자에게 fidelity를 묻지 마세요. 요청이 없으면 임의로 건드리지 말 것',
      parameters: inlineToolSchema(manageReferencesSchema.extend({ folderId: mcpFolderId.optional() })),
    },
    {
      name: 'lookup_prompt_tags',
      description: '불확실한 NAI/Danbooru/E621 태그의 정확한 표기·뜻·별칭 조회 (로컬 오프라인 사전 ON 시 1회 최대 300개 일괄 조회 가능, 원격 폴백 시 최대 30개)',
      parameters: inlineToolSchema(tagLookupSchema),
    },
    {
      name: 'refresh_queue',
      description: '대기 중(queued/waiting)인 생성 작업들의 프롬프트·자연어·네거티브·화풍·해상도·레퍼런스·인페인트 마스크를 현재 저장된 최신 프리셋/설정으로 일괄 갱신(순서·1순위 우선순위·일시정지 상태 유지, 신규 생성 예약이나 추가 Anlas 소비 없음). 대기열을 멈춰 두고 대기 중인 프리셋을 수정한 뒤 호출하세요. scope("all"|"project"|"folder"|"job"), projectId/projectIds[], folderId, jobId 지정 가능',
      parameters: inlineToolSchema(refreshQueueSchema.extend({ folderId: mcpFolderId.optional() })),
    },
  ];
  if (mode === 'chat') {
    tools.push(
      { name: 'create_folder', description: '새 폴더 만들기', parameters: inlineToolSchema(folderSchema) },
      { name: 'move_characters', description: '지정한 캐릭터들을 폴더(또는 unfiled)로 이동', parameters: inlineToolSchema(moveProjectsSchema.extend({ folderId: mcpFolderId })) },
      { name: 'create_character', description: '새 캐릭터 생성 (이름·시트·폴더 지정 가능. 기본은 빈 프리셋으로 생성, 기본 16개 감정이 필요하면 includeDefaultPresets: true)', parameters: inlineToolSchema(projectCreateSchema.extend({ folderId: mcpFolderId.optional() })) },
      { name: 'delete_presets', description: '단일(projectId) 또는 다중(projectIds[]/folderId) 캐릭터의 프리셋 일괄 삭제. all: true, presetIds[], presetKeys[](키 이름으로 여러 복장에서 동일 프리셋 일괄 삭제!), keepKeys[](남길 키 제외 전부 삭제) 지원. 자동 롤백 스냅샷 저장', parameters: inlineToolSchema(deletePresetsSchema.extend({ folderId: mcpFolderId.optional() })) },
      { name: 'set_preset_seed', description: '사용자가 요청한 경우 특정 프리셋 시드 고정/해제', parameters: inlineToolSchema(setPresetSeedSchema) },
      { name: 'export_assets', description: '완성된 에셋 WebP ZIP 내보내기 (projectIds, presetKeys 예: ["eating","drinking"], presetIds, assetIds로 특정 프리셋만 필터링 가능)', parameters: inlineToolSchema(exportSchema) },
    );
  }
  if (studio.listEnabledModules().length > 0) {
    tools.unshift({
      name: 'read_module',
      description: 'ON 가이드 모듈 1개(moduleId), 여러 개(moduleIds[]), 또는 켜진 전체(allEnabled: true)의 본문을 한 번에 읽기 (OFF 모듈은 차단됨)',
      parameters: inlineToolSchema(readModuleSchema),
    });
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
      name: 'manage_queue',
      description: '사용자가 자동 생성 예약을 허용한 경우 대기열 제어: action="queue"(빈 프리셋 생성 예약, projectIds/presetIds/force), "pause"(일시정지), "resume"(재개), "refresh"(대기 작업 최신 프롬프트·설정으로 갱신)',
      parameters: inlineToolSchema(manageQueueSchema.extend({ folderId: mcpFolderId.optional() })),
    });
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
        description: `사용자가 지정한 경량 보조 모델(${subProfile.name} · ${subProfile.model})에게 대량 조회·검수(readOnly: true) 또는 다수 캐릭터의 창작적 문구·프롬프트 재작성을 독립 컨텍스트로 위임하고 간결한 요약만 돌려받습니다. ★주의: 크기 동기화·복장 복제·키 정리(clone_presets_from_character), 다중 캐릭터 프리셋 삭제(delete_presets), 1:1 레퍼런스 등록(manage_references pairs), 일괄 태그 치환(patch_presets bulk)처럼 배치 툴 1회로 끝나는 작업은 절대 위임하지 말고 직접 실행하세요! 보조 모델이 거부·차단(subagentBlocked)되면 전체 작업을 멈추지 말고 지시를 다듬어 최대 1회만 재위임하거나 메인 모델이 직접 스튜디오 도구로 마무리하세요. (보조 에이전트는 이미지 생성 예약 불가)`,
        parameters: inlineToolSchema(delegateSubagentSchema.extend({ folderId: mcpFolderId.optional() })),
      });
    }
  }
  return tools;
}

export interface SubagentBlockedInfo {
  failureKind: 'provider_block' | 'abnormal_finish' | 'soft_refusal' | 'empty_noop' | 'retry_exhausted' | 'provider_error';
  subagentProfile: string;
  subagentModel: string;
  retryExhausted: boolean;
  error: string;
}

export interface AgentTurnContext {
  initialFingerprints: Map<string, string>;
  agentMutatedFingerprints: Map<string, string>;
  subagentStrikeCount: number;
  lastSubagentBlocked: SubagentBlockedInfo | null;
}

export function createAgentTurnContext(studio: Studio): AgentTurnContext {
  const initialFingerprints = new Map<string, string>();
  for (const proj of studio.store.list<Project>('projects')) {
    initialFingerprints.set(proj.id, designSourceFingerprint(proj));
  }
  return {
    initialFingerprints,
    agentMutatedFingerprints: new Map(),
    subagentStrikeCount: 0,
    lastSubagentBlocked: null,
  };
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
            activeStylePrompts: brief.activeStylePrompts,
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
            ...(brief.disabledModules.length ? { disabledModules: brief.disabledModules } : {}),
          },
        };
      }
      case 'delete_presets': {
        const res = studio.deletePresetsBatch(args);
        if ('results' in res && Array.isArray(res.results)) {
          for (const row of res.results) {
            turnCtx?.agentMutatedFingerprints.set(row.projectId, row.sourceFingerprint);
          }
        } else if ('projectId' in res && 'sourceFingerprint' in res) {
          turnCtx?.agentMutatedFingerprints.set(res.projectId, res.sourceFingerprint);
        }
        return { ok: true, body: res };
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
        if ('batch' in res) {
          for (const row of res.results) {
            turnCtx?.agentMutatedFingerprints.set(row.projectId, row.sourceFingerprint);
          }
          return {
            ok: true,
            body: {
              ok: true,
              mode: res.mode,
              targetCount: res.targetCount,
              results: res.results,
            },
          };
        }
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
            pruned: res.pruned,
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
      case 'refresh_queue':
        return { ok: true, body: studio.refreshQueue(refreshQueueSchema.extend({ folderId: mcpFolderId.optional() }).parse(args ?? {})) };
      case 'manage_queue': {
        if (!allowQueueGeneration) throw new StudioError('사용자가 자동 생성 제어를 허용하지 않았습니다.', 403);
        const parsed = manageQueueSchema.extend({ folderId: mcpFolderId.optional() }).parse(args);
        if (parsed.action === 'pause') return { ok: true, body: studio.pause() };
        if (parsed.action === 'resume') return { ok: true, body: studio.resume() };
        if (parsed.action === 'refresh') {
          const { action: _action, presetIds: _presetIds, force: _force, ...refreshArgs } = parsed;
          return { ok: true, body: studio.refreshQueue(refreshArgs) };
        }
        const { action: _action, scope: _scope, projectId: _projectId, folderId: _folderId, jobId: _jobId, ...batchArgs } = parsed;
        return { ok: true, body: studio.enqueueAgent(batchSchema.parse(batchArgs)) };
      }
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
