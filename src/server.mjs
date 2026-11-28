import { randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { setTimeout as wait } from 'node:timers/promises';
import { activeStates, hash, idPattern, Problem, stamp, token } from './store.mjs';
import { Runtime } from './runtime.mjs';
import { ensureDirectory, registerProject, removeProject, review, safeDirectory, treeRoot } from './projects.mjs';
import { Push } from './push.mjs';
import { Power } from './power.mjs';
import { launcherCodePattern, launchSignature, matchingSignature } from './launcher-auth.mjs';

const secret = 'remotellm_device';
const assets = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/app.webmanifest': ['app.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
};

const headers = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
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

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') throw new Problem(415, 'JSON を送信してください。');
  let size = 0;
  const chunks = [];
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 256_000) {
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
  const push = wake ? null : new Push(store, config);
  const power = wake ? new Power(store, config.gpu, options.probe, options.magicPacket) : null;
  const runtime = wake ? null : new Runtime(store, config, (session, status) => push.notify(session, status), options.launch);
  const staticFiles = new Map(Object.entries(assets).map(([route, [file, type]]) =>
    [route, [readFileSync(new URL('../public/' + file, import.meta.url)), type]]));
  staticFiles.set('/marked.js', [readFileSync(new URL('../node_modules/marked/lib/marked.esm.js', import.meta.url)), 'text/javascript; charset=utf-8']);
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
      const sessions = store.all(`SELECT s.*,p.path FROM sessions s JOIN projects p ON p.id=s.project
        WHERE p.removed=0 ORDER BY s.updated DESC,s.id`).filter(session => store.visible(device, session.project));
      return send(res, 200, { ...value, projects, sessions: sessions.map(session => runtime.summary(session)),
        control: Boolean(device.scopes.control), manage: Boolean(device.scopes.manage && local), push: push.status(device) });
    }
    if (req.method === 'GET' && path.startsWith('/api/request/')) {
      const id = path.slice('/api/request/'.length);
      const row = idPattern.test(id) && store.get('SELECT result FROM requests WHERE id=? AND device=?', id, device.id);
      if (!row) throw new Problem(404, 'この端末の要求記録はありません。');
      return send(res, 200, JSON.parse(row.result));
    }
    if (req.method === 'POST') {
      const data = await body(req);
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
      if (path === '/api/session') {
        const project = store.get('SELECT id FROM projects WHERE id=? AND removed=0', String(data.project ?? ''));
        if (!project || !store.visible(device, project.id)) throw new Problem(404, 'プロジェクトが見つかりません。');
        const title = cleanText(data.title, 120);
        return send(res, 201, store.request(device, data.request, 'session.create', { project: project.id, title }, () => {
          const id = randomUUID();
          store.run('INSERT INTO sessions(id,project,title,state,updated) VALUES (?,?,?,?,?)', id, project.id, title, 'idle', stamp());
          return { target: id, delivery: 'accepted' };
        }));
      }
      const match = path.match(/^\/api\/session\/([a-f0-9-]{36})\/(instruction|stop|answer|metadata)$/i);
      if (!match) throw new Problem(404, '操作が見つかりません。');
      const session = store.session(device, match[1]);
      const action = match[2];
      const apply = () => {
        if (action === 'instruction') {
          const text = cleanText(data.text, 32_000);
          if (!['start', 'steer', 'follow_up'].includes(data.mode) || /^\/\w/m.test(text)) {
            throw new Problem(400, '操作モードが無効です。GUI からのスラッシュコマンドは未対応です。');
          }
          if (data.mode === 'start') {
            if ((data.run ?? null) !== session.run) throw new Problem(409, '実行状態が変わりました。最新状態を確認してください。');
            return runtime.start(session, data.request, text);
          }
          return runtime.queuedInstruction(session, data.request, data.run, data.mode, text);
        }
        if (action === 'stop') return runtime.stop(session, data.request, data.run);
        if (action === 'answer') return runtime.answer(session, data.request, data);
        if (typeof data.archived !== 'boolean' || (data.archived && activeStates.has(session.state))) {
          throw new Problem(409, 'アーカイブ操作が無効です。');
        }
        const title = cleanText(data.title, 120);
        store.run('UPDATE sessions SET title=?,archived=?,updated=? WHERE id=?', title, Number(data.archived), stamp(), session.id);
        return { target: session.id, delivery: 'accepted' };
      };
      const { request, ...payload } = data;
      return send(res, 202, store.request(device, request, `session.${action}`, { session: session.id, ...payload }, apply));
    }
    if (wake) throw new Problem(404, '操作が見つかりません。');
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
