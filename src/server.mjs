import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { extname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { activeStates, hash, idPattern, Problem, stamp, token } from './store.mjs';
import { checkLease, listModels } from './pi.mjs';
import { Runtime } from './runtime.mjs';
import { canonical, createProjectDirectory, ensureDirectory, listProjectFiles, listProjectFolders, projectFolderName, readProjectFile, registerProject, remoteProjectDirectory, removeProject, review, safeDirectory, treeRoot } from './projects.mjs';
import { Push } from './push.mjs';
import { Power } from './power.mjs';
import { launcherCodePattern, launchSignature, matchingSignature } from './launcher-auth.mjs';

const DEFAULT_PRESETS = [
  { id: 'default', name: '標準', prompt: '' },
  { id: 'concise', name: '簡潔・箇条書き', prompt: '結論を先に述べ、要点を箇条書きで簡潔に整理して回答してください。' },
  { id: 'research', name: '調査・比較', prompt: '複数の選択肢や根拠を比較し、メリット・デメリットを表形式で整理してください。' },
  { id: 'translate', name: '文章推敲・翻訳', prompt: '自然な日本語または英語に推敲・翻訳し、必要に応じてトーンの調整案も提示してください。' },
];

const secret = 'remotellm_device';
const publicAssets = {
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/app.webmanifest': ['app.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
};
const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'X-Frame-Options': 'DENY',
};

function send(res, status, body, extra = {}) {
  if (!res.destroyed && !res.writableEnded) {
    res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8', ...extra });
    res.end(JSON.stringify(body));
  }
}

async function body(req, limit = 256_000) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Problem(415, 'JSON を送信してください。');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new Problem(413, '要求が大きすぎます。');
    }
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch { throw new Problem(400, 'JSON が無効です。'); }
}

function credential(req) {
  return (req.headers.cookie ?? '').split(';').map(part => part.trim()).find(part => part.startsWith(secret + '='))?.slice(secret.length + 1);
}

function cleanText(value, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) throw new Problem(400, '入力文字数または内容が無効です。');
  return value.trim();
}

function cursor(url, name) {
  const value = url.searchParams.get(name);
  if (value === null) return null;
  const number = Number(value);
  if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(number)) throw new Problem(400, '履歴カーソルが無効です。');
  return number;
}

export function createApp(config, store, options = {}) {
  const wake = config.role === 'wake';
  const creationRoot = device => device?.scopes.control && device.scopes.projects === '*' ? config.remoteProjectRoot ?? null : null;
  const push = wake ? null : new Push(store, config);
  const power = config.gpu ? new Power(store, config.gpu, options) : null;
  let cachedModels = null;
  async function getModels() {
    if (wake) return [];
    if (!cachedModels) cachedModels = await listModels(config.pi);
    return cachedModels;
  }
  const resolveModel = (provider, modelId) =>
    cachedModels?.find(m => m.provider === provider && m.id === modelId) ?? null;
  const runtime = wake ? null : new Runtime(store, config, (session, status) => push.notify(session, status), options.launch, resolveModel);
  const staticFiles = new Map(Object.entries(publicAssets).map(([route, [file, type]]) =>
    [route, [readFileSync(new URL('../public/' + file, import.meta.url)), type]]));
  const webRoot = new URL('../dist/web/', import.meta.url);
  staticFiles.set('/', [readFileSync(new URL('index.html', webRoot)), 'text/html; charset=utf-8']);
  const assetsDir = new URL('assets/', webRoot);
  if (existsSync(assetsDir)) {
    for (const file of readdirSync(assetsDir)) {
      const type = mimeTypes[extname(file).toLowerCase()];
      if (type) staticFiles.set('/assets/' + file, [readFileSync(new URL(file, assetsDir)), type]);
    }
  }
  const expected = new Map([config.localOrigin, config.publicOrigin].filter(Boolean).map(value => [new URL(value).host, value]));
  let pairWindow = Date.now();
  let pairAttempts = 0;
  let polls = 0;
  const reviews = new Set();

  async function route(req, res) {
    const origin = expected.get(req.headers.host);
    if (!origin || !req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) throw new Problem(403, '接続先が許可されていません。');
    if (req.headers['tailscale-funnel-request'] ||
        (origin === config.publicOrigin && (req.headers['x-forwarded-proto'] !== 'https' || req.headers['x-forwarded-host'] !== req.headers.host))) {
      throw new Problem(403, '許可された tailnet の HTTPS 経路から接続してください。');
    }
    if (origin === config.publicOrigin) res.setHeader('Strict-Transport-Security', 'max-age=86400');
    if (!['GET', 'POST'].includes(req.method)) throw new Problem(405, 'HTTP メソッドに対応していません。');
    if (req.method === 'POST' && req.headers.origin !== origin) throw new Problem(403, '同一オリジンから操作してください。');
    const url = new URL(req.url, origin);
    if (url.origin !== origin) throw new Problem(403, 'オリジンが一致しません。');
    const path = url.pathname;
    const local = origin === config.localOrigin && !req.headers['tailscale-user-login'] && !req.headers['x-forwarded-host'] &&
      !req.headers['x-forwarded-proto'] && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
    if (req.method === 'POST' && path === '/internal/launch') {
      if (!local || wake || !options.stopSecret) throw new Problem(404, '操作が見つかりません。');
      const { nonce } = await body(req);
      if (typeof nonce !== 'string' || !launcherCodePattern.test(nonce) ||
          !matchingSignature(req.headers['x-remotellm-launch'], launchSignature(options.stopSecret, 'request', nonce))) {
        throw new Problem(404, '操作が見つかりません。');
      }
      const code = store.issueLauncher();
      return send(res, 200, { code, signature: launchSignature(options.stopSecret, 'response', nonce, code) });
    }
    if (req.method === 'POST' && path === '/internal/stop') {
      if (!local || !options.stopSecret || !timingSafeEqual(Buffer.from(hash(req.headers.authorization ?? '')),
        Buffer.from(hash('Bearer ' + options.stopSecret)))) throw new Problem(404, '操作が見つかりません。');
      send(res, 202, { stopping: true });
      setImmediate(options.stop);
      return;
    }
    if (req.method === 'GET' && staticFiles.has(path)) {
      const [content, type] = staticFiles.get(path);
      res.writeHead(200, { ...headers, 'Content-Type': type });
      res.end(content);
      return;
    }
    if (req.method === 'POST' && path === '/api/pair') {
      if (Date.now() - pairWindow > 60_000) { pairWindow = Date.now(); pairAttempts = 0; }
      if (++pairAttempts > 20) throw new Problem(429, 'しばらくしてから登録し直してください。');
      const { code } = await body(req);
      if (typeof code !== 'string' || !/^[\w-]{43}$/.test(code)) throw new Problem(401, '登録コードが無効です。');
      const key = token();
      store.redeem(code, key, local);
      return send(res, 200, { paired: true }, { 'Set-Cookie':
        `${secret}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${origin.startsWith('https:') ? '; Secure' : ''}` });
    }
    const key = credential(req);
    let device = store.authenticate(key);
    if (!device) throw new Problem(401, '端末を登録してください。');
    if (req.method === 'POST' && path === '/api/signout') {
      store.run('UPDATE devices SET revoked=1,credential=NULL,push=NULL WHERE id=?', device.id);
      store.audit(device.id, 'device.revoke', device.id, null, 'signed_out');
      return send(res, 200, { signedOut: true }, { 'Set-Cookie': `${secret}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${origin.startsWith('https:') ? '; Secure' : ''}` });
    }
    if (req.method === 'GET' && path === '/api/home') {
      const value = { role: config.role, host: hostname(), device: device.name, wakeOrigin: config.wakeOrigin, devOrigin: config.devOrigin };
      if (wake) {
        if (!device.scopes.wake) throw new Problem(403, '電源操作の権限がありません。');
        return send(res, 200, { ...value, power: power.status() });
      }
      const projects = store.all('SELECT id,name,path FROM projects WHERE removed=0 ORDER BY name,id').filter(project => store.visible(device, project.id));
      const sessions = store.all(`SELECT s.*,p.path FROM sessions s LEFT JOIN projects p ON p.id=s.project
        WHERE (s.kind='chat' OR (p.id IS NOT NULL AND p.removed=0))
        ORDER BY s.pinned DESC,s.updated DESC,s.id`)
        .filter(session => session.kind === 'chat' || store.visible(device, session.project));
      const models = (await getModels()).map(({ provider, id, name, supportsImage }) => ({ provider, id, name, supportsImage }));
      const presets = store.setting('presets', DEFAULT_PRESETS);
      return send(res, 200, { ...value, projects, sessions: sessions.map(session => runtime.summary(session)), models, presets,
        power: power ? power.status() : null,
        gpuCanShutdown: Boolean(power?.canShutdown()),
        projectCreationRoot: creationRoot(device),
        control: Boolean(device.scopes.control), manage: Boolean(device.scopes.manage && local), push: push.status(device) });
    }
    if (req.method === 'GET' && !wake && path === '/api/project/folders') {
      const configuredRoot = creationRoot(device);
      if (!configuredRoot) throw new Problem(403, 'この端末にはプロジェクトフォルダを閲覧する権限がありません。');
      const result = await listProjectFolders(store, configuredRoot, url.searchParams.get('folder') ?? '');
      device = store.authenticate(key);
      if (!device) throw new Problem(401, '端末の登録が失効しています。');
      if (!creationRoot(device)) throw new Problem(403, 'この端末にはプロジェクトフォルダを閲覧する権限がありません。');
      return send(res, 200, result);
    }
    if (req.method === 'GET' && path.startsWith('/api/request/')) {
      const id = path.slice('/api/request/'.length);
      const row = idPattern.test(id) && store.get('SELECT result FROM requests WHERE id=? AND device=?', id, device.id);
      if (!row) throw new Problem(404, 'この端末の要求記録はありません。');
      return send(res, 200, JSON.parse(row.result));
    }
    if (req.method === 'POST') {
      const instructionMatch = path.match(/^\/api\/session\/([a-f0-9-]{36})\/instruction$/i);
      const data = await body(req, instructionMatch ? 12_000_000 : 256_000);
      device = store.authenticate(key);
      if (!device) throw new Problem(401, '端末の登録が失効しています。');
      if (wake) {
        if (path !== '/api/power/start') throw new Problem(404, '操作が見つかりません。');
        if (!device.scopes.wake) throw new Problem(403, '電源操作の権限がありません。');
        if (data.confirm !== true) throw new Problem(400, 'GPU 起動の確認が必要です。');
        return send(res, 202, store.request(device, data.request, 'power.start', { confirm: true },
          () => power.start(device, data.request)));
      }
      if (path === '/api/push') return send(res, 200, push.subscribe(device, data.subscription));
      if (!device.scopes.control) throw new Problem(403, '実行操作の権限がありません。');
      if (path === '/api/power/start' || path === '/api/power/stop' || path === '/api/power/refresh') {
        if (!power) throw new Problem(404, 'GPU 電源設定がありません。');
        if (path.endsWith('/refresh')) return send(res, 200, { power: power.refresh() });
        if (data.confirm !== true) throw new Problem(400, 'GPU 電源操作の確認が必要です。');
        if (path.endsWith('/start')) {
          return send(res, 202, store.request(device, data.request, 'power.start', { confirm: true },
            () => power.start(device, data.request)));
        }
        return send(res, 202, store.request(device, data.request, 'power.stop', { confirm: true },
          () => power.stop(device, data.request)));
      }
      if (path === '/api/project/create' || path === '/api/project/register-folder') {
        const configuredRoot = creationRoot(device);
        if (!configuredRoot) throw new Problem(403, 'この端末にはプロジェクトを登録する権限がありません。');
        const create = path.endsWith('/create');
        const relative = data.folder === undefined ? '' : data.folder;
        const name = create ? projectFolderName(data.name) : '';
        const { folder } = remoteProjectDirectory(configuredRoot, relative);
        if (!create && !relative) throw new Problem(400, '登録するサブフォルダを指定してください。');
        const worktree = await treeRoot(folder);
        if (create && worktree) throw new Problem(409, '新規プロジェクトは Git 作業ツリーの外に作成してください。');
        if (worktree && canonical(worktree) !== canonical(folder)) {
          throw new Problem(409, 'Git 作業ツリーはルートフォルダを登録してください。');
        }
        device = store.authenticate(key);
        if (!device) throw new Problem(401, '端末の登録が失効しています。');
        if (!creationRoot(device)) throw new Problem(403, 'この端末にはプロジェクトを登録する権限がありません。');
        const current = remoteProjectDirectory(configuredRoot, relative);
        if (canonical(current.folder) !== canonical(folder)) throw new Problem(409, 'フォルダの場所が変わりました。');
        const payload = create ? (relative ? { folder: relative, name } : { name }) : { folder: relative };
        let created;
        let result;
        try {
          result = store.request(device, data.request, create ? 'project.create' : 'project.register-folder', payload, () => {
            if (create) created = createProjectDirectory(folder, name);
            const projectFolder = created ? safeDirectory(created) : folder;
            return { target: registerProject(store, projectFolder, worktree ?? projectFolder, name), delivery: 'accepted' };
          });
        } catch (error) {
          if (created) {
            try { rmdirSync(safeDirectory(created)); } catch { /* Preserve a directory that is no longer empty. */ }
          }
          throw error;
        }
        return send(res, 201, result);
      }
      if (path === '/api/project/register' || path === '/api/project/remove') {
        if (!local || !device.scopes.manage) throw new Problem(403, 'プロジェクト管理は PC のローカル画面から操作してください。');
        if (path.endsWith('/remove')) {
          if (data.confirm !== true || !idPattern.test(data.project ?? '')) throw new Problem(400, '登録解除の確認が必要です。');
          return send(res, 200, store.request(device, data.request, 'project.remove', { project: data.project }, () => {
            removeProject(store, data.project);
            return { target: data.project, delivery: 'accepted' };
          }));
        }
        const rawPath = cleanText(data.path, 1024);
        const folder = data.create === true ? ensureDirectory(rawPath) : safeDirectory(rawPath);
        const root = (await treeRoot(folder)) ?? folder;
        device = store.authenticate(key);
        if (!device) throw new Problem(401, '端末の登録が失効しています。');
        const name = data.name ? cleanText(data.name, 120) : '';
        return send(res, 201, store.request(device, data.request, 'project.register', { folder, name }, () => ({
          target: registerProject(store, folder, root, name), delivery: 'accepted',
        })));
      }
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
        return send(res, 200, store.request(device, data.request, 'presets.save', { presets: cleaned }, () => {
          store.save('presets', cleaned);
          return { delivery: 'accepted' };
        }));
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
        return send(res, 201, store.request(device, data.request, 'session.create',
          { kind, project: projectId, title, provider: chosenProvider, model: chosenModel, autoTitle, pinned, webSearch, systemPrompt }, () => {
            const id = randomUUID();
            store.run(
              'INSERT INTO sessions(id,project,title,state,updated,provider,model,auto_title,kind,pinned,web_search,system_prompt) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
              id, projectId, title, 'idle', stamp(), chosenProvider, chosenModel, autoTitle, kind, pinned, webSearch, systemPrompt,
            );
            return { target: id, delivery: 'accepted' };
          }));
      }
      const match = path.match(/^\/api\/session\/([a-f0-9-]{36})\/(instruction|stop|answer|metadata|compact|delete|recover)$/i);
      if (!match) throw new Problem(404, '操作が見つかりません。');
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
        return send(res, 200, store.request(device, data.request, 'session.recover', { session: session.id }, () => {
          store.run('UPDATE sessions SET unresolved=0,updated=? WHERE id=?', stamp(), session.id);
          store.event(session.id, 'notice', { text: '残存プロセスがないことを確認し、ロックを解除しました。' });
          return { target: session.id, delivery: 'accepted' };
        }));
      }
      const models = action === 'metadata' ? await getModels() : null;
      const apply = () => {
        if (action === 'instruction') {
          const allowedImages = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
          const rawImages = Array.isArray(data.images) ? data.images : [];
          if (rawImages.length > 4) throw new Problem(400, '画像は一度に 4 枚まで添付できます。');
          const images = rawImages.map(img => {
            if (!img || typeof img.mimeType !== 'string' || !allowedImages.has(img.mimeType) ||
                typeof img.data !== 'string' || !img.data.length || img.data.length > 8_500_000 ||
                !/^[A-Za-z0-9+/=]+$/.test(img.data)) {
              throw new Problem(400, '添付画像の形式またはサイズが無効です。');
            }
            return { type: 'image', data: img.data, mimeType: img.mimeType };
          });
          const rawText = typeof data.text === 'string' && data.text.trim() ? data.text : (images.length ? '添付画像を確認してください。' : '');
          const text = cleanText(rawText, 32_000);
          if (!['start', 'steer', 'follow_up'].includes(data.mode) || /^\/\w/m.test(text)) {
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
        return { target: session.id, delivery: 'accepted' };
      };
      const { request, ...payload } = data;
      return send(res, 202, store.request(device, request, `session.${action}`, { session: session.id, ...payload }, apply));
    }
    if (wake) throw new Problem(404, '操作が見つかりません。');
    const projMatch = path.match(/^\/api\/project\/([a-f0-9-]{36})\/(files|file)$/i);
    if (projMatch) {
      const proj = store.get('SELECT id,path FROM projects WHERE id=? AND removed=0', projMatch[1]);
      if (!proj || !store.visible(device, proj.id)) throw new Problem(404, 'プロジェクトが見つかりません。');
      const rel = url.searchParams.get('path') ?? '';
      if (projMatch[2] === 'files') return send(res, 200, listProjectFiles(proj.path, rel));
      return send(res, 200, await readProjectFile(proj.path, rel));
    }
    const match = path.match(/^\/api\/session\/([a-f0-9-]{36})\/(history|review)$/i);
    if (!match) throw new Problem(404, '操作が見つかりません。');
    const session = store.session(device, match[1]);
    if (match[2] === 'review') {
      if (reviews.has(device.id) || reviews.size >= 4) throw new Problem(429, '別の差分を読み込み中です。');
      reviews.add(device.id);
      try {
        const report = await review(session.path);
        const access = store.authenticate(key);
        if (!access) throw new Problem(401, '端末の登録が失効しています。');
        store.session(access, session.id);
        return send(res, 200, report);
      } finally { reviews.delete(device.id); }
    }
    const before = cursor(url, 'before');
    const after = cursor(url, 'after');
    let events = store.events(session.id, before, after);
    if (after !== null && before === null && !events.events.length && url.searchParams.has('wait')) {
      if (polls >= 40) throw new Problem(429, '接続数が上限に達しました。');
      polls++;
      try {
        for (let i = 0; i < 60 && !res.destroyed && !events.events.length; i++) {
          await wait(200);
          const fresh = store.authenticate(key);
          if (!fresh) throw new Problem(401, '端末の登録が失効しています。');
          store.session(fresh, session.id);
          events = store.events(session.id, null, after);
        }
      } finally { polls--; }
    }
    return send(res, 200, { ...events, session: runtime.summary(store.session(device, session.id)) });
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 8000, maxHeaderSize: 12_000 }, (req, res) => {
    void route(req, res).catch(error => {
      if (!(error instanceof Problem)) console.error('内部エラー', error.code ?? error.name);
      send(res, error.status ?? 500, { error: error.status ? error.message : '実行管理で内部エラーが発生しました。' });
    });
  });
  return { server, runtime, power };
}
