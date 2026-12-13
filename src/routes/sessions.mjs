import { randomUUID } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { activeStates, Problem, stamp } from '../store.mjs';
import { cleanText, parseCursor, send, sendNotModified } from '../http.mjs';
import { checkLease } from '../pi.mjs';
import { review } from '../projects.mjs';

const HOST_NAME = hostname();

const DEFAULT_PRESETS = [
  { id: 'default', name: '標準', prompt: '' },
  { id: 'concise', name: '簡潔・箇条書き', prompt: '結論を先に述べ、要点を箇条書きで簡潔に整理して回答してください。' },
  { id: 'research', name: '調査・比較', prompt: '複数の選択肢や根拠を比較し、メリット・デメリットを表形式で整理してください。' },
  { id: 'translate', name: '文章推敲・翻訳', prompt: '自然な日本語または英語に推敲・翻訳し、必要に応じてトーンの調整案も提示してください。' },
];

const ALLOWED_IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const BASE64_RE = /^[A-Za-z0-9+/=]+$/;
const DISPATCH_MODES = new Set(['start', 'steer', 'follow_up']);
const SESSION_POST_RE = /^\/api\/session\/([a-f0-9-]{36})\/(instruction|stop|answer|metadata|compact|delete|recover)$/i;
const SESSION_GET_RE = /^\/api\/session\/([a-f0-9-]{36})\/(history|review)$/i;
const LONG_POLL_TIMEOUT_MS = 12_000;

export async function handleHomeRoute(ctx) {
  const { req, res, path, local, wake, config, store, device, power, runtime, push, getModels, creationRoot } = ctx;
  if (req.method !== 'GET' || path !== '/api/home') return false;

  const value = { role: config.role, host: HOST_NAME, device: device.name, wakeOrigin: config.wakeOrigin, devOrigin: config.devOrigin };
  if (wake) {
    if (!device.scopes.wake) throw new Problem(403, '電源操作の権限がありません。');
    const powerStatus = power.status();
    const etag = `W/"w-${store.homeVersion}-${device.id}-${powerStatus?.phase ?? ''}-${powerStatus?.time ?? ''}"`;
    if (req.headers['if-none-match'] === etag) {
      sendNotModified(res, etag, 'no-cache');
      return true;
    }
    send(res, 200, { ...value, power: powerStatus }, { ETag: etag });
    return true;
  }

  const powerStatus = power ? power.status() : null;
  const root = creationRoot(device);
  const activeRunCount = runtime.runs.size;
  const etag = activeRunCount === 0
    ? `W/"d-${store.homeVersion}-${device.id}-${local ? 1 : 0}-${root ?? ''}-${powerStatus?.phase ?? ''}-${powerStatus?.time ?? ''}"`
    : null;

  if (etag && req.headers['if-none-match'] === etag) {
    sendNotModified(res, etag, 'no-cache');
    return true;
  }

  const projects = store.all('SELECT id,name,path FROM projects WHERE removed=0 ORDER BY name,id')
    .filter(project => store.visible(device, project.id));
  const sessions = store.all(`SELECT s.*,p.path FROM sessions s LEFT JOIN projects p ON p.id=s.project
    WHERE (s.kind='chat' OR (p.id IS NOT NULL AND p.removed=0))
    ORDER BY s.pinned DESC,s.updated DESC,s.id`)
    .filter(session => session.kind === 'chat' || store.visible(device, session.project));
  const models = (await getModels()).map(({ provider, id, name, supportsImage }) => ({ provider, id, name, supportsImage }));
  const presets = store.setting('presets', DEFAULT_PRESETS);

  send(res, 200, {
    ...value,
    projects,
    sessions: sessions.map(session => runtime.summary(session)),
    models,
    presets,
    power: powerStatus,
    gpuCanShutdown: Boolean(power?.canShutdown()),
    projectCreationRoot: root,
    control: Boolean(device.scopes.control),
    manage: Boolean(device.scopes.manage && local),
    push: push.status(device),
  }, etag ? { ETag: etag } : undefined);
  return true;
}

export async function handleSessionPost(ctx, data) {
  const { res, path, config, store, device, runtime, getModels } = ctx;

  if (path === '/api/presets') {
    if (!Array.isArray(data.presets) || data.presets.length === 0 || data.presets.length > 20) {
      throw new Problem(400, 'プリセット一覧が無効です。');
    }
    const cleaned = data.presets.map(item => {
      if (!item || typeof item !== 'object') throw new Problem(400, 'プリセット形式が無効です。');
      const id = cleanText(String(item.id ?? ''), 60);
      const name = cleanText(String(item.name ?? ''), 60);
      const prompt = typeof item.prompt === 'string' && item.prompt.length <= 4000 && !item.prompt.includes('\0')
        ? item.prompt.trim()
        : '';
      return { id, name, prompt };
    });
    send(res, 200, store.request(device, data.request, 'presets.save', { presets: cleaned }, () => {
      store.save('presets', cleaned);
      return { delivery: 'accepted' };
    }));
    return true;
  }

  if (path === '/api/session') {
    const kind = data.kind === 'chat' ? 'chat' : 'coding';
    let projectId = '';
    if (kind === 'coding') {
      const project = store.get('SELECT id FROM projects WHERE id=? AND removed=0', String(data.project ?? ''));
      if (!project || !store.visible(device, project.id)) throw new Problem(404, 'プロジェクトが見つかりません。');
      projectId = project.id;
    }
    const title = cleanText(data.title, 120);
    const models = await getModels();
    let chosenProvider = config.pi.provider;
    let chosenModel = config.pi.model;
    if (data.provider !== undefined || data.model !== undefined) {
      const found = models.find(m => m.provider === data.provider && m.id === data.model);
      if (!found) throw new Problem(400, '指定されたモデルは利用できません。');
      chosenProvider = found.provider;
      chosenModel = found.id;
    }
    const autoTitle = data.autoTitle === true ? 1 : 0;
    const pinned = data.pinned === true ? 1 : 0;
    const webSearch = data.webSearch === false ? 0 : 1;
    const systemPrompt = typeof data.systemPrompt === 'string' && data.systemPrompt.length <= 4000 && !data.systemPrompt.includes('\0')
      ? data.systemPrompt.trim()
      : '';
    send(res, 201, store.request(device, data.request, 'session.create',
      { kind, project: projectId, title, provider: chosenProvider, model: chosenModel, autoTitle, pinned, webSearch, systemPrompt }, () => {
        const id = randomUUID();
        store.run(
          'INSERT INTO sessions(id,project,title,state,updated,provider,model,auto_title,kind,pinned,web_search,system_prompt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          id, projectId, title, 'idle', stamp(), chosenProvider, chosenModel, autoTitle, kind, pinned, webSearch, systemPrompt,
        );
        return { target: id, delivery: 'accepted' };
      }));
    return true;
  }

  const match = path.match(SESSION_POST_RE);
  if (!match) return false;
  const session = store.session(device, match[1]);
  const action = match[2];

  if (action === 'recover') {
    if (data.confirm !== true) throw new Problem(400, 'ロック解除の確認が必要です。');
    if (activeStates.has(session.state)) throw new Problem(409, '実行中のセッションはロック解除できません。');
    if (!session.unresolved) throw new Problem(409, 'このセッションはロックされていません。');
    try {
      await checkLease(config.pi, config.data, session.id);
    } catch {
      throw new Problem(409, 'WSL 側で Pi または子プロセスがまだ終了していません。');
    }
    send(res, 200, store.request(device, data.request, 'session.recover', { session: session.id }, () => {
      store.run('UPDATE sessions SET unresolved=0,updated=? WHERE id=?', stamp(), session.id);
      store.event(session.id, 'notice', { text: '残存プロセスがないことを確認し、ロックを解除しました。' });
      return { target: session.id, delivery: 'accepted' };
    }));
    return true;
  }

  const models = action === 'metadata' ? await getModels() : null;
  const apply = () => {
    if (action === 'instruction') {
      const rawImages = Array.isArray(data.images) ? data.images : [];
      if (rawImages.length > 4) throw new Problem(400, '画像は一度に 4 枚まで添付できます。');
      const images = rawImages.map(img => {
        if (!img || typeof img.mimeType !== 'string' || !ALLOWED_IMAGES.has(img.mimeType) ||
            typeof img.data !== 'string' || !img.data.length || img.data.length > 8_500_000 ||
            !BASE64_RE.test(img.data)) {
          throw new Problem(400, '添付画像の形式またはサイズが無効です。');
        }
        return { type: 'image', data: img.data, mimeType: img.mimeType };
      });
      const rawText = typeof data.text === 'string' && data.text.trim() ? data.text : (images.length ? '添付画像を確認してください。' : '');
      const text = cleanText(rawText, 32_000);
      if (!DISPATCH_MODES.has(data.mode) || /^\/\w/m.test(text)) {
        throw new Problem(400, '操作モードが無効です。GUI からのスラッシュコマンドは未対応です。');
      }
      if (data.mode === 'start') {
        if ((data.run ?? null) !== session.run) throw new Problem(409, '実行状態が変わりました。最新状態を確認してください。');
        return runtime.start(session, data.request, text, images);
      }
      return runtime.queuedInstruction(session, data.request, data.run, data.mode, text, images);
    }
    if (action === 'stop') return runtime.stop(session, data.request, data.run);
    if (action === 'answer') return runtime.answer(session, data.request, data);
    if (action === 'compact') return runtime.compact(session, data.request);
    if (action === 'delete') {
      if (activeStates.has(session.state) || session.unresolved) {
        throw new Problem(409, '実行中または未確定のセッションは削除できません。');
      }
      store.run('DELETE FROM events WHERE session=?', session.id);
      store.run('DELETE FROM sessions WHERE id=?', session.id);
      store.notifySession(session.id);
      const sessionFile = join(config.data, 'pi', `${session.id}.jsonl`);
      if (existsSync(sessionFile)) {
        try { unlinkSync(sessionFile); } catch {}
      }
      return { target: session.id, delivery: 'accepted' };
    }
    if (typeof data.archived !== 'boolean' || (data.archived && activeStates.has(session.state))) {
      throw new Problem(409, 'アーカイブ操作が無効です。');
    }
    const title = cleanText(data.title, 120);
    let nextProvider = session.provider || config.pi.provider;
    let nextModel = session.model || config.pi.model;
    if (data.provider !== undefined || data.model !== undefined) {
      if (activeStates.has(session.state)) throw new Problem(409, '実行中はモデルを変更できません。');
      const found = models.find(m => m.provider === data.provider && m.id === data.model);
      if (!found) throw new Problem(400, '指定されたモデルは利用できません。');
      nextProvider = found.provider;
      nextModel = found.id;
    }
    const nextPinned = typeof data.pinned === 'boolean' ? Number(data.pinned) : Number(Boolean(session.pinned));
    const nextWebSearch = typeof data.webSearch === 'boolean' ? Number(data.webSearch) : Number(Boolean(session.web_search));
    const nextSystemPrompt = typeof data.systemPrompt === 'string' && data.systemPrompt.length <= 4000 && !data.systemPrompt.includes('\0')
      ? data.systemPrompt.trim()
      : (session.system_prompt ?? '');
    if ((nextWebSearch !== Number(Boolean(session.web_search)) || nextSystemPrompt !== (session.system_prompt ?? '')) &&
        activeStates.has(session.state)) {
      throw new Problem(409, '実行中は Web 検索やシステムプロンプトを変更できません。');
    }
    const manualTitleChanged = title !== session.title;
    store.run(
      'UPDATE sessions SET title=?,archived=?,provider=?,model=?,auto_title=?,pinned=?,web_search=?,system_prompt=?,updated=? WHERE id=?',
      title, Number(data.archived), nextProvider, nextModel, manualTitleChanged ? 0 : (session.auto_title ?? 0),
      nextPinned, nextWebSearch, nextSystemPrompt, stamp(), session.id,
    );
    store.notifySession(session.id);
    return { target: session.id, delivery: 'accepted' };
  };

  const { request, ...payload } = data;
  send(res, 202, store.request(device, request, `session.${action}`, { session: session.id, ...payload }, apply));
  return true;
}

export async function handleSessionGet(ctx) {
  const { req, res, path, url, store, device, key, runtime, state } = ctx;
  const match = path.match(SESSION_GET_RE);
  if (!match) return false;
  const session = store.session(device, match[1]);

  if (match[2] === 'review') {
    if (state.reviews.has(device.id) || state.reviews.size >= 4) throw new Problem(429, '別の差分を読み込み中です。');
    state.reviews.add(device.id);
    try {
      const report = await review(session.path);
      const access = store.authenticate(key);
      if (!access) throw new Problem(401, '端末の登録が失効しています。');
      store.session(access, session.id);
      send(res, 200, report);
      return true;
    } finally {
      state.reviews.delete(device.id);
    }
  }

  const before = parseCursor(url, 'before');
  const after = parseCursor(url, 'after');
  let events = store.events(session.id, before, after);
  if (after !== null && before === null && !events.events.length && url.searchParams.has('wait')) {
    if (state.polls >= 40) throw new Problem(429, '接続数が上限に達しました。');
    state.polls++;
    const abortCtrl = new AbortController();
    const onClose = () => abortCtrl.abort();
    req.once('close', onClose);
    res.once('close', onClose);
    try {
      const deadline = Date.now() + LONG_POLL_TIMEOUT_MS;
      while (!res.destroyed && !abortCtrl.signal.aborted && !events.events.length) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        const woke = await store.waitForSession(session.id, remaining, abortCtrl.signal);
        if (res.destroyed || abortCtrl.signal.aborted) break;
        const fresh = store.authenticate(key);
        if (!fresh) throw new Problem(401, '端末の登録が失効しています。');
        store.session(fresh, session.id);
        events = store.events(session.id, null, after);
        if (!woke) break;
      }
    } finally {
      req.removeListener('close', onClose);
      res.removeListener('close', onClose);
      state.polls--;
    }
  }
  send(res, 200, { ...events, session: runtime.summary(store.session(device, session.id)) });
  return true;
}
