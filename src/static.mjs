import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { SECURITY_HEADERS } from './http.mjs';

const PUBLIC_ASSETS = {
  '/sw.js': ['sw.js', 'text/javascript; charset=utf-8'],
  '/app.webmanifest': ['app.webmanifest', 'application/manifest+json'],
  '/icon-192.png': ['icon-192.png', 'image/png'],
  '/icon-512.png': ['icon-512.png', 'image/png'],
};

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
};

const COMPRESSIBLE = /^(?:text\/|application\/(?:json|manifest\+json)|image\/svg\+xml)/;
const MIN_COMPRESS_BYTES = 512;

function buildAssetEntry(raw, contentType, immutable) {
  const etag = `"${createHash('sha256').update(raw).digest('base64url').slice(0, 16)}"`;
  const cacheControl = immutable ? 'public, max-age=31536000, immutable' : 'no-cache';
  const compressible = COMPRESSIBLE.test(contentType) && raw.length >= MIN_COMPRESS_BYTES;

  let br = null;
  let gzip = null;
  if (compressible) {
    const brBuf = brotliCompressSync(raw, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 },
    });
    if (brBuf.length < raw.length) br = brBuf;
    const gzBuf = gzipSync(raw, { level: 9 });
    if (gzBuf.length < raw.length) gzip = gzBuf;
  }

  return { raw, br, gzip, contentType, etag, cacheControl, compressible };
}

export function loadStaticAssets() {
  const files = new Map();
  for (const [route, [file, type]] of Object.entries(PUBLIC_ASSETS)) {
    const raw = readFileSync(new URL('../public/' + file, import.meta.url));
    files.set(route, buildAssetEntry(raw, type, false));
  }
  const webRoot = new URL('../dist/web/', import.meta.url);
  files.set('/', buildAssetEntry(readFileSync(new URL('index.html', webRoot)), 'text/html; charset=utf-8', false));

  const assetsDir = new URL('assets/', webRoot);
  if (existsSync(assetsDir)) {
    for (const file of readdirSync(assetsDir)) {
      const type = MIME_TYPES[extname(file).toLowerCase()];
      if (type) {
        files.set('/assets/' + file, buildAssetEntry(readFileSync(new URL(file, assetsDir)), type, true));
      }
    }
  }

  return {
    has(path) { return files.has(path); },
    serve(req, res, path) {
      const entry = files.get(path);
      if (!entry) return false;
      if (req.headers['if-none-match'] === entry.etag) {
        res.writeHead(304, {
          ...SECURITY_HEADERS,
          'Cache-Control': entry.cacheControl,
          ETag: entry.etag,
          ...(entry.compressible ? { Vary: 'Accept-Encoding' } : {}),
        });
        res.end();
        return true;
      }

      const accept = String(req.headers['accept-encoding'] ?? '');
      let body = entry.raw;
      let encoding = null;
      if (entry.br && /\bbr\b/.test(accept)) {
        body = entry.br;
        encoding = 'br';
      } else if (entry.gzip && /\bgzip\b/.test(accept)) {
        body = entry.gzip;
        encoding = 'gzip';
      }

      const responseHeaders = {
        ...SECURITY_HEADERS,
        'Content-Type': entry.contentType,
        'Content-Length': body.length,
        'Cache-Control': entry.cacheControl,
        ETag: entry.etag,
      };
      if (entry.compressible) responseHeaders.Vary = 'Accept-Encoding';
      if (encoding) responseHeaders['Content-Encoding'] = encoding;

      res.writeHead(200, responseHeaders);
      res.end(body);
      return true;
    },
  };
}
