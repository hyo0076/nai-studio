import { useRef, useState } from 'react';
import { Check, Layers, Paintbrush, Search, Trash2, Upload, X } from 'lucide-react';
import type { Asset, InpaintMask, InpaintSourceMode, Project, StudioState } from '../shared/types';
import { api } from './api';
import { Button, Dialog, EmptyState, ErrorNotice, Field, Toggle, useTask } from './components';
import { InpaintMaskEditor } from './InpaintMaskEditor';

export function InpaintBatchDialog({
  project,
  presetIds,
  state,
  refresh,
  onClose,
}: {
  project: Project;
  presetIds: string[];
  state: StudioState;
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const targetPresets = project.presets.filter(p => presetIds.includes(p.id));
  const firstInpaint = targetPresets.find(p => p.inpaint?.enabled)?.inpaint ?? targetPresets[0]?.inpaint ?? null;
  const firstPresetAsset = targetPresets.map(p => p.resultAssetId).find(Boolean) ?? null;

  const [sourceMode, setSourceMode] = useState<InpaintSourceMode>(() => firstInpaint?.sourceMode ?? (firstPresetAsset ? 'asset' : 'preset'));
  const [sourceAssetId, setSourceAssetId] = useState<string>(() => firstInpaint?.sourceAssetId || firstPresetAsset || '');
  const [maskId, setMaskId] = useState<string>(() => firstInpaint?.maskId || state.masks?.[0]?.id || '');
  const [strength, setStrength] = useState<number>(() => firstInpaint?.strength ?? 0.7);
  const [preserveOutside, setPreserveOutside] = useState<boolean>(() => firstInpaint?.preserveOutside ?? true);
  const [maskSearch, setMaskSearch] = useState('');
  const [confirmDeleteMaskId, setConfirmDeleteMaskId] = useState<string | null>(null);
  const [editorTarget, setEditorTarget] = useState<{ initialMask?: InpaintMask | null } | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const task = useTask(refresh);

  const masks = state.masks ?? [];
  const filteredMasks = masks.filter(m => !maskSearch.trim() || m.name.toLowerCase().includes(maskSearch.trim().toLowerCase()));
  const selectedMask = masks.find(m => m.id === maskId) ?? null;

  // Candidate base images: current project images first, then other characters' adopted images
  const projectImages = state.assets.filter(a => a.projectId === project.id && a.kind !== 'reference').reverse();
  const selectedSourceAsset: Asset | undefined = sourceAssetId
    ? state.assets.find(a => a.id === sourceAssetId)
    : undefined;
  const previewBaseAsset: Asset | undefined =
    (sourceMode === 'asset' ? selectedSourceAsset : undefined)
    ?? (firstPresetAsset ? state.assets.find(a => a.id === firstPresetAsset) : undefined)
    ?? projectImages[0];

  const activeMaskCount = targetPresets.filter(p => p.inpaint?.enabled).length;
  const presetsWithOwnImage = targetPresets.filter(p => Boolean(p.resultAssetId)).length;
  const effectiveModel = (project.stylePresetId ? state.styles.find(s => s.id === project.stylePresetId)?.generation?.model : undefined) ?? state.settings.model;
  const effectiveBg = (project.stylePresetId ? state.styles.find(s => s.id === project.stylePresetId)?.generation?.background : undefined) ?? state.settings.background;

  const uploadBaseImage = (file: File) => {
    void task.run(async () => {
      const form = new FormData();
      form.append('file', file);
      form.append('kind', 'imported');
      const created = await api<Asset>(`/api/projects/${project.id}/assets`, 'POST', form);
      await refresh();
      setSourceMode('asset');
      setSourceAssetId(created.id);
    });
  };

  const applyBatch = () => {
    if (!maskId) {
      task.setError('적용할 마스크를 선택하거나 새로 칠해 주세요.');
      return;
    }
    if (sourceMode === 'asset' && !sourceAssetId) {
      task.setError('공통으로 사용할 기준 원본 이미지를 선택하거나 업로드해 주세요.');
      return;
    }
    void task.run(async () => {
      await api(`/api/projects/${project.id}/inpaint/batch`, 'POST', {
        presetIds: targetPresets.map(p => p.id),
        enabled: true,
        sourceMode,
        sourceAssetId: sourceMode === 'asset' ? sourceAssetId : null,
        maskId,
        strength,
        preserveOutside,
      });
      onClose();
    });
  };

  const disableBatch = () => {
    void task.run(async () => {
      await api(`/api/projects/${project.id}/inpaint/batch`, 'POST', {
        presetIds: targetPresets.map(p => p.id),
        enabled: false,
      });
      onClose();
    });
  };

  if (editorTarget) {
    return (
      <InpaintMaskEditor
        baseImageUrl={previewBaseAsset?.url ?? null}
        baseWidth={previewBaseAsset?.width ?? state.settings.width}
        baseHeight={previewBaseAsset?.height ?? state.settings.height}
        baseAssetId={previewBaseAsset?.id ?? null}
        initialMask={editorTarget.initialMask ?? null}
        masks={masks}
        refresh={refresh}
        onSaved={saved => {
          setMaskId(saved.id);
          setEditorTarget(null);
        }}
        onClose={() => setEditorTarget(null)}
      />
    );
  }

  return (
    <Dialog
      className="inpaint-batch-dialog"
      title={`인페인트 마스크 적용 (${targetPresets.length}개 프리셋)`}
      subtitle="마스크는 따로 [마스크 끄기]를 누르기 전까지 계속 유지돼요. 어느 캐릭터·폴더에서도 저장한 마스크를 꺼내 쓸 수 있어요."
      onClose={onClose}
      footer={
        <>
          {activeMaskCount > 0 && (
            <Button variant="danger" busy={task.busy} onClick={disableBatch}>
              <X size={15} />선택 {targetPresets.length}개 마스크 끄기
            </Button>
          )}
          <Button disabled={task.busy} onClick={onClose}>닫기</Button>
          <Button variant="primary" busy={task.busy} disabled={!maskId || (sourceMode === 'asset' && !sourceAssetId)} onClick={applyBatch}>
            <Check size={15} />선택한 {targetPresets.length}개 프리셋에 적용
          </Button>
        </>
      }
    >
      <div className="stack">
        <ErrorNotice message={task.error} onDismiss={() => task.setError(null)} />

        <section className="form-section">
          <h3>1. 기준(원본) 이미지 방식</h3>
          <div className="inpaint-mode-cards">
            <button
              type="button"
              className={`inpaint-mode-card ${sourceMode === 'asset' ? 'active' : ''}`}
              onClick={() => setSourceMode('asset')}
            >
              <strong>공통 원본 1장 공유 (A+B 변주 30장)</strong>
              <span>원본 그림 1장과 마스크를 선택한 {targetPresets.length}개 프리셋에 연결해요. 생성 후 다시 뽑아도 항상 원본에서 깔끔하게 재생성돼요.</span>
            </button>
            <button
              type="button"
              className={`inpaint-mode-card ${sourceMode === 'preset' ? 'active' : ''}`}
              onClick={() => setSourceMode('preset')}
            >
              <strong>각 프리셋 현재 이미지 유지 + 마스크만 붙이기</strong>
              <span>프리셋마다 그림(B 쪽 등)이 달라도 각 프리셋의 현재 이미지를 베이스로 마스크 영역만 수정해요. (현재 이미지 있음 {presetsWithOwnImage}/{targetPresets.length})</span>
            </button>
          </div>

          {sourceMode === 'asset' && (
            <div className="inpaint-source-picker">
              <div className="button-row">
                <input
                  ref={uploadInputRef}
                  type="file"
                  className="visually-hidden"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) uploadBaseImage(f); }}
                />
                <Button busy={task.busy} onClick={() => uploadInputRef.current?.click()}>
                  <Upload size={14} />PC에서 원본 그림 업로드
                </Button>
                {selectedSourceAsset && (
                  <span className="muted mono">{selectedSourceAsset.width}×{selectedSourceAsset.height} · {selectedSourceAsset.filename}</span>
                )}
              </div>
              {projectImages.length > 0 && (
                <div className="inpaint-asset-strip" role="listbox" aria-label="이 캐릭터의 이미지 중 원본 선택">
                  {projectImages.slice(0, 36).map(asset => (
                    <button
                      type="button"
                      key={asset.id}
                      className={`inpaint-asset-thumb ${sourceAssetId === asset.id ? 'active' : ''}`}
                      onClick={() => setSourceAssetId(asset.id)}
                      title={`${asset.filename} (${asset.width}×${asset.height})`}
                    >
                      <img src={asset.url} alt={asset.filename} loading="lazy" />
                      {sourceAssetId === asset.id && <span className="inpaint-thumb-check"><Check size={12} /></span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </section>

        <section className="form-section">
          <div className="section-heading">
            <h3>2. 공용 마스크 보관함 ({masks.length}개 · 모든 캐릭터 공용)</h3>
            <Button variant="primary" onClick={() => setEditorTarget({ initialMask: null })}>
              <Paintbrush size={14} />새 마스크 칠하기
            </Button>
          </div>

          {masks.length > 4 && (
            <div className="sidebar-search" style={{ margin: 0 }}>
              <Search size={14} />
              <input value={maskSearch} onChange={e => setMaskSearch(e.target.value)} placeholder="마스크 이름으로 검색" />
            </div>
          )}

          {filteredMasks.length === 0 ? (
            <EmptyState
              icon={<Layers size={24} />}
              title={masks.length === 0 ? '저장된 마스크가 아직 없어요' : '검색 결과가 없어요'}
              action={<Button variant="primary" onClick={() => setEditorTarget({ initialMask: null })}><Paintbrush size={14} />지금 마스크 칠하기</Button>}
            >
              한 번 칠해 저장해 두면 어느 캐릭터·폴더의 프리셋에서도 바로 꺼내 붙일 수 있어요.
            </EmptyState>
          ) : (
            <div className="mask-library-grid">
              {filteredMasks.map(mask => {
                const selected = mask.id === maskId;
                return (
                  <div key={mask.id} className={`mask-card ${selected ? 'active' : ''}`}>
                    <button type="button" className="mask-card-select" onClick={() => setMaskId(mask.id)}>
                      <div className="mask-card-thumb">
                        <img src={mask.url} alt={mask.name} />
                        {selected && <span className="inpaint-thumb-check"><Check size={12} /></span>}
                      </div>
                      <strong className="truncate">{mask.name}</strong>
                      <small className="mono muted">{mask.width}×{mask.height}</small>
                    </button>
                    <div className="mask-card-actions">
                      <Button variant="ghost" onClick={() => setEditorTarget({ initialMask: mask })}>편집</Button>
                      {confirmDeleteMaskId === mask.id ? (
                        <>
                          <Button variant="danger" busy={task.busy} onClick={() => void task.run(async () => {
                            await api(`/api/masks/${mask.id}`, 'DELETE');
                            if (maskId === mask.id) setMaskId('');
                            setConfirmDeleteMaskId(null);
                          })}>삭제</Button>
                          <Button variant="ghost" onClick={() => setConfirmDeleteMaskId(null)}>취소</Button>
                        </>
                      ) : (
                        <Button variant="ghost" onClick={() => setConfirmDeleteMaskId(mask.id)}><Trash2 size={13} /></Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        <section className="form-section">
          <h3>3. 인페인트 강도 및 보호</h3>
          <Field label={`수정 강도 (Strength) · ${strength.toFixed(2)}`} hint="낮을수록 원본 포즈 유지(표정만 변경), 높을수록 마스크 안쪽을 자유롭게 새로 그려요.">
            <input type="range" min={0.1} max={1} step={0.05} value={strength} onChange={e => setStrength(Number(e.target.value))} />
          </Field>
          <div className="llm-preset-chips">
            {([
              [0.45, '0.45 (표정만 살짝)'],
              [0.7, '0.70 (균형 추천)'],
              [0.85, '0.85 (포즈·의상 변주)'],
              [1.0, '1.00 (완전 새로 그리기)'],
            ] as const).map(([val, lbl]) => (
              <button key={lbl} type="button" className={`llm-preset-chip ${Math.abs(strength - val) < 0.01 ? 'active' : ''}`} onClick={() => setStrength(val)}>
                {lbl}
              </button>
            ))}
          </div>
          <Toggle
            label="마스크 바깥 원본 영역 그대로 보존 (add_original_image)"
            hint="켜면(추천) 칠하지 않은 인물 B와 배경이 1픽셀도 변하지 않고 원본 그대로 유지돼요."
            checked={preserveOutside}
            onChange={setPreserveOutside}
          />
          {effectiveModel === 'v5-full' && effectiveBg === 'transparent' && (
            <p className="field-hint">✨ V5 Full 투명 배경 모드예요! 원본이 투명 배경 PNG라면 마스크 바깥 알파가 그대로 유지되고 안쪽도 투명 배경으로 생성돼요.</p>
          )}
          {effectiveModel.startsWith('v5') && project.references.some(r => r.enabled) && (
            <p className="field-hint">ℹ️ NAI V5 인페인팅에서는 서버 제약상 레퍼런스가 자동 제외돼요 (1MP·28스텝 이하 Opus 무료 생성 가능).</p>
          )}
          {selectedMask && (
            <p className="field-hint">적용 대상: <strong>{targetPresets.slice(0, 6).map(p => p.label).join(', ')}{targetPresets.length > 6 ? ` 외 ${targetPresets.length - 6}개` : ''}</strong></p>
          )}
        </section>
      </div>
    </Dialog>
  );
}
