import { useCallback, useEffect, useState } from 'react';
import {
  AtSign,
  Check,
  ChevronRight,
  Copy,
  FileCode2,
  FileText,
  Folder,
  FolderTree,
  Layers,
  Minimize2,
  RefreshCw,
  X,
} from 'lucide-react';
import { api } from '../api';
import type {
  ProjectFileContentResponse,
  ProjectFilesResponse,
  ReviewResponse,
  SessionSummary,
} from '../types';

export type RightPanelTab = 'files' | 'review' | 'context';

interface RightPanelProps {
  tab: RightPanelTab;
  onChangeTab: (tab: RightPanelTab) => void;
  projectId: string | null;
  session: SessionSummary | null;
  canControl: boolean;
  onCompact: () => Promise<void>;
  onInsertReference: (refText: string) => void;
  onClose: () => void;
}

const STATUS_LABELS: Record<string, string> = {
  A: '新規',
  'A?': '未追跡',
  M: '変更',
  D: '削除',
  T: '種別',
  U: '競合',
};

function DiffView({ patch }: { patch: string }) {
  return (
    <pre className="ag-diff-pre">
      {patch.split('\n').map((line, i) => {
        const cls = line.startsWith('+')
          ? 'ag-diff-add'
          : line.startsWith('-')
            ? 'ag-diff-del'
            : line.startsWith('@@')
              ? 'ag-diff-hunk'
              : '';
        return (
          <span key={i} className={`ag-diff-line ${cls}`}>
            {line}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}

function FilesTab({
  projectId,
  onInsertReference,
}: {
  projectId: string;
  onInsertReference: (refText: string) => void;
}) {
  const [dirPath, setDirPath] = useState('');
  const [listing, setListing] = useState<ProjectFilesResponse | null>(null);
  const [fileView, setFileView] = useState<ProjectFileContentResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const loadDir = useCallback(
    async (rel: string) => {
      setLoading(true);
      setError(null);
      setFileView(null);
      try {
        const res = await api<ProjectFilesResponse>(
          `/api/project/${projectId}/files?path=${encodeURIComponent(rel)}`,
        );
        setDirPath(res.path);
        setListing(res);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'ファイル一覧の取得に失敗しました。');
      } finally {
        setLoading(false);
      }
    },
    [projectId],
  );

  const openFile = async (rel: string) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<ProjectFileContentResponse>(
        `/api/project/${projectId}/file?path=${encodeURIComponent(rel)}`,
      );
      setFileView(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ファイルの読み込みに失敗しました。');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadDir('');
  }, [loadDir]);

  const crumbs = dirPath ? dirPath.split('/') : [];

  return (
    <div className="ag-files-tab">
      <div className="ag-files-crumbs">
        <button type="button" className="ag-crumb-btn" onClick={() => void loadDir('')}>
          root
        </button>
        {crumbs.map((part, idx) => {
          const target = crumbs.slice(0, idx + 1).join('/');
          return (
            <span key={target} className="ag-crumb-seg">
              <ChevronRight size={12} />
              <button type="button" className="ag-crumb-btn" onClick={() => void loadDir(target)}>
                {part}
              </button>
            </span>
          );
        })}
        <button
          type="button"
          className="ag-icon-btn ag-files-refresh"
          onClick={() => void (fileView ? openFile(fileView.path) : loadDir(dirPath))}
          disabled={loading}
          title="更新"
          aria-label="更新"
        >
          <RefreshCw size={13} className={loading ? 'ag-spin' : ''} />
        </button>
      </div>

      {error && <p className="ag-error-text">{error}</p>}

      {fileView ? (
        <div className="ag-file-preview">
          <div className="ag-file-preview-head">
            <span className="ag-review-file-path">{fileView.path}</span>
            <div className="ag-file-preview-actions">
              <button
                type="button"
                className="ag-icon-btn"
                title={`@${fileView.path} を入力欄に挿入`}
                aria-label="パスを入力欄に挿入"
                onClick={() => onInsertReference(`@${fileView.path} `)}
              >
                <AtSign size={14} />
              </button>
              {!fileView.binary && (
                <button
                  type="button"
                  className="ag-icon-btn"
                  title="内容をコピー"
                  aria-label="ファイル内容をコピー"
                  onClick={() => {
                    navigator.clipboard.writeText(fileView.content).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    });
                  }}
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                </button>
              )}
              <button
                type="button"
                className="ag-icon-btn"
                title="一覧に戻る"
                aria-label="一覧に戻る"
                onClick={() => setFileView(null)}
              >
                <X size={14} />
              </button>
            </div>
          </div>
          {fileView.binary ? (
            <p className="ag-muted">バイナリファイルのためプレビューできません（{fileView.size} bytes）。</p>
          ) : (
            <>
              <pre className="ag-file-code">{fileView.content}</pre>
              {fileView.truncated && <p className="ag-muted">先頭 256 KB のみ表示しています。</p>}
            </>
          )}
        </div>
      ) : (
        <div className="ag-file-list">
          {listing?.entries.map(entry => (
            <div key={entry.path} className="ag-file-row">
              <button
                type="button"
                className="ag-file-btn"
                onClick={() => void (entry.kind === 'dir' ? loadDir(entry.path) : openFile(entry.path))}
              >
                {entry.kind === 'dir' ? <Folder size={14} /> : <FileText size={14} />}
                <span className="ag-file-name">{entry.name}</span>
              </button>
              <button
                type="button"
                className="ag-icon-btn ag-file-ref-btn"
                title={`@${entry.path} を入力欄に挿入`}
                aria-label={`${entry.name} を参照`}
                onClick={() => onInsertReference(`@${entry.path} `)}
              >
                <AtSign size={13} />
              </button>
            </div>
          ))}
          {listing && listing.entries.length === 0 && <p className="ag-muted">ファイルがありません。</p>}
          {listing?.truncated && <p className="ag-muted">先頭 200 件のみ表示しています。</p>}
        </div>
      )}
    </div>
  );
}

function ReviewTab({ sessionId }: { sessionId: string }) {
  const [report, setReport] = useState<ReviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api<ReviewResponse>(`/api/session/${sessionId}/review`);
      setReport(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : '差分の取得に失敗しました。');
    } finally {
      setLoading(false);
    }
  }, [sessionId]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="ag-review-tab-body">
      <div className="ag-review-subhead">
        <span className="ag-review-meta">
          {report?.kind === 'git'
            ? report.base === 'HEAD'
              ? 'HEAD との差分'
              : '初回コミット前の差分'
            : ''}
        </span>
        <button
          type="button"
          className="ag-icon-btn"
          onClick={() => void load()}
          disabled={loading}
          title="差分を更新"
          aria-label="差分を更新"
        >
          <RefreshCw size={13} className={loading ? 'ag-spin' : ''} />
        </button>
      </div>
      {loading && !report && <p className="ag-muted">差分を読み込み中...</p>}
      {error && <p className="ag-error-text">{error}</p>}
      {report?.kind === 'none' && <p className="ag-muted">{report.message}</p>}
      {report?.kind === 'git' && (
        <>
          {report.files && report.files.length > 0 ? (
            <ul className="ag-review-file-list">
              {report.files.map(item => (
                <li key={item.path} className="ag-review-file-item">
                  <div className="ag-review-file-row">
                    <span className={`ag-status-badge status-${item.status.replace('?', 'u')}`}>
                      {STATUS_LABELS[item.status] ?? item.status}
                    </span>
                    <span className="ag-review-file-path">{item.path}</span>
                  </div>
                  {item.patch !== undefined && (
                    <details className="ag-review-details">
                      <summary>新規ファイルのプレビュー</summary>
                      {item.patch === null ? (
                        <p className="ag-muted">この形式またはサイズのファイルはプレビューできません。</p>
                      ) : (
                        <DiffView patch={item.patch} />
                      )}
                    </details>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="ag-muted">変更ファイルはありません。</p>
          )}
          {report.truncated && <p className="ag-muted">ファイル一覧は表示上限（250件）に達しました。</p>}
          {report.diff && (
            <details className="ag-review-details" open>
              <summary>作業ツリー差分</summary>
              <DiffView patch={report.diff} />
            </details>
          )}
          {report.staged && (
            <details className="ag-review-details" open>
              <summary>ステージ済み差分</summary>
              <DiffView patch={report.staged} />
            </details>
          )}
        </>
      )}
    </div>
  );
}

function formatTokens(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function ContextTab({
  session,
  canControl,
  onCompact,
}: {
  session: SessionSummary;
  canControl: boolean;
  onCompact: () => Promise<void>;
}) {
  const [compacting, setCompacting] = useState(false);
  const usage = session.stats?.contextUsage ?? null;
  const tokens = session.stats?.tokens ?? null;
  const isBusy = ['queued', 'running', 'waiting', 'stopping'].includes(session.state);
  const canCompact = canControl && !isBusy && !session.unresolved && !session.archived && Boolean(session.piId);

  const windowTokens = usage?.contextWindow ?? 0;
  const usedTokens = usage?.tokens ?? 0;
  const usedPct = windowTokens > 0 ? Math.min(100, (usedTokens / windowTokens) * 100) : 0;
  const bufferPct = windowTokens > 0 ? Math.min(15, Math.max(0, 100 - usedPct)) : 0;
  const freePct = windowTokens > 0 ? Math.max(0, 100 - usedPct - bufferPct) : 0;
  const bufferTokens = Math.round(windowTokens * (bufferPct / 100));
  const freeTokens = Math.max(0, windowTokens - usedTokens - bufferTokens);
  const remainingTokens = Math.max(0, windowTokens - usedTokens);

  return (
    <div className="ag-ctx-tab">
      <div className="ag-ctx-head">
        <span className="ag-ctx-title">Context Usage</span>
        <button
          type="button"
          className="ag-btn-secondary ag-compact-btn"
          disabled={!canCompact || compacting}
          onClick={async () => {
            setCompacting(true);
            try {
              await onCompact();
            } finally {
              setCompacting(false);
            }
          }}
        >
          <Minimize2 size={13} />
          <span>{compacting ? '圧縮中...' : 'コンテキストを圧縮'}</span>
        </button>
      </div>

      <p className="ag-mono-meta">Model: {session.model}</p>

      {!usage ? (
        <p className="ag-muted">まだ統計情報はありません。指示を 1 回実行すると表示されます。</p>
      ) : (
        <>
          <div className="ag-ctx-summary-row">
            <div>
              <div className="ag-ctx-main-num">
                <strong>{formatTokens(usedTokens)}</strong> / {formatTokens(windowTokens)} tokens
              </div>
              <div className="ag-muted">Remaining {formatTokens(remainingTokens)}</div>
            </div>
            <div className="ag-ctx-pct">{usedPct.toFixed(1)}%</div>
          </div>

          <svg className="ag-ctx-bar" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
            <rect className="ag-ctx-seg-used" x="0" y="0" width={usedPct} height="6" />
            <rect className="ag-ctx-seg-free" x={usedPct} y="0" width={freePct} height="6" />
            <rect className="ag-ctx-seg-buf" x={usedPct + freePct} y="0" width={bufferPct} height="6" />
          </svg>

          <ul className="ag-ctx-legend">
            <li>
              <span className="ag-ctx-dot is-used" />
              <span>Used</span>
              <span className="ag-ctx-val">{formatTokens(usedTokens)} ({usedPct.toFixed(1)}%)</span>
            </li>
            <li>
              <span className="ag-ctx-dot is-free" />
              <span>Free</span>
              <span className="ag-ctx-val">{formatTokens(freeTokens)} ({freePct.toFixed(1)}%)</span>
            </li>
            <li>
              <span className="ag-ctx-dot is-buf" />
              <span>Autocompact buffer</span>
              <span className="ag-ctx-val">{formatTokens(bufferTokens)} ({bufferPct.toFixed(1)}%)</span>
            </li>
          </ul>

          {tokens && (
            <details className="ag-review-details">
              <summary>詳細（トークン内訳・メッセージ数）</summary>
              <dl className="ag-ctx-dl">
                <dt>Input</dt><dd>{(tokens.input ?? 0).toLocaleString()}</dd>
                <dt>Output</dt><dd>{(tokens.output ?? 0).toLocaleString()}</dd>
                <dt>Cache Read</dt><dd>{(tokens.cacheRead ?? 0).toLocaleString()}</dd>
                <dt>Cache Write</dt><dd>{(tokens.cacheWrite ?? 0).toLocaleString()}</dd>
                <dt>Total</dt><dd>{(tokens.total ?? 0).toLocaleString()}</dd>
                <dt>Messages</dt><dd>{session.stats?.totalMessages ?? '-'}</dd>
                <dt>Tool Calls</dt><dd>{session.stats?.toolCalls ?? '-'}</dd>
              </dl>
            </details>
          )}
        </>
      )}
    </div>
  );
}

export function RightPanel({
  tab,
  onChangeTab,
  projectId,
  session,
  canControl,
  onCompact,
  onInsertReference,
  onClose,
}: RightPanelProps) {
  return (
    <aside className="ag-review-pane" aria-label="プロジェクト・差分・コンテキストパネル">
      <div className="ag-review-head">
        <div className="ag-right-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'files'}
            className={`ag-right-tab${tab === 'files' ? ' is-active' : ''}`}
            onClick={() => onChangeTab('files')}
          >
            <FolderTree size={14} />
            <span>ファイル</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'review'}
            className={`ag-right-tab${tab === 'review' ? ' is-active' : ''}`}
            onClick={() => onChangeTab('review')}
            disabled={!session}
          >
            <FileCode2 size={14} />
            <span>差分</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'context'}
            className={`ag-right-tab${tab === 'context' ? ' is-active' : ''}`}
            onClick={() => onChangeTab('context')}
            disabled={!session}
          >
            <Layers size={14} />
            <span>コンテキスト</span>
          </button>
        </div>
        <button type="button" className="ag-icon-btn" onClick={onClose} title="閉じる" aria-label="パネルを閉じる">
          <X size={15} />
        </button>
      </div>

      <div className="ag-review-body">
        {tab === 'files' ? (
          projectId ? (
            <FilesTab projectId={projectId} onInsertReference={onInsertReference} />
          ) : (
            <p className="ag-muted">プロジェクトを選択してください。</p>
          )
        ) : tab === 'review' ? (
          session ? (
            <ReviewTab sessionId={session.id} />
          ) : (
            <p className="ag-muted">会話を開くと変更レビューを表示できます。</p>
          )
        ) : session ? (
          <ContextTab session={session} canControl={canControl} onCompact={onCompact} />
        ) : (
          <p className="ag-muted">会話を開くとコンテキスト使用量を表示できます。</p>
        )}
      </div>
    </aside>
  );
}
