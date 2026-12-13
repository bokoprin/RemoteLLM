import { createServer } from 'node:http';
import { isIP } from 'node:net';
import { Problem } from './store.mjs';
import { createRateLimiter, parseCredential, readJsonBody, send } from './http.mjs';
import { loadStaticAssets } from './static.mjs';
import { listModels } from './pi.mjs';
import { Runtime } from './runtime.mjs';
import { Push } from './push.mjs';
import { Power } from './power.mjs';
import { handleInternalRoutes } from './routes/internal.mjs';
import { handleAuthGetRoutes, handlePairRoute, handleSignoutRoute } from './routes/auth.mjs';
import { handleDevPowerPost, handleWakePost } from './routes/power.mjs';
import { handleProjectGet, handleProjectPost } from './routes/projects.mjs';
import { handleHomeRoute, handleSessionGet, handleSessionPost } from './routes/sessions.mjs';

const INSTRUCTION_PATH_RE = /^\/api\/session\/[a-f0-9-]{36}\/instruction$/i;

function isPrivateIpv4(host) {
  if (isIP(host) !== 4) return false;
  const [a, b] = host.split('.').map(Number);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isAllowedLanHost(host, expectedPort) {
  if (typeof host !== 'string') return false;
  const idx = host.lastIndexOf(':');
  if (idx <= 0) return false;
  const hostname = host.slice(0, idx);
  const port = Number(host.slice(idx + 1));
  if (!Number.isInteger(port) || port !== expectedPort || String(port) !== host.slice(idx + 1)) return false;
  if (isPrivateIpv4(hostname)) return true;
  if (!hostname.endsWith('.local')) return false;
  const label = hostname.slice(0, -'.local'.length);
  return label.length >= 1 && label.length <= 63 && /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label);
}

export function createApp(config, store, options = {}) {
  const wake = config.role === 'wake';
  const creationRoot = device =>
    device?.scopes.control && device.scopes.projects === '*' ? config.remoteProjectRoot ?? null : null;
  const push = wake ? null : new Push(store, config);
  const power = config.gpu ? new Power(store, config.gpu, options) : null;

  let cachedModels = null;
  let modelsPromise = null;
  async function getModels() {
    if (wake) return [];
    if (cachedModels) return cachedModels;
    modelsPromise ??= listModels(config.pi).then(list => {
      cachedModels = list;
      modelsPromise = null;
      return list;
    });
    return modelsPromise;
  }

  const resolveModel = (provider, modelId) =>
    cachedModels?.find(m => m.provider === provider && m.id === modelId) ?? null;

  const runtime = wake
    ? null
    : new Runtime(store, config, (session, status) => push.notify(session, status), options.launch, resolveModel);

  const staticAssets = loadStaticAssets();
  const expected = new Map(
    [config.localOrigin, config.publicOrigin].filter(Boolean).map(value => [new URL(value).host, value]),
  );
  const allowPair = createRateLimiter(20, 60_000);
  const state = { polls: 0, reviews: new Set() };

  async function route(req, res) {
    const host = req.headers.host;
    let origin = expected.get(host);
    let isLan = false;
    if (!origin && config.lanAccess && isAllowedLanHost(host, config.port)) {
      origin = `http://${host}`;
      isLan = true;
    }
    if (!origin || !req.url?.startsWith('/') || req.url.startsWith('//') || req.url.includes('\\')) {
      throw new Problem(403, '接続先が許可されていません。');
    }
    if (req.headers['tailscale-funnel-request'] ||
        (origin === config.publicOrigin && (req.headers['x-forwarded-proto'] !== 'https' || req.headers['x-forwarded-host'] !== host))) {
      throw new Problem(403, '許可された tailnet の HTTPS 経路から接続してください。');
    }
    if (isLan && (req.headers['tailscale-user-login'] || req.headers['x-forwarded-host'] ||
        req.headers['x-forwarded-proto'] || req.headers['x-forwarded-for'] || req.headers.forwarded)) {
      throw new Problem(403, '宅内 LAN からの直接接続のみ許可されています。');
    }
    if (origin === config.publicOrigin) res.setHeader('Strict-Transport-Security', 'max-age=86400');
    if (req.method !== 'GET' && req.method !== 'POST') throw new Problem(405, 'HTTP メソッドに対応していません。');
    if (req.method === 'POST' && req.headers.origin !== origin) throw new Problem(403, '同一オリジンから操作してください。');

    const url = new URL(req.url, origin);
    if (url.origin !== origin) throw new Problem(403, 'オリジンが一致しません。');
    const path = url.pathname;
    const local = origin === config.localOrigin && !req.headers['tailscale-user-login'] && !req.headers['x-forwarded-host'] &&
      !req.headers['x-forwarded-proto'] && !req.headers['x-forwarded-for'] && !req.headers.forwarded;

    const ctx = {
      req, res, url, path, origin, local, wake, config, store, options,
      power, runtime, push, getModels, creationRoot, allowPair, state,
      key: null, device: null,
    };

    if (await handleInternalRoutes(ctx)) return;
    if (req.method === 'GET' && staticAssets.serve(req, res, path)) return;
    if (await handlePairRoute(ctx)) return;

    const key = parseCredential(req);
    const device = store.authenticate(key);
    if (!device) throw new Problem(401, '端末を登録してください。');
    ctx.key = key;
    ctx.device = device;

    if (handleSignoutRoute(ctx)) return;
    if (await handleHomeRoute(ctx)) return;
    if (req.method === 'GET' && handleAuthGetRoutes(ctx)) return;
    if (req.method === 'GET' && !wake && await handleProjectGet(ctx)) return;

    if (req.method === 'POST') {
      const data = await readJsonBody(req, INSTRUCTION_PATH_RE.test(path) ? 12_000_000 : 256_000);
      const freshDevice = store.authenticate(key);
      if (!freshDevice) throw new Problem(401, '端末の登録が失効しています。');
      ctx.device = freshDevice;

      if (wake) { handleWakePost(ctx, data); return; }
      if (path === '/api/push') { send(res, 200, push.subscribe(freshDevice, data.subscription)); return; }
      if (!freshDevice.scopes.control) throw new Problem(403, '実行操作の権限がありません。');

      if (handleDevPowerPost(ctx, data)) return;
      if (await handleProjectPost(ctx, data)) return;
      if (await handleSessionPost(ctx, data)) return;
      throw new Problem(404, '操作が見つかりません。');
    }

    if (wake) throw new Problem(404, '操作が見つかりません。');
    if (await handleSessionGet(ctx)) return;
    throw new Problem(404, '操作が見つかりません。');
  }

  const server = createServer({ requestTimeout: 15_000, headersTimeout: 8000, maxHeaderSize: 12_000 }, (req, res) => {
    void route(req, res).catch(error => {
      if (!(error instanceof Problem)) console.error('内部エラー', error.code ?? error.name);
      send(res, error.status ?? 500, { error: error.status ? error.message : '実行管理で内部エラーが発生しました。' });
    });
  });
  return { server, runtime, power };
}
