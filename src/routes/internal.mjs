import { timingSafeEqual } from 'node:crypto';
import { hash, Problem } from '../store.mjs';
import { readJsonBody, send } from '../http.mjs';
import { launcherCodePattern, launchSignature, matchingSignature } from '../launcher-auth.mjs';

export async function handleInternalRoutes(ctx) {
  const { req, res, path, local, wake, options, store } = ctx;
  if (req.method !== 'POST') return false;

  if (path === '/internal/launch') {
    if (!local || wake || !options.stopSecret) throw new Problem(404, '操作が見つかりません。');
    const { nonce } = await readJsonBody(req);
    if (typeof nonce !== 'string' || !launcherCodePattern.test(nonce) ||
        !matchingSignature(req.headers['x-remotellm-launch'], launchSignature(options.stopSecret, 'request', nonce))) {
      throw new Problem(404, '操作が見つかりません。');
    }
    const code = store.issueLauncher();
    send(res, 200, { code, signature: launchSignature(options.stopSecret, 'response', nonce, code) });
    return true;
  }

  if (path === '/internal/stop') {
    if (!local || !options.stopSecret || !timingSafeEqual(
      Buffer.from(hash(req.headers.authorization ?? '')),
      Buffer.from(hash('Bearer ' + options.stopSecret)),
    )) {
      throw new Problem(404, '操作が見つかりません。');
    }
    send(res, 202, { stopping: true });
    setImmediate(options.stop);
    return true;
  }

  return false;
}
