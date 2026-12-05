import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildTimeline } from '../web/src/timeline.ts';

const event = (seq, kind, body = {}) => ({
  seq, time: new Date(Date.UTC(2026, 10, 30, 0, 0, seq)).toISOString(), kind, body,
});

test('途中報告は実行中に表示し、最終返信のある完了後は作業ログに格納する', () => {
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
  const running = buildTimeline(events.slice(0, 10), 'running');
  assert.deepEqual(running.filter(item => item.kind === 'assistant').map(item => item.text), [
    'まず計測方法を確認します。', '続いて計測します。',
  ]);
  assert.deepEqual(timeline.map(item => item.kind), ['user', 'user', 'activity', 'assistant']);
  assert.equal(timeline.at(-1).text, '計測結果は120 msでした。');
  const group = timeline[2];
  assert.equal(group.startedAt, events[0].time);
  assert.equal(group.endedAt, events[11].time);
  assert.deepEqual(group.steps.filter(step => step.kind === 'progress').map(step => step.seq), [3, 7]);
  assert.deepEqual(group.steps.filter(step => step.kind === 'tool').map(step => [step.tool, step.phase, step.output]), [
    ['read', 'end', 'read result'], ['bash', 'end', '120 ms'],
  ]);
});

test('過去の作業も Pi の終了時点で計測を止め、子プロセスの待機時間を含めない', () => {
  const events = [
    event(1, 'instruction', { text: 'Android アプリを検証して' }),
    event(2, 'state', { state: 'running', reason: '開始しました。' }),
    event(10, 'assistant', { text: '検証が完了しました。' }),
    event(11, 'notice', { text: 'Pi が終了し、WSL 内の子プロセスを確認しています。' }),
    event(600, 'state', { state: 'complete', reason: '完了しました。' }),
  ];
  const group = buildTimeline(events, 'complete').find(item => item.kind === 'activity');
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


test('ツール実行後に最終返信がなく終了した場合は途中報告を残す', () => {
  const events = [
    event(1, 'instruction', { text: '確認して' }),
    event(2, 'assistant', { text: '調べています。' }),
    event(3, 'tool', { phase: 'start', call: 'x', tool: 'read' }),
    event(4, 'tool', { phase: 'end', call: 'x', tool: 'read' }),
    event(5, 'assistant', { text: ' ' }),
    event(6, 'state', { state: 'complete' }),
  ];
  const timeline = buildTimeline(events, 'complete');
  assert.deepEqual(timeline.map(item => item.kind), ['user', 'assistant', 'activity']);
  assert.equal(timeline[1].text, '調べています。');
});

test('中断時は途中報告を残し、次の作業の完了で前の作業を折りたたまない', () => {
  const events = [
    event(1, 'instruction', { text: '確認して' }),
    event(2, 'assistant', { text: '最初の途中報告。' }),
    event(3, 'state', { state: 'interrupted' }),
    event(4, 'instruction', { text: 'もう一度' }),
    event(5, 'assistant', { text: '次の途中報告。' }),
    event(6, 'assistant', { text: '最終返信。' }),
    event(7, 'state', { state: 'complete' }),
  ];
  assert.deepEqual(buildTimeline(events, 'complete').filter(item => item.kind === 'assistant').map(item => item.text), [
    '最初の途中報告。', '最終返信。',
  ]);
});
