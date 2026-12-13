import { Problem } from './store.mjs';

export const COOKIE_NAME = 'remotellm_device';

export const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; manifest-src 'self'; worker-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'X-Frame-Options': 'DENY',
});

export function send(res, status, body, extra = undefined) {
  if (res.destroyed || res.writableEnded) return;
  const payload = Buffer.from(JSON.stringify(body));
  const responseHeaders = extra
    ? { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length, ...extra }
    : { ...SECURITY_HEADERS, 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': payload.length };
  res.writeHead(status, responseHeaders);
  res.end(payload);
}

export function sendNotModified(res, etag, cacheControl = 'no-cache') {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(304, { ...SECURITY_HEADERS, 'Cache-Control': cacheControl, ETag: etag });
  res.end();
}

export async function readJsonBody(req, limit = 256_000) {
  const ct = req.headers['content-type'];
  if (!ct || ct.split(';', 1)[0].trim() !== 'application/json') {
    throw new Problem(415, 'JSON を送信してください。');
  }
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > limit) {
    req.resume();
    throw new Problem(413, '要求が大きすぎます。');
  }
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
    const raw = chunks.length === 1 ? chunks[0].toString('utf8') : Buffer.concat(chunks, size).toString('utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error();
    return data;
  } catch {
    throw new Problem(400, 'JSON が無効です。');
  }
}

export function parseCredential(req) {
  const cookie = req.headers.cookie;
  if (!cookie) return undefined;
  const prefix = COOKIE_NAME + '=';
  let start = 0;
  while (start < cookie.length) {
    let end = cookie.indexOf(';', start);
    if (end === -1) end = cookie.length;
    while (start < end && cookie.charCodeAt(start) === 32) start++;
    if (cookie.startsWith(prefix, start)) {
      let trimEnd = end;
      while (trimEnd > start && cookie.charCodeAt(trimEnd - 1) === 32) trimEnd--;
      return cookie.slice(start + prefix.length, trimEnd);
    }
    start = end + 1;
  }
  return undefined;
}

export function cleanText(value, limit) {
  if (typeof value !== 'string') throw new Problem(400, '入力文字数または内容が無効です。');
  if (value.length > limit || value.includes('\0')) throw new Problem(400, '入力文字数または内容が無効です。');
  const trimmed = value.trim();
  if (!trimmed) throw new Problem(400, '入力文字数または内容が無効です。');
  return trimmed;
}

export function parseCursor(url, name) {
  const value = url.searchParams.get(name);
  if (value === null) return null;
  const number = Number(value);
  if (!/^\d{1,16}$/.test(value) || !Number.isSafeInteger(number)) {
    throw new Problem(400, '履歴カーソルが無効です。');
  }
  return number;
}

export function createRateLimiter(maxAttempts, windowMs) {
  let windowStart = Date.now();
  let attempts = 0;
  return () => {
    const now = Date.now();
    if (now - windowStart > windowMs) {
      windowStart = now;
      attempts = 0;
    }
    return ++attempts <= maxAttempts;
  };
}
