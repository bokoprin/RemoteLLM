import { idPattern, Problem, token } from '../store.mjs';
import { COOKIE_NAME, readJsonBody, send } from '../http.mjs';

const CODE_RE = /^[\w-]{43}$/;

export async function handlePairRoute(ctx) {
  const { req, res, path, origin, local, store, allowPair } = ctx;
  if (req.method !== 'POST' || path !== '/api/pair') return false;
  if (!allowPair()) throw new Problem(429, 'しばらくしてから登録し直してください。');
  const { code } = await readJsonBody(req);
  if (typeof code !== 'string' || !CODE_RE.test(code)) throw new Problem(401, '登録コードが無効です。');
  const key = token();
  store.redeem(code, key, local);
  send(res, 200, { paired: true }, {
    'Set-Cookie': `${COOKIE_NAME}=${key}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${origin.startsWith('https:') ? '; Secure' : ''}`,
  });
  return true;
}

export function handleAuthGetRoutes(ctx) {
  const { req, res, path, store, device } = ctx;
  if (req.method === 'GET' && path.startsWith('/api/request/')) {
    const id = path.slice('/api/request/'.length);
    const row = idPattern.test(id) && store.get('SELECT result FROM requests WHERE id=? AND device=?', id, device.id);
    if (!row) throw new Problem(404, 'この端末の要求記録はありません。');
    send(res, 200, JSON.parse(row.result));
    return true;
  }
  return false;
}

export function handleSignoutRoute(ctx) {
  const { req, res, path, origin, store, device } = ctx;
  if (req.method !== 'POST' || path !== '/api/signout') return false;
  store.run('UPDATE devices SET revoked=1,credential=NULL,push=NULL WHERE id=?', device.id);
  store.bumpVersion();
  store.notifyAllSessions();
  store.audit(device.id, 'device.revoke', device.id, null, 'signed_out');
  send(res, 200, { signedOut: true }, {
    'Set-Cookie': `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${origin.startsWith('https:') ? '; Secure' : ''}`,
  });
  return true;
}
