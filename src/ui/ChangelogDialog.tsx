import { useState } from 'react';
import { AlertTriangle, Bot, Compass, ExternalLink, Hand, Lightbulb, Sparkles } from 'lucide-react';
import { RELEASE_CHANGELOG, type ReleaseEntry } from '../shared/changelog';
import { Button, Dialog } from './components';

export function ChangelogDialog({
  currentVersion,
  justUpdatedBanner,
  pendingRelease,
  onClose,
}: {
  currentVersion?: string;
  justUpdatedBanner?: boolean;
  pendingRelease?: { version: string; notes: string | null; releaseUrl?: string | null; applied?: boolean } | null;
  onClose: () => void;
}) {
  const [selectedVersion, setSelectedVersion] = useState<string>(() => {
    if (currentVersion && RELEASE_CHANGELOG.some(e => e.version === currentVersion)) return currentVersion;
    return RELEASE_CHANGELOG[0]?.version ?? '';
  });

  const entry: ReleaseEntry | undefined = RELEASE_CHANGELOG.find(e => e.version === selectedVersion) ?? RELEASE_CHANGELOG[0];
  const showPending = Boolean(pendingRelease);

  return (
    <Dialog
      className="changelog-dialog"
      title={
        pendingRelease?.applied
          ? `v${pendingRelease.version} 업데이트 완료 · 변경 내역`
          : pendingRelease
            ? `새 업데이트 v${pendingRelease.version} 미리보기`
            : justUpdatedBanner && entry
              ? `✨ v${entry.version} 업데이트가 적용되었어요!`
              : '업데이트 내역 · 사용 가이드'
      }
      onClose={onClose}
      footer={
        <>
          {pendingRelease?.releaseUrl && (
            <a className="button" href={pendingRelease.releaseUrl} target="_blank" rel="noreferrer">
              <ExternalLink size={14} />GitHub 릴리즈
            </a>
          )}
          <Button variant="primary" onClick={onClose}>확인했어요</Button>
        </>
      }
    >
      <div className="changelog-body">
        {pendingRelease?.applied && (
          <div className="inline-note">
            <Sparkles size={18} />
            <p>
              <strong>v{pendingRelease.version}</strong> 파일 업데이트가 완료되었어요! 기존 캐릭터·이미지 데이터는 그대로 보존되며, 서버를 재시작(<code>Stop-Nyoru-Studio.cmd</code> → <code>Nyoru-Studio.cmd</code>)하면 새 기능이 완전히 적용돼요.
            </p>
          </div>
        )}

        {showPending && pendingRelease?.notes ? (
          <div className="changelog-raw-notes">
            <pre>{pendingRelease.notes}</pre>
          </div>
        ) : (
          <>
            {RELEASE_CHANGELOG.length > 1 && (
              <div className="llm-preset-chips" role="tablist" aria-label="버전 선택">
                {RELEASE_CHANGELOG.map(rel => (
                  <button
                    key={rel.version}
                    type="button"
                    role="tab"
                    aria-selected={rel.version === entry?.version}
                    className={`llm-preset-chip ${rel.version === entry?.version ? 'active' : ''}`}
                    onClick={() => setSelectedVersion(rel.version)}
                  >
                    v{rel.version} ({rel.date})
                  </button>
                ))}
              </div>
            )}

            {entry && (
              <>
                <div className="changelog-headline">
                  <strong>v{entry.version}</strong>
                  <span>{entry.headline}</span>
                </div>

                <div className="changelog-items">
                  {entry.items.map((item, idx) => (
                    <article key={idx} className="changelog-card">
                      <h3>{item.title}</h3>
                      <p className="changelog-summary">{item.summary}</p>
                      <dl className="changelog-guide-list">
                        <div>
                          <dt><Lightbulb size={13} />이렇게 쓰면 좋아요</dt>
                          <dd>{item.howToUse}</dd>
                        </div>
                        <div>
                          <dt><Compass size={13} />어디에 있나요?</dt>
                          <dd>{item.whereToFind}</dd>
                        </div>
                        <div>
                          <dt><Bot size={13} />AI 사용 가능 여부</dt>
                          <dd>{item.aiSupport}</dd>
                        </div>
                        <div>
                          <dt><Hand size={13} />수동 설정 방법</dt>
                          <dd>{item.manualControl}</dd>
                        </div>
                      </dl>
                      {item.cautions && (
                        <div className="changelog-caution">
                          <AlertTriangle size={14} />
                          <span><strong>주의할 점:</strong> {item.cautions}</span>
                        </div>
                      )}
                    </article>
                  ))}
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
