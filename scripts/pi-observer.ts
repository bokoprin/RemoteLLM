import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { appendFile, mkdir } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { ExtensionAPI, ExtensionContext, ToolExecutionStartEvent, ToolExecutionEndEvent } from '@earendil-works/pi-coding-agent';

const commandPatterns: [string, RegExp][] = [
  ['adb install', /(?:\badb\b|\$\{adb\})["']?\s+(?:(?:-[de]|-[sHtPL]\s+[^\s;|&]+)\s+)*install(?:-multiple)?\b/i],
  ['am start', /\bam\s+start\b/],
  ['logcat', /\blogcat\b/],
  ['adb', /\badb\b/i],
  ['emulator', /\bemulator\b/],
  ['cargo', /\bcargo\b/],
  ['gradle', /\bgradlew?\b/],
  ['npm', /\bnpm\b/],
  ['git', /\bgit\b/],
  ['node', /\bnode\b/],
  ['python', /\bpython[23]?\b/],
];

const resultPatterns: [string, RegExp][] = [
  ['adb_device_unavailable', /no devices\/emulators found|device offline/i],
  ['android_install_failed', /\bINSTALL_FAILED_[A-Z_]+\b/],
  ['android_activity_error', /Error type 3|Activity class .* does not exist|unable to resolve Intent/i],
  ['android_activity_not_started', /Activity not started/i],
  ['android_fatal_exception', /\bFATAL EXCEPTION\b/],
  ['cargo_compile_error', /\berror\[E\d+\]:|could not compile\b/],
  ['cargo_test_failed', /\btest result: FAILED\b/],
  ['rust_panic', /\bpanicked at\b/],
  ['command_not_found', /:\s*command not found\b/i],
  ['timeout_reported', /\btimed out\b|\bStatus:\s*timeout\b/i],
  ['permission_denied', /Permission denied|Operation not permitted/i],
];

function describeTarget({ toolName, args }: ToolExecutionStartEvent) {
  if (toolName === 'bash' && typeof args?.command === 'string') {
    const operations = commandPatterns.filter(([, pattern]) => pattern.test(args.command)).map(([label]) => label);
    const paths = operations.includes('adb install')
      ? Array.from(args.command.matchAll(/["']([\p{L}\p{N}_.:/\\ -]+\.apk)["']|(?:^|[\s=])([\p{L}\p{N}_.:/\\-]+\.apk)(?=$|[\s;|&])/giu),
        (match: RegExpMatchArray) => (match[1] ?? match[2]).slice(0, 512))
      : [];
    return { operations, apkPaths: [...new Set(paths)].slice(0, 10) };
  }
  if (typeof args?.path === 'string') return { path: args.path.slice(0, 1024) };
  return null;
}

export default function observer(pi: ExtensionAPI) {
  const key = randomBytes(32);
  let run: { file: string; id: string; calls: Map<string, number>; spans: Map<string, number> } | undefined;
  let writes = Promise.resolve();
  let warned = false;

  function fingerprint(value: unknown): string | null {
    try {
      const json = JSON.stringify(value);
      return json === undefined ? null : createHmac('sha256', key).update(json).digest('hex');
    } catch {
      return null;
    }
  }

  function record(active: NonNullable<typeof run>, type: string, fields = {}) {
    const line = JSON.stringify({ version: 1, runId: active.id, time: new Date().toISOString(), type, ...fields }) + '\n';
    writes = writes.then(async () => {
      await mkdir(dirname(active.file), { recursive: true, mode: 0o700 });
      await appendFile(active.file, line, { encoding: 'utf8', mode: 0o600 });
    }).catch(() => {
      if (!warned) {
        warned = true;
        console.error('[RemoteLLM observer] 観察ログを書き込めません。');
      }
    });
  }

  function begin(ctx: ExtensionContext) {
    const session = ctx.sessionManager.getSessionFile();
    if (!session) return;
    const file = join(dirname(session), 'observer', basename(session, '.jsonl') + '.ndjson');
    if (!run || run.file !== file) {
      run = { file, id: randomUUID(), calls: new Map(), spans: new Map() };
      record(run, 'run_start');
    }
    return run;
  }

  pi.on('agent_start', (_event, ctx) => { begin(ctx); });

  // Timing-only spans (never record message bodies): model turns, assistant/user messages and context compaction.
  // Measure from Pi's outgoing request to the first generated delta, including reasoning.
  let requestedAt: number | undefined;
  let ttftMs: number | undefined;
  pi.on('before_provider_request', () => {
    requestedAt = performance.now();
    ttftMs = undefined;
  });
  pi.on('provider_stream_event', (event, ctx) => {
    if (requestedAt === undefined || event.api !== 'openai-completions') return;
    const chunk = event.data as {
      choices?: { delta?: Record<string, unknown> }[];
      timings?: Record<string, unknown>;
    };
    const delta = chunk?.choices?.[0]?.delta;
    if (ttftMs === undefined && (delta?.content || delta?.reasoning_content || delta?.reasoning || delta?.tool_calls)) {
      ttftMs = performance.now() - requestedAt;
    }
    if (!chunk?.timings) return;
    requestedAt = undefined;
    const { prompt_n, prompt_ms, predicted_n, predicted_ms, cache_n } = chunk.timings;
    const fields = { prompt_n, prompt_ms, predicted_n, predicted_ms, cache_n, ttftMs };
    ctx.ui.setStatus('remotellm.inference', JSON.stringify(fields, (key, value) =>
      key === '' || typeof value === 'number' ? value : undefined));
  });

  function span(name: string, startType: string, endType: string) {
    pi.on(startType as any, (event: any, ctx: any) => {
      const active = begin(ctx);
      if (!active) return;
      active.spans.set(name, performance.now());
      record(active, `${name}_start`, name === 'message' ? { role: event?.message?.role ?? null } : {});
    });
    pi.on(endType as any, (event: any, ctx: any) => {
      const active = begin(ctx);
      if (!active) return;
      const started = active.spans.get(name);
      active.spans.delete(name);
      record(active, `${name}_end`, {
        elapsedMs: started === undefined ? null : Math.round(performance.now() - started),
        ...(name === 'message' ? { role: event?.message?.role ?? null, stopReason: event?.message?.stopReason ?? null } : {}),
      });
    });
  }
  span('turn', 'turn_start', 'turn_end');
  span('message', 'message_start', 'message_end');
  pi.on('session_before_compact' as any, (_event: any, ctx: any) => {
    const active = begin(ctx);
    if (!active) return;
    active.spans.set('compaction', performance.now());
    record(active, 'compaction_start');
  });
  pi.on('session_compact' as any, (event: any, ctx: any) => {
    const active = begin(ctx);
    if (!active) return;
    const started = active.spans.get('compaction');
    active.spans.delete('compaction');
    const entry = event?.compactionEntry;
    record(active, 'compaction_end', {
      elapsedMs: started === undefined ? null : Math.round(performance.now() - started),
      tokensBefore: Number.isFinite(entry?.tokensBefore) ? entry.tokensBefore : null,
      summaryChars: typeof entry?.summary === 'string' ? entry.summary.length : null,
    });
  });
  pi.on('session_compact_failed' as any, (event: any, ctx: any) => {
    const active = begin(ctx);
    if (!active) return;
    const started = active.spans.get('compaction');
    active.spans.delete('compaction');
    record(active, 'compaction_failed', {
      reason: typeof event?.reason === 'string' ? event.reason : null,
      aborted: Boolean(event?.aborted),
      errorMessage: typeof event?.errorMessage === 'string' ? event.errorMessage.slice(0, 200) : null,
      elapsedMs: started === undefined ? null : Math.round(performance.now() - started),
    });
  });

  pi.on('tool_execution_start', (event, ctx) => {
    const active = begin(ctx);
    if (!active) return;
    active.calls.set(event.toolCallId, performance.now());
    record(active, 'tool_start', {
      callId: event.toolCallId, parentCallId: event.parentToolCallId ?? null, tool: event.toolName,
      target: describeTarget(event), inputFingerprint: fingerprint(event.args),
    });
  });

  pi.on('tool_execution_end', (event: ToolExecutionEndEvent, ctx) => {
    const active = begin(ctx);
    if (!active) return;
    const started = active.calls.get(event.toolCallId);
    active.calls.delete(event.toolCallId);
    const content: unknown = event.result?.content;
    const output = Array.isArray(content)
      ? content.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
      : '';
    const reportedExitCode = event.result?.structuredContent?.exit_code;
    record(active, 'tool_end', {
      callId: event.toolCallId, parentCallId: event.parentToolCallId ?? null, tool: event.toolName,
      elapsedMs: started === undefined ? null : Math.round(performance.now() - started),
      executionMs: Number.isFinite(event.durationMs) ? event.durationMs : null,
      isError: event.isError, exitCode: Number.isInteger(reportedExitCode) ? reportedExitCode : null,
      signals: event.toolName === 'bash'
        ? resultPatterns.filter(([, pattern]) => pattern.test(output)).map(([label]) => label)
        : [],
      outputFingerprint: fingerprint(output),
    });
  });

  pi.on('agent_settled', async (event, ctx) => {
    const active = begin(ctx);
    if (!active) return;
    record(active, 'run_end', { aborted: event.aborted });
    run = undefined;
    await writes;
  });

  pi.on('session_shutdown', async () => { await writes; });
}
