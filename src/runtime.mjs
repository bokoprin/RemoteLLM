import { randomUUID } from 'node:crypto';
import { activeStates, Problem } from './store.mjs';
import { canonical, contains, safeDirectory, treeRoot } from './projects.mjs';
import { launchPi, summarizeTitle } from './pi.mjs';

const dialogs = new Set(['select', 'confirm', 'input', 'editor']);
const passiveEvents = new Set(['agent_start', 'turn_start', 'turn_end', 'message_start', 'agent_end']);
const outputText = (content, limit = 48_000) => Array.isArray(content)
  ? redact(content.filter(part => part.type === 'text').map(part => part.text).join('\n'), limit) : '';

function redact(value, limit = 4000) {
  if (typeof value !== 'string') return '';
  const sanitized = value.replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?-----END [^-\n]*PRIVATE KEY-----/g, '[秘密鍵]')
    .replace(/\b(Bearer\s+)[\w.\-+/=]{10,}/ig, '$1[非表示]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|authorization)\s*["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/ig, '$1[非表示]');
  return sanitized.length > limit ? sanitized.slice(0, limit) + '\n…表示上限' : sanitized;
}

const overlap = (a, b) => contains(a, b) || contains(b, a);
const COMPACT_INSTRUCTIONS = '完了済みフェーズは1行に圧縮し、重複見出しや重複リストを作らず、ユーザーの制約・設計判断・未解決の失敗・変更中ファイルと次の手順を優先して簡潔に残してください。';
const sameUrl = (a, b) => typeof a === 'string' && a.replace(/\/$/, '') === b.replace(/\/$/, '');

export class Runtime {
  constructor(store, config, notify = () => {}, launch = launchPi, resolveModel = null, summarize = summarizeTitle) {
    this.store = store;
    this.config = config;
    this.notify = notify;
    this.launch = launch;
    this.resolveModel = resolveModel;
    this.summarize = summarize;
    this.runs = new Map();
    this.lastMetrics = new Map();
    this.waiting = [];
    this.closing = false;
    store.transaction(() => {
      const unfinished = store.all("SELECT id,state,unresolved FROM sessions WHERE state IN ('queued','running','waiting','stopping')");
      for (const session of unfinished) {
        store.state(session.id, 'interrupted', '実行管理が再起動しました。自動再実行は行いません。',
          Number(session.state !== 'queued' || session.unresolved));
        store.event(session.id, 'dialog_clear', {});
      }
      for (const request of store.all('SELECT id,result FROM requests')) {
        const result = JSON.parse(request.result);
        if (['queued', 'sending'].includes(result.delivery)) store.result(request.id, { delivery: 'unknown' });
      }
    });
  }

  summary(session) {
    const run = this.runs.get(session.id);
    let stats = null;
    if (session.stats) {
      try { stats = JSON.parse(session.stats); } catch { stats = null; }
    }
    const active = activeStates.has(session.state);
    const entry = run ?? (session.state === 'queued'
      ? this.waiting.find(item => item.session.id === session.id && item.session.run === session.run)
      : null);
    let metrics = active ? null : this.lastMetrics.get(session.id) ?? null;
    if (active && entry && entry.session.run === session.run) {
      const m = run?.metrics;
      const now = performance.now();
      const delta = m ? Math.max(0, now - m.phaseSince) : 0;
      metrics = {
        phase: m?.phase ?? 'idle',
        elapsedMs: Math.max(0, now - entry.queuedAt),
        llmMs: (m?.llmMs ?? 0) + (m?.phase === 'llm' ? delta : 0),
        toolMs: (m?.toolMs ?? 0) + (m?.phase === 'tool' ? delta : 0),
        compactionMs: (m?.compactionMs ?? 0) + (m?.phase === 'compaction' ? delta : 0),
        toolCount: m?.toolCount ?? 0,
        activeTool: m?.activeTool ?? null,
      };
    }
    return {
      id: session.id, project: session.project, title: session.title, state: session.state,
      updated: session.updated, archived: Boolean(session.archived), path: session.path, piId: session.pi_id,
      model: session.model || this.config.pi.model, provider: session.provider || this.config.pi.provider, run: session.run,
      unresolved: Boolean(session.unresolved), cleanupPending: Boolean(run?.workFinished),
      pending: run?.dialog ?? null, canQueue: Boolean(run?.accepting),
      stats,
      metrics,
      kind: session.kind || 'coding',
      pinned: Boolean(session.pinned),
      webSearch: Boolean(session.web_search),
      systemPrompt: session.system_prompt ?? '',
    };
  }

  compact(session, id) {
    if (this.closing) throw new Problem(503, '実行管理が停止処理中です。');
    if (activeStates.has(session.state) || session.unresolved || session.archived || !session.pi_id) {
      throw new Problem(409, 'このセッションではコンテキスト圧縮を実行できません。');
    }
    const queuedAt = performance.now();
    const run = randomUUID();
    this.store.run('UPDATE sessions SET run=? WHERE id=?', run, session.id);
    this.store.state(session.id, 'queued', 'コンテキスト圧縮の実行枠を待っています。');
    this.waiting.push({ session: { ...session, run }, queuedAt, id, text: '', images: [], mode: 'compact' });
    setImmediate(() => this.drain());
    return { target: session.id, run, delivery: 'queued' };
  }

  start(session, id, text, images = []) {
    if (this.closing) throw new Problem(503, '実行管理が停止処理中です。');
    if (activeStates.has(session.state) || session.unresolved || session.archived) {
      throw new Problem(409, 'このセッションでは新しい実行を開始できません。');
    }
    const queuedAt = performance.now();
    const run = randomUUID();
    this.store.run('UPDATE sessions SET run=? WHERE id=?', run, session.id);
    this.store.event(session.id, 'instruction', {
      text: redact(text, 32_000),
      mode: 'start',
      request: id,
      ...(images.length ? { images: images.map(img => ({ mimeType: img.mimeType })) } : {}),
    });
    this.store.state(session.id, 'queued', '実行枠または作業フォルダの空きを待っています。');
    this.waiting.push({ session: { ...session, run }, queuedAt, id, text, images });
    setImmediate(() => this.drain());
    return { target: session.id, run, delivery: 'queued' };
  }

  drain() {
    clearTimeout(this.retry);
    if (this.closing) return;
    const reserved = this.store.all("SELECT s.id,p.root FROM sessions s JOIN projects p ON s.project=p.id WHERE s.unresolved=1 AND s.kind!='chat'");
    for (let i = 0; i < this.waiting.length && this.runs.size < this.config.maxConcurrent;) {
      const entry = this.waiting[i];
      const isChat = entry.session.kind === 'chat';
      if (this.runs.has(entry.session.id) || (!isChat && reserved.some(item => overlap(item.root, entry.session.root)))) {
        i++;
        continue;
      }
      this.waiting.splice(i, 1);
      const run = { ...entry, dialog: null, accepting: false, stop: false, activeTools: new Map() };
      this.store.state(run.session.id, 'running', 'Pi を起動しています。', 1);
      this.runs.set(run.session.id, run);
      if (!isChat) reserved.push({ root: run.session.root });
      void this.run(run);
    }
    if (this.waiting.length && this.runs.size < this.config.maxConcurrent) {
      this.retry = setTimeout(() => this.drain(), 1000);
      this.retry.unref();
    }
  }

  async run(run) {
    const session = run.session;
    try {
      if (session.kind !== 'chat') {
        const path = safeDirectory(session.path);
        const root = (await treeRoot(path)) ?? path;
        if (canonical(path) !== canonical(session.path) || canonical(root) !== canonical(session.root)) {
          throw new Error('登録時の作業ツリーと一致しません。ローカルで登録を見直してください。');
        }
      }
      if (run.stop || this.closing) {
        this.finish(run, 'stopped', 'Pi を起動する前に停止しました。');
        return;
      }
      run.pi = await this.launch(this.config.pi, this.config.data, session, {
        record: message => this.record(run, message),
        close: result => this.closed(run, result),
      });
      const state = await run.pi.call('get_state', {}, 25_000);
      const expectedProvider = session.provider || this.config.pi.provider;
      const expectedModel = session.model || this.config.pi.model;
      const expectedBaseUrl = this.resolveModel?.(expectedProvider, expectedModel)?.baseUrl || this.config.pi.baseUrl;
      if (state.model?.provider !== expectedProvider || state.model?.id !== expectedModel ||
          !sameUrl(state.model?.baseUrl, expectedBaseUrl)) {
        throw new Error('Pi のプロバイダー、モデルまたは接続先が設定値と一致しません。');
      }
      if (!state.sessionId || state.sessionFile !== run.pi.sessionFile ||
          (session.pi_id && session.pi_id !== state.sessionId && (run.pi.sessionExists?.() ?? true))) {
        throw new Error('Pi の保存済みセッションが登録内容と一致しません。');
      }
      this.store.run('UPDATE sessions SET pi_id=? WHERE id=?', state.sessionId, session.id);
      if (run.stop || this.closing) {
        if (!run.terminal) run.terminal = ['stopped', '指示を送る前に停止しました。'];
        run.pi.end();
        return;
      }
      this.store.result(run.id, { delivery: 'sending' });
      if (run.mode === 'compact') {
        this.switchPhase(run, 'compaction');
        try {
          const compacted = await run.pi.call('compact', { customInstructions: COMPACT_INSTRUCTIONS }, 180_000);
          this.delivery(run, run.id, 'accepted');
          await this.refreshStats(run);
          const before = compacted?.tokensBefore ? `${Math.round(compacted.tokensBefore / 1000)}k` : '?';
          const after = compacted?.estimatedTokensAfter ? `${Math.round(compacted.estimatedTokensAfter / 1000)}k` : '?';
          this.store.event(session.id, 'notice', { text: `コンテキストを圧縮しました（${before} → ${after} tokens）。` });
          if (!run.terminal) run.terminal = ['complete', 'コンテキストの圧縮が完了しました。'];
        } catch (err) {
          if (/nothing to compact|too small/i.test(String(err?.message ?? ''))) {
            this.delivery(run, run.id, 'accepted');
            this.store.event(session.id, 'notice', { text: 'セッションがまだ小さいため、コンテキスト圧縮は不要でした。' });
            if (!run.terminal) run.terminal = ['complete', 'コンテキスト圧縮は不要でした。'];
          } else {
            throw err;
          }
        }
        run.pi.end();
        return;
      }
      const promptArgs = run.images?.length ? { message: run.text, images: run.images } : { message: run.text };
      const response = await run.pi.call('prompt', promptArgs, 180_000);
      this.delivery(run, run.id, response.disposition ?? 'accepted');
      if (!run.stop && !run.terminal && response.disposition !== 'handled') run.accepting = true;
      if (response.disposition === 'handled' && !run.terminal) {
        run.terminal = [run.stop ? 'stopped' : 'complete', 'Pi の入力ハンドラーが指示を処理しました。'];
        run.pi.end();
      }
    } catch (error) {
      if (!this.runs.has(session.id)) return;
      if (!run.terminal) {
        const uncertain = Boolean(run.pi && !error.rejected &&
          JSON.parse(this.store.get('SELECT result FROM requests WHERE id=?', run.id)?.result ?? '{}').delivery === 'sending');
        run.terminal = [uncertain ? 'interrupted' : 'failed', redact(error.message), uncertain ? 1 : 0];
        this.delivery(run, run.id, uncertain ? 'unknown' : 'failed');
      }
      if (run.pi) run.pi.end();
      else this.finish(run, ...run.terminal);
    }
  }

  delivery(run, id, delivery, detail) {
    this.store.transaction(() => {
      this.store.result(id, { delivery });
      this.store.event(run.session.id, 'delivery', { request: id, delivery, detail });
    });
  }

  queuedInstruction(session, request, runId, mode, text, images = []) {
    const run = this.runs.get(session.id);
    if (!run?.accepting || run.stop || runId !== session.run || !['running', 'waiting'].includes(session.state)) {
      throw new Problem(409, '実行状態が変わりました。最新状態を確認してください。');
    }
    this.store.event(session.id, 'instruction', {
      text: redact(text, 32_000),
      mode,
      request,
      ...(images.length ? { images: images.map(img => ({ mimeType: img.mimeType })) } : {}),
    });
    // Dispatch before another browser request can change the run, after the database commit.
    queueMicrotask(async () => {
      try {
        if (!run.accepting || run.stop) {
          this.delivery(run, request, 'failed', '実行が終了したため送信されませんでした。');
          return;
        }
        const args = images.length ? { message: text, images } : { message: text };
        const data = await run.pi.call(mode, args);
        this.delivery(run, request, data.disposition ?? 'accepted');
      } catch (error) {
        this.delivery(run, request, error.rejected ? 'failed' : 'unknown', redact(error.message));
      }
    });
    return { target: session.id, run: runId, delivery: 'sending' };
  }

  stop(session, request, runId) {
    if (!activeStates.has(session.state) || session.state === 'stopping' || runId !== session.run) {
      throw new Problem(409, '停止対象の実行状態が変わりました。');
    }
    if (session.state === 'queued') {
      const entry = this.waiting.find(item => item.session.id === session.id);
      this.waiting = this.waiting.filter(item => item !== entry);
      if (entry) {
        this.store.result(entry.id, { delivery: 'cancelled' });
        this.store.event(session.id, 'delivery', { request: entry.id, delivery: 'cancelled' });
      }
      this.store.state(session.id, 'stopped', '待機中の指示を取り消しました。');
      return { target: session.id, delivery: 'accepted' };
    }
    const run = this.runs.get(session.id);
    if (!run) throw new Problem(409, '停止対象の実行がありません。');
    if (run.terminal) throw new Problem(409, 'Pi は処理を終えています。残存プロセスの終了を確認中です。');
    run.stop = true;
    run.accepting = false;
    this.store.state(session.id, 'stopping', 'Pi の停止と作業プロセスの終了を待っています。', 1);
    queueMicrotask(() => { void this.abort(run, request); });
    return { target: session.id, delivery: 'sending' };
  }

  async abort(run, request) {
    if (!run.pi) {
      if (request) this.delivery(run, request, 'accepted');
      return;
    }
    try {
      await run.pi.call('clear_queue');
      if (run.dialog) {
        const { id } = run.dialog;
        clearTimeout(run.dialogClock);
        run.dialog = null;
        this.store.event(run.session.id, 'dialog_clear', { id });
        await run.pi.write({ type: 'extension_ui_response', id, cancelled: true });
      }
      await run.pi.call('abort');
      if (request) this.delivery(run, request, 'accepted');
      if (!run.terminal) run.terminal = ['stopped', 'Pi と作業プロセスが終了しました。'];
      run.pi.end();
    } catch (error) {
      if (request) this.delivery(run, request, 'unknown', redact(error.message));
      run.terminal ??= ['interrupted', '停止への応答を確認できませんでした。', 1];
      run.pi.end();
    }
  }

  answer(session, request, answer) {
    const run = this.runs.get(session.id);
    const dialog = run?.dialog;
    if (!dialog || dialog.id !== answer.dialog || run.stop || session.state !== 'waiting' ||
        (dialog.deadline && Date.now() >= dialog.deadline)) {
      throw new Problem(409, 'この入力要求は終了または回答済みです。');
    }
    const response = { type: 'extension_ui_response', id: dialog.id };
    if (answer.cancelled === true) response.cancelled = true;
    else if (dialog.method === 'confirm' && typeof answer.confirmed === 'boolean') response.confirmed = answer.confirmed;
    else if (dialog.method === 'select' && Number.isInteger(answer.value) && run.options?.[answer.value] !== undefined) response.value = run.options[answer.value];
    else if (['input', 'editor'].includes(dialog.method) && typeof answer.value === 'string' && answer.value.length <= 16_000) response.value = answer.value;
    else throw new Problem(400, '入力形式が無効です。');
    clearTimeout(run.dialogClock);
    run.dialog = null;
    this.switchPhase(run, run.activeTools.size ? 'tool' : 'llm', run.metrics?.activeTool ?? null);
    this.store.event(session.id, 'dialog_clear', { id: dialog.id });
    this.store.state(session.id, 'running', '入力を Pi に送信しています。', 1);
    queueMicrotask(async () => {
      try {
        await run.pi.write(response);
        this.delivery(run, request, 'written', 'Pi RPC の入力経路に書き込みました。');
      } catch {
        this.delivery(run, request, 'unknown', 'Pi への入力到達を確認できません。');
      }
    });
    return { target: session.id, delivery: 'sending' };
  }

  switchPhase(run, nextPhase, activeTool = null) {
    const now = performance.now();
    run.metrics ??= { phase: 'llm', phaseSince: now, startedAt: now, llmMs: 0, toolMs: 0, compactionMs: 0, waitingMs: 0, toolCount: 0, activeTool: null };
    const m = run.metrics;
    const delta = Math.max(0, now - m.phaseSince);
    if (m.phase === 'llm') m.llmMs += delta;
    else if (m.phase === 'tool') m.toolMs += delta;
    else if (m.phase === 'compaction') m.compactionMs += delta;
    else if (m.phase === 'waiting') m.waitingMs += delta;
    m.phase = nextPhase;
    m.phaseSince = now;
    m.activeTool = activeTool;
  }

  record(run, message) {
    const id = run.session.id;
    if (this.runs.get(id) !== run) return;
    const { type } = message;
    if (run.workFinished) return;
    if (passiveEvents.has(type)) {
      if (type === 'agent_start') {
        run.error = null;
        this.switchPhase(run, 'llm');
      } else if (type === 'turn_start') {
        this.switchPhase(run, 'llm');
      }
      return;
    }
    if (type === 'message_update') {
      const delta = message.assistantMessageEvent;
      if (delta?.type === 'text_delta') {
        run.stream = (run.stream ?? '') + redact(delta.delta, 16_000);
        if (!run.flush) run.flush = setTimeout(() => this.flush(run), 75);
      }
      return;
    }
    if (type === 'message_end') {
      this.flush(run);
      const content = message.message;
      if (content?.role === 'assistant') {
        const text = outputText(content.content);
        if (text) {
          run.lastAssistantText = text;
          this.store.event(id, 'assistant', { text });
        }
        else this.store.event(id, 'stream_end', {});
        if (content.stopReason === 'error') {
          run.error = redact(content.errorMessage) || 'モデルによる処理が失敗しました。';
          this.store.event(id, 'model_error', { text: run.error });
        } else if (content.stopReason === 'length' && !text) {
          run.error = 'モデルの応答が出力上限（maxTokens）に達して途切れました。';
          this.store.event(id, 'model_error', { text: run.error });
        } else if (content.stopReason !== 'aborted') run.error = null;
        void this.refreshStats(run);
      } else if (content?.role === 'user' && outputText(content.content)) {
        this.store.event(id, 'applied', { text: outputText(content.content, 32_000) });
      }
      return;
    }
    if (['tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(type)) {
      const call = redact(message.toolCallId, 140);
      const tool = redact(message.toolName, 200);
      if (type === 'tool_execution_start') {
        run.activeTools.set(call, tool);
        this.switchPhase(run, 'tool', tool);
        run.metrics.toolCount++;
        this.store.event(id, 'tool', { call, tool, phase: 'start', args: redact(JSON.stringify(message.args), 10_000) });
      } else if (type === 'tool_execution_end') {
        run.activeTools.delete(call);
        if (run.activeTools.size === 0) this.switchPhase(run, 'llm');
        const result = message.result;
        this.store.event(id, 'tool', { call, tool, phase: 'end', failed: Boolean(message.isError || result?.isError),
          exitCode: Number.isInteger(result?.structuredContent?.exit_code) ? result.structuredContent.exit_code : null,
          output: outputText(result?.content) || redact(result?.structuredContent?.output, 48_000) });
      } else {
        run.toolUpdate ??= new Map();
        const last = run.toolUpdate.get(call) ?? 0;
        if (Date.now() - last < 600) return;
        run.toolUpdate.set(call, Date.now());
        this.store.event(id, 'tool', { call, tool, phase: 'update', output: outputText(message.partialResult?.content, 3000) });
      }
      return;
    }
    if (type === 'extension_ui_request') {
      if (dialogs.has(message.method) && !run.stop) {
        if (run.dialog) {
          void run.pi.write({ type: 'extension_ui_response', id: message.id, cancelled: true }).catch(() => {});
          this.store.event(id, 'notice', { text: '並行する Pi の入力要求を取り消しました。' });
          return;
        }
        run.options = Array.isArray(message.options) ? message.options.filter(value => typeof value === 'string').slice(0, 60) : [];
        const timeout = Number.isInteger(message.timeout) && message.timeout > 0 ? Math.min(message.timeout, 2_147_483_647) : null;
        run.dialog = { id: message.id, method: message.method, title: redact(message.title), message: redact(message.message),
          options: run.options.map(value => redact(value, 1000)),
          placeholder: redact(message.placeholder, 500), prefill: redact(message.prefill, 12_000),
          deadline: timeout ? Date.now() + timeout : null };
        if (timeout) run.dialogClock = setTimeout(() => {
          if (run.dialog?.id !== message.id || run.stop) return;
          run.dialog = null;
          this.store.event(id, 'dialog_clear', { id: message.id });
          this.store.state(id, 'running', '入力要求の回答期限を過ぎました。', 1);
        }, timeout);
        this.switchPhase(run, 'waiting', run.metrics?.activeTool ?? null);
        this.store.event(id, 'dialog', run.dialog);
        this.store.state(id, 'waiting', 'Pi が入力を待っています。', 1);
        void this.notify(run.session, 'waiting');
      } else if (dialogs.has(message.method)) {
        void run.pi.write({ type: 'extension_ui_response', id: message.id, cancelled: true }).catch(() => {});
      } else {
        this.store.event(id, 'notice', { text: redact(message.message ?? message.statusText ?? `Pi 拡張 UI: ${message.method}`) });
      }
      return;
    }
    if (type === 'compaction_start') this.switchPhase(run, 'compaction');
    else if (type === 'compaction_end') this.switchPhase(run, run.activeTools.size ? 'tool' : 'llm', run.metrics?.activeTool ?? null);
    if (type === 'agent_settled') {
      run.accepting = false;
      this.flush(run);
      run.terminal ??= run.stop || message.aborted
        ? ['stopped', 'Pi が中断を報告しました。']
        : run.error ? ['failed', run.error] : ['complete', 'Pi が実行の完了を報告しました。'];
      void this.refreshStats(run).finally(() => {
        if (!run.stop) run.pi.end();
      });
      return;
    }
    if (type === 'remote_supervisor') {
      if (message.state === 'pi_exited' && Number.isInteger(message.code)) {
        this.finishWork(run, ...this.workResult(run, message.code), 1);
      }
      return;
    }
    const diagnosticText = type === 'remote_diagnostic' && message.source === 'stderr' && typeof message.detail === 'string' && /Wsl\/Service\/|E_UNEXPECTED/i.test(message.detail)
      ? `WSL サービスが異常状態です（wsl --shutdown で再起動してください）: ${redact(message.detail, 200)}`
      : type === 'remote_diagnostic'
        ? `Pi の診断を検出しました（${message.source}）。`
        : `Pi イベント: ${redact(type, 120)}`;
    this.store.event(id, 'notice', { text: diagnosticText });
  }

  async refreshStats(run) {
    if (!run.pi || run.stop) return;
    try {
      const stats = await run.pi.call('get_session_stats', {}, 8_000);
      if (stats && typeof stats === 'object' && (stats.contextUsage || stats.tokens)) {
        const summary = {
          tokens: stats.tokens ?? null,
          cost: typeof stats.cost === 'number' ? stats.cost : null,
          contextUsage: stats.contextUsage ?? null,
          userMessages: stats.userMessages ?? null,
          assistantMessages: stats.assistantMessages ?? null,
          toolCalls: stats.toolCalls ?? null,
          totalMessages: stats.totalMessages ?? null,
        };
        this.store.run('UPDATE sessions SET stats=? WHERE id=?', JSON.stringify(summary), run.session.id);
      }
    } catch {
      // Ignore stats failure during shutdown or unsupported mock.
    }
  }

  flush(run) {
    clearTimeout(run.flush);
    run.flush = null;
    if (run.stream) this.store.event(run.session.id, 'stream', { text: redact(run.stream, 24_000) });
    run.stream = '';
  }

  workResult(run, code) {
    const state = run.terminal ?? ['interrupted', 'Pi が完了イベントを返さずに終了しました。'];
    if (run.activeTools.size && state[0] === 'complete') {
      return ['interrupted', 'Pi は終了しましたが、ツールの終了結果を取得できませんでした。'];
    }
    if (code && ['complete', 'stopped'].includes(state[0])) return ['failed', `Pi の終了コード ${code}。`];
    return [state[0], state[1]];
  }

  closed(run, result) {
    if (this.runs.get(run.session.id) !== run) return;
    const blocked = '残存プロセスの終了を確認できません。作業フォルダはロックされたままです。';
    if (run.workFinished) {
      this.finish(run, run.workFinished, result.drained ? 'WSL 内の子プロセスの終了を確認しました。' : blocked,
        Number(!result.drained));
      return;
    }
    const [state, reason] = this.workResult(run, result.code);
    if ((result.supervised && !result.drained) || (!result.supervised && (run.terminal?.[0] === 'stopped' || run.activeTools.size))) {
      this.finish(run, 'interrupted', blocked, 1);
    } else this.finish(run, state, reason);
  }

  finishWork(run, state, reason, unresolved) {
    run.workFinished = state;
    run.accepting = false;
    run.dialog = null;
    clearTimeout(run.dialogClock);
    this.flush(run);
    this.store.transaction(() => {
      for (const [call, tool] of run.activeTools) this.store.event(run.session.id, 'tool', { call, tool, phase: 'unknown' });
      this.store.event(run.session.id, 'dialog_clear', {});
      this.store.state(run.session.id, state, reason, unresolved);
      const request = JSON.parse(this.store.get('SELECT result FROM requests WHERE id=?', run.id)?.result ?? '{}');
      if (['queued', 'sending'].includes(request.delivery)) {
        const delivery = state === 'stopped' && !run.pi ? 'cancelled' : 'unknown';
        this.store.result(run.id, { delivery });
        this.store.event(run.session.id, 'delivery', { request: run.id, delivery });
      }
    });
    if (['complete', 'failed', 'interrupted'].includes(state)) void this.notify(run.session, state);
  }

  finish(run, state, reason, unresolved = 0) {
    if (this.runs.get(run.session.id) !== run) return;
    if (run.metrics) {
      this.switchPhase(run, 'done');
      this.lastMetrics.set(run.session.id, {
        phase: 'done',
        llmMs: run.metrics.llmMs,
        toolMs: run.metrics.toolMs,
        compactionMs: run.metrics.compactionMs,
        toolCount: run.metrics.toolCount,
        activeTool: null,
      });
      this.store.event(run.session.id, 'metrics', {
        state, totalMs: Math.max(0, performance.now() - run.metrics.startedAt),
        llmMs: run.metrics.llmMs, toolMs: run.metrics.toolMs, compactionMs: run.metrics.compactionMs,
        waitingMs: run.metrics.waitingMs, toolCount: run.metrics.toolCount,
      });
    }
    this.runs.delete(run.session.id);
    this.store.transaction(() => {
      if (run.pi?.sessionExists?.() === false) this.store.run('UPDATE sessions SET pi_id=NULL WHERE id=?', run.session.id);
      if (run.workFinished) {
        this.store.run('UPDATE sessions SET unresolved=? WHERE id=?', unresolved, run.session.id);
        this.store.event(run.session.id, 'notice', { text: reason });
      }
    });
    if (!run.workFinished) this.finishWork(run, state, reason, unresolved);
    if (state === 'complete' && !unresolved && run.mode !== 'compact' && run.session.auto_title === 1 && run.lastAssistantText && this.summarize) {
      const sid = run.session.id;
      const userText = run.text;
      const assistantText = run.lastAssistantText;
      const sessionSnapshot = { ...run.session };
      void Promise.resolve(this.summarize(this.config.pi, sessionSnapshot, userText, assistantText))
        .then(title => {
          const clean = typeof title === 'string' ? title.trim().slice(0, 120) : '';
          if (clean) {
            this.store.run('UPDATE sessions SET title=?,auto_title=0,updated=? WHERE id=? AND auto_title=1',
              clean, new Date().toISOString(), sid);
          } else {
            this.store.run('UPDATE sessions SET auto_title=0 WHERE id=? AND auto_title=1', sid);
          }
        })
        .catch(() => {
          this.store.run('UPDATE sessions SET auto_title=0 WHERE id=? AND auto_title=1', sid);
        });
    }
    this.drain();
  }

  shutdown() {
    this.closing = true;
    clearTimeout(this.retry);
    for (const run of this.runs.values()) {
      if (run.workFinished) continue;
      run.stop = true;
      run.accepting = false;
      this.store.state(run.session.id, 'stopping', '実行管理を停止しています。', 1);
      void this.abort(run);
    }
  }
}
