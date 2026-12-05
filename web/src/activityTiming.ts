import type { SessionMetrics, SessionState } from './types.ts';

/** Advance the server sample using only time elapsed on the browser's monotonic clock. */
export function activityTiming(metrics: SessionMetrics, ageMs: number, state: SessionState | null) {
  const age = metrics.phase === 'done' ? 0 : Math.max(0, ageMs);
  return {
    elapsedMs: metrics.elapsedMs === undefined ? undefined : metrics.elapsedMs + age,
    llmMs: metrics.llmMs + (state === 'running' && metrics.phase === 'llm' ? age : 0),
    toolMs: metrics.toolMs + (state === 'running' && metrics.phase === 'tool' ? age : 0),
  };
}
