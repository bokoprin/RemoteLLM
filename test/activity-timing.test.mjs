import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Runtime } from '../src/runtime.mjs';
import { activityTiming } from '../web/src/activityTiming.ts';

test('推論とツールは現在の処理だけを1秒ずつ加算する', () => {
  const metrics = { phase: 'llm', elapsedMs: 3000, llmMs: 1000, toolMs: 500 };
  assert.deepEqual(activityTiming(metrics, 1000, 'running'), { elapsedMs: 4000, llmMs: 2000, toolMs: 500 });
  assert.deepEqual(activityTiming({ ...metrics, phase: 'tool' }, 2000, 'running'),
    { elapsedMs: 5000, llmMs: 1000, toolMs: 2500 });
  assert.deepEqual(activityTiming(metrics, 1000, 'waiting'), { elapsedMs: 4000, llmMs: 1000, toolMs: 500 });
  assert.deepEqual(activityTiming(metrics, -1, 'running'), { elapsedMs: 3000, llmMs: 1000, toolMs: 500 });
  assert.deepEqual(activityTiming({ ...metrics, phase: 'done' }, 1000, 'complete'),
    { elapsedMs: 3000, llmMs: 1000, toolMs: 500 });
});

test('新しい実行は同じセッションの前回の計測値を引き継がない', () => {
  const runtime = new Runtime({ transaction() {} }, { pi: {} });
  const session = { id: 'session', run: 'new-run', state: 'queued' };
  runtime.lastMetrics.set(session.id, { phase: 'done', llmMs: 90000, toolMs: 20000 });
  assert.equal(runtime.summary(session).metrics, null);
  const entry = { session, queuedAt: performance.now() };
  runtime.waiting.push(entry);
  const queued = runtime.summary(session).metrics;
  assert.equal(queued.phase, 'idle');
  assert.equal(queued.llmMs, 0);
  assert.equal(queued.toolMs, 0);
  assert.ok(queued.elapsedMs >= 0 && queued.elapsedMs < 1000);
  runtime.waiting.pop();
  runtime.runs.set(session.id, entry);
  assert.equal(runtime.summary({ ...session, state: 'running' }).metrics.phase, 'idle');
  runtime.switchPhase(entry, 'llm');
  const running = runtime.summary({ ...session, state: 'running' }).metrics;
  assert.equal(running.phase, 'llm');
  assert.ok(running.elapsedMs >= queued.elapsedMs && running.elapsedMs >= running.llmMs);
});
