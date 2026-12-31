import './uv-bootstrap.js';
import express, { type Request, type Response, type NextFunction } from 'express';
import multer from 'multer';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync, unlinkSync, statSync } from 'node:fs';
import { lstat, readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z, ZodError } from 'zod';
import { BUILTIN_MODULE_VERSION, Store } from './store.js';
import { Studio, StudioError } from './studio.js';
import { EMOTIONS, type Job, type Asset, type Project, type StylePreset, type GuideModule, type InpaintMask } from '../shared/types.js';
import { name, text, settingsSchema, batchSchema, exportSchema, pixelArtPreviewSchema, projectCreateSchema, agentPlanSchema, manageReferencesSchema, mcpRunAgentSchema, validateAgentTags, folderIdSchema, folderListSchema, importCharacterFilesSchema } from './validation.js';
import { convertToPixelArt } from './pixel-art.js';
import { mcpFolderId } from './mcp-schema.js';
import { buildDesignBrief, DEFAULT_GUIDE_MODULES } from './design-workflow.js';
import { designSourceFingerprint, designStatus, promptContextFingerprint } from './design.js';
import { lookupPromptTags, tagLookupSchema } from './tag-lookup.js';
import { inspectPromptPlan } from './prompt-policy.js';
import { importPresetImage } from './codex-repair.js';
import { previewCompiledPrompts } from './prompt-audit.js';
import { createHttpMcp } from './http-mcp.js';
import { checkGithubUpdate, applyGithubUpdate } from './updater.js';
import { LlmAgentManager, llmProfileCreateSchema, llmProfilePatchSchema, validateLlmBaseUrlError } from './llm-agent.js';
import { parseRisuPresetFile, renderRisuPresetPrompt } from './risup.js';
import { inspectStudioStorage, cleanupStudioStorage, WebpCompressionManager } from './storage-cleanup.js';
import { loadHexToken, redactSecrets, sameSecret } from './security.js';
import { UUID_PATTERN, assertRealFileInsideDir, isPathInsideDir, readBoundedLocalFile, resolveInsideDir } from './path-safety.js';
import { streamZip64Store } from './zip64-stream.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const PORT = Number(process.env.NAI_STUDIO_PORT ?? 3210);
export const DATA_DIR = process.env.NAI_STUDIO_DATA_DIR ?? path.join(ROOT, 'data');
const PKG_VERSION = (() => { try { return (JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as { version?: string }).version ?? '0.3.3'; } catch { return '0.3.3'; } })();

function createMemoryUpload(maxFileBytes: number, maxTotalBytes: number, maxFiles: number) {
  const uploadTotals = new WeakMap<Request, number>();
  const storage: multer.StorageEngine = {
    _handleFile(req, file, callback) {
      const chunks: Buffer[] = [];
      let size = 0;
      let done = false;
      file.stream.on('data', (chunk: Buffer) => {
        if (done) return;
        size += chunk.length;
        const total = (uploadTotals.get(req) ?? 0) + chunk.length;
        uploadTotals.set(req, total);
        if (size > maxFileBytes || total > maxTotalBytes) {
          done = true;
          chunks.length = 0;
          file.stream.resume();
          callback(new multer.MulterError('LIMIT_FILE_SIZE'));
          return;
        }
        chunks.push(chunk);
      });
      file.stream.on('end', () => { if (!done) { done = true; callback(null, { buffer: Buffer.concat(chunks), size }); } });
      file.stream.on('error', error => { if (!done) { done = true; callback(error); } });
    },
    _removeFile(_req, file, callback) {
      delete (file as Partial<Express.Multer.File>).buffer;
      callback(null);
    },
  };
  return multer({ storage, limits: { fileSize: maxFileBytes, files: maxFiles, fields: 10, fieldSize: 1024 * 1024 } });
}

const ALLOWED_IMPORT_EXT_RE = /\.(png|charx|json|txt|md|tar|zip)$/i;
const MAX_IMPORT_FILE_BYTES = 200 * 1024 * 1024;
const MAX_IMPORT_BATCH_BYTES = 500 * 1024 * 1024;

async function readSafeImportFile(filename: string, maxFileBytes: number, remainingBatchBytes: number): Promise<Buffer> {
  try {
    const { buffer } = await readBoundedLocalFile(filename, {
      allowedExtRe: ALLOWED_IMPORT_EXT_RE,
      maxBytes: maxFileBytes,
      maxBatchRemainingBytes: remainingBatchBytes,
      messages: {
        invalidPath: '파일 경로는 이 PC의 절대 경로여야 합니다.',
        invalidExt: '지원하지 않는 가져오기 형식입니다.',
        notFound: '가져올 파일을 찾을 수 없습니다.',
        invalidTarget: '지원하지 않는 가져오기 파일 대상입니다.',
        tooLarge: '200MB 이하의 파일만 가져올 수 있습니다.',
        batchTooLarge: '한 번에 최대 500MB까지 가져올 수 있습니다.',
        changed: '파일이 읽는 도중 변경되었습니다. 다시 시도하세요.',
      },
    });
    return buffer;
  } catch (error) {
    if (error instanceof StudioError) throw error;
    const status = (error as { status?: number }).status;
    if (status) throw new StudioError(error instanceof Error ? error.message : '파일을 읽을 수 없습니다.', status);
    throw error;
  }
}
export function integrationInfo(port = PORT) {
  const script=path.join(ROOT,'dist','server','mcp.js');
  return { name:'nai-studio',url:`http://127.0.0.1:${port}`,command:process.execPath,args:[script],
    codexConfig:`[mcp_servers.nai-studio]\ncommand = ${JSON.stringify(process.execPath)}\nargs = [${JSON.stringify(script)}]\nstartup_timeout_sec = 30\ntool_timeout_sec = 120\n`,
    antigravityConfig:JSON.stringify({mcpServers:{'nai-studio':{command:process.execPath,args:[script]}}},null,2),
    instructions:'V4.5는 NAI/Danbooru 태그 전용, V5는 태그와 별도 자연어 문장으로 작성합니다. 불확실한 태그는 lookup_prompt_tags에서 뜻과 별칭을 확인합니다. 디자인은 연결한 Codex·RisuAI·Antigravity의 AI가 담당합니다. get_design_brief로 시트 전체를 읽고 외형·의상·성격의 구체적인 디자인과 모든 활성 감정의 개별 프롬프트·개별 구도(framing)·개별 해상도(width/height)를 작성한 뒤 생성합니다. 짧은 설명도 구체적인 디자인으로 발전시키며, 눈매·눈동자·눈 크기를 가장 중요한 식별 특징으로 설계합니다. 고정된 눈 구조와 감정별 시선·눈뜸은 구분합니다. AI는 화풍 수정이 허용되지 않은 경우 사용자 화풍·품질 설정을 수정할 수 없습니다. Gemini Canvas 직접 연결은 제공하지 않습니다.',
    examplePrompt:'현재 모델에 맞춰 V4.5는 태그만, V5는 태그와 별도 naturalLanguage 문장으로 작성해. 태그와 설명 문장을 섞지 말고 불확실한 단어는 lookup_prompt_tags로 확인해. Nyoru Studio의 캐릭터마다 get_design_brief로 시트 전체를 읽고, 짧은 설명도 구체적인 헤어·눈·얼굴·의상·식별 디테일로 발전시켜 줘. 눈을 가장 중요한 식별 특징으로 다루고, 눈동자 색뿐 아니라 눈 크기·비율·눈매·눈꺼풀선과 홍채·동공의 핵심 특징을 이 캐릭터에 맞게 구체적으로 정해 줘. 고정된 눈 구조를 유지하면서 시선·눈뜸·눈썹은 감정마다 설계하고, 각 프리셋의 구도(framing)와 크기(width/height)도 장면에 맞게 개별 지정해 줘. 명시된 사실과 네가 추론한 디자인을 구분하고, 감정 키는 유지하면서 모든 활성 감정의 해석과 표정·행동 프롬프트를 그 캐릭터 성격에 맞게 새로 설계해. targetModel/promptContextFingerprint/sourceRevision/sourceFingerprint와 완전한 design을 포함해 apply_character_plan으로 저장한 뒤 비어 있는 활성 프리셋을 한 장씩 순차 생성해. 주인님의 화풍·품질을 유지하고, 자동 검수·후보 선별·기존 이미지 재생성은 하지 마.' };
}

function openLocalFolder(folderPath: string) {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const child = spawn(command, [folderPath], { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

export function createApp(studio: Studio, options: { port?: number; automationToken?: string; shutdown?: () => void; llmAgent?: LlmAgentManager; openFolder?: (folderPath: string) => void } = {}) {
  const app=express(),csrf=randomBytes(32).toString('hex');
  const automationToken=options.automationToken!==undefined
    ? options.automationToken.trim()
    : loadHexToken(studio.store.dataDir,'mcp-token','MCP 연결 인증 파일이 손상되었습니다.');
  if(!automationToken)throw new Error('자동화 인증 토큰이 비어 있습니다.');
  const llmAgent=options.llmAgent??new LlmAgentManager({selfPort:options.port});
  const webpCompressor=new WebpCompressionManager();
  const httpMcp=createHttpMcp(studio.store.dataDir,(tool,args)=>runAutomation(studio,tool,args,llmAgent));
  app.disable('x-powered-by');
  app.use((req,res,next)=>{
    const host=/^(127\.0\.0\.1|localhost|\[::1\])(?::([1-9][0-9]{0,4}))?$/i.exec(req.headers.host??'');
    if(!host||(host[2]&&Number(host[2])>65535))return res.status(403).json({error:'로컬 PC에서만 접근할 수 있습니다.'});
    res.setHeader('X-Content-Type-Options','nosniff');res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Content-Security-Policy',"default-src 'self'; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'");
    if(req.path.startsWith('/api/')||req.path.startsWith('/automation/'))res.setHeader('Cache-Control','no-store');
    next();
  });
  // Only the authenticated MCP URL accepts RisuAI origins. Browser APIs retain their existing origin and CSRF checks.
  app.use('/mcp',httpMcp.router);
  app.use((req,res,next)=>{
    const origin=req.get('origin');
    if(origin){try{const u=new URL(origin);if(u.origin!==origin||!['127.0.0.1','localhost','[::1]'].includes(u.hostname)||!['http:','https:'].includes(u.protocol))return res.status(403).json({error:'허용되지 않은 요청 출처입니다.'});}catch{return res.status(403).json({error:'올바르지 않은 요청 출처입니다.'});}}
    const fetchSite=req.get('sec-fetch-site')?.toLowerCase();
    if(fetchSite==='cross-site'&&((req.path.startsWith('/api/')&&req.path!=='/api/health')||req.path.startsWith('/automation/')))return res.status(403).json({error:'허용되지 않은 요청 출처입니다.'});
    next();
  });
  app.use(express.json({limit:'12mb'}));
  app.get('/api/health',(_req,res)=>res.json({ok:true,name:'Nyoru Studio',version:PKG_VERSION}));
  app.get('/api/session',(_req,res)=>res.json({csrfToken:csrf}));
  app.use('/api',(req,res,next)=>{if(['GET','HEAD','OPTIONS'].includes(req.method))return next();if(!sameSecret(req.get('x-studio-csrf')??'',csrf))return res.status(403).json({error:'화면 연결이 만료되었습니다. 새로고침해 주세요.'});next();});
  app.get('/api/state',(req,res)=>{
    const ver=String(studio.store.stateVersion);
    res.setHeader('X-Studio-State-Version',ver);
    res.setHeader('Vary','Accept-Encoding');
    if(req.query.since!==undefined&&String(req.query.since)===ver)return res.status(204).end();
    if(/\bgzip\b/i.test(req.get('accept-encoding')??'')){
      res.setHeader('Content-Encoding','gzip');
      res.type('application/json').send(studio.store.serializedStateGzip());
      return;
    }
    res.type('application/json').send(studio.store.serializedState());
  });
  app.get('/api/assets/:id',(req,res)=>{
    const asset=studio.store.get<Asset>('assets',String(req.params.id));
    if(!asset)throw new StudioError('이미지를 찾을 수 없습니다.',404);
    res.json(asset);
  });
  app.post('/api/shutdown',(_req,res)=>{if(!options.shutdown)throw new StudioError('이 서버에서는 종료 명령을 사용할 수 없습니다.',503);res.json({ok:true});setTimeout(options.shutdown,150).unref();});
  app.get('/api/integration',(_req,res)=>res.json(integrationInfo(options.port)));
  app.post('/api/integration/risuai',(req,res)=>res.json(httpMcp.integration(req.socket.localPort??options.port??PORT)));
  app.get('/api/folders',(_req,res)=>res.json(studio.listFolders()));
  app.post('/api/folders',(req,res)=>res.status(201).json(studio.createFolder(req.body)));
  app.patch('/api/folders/:id',(req,res)=>res.json(studio.updateFolder(String(req.params.id),req.body)));
  app.post('/api/folders/:id/style',(req,res)=>{const fid=String(req.params.id);res.json(studio.applyFolderStyle(fid==='unfiled'?null:fid,req.body));});
  app.get('/api/folders/:id/snapshots',(req,res)=>{const fid=String(req.params.id);res.json(studio.listFolderRollbackSummary(fid==='unfiled'?null:fid));});
  app.post('/api/folders/:id/snapshots',(req,res)=>{const fid=String(req.params.id);res.status(201).json(studio.createFolderCheckpoint(fid==='unfiled'?null:fid,req.body));});
  app.post('/api/folders/:id/rollback',(req,res)=>{const fid=String(req.params.id);res.json(studio.rollbackFolder(fid==='unfiled'?null:fid,req.body));});
  app.delete('/api/folders/:id',(req,res)=>res.json(studio.deleteFolder(String(req.params.id),req.query.deleteProjects==='1')));
  app.post('/api/projects/move',(req,res)=>res.json(studio.moveProjects(req.body)));
  app.get('/api/projects/:id',(req,res)=>res.json(studio.project(String(req.params.id))));
  app.get('/api/projects/:id/design-brief',(req,res)=>{const proj=studio.project(String(req.params.id));const st=studio.resolveProjectStyle(proj);const assetIds=studio.store.listAssetIds();const unseenAssetIds=studio.store.unseenAssetIdSet(assetIds);res.json(buildDesignBrief(proj,studio.resolveProjectSettings(proj),studio.store.list<GuideModule>('modules'),st?{id:st.id,name:st.name}:null,studio.folderSiblings(proj),{assetIds,unseenAssetIds},studio.store.list<InpaintMask>('masks')));});
  app.get('/api/projects/:id/snapshots',(req,res)=>res.json(studio.listProjectSnapshots(String(req.params.id))));
  app.post('/api/projects/:id/snapshots',(req,res)=>res.status(201).json(studio.createProjectCheckpoint(String(req.params.id),req.body)));
  app.post('/api/projects/:id/rollback',(req,res)=>res.json(studio.rollbackProject(String(req.params.id),req.body)));
  app.post('/api/projects',(req,res)=>res.status(201).json(studio.createProject(req.body)));
  app.patch('/api/projects/:id',(req,res)=>res.json(studio.updateProject(String(req.params.id),req.body)));
  app.post('/api/projects/:id/references/from-assets',async(req,res)=>res.status(201).json(await studio.addReferencesFromAssets(String(req.params.id),req.body)));
  app.delete('/api/projects/:id',(req,res)=>res.json(studio.deleteProject(String(req.params.id))));
  app.get('/api/trash/projects',(_req,res)=>res.json(studio.listTrashedProjects()));
  app.post('/api/trash/projects/:id/restore',(req,res)=>res.json(studio.restoreTrashedProject(String(req.params.id))));
  app.delete('/api/trash/projects/:id',(req,res)=>res.json(studio.purgeTrashedProject(String(req.params.id))));
  app.post('/api/trash/projects/empty',(_req,res)=>res.json(studio.emptyTrash()));
  app.post('/api/projects/:id/presets',(req,res)=>res.status(201).json(studio.addPreset(String(req.params.id),req.body)));
  app.post('/api/projects/:id/presets/delete',(req,res)=>{const spec=z.object({all:z.boolean().optional(),presetIds:z.array(name).min(1).max(1000).optional()}).strict().refine(v=>v.all===true||(v.presetIds&&v.presetIds.length>0),'삭제할 프리셋을 지정하세요.').parse(req.body);res.json(studio.deletePresets(String(req.params.id),spec));});
  app.post('/api/projects/:id/inpaint/batch',(req,res)=>res.json(studio.applyInpaintBatch(String(req.params.id),req.body)));
  app.get('/api/masks',(_req,res)=>res.json(studio.store.list<InpaintMask>('masks')));
  app.post('/api/masks',async(req,res)=>res.status(201).json(await studio.createMask(req.body)));
  app.patch('/api/masks/:id',async(req,res)=>res.json(await studio.updateMask(String(req.params.id),req.body)));
  app.delete('/api/masks/:id',(req,res)=>res.json(studio.deleteMask(String(req.params.id))));
  app.patch('/api/projects/:id/presets/:presetId',(req,res)=>res.json(studio.updatePreset(String(req.params.id),String(req.params.presetId),req.body)));
  app.delete('/api/projects/:id/presets/:presetId',(req,res)=>{studio.deletePreset(String(req.params.id),String(req.params.presetId));res.json({ok:true});});
  app.post('/api/generate',(req,res)=>res.json(studio.enqueue(req.body)));
  app.post('/api/queue/pause',(_req,res)=>res.json(studio.pause()));
  app.post('/api/queue/resume',(_req,res)=>res.json(studio.resume()));
  app.post('/api/queue/clear',(req,res)=>{const spec=z.object({scope:z.enum(['all','active','history','project','folder']),projectId:name.optional(),folderId:folderIdSchema.optional(),activeOnly:z.boolean().optional()}).strict().parse(req.body);res.json(studio.clearJobs(spec));});
  app.post('/api/queue/prioritize',(req,res)=>{const spec=z.object({scope:z.enum(['job','project']),jobId:name.optional(),projectId:name.optional()}).strict().parse(req.body);res.json(studio.prioritizeJobs(spec));});
  app.post('/api/queue/:id/cancel',(req,res)=>res.json(studio.cancelJob(String(req.params.id))));
  app.delete('/api/queue/:id',(req,res)=>res.json(studio.deleteJob(String(req.params.id))));
  app.post('/api/queue/:id/retry',(req,res)=>res.json(studio.retryJob(String(req.params.id))));
  app.post('/api/settings',(req,res)=>res.json(studio.saveSettings(req.body)));
  app.get('/api/update-check',async(req,res)=>res.json(await checkGithubUpdate(ROOT,studio.store.settings.githubRepo,req.query.force==='1')));
  app.post('/api/update-apply',async(_req,res)=>res.json(await applyGithubUpdate(ROOT,studio.store.settings.githubRepo)));
  app.post('/api/styles/:id/apply',(req,res)=>res.json(studio.applyStyle(String(req.params.id))));
  const styleGenerationSchema=settingsSchema.omit({stylePrompt:true,qualityPrompt:true,suffixPrompt:true,negativePrompt:true}).partial();
  app.post('/api/styles',(req,res)=>{const spec=z.object({name,stylePrompt:text,qualityPrompt:text,suffixPrompt:text,negativePrompt:text,generation:styleGenerationSchema.optional()}).strict().parse(req.body);res.json(studio.store.put('styles',{...spec,id:randomBytes(16).toString('hex')}));});
  app.delete('/api/styles/:id',(req,res)=>{studio.store.remove('styles',String(req.params.id));res.json({ok:true});});
  app.post('/api/modules',(req,res)=>{const spec=z.object({name,description:z.string().max(1000).optional(),content:z.string().max(100000),enabled:z.boolean().optional()}).strict().parse(req.body);const ts=new Date().toISOString();res.status(201).json(studio.store.put<GuideModule>('modules',{id:randomBytes(16).toString('hex'),name:spec.name,description:spec.description?.trim()??'',content:spec.content,enabled:spec.enabled??true,builtin:false,createdAt:ts,updatedAt:ts}));});
  app.patch('/api/modules/:id',(req,res)=>{const modId=String(req.params.id);const existing=studio.store.get<GuideModule>('modules',modId);if(!existing)throw new StudioError('모듈을 찾을 수 없습니다.',404);const patch=z.object({name:name.optional(),description:z.string().max(1000).optional(),content:z.string().max(100000).optional(),enabled:z.boolean().optional()}).strict().parse(req.body);const userEdited=existing.builtin?(existing.userEdited||(patch.content!==undefined&&patch.content!==existing.content)):undefined;res.json(studio.store.put<GuideModule>('modules',{...existing,...patch,id:existing.id,builtin:existing.builtin,...(existing.builtin?{userEdited,builtinVersion:existing.builtinVersion}:{}),updatedAt:new Date().toISOString()}));});
  app.post('/api/modules/:id/reset',(req,res)=>{const modId=String(req.params.id);const def=DEFAULT_GUIDE_MODULES.find(m=>m.id===modId);if(!def)throw new StudioError('기본값으로 복원할 수 있는 내장 모듈이 아닙니다.',400);const existing=studio.store.get<GuideModule>('modules',modId);const ts=new Date().toISOString();res.json(studio.store.put<GuideModule>('modules',{...def,userEdited:false,builtinVersion:BUILTIN_MODULE_VERSION,createdAt:existing?.createdAt??ts,updatedAt:ts}));});
  app.delete('/api/modules/:id',(req,res)=>{const modId=String(req.params.id);const existing=studio.store.get<GuideModule>('modules',modId);if(!existing)throw new StudioError('모듈을 찾을 수 없습니다.',404);if(existing.builtin)throw new StudioError('내장 모듈은 삭제할 수 없습니다. 대신 비활성화하거나 내용을 수정해 주세요.',400);studio.store.remove('modules',modId);res.json({ok:true});});
  app.post('/api/accounts',(req,res)=>{const data=z.object({name,token:z.string().trim().min(8).max(4096)}).strict().parse(req.body);res.status(201).json(studio.store.addAccount(data.name,data.token));});
  app.patch('/api/accounts/:id',(req,res)=>{const data=z.object({name:name.optional(),enabled:z.boolean().optional(),priority:z.number().int().min(0).max(999).optional()}).strict().parse(req.body);studio.store.updateAccount(String(req.params.id),data);res.json(studio.store.accounts().find(a=>a.id===req.params.id));});
  app.delete('/api/accounts/:id',(req,res)=>{const accountId=String(req.params.id);if(studio.store.list<Job>('jobs').some(j=>j.status==='running'&&j.accountId===accountId))throw new StudioError('이 계정의 생성이 끝난 뒤 삭제해 주세요.');studio.store.remove('accounts',accountId);if(studio.store.meta('activeAccountId')===accountId)studio.store.setMeta('activeAccountId',studio.store.accounts().find(a=>a.enabled)?.id??null);res.json({ok:true});});
  app.post('/api/accounts/:id/check',async(req,res)=>res.json(await studio.checkAccount(String(req.params.id))));
  app.post('/api/accounts/:id/activate',(req,res)=>{const a=studio.store.accounts().find(a=>a.id===req.params.id);if(!a)throw new StudioError('계정을 찾을 수 없습니다.',404);studio.store.setMeta('activeAccountId',a.id);res.json(a);});
  // Browser-only built-in Direct API AI Agent endpoints (strictly isolated from external MCP & /automation).
  app.get('/api/llm/profiles',(_req,res)=>res.json(studio.store.listLlmProfiles()));
  app.post('/api/llm/profiles',(req,res)=>{const spec=llmProfileCreateSchema.parse(req.body);if(options.port!==undefined&&((spec.provider!=='vertex'&&spec.provider!=='github-copilot')||spec.baseUrl)){const err=validateLlmBaseUrlError(spec.baseUrl,options.port);if(err)throw new StudioError(err,400);}res.status(201).json(studio.store.addLlmProfile(spec));});
  app.patch('/api/llm/profiles/:id',(req,res)=>{const patch=llmProfilePatchSchema.parse(req.body);if(options.port!==undefined&&patch.baseUrl){const err=validateLlmBaseUrlError(patch.baseUrl,options.port);if(err)throw new StudioError(err,400);}res.json(studio.store.updateLlmProfile(String(req.params.id),patch));});
  app.delete('/api/llm/profiles/:id',(req,res)=>{studio.store.deleteLlmProfile(String(req.params.id));res.json({ok:true});});
  app.post('/api/llm/profiles/:id/test',async(req,res)=>res.json(await llmAgent.testProfile(studio,String(req.params.id))));
  app.get('/api/llm/copilot/status',async(_req,res)=>res.json(await llmAgent.copilotStatus(studio)));
  app.post('/api/llm/copilot/auth/start',async(_req,res)=>res.status(201).json(await llmAgent.copilotStartAuth(studio)));
  app.get('/api/llm/copilot/auth/:flowId',(req,res)=>res.json(llmAgent.copilotGetAuthFlow(studio,String(req.params.flowId))));
  app.post('/api/llm/copilot/auth/:flowId/cancel',async(req,res)=>res.json(await llmAgent.copilotCancelAuthFlow(studio,String(req.params.flowId))));
  app.post('/api/llm/copilot/auth/logout',async(_req,res)=>res.json(await llmAgent.copilotLogout(studio)));
  app.post('/api/llm/copilot/models',async(req,res)=>{
    const body=z.object({profileId:name.optional(),token:z.string().max(16384).optional()}).strict().parse(req.body??{});
    res.json(await llmAgent.copilotListModels(studio,body));
  });
  app.get('/api/llm/runs',(_req,res)=>res.json(llmAgent.listRuns(studio)));
  app.delete('/api/llm/runs',(_req,res)=>res.json(llmAgent.clearRuns(studio)));
  app.post('/api/llm/runs',(req,res)=>res.status(201).json(llmAgent.startRun(studio,req.body)));
  app.get('/api/llm/runs/:id',(req,res)=>res.json(llmAgent.getRun(studio,String(req.params.id))));
  app.delete('/api/llm/runs/:id',(req,res)=>{llmAgent.deleteRun(studio,String(req.params.id));res.json({ok:true});});
  app.post('/api/llm/runs/:id/message',(req,res)=>res.json(llmAgent.sendMessage(studio,String(req.params.id),req.body)));
  app.post('/api/llm/runs/:id/undo',(req,res)=>res.json(llmAgent.undoChatTurn(studio,String(req.params.id),req.body)));
  app.post('/api/llm/runs/:id/cancel',(req,res)=>res.json(llmAgent.cancelRun(studio,String(req.params.id))));
  app.post('/api/llm/runs/:id/resume',(req,res)=>res.json(llmAgent.resumeRun(studio,String(req.params.id))));
  const importUpload=createMemoryUpload(200*1024*1024,500*1024*1024,110);
  const assetUpload=createMemoryUpload(32*1024*1024,32*1024*1024,1);
  const presetUpload=createMemoryUpload(16*1024*1024,16*1024*1024,1);
  app.use('/api/import',(req,res,next)=>{if(Number(req.headers['content-length']??0)>500*1024*1024)return res.status(413).json({error:'한 번에 최대 500MB까지 가져올 수 있습니다.'});next();});
  app.post('/api/import',importUpload.array('files',110),async(req,res)=>{
    const rawFolderId=req.body.folderId;
    const folderId=folderIdSchema.parse(rawFolderId===undefined||rawFolderId===''||rawFolderId==='null'?null:rawFolderId);
    if(folderId)studio.folder(folderId);
    const all={projects:[] as Project[],styles:[] as StylePreset[],warnings:[] as string[]};
    for(const file of (req.files as Express.Multer.File[]??[])){try{const result=await studio.importFile(Buffer.from(file.originalname,'latin1').toString('utf8'),file.buffer,folderId);all.projects.push(...result.projects);all.styles.push(...result.styles);all.warnings.push(...result.warnings);}catch(e){all.warnings.push(`${file.originalname}: ${e instanceof Error?e.message:'불러오기 실패'}`);}}
    res.json(all);
  });
  app.use('/api/projects/:id/assets',(req,res,next)=>{if(req.method==='POST'&&Number(req.headers['content-length']??0)>34*1024*1024)return res.status(413).json({error:'파일 크기가 허용 제한(32MB)을 넘었습니다.'});next();});
  app.post('/api/projects/:id/assets',assetUpload.single('file'),async(req,res)=>{
    if(!req.file)throw new StudioError('이미지 파일을 선택하세요.');
    const kind=z.enum(['imported','reference','edited']).parse(req.body.kind??'imported');
    const origName=Buffer.from(req.file.originalname,'latin1').toString('utf8');
    res.status(201).json(await studio.saveAsset(String(req.params.id),req.body.presetId||null,req.file.buffer,kind,origName,kind!=='reference'));
  });
  // Browser-only RisuAI prompt preset (.risup/.risupreset/.json) & variable controller endpoints (isolated from MCP)
  // Built-in preset stays usable even when allowMcpAgentCall is enabled; external .risup imports & presets lock for license protection.
  const assertRisuPresetAllowed = (presetId?: string) => {
    if (!studio.store.settings.allowMcpAgentCall) return;
    if (presetId && studio.store.getRisuPreset(presetId)?.builtin) return;
    throw new StudioError('외부 AI(MCP)의 내장 AI 에이전트 호출이 허용된 상태에서는 라이선스 보호를 위해 외부 RisuAI 프리셋 기능을 사용할 수 없습니다. 기본 내장 프리셋은 계속 사용할 수 있어요.', 403);
  };
  app.get('/api/llm/risu-presets',(_req,res)=>res.json(studio.store.listRisuPresets()));
  app.use('/api/llm/risu-presets/import',(req,res,next)=>{if(req.method==='POST'&&Number(req.headers['content-length']??0)>18*1024*1024)return res.status(413).json({error:'프리셋 파일 크기가 허용 제한(16MB)을 넘었습니다.'});next();});
  app.post('/api/llm/risu-presets/import',presetUpload.single('file'),(req,res)=>{
    assertRisuPresetAllowed();
    if(!req.file)throw new StudioError('불러올 .risup / .risupreset / .json 파일을 선택하세요.');
    const origName=Buffer.from(req.file.originalname,'latin1').toString('utf8');
    const parsed=parseRisuPresetFile(origName,req.file.buffer);
    const saved=studio.store.putRisuPreset(parsed);
    const { blocks, ...summary } = saved;
    res.status(201).json({ ...summary, blockCount: blocks.length });
  });
  app.patch('/api/llm/risu-presets/:id',(req,res)=>{
    const pid=String(req.params.id);
    assertRisuPresetAllowed(pid);
    const patch=z.object({ name:name.optional(), enabled:z.boolean().optional(), variables:z.record(z.string().max(160),z.string().max(20000)).optional() }).strict().parse(req.body);
    res.json(studio.store.updateRisuPreset(pid,patch));
  });
  app.get('/api/llm/risu-presets/:id/preview',(req,res)=>{
    const pid=String(req.params.id);
    assertRisuPresetAllowed(pid);
    const preset=studio.store.getRisuPreset(pid);
    if(!preset)throw new StudioError('RisuAI 프리셋을 찾을 수 없습니다.',404);
    res.json(renderRisuPresetPrompt(preset));
  });
  app.delete('/api/llm/risu-presets/:id',(req,res)=>{
    const pid=String(req.params.id);
    assertRisuPresetAllowed(pid);
    studio.store.deleteRisuPreset(pid);
    res.json({ok:true});
  });
  app.get('/api/folders/:id/export-bundle/info',async(req,res)=>{
    const rawId=String(req.params.id);
    const folderId=rawId==='unfiled'?null:rawId;
    const bundle=await studio.prepareFolderBundle(folderId);
    res.json({
      ok:true,
      filename:bundle.filename,
      folderName:bundle.folderName,
      characterCount:bundle.characterCount,
      fileCount:bundle.fileCount,
      totalBytes:Number(bundle.totalBytes),
      totalBytesStr:bundle.totalBytes.toString(),
      useZip64:bundle.useZip64,
    });
  });
  app.get('/api/folders/:id/export-bundle',async(req,res)=>{
    req.setTimeout(0);
    res.setTimeout(0);
    const rawId=String(req.params.id);
    const folderId=rawId==='unfiled'?null:rawId;
    const bundle=await studio.prepareFolderBundle(folderId);
    res.status(200);
    res.setHeader('Content-Type','application/zip');
    res.setHeader('Content-Disposition',`attachment; filename="folder-full-backup.zip"; filename*=UTF-8''${encodeURIComponent(bundle.filename)}`);
    res.setHeader('Content-Length',bundle.totalBytes.toString());
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.flushHeaders();
    const abort=new AbortController();
    const onClose=()=>{if(!res.writableEnded)abort.abort();};
    req.on('close',onClose);
    res.on('close',onClose);
    try{
      await streamZip64Store(bundle.plan,res,{signal:abort.signal,endStream:true});
    }catch(err){
      if(!res.destroyed&&!res.writableEnded)res.destroy(err instanceof Error?err:undefined);
    }finally{
      req.off('close',onClose);
      res.off('close',onClose);
    }
  });
  const tmpUploadsDir=path.join(studio.store.dataDir,'tmp-uploads');
  const bundleUpload=multer({
    storage:multer.diskStorage({
      destination(_req,_file,cb){
        try{mkdirSync(tmpUploadsDir,{recursive:true});cb(null,tmpUploadsDir);}
        catch(err){cb(err as Error,tmpUploadsDir);}
      },
      filename(_req,_file,cb){
        cb(null,`restore-${Date.now()}-${randomBytes(8).toString('hex')}.zip`);
      },
    }),
    limits:{fileSize:20*1024*1024*1024,files:1,fields:10,fieldSize:64*1024},
  });
  app.post('/api/folders/restore-bundle',(req,res,next)=>{req.setTimeout(0);res.setTimeout(0);next();},bundleUpload.single('file'),async(req,res)=>{
    if(!req.file)throw new StudioError('복원할 폴더 백업(.zip) 파일을 선택하세요.');
    const tempPath=req.file.path;
    try{
      const originalFilename=Buffer.from(req.file.originalname,'latin1').toString('utf8');
      const createFolderFromBackup=req.body.createFolderFromBackup==='true'||req.body.createFolderFromBackup==='1';
      const rawFolderId=req.body.folderId;
      const folderId=createFolderFromBackup
        ? undefined
        : folderIdSchema.parse(rawFolderId===undefined||rawFolderId===''||rawFolderId==='null'?null:rawFolderId);
      const restored=await studio.restoreFolderBundleFromFile(tempPath,{
        folderId,
        createFolderFromBackup,
        originalFilename,
      });
      res.status(201).json(restored);
    }finally{
      await unlink(tempPath).catch(()=>{});
    }
  });
  app.delete('/api/assets/:id',async(req,res)=>{await studio.deleteAsset(String(req.params.id));res.json({ok:true});});
  app.post('/api/assets/delete',async(req,res)=>{const input=z.object({assetIds:z.array(name).min(1).max(1000)}).strict().parse(req.body);res.json(await studio.deleteAssets(input.assetIds));});
  app.post('/api/projects/:id/assets/clear',async(req,res)=>res.json(await studio.clearProjectImages(String(req.params.id))));
  app.post('/api/assets/:id/select',(req,res)=>res.json(studio.selectAsset(String(req.params.id))));
  app.post('/api/export',async(req,res)=>res.json(await studio.export(req.body)));
  app.post('/api/export/pixel-preview',async(req,res)=>{
    const { assetId, pixelArt } = pixelArtPreviewSchema.parse(req.body);
    const filePath = studio.assetPath(assetId);
    let realFilePath: string;
    try {
      realFilePath = await assertRealFileInsideDir(studio.store.assetsDir, filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new StudioError('이미지를 찾을 수 없습니다.', 404);
      throw new StudioError('허용되지 않은 이미지 파일 경로입니다.', 403);
    }
    const rawInput = await readFile(realFilePath);
    const rendered = await convertToPixelArt(rawInput, { ...pixelArt, enabled: true });
    res.json({
      dataUrl: `data:${rendered.mime};base64,${rendered.buffer.toString('base64')}`,
      width: rendered.width,
      height: rendered.height,
      gridWidth: rendered.gridWidth,
      gridHeight: rendered.gridHeight,
      scale: rendered.scale,
      paletteSize: rendered.paletteSize,
      bytes: rendered.buffer.length,
      format: rendered.format,
    });
  });
  app.get('/api/storage/summary',(_req,res)=>res.json(inspectStudioStorage(studio)));
  app.post('/api/storage/cleanup',(req,res)=>{const input=z.object({targets:z.array(z.enum(['history','exports','orphans','backups','snapshots','vacuum'])).min(1).max(10)}).strict().parse(req.body);res.json(cleanupStudioStorage(studio,input.targets));});
  app.get('/api/storage/compress-webp',(_req,res)=>res.json(webpCompressor.getState()));
  app.post('/api/storage/compress-webp',(req,res)=>{const input=z.object({quality:z.number().int().min(50).max(100).optional(),lossless:z.boolean().optional(),includeSelected:z.boolean().optional(),includeHistory:z.boolean().optional(),includeReferences:z.boolean().optional()}).strict().parse(req.body??{});res.json(webpCompressor.start(studio,input));});
  app.post('/api/storage/compress-webp/cancel',(_req,res)=>res.json(webpCompressor.cancel()));
  app.post('/api/seen-assets',(req,res)=>{const input=z.object({assetIds:z.array(z.string().min(1).max(120)).max(50000),replace:z.boolean().optional()}).strict().parse(req.body);res.json({seenAssetIds:studio.store.updateSeenAssetIds(input.assetIds,Boolean(input.replace))});});
  app.get('/api/exports/:id/download',async(req,res)=>{
    const eid=String(req.params.id);
    if(!UUID_PATTERN.test(eid))throw new StudioError('잘못된 내보내기 ID입니다.');
    let realZipPath:string;
    try{
      const zipPath=resolveInsideDir(studio.store.exportsDir,eid,'assets.zip');
      realZipPath=await assertRealFileInsideDir(studio.store.exportsDir,zipPath);
    }catch(error){
      if((error as NodeJS.ErrnoException).code==='ENOENT')throw new StudioError('내보내기 파일을 찾을 수 없습니다.',404);
      throw new StudioError('허용되지 않은 내보내기 경로입니다.',403);
    }
    res.download(realZipPath,'NAI-Studio-assets.zip');
  });
  app.post('/api/exports/:id/open-folder',async(req,res)=>{
    const eid=String(req.params.id);
    if(!UUID_PATTERN.test(eid))throw new StudioError('잘못된 내보내기 ID입니다.');
    let realDir:string;
    try{
      const dir=resolveInsideDir(studio.store.exportsDir,eid,'files');
      const info=await lstat(dir);
      if(info.isSymbolicLink()||!info.isDirectory())throw new StudioError('허용되지 않은 내보내기 경로입니다.',403);
      const realBase=await realpath(studio.store.exportsDir);
      realDir=await realpath(dir);
      if(!isPathInsideDir(realBase,realDir))throw new StudioError('허용되지 않은 내보내기 경로입니다.',403);
    }catch(error){
      if(error instanceof StudioError)throw error;
      if((error as NodeJS.ErrnoException).code==='ENOENT')throw new StudioError('내보내기 폴더를 찾을 수 없습니다.',404);
      throw new StudioError('허용되지 않은 내보내기 경로입니다.',403);
    }
    (options.openFolder??openLocalFolder)(realDir);
    res.json({ok:true,folderPath:realDir});
  });
  const assetContentTypes:Record<string,string>={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp'};
  const assetFilePattern=/^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(png|jpe?g|webp)$/i;
  app.use('/assets-store',async(req,res)=>{
    if(req.method!=='GET'&&req.method!=='HEAD'){res.setHeader('Allow','GET, HEAD');return res.status(405).json({error:'지원하지 않는 요청 방식입니다.'});}
    if(/%00|\0/i.test(req.originalUrl??''))return res.status(400).json({error:'잘못된 이미지 경로입니다.'});
    const match=assetFilePattern.exec(req.path);
    if(!match)return res.status(404).json({error:'이미지를 찾을 수 없습니다.'});
    const fileId=match[1]!;
    let ext=`.${match[2]!.toLowerCase()}`;
    let realFile:string,fileSize:number;
    try{
      const candidate=resolveInsideDir(studio.store.assetsDir,`${fileId}${ext}`);
      realFile=await assertRealFileInsideDir(studio.store.assetsDir,candidate);
      fileSize=(await lstat(realFile)).size;
    }catch{
      // Seamless fallback while/after in-place WebP compression replaces <id>.png/.jpg with <id>.webp
      if(ext==='.webp')return res.status(404).json({error:'이미지를 찾을 수 없습니다.'});
      try{
        const fallback=resolveInsideDir(studio.store.assetsDir,`${fileId}.webp`);
        realFile=await assertRealFileInsideDir(studio.store.assetsDir,fallback);
        fileSize=(await lstat(realFile)).size;
        ext='.webp';
      }catch{return res.status(404).json({error:'이미지를 찾을 수 없습니다.'});}
    }
    res.setHeader('Content-Type',assetContentTypes[ext]??'application/octet-stream');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Content-Security-Policy',"default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox");
    res.setHeader('Cache-Control','private, max-age=86400, immutable');
    if(req.method==='HEAD'){res.setHeader('Content-Length',String(fileSize));return res.status(200).end();}
    res.sendFile(path.basename(realFile),{root:path.dirname(realFile),dotfiles:'deny'},err=>{if(err&&!res.headersSent)res.status(404).json({error:'이미지를 찾을 수 없습니다.'});});
  });
  const maskFilePattern=/^\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.png)$/i;
  app.use('/masks-store',async(req,res)=>{
    if(req.method!=='GET'&&req.method!=='HEAD'){res.setHeader('Allow','GET, HEAD');return res.status(405).json({error:'지원하지 않는 요청 방식입니다.'});}
    if(/%00|\0/i.test(req.originalUrl??''))return res.status(400).json({error:'잘못된 마스크 경로입니다.'});
    const match=maskFilePattern.exec(req.path);
    if(!match)return res.status(404).json({error:'마스크를 찾을 수 없습니다.'});
    let realFile:string,fileSize:number;
    try{
      const candidate=resolveInsideDir(studio.store.masksDir,match[1]!);
      realFile=await assertRealFileInsideDir(studio.store.masksDir,candidate);
      fileSize=(await lstat(realFile)).size;
    }catch{return res.status(404).json({error:'마스크를 찾을 수 없습니다.'});}
    res.setHeader('Content-Type','image/png');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Content-Security-Policy',"default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; sandbox");
    res.setHeader('Cache-Control','private, no-store, max-age=0');
    if(req.method==='HEAD'){res.setHeader('Content-Length',String(fileSize));return res.status(200).end();}
    res.sendFile(path.basename(realFile),{root:path.dirname(realFile),dotfiles:'deny'},err=>{if(err&&!res.headersSent)res.status(404).json({error:'마스크를 찾을 수 없습니다.'});});
  });
  app.post('/automation/:tool',async(req,res)=>{
    const authHeader=req.get('authorization')??'';
    const match=/^Bearer ([^\s]+)$/.exec(authHeader);
    if(!match||!sameSecret(match[1]!,automationToken))return res.status(403).json({error:'MCP 연결 인증이 필요합니다.'});
    res.json(await runAutomation(studio,String(req.params.tool),req.body,llmAgent));
  });
  app.use('/api',(_req,res)=>res.status(404).json({error:'요청한 API 경로를 찾을 수 없습니다.'}));
  const web=path.join(ROOT,'dist','web');
  if(existsSync(web)){app.use(express.static(web,{dotfiles:'deny'}));app.get('/{*path}',(_req,res)=>res.sendFile(path.join(web,'index.html')));}else app.get('/',(_req,res)=>res.type('text').send('NAI Studio 서버가 실행 중입니다. npm run build 후 다시 시작하거나 npm run dev:ui를 실행하세요.'));
  app.use((err:unknown,_req:Request,res:Response,_next:NextFunction)=>{
    if(res.headersSent)return;
    if(err instanceof ZodError)return res.status(400).json({error:err.issues.map(i=>`${i.path.join('.')}: ${i.message}`).join('\n')});
    if(err instanceof multer.MulterError)return res.status(413).json({error:'파일 개수 또는 크기가 가져오기 제한을 넘었습니다.'});
    const bodyErr=err as {status?:number;type?:string};
    if(bodyErr?.status===413||bodyErr?.type==='entity.too.large')return res.status(413).json({error:'요청 본문 크기가 허용 제한을 넘었습니다.'});
    const status=err instanceof StudioError?err.status:400;
    const rawMessage=err instanceof Error?err.message:'작업을 처리하지 못했습니다.';
    res.status(status).json({error:httpMcp.redact(redactSecrets(rawMessage,[csrf,automationToken]))});
  });
  return app;
}

export async function runAutomation(studio:Studio,tool:string,args:unknown,llmAgent=new LlmAgentManager()) {
  switch(tool){
    case 'run_studio_agent':{
      if(!studio.store.settings.allowMcpAgentCall)throw new StudioError('현재 스튜디오 설정에서 외부 MCP의 내장 AI 에이전트 호출이 잠겨 있습니다. 사용자가 [설정 → 내장 AI API → 외부 AI(MCP)에서 내장 AI 에이전트 호출 허용] 체크박스를 켠 뒤에만 호출할 수 있습니다.',403);
      const spec=mcpRunAgentSchema.parse(args);
      const started=llmAgent.startRun(studio,{mode:spec.mode,projectId:spec.projectId,projectIds:spec.projectIds,instruction:spec.instruction,allowQueueGeneration:false});
      if(spec.wait===false)return {id:started.id,status:started.status,totalProjects:started.totalProjects};
      const done=await llmAgent.waitForRun(studio,started.id);
      return {id:done.id,status:done.status,totalProjects:done.totalProjects,completedProjects:done.completedProjects,failedProjects:done.failedProjects,usage:done.usage,reply:done.reply,error:done.error};
    }
    case 'import_preset_image':return importPresetImage(studio,args);
    case 'list_folders':z.object({}).strict().parse(args);return studio.listFolders();
    case 'create_folder':return studio.createFolder(args);
    case 'move_characters':return studio.moveProjects(args);
    case 'list_characters':{
      const input=folderListSchema.parse(args);if(input.folderId)studio.folder(input.folderId);
      const folderNames=new Map(studio.listFolders().map(folder=>[folder.id,folder.name]));
      const matching=studio.store.list<Project>('projects').filter(p=>input.folderId===undefined||(p.folderId??null)===input.folderId);
      const offset=input.offset??0;
      const assetIdSet=studio.store.listAssetIds();
      const unseenSet=studio.store.unseenAssetIdSet(assetIdSet);
      const result=matching.slice(offset,input.limit===undefined?undefined:offset+input.limit).map(p=>{
        const summary=studio.store.presetStatusSummary(p,assetIdSet,unseenSet);
        return {
          id:p.id,name:p.name,exportName:p.exportName,folderId:p.folderId??null,folderName:p.folderId?folderNames.get(p.folderId)??null:null,
          stylePresetName:studio.resolveProjectStyle(p)?.name??null,
          hasSheet:!!p.sheet,hasCharacterTags:!!p.characterTags,designStatus:designStatus(p,studio.resolveProjectSettings(p).model),
          presetCount:p.presets.length,enabledPresetCount:p.presets.filter(s=>s.enabled).length,
          promptedPresetCount:p.presets.filter(s=>s.enabled&&s.prompt.trim()).length,imageCount:summary.completed,
          completedPresetCount:summary.completed,uncreatedPresetCount:summary.uncreated,alertPresetCount:summary.alert,
          ...(summary.alertKeys.length?{alertPresetKeys:summary.alertKeys}:{}),
          referenceCount:p.references.length,activeReferenceCount:p.references.filter(r=>r.enabled).length,
        };
      });
      // Fail with actionable pagination instead of sending a list that a host truncates halfway through a character.
      if(Buffer.byteLength(JSON.stringify(result),'utf8')>40_000)throw new StudioError(`목록이 응답 크기 제한을 넘습니다(대상 ${matching.length}명). 같은 folderId 필터를 유지하고 limit:10, offset:${offset}으로 다시 조회한 뒤 offset을 10씩 늘려 빈 배열까지 읽으세요.`,413);
      return result;
    }
    case 'read_character':{
      const p=studio.project(z.object({projectId:name}).strict().parse(args).projectId);
      const s=studio.resolveProjectSettings(p);
      const assetIdSet=studio.store.listAssetIds();
      const unseenSet=studio.store.unseenAssetIdSet(assetIdSet);
      const presetStatusSummary=studio.store.presetStatusSummary(p,assetIdSet,unseenSet);
      const presets=p.presets.map(slot=>{
        const completed=Boolean(slot.resultAssetId&&assetIdSet.has(slot.resultAssetId));
        return {...slot,hasImage:completed,assetStatus:completed?('completed' as const):('uncreated' as const),hasAlert:Boolean(completed&&slot.resultAssetId&&unseenSet.has(slot.resultAssetId))};
      });
      return {...p,presets,presetStatusSummary,sourceRevision:p.revision,sourceFingerprint:designSourceFingerprint(p),targetModel:s.model,promptContextFingerprint:promptContextFingerprint(s)};
    }
    case 'get_design_brief':{
      const proj=studio.project(z.object({projectId:name}).strict().parse(args).projectId);
      const st=studio.resolveProjectStyle(proj);
      const assetIds=studio.store.listAssetIds();
      const unseenAssetIds=studio.store.unseenAssetIdSet(assetIds);
      return buildDesignBrief(proj,studio.resolveProjectSettings(proj),studio.store.list<GuideModule>('modules'),st?{id:st.id,name:st.name}:null,studio.folderSiblings(proj),{assetIds,unseenAssetIds},studio.store.list<InpaintMask>('masks'));
    }
    case 'create_character':{const spec=projectCreateSchema.parse(args);validateAgentTags(spec.characterTags??'');validateAgentTags(spec.negativeTags??'');validateAgentTags(spec.characterNaturalLanguage??'');for(const c of spec.companionCharacters??[]){validateAgentTags(c.characterTags??'');validateAgentTags(c.characterNaturalLanguage??'');validateAgentTags(c.negativeTags??'');}const created=studio.createProject({...spec,includeDefaultPresets:spec.includeDefaultPresets??false});const s=studio.resolveProjectSettings(created);return {...created,sourceRevision:created.revision,sourceFingerprint:designSourceFingerprint(created),targetModel:s.model,promptContextFingerprint:promptContextFingerprint(s)};}
    case 'apply_character_plan':{
      const plan=agentPlanSchema.parse(args);
      const project=studio.saveAgentPlan(plan);
      return {
        ok:true,id:project.id,projectId:project.id,name:project.name,
        revision:project.revision,sourceRevision:project.revision,
        sourceFingerprint:designSourceFingerprint(project),
        presetCount:project.presets.length,
        savedPresetKeys:plan.presets.map(p=>p.key),
        promptReview:inspectPromptPlan(plan,studio.resolveProjectSettings(project)),
        tagVerificationNote:'형식 검사 결과이며 태그의 학습 여부·그림 품질을 보증하지 않습니다. 불확실한 태그는 lookup_prompt_tags로 확인하세요.',
      };
    }
    case 'patch_presets':{
      const res=studio.patchPresets(args);
      return {
        ok:true,projectId:res.project.id,patchedCount:res.patchedCount,patchedKeys:res.patchedKeys,
        revision:res.project.revision,sourceRevision:res.project.revision,
        sourceFingerprint:designSourceFingerprint(res.project),
      };
    }
    case 'clone_presets_from_character':{
      const res=studio.clonePresetsFromCharacter(args);
      return {
        ok:true,projectId:res.project.id,mode:res.mode,matched:res.matched,updated:res.updated,added:res.added,skipped:res.skipped,totalPresets:res.totalPresets,
        revision:res.project.revision,sourceRevision:res.project.revision,
        sourceFingerprint:designSourceFingerprint(res.project),
        ...('poseGuardNote' in res && res.poseGuardNote ? { poseGuardNote: res.poseGuardNote } : {}),
      };
    }
    case 'preview_compiled_prompts':return previewCompiledPrompts(studio,args);
    case 'rename_presets':{
      const res=studio.renamePresets(args);
      return {ok:true,projectId:res.project.id,renamed:res.renamed,sourceRevision:res.project.revision,sourceFingerprint:designSourceFingerprint(res.project)};
    }
    case 'manage_references':return studio.manageReferences(manageReferencesSchema.extend({folderId:mcpFolderId.optional()}).parse(args));
    case 'delete_presets':{const spec=z.object({projectId:name,all:z.boolean().optional(),presetIds:z.array(name).min(1).max(1000).optional()}).strict().parse(args);const res=studio.deletePresets(spec.projectId,{all:spec.all,presetIds:spec.presetIds});const latest=studio.project(spec.projectId);return {...res,sourceRevision:latest.revision,sourceFingerprint:designSourceFingerprint(latest)};}
    case 'set_preset_seed':{const spec=z.object({projectId:name,presetKey:z.string().min(1),seed:z.number().nullable().optional()}).strict().parse(args);const preset=studio.setPresetSeed(args);const latest=studio.project(spec.projectId);return {preset,sourceRevision:latest.revision,sourceFingerprint:designSourceFingerprint(latest)};}
    case 'update_style_prompts':return studio.updateStylePromptsByAgent(args);
    case 'list_modules':z.object({}).strict().parse(args);return {modules:studio.listEnabledModules(),note:'현재 ON(활성) 상태인 모듈 목록입니다. 필요한 모듈의 본문은 read_module(moduleId)로 읽어 참고하세요. OFF 모듈은 숨겨져 있으며 읽을 수 없습니다.'};
    case 'read_module':return studio.readEnabledModule(args);
    case 'add_preset_pack':return studio.addPresetPack(args);
    case 'lookup_prompt_tags':return lookupPromptTags(tagLookupSchema.parse(args), fetch, studio.tagLookupOptions());
    case 'get_generation_settings':z.object({}).strict().parse(args);return {settings:studio.store.settings,emotions:EMOTIONS.map(([key,label])=>({key,label})),note:studio.store.settings.allowAiStyleEdit?'사용자가 AI 화풍·퀄리티 수정을 허용했습니다. 사용자가 그림체·화풍·퀄리티 작성을 요청하면 update_style_prompts 도구로 공통 화풍·퀄리티를 변경할 수 있습니다.':'사용자 전용 설정입니다. AI 화풍 수정이 잠겨 있으므로 변경하거나 캐릭터 태그에 화풍을 덮어쓰면 안 됩니다.'};
    case 'queue_generation':return studio.enqueueAgent(batchSchema.parse(args));
    case 'get_queue_status':z.object({}).strict().parse(args);return {paused:studio.store.paused,activeAccountId:studio.store.meta('activeAccountId'),jobs:studio.store.list<Job>('jobs').map(j=>({id:j.id,batchId:j.batchId,projectId:j.projectId,presetId:j.presetId,projectName:j.projectName,presetLabel:j.presetLabel,status:j.status,error:j.error,assetId:j.assetId})),accounts:studio.store.accounts().map(a=>({id:a.id,name:a.name,status:a.status,quota:a.quota}))};
    case 'pause_generation':z.object({}).strict().parse(args);return studio.pause();
    case 'resume_generation':z.object({}).strict().parse(args);return studio.resume();
    case 'export_assets':return studio.export(exportSchema.parse(args));
    case 'import_character_files':{
      const input=importCharacterFilesSchema.parse(args),results=[];
      if(input.folderId)studio.folder(input.folderId);
      let remaining=MAX_IMPORT_BATCH_BYTES;
      for(const filename of input.paths){const fileBytes=await readSafeImportFile(filename,MAX_IMPORT_FILE_BYTES,remaining);remaining-=fileBytes.length;results.push(await studio.importFile(path.basename(filename),fileBytes,input.folderId));}
      return results;
    }
    default:throw new StudioError('지원하지 않는 AI 도구입니다. 사용자 전용 설정 변경은 허용되지 않습니다.',403);
  }
}

function acquireServerLock(dir:string){
  mkdirSync(dir,{recursive:true});const file=path.join(dir,'server.lock'),value=JSON.stringify({pid:process.pid,instance:randomBytes(16).toString('hex')});
  if(existsSync(file)){
    let alive=true;
    try{const pid=JSON.parse(readFileSync(file,'utf8')).pid;if(!Number.isInteger(pid)||pid<1)throw new Error('invalid');try{process.kill(pid,0);}catch(error){alive=(error as NodeJS.ErrnoException).code!=='ESRCH';}}
    catch{alive=Date.now()-statSync(file).mtimeMs<30000;}
    if(alive)throw new Error('같은 데이터 폴더의 Nyoru Studio가 이미 실행 중입니다.');
    try{unlinkSync(file);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  writeFileSync(file,value,{flag:'wx'});
  return ()=>{try{if(readFileSync(file,'utf8')===value)unlinkSync(file);}catch{}};
}
export function startServer(){
  const release=acquireServerLock(DATA_DIR);
  try{rmSync(path.join(DATA_DIR,'tmp-uploads'),{recursive:true,force:true});}catch{}
  let store:Store;
  try{store=new Store(DATA_DIR);}catch(error){release();throw error;}
  const studio=new Studio(store);let closing=false;
  const llmAgent=new LlmAgentManager({selfPort:PORT});
  const shutdown=(exitCode=0)=>{if(closing)return;closing=true;server.close(()=>{});void Promise.allSettled([llmAgent.close(),studio.close()]).then(()=>{store.close();release();process.exit(exitCode);});};
  let app:ReturnType<typeof createApp>;
  try{app=createApp(studio,{port:PORT,shutdown:()=>shutdown(),llmAgent});}catch(error){void llmAgent.close();void studio.close();store.close();release();throw error;}
  const server=app.listen(PORT,'127.0.0.1',()=>console.log(`Nyoru Studio http://127.0.0.1:${PORT}`));
  server.requestTimeout=0;
  server.on('error',e=>{console.error(e instanceof Error?e.message:'서버를 시작하지 못했습니다.');shutdown(1);});
  process.once('exit',release);process.on('SIGINT',()=>shutdown());process.on('SIGTERM',()=>shutdown());
  return {server,studio,store};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){try{startServer();}catch(error){console.error(error instanceof Error?error.message:'서버 시작 실패');process.exitCode=1;}}
