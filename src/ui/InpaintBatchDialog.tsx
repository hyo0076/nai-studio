import { useMemo, useRef, useState } from 'react';
import { Check, Layers, Paintbrush, Search, Trash2, Upload, X } from 'lucide-react';
import type { Asset, InpaintMask, InpaintOutputMode, InpaintSourceMode, Project, StudioState } from '../shared/types';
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
  const [outputMode, setOutputMode] = useState<InpaintOutputMode>(() => firstInpaint?.outputMode ?? 'full');
  const [keepFullInHistory, setKeepFullInHistory] = useState<boolean>(() => firstInpaint?.keepFullInHistory ?? true);
  const [maskSearch, setMaskSearch] = useState('');
  const [confirmDeleteMaskId, setConfirmDeleteMaskId] = useState<string | null>(null);
  const [editorTarget, setEditorTarget] = useState<{ initialMask?: InpaintMask | null } | null>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const task = useTask(refresh);

  const masks = state.masks ?? [];
  const filteredMasks = masks.filter(m => !maskSearch.trim() || m.name.toLowerCase().includes(maskSearch.trim().toLowerCase()));
  const selectedMask = masks.find(m => m.id === maskId) ?? null;

  // Candidate base images: current project images first, then other characters' adopted images
  const assetMap = useMemo(() => new Map(state.assets.map(a => [a.id, a])), [state.assets]);
  const projectImages = useMemo(
    () => state.assets.filter(a => a.projectId === project.id && a.kind !== 'reference').reverse(),
    [state.assets, project.id],
  );
  const selectedSourceAsset: Asset | undefined = sourceAssetId
    ? assetMap.get(sourceAssetId)
    : undefined;
  const previewBaseAsset: Asset | undefined =
    (sourceMode === 'asset' ? selectedSourceAsset : undefined)
    ?? (firstPresetAsset ? assetMap.get(firstPresetAsset) : undefined)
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
        outputMode,
        keepFullInHistory,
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
              <strong>원본 이미지 + 마스크 연결</strong>
              <span>원본 이미지 1장과 마스크를 선택한 프리셋에 연결해요.</span>
            </button>
            <button
              type="button"
              className={`inpaint-mode-card ${sourceMode === 'preset' ? 'active' : ''}`}
              onClick={() => setSourceMode('preset')}
            >
              <strong>이미지에 마스크 프리셋 적용하기</strong>
              <span>각 프리셋의 현재 이미지를 유지한 채 마스크만 적용해요. (이미지 있음 {presetsWithOwnImage}/{targetPresets.length})</span>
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
        </section>

        <section className="form-section">
          <h3>4. 출력 방식 (마스크 영역 파츠 분리)</h3>
          <div className="inpaint-output-cards">
            {([
              ['full', '전체 합성 유지', '마스크 안팎이 합쳐진 전체 이미지를 그대로 저장해요.'],
              ['cutout_transparent', '마스크 부분만 (바깥 투명)', '칠한 영역만 남기고 바깥을 투명 PNG(alpha=0) 파츠로 저장해요.'],
              ['cutout_white', '마스크 부분만 (바깥 흰 배경)', '칠한 영역만 남기고 바깥을 순백(#ffffff) 배경으로 채워 저장해요.'],
            ] as const).map(([mode, title, desc]) => (
              <button
                key={mode}
                type="button"
                className={`inpaint-mode-card ${outputMode === mode ? 'active' : ''}`}
                onClick={() => setOutputMode(mode)}
              >
                <strong>{title}</strong>
                <span>{desc}</span>
              </button>
            ))}
          </div>
          {outputMode !== 'full' && (
            <>
              <Toggle
                label="전체 합성본도 이전 기록(히스토리)에 함께 보관"
                hint="켜면 더블클릭 기록 창에서 전체 합쳐진 그림을 확인하거나 다음 단계 원본으로 바로 꺼내 쓸 수 있어요."
                checked={keepFullInHistory}
                onChange={setKeepFullInHistory}
              />
              {sourceMode === 'preset' && (
                <p className="field-hint">💡 반복 파츠 생성에는 위 1번에서 <strong>원본 이미지 + 마스크 연결</strong> 방식을 쓰면 원본이 손상되지 않고 계속 깔끔하게 뽑혀요.</p>
              )}
              {effectiveModel === 'v5-full' && effectiveBg === 'transparent' && outputMode === 'cutout_transparent' ? (
                <p className="field-hint">✨ V5 Full 투명 배경 + 바깥 투명화 조합이에요! 캐릭터 주변 여백까지 투명하게 빠져서 배경·인물 레이어를 자유롭게 겹칠 수 있어요.</p>
              ) : outputMode === 'cutout_transparent' ? (
                <p className="field-hint">💡 일반 배경에서는 마스크 바깥만 투명해지고 안쪽 배경은 유지돼요(원본 위에 덮어쓰는 표정·포즈 패치 용도에 적합). 완전 독립 투명 캐릭터 파츠를 뽑으려면 V5 Full 투명 배경 설정과 함께 사용해 보세요.</p>
              ) : null}
            </>
          )}
          {effectiveModel === 'v5-full' && effectiveBg === 'transparent' && outputMode === 'full' && (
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
