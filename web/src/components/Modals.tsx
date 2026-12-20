import { useEffect, useState } from 'react';
import { Plus, Power, RefreshCw, Trash2, X } from 'lucide-react';
import { DELIVERIES, POWER_STATES, api } from '../api';
import type { HomeResponse, ModelOption, PowerStatus, PromptPreset, SessionSummary } from '../types';

export function ModelsModal({
  open,
  models,
  onClose,
  onAdd,
  onRemove,
}: {
  open: boolean;
  models: ModelOption[];
  onClose: () => void;
  onAdd: (spec: {
    provider: string;
    id: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    contextWindow: number;
    maxTokens: number;
    supportsImage: boolean;
    reasoning: boolean;
  }) => Promise<void>;
  onRemove: (provider: string, id: string) => Promise<void>;
}) {
  const [provider, setProvider] = useState('');
  const [modelId, setModelId] = useState('');
  const [name, setName] = useState('');
  const [baseUrl, setBaseUrl] = useState('http://127.0.0.1:18080/v1');
  const [apiKey, setApiKey] = useState('');
  const [contextWindow, setContextWindow] = useState('131072');
  const [maxTokens, setMaxTokens] = useState('16384');
  const [supportsImage, setSupportsImage] = useState(false);
  const [reasoning, setReasoning] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setError(null);
    }
  }, [open]);

  if (!open) return null;

  const fmtTok = (n?: number | null) => {
    if (!n) return '-';
    if (n >= 1024) return `${Math.round(n / 1024)}K`;
    return String(n);
  };

  return (
    <div className="ag-modal-backdrop" role="dialog" aria-modal="true" aria-label="LLM モデルの管理">
      <div className="ag-modal ag-modal-wide">
        <div className="ag-modal-head">
          <h2>LLM モデルの管理</h2>
          <button type="button" className="ag-icon-btn" onClick={onClose} aria-label="閉じる">
            <X size={16} />
          </button>
        </div>

        <div className="ag-modal-form">
          <div className="ag-models-list" aria-label="登録済みモデル一覧">
            {models.map(m => (
              <div key={`${m.provider}::${m.id}`} className="ag-model-row">
                <div className="ag-model-row-main">
                  <div className="ag-model-row-title">
                    <strong>{m.name}</strong>
                    <span className="ag-model-badge">{m.provider}</span>
                    {m.supportsImage && <span className="ag-model-badge">画像</span>}
                    {m.reasoning && <span className="ag-model-badge">推論</span>}
                  </div>
                  <div className="ag-model-row-meta">
                    <span>{m.id}</span>
                    <span>•</span>
                    <span>{m.baseUrl ?? ''}</span>
                    {(m.contextWindow || m.maxTokens) && (
                      <>
                        <span>•</span>
                        <span>
                          ctx {fmtTok(m.contextWindow)} / max {fmtTok(m.maxTokens)}
                        </span>
                      </>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  className="ag-icon-btn"
                  disabled={busy || models.length <= 1}
                  title={models.length <= 1 ? '最後の1件は削除できません' : `${m.name} を削除`}
                  aria-label={`${m.name} を削除`}
                  onClick={async () => {
                    if (!confirm(`モデル「${m.name}」(${m.provider} / ${m.id}) を削除しますか？`)) return;
                    setBusy(true);
                    setError(null);
                    try {
                      await onRemove(m.provider, m.id);
                    } catch (err) {
                      setError(err instanceof Error ? err.message : '削除に失敗しました。');
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>

          <hr className="ag-modal-sep" />

          <h3 className="ag-modal-subtitle">モデルを追加</h3>
          {error && <p className="ag-modal-error">{error}</p>}
          <form
            className="ag-modal-form"
            onSubmit={async e => {
              e.preventDefault();
              setBusy(true);
              setError(null);
              try {
                const ctxNum = Number(contextWindow);
                const maxNum = Number(maxTokens);
                if (!Number.isFinite(ctxNum) || !Number.isFinite(maxNum)) {
                  throw new Error('コンテキスト長・最大出力は数値で入力してください。');
                }
                await onAdd({
                  provider: provider.trim(),
                  id: modelId.trim(),
                  name: name.trim(),
                  baseUrl: baseUrl.trim(),
                  apiKey: apiKey.trim(),
                  contextWindow: Math.round(ctxNum),
                  maxTokens: Math.round(maxNum),
                  supportsImage,
                  reasoning,
                });
                setProvider('');
                setModelId('');
                setName('');
                setApiKey('');
              } catch (err) {
                setError(err instanceof Error ? err.message : '追加に失敗しました。');
              } finally {
                setBusy(false);
              }
            }}
          >
            <div className="ag-model-form-grid">
              <div>
                <label htmlFor="model-provider">プロバイダ名</label>
                <input
                  id="model-provider"
                  required
                  maxLength={64}
                  spellCheck={false}
                  value={provider}
                  onChange={e => setProvider(e.target.value)}
                  placeholder="mistral-gpu"
                />
              </div>
              <div>
                <label htmlFor="model-id">モデル ID</label>
                <input
                  id="model-id"
                  required
                  maxLength={200}
                  spellCheck={false}
                  value={modelId}
                  onChange={e => setModelId(e.target.value)}
                  placeholder="nemochonk-nano-95b-mxfp4"
                />
              </div>
            </div>

            <label htmlFor="model-name">表示名</label>
            <input
              id="model-name"
              required
              maxLength={120}
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder="Mistral 5 Nano 95B (GPU server)"
            />

            <label htmlFor="model-baseurl">Base URL</label>
            <input
              id="model-baseurl"
              required
              maxLength={300}
              spellCheck={false}
              value={baseUrl}
              onChange={e => setBaseUrl(e.target.value)}
              placeholder="http://127.0.0.1:18080/v1"
            />

            <label htmlFor="model-apikey">API Key（任意・空欄は dummy または既存を維持）</label>
            <input
              id="model-apikey"
              maxLength={500}
              spellCheck={false}
              value={apiKey}
              onChange={e => setApiKey(e.target.value)}
              placeholder="dummy"
            />

            <div className="ag-model-form-grid">
              <div>
                <label htmlFor="model-ctx">コンテキスト長</label>
                <input
                  id="model-ctx"
                  type="number"
                  min={1024}
                  max={2000000}
                  required
                  value={contextWindow}
                  onChange={e => setContextWindow(e.target.value)}
                />
              </div>
              <div>
                <label htmlFor="model-max">最大出力トークン</label>
                <input
                  id="model-max"
                  type="number"
                  min={256}
                  max={262144}
                  required
                  value={maxTokens}
                  onChange={e => setMaxTokens(e.target.value)}
                />
              </div>
            </div>

            <div className="ag-model-checks">
              <label className="ag-checkbox">
                <input type="checkbox" checked={supportsImage} onChange={e => setSupportsImage(e.target.checked)} />
                <span>画像入力対応</span>
              </label>
              <label className="ag-checkbox">
                <input type="checkbox" checked={reasoning} onChange={e => setReasoning(e.target.checked)} />
                <span>推論 (reasoning) 対応</span>
              </label>
            </div>

            <div className="ag-modal-actions">
              <button type="button" className="ag-btn-secondary" onClick={onClose}>
                閉じる
              </button>
              <button
                type="submit"
                className="ag-btn-primary"
                disabled={busy || !provider.trim() || !modelId.trim() || !name.trim() || !baseUrl.trim()}
              >
                <Plus size={14} /> 追加
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  );
}

export function ManageProjectModal({
  open,
  activeProjectId,
  onClose,
  onRegister,
  onRemove,
}: {
  open: boolean;
  activeProjectId: string | null;
  onClose: () => void;
  onRegister: (path: string, name: string, create: boolean) => Promise<void>;
  onRemove: (projectId: string) => Promise<void>;
}) {
  const [path, setPath] = useState('');
  const [name, setName] = useState('');
  const [create, setCreate] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setPath('');
      setName('');
      setCreate(true);
    }
  }, [open]);

  if (!open) return null;

  return (
    <div className="ag-modal-backdrop" role="dialog" aria-modal="true" aria-label="プロジェクトを追加・管理">
      <div className="ag-modal">
        <div className="ag-modal-head">
          <h2>プロジェクトを追加・管理</h2>
          <button type="button" className="ag-icon-btn" onClick={onClose} aria-label="閉じる">
            <X size={16} />
          </button>
        </div>
        <form
          className="ag-modal-form"
          onSubmit={async e => {
            e.preventDefault();
            setBusy(true);
            try {
              await onRegister(path, name, create);
            } finally {
              setBusy(false);
            }
          }}
        >
          <label htmlFor="folder-path">Windows のフォルダ</label>
          <input
            id="folder-path"
            required
            maxLength={1024}
            spellCheck={false}
            value={path}
            onChange={e => setPath(e.target.value)}
            placeholder="C:\shinsuke\app\my-project"
            autoFocus
          />
          <label htmlFor="folder-name">表示名（任意）</label>
          <input
            id="folder-name"
            maxLength={120}
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="空欄ならフォルダ名を使用"
          />
          <label className="ag-checkbox">
            <input type="checkbox" checked={create} onChange={e => setCreate(e.target.checked)} />
            <span>フォルダが存在しない場合は新規作成する</span>
          </label>
          <div className="ag-modal-actions">
            <button type="button" className="ag-btn-secondary" onClick={onClose}>
              閉じる
            </button>
            <button type="submit" className="ag-btn-primary" disabled={busy || !path.trim()}>
              登録
            </button>
          </div>
          {activeProjectId && (
            <button
              type="button"
              className="ag-btn-danger"
              disabled={busy}
              onClick={async () => {
                if (!confirm('選択中のプロジェクトを登録解除しますか？ 開発フォルダ内のファイルは保持されます。')) return;
                setBusy(true);
                try {
                  await onRemove(activeProjectId);
                } finally {
                  setBusy(false);
                }
              }}
            >
              選択中のプロジェクトを登録解除
            </button>
          )}
        </form>
      </div>
    </div>
  );
}

export function SessionSettingsModal({
  open,
  session,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  session: SessionSummary | null;
  onClose: () => void;
  onSave: (title: string, archived: boolean, pinned: boolean, systemPrompt: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [title, setTitle] = useState('');
  const [archived, setArchived] = useState(false);
  const [pinned, setPinned] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open && session) {
      setTitle(session.title);
      setArchived(session.archived);
      setPinned(session.pinned);
      setSystemPrompt(session.systemPrompt ?? '');
    }
  }, [open, session]);

  if (!open || !session) return null;

  const isBusy = ['queued', 'running', 'waiting', 'stopping'].includes(session.state);

  return (
    <div className="ag-modal-backdrop" role="dialog" aria-modal="true" aria-label="セッション設定">
      <div className="ag-modal">
        <div className="ag-modal-head">
          <h2>セッション設定</h2>
          <button type="button" className="ag-icon-btn" onClick={onClose} aria-label="閉じる">
            <X size={16} />
          </button>
        </div>
        <form
          className="ag-modal-form"
          onSubmit={async e => {
            e.preventDefault();
            setBusy(true);
            try {
              await onSave(title, archived, pinned, systemPrompt);
            } finally {
              setBusy(false);
            }
          }}
        >
          <label htmlFor="edit-title">タイトル</label>
          <input
            id="edit-title"
            required
            maxLength={120}
            value={title}
            onChange={e => setTitle(e.target.value)}
          />
          <label htmlFor="edit-sys-prompt">システムプロンプト（任意）</label>
          <textarea
            id="edit-sys-prompt"
            rows={3}
            maxLength={4000}
            value={systemPrompt}
            disabled={isBusy}
            onChange={e => setSystemPrompt(e.target.value)}
            placeholder="この会話に適用する追加の指示..."
          />
          <label className="ag-checkbox">
            <input type="checkbox" checked={pinned} onChange={e => setPinned(e.target.checked)} />
            <span>上部にピン留め</span>
          </label>
          <label className="ag-checkbox">
            <input type="checkbox" checked={archived} onChange={e => setArchived(e.target.checked)} />
            <span>アーカイブ</span>
          </label>
          <p className="ag-mono-meta">
            セッション: {session.id}
            {session.piId ? ` • Pi: ${session.piId}` : ''}
          </p>
          <div className="ag-modal-actions">
            <button type="button" className="ag-btn-secondary" onClick={onClose}>
              キャンセル
            </button>
            <button type="submit" className="ag-btn-primary" disabled={busy || !title.trim()}>
              保存
            </button>
          </div>
          {!isBusy && !session.unresolved && (
            <button
              type="button"
              className="ag-btn-danger"
              disabled={busy}
              onClick={async () => {
                if (!confirm('この会話を完全に削除しますか？履歴は元に戻せません。')) return;
                setBusy(true);
                try {
                  await onDelete();
                } finally {
                  setBusy(false);
                }
              }}
            >
              この会話を削除
            </button>
          )}
        </form>
      </div>
    </div>
  );
}

export function PresetModal({
  open,
  presets,
  currentPrompt,
  locked,
  onClose,
  onApplyPrompt,
  onSavePresets,
}: {
  open: boolean;
  presets: PromptPreset[];
  currentPrompt: string;
  locked: boolean;
  onClose: () => void;
  onApplyPrompt: (prompt: string) => Promise<void>;
  onSavePresets: (next: PromptPreset[]) => Promise<void>;
}) {
  const [prompt, setPrompt] = useState(currentPrompt);
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) {
      setPrompt(currentPrompt);
      setNewName('');
    }
  }, [open, currentPrompt]);

  if (!open) return null;

  return (
    <div className="ag-modal-backdrop" role="dialog" aria-modal="true" aria-label="システムプロンプト・プリセット">
      <div className="ag-modal">
        <div className="ag-modal-head">
          <h2>システムプロンプト・プリセット</h2>
          <button type="button" className="ag-icon-btn" onClick={onClose} aria-label="閉じる">
            <X size={16} />
          </button>
        </div>
        <div className="ag-modal-form">
          <div className="ag-preset-chips">
            {presets.map(p => (
              <div key={p.id} className="ag-preset-chip-wrap">
                <button
                  type="button"
                  className={`ag-preset-chip${prompt === p.prompt ? ' is-selected' : ''}`}
                  disabled={locked}
                  onClick={() => setPrompt(p.prompt)}
                >
                  {p.name}
                </button>
                {p.id !== 'default' && (
                  <button
                    type="button"
                    className="ag-icon-btn ag-preset-del"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await onSavePresets(presets.filter(item => item.id !== p.id));
                      } finally {
                        setBusy(false);
                      }
                    }}
                    title="プリセットを削除"
                    aria-label={`${p.name} を削除`}
                  >
                    <Trash2 size={12} />
                  </button>
                )}
              </div>
            ))}
          </div>

          <label htmlFor="preset-prompt-text">システムプロンプト</label>
          <textarea
            id="preset-prompt-text"
            rows={4}
            maxLength={4000}
            value={prompt}
            disabled={locked}
            onChange={e => setPrompt(e.target.value)}
            placeholder="空欄の場合は標準の振る舞いになります..."
          />

          <div className="ag-preset-save-row">
            <input
              type="text"
              maxLength={60}
              value={newName}
              onChange={e => setNewName(e.target.value)}
              placeholder="新しいプリセット名..."
            />
            <button
              type="button"
              className="ag-btn-secondary"
              disabled={busy || !newName.trim() || !prompt.trim()}
              onClick={async () => {
                setBusy(true);
                try {
                  const id = `custom-${Date.now()}`;
                  await onSavePresets([...presets, { id, name: newName.trim(), prompt: prompt.trim() }]);
                  setNewName('');
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Plus size={14} />
            </button>
          </div>

          <div className="ag-modal-actions">
            <button type="button" className="ag-btn-secondary" onClick={onClose}>
              キャンセル
            </button>
            <button
              type="button"
              className="ag-btn-primary"
              disabled={busy || locked}
              onClick={async () => {
                setBusy(true);
                try {
                  await onApplyPrompt(prompt.trim());
                  onClose();
                } finally {
                  setBusy(false);
                }
              }}
            >
              適用
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function DeviceSettingsModal({
  open,
  home,
  onClose,
  onRefresh,
  onSignout,
  onNotice,
}: {
  open: boolean;
  home: HomeResponse;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onSignout: () => Promise<void>;
  onNotice: (msg: string) => void;
}) {
  const [pushBusy, setPushBusy] = useState(false);

  if (!open) return null;

  const pushState = home.push;
  const pushSupported = Boolean(
    pushState && 'Notification' in window && 'serviceWorker' in navigator && 'PushManager' in window,
  );
  const lastRequest = localStorage.getItem('last-request');

  const handlePush = async (enable: boolean) => {
    setPushBusy(true);
    try {
      if (enable) {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') throw new Error('通知が許可されていません。');
      }
      await navigator.serviceWorker.register('/sw.js');
      const worker = await navigator.serviceWorker.ready;
      const old = await worker.pushManager.getSubscription();
      if (enable && pushState?.publicKey) {
        const raw = atob(pushState.publicKey.replaceAll('-', '+').replaceAll('_', '/') + '=');
        const sub =
          old ??
          (await worker.pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: Uint8Array.from(raw, c => c.charCodeAt(0)),
          }));
        await api('/api/push', { subscription: sub.toJSON() });
      } else {
        await api('/api/push', { subscription: null });
        await old?.unsubscribe();
      }
      await onRefresh();
    } catch (err) {
      onNotice(err instanceof Error ? err.message : '通知設定に失敗しました。');
    } finally {
      setPushBusy(false);
    }
  };

  return (
    <div className="ag-modal-backdrop" role="dialog" aria-modal="true" aria-label="端末設定">
      <div className="ag-modal">
        <div className="ag-modal-head">
          <h2>端末設定</h2>
          <button type="button" className="ag-icon-btn" onClick={onClose} aria-label="閉じる">
            <X size={16} />
          </button>
        </div>
        <div className="ag-modal-form">
          <p className="ag-mono-meta">
            {home.device} • {home.host}
          </p>
          {home.role !== 'wake' && (
            <>
              <p className="ag-muted">
                {pushSupported
                  ? pushState?.error ??
                    (pushState?.subscribed
                      ? 'バックグラウンド通知は有効です。'
                      : `通知の許可状態: ${{ default: '未選択', denied: '拒否', granted: '許可' }[Notification.permission]}`)
                  : 'このブラウザまたは起動方法は Web Push に対応していません。'}
              </p>
              <div className="ag-modal-actions">
                <button
                  type="button"
                  className="ag-btn-primary"
                  disabled={!pushSupported || pushBusy || (pushSupported && Notification.permission === 'denied')}
                  onClick={() => void handlePush(true)}
                >
                  通知を有効にする
                </button>
                <button
                  type="button"
                  className="ag-btn-secondary"
                  disabled={!pushState?.subscribed || pushBusy}
                  onClick={() => void handlePush(false)}
                >
                  通知を無効にする
                </button>
              </div>
            </>
          )}
          {lastRequest && (
            <button
              type="button"
              className="ag-btn-secondary"
              onClick={async () => {
                try {
                  const res = await api<{ delivery: string }>(`/api/request/${lastRequest}`);
                  onNotice(DELIVERIES[res.delivery] ?? POWER_STATES[res.delivery] ?? res.delivery);
                } catch (err) {
                  onNotice(err instanceof Error ? err.message : '確認できませんでした。');
                }
              }}
            >
              最後の送信結果を確認
            </button>
          )}
          <div className="ag-modal-actions">
            <button
              type="button"
              className="ag-btn-danger"
              onClick={async () => {
                if (!confirm('この端末の登録を解除しますか？')) return;
                await onSignout();
              }}
            >
              端末登録を解除
            </button>
            <button type="button" className="ag-btn-secondary" onClick={onClose}>
              閉じる
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function GpuPowerModal({
  open,
  power,
  canControl,
  canShutdown,
  onClose,
  onRefresh,
  onStart,
  onStop,
}: {
  open: boolean;
  power: PowerStatus | null | undefined;
  canControl: boolean;
  canShutdown: boolean;
  onClose: () => void;
  onRefresh: () => Promise<void>;
  onStart: () => Promise<void>;
  onStop: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);

  if (!open || !power) return null;

  const isFailed = ['failed', 'auth_failed', 'timeout', 'inference_failed', 'model_missing'].includes(power.phase);
  const isReady = power.phase === 'ready';

  return (
    <div className="ag-modal-backdrop" role="dialog" aria-modal="true" aria-label="GPU サーバー電源・状態">
      <div className="ag-modal">
        <div className="ag-modal-head">
          <div className="ag-card-brand">
            <Power size={17} />
            <h2>GPU サーバー</h2>
          </div>
          <button type="button" className="ag-icon-btn" onClick={onClose} aria-label="閉じる">
            <X size={16} />
          </button>
        </div>

        <div className="ag-modal-form">
          <div className="ag-power-row">
            <span className={`ag-state-pill${isFailed ? ' is-error' : isReady ? ' is-ok' : ''}`}>
              {POWER_STATES[power.phase] ?? power.phase}
            </span>
            <button
              type="button"
              className="ag-icon-btn"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onRefresh();
                } finally {
                  setBusy(false);
                }
              }}
              title="状態を再確認"
              aria-label="状態を再確認"
            >
              <RefreshCw size={14} className={busy ? 'ag-spin' : ''} />
            </button>
          </div>

          <p className="ag-muted">{power.detail}</p>

          <dl className="ag-power-dl">
            <dt>モデル</dt>
            <dd>{power.model ?? '未確認'}</dd>
            <dt>最終確認</dt>
            <dd>{power.time ? new Date(power.time).toLocaleString() : '未確認'}</dd>
          </dl>

          {canControl && (
            <div className="ag-modal-actions">
              <button
                type="button"
                className="ag-btn-primary"
                disabled={busy || Boolean(power.active) || isReady}
                onClick={async () => {
                  if (!confirm('GPU サーバーを Wake-on-LAN で起動しますか？')) return;
                  setBusy(true);
                  try {
                    await onStart();
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                GPU を起動 (ON)
              </button>
              {canShutdown && (
                <button
                  type="button"
                  className="ag-btn-danger"
                  disabled={busy || Boolean(power.active) || power.phase === 'unreachable'}
                  onClick={async () => {
                    if (!confirm('GPU サーバーをシャットダウン（電源 OFF）しますか？')) return;
                    setBusy(true);
                    try {
                      await onStop();
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  電源を落とす (OFF)
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
