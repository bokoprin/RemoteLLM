import { useState } from 'react';
import { POWER_STATES } from '../api';
import type { HomeResponse } from '../types';

export function PairView({ onPair }: { onPair: (code: string) => Promise<void> }) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);

  return (
    <div className="ag-center-screen">
      <section className="ag-card">
        <div className="ag-card-brand">
          <img src="/icon-192.png" alt="" className="ag-brand-icon" />
          <h1>端末を登録</h1>
        </div>
        <p className="ag-muted">このホストで発行した登録コードを入力してください。</p>
        <form
          className="ag-modal-form"
          onSubmit={async e => {
            e.preventDefault();
            setBusy(true);
            try {
              await onPair(code.trim());
              setCode('');
            } finally {
              setBusy(false);
            }
          }}
        >
          <label htmlFor="pair-code">登録コード</label>
          <input
            id="pair-code"
            type="password"
            required
            maxLength={43}
            autoComplete="off"
            spellCheck={false}
            value={code}
            onChange={e => setCode(e.target.value)}
          />
          <button type="submit" className="ag-btn-primary" disabled={busy || !code.trim()}>
            接続する
          </button>
        </form>
      </section>
    </div>
  );
}

export function PowerView({
  home,
  connected,
  onStartPower,
  onOpenSettings,
}: {
  home: HomeResponse;
  connected: boolean;
  onStartPower: () => Promise<void>;
  onOpenSettings: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const power = home.power;

  if (!power) return null;

  const isFailed = ['failed', 'auth_failed', 'timeout', 'inference_failed', 'model_missing'].includes(power.phase);

  return (
    <div className="ag-center-screen">
      <section className="ag-card">
        <div className="ag-modal-head">
          <h1>GPU サーバー</h1>
          <button type="button" className="ag-btn-ghost" onClick={onOpenSettings}>
            端末設定
          </button>
        </div>
        <div className="ag-power-row">
          <span className={`ag-state-pill${isFailed ? ' is-error' : power.phase === 'ready' ? ' is-ok' : ''}`}>
            {POWER_STATES[power.phase] ?? power.phase}
          </span>
          {home.devOrigin && (
            <a className="ag-footer-link" href={home.devOrigin}>
              開発画面へ
            </a>
          )}
        </div>
        <p className="ag-muted">{power.detail}</p>
        <dl className="ag-power-dl">
          <dt>モデル</dt>
          <dd>{power.model ?? '未確認'}</dd>
          <dt>最終確認</dt>
          <dd>{power.time ? new Date(power.time).toLocaleString() : '未確認'}</dd>
        </dl>
        <button
          type="button"
          className="ag-btn-primary"
          disabled={!connected || Boolean(power.active) || power.phase === 'ready' || busy}
          onClick={async () => {
            if (!confirm('登録済みの GPU サーバーを起動しますか？')) return;
            setBusy(true);
            try {
              await onStartPower();
            } finally {
              setBusy(false);
            }
          }}
        >
          GPU を起動
        </button>
      </section>
    </div>
  );
}
