import { useState, useEffect } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { PendingDialog } from '../types';

interface ApprovalCardProps {
  dialog: PendingDialog;
  canControl: boolean;
  busy: boolean;
  onRespond: (payload: Record<string, unknown>) => Promise<void>;
}

export function ApprovalCard({ dialog, canControl, busy, onRespond }: ApprovalCardProps) {
  const [selectIndex, setSelectIndex] = useState(0);
  const [textValue, setTextValue] = useState(dialog.prefill ?? '');

  useEffect(() => {
    setSelectIndex(0);
    setTextValue(dialog.prefill ?? '');
  }, [dialog.id, dialog.prefill]);

  return (
    <div className="ag-approval-card" role="region" aria-label="Pi からの入力要求">
      <div className="ag-approval-head">
        <ShieldAlert size={16} />
        <strong>{dialog.title || 'Pi からの入力要求'}</strong>
      </div>
      {dialog.message && <p className="ag-approval-msg">{dialog.message}</p>}
      {dialog.deadline && (
        <p className="ag-approval-deadline">回答期限: {new Date(dialog.deadline).toLocaleTimeString()}</p>
      )}
      {!canControl ? (
        <p className="ag-muted">この端末は閲覧専用です。</p>
      ) : (
        <form
          className="ag-approval-actions"
          onSubmit={e => {
            e.preventDefault();
            if (dialog.method === 'select') void onRespond({ value: selectIndex });
            else if (dialog.method === 'input' || dialog.method === 'editor') void onRespond({ value: textValue });
          }}
        >
          {dialog.method === 'confirm' ? (
            <>
              <button
                type="button"
                className="ag-btn-primary"
                disabled={busy}
                onClick={() => void onRespond({ confirmed: true })}
              >
                承認
              </button>
              <button
                type="button"
                className="ag-btn-secondary"
                disabled={busy}
                onClick={() => void onRespond({ confirmed: false })}
              >
                拒否
              </button>
            </>
          ) : dialog.method === 'select' ? (
            <>
              <select
                value={selectIndex}
                onChange={e => setSelectIndex(Number(e.target.value))}
                aria-label="Pi への回答"
              >
                {(dialog.options ?? []).map((opt, idx) => (
                  <option key={idx} value={idx}>
                    {opt}
                  </option>
                ))}
              </select>
              <button type="submit" className="ag-btn-primary" disabled={busy}>
                回答
              </button>
            </>
          ) : dialog.method === 'editor' ? (
            <>
              <textarea
                rows={3}
                maxLength={16_000}
                value={textValue}
                onChange={e => setTextValue(e.target.value)}
                placeholder={dialog.placeholder ?? ''}
                aria-label="Pi への回答"
              />
              <button type="submit" className="ag-btn-primary" disabled={busy}>
                回答
              </button>
            </>
          ) : (
            <>
              <input
                type="text"
                maxLength={16_000}
                value={textValue}
                onChange={e => setTextValue(e.target.value)}
                placeholder={dialog.placeholder ?? ''}
                aria-label="Pi への回答"
              />
              <button type="submit" className="ag-btn-primary" disabled={busy}>
                回答
              </button>
            </>
          )}
          <button
            type="button"
            className="ag-btn-ghost"
            disabled={busy}
            onClick={() => void onRespond({ cancelled: true })}
          >
            入力を取り消す
          </button>
        </form>
      )}
    </div>
  );
}
