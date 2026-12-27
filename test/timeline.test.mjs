import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTimeline } from '../web/src/timeline.ts';

const event = (seq, kind, body = {}) => ({
  seq, time: new Date(Date.UTC(2026, 10, 30, 0, 0, seq)).toISOString(), kind, body,
});

test('途中報告とツール応答は一つの作業ログに集約し、最後の回答は会話に残す', () => {
  const events = [
    event(1, 'instruction', { mode: 'start', text: '処理時間を計測する' }),
    event(2, 'state', { state: 'running', reason: '起動しました。' }),
    event(3, 'assistant', { text: 'まず計測方法を確認します。' }),
    event(4, 'tool', { call: 'read', tool: 'read', phase: 'start', args: '{"path":"test.py"}' }),
    event(5, 'tool', { call: 'read', tool: 'read', phase: 'end', output: 'read result' }),
    event(6, 'instruction', { mode: 'steer', text: '計測には既存のテストを使用' }),
    event(7, 'assistant', { text: '続いて計測します。' }),
    event(8, 'tool', { call: 'bash', tool: 'bash', phase: 'start', args: '{"command":"python test.py"}' }),
    event(9, 'tool', { call: 'bash', tool: 'bash', phase: 'update', output: 'running' }),
    event(10, 'tool', { call: 'bash', tool: 'bash', phase: 'end', output: '120 ms', exitCode: 0 }),
    event(11, 'assistant', { text: '計測結果は120 msでした。' }),
    event(12, 'state', { state: 'complete', reason: '終了しました。' }),
    event(13, 'delivery', { delivery: 'accepted' }),
  ];
  const timeline = buildTimeline(events, 'complete');
  assert.deepEqual(timeline.map(item => item.kind), ['user', 'user', 'assistant', 'activity']);
  const group = timeline[3];
  assert.equal(group.startedAt, events[0].time);
  assert.equal(group.endedAt, events[11].time);
  assert.deepEqual(group.steps.filter(step => step.kind === 'progress').map(step => step.seq), [3, 7]);
  assert.deepEqual(group.steps.filter(step => step.kind === 'tool').map(step => [step.tool, step.phase, step.output]), [
    ['read', 'end', 'read result'], ['bash', 'end', '120 ms'],
  ]);
  assert.equal(timeline[2].text, '計測結果は120 msでした。');
});

test('過去の作業も Pi の終了時点で計測を止め、子プロセスの待機時間を含めない', () => {
  const events = [
    event(1, 'instruction', { text: 'Android アプリを検証して' }),
    event(2, 'state', { state: 'running', reason: '開始しました。' }),
    event(10, 'assistant', { text: '検証が完了しました。' }),
    event(11, 'notice', { text: 'Pi が終了し、WSL 内の子プロセスを確認しています。' }),
    event(600, 'state', { state: 'complete', reason: '完了しました。' }),
  ];
  const group = buildTimeline(events, 'complete').at(-1);
  assert.equal(group.kind, 'activity');
  assert.equal(group.active, false);
  assert.equal(group.endedAt, events[3].time);
});

test('長い履歴の途中から表示しても実行時間を捏造せず、その後の作業を区切る', () => {
  const timeline = buildTimeline([
    event(20, 'tool', { call: 'x', tool: 'bash', phase: 'update' }),
    event(21, 'tool', { call: 'x', tool: 'bash', phase: 'end' }),
    event(22, 'state', { state: 'complete', reason: '終了しました。' }),
    event(23, 'state', { state: 'queued', reason: '次の作業を待機中' }),
    event(24, 'state', { state: 'running', reason: '開始しました。' }),
    event(25, 'stream', { text: '計測中' }),
  ], 'running');
  assert.deepEqual(timeline.map(item => item.kind), ['activity', 'activity', 'assistant']);
  assert.equal(timeline[0].active, false);
  assert.equal(timeline[0].startedAt, null);
  const withEarlierPage = buildTimeline([
    event(18, 'instruction', { mode: 'start', text: '計測する' }),
    event(19, 'tool', { call: 'x', tool: 'bash', phase: 'start' }),
    event(20, 'tool', { call: 'x', tool: 'bash', phase: 'update' }),
    event(21, 'tool', { call: 'x', tool: 'bash', phase: 'end' }),
    event(22, 'state', { state: 'complete', reason: '終了しました。' }),
  ], 'complete');
  assert.equal(withEarlierPage[1].key, timeline[0].key);
  assert.equal(withEarlierPage[1].startedAt, event(18, 'instruction').time);
  assert.equal(timeline[1].active, true);
  assert.equal(timeline.at(-1).streaming, true);
});

test('作業別の速度は合計時間で計算し、古い作業や未計測の作業には流用しない', () => {
  const inference = { prompt: 400, cached: 100, generated: 70, promptMs: 150, decodeMs: 600,
    measured: 2, responses: 2, ttftCount: 2, ttftMs: 200 };
  const runs = buildTimeline([
    event(1, 'instruction'), event(2, 'metrics', { inference, llmMs: 2000, toolMs: 8000 }),
    event(3, 'state', { state: 'complete' }),
    event(4, 'instruction'), event(5, 'state', { state: 'complete', reason: '終了' }),
    event(6, 'metrics', { llmMs: 1 }),
    event(7, 'instruction'), event(8, 'metrics', { inference: { responses: 1, measured: 0 } }),
    event(9, 'state', { state: 'complete' }),
  ], 'complete').filter(item => item.kind === 'activity');
  assert.equal(runs[0].inference.prefill, 400000 / 150);
  assert.equal(runs[0].inference.decode, 70000 / 600);
  assert.equal(runs[0].inference.cachePercent, 20);
  assert.equal(runs[0].inference.ttft, 0.1);
  assert.equal(runs[1].inference, undefined);
  assert.equal(runs[2].inference.decode, null);
});
