import { memo, useEffect, useState } from 'react';
import { ChevronRight, ChevronDown, Terminal, CheckCircle2, XCircle, Loader2 } from 'lucide-react';
import { SESSION_STATES } from '../api';
import type { ActivityTurn, ToolStep } from '../timeline';
import type { SessionMetrics } from '../types';
import { MarkdownView } from './MarkdownView';

function rate(value: number | null) {
  return value === null ? '—' : value.toLocaleString('ja-JP', { maximumFractionDigits: 1 }) + ' tok/s';
}

function formatDurationSec(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(s / 3600);
  const minutes = Math.floor(s / 60) % 60;
  return [hours ? `${hours}時間` : '', minutes ? `${minutes}分` : '', `${s % 60}秒`].filter(Boolean).join('');
}

function formatElapsed(start: string | null, end: number): string {
  if (!start) return '';
  return formatDurationSec((end - Date.parse(start)) / 1000);
}

function currentToolLabel(tool: ToolStep): string {
  let args: Record<string, unknown> | null = null;
  try { args = JSON.parse(tool.args ?? 'null'); } catch { /* An incomplete log still has a tool name. */ }
  const path = typeof args?.path === 'string' ? args.path.split(/[\\/]/).pop() : '';
  const command = typeof args?.command === 'string' ? args.command.trim().split(/\r?\n/, 1)[0] : '';
  switch (tool.tool) {
    case 'read': return 'ファイルを読み取り中' + (path ? ` · ${path}` : '');
    case 'edit': return '変更を適用中' + (path ? ` · ${path}` : '');
    case 'write': return 'ファイルを書き込み中' + (path ? ` · ${path}` : '');
    case 'bash': return 'コマンドを実行中' + (command ? ` · ${command.slice(0, 90)}${command.length > 90 ? '…' : ''}` : '');
    default: return `${tool.tool} を実行中`;
  }
}

const ToolDetails = memo(function ToolDetails({ tool }: { tool: ToolStep }) {
  const ended = tool.phase === 'end';
  return (
    <details className="ag-tool-item">
      <summary className="ag-tool-summary">
        <Terminal size={13} />
        <span className="ag-tool-name">{tool.tool}</span>
        <span className={`ag-tool-status ${tool.failed ? 'is-fail' : ended ? 'is-ok' : 'is-run'}`}>
          {ended ? (tool.failed ? <XCircle size={13} /> : <CheckCircle2 size={13} />) :
            tool.phase !== 'unknown' && <Loader2 size={13} className="ag-spin" />}
          {tool.phase === 'unknown' ? '結果不明' : !ended ? '実行中' :
            `${tool.failed ? '失敗' : '完了'}${tool.exitCode != null ? ` (${tool.exitCode})` : ''}`}
        </span>
      </summary>
      {tool.args && <pre className="ag-tool-pre">{tool.args}</pre>}
      {tool.output && <pre className="ag-tool-pre">{tool.output}</pre>}
    </details>
  );
});

export const ActivityGroup = memo(function ActivityGroup({ group, streaming, metrics, onNotice, onExpandEarlier, loadingEarlier }: {
  group: ActivityTurn;
  streaming?: boolean;
  metrics?: SessionMetrics | null;
  onNotice: (text: string) => void;
  onExpandEarlier?: () => void;
  loadingEarlier?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!group.active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [group.active]);

  let toolCount = 0;
  let failed = 0;
  let hasApplied = false;
  let running: ToolStep | undefined;
  let error: { kind: 'log'; text: string } | undefined;
  let latestProgress: { kind: 'progress'; time: string; text: string } | undefined;

  for (let i = group.steps.length - 1; i >= 0; i--) {
    const step = group.steps[i];
    if (step.kind === 'tool') {
      toolCount++;
      if (step.failed) failed++;
      if (!running && (step.phase === 'start' || step.phase === 'update')) running = step;
    } else if (step.kind === 'log') {
      if (!error && step.error) error = step;
      if (!hasApplied && step.text === 'Pi に指示が適用されました。') hasApplied = true;
    } else if (step.kind === 'progress' && !latestProgress) {
      latestProgress = step;
    }
  }

  const stats = group.active ? undefined : group.inference;
  const isComplete = !group.active && group.state === 'complete';
  const isTerminalError = Boolean(error) || (!group.active && ['failed', 'interrupted', 'stopped'].includes(group.state ?? ''));
  const showError = isTerminalError || (group.active && failed > 0);
  const elapsed = formatElapsed(group.startedAt, group.active ? now : Date.parse(group.endedAt));
  const breakdown =
    metrics && (metrics.llmMs > 0 || metrics.toolMs > 0)
      ? ` (推論 ${formatDurationSec(metrics.llmMs / 1000)} / ツール ${formatDurationSec(metrics.toolMs / 1000)})`
      : '';
  let label = '作業ログ';
  if (group.active) {
    if (group.state === 'queued') label = '実行枠を待機中';
    else if (group.state === 'waiting') label = '入力・承認を待っています';
    else if (group.state === 'stopping') label = '停止処理中';
    else if (running) label = currentToolLabel(running);
    else if (streaming) label = '回答を生成中';
    else if (toolCount) label = 'ツールの結果を確認中';
    else if (hasApplied) label = 'Pi が処理中';
    else label = 'Pi を準備中';
  } else {
    if (group.state && SESSION_STATES[group.state]) label = `${SESSION_STATES[group.state]} · 作業ログ`;
    if (toolCount) label += ` · ツール ${toolCount}件`;
  }

  return (
    <section className="ag-activity">
      <button type="button" className={`ag-activity-toggle${isComplete ? ' is-complete' : showError ? ' is-error' : ''}`}
        onClick={() => {
          if (!open) onExpandEarlier?.();
          setOpen(!open);
        }} aria-expanded={open}>
        {group.active && <Loader2 size={13} className="ag-spin" aria-hidden="true" />}
        {isComplete && <CheckCircle2 size={13} aria-hidden="true" />}
        <span className="ag-activity-label">{label}</span>
        {elapsed && <span className="ag-activity-elapsed">{elapsed}{breakdown}</span>}
        {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      </button>
      {stats && (
        <div className="ag-inference">
          <span>Prefill <strong>{rate(stats.prefill)}</strong></span>
          <span>Decode <strong>{rate(stats.decode)}</strong></span>
          {stats.measured < stats.responses && <span>計測 {stats.measured}/{stats.responses}件</span>}
        </div>
      )}
      {showError && (
        <div className="ag-activity-error">
          {error ? error.text : `失敗したツール ${failed}件`}
        </div>
      )}
      {isComplete && failed > 0 && !error && (
        <div className="ag-activity-note">途中のツール失敗 {failed}件</div>
      )}
      {group.active && !open && latestProgress && (
        <div className="ag-activity-live-progress">
          <span className="ag-activity-time">{new Date(latestProgress.time).toLocaleTimeString()}</span>
          <MarkdownView text={latestProgress.text} onNotice={onNotice} />
        </div>
      )}
      {open && (
        <div className="ag-activity-body">
          {stats && (
            <div className="ag-inference-details">
              <div>推論 {formatDurationSec(stats.llmMs / 1000)} · ツール {formatDurationSec(stats.toolMs / 1000)}</div>
              <div>計測できた推論 {stats.measured}件 · 平均TTFT {stats.ttft === null ? '—' : stats.ttft.toFixed(2) + '秒'}{stats.ttftCount > 0 && `（${stats.ttftCount}件）`}</div>
              {stats.measured > 0 && <>
                <div>入力 {stats.input?.toLocaleString() ?? '—'} · キャッシュ再利用 {stats.cachePercent === null ? '—' : stats.cachePercent.toFixed(1) + '%'}</div>
                <div>新規入力 {stats.prompt.toLocaleString()} · 生成 {stats.generated.toLocaleString()} トークン（推論含む）</div>
              </>}
            </div>
          )}
          {onExpandEarlier && (
            <button type="button" className="ag-older-btn" onClick={onExpandEarlier} disabled={loadingEarlier}>
              {loadingEarlier ? '作業の前半を読み込み中…' : '作業の前半を読み込む'}
            </button>
          )}
          {group.steps.map(step => step.kind === 'tool' ? <ToolDetails key={step.seq} tool={step} /> : (
            <div key={step.seq} className={`ag-activity-log${step.kind === 'log' && step.error ? ' is-error' : ''}`}>
              <span className="ag-activity-time">{new Date(step.time).toLocaleTimeString()}</span>
              {step.kind === 'progress' ? <MarkdownView text={step.text} onNotice={onNotice} /> : <span>{step.text}</span>}
            </div>
          ))}
        </div>
      )}
    </section>
  );
});
