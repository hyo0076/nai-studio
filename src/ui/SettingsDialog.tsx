import { useEffect, useRef, useState } from 'react';
import { BookOpen, Bot, Cable, Check, Copy, HardDrive, KeyRound, LockKeyhole, Palette, Plus, RefreshCw, ShieldCheck, SlidersHorizontal, Sparkles, Trash2 } from 'lucide-react';
import type { Account, Settings, StorageCleanupResult, StorageCleanupTarget, StorageSummary, StudioState, UpdateCheckResult, WebpCompressJobState } from '../shared/types';
import { api } from './api';
import { Button, CopyButton, Dialog, EmptyState, ErrorNotice, Field, IconButton, NumberInput, Toggle, useTask } from './components';
import { LlmSettingsPanel } from './LlmSettingsPanel';
import { ModulesPanel } from './ModulesPanel';
import { isSkipReferenceAnlasConfirm, setSkipReferenceAnlasConfirm } from './ReferenceDialog';
import { WebpExportPresetPicker } from './StudioDialogs';
import { ThemePickerPanel, type ThemeId } from './ThemePicker';

type Tab = 'prompts' | 'generation' | 'theme' | 'modules' | 'llm' | 'accounts' | 'storage' | 'integration';
const models = [['v4.5-full', 'V4.5 Full'], ['v4.5-curated', 'V4.5 Curated'], ['v5-full', 'V5 Full'], ['v5-curated', 'V5 Curated']];

export function SettingsDialog({ state, theme, onSelectTheme, onOpenChangelog, onClose, refresh, initialTab = 'prompts' }: { state: StudioState; theme: ThemeId; onSelectTheme: (theme: ThemeId) => void; onOpenChangelog?: () => void; onClose: () => void; refresh: () => Promise<void>; initialTab?: Tab }) {
  const [tab, setTab] = useState<Tab>(initialTab);
  const [draft, setDraft] = useState<Settings>(() => ({ ...state.settings }));
  const [saved, setSaved] = useState(false);
  const [styleName, setStyleName] = useState('');
  const [askRefAnlas, setAskRefAnlas] = useState(() => !isSkipReferenceAnlasConfirm());
  const [updateInfo, setUpdateInfo] = useState<UpdateCheckResult | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const task = useTask(refresh);
  const change = <K extends keyof Settings>(key: K, value: Settings[K]) => { setSaved(false); setDraft(current => ({ ...current, [key]: value })); };
  const number = (key: keyof Settings, label: string, min: number, max?: number, step = 1, hint?: string) => <Field label={label} hint={hint}><NumberInput min={min} max={max} step={step} clampOnBlur value={draft[key] as number} onChange={val => change(key, val as never)} /></Field>;
  return <Dialog className="settings-dialog" title="스튜디오 설정" onClose={onClose} footer={tab === 'prompts' || tab === 'generation' ? <><span className="save-indicator">{saved && <><Check size={15} /> 저장됨</>}</span><Button onClick={onClose}>닫기</Button><Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => { await api('/api/settings', 'POST', draft); setSaved(true); })}>설정 저장</Button></> : tab === 'theme' ? <Button variant="primary" onClick={onClose}>닫기</Button> : undefined}>
    <div className="settings-tabs" role="tablist" aria-label="설정 분류">{([
      ['prompts', '화풍·퀄리티', LockKeyhole], ['generation', '생성 설정', SlidersHorizontal], ['theme', '테마', Palette], ['modules', '모듈·가이드북', BookOpen], ['llm', '내장 AI API', Bot], ['accounts', 'NAI 계정', KeyRound], ['storage', '저장공간', HardDrive], ['integration', 'AI 연동', Cable],
    ] as const).map(([key, label, Icon]) => <button key={key} role="tab" aria-selected={tab === key} className={tab === key ? 'active' : ''} onClick={() => setTab(key)}><Icon size={16} />{label}</button>)}</div>
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />
    {tab === 'prompts' && <div className="settings-content">
      <div className={`ai-style-permission-box compact-perm-box ${draft.allowAiStyleEdit ? 'unlocked' : ''}`}>
        <div className="perm-box-icon">{draft.allowAiStyleEdit ? <Sparkles size={16} /> : <ShieldCheck size={16} />}</div>
        <Toggle
          label={<span className="perm-toggle-title">AI 공통 화풍·퀄리티 수정 허용 <span className={`tag ${draft.allowAiStyleEdit ? 'accent' : ''}`}>{draft.allowAiStyleEdit ? '허용됨' : '보호 중'}</span></span>}
          hint={draft.allowAiStyleEdit ? 'AI 채팅·MCP가 아래 화풍·퀄리티를 수정하고 보관함에 저장할 수 있어요.' : '기본 보호 상태 · AI는 화풍을 읽기 전용으로만 참고하며 임의로 수정할 수 없어요.'}
          checked={draft.allowAiStyleEdit}
          onChange={value => change('allowAiStyleEdit', value)}
        />
      </div>
      <Field label="화풍 프롬프트" hint="작가 태그, 그림체, 색감 등을 원문 그대로 사용해요."><textarea rows={4} value={draft.stylePrompt} onChange={event => change('stylePrompt', event.target.value)} placeholder="사용할 화풍 태그" spellCheck={false} /></Field>
      <Field label="퀄리티 프롬프트"><textarea rows={3} value={draft.qualityPrompt} onChange={event => change('qualityPrompt', event.target.value)} placeholder="사용할 퀄리티 태그" spellCheck={false} /></Field>
      <Field label="마지막에 붙일 공통 프롬프트"><textarea rows={3} value={draft.suffixPrompt} onChange={event => change('suffixPrompt', event.target.value)} spellCheck={false} /></Field>
      <Field label="공통 네거티브 프롬프트"><textarea rows={3} value={draft.negativePrompt} onChange={event => change('negativePrompt', event.target.value)} spellCheck={false} /></Field>
      <Toggle label="기본 품질 태그 추가" hint="켜면 best quality, amazing quality, very aesthetic을 명시적으로 추가해요." checked={draft.addQualityTags} onChange={value => change('addQualityTags', value)} />
      <section className="form-section"><h3>화풍·생성 통합 프리셋 보관함</h3><div className="style-save-row"><Field label="현재 화풍 + 생성 설정을 함께 저장할 이름"><input value={styleName} onChange={event => setStyleName(event.target.value)} placeholder="프리셋 이름 (화풍·모델·해상도·스텝 등 함께 저장)" /></Field><Button disabled={!styleName.trim()} busy={task.busy} onClick={() => void task.run(async () => { const { stylePrompt, qualityPrompt, suffixPrompt, negativePrompt, ...generation } = draft; await api('/api/settings', 'POST', draft); await api('/api/styles', 'POST', { name: styleName.trim(), stylePrompt, qualityPrompt, suffixPrompt, negativePrompt, generation }); setStyleName(''); setSaved(true); })}><Plus size={15} />보관</Button></div>{state.styles.map(style => { const gen = style.generation; const summary = gen?.model ? `${gen.model.replace('v', 'V').replace('-', ' ')}${gen.width && gen.height ? ` · ${gen.width}×${gen.height}` : ''}${gen.steps ? ` · Steps ${gen.steps}` : ''}${gen.guidance != null ? ` · CFG ${gen.guidance}` : ''}${gen.cfgRescale ? ` · Rescale ${gen.cfgRescale}` : ''}` : (style.source || '화풍 전용 프리셋'); return <div className="compact-row" key={style.id}><span><strong>{style.name}</strong><small>{summary}</small></span><Button busy={task.busy} onClick={() => void task.run(async () => { const applied = await api<Settings>(`/api/styles/${style.id}/apply`, 'POST', {}); setDraft(applied); setSaved(true); })}>적용·저장</Button><IconButton label={`${style.name} 화풍 프리셋 삭제`} onClick={() => void task.run(() => api(`/api/styles/${style.id}`, 'DELETE'))}><Trash2 size={15} /></IconButton></div>; })}<p className="field-hint">‘보관’하면 현재 화풍 프롬프트와 생성 설정(모델·배경·추천 해상도·Steps·CFG·스케일링·Sampler 등)이 한 세트로 묶여 저장되고, ‘적용·저장’을 누르면 둘 다 즉시 반영돼요.</p></section>
    </div>}
    {tab === 'generation' && <div className="settings-content compact-settings">
      <div className="form-grid">
        <Field label="생성 모델"><select value={draft.model} onChange={event => change('model', event.target.value as Settings['model'])}>{models.map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></Field>
        <Field label="배경" hint={!draft.model.startsWith('v5') && draft.background === 'transparent' ? 'V4.5에서는 투명 이외 배경을 선택하세요.' : draft.background === 'ai' ? 'AI가 프리셋별 배경·색상 태그를 개별 추가해요.' : draft.background === 'custom' ? '아래 공통 배경 태그를 모든 프리셋에 붙여요.' : undefined}><select value={draft.background} onChange={event => change('background', event.target.value as Settings['background'])}><option value="white">하양 (흰 배경)</option><option value="transparent" disabled={!draft.model.startsWith('v5')}>투명 배경 · V5</option><option value="custom">사용자 지정 (직접 태그)</option><option value="ai">AI 지정 (프리셋별 자동)</option></select></Field>
      </div>
      {draft.background === 'custom' && <Field label="사용자 지정 배경 태그"><input value={draft.backgroundPrompt ?? ''} onChange={event => change('backgroundPrompt', event.target.value)} placeholder="예: simple background, gradient background, bedroom" spellCheck={false} /></Field>}
      <div className="form-grid">
        {number('width', '기본 가로 (px)', 64, 4096, 64)}
        {number('height', '기본 세로 (px)', 64, 4096, 64)}
      </div>
      <p className="field-hint compact-hint">해상도를 따로 지정하지 않았을 때 기본으로 적용되는 크기예요.</p>
      <div className="form-grid cols-3">
        {number('steps', 'Steps', 1, 50)}
        {number('guidance', 'CFG (Guidance)', 0, draft.model.startsWith('v5') ? 10 : 20, 0.1, draft.model.startsWith('v5') ? 'V5: 최대 10' : undefined)}
        {number('cfgRescale', 'CFG 스케일링', 0, 1, 0.05, '0~1 · 색감 완화')}
      </div>
      <div className="form-grid">
        <Field label="Sampler" hint={draft.model.startsWith('v5') && draft.sampler === 'ddim_v3' ? 'V5에서는 DDIM 외 샘플러를 선택하세요.' : undefined}><select value={draft.sampler} onChange={event => change('sampler', event.target.value)}>{['k_euler_ancestral', 'k_euler', 'k_dpmpp_2s_ancestral', 'k_dpmpp_2m', 'k_dpmpp_sde', 'k_dpmpp_2m_sde', 'ddim_v3'].map(value => <option value={value} key={value} disabled={value === 'ddim_v3' && draft.model.startsWith('v5')}>{value}</option>)}</select></Field>
        <Field label="전체 기본 Seed" hint="고정 Seed 미지정 시 적용 (비우면 무작위)"><input type="number" min={0} max={4294967295} value={draft.seed ?? ''} placeholder="무작위" onChange={event => change('seed', event.target.value === '' ? null : Number(event.target.value))} /></Field>
      </div>
      <div className="settings-toggle-group">
        <Toggle
          label="대기열 예약 당시 화풍·NAI 설정 고정"
          hint="켜면 대기열 실행 중에 화풍·배경·모델을 바꿔도 이미 예약된 작업은 원래 설정 그대로 생성하고, 다른 설정으로 같은 프리셋을 추가 예약할 수 있어요. 끄면 설정 변경 시 대기 중인 작업에 새 설정이 자동 반영돼요."
          checked={draft.lockQueueSettingsOnEnqueue !== false}
          onChange={value => change('lockQueueSettingsOnEnqueue', value)}
        />
        <Toggle
          label="AI 인물 위치 조절 위임 (NAI 좌표)"
          hint="켜면 AI가 프리셋별 NAI 인물 좌표(x, y)를 직접 지정해요."
          checked={Boolean(draft.allowAiCharacterPosition)}
          onChange={value => change('allowAiCharacterPosition', value)}
        />
        <Toggle
          label="폴더 내 복장별 포즈 중복 금지 (70% · 3복장 리셋)"
          hint="같은 폴더 다른 복장과 동일 프리셋 70%+ 중복 시 반려해요."
          checked={(draft.folderPoseGuardMode ?? (draft.preventDuplicateFolderPresetPoses ? 'moderate' : 'off')) !== 'off'}
          onChange={enabled => {
            setSaved(false);
            setDraft(current => ({ ...current, folderPoseGuardMode: enabled ? 'moderate' : 'off', preventDuplicateFolderPresetPoses: enabled }));
          }}
        />
      </div>
      <section className="form-section"><h3>대량 생성 및 Anlas 허용</h3>{number('delayMs', '요청 사이 대기 시간 (ms)', 0, 120000, 100)}<Toggle label="사용 가능한 계정으로 자동 전환" checked={draft.autoSwitchAccounts} onChange={value => change('autoSwitchAccounts', value)} />{number('minQuotaPercent', '계정 전환 기준 (%)', 0, 100, 1, '남은 무료 생성량이 이 기준 이하면 다음 계정을 확인해요.')}<Toggle label="무료 범위 초과 생성 허용 (Anlas 사용)" hint="켜면 Opus 무료 범위(1,048,576px · 28 Steps)보다 큰 고해상도(예: 1024×1536)나 AI 자동 레퍼런스 생성을 허용해요." checked={draft.allowAnlas} onChange={value => change('allowAnlas', value)} /><Toggle label="레퍼런스 생성 시 Anlas 사용 확인창 띄우기" hint="끄면 ‘더 이상 묻지 않기’ 상태가 되어 레퍼런스가 켜져 있어도 바로 생성해요." checked={askRefAnlas} onChange={value => { setAskRefAnlas(value); setSkipReferenceAnlasConfirm(!value); }} /></section>
      <section className="form-section">
        <h3>내보내기 기본값</h3>
        <WebpExportPresetPicker
          quality={draft.exportQuality}
          maxSide={draft.exportMaxSide}
          onSelect={(nextQuality, nextMaxSide) => {
            setSaved(false);
            setDraft(current => ({ ...current, exportQuality: nextQuality, exportMaxSide: nextMaxSide }));
          }}
        />
        <div className="form-grid">{number('exportQuality', 'WebP 품질', 1, 100)}{number('exportMaxSide', '긴 변 최대 크기 (px)', 0, 8192, 1, '0은 원본 크기 유지')}</div>
      </section>
      <section className="form-section">
        <h3>자동 업데이트 알림 (GitHub)</h3>
        <div className="style-save-row">
          <Field label="GitHub 저장소" hint="예: owner/nai-studio 또는 GitHub 주소. 새 Release가 올라오면 상단에 알림을 띄워요.">
            <input value={draft.githubRepo ?? ''} onChange={event => change('githubRepo', event.target.value)} placeholder="예: owner/nai-studio" spellCheck={false} />
          </Field>
          <Button busy={checkingUpdate} onClick={() => void (async () => { setCheckingUpdate(true); try { await api('/api/settings', 'POST', draft); setSaved(true); setUpdateInfo(await api<UpdateCheckResult>('/api/update-check?force=1')); } finally { setCheckingUpdate(false); } })()}><RefreshCw size={15} />확인</Button>
          {onOpenChangelog && <Button variant="ghost" onClick={onOpenChangelog}><Sparkles size={15} />업데이트 내역</Button>}
        </div>
        {updateInfo && <p className="field-hint">{!updateInfo.configured ? 'GitHub 저장소 주소를 입력하고 확인을 눌러 주세요.' : updateInfo.error ? `확인 실패: ${updateInfo.error}` : updateInfo.updateAvailable ? `새 버전 v${updateInfo.latestVersion}이 출시되었어요! (현재 v${updateInfo.currentVersion})` : `최신 버전을 사용 중이에요 (v${updateInfo.currentVersion}${updateInfo.latestVersion ? ` · 최신 v${updateInfo.latestVersion}` : ''}).`}</p>}
      </section>
    </div>}
    {tab === 'theme' && <ThemePickerPanel current={theme} onSelect={onSelectTheme} />}
    {tab === 'modules' && <ModulesPanel state={state} refresh={refresh} />}
    {tab === 'llm' && <LlmSettingsPanel state={state} refresh={refresh} />}
    {tab === 'accounts' && <AccountsPanel state={state} refresh={refresh} />}
    {tab === 'storage' && <StoragePanel refresh={refresh} />}
    {tab === 'integration' && <IntegrationPanel />}
  </Dialog>;
}

function AccountsPanel({ state, refresh }: { state: StudioState; refresh: () => Promise<void> }) {
  const [name, setName] = useState(''); const [token, setToken] = useState('');
  const task = useTask(refresh);
  return <div className="settings-content"><p className="section-description">NovelAI의 Persistent API Token으로 연결해요. 여러 계정을 등록하면 설정한 순서로 사용할 수 있어요.</p><ErrorNotice message={task.error} />
    {state.accounts.length === 0 && <EmptyState icon={<KeyRound size={28} />} title="연결된 계정이 없어요">아래에서 사용할 NovelAI 계정을 추가해 주세요.</EmptyState>}
    <div className="accounts-list">{state.accounts.map(account => <AccountRow account={account} key={account.id} isActive={account.id === state.activeAccountId} refresh={refresh} />)}</div>
    <form className="form-section" onSubmit={event => { event.preventDefault(); void task.run(async () => { await api('/api/accounts', 'POST', { name: name.trim(), token: token.trim() }); setName(''); setToken(''); }); }}><h3>계정 추가</h3><Field label="계정 이름"><input value={name} onChange={event => setName(event.target.value)} placeholder="예: 기본 계정" required autoComplete="off" /></Field><Field label="Persistent API Token"><input type="password" value={token} onChange={event => setToken(event.target.value)} placeholder="토큰을 붙여 넣으세요" required autoComplete="new-password" spellCheck={false} /></Field><Button type="submit" variant="primary" busy={task.busy}><Plus size={16} />계정 추가</Button></form>
  </div>;
}

function AccountRow({ account, isActive, refresh }: { account: Account; isActive: boolean; refresh: () => Promise<void> }) {
  const [name, setName] = useState(account.name); const [priority, setPriority] = useState(account.priority);
  const task = useTask(refresh);
  const statuses = { unchecked: '확인 전', ready: '사용 가능', exhausted: '소진', invalid: '토큰 확인', error: '연결 오류' };
  return (
    <div className="account-row compact-account-card">
      <div className="account-compact-top">
        <div className="account-compact-ident">
          <input
            aria-label="계정 이름"
            className="account-inline-name"
            value={name}
            onChange={event => setName(event.target.value)}
            onBlur={() => { if (name !== account.name && name.trim()) void task.run(() => api(`/api/accounts/${account.id}`, 'PATCH', { name: name.trim() })); }}
          />
          {isActive && <span className="tag accent">현재 사용</span>}
          <span className="account-compact-meta">
            <span>{account.tokenHint}</span>
            <span>{account.tier === 3 ? 'Opus' : account.tier === null ? '확인 전' : '구독 필요'}</span>
            <span>무료 {account.quota === null ? '—' : `${account.quota}%`}</span>
            <span>Anlas {account.anlas === null ? '—' : account.anlas.toLocaleString()}</span>
          </span>
        </div>
        <span className={`status-dot ${account.status === 'ready' ? 'ready' : ''}`}>{statuses[account.status]}</span>
      </div>
      {account.error && <p className="error-text">{account.error}</p>}
      <div className="account-compact-bottom">
        <label className="account-inline-order">
          <span>순서</span>
          <NumberInput
            aria-label="사용 순서"
            className="account-order-input"
            value={priority}
            min={0}
            clampOnBlur
            onChange={val => setPriority(val)}
            onBlur={() => { if (priority !== account.priority) void task.run(() => api(`/api/accounts/${account.id}`, 'PATCH', { priority })); }}
          />
        </label>
        <label className="account-inline-toggle">
          <input type="checkbox" checked={account.enabled} onChange={e => void task.run(() => api(`/api/accounts/${account.id}`, 'PATCH', { enabled: e.target.checked }))} />
          <span>자동 사용</span>
        </label>
        <div className="account-compact-actions">
          <Button className="compact-btn" busy={task.busy} onClick={() => void task.run(() => api(`/api/accounts/${account.id}/check`, 'POST'))}><RefreshCw size={13} />연결 확인</Button>
          <Button className="compact-btn" disabled={isActive || !account.enabled || account.tier !== 3} onClick={() => void task.run(() => api(`/api/accounts/${account.id}/activate`, 'POST'))}>현재 계정으로</Button>
          <IconButton className="compact-icon-btn" label={`${account.name} 계정 삭제`} onClick={() => void task.run(() => api(`/api/accounts/${account.id}`, 'DELETE'))}><Trash2 size={15} /></IconButton>
        </div>
      </div>
      <ErrorNotice message={task.error} />
    </div>
  );
}

interface IntegrationInfo { codexConfig: string; antigravityConfig: string; instructions: string; examplePrompt: string; }
interface RisuIntegrationInfo { url: string; transport: 'streamable-http'; }

function RisuIntegrationPanel() {
  const [details, setDetails] = useState<RisuIntegrationInfo | null>(null);
  const [copyStatus, setCopyStatus] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle');
  const address = useRef<HTMLInputElement>(null);
  const task = useTask();
  const load = () => task.run(async () => {
    setCopyStatus('idle');
    setDetails(await api<RisuIntegrationInfo>('/api/integration/risuai', 'POST', {}));
  });
  useEffect(() => { void load(); }, []);
  async function copyAddress() {
    if (!details) return;
    setCopyStatus('copying');
    try {
      await navigator.clipboard.writeText(details.url);
      setCopyStatus('copied');
    } catch {
      setCopyStatus('manual');
      address.current?.focus();
      address.current?.select();
    }
  }
  return <section className="form-section" aria-labelledby="tool-connection-title">
    <h3 id="tool-connection-title">툴 연결</h3>
    <p className="field-hint">HTTP MCP를 지원하는 외부 도구에서 스튜디오 툴을 직접 연결할 때 사용하는 주소예요. (캐싱 효율은 내장 AI 에이전트 사용을 권장해요.)</p>
    <ErrorNotice message={task.error} />
    {details ? <>
      <Field label="MCP HTTP 연결 주소" hint="이 주소에는 연결 인증 정보가 포함돼요. 다른 사람에게 공유하지 마세요.">
        <input ref={address} value={details.url} readOnly autoComplete="off" spellCheck={false} onFocus={event => event.currentTarget.select()} />
      </Field>
      <div className="button-row"><Button variant="primary" busy={copyStatus === 'copying'} onClick={() => void copyAddress()}>{copyStatus === 'copied' ? <Check size={16} /> : <Copy size={16} />}연결 주소 복사</Button></div>
      {copyStatus !== 'idle' && <p className="field-hint" role="status">{copyStatus === 'copied' ? '연결 주소를 복사했어요.' : '자동 복사를 사용할 수 없어요. 선택된 주소를 Ctrl+C로 직접 복사해 주세요.'}</p>}
    </> : <Button busy={task.busy} onClick={() => void load()}><RefreshCw size={16} />{task.error ? '툴 연결 주소 다시 불러오기' : '툴 연결 주소 불러오기'}</Button>}
  </section>;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

function StoragePanel({ refresh }: { refresh: () => Promise<void> }) {
  const [summary, setSummary] = useState<StorageSummary | null>(null);
  const [confirmKey, setConfirmKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [webpJob, setWebpJob] = useState<WebpCompressJobState | null>(null);
  const [webpQuality, setWebpQuality] = useState<number>(92);
  const [webpLossless, setWebpLossless] = useState<boolean>(false);
  const [compressSelected, setCompressSelected] = useState<boolean>(true);
  const [compressHistory, setCompressHistory] = useState<boolean>(false);
  const [compressRefs, setCompressRefs] = useState<boolean>(false);
  const prevJobStatusRef = useRef<string>('idle');
  const task = useTask();

  const load = () => task.run(async () => {
    const [sum, job] = await Promise.all([
      api<StorageSummary>('/api/storage/summary'),
      api<WebpCompressJobState>('/api/storage/compress-webp'),
    ]);
    setSummary(sum);
    setWebpJob(job);
    prevJobStatusRef.current = job.status;
  });

  useEffect(() => { void load(); }, []);

  useEffect(() => {
    if (webpJob?.status !== 'running') return;
    let disposed = false;
    const poll = () => {
      void api<WebpCompressJobState>('/api/storage/compress-webp').then(next => {
        if (disposed) return;
        setWebpJob(next);
        if (prevJobStatusRef.current === 'running' && next.status !== 'running') {
          prevJobStatusRef.current = next.status;
          void api<StorageSummary>('/api/storage/summary').then(s => { if (!disposed) setSummary(s); }).catch(() => {});
          void refresh();
          if (next.status === 'completed') {
            setNotice(`WebP 압축 완료: ${next.converted.toLocaleString()}장 변환 (${next.skipped.toLocaleString()}장 건너뜀${next.failed ? ` · 실패 ${next.failed}장` : ''}) · ${formatBytes(next.freedBytes)} 용량을 절감했어요!`);
          } else if (next.status === 'cancelled') {
            setNotice(`WebP 압축이 중단되었어요 (${next.converted.toLocaleString()}장 변환 완료 · ${formatBytes(next.freedBytes)} 절감).`);
          }
        }
      }).catch(() => {});
    };
    const timer = setInterval(poll, 500);
    return () => { disposed = true; clearInterval(timer); };
  }, [webpJob?.status, refresh]);

  const startWebpCompression = () => {
    setConfirmKey(null);
    setNotice(null);
    void task.run(async () => {
      const started = await api<WebpCompressJobState>('/api/storage/compress-webp', 'POST', {
        quality: webpQuality,
        lossless: webpLossless,
        includeSelected: compressSelected,
        includeHistory: compressHistory,
        includeReferences: compressRefs,
      });
      prevJobStatusRef.current = started.status;
      setWebpJob(started);
      if (started.status === 'completed') {
        setSummary(await api<StorageSummary>('/api/storage/summary'));
        setNotice(`변환할 비-WebP 이미지가 없거나 이미 완료되었어요 (${started.converted.toLocaleString()}장 변환).`);
      }
    });
  };

  const cancelWebpCompression = () => {
    void task.run(async () => {
      const next = await api<WebpCompressJobState>('/api/storage/compress-webp/cancel', 'POST', {});
      setWebpJob(next);
    });
  };

  const runCleanup = (label: string, targets: StorageCleanupTarget[]) => {
    setConfirmKey(null);
    setNotice(null);
    void task.run(async () => {
      const res = await api<StorageCleanupResult>('/api/storage/cleanup', 'POST', { targets });
      setSummary(res.summary);
      setNotice(`${label} 완료: ${res.deletedCount.toLocaleString()}개 항목 정리 · ${formatBytes(res.freedBytes)} 용량을 확보했어요.`);
      await refresh();
    });
  };

  const renderConfirmButton = (
    key: string,
    label: string,
    confirmLabel: string,
    targets: StorageCleanupTarget[],
    disabled: boolean,
    variant: 'default' | 'danger' = 'default',
  ) => {
    if (confirmKey === key) {
      return <div className="button-row">
        <Button variant="danger" busy={task.busy} onClick={() => runCleanup(label, targets)}>
          <Trash2 size={15} />{confirmLabel}
        </Button>
        <Button variant="ghost" disabled={task.busy} onClick={() => setConfirmKey(null)}>취소</Button>
      </div>;
    }
    return <Button variant={variant} disabled={disabled || task.busy} onClick={() => { setNotice(null); setConfirmKey(key); }}>
      <Trash2 size={15} />{label}
    </Button>;
  };

  const protectedCount = summary ? summary.selectedAssets.count + summary.referenceAssets.count : 0;
  const protectedBytes = summary ? summary.selectedAssets.bytes + summary.referenceAssets.bytes : 0;
  const residualCount = summary ? summary.orphanAssets.count + summary.backups.count : 0;
  const residualBytes = summary ? summary.orphanAssets.bytes + summary.backups.bytes : 0;
  const safeCleanBytes = summary ? summary.exportsCache.bytes + residualBytes : 0;
  const targetConvertCount = summary
    ? (compressSelected ? summary.convertibleToWebp.selected.count : 0)
      + (compressHistory ? summary.convertibleToWebp.history.count : 0)
      + (compressRefs ? summary.convertibleToWebp.reference.count : 0)
    : 0;
  const targetConvertBytes = summary
    ? (compressSelected ? summary.convertibleToWebp.selected.bytes : 0)
      + (compressHistory ? summary.convertibleToWebp.history.bytes : 0)
      + (compressRefs ? summary.convertibleToWebp.reference.bytes : 0)
    : 0;
  const compressing = webpJob?.status === 'running';
  const compressPct = webpJob && webpJob.total > 0 ? Math.min(100, Math.round((webpJob.processed / webpJob.total) * 100)) : 0;
  const compressStats = (() => {
    if (!compressing || !webpJob?.startedAt || webpJob.processed < 5) return null;
    const elapsedSec = Math.max(0.5, (Date.now() - Date.parse(webpJob.startedAt)) / 1000);
    const rate = webpJob.processed / elapsedSec;
    const remaining = Math.max(0, webpJob.total - webpJob.processed);
    const etaSec = rate > 0 ? Math.ceil(remaining / rate) : 0;
    const etaText = etaSec >= 60 ? `약 ${Math.floor(etaSec / 60)}분 ${etaSec % 60}초 남음` : `약 ${etaSec}초 남음`;
    return `${rate.toFixed(1)}장/초 · ${etaText}`;
  })();

  return <div className="settings-content">
    <div className="inline-note">
      <ShieldCheck size={20} />
      <p><strong>현재 채택된 프리셋 이미지와 레퍼런스는 절대 삭제되지 않아요.</strong> 아래에서 쌓인 이전 이미지 기록, 과거 내보내기 캐시, 잔여 에셋·백업만 골라 안전하게 비울 수 있어요.</p>
    </div>
    <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />
    {notice && <p className="llm-test-ok" role="status">{notice}</p>}

    <div className="section-heading">
      <h3>데이터 폴더 용량 현황 {summary ? `(${formatBytes(summary.totalBytes)})` : ''}</h3>
      <Button variant="ghost" busy={task.busy} onClick={() => { setConfirmKey(null); void load(); }}>
        <RefreshCw size={15} />용량 다시 계산
      </Button>
    </div>

    {!summary ? (
      <p className="muted">{task.busy ? '저장공간을 분석하는 중…' : '저장공간 정보를 불러오지 못했어요.'}</p>
    ) : (
      <div className="accounts-list">
        <div className="account-row">
          <div className="account-heading">
            <div><strong>보호 중인 현재 에셋 (삭제 제외)</strong><span className="tag accent">자동 보호</span></div>
            <span className="llm-model-badge">{formatBytes(protectedBytes)}</span>
          </div>
          <div className="account-summary">
            <span>채택된 프리셋 이미지: {summary.selectedAssets.count.toLocaleString()}장 ({formatBytes(summary.selectedAssets.bytes)})</span>
            <span>레퍼런스 이미지: {summary.referenceAssets.count.toLocaleString()}장 ({formatBytes(summary.referenceAssets.bytes)})</span>
            <span>총 {protectedCount.toLocaleString()}장 보호됨</span>
          </div>
        </div>

        <div className="account-row">
          <div className="account-heading">
            <div><strong>기존 이미지 WebP 압축 교체 (데이터 용량 절감)</strong><span className="tag accent">변환 가능 {targetConvertCount.toLocaleString()}장</span></div>
            <span className="llm-model-badge">{formatBytes(targetConvertBytes)}</span>
          </div>
          <p className="field-hint">
            내보내기가 아니라 스튜디오에 저장된 기존 PNG/JPG 파일 자체를 WebP로 안전하게 교체해 디스크 용량을 크게 줄여요 (품질 92 기준 약 80~90% 절감, 투명 배경 유지). 프롬프트·시드 정보는 DB에 그대로 보존되지만, 원본 PNG 내부의 EXIF/스텔스 메타데이터는 제거돼요. 이미 WebP이거나 용량이 줄지 않는 파일은 자동 건너뛰어요.
          </p>
          <div className="llm-preset-chips" role="group" aria-label="WebP 압축 품질 프리셋">
            {([
              [80, false, '80 (최대 압축)'],
              [88, false, '88 (균형)'],
              [92, false, '92 (고화질 추천)'],
              [100, true, '무손실 (Lossless)'],
            ] as const).map(([q, ll, lbl]) => (
              <button
                key={lbl}
                type="button"
                disabled={compressing}
                className={`llm-preset-chip ${webpLossless === ll && (ll || webpQuality === q) ? 'active' : ''}`}
                onClick={() => { setWebpLossless(ll); setWebpQuality(q); }}
              >
                {lbl}
              </button>
            ))}
            {!webpLossless && (
              <NumberInput
                min={50}
                max={100}
                step={1}
                clampOnBlur
                disabled={compressing}
                aria-label="WebP 품질 직접 입력"
                className="llm-temp-input"
                value={webpQuality}
                onChange={val => setWebpQuality(val)}
              />
            )}
          </div>
          <div className="button-row" style={{ flexWrap: 'wrap', gap: '12px' }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
              <input type="checkbox" disabled={compressing} checked={compressSelected} onChange={e => setCompressSelected(e.target.checked)} />
              채택된 프리셋 ({summary.convertibleToWebp.selected.count.toLocaleString()}장 · {formatBytes(summary.convertibleToWebp.selected.bytes)})
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
              <input type="checkbox" disabled={compressing} checked={compressHistory} onChange={e => setCompressHistory(e.target.checked)} />
              이전 이미지 기록 ({summary.convertibleToWebp.history.count.toLocaleString()}장 · {formatBytes(summary.convertibleToWebp.history.bytes)})
            </label>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '12px' }}>
              <input type="checkbox" disabled={compressing} checked={compressRefs} onChange={e => setCompressRefs(e.target.checked)} />
              레퍼런스 이미지 ({summary.convertibleToWebp.reference.count.toLocaleString()}장 · {formatBytes(summary.convertibleToWebp.reference.bytes)})
            </label>
          </div>
          {compressing && webpJob ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: '6px', fontSize: '12px' }}>
                <strong>변환 중… {webpJob.processed.toLocaleString()} / {webpJob.total.toLocaleString()} ({compressPct}%){compressStats ? ` · ${compressStats}` : ''}</strong>
                <span>변환 {webpJob.converted.toLocaleString()}장 · 현재까지 <strong>{formatBytes(webpJob.freedBytes)}</strong> 절감</span>
              </div>
              <div style={{ width: '100%', height: '8px', borderRadius: '999px', background: 'var(--color-rule)', overflow: 'hidden' }}>
                <div style={{ width: `${compressPct}%`, height: '100%', background: 'var(--color-accent)', transition: 'width .25s ease' }} />
              </div>
              <div className="button-row">
                <Button variant="danger" onClick={cancelWebpCompression}>중단</Button>
              </div>
            </div>
          ) : confirmKey === 'compress-webp' ? (
            <div className="button-row">
              <Button variant="primary" busy={task.busy} onClick={startWebpCompression}>
                정말 {targetConvertCount.toLocaleString()}장 ({formatBytes(targetConvertBytes)})을 {webpLossless ? '무손실 WebP' : `WebP 품질 ${webpQuality}`}로 교체
              </Button>
              <Button variant="ghost" disabled={task.busy} onClick={() => setConfirmKey(null)}>취소</Button>
            </div>
          ) : (
            <div className="button-row">
              <Button
                variant="primary"
                disabled={task.busy || targetConvertCount === 0}
                onClick={() => { setNotice(null); setConfirmKey('compress-webp'); }}
              >
                기존 이미지 WebP로 압축 교체 ({targetConvertCount.toLocaleString()}장)
              </Button>
            </div>
          )}
        </div>

        <div className="account-row">
          <div className="account-heading">
            <div><strong>이전 이미지 기록 (히스토리)</strong><span className="tag">{summary.historyAssets.count.toLocaleString()}장</span></div>
            <span className="llm-model-badge">{formatBytes(summary.historyAssets.bytes)}</span>
          </div>
          <p className="field-hint">재생성하면서 밀려난 미채택 구버전 이미지들이에요. 삭제해도 현재 채택된 이미지·레퍼런스는 유지되지만, 더블클릭 ‘이전 기록으로 되돌리기’ 목록은 비워져요.</p>
          {renderConfirmButton(
            'history',
            '이전 이미지 기록 삭제',
            `정말 이전 기록 ${summary.historyAssets.count.toLocaleString()}장 (${formatBytes(summary.historyAssets.bytes)}) 삭제`,
            ['history', 'vacuum'],
            summary.historyAssets.count === 0,
            'danger',
          )}
        </div>

        <div className="account-row">
          <div className="account-heading">
            <div><strong>과거 내보내기 폴더 (data/exports)</strong><span className="tag">{summary.exportsCache.count.toLocaleString()}개</span></div>
            <span className="llm-model-badge">{formatBytes(summary.exportsCache.bytes)}</span>
          </div>
          <p className="field-hint">예전에 WebP 내보내기·ZIP 다운로드를 할 때 생긴 임시 복사본이에요. 삭제해도 캐릭터·에셋 원본에는 전혀 영향이 없어요.</p>
          {renderConfirmButton(
            'exports',
            '과거 내보내기 폴더 삭제',
            `정말 내보내기 캐시 ${summary.exportsCache.count.toLocaleString()}개 (${formatBytes(summary.exportsCache.bytes)}) 삭제`,
            ['exports'],
            summary.exportsCache.count === 0,
          )}
        </div>

        {summary.snapshots && (
          <div className="account-row">
            <div className="account-heading">
              <div><strong>롤백 스냅샷 (DB 용량)</strong><span className="tag">{summary.snapshots.count.toLocaleString()}개</span></div>
              <span className="llm-model-badge">{formatBytes(summary.snapshots.bytes)}</span>
            </div>
            <p className="field-hint">캐릭터별 최근 5개(+ 최신 AI 설계 전 1개)와 유효한 캐릭터의 스냅샷만 남기고 오래된 스냅샷을 정리해 SQLite DB 용량을 줄여요.</p>
            {renderConfirmButton(
              'snapshots',
              '오래된 롤백 스냅샷 정리',
              '정말 오래된 스냅샷 정리 + DB 최적화 (최근 5개 유지)',
              ['snapshots', 'vacuum'],
              summary.snapshots.count === 0,
            )}
          </div>
        )}

        <div className="account-row">
          <div className="account-heading">
            <div><strong>잔여 에셋 · 백업 (찌꺼기 정리 + DB 최적화)</strong><span className="tag">{residualCount.toLocaleString()}개</span></div>
            <span className="llm-model-badge">{formatBytes(residualBytes)}</span>
          </div>
          <div className="account-summary">
            <span>잔여 에셋·고아 파일: {summary.orphanAssets.count.toLocaleString()}개 ({formatBytes(summary.orphanAssets.bytes)})</span>
            <span>과거 백업(backups): {summary.backups.count.toLocaleString()}개 ({formatBytes(summary.backups.bytes)})</span>
            <span>SQLite DB: {formatBytes(summary.databaseBytes)}</span>
          </div>
          <p className="field-hint">삭제된 캐릭터에 남은 잔여 에셋·고아 파일과 과거 백업을 정리하고 SQLite 데이터베이스 용량도 최적화(VACUUM)해요.</p>
          {renderConfirmButton(
            'residual',
            '잔여 에셋 · 백업 삭제',
            `정말 잔여 에셋·백업 ${residualCount.toLocaleString()}개 삭제 + DB 최적화`,
            ['orphans', 'backups', 'vacuum'],
            false,
          )}
        </div>

        <section className="form-section">
          <h3>안전한 찌꺼기 일괄 정리 (이전 이미지 기록 제외)</h3>
          <p className="field-hint">과거 내보내기 폴더 + 잔여 에셋 + 과거 백업을 한 번에 비우고 DB를 최적화해요. (확보 예상: 약 {formatBytes(safeCleanBytes)} · 이전 이미지 기록은 유지)</p>
          {renderConfirmButton(
            'safe-all',
            '내보내기 캐시 + 잔여 에셋·백업 한번에 정리',
            `정말 안전 찌꺼기 (${formatBytes(safeCleanBytes)}) 한번에 정리`,
            ['exports', 'orphans', 'backups', 'vacuum'],
            summary.exportsCache.count === 0 && residualCount === 0,
          )}
        </section>
      </div>
    )}
  </div>;
}

function IntegrationPanel() {
  const [details, setDetails] = useState<IntegrationInfo | null>(null);
  const task = useTask();
  useEffect(() => { void task.run(async () => setDetails(await api<IntegrationInfo>('/api/integration'))); }, []);
  return <div className="settings-content">
    <div className="inline-note"><Cable size={20} /><p>외부 AI 앱(Codex·Antigravity 등)과 MCP로 연결해 캐릭터 시트·프리셋·생성 작업을 연동할 수 있어요.</p></div>
    <ErrorNotice message={task.error} />
    {details ? <><div className="section-heading"><h3>Codex MCP 설정</h3><CopyButton value={details.codexConfig} /></div><pre className="code-block">{details.codexConfig}</pre><div className="section-heading"><h3>Antigravity MCP 설정</h3><CopyButton value={details.antigravityConfig} /></div><pre className="code-block">{details.antigravityConfig}</pre></> : <p className="muted">{task.busy ? '연결 정보를 불러오는 중…' : '연결 정보를 불러오지 못했어요.'}</p>}
    <RisuIntegrationPanel />
  </div>;
}
