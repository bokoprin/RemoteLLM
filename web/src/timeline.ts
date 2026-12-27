import { BUSY_STATES, DELIVERIES, POWER_STATES } from './api.ts';
import type { SessionEvent, SessionState } from './types.ts';

export interface ToolStep {
  kind: 'tool';
  seq: number;
  time: string;
  tool: string;
  phase: 'start' | 'update' | 'end' | 'unknown';
  args?: string;
  output?: string;
  failed?: boolean;
  exitCode?: number | null;
}

type Detail =
  | ToolStep
  | { kind: 'log'; seq: number; time: string; text: string; error: boolean }
  | { kind: 'progress'; seq: number; time: string; text: string };

interface InferenceTotals {
  measured: number;
  responses: number;
  prompt: number;
  cached: number | null;
  generated: number;
  promptMs: number;
  decodeMs: number;
  ttftMs: number;
  ttftCount: number;
}

function inferenceSummary(t: InferenceTotals, llmMs: number, toolMs: number) {
  const input = t.cached === null ? null : t.prompt + t.cached;
  return {
    prefill: t.promptMs > 0 && t.prompt > 0 ? 1000 * t.prompt / t.promptMs : null,
    decode: t.decodeMs > 0 && t.generated > 0 ? 1000 * t.generated / t.decodeMs : null,
    cachePercent: input && t.cached !== null ? 100 * t.cached / input : null,
    ttft: t.ttftCount ? t.ttftMs / t.ttftCount / 1000 : null,
    input, llmMs, toolMs, ...t,
  };
}

export interface ActivityTurn {
  inference?: ReturnType<typeof inferenceSummary>;
  kind: 'activity';
  key: string;
  startedAt: string | null;
  endedAt: string;
  state: SessionState | null;
  active: boolean;
  steps: Detail[];
}

type AssistantItem = { kind: 'assistant'; key: string; text: string; time: string; streaming?: boolean };
export type TimelineItem =
  | { kind: 'user'; key: string; text: string; time: string; imageCount: number }
  | AssistantItem
  | ActivityTurn;

function eventLine(event: SessionEvent): { text: string; error: boolean } | null {
  const b = event.body;
  switch (event.kind) {
    case 'state':
      return b.reason ? { text: String(b.reason), error: b.state === 'failed' || b.state === 'interrupted' } : null;
    case 'model_error':
      return { text: String(b.text ?? 'モデルエラー'), error: true };
    case 'notice':
      return { text: String(b.text ?? ''), error: false };
    case 'applied':
      return { text: 'Pi に指示が適用されました。', error: false };
    case 'delivery': {
      const id = String(b.delivery ?? '');
      const label = DELIVERIES[id] ?? POWER_STATES[id] ?? id;
      return { text: label + (b.detail ? ` — ${String(b.detail)}` : ''), error: id === 'failed' || id === 'unknown' };
    }
    case 'dialog':
      return { text: `入力要求 · ${String(b.title || b.message || b.method || '')}`, error: false };
    default:
      return null;
  }
}

function newRun(event: SessionEvent, hasStart: boolean) {
  return {
    group: {
      inference: undefined as ActivityTurn["inference"],
      kind: 'activity' as const, key: `run-${event.seq}`, startedAt: hasStart ? event.time : null,
      endedAt: event.time, state: null as SessionState | null, active: false, steps: [] as Detail[],
    },
    tools: new Map<string, ToolStep>(),
    exitedAt: null as string | null,
    response: null as { seq: number; time: string; text: string } | null,
    stream: '',
    streamTime: '',
  };
}

export function startsWork(event: SessionEvent): boolean {
  return event.kind === 'instruction' && (event.body.mode ?? 'start') === 'start' ||
    event.kind === 'state' && event.body.state === 'queued';
}

export function buildTimeline(events: SessionEvent[], state: SessionState | null): TimelineItem[] {
  const items: TimelineItem[] = [];
  let run: ReturnType<typeof newRun> | undefined;

  function flush(activeState: SessionState | null = null) {
    if (!run) return;
    const { group, response, stream, streamTime } = run;
    group.active = activeState !== null && BUSY_STATES.has(activeState) && (!group.state || BUSY_STATES.has(group.state));
    if (group.active) group.state = activeState;
    group.steps.sort((a, b) => a.seq - b.seq);
    if (group.active) items.push(group);
    if (response) items.push({ kind: 'assistant', key: `a-${response.seq}`, text: response.text, time: response.time });
    if (!group.active && (group.steps.length || group.inference)) items.push(group);
    if (stream && group.active) {
      items.push({ kind: 'assistant', key: `${group.key}-stream`, text: stream, time: streamTime, streaming: true });
    }
    run = undefined;
  }

  for (const event of events) {
    const b = event.body;
    const nextState = event.kind === 'state' ? String(b.state ?? '') as SessionState : null;
    const starts = event.kind === 'instruction' && startsWork(event);
    if (starts || (nextState && BUSY_STATES.has(nextState) && run?.group.state && !BUSY_STATES.has(run.group.state))) flush();

    if (event.kind === 'instruction') {
      items.push({
        kind: 'user', key: `u-${event.seq}`, text: String(b.text ?? ''), time: event.time,
        imageCount: Array.isArray(b.images) ? b.images.length : 0,
      });
      if (starts) run = newRun(event, true);
      continue;
    }
    if (event.kind === 'dialog_clear') continue;
    if (event.kind === 'metrics') {
      const totals = b.inference as InferenceTotals | undefined;
      if (run && totals && (totals.responses || totals.measured)) {
        run.group.inference = inferenceSummary(totals, Number(b.llmMs), Number(b.toolMs));
      }
      continue;
    }

    run ??= newRun(event, startsWork(event));
    const { group, tools } = run;
    if (event.kind === 'notice' && b.text === 'Pi が終了し、WSL 内の子プロセスを確認しています。') {
      run.exitedAt ??= event.time;
    }
    if (!group.state || BUSY_STATES.has(group.state)) group.endedAt = run.exitedAt ?? event.time;
    if (nextState) {
      group.state = nextState;
      if (!BUSY_STATES.has(nextState)) group.key = `run-end-${event.seq}`;
    }

    if (event.kind === 'stream') {
      run.stream = (run.stream + String(b.text ?? '')).slice(-96_000);
      run.streamTime = event.time;
      continue;
    }

    if (run.response && (event.kind === 'assistant' || (event.kind === 'tool' && b.phase === 'start'))) {
      group.steps.push({ kind: 'progress', ...run.response });
      run.response = null;
    }
    if (event.kind === 'assistant' || event.kind === 'stream_end') {
      run.stream = '';
      if (event.kind === 'assistant') run.response = { seq: event.seq, time: event.time, text: String(b.text ?? '') };
      continue;
    }

    if (event.kind === 'tool') {
      const call = String(b.call ?? event.seq);
      let tool = tools.get(call);
      if (!tool) {
        tool = { kind: 'tool', seq: event.seq, time: event.time, tool: String(b.tool ?? 'tool'), phase: 'start' };
        tools.set(call, tool);
        group.steps.push(tool);
      }
      tool.phase = (b.phase as ToolStep['phase']) ?? 'update';
      if (typeof b.args === 'string' && !tool.args) tool.args = b.args;
      if (typeof b.output === 'string') tool.output = b.output;
      if (tool.phase === 'end') {
        tool.failed = Boolean(b.failed);
        tool.exitCode = typeof b.exitCode === 'number' ? b.exitCode : null;
      }
      continue;
    }

    const line = eventLine(event);
    if (line?.text) group.steps.push({ kind: 'log', seq: event.seq, time: event.time, ...line });
  }
  flush(state);
  return items;
}
