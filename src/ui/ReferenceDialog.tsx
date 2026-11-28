import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertCircle, Check, ImagePlus, Images, Save, Trash2, Upload, X } from 'lucide-react';
import type { Asset, Model, Project, Reference, StudioState } from '../shared/types';
import { api } from './api';
import { Button, Dialog, ErrorNotice, Field, IconButton, Toggle, useTask } from './components';

const SKIP_REF_ANLAS_KEY = 'nai-studio-skip-ref-anlas-confirm';

export function isSkipReferenceAnlasConfirm(): boolean {
  try { return localStorage.getItem(SKIP_REF_ANLAS_KEY) === '1'; } catch { return false; }
}

export function setSkipReferenceAnlasConfirm(skip: boolean): void {
  try {
    if (skip) localStorage.setItem(SKIP_REF_ANLAS_KEY, '1');
    else localStorage.removeItem(SKIP_REF_ANLAS_KEY);
  } catch {}
}

export function ReferenceAnlasConfirmDialog({ activeRefCount, busy, onConfirm, onCancel }: {
  activeRefCount: number;
  busy?: boolean;
  onConfirm: (dontAskAgain: boolean) => void;
  onCancel: () => void;
}) {
  const [dontAskAgain, setDontAskAgain] = useState(false);
  return <Dialog
    title="Anlas 사용 안내"
    subtitle="레퍼런스 생성 시 Anlas를 사용합니다."
    onClose={onCancel}
    footer={<>
      <Button disabled={busy} onClick={onCancel}>취소</Button>
      <Button variant="primary" busy={busy} onClick={() => onConfirm(dontAskAgain)}>확인</Button>
    </>}
  >
    <div className="stack">
      <div className="inline-note">
        <AlertCircle size={20} />
        <p>
          정밀 레퍼런스(참고 이미지)를 켜고 이미지를 생성하면 <strong>Anlas를 사용합니다</strong>.<br />
          참고 이미지 1장당 생성 1회마다 <strong>5 Anlas</strong>가 소모됩니다 (현재 활성 레퍼런스 {activeRefCount}장).
        </p>
      </div>
      <label className="ref-dont-ask-row">
        <input type="checkbox" checked={dontAskAgain} onChange={e => setDontAskAgain(e.target.checked)} />
        <span>더 이상 묻지 않기 (설정 → 생성 설정에서 언제든 다시 켤 수 있어요)</span>
      </label>
    </div>
  </Dialog>;
}

export function ReferenceItemControls({ draft, model, asset, onChange, onRemove }: {
  draft: Reference;
  model: Model;
  asset?: Asset;
  onChange: (next: Reference) => void;
  onRemove: () => void;
}) {
  const isV5 = model.startsWith('v5');
  const setMode = (mode: Reference['mode']) => onChange({
    ...draft,
    mode,
    preferSameOutfit: mode === 'character&style'
      ? (draft.mode === 'character&style' ? draft.preferSameOutfit ?? true : true)
      : mode === 'character'
        ? (draft.mode === 'character' ? draft.preferSameOutfit ?? false : false)
        : undefined,
  });

  return <div className={`reference-card ${!draft.enabled ? 'disabled' : ''}`}>
    <div className="reference-card-preview">
      {asset ? <a href={asset.url} target="_blank" rel="noreferrer" title="원본 열기"><img src={asset.url} alt="참고 이미지" width={asset.width} height={asset.height} /></a> : <div className="reference-missing">이미지 없음</div>}
      {asset && <small>{asset.width}×{asset.height}</small>}
    </div>
    <div className="reference-card-body">
      <div className="reference-card-top">
        <Toggle label="참조 사용" checked={draft.enabled} onChange={enabled => onChange({ ...draft, enabled })} />
        <IconButton label="참고 이미지 삭제" onClick={onRemove}><Trash2 size={15} /></IconButton>
      </div>
      <Field label="참조 유형">
        <select value={draft.mode} onChange={e => setMode(e.target.value as Reference['mode'])}>
          <option value="character">캐릭터 (Character)</option>
          <option value="style">화풍 (Style)</option>
          <option value="character&style">캐릭터 + 화풍 (Character &amp; Style)</option>
          <option value="outfit" disabled={!isV5 && draft.mode !== 'outfit'}>의상 (Outfit · V5 전용)</option>
        </select>
      </Field>
      {isV5 ? <>
        <Field label={`강도 (0 ~ 5 · 현재 ${draft.strength})`} hint="기본 1이 중간점이에요. 화풍이나 의상이 약하면 1.5 ~ 3 이상으로 높여 보세요.">
          <div className="ref-slider-row">
            <input type="range" min={0} max={5} step={0.05} value={Math.min(5, Math.max(0, draft.strength))} onChange={e => onChange({ ...draft, strength: Number(e.target.value) })} />
            <input type="number" min={0} max={5} step={0.05} value={draft.strength} onChange={e => onChange({ ...draft, strength: Number(e.target.value) })} />
          </div>
        </Field>
        {(draft.mode === 'character' || draft.mode === 'character&style') && (
          <Toggle
            label="같은 의상 유지 (Prefer same outfit · V5)"
            hint={draft.mode === 'character&style' ? '기본 켜짐 · 끄면 화풍과 외형만 가져오고 의상은 프롬프트대로 바꿔요.' : '기본 꺼짐 · 켜면 참고 그림의 의상까지 함께 유지해요.'}
            checked={draft.preferSameOutfit ?? (draft.mode === 'character&style')}
            onChange={preferSameOutfit => onChange({ ...draft, preferSameOutfit })}
          />
        )}
      </> : <>
        <div className="form-grid compact">
          <Field label="강도 (0 ~ 1)">
            <input type="number" min={0} max={1} step={0.05} value={draft.strength} onChange={e => onChange({ ...draft, strength: Number(e.target.value) })} />
          </Field>
          <Field label="충실도 (0 ~ 1)">
            <input type="number" min={0} max={1} step={0.05} value={draft.fidelity} onChange={e => onChange({ ...draft, fidelity: Number(e.target.value) })} />
          </Field>
        </div>
        {(draft.mode === 'outfit' || draft.strength > 1) && (
          <p className="design-notice">현재 V4.5 모델이 선택되어 있어요. 의상 레퍼런스와 1 초과 강도는 V5에서만 사용할 수 있어요.</p>
        )}
      </>}
    </div>
  </div>;
}

export function ReferenceDialog({ project, state, refresh, onClose }: {
  project: Project;
  state: StudioState;
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const [drafts, setDrafts] = useState<Reference[]>(() => project.references.map(r => ({ ...r })));
  const [dirty, setDirty] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const [drag, setDrag] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const task = useTask(refresh);

  useEffect(() => {
    if (!dirty) setDrafts(project.references.map(r => ({ ...r })));
  }, [project.revision, dirty]);

  const assetMap = useMemo(() => new Map(state.assets.map(a => [a.id, a])), [state.assets]);
  const presetAssets = useMemo(() => project.presets.flatMap(preset => {
    const asset = preset.resultAssetId ? assetMap.get(preset.resultAssetId) : undefined;
    return asset ? [{ preset, asset }] : [];
  }), [project.presets, assetMap]);

  const activeCount = drafts.filter(r => r.enabled).length;
  const modelLabel = state.settings.model.replace('v', 'V').replace('-', ' ');

  async function saveDrafts(nextDrafts = drafts) {
    await api(`/api/projects/${project.id}`, 'PATCH', { references: nextDrafts });
    setDirty(false);
  }

  function updateItem(index: number, next: Reference) {
    setDrafts(current => current.map((item, i) => i === index ? next : item));
    setDirty(true);
  }

  function removeItem(index: number) {
    const next = drafts.filter((_, i) => i !== index);
    setDrafts(next);
    void task.run(async () => {
      await api(`/api/projects/${project.id}`, 'PATCH', { references: next });
      setDirty(false);
    });
  }

  function uploadFiles(files: FileList | null) {
    if (!files || !files.length) return;
    const list = Array.from(files);
    void task.run(async () => {
      let currentRefs = [...drafts];
      for (const file of list) {
        if (currentRefs.length >= 16) break;
        const form = new FormData();
        form.append('file', file);
        form.append('kind', 'reference');
        const created = await api<Asset>(`/api/projects/${project.id}/assets`, 'POST', form);
        const enabled = currentRefs.filter(r => r.enabled).length < 8;
        currentRefs = [...currentRefs, { assetId: created.id, enabled, strength: 1, fidelity: 1, mode: 'character' }];
      }
      await api(`/api/projects/${project.id}`, 'PATCH', { references: currentRefs });
      setDrafts(currentRefs);
      setDirty(false);
    });
  }

  function addFromExistingAsset(assetId: string) {
    void task.run(async () => {
      if (dirty) await api(`/api/projects/${project.id}`, 'PATCH', { references: drafts });
      const res = await api<{ project: Project }>(`/api/projects/${project.id}/references/from-assets`, 'POST', { assetIds: [assetId], mode: 'character' });
      setDrafts(res.project.references.map(r => ({ ...r })));
      setDirty(false);
    });
  }

  return <Dialog
    className="reference-dialog"
    title={`레퍼런스 관리 · ${project.name}`}
    subtitle={`현재 모델(${modelLabel}) · 활성 ${activeCount}/8장 · 참고 이미지 1장당 생성마다 5 Anlas 사용`}
    onClose={() => { if (dirty) void task.run(async () => { await saveDrafts(); onClose(); }); else onClose(); }}
    footer={<>
      <span className="muted">{dirty ? '저장하지 않은 변경사항이 있어요' : `총 ${drafts.length}장 등록됨`}</span>
      <Button onClick={onClose}>닫기</Button>
      <Button variant="primary" busy={task.busy} onClick={() => void task.run(async () => { if (dirty) await saveDrafts(); onClose(); })}>
        {dirty ? <><Save size={15} />저장 후 닫기</> : <><Check size={15} />확인</>}
      </Button>
    </>}
  >
    <div className="stack">
      <div className="ref-dialog-toolbar">
        <input ref={fileInput} type="file" multiple accept="image/png,image/jpeg,image/webp" className="visually-hidden" onChange={e => { uploadFiles(e.target.files); e.target.value = ''; }} />
        <Button variant="primary" busy={task.busy} disabled={drafts.length >= 16} onClick={() => fileInput.current?.click()}>
          <Upload size={15} />파일에서 참고 그림 추가
        </Button>
        <Button busy={task.busy} disabled={!presetAssets.length || drafts.length >= 16} onClick={() => setShowPicker(v => !v)}>
          <Images size={15} />{showPicker ? '캐릭터 에셋 목록 접기' : `현재 캐릭터 이미지에서 선택 (${presetAssets.length})`}
        </Button>
        {dirty && <Button busy={task.busy} onClick={() => void task.run(() => saveDrafts())}><Save size={15} />지금 저장</Button>}
      </div>

      {showPicker && presetAssets.length > 0 && (
        <div className="ref-asset-picker">
          <div className="section-heading">
            <strong>클릭하면 참고 이미지로 복사·등록돼요 (에셋 보드에서 우클릭으로도 추가 가능!)</strong>
            <IconButton label="목록 닫기" onClick={() => setShowPicker(false)}><X size={15} /></IconButton>
          </div>
          <div className="ref-asset-picker-grid">
            {presetAssets.map(({ preset, asset }) => (
              <button type="button" key={preset.id} className="ref-picker-tile" disabled={task.busy || drafts.length >= 16} onClick={() => addFromExistingAsset(asset.id)} title={`${preset.label} 이미지를 레퍼런스에 추가`}>
                <img src={asset.url} alt={preset.label} loading="lazy" />
                <span>{preset.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

      {drafts.length === 0 ? (
        <button
          type="button"
          className={`dropzone ${drag ? 'dragging' : ''}`}
          onClick={() => fileInput.current?.click()}
          onDragOver={e => { e.preventDefault(); setDrag(true); }}
          onDragLeave={() => setDrag(false)}
          onDrop={e => { e.preventDefault(); setDrag(false); uploadFiles(e.dataTransfer.files); }}
        >
          <ImagePlus size={30} />
          <strong>참고할 캐릭터·화풍·의상 이미지를 놓거나 선택하세요</strong>
          <span>V4.5 &amp; V5 정밀 레퍼런스 지원 · V5에서는 의상(Outfit) 복사 및 강도 0~5 지원 · 보드에서 에셋 우클릭으로도 추가 가능</span>
        </button>
      ) : (
        <div
          className={`reference-card-list ${drag ? 'dragging' : ''}`}
          onDragOver={e => { e.preventDefault(); setDrag(true); }}
          onDragLeave={() => setDrag(false)}
          onDrop={e => { e.preventDefault(); setDrag(false); uploadFiles(e.dataTransfer.files); }}
        >
          {drafts.map((item, index) => (
            <ReferenceItemControls
              key={`${item.assetId}-${index}`}
              draft={item}
              model={state.settings.model}
              asset={assetMap.get(item.assetId)}
              onChange={next => updateItem(index, next)}
              onRemove={() => removeItem(index)}
            />
          ))}
        </div>
      )}
    </div>
  </Dialog>;
}
