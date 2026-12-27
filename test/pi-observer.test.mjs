import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import observer from '../scripts/pi-observer.ts';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'remotellm-observer-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const handlers = new Map();
  observer({ on: (name, fn) => handlers.set(name, fn) });
  const ctx = { sessionManager: { getSessionFile: () => join(directory, 'test.jsonl') } };
  return {
    directory, ctx, emit: (type, event = {}) => handlers.get(type)({ type, ...event }, ctx),
    log: () => readFileSync(join(directory, 'observer', 'test.ndjson'), 'utf8'),
  };
}

test('Pi の操作を対応する呼び出し ID で記録し、出力や引数の本文を保存しない', async t => {
  const { emit, log } = fixture(t);
  const bash = { toolName: 'bash', toolCallId: 'install', parentToolCallId: 'group',
    args: { command: 'echo do-not-log-this; "$ADB" install -r "build/Android App.apk"; adb shell am start -W' } };
  const read = { toolName: 'read', toolCallId: 'read', args: { path: 'README.md' } };
  const result = { content: [{ type: 'text', text: 'Error type 3\nprivate tool output' }],
    structuredContent: { exit_code: 0 } };

  assert.equal(emit('agent_start'), undefined);
  emit('agent_start');
  assert.equal(emit('tool_execution_start', bash), undefined);
  emit('tool_execution_start', read);
  emit('tool_execution_end', { ...read, isError: true });
  assert.equal(emit('tool_execution_end', { ...bash, result, isError: false, durationMs: 42 }), undefined);
  emit('tool_execution_start', { ...bash, toolCallId: 'install-again' });
  emit('tool_execution_end', { ...bash, toolCallId: 'install-again', result, isError: false });
  await emit('agent_settled', { aborted: false });
  emit('agent_start');
  await emit('agent_settled', { aborted: true });

  const text = log();
  const events = text.trim().split('\n').map(line => JSON.parse(line));
  assert.doesNotMatch(text, /do-not-log-this|private tool output/);
  assert.deepEqual(events.map(row => row.type), [
    'run_start', 'tool_start', 'tool_start', 'tool_end', 'tool_end', 'tool_start', 'tool_end', 'run_end', 'run_start', 'run_end',
  ]);
  assert.deepEqual(events.slice(1, 5).map(row => row.callId), ['install', 'read', 'read', 'install']);
  assert.equal(events[1].parentCallId, 'group');
  assert.deepEqual(events[1].target.apkPaths, ['build/Android App.apk']);
  assert.ok(events[1].target.operations.includes('adb install'));
  assert.deepEqual(events[2].target, { path: 'README.md' });
  assert.equal(events[3].executionMs, null);
  assert.equal(events[3].isError, true);
  assert.equal(events[3].exitCode, null);
  assert.equal(events[4].executionMs, 42);
  assert.ok(events[4].elapsedMs >= 0);
  assert.equal(events[4].isError, false);
  assert.equal(events[4].exitCode, 0);
  assert.deepEqual(events[4].signals, ['android_activity_error']);
  assert.equal(events[1].inputFingerprint, events[5].inputFingerprint);
  assert.equal(events[4].outputFingerprint, events[6].outputFingerprint);
  assert.equal(events[7].runId, events[0].runId);
  assert.notEqual(events[8].runId, events[0].runId);
  assert.equal(events[9].aborted, true);
});

test('モデルの待ち時間・圧縮・Cargo の失敗シグナルを本文なしで記録する', async t => {
  const { emit, log } = fixture(t);
  const message = { message: { role: 'assistant', stopReason: 'stop', content: 'secret-body' } };
  emit('agent_start');
  emit('turn_start');
  emit('message_start', { message: { role: 'assistant' } });
  emit('message_end', message);
  emit('session_before_compact');
  emit('session_compact', { compactionEntry: { tokensBefore: 12000, summary: 'secret-summary-body' } });
  emit('session_before_compact');
  emit('session_compact_failed', { reason: 'threshold', aborted: true, errorMessage: 'summary limit exceeded' });
  emit('turn_end');
  emit('tool_execution_start', { toolName: 'bash', toolCallId: 'c', args: { command: 'cargo test' } });
  emit('tool_execution_end', { toolName: 'bash', toolCallId: 'c', isError: false,
    result: { content: [{ type: 'text', text: 'error[E0308]: x\ntest result: FAILED\nthread panicked at y' }] } });
  await emit('agent_settled', { aborted: false });
  const text = log();
  assert.doesNotMatch(text, /secret-body|secret-summary-body/);
  const events = text.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(row => row.type), [
    'run_start', 'turn_start', 'message_start', 'message_end', 'compaction_start', 'compaction_end',
    'compaction_start', 'compaction_failed', 'turn_end', 'tool_start', 'tool_end', 'run_end',
  ]);
  assert.equal(events[3].role, 'assistant');
  assert.equal(events[3].stopReason, 'stop');
  assert.equal(events[5].tokensBefore, 12000);
  assert.equal(events[5].summaryChars, 'secret-summary-body'.length);
  assert.ok(events[5].elapsedMs >= 0);
  assert.equal(events[7].reason, 'threshold');
  assert.equal(events[7].aborted, true);
  assert.equal(events[7].errorMessage, 'summary limit exceeded');
  assert.deepEqual(events[10].signals, ['cargo_compile_error', 'cargo_test_failed', 'rust_panic']);
});

test('ログが書けない場合もツールの実行フックから例外を返さない', async t => {
  const { emit, directory } = fixture(t);
  mkdirSync(join(directory, 'observer', 'test.ndjson'), { recursive: true });
  const warning = t.mock.method(console, 'error', () => {});
  emit('agent_start');
  assert.equal(emit('tool_execution_start', { toolName: 'read', toolCallId: 'read' }), undefined);
  await emit('agent_settled', { aborted: false });
  assert.equal(warning.mock.callCount(), 1);
});

test('推論統計はリクエストごとに一度だけ数値を通知する', t => {
  const { emit, ctx } = fixture(t);
  const samples = [];
  ctx.ui = { setStatus: (key, text) => samples.push(JSON.parse(text)) };
  const stream = data => emit('provider_stream_event', { api: 'openai-completions', data });
  emit('before_provider_request');
  stream({ choices: [{ delta: { reasoning_content: 'private' } }] });
  const timings = { prompt_n: 23, prompt_ms: 12, predicted_n: 7, predicted_ms: 33, cache_n: 8 };
  stream({ timings: { ...timings, other: 'private' } });
  stream({ timings });
  emit('before_provider_request');
  stream({ usage: {} });
  assert.equal(samples.length, 1);
  assert.ok(samples[0].ttftMs >= 0);
  assert.deepEqual(samples[0], { ...timings, ttftMs: samples[0].ttftMs });
});
