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

export interface ActivityTurn {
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

function newRun(event: SessionEvent, hasStart: boolean, firstItem: number) {
  return {
    group: {
      kind: 'activity' as const, key: `run-${event.seq}`, startedAt: hasStart ? event.time : null,
      endedAt: event.time, state: null as SessionState | null, active: false, steps: [] as Detail[],
    },
    tools: new Map<string, ToolStep>(),
    firstItem,
    reply: null as AssistantItem | null,
    exitedAt: null as string | null,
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
    const { group, stream, streamTime, firstItem, reply } = run;
    group.active = activeState !== null && BUSY_STATES.has(activeState) && (!group.state || BUSY_STATES.has(group.state));
    if (group.active) group.state = activeState;
    const finalReply = group.state === 'complete' ? reply : null;
    if (finalReply) {
      const remaining = items.slice(firstItem).filter(item => item.kind !== 'assistant');
      items.splice(firstItem, items.length - firstItem, ...remaining);
      group.steps = group.steps.filter(step => step.kind !== 'progress' || finalReply.key !== `a-${step.seq}`);
    }
    group.steps.sort((a, b) => a.seq - b.seq);
    if (group.active) items.push(group);
    if (!group.active && group.steps.length) items.push(group);
    if (finalReply) items.push(finalReply);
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
      if (starts) run = newRun(event, true, items.length);
      else if (run) run.reply = null;
      continue;
    }
    if (event.kind === 'dialog_clear' || event.kind === 'metrics') continue;

    run ??= newRun(event, startsWork(event), items.length);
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

    if (event.kind === 'assistant') {
      run.stream = '';
      const msg = { seq: event.seq, time: event.time, text: String(b.text ?? '') };
      if (!msg.text.trim()) continue;
      group.steps.push({ kind: 'progress', ...msg });
      run.reply = { kind: 'assistant', key: `a-${event.seq}`, text: msg.text, time: msg.time };
      items.push(run.reply);
      continue;
    }
    if (event.kind === 'stream_end') {
      run.stream = '';
      continue;
    }

    if (event.kind === 'tool') {
      if (b.phase === 'start' || b.phase === 'end') run.reply = null;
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
