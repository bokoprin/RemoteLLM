import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer as reservePort } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createApp } from '../src/server.mjs';
import { Store } from '../src/store.mjs';

async function freePort() {
  const server = reservePort();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('静的アセットは Brotli/Gzip 圧縮、ETag 304、immutable キャッシュを返す', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'remotellm-opt-'));
  const port = await freePort();
  const localOrigin = `http://127.0.0.1:${port}`;
  const store = new Store(join(dir, 'state'));
  const app = createApp({
    role: 'dev', localOrigin, maxConcurrent: 2, data: join(dir, 'state'),
    pi: { version: '1.7.0', mode: 'native', provider: 'local', model: 'm', baseUrl: 'http://127.0.0.1:10001/v1' },
  }, store);
  await new Promise(resolve => app.server.listen(port, '127.0.0.1', resolve));
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const indexRes = await fetch(localOrigin + '/', { headers: { 'Accept-Encoding': 'br, gzip' } });
  assert.equal(indexRes.status, 200);
  const etag = indexRes.headers.get('etag');
  assert.ok(etag);
  assert.equal(indexRes.headers.get('cache-control'), 'no-cache');
  const html = await indexRes.text();

  const index304 = await fetch(localOrigin + '/', { headers: { 'If-None-Match': etag } });
  assert.equal(index304.status, 304);

  const assetMatch = html.match(/\/assets\/[^"']+\.js/);
  assert.ok(assetMatch);
  const assetRes = await fetch(localOrigin + assetMatch[0], { headers: { 'Accept-Encoding': 'br' } });
  assert.equal(assetRes.status, 200);
  assert.equal(assetRes.headers.get('content-encoding'), 'br');
  assert.equal(assetRes.headers.get('cache-control'), 'public, max-age=31536000, immutable');
  const assetEtag = assetRes.headers.get('etag');
  assert.ok(assetEtag);

  const asset304 = await fetch(localOrigin + assetMatch[0], { headers: { 'If-None-Match': assetEtag } });
  assert.equal(asset304.status, 304);
});

test('/api/home は未変更時に 304 を返し、状態更新後に 200 で新しい ETag を返す', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'remotellm-home-'));
  const port = await freePort();
  const localOrigin = `http://127.0.0.1:${port}`;
  const store = new Store(join(dir, 'state'));
  const app = createApp({
    role: 'dev', localOrigin, maxConcurrent: 2, data: join(dir, 'state'),
    pi: { version: '1.7.0', mode: 'native', provider: 'local', model: 'm', baseUrl: 'http://127.0.0.1:10001/v1' },
  }, store);
  await new Promise(resolve => app.server.listen(port, '127.0.0.1', resolve));
  t.after(async () => {
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const { code } = store.issue('PC', { manage: true, control: true, projects: '*' });
  const pairRes = await fetch(localOrigin + '/api/pair', {
    method: 'POST',
    headers: { Origin: localOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  assert.equal(pairRes.status, 200);
  const cookie = pairRes.headers.get('set-cookie').split(';')[0];

  const first = await fetch(localOrigin + '/api/home', { headers: { Cookie: cookie } });
  assert.equal(first.status, 200);
  const etag1 = first.headers.get('etag');
  assert.ok(etag1);
  await first.json();

  const second = await fetch(localOrigin + '/api/home', { headers: { Cookie: cookie, 'If-None-Match': etag1 } });
  assert.equal(second.status, 304);

  const createRes = await fetch(localOrigin + '/api/session', {
    method: 'POST',
    headers: { Origin: localOrigin, 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ kind: 'chat', title: 'ETag Test', request: randomUUID() }),
  });
  assert.equal(createRes.status, 201);

  const third = await fetch(localOrigin + '/api/home', { headers: { Cookie: cookie, 'If-None-Match': etag1 } });
  assert.equal(third.status, 200);
  const etag2 = third.headers.get('etag');
  assert.ok(etag2 && etag2 !== etag1);
  const body = await third.json();
  assert.equal(body.sessions.length, 1);
});

test('Store.events は 40/41 件境界で older/more フラグを正確に返す', t => {
  const dir = mkdtempSync(join(tmpdir(), 'remotellm-page-'));
  const store = new Store(dir);
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const sid = randomUUID();
  store.run(
    "INSERT INTO sessions(id,project,title,state,updated,kind) VALUES (?,'','T','idle','2026-01-01T00:00:00.000Z','chat')",
    sid,
  );
  for (let i = 1; i <= 40; i++) store.event(sid, 'notice', { text: `m${i}` });

  const exact40 = store.events(sid, null, null);
  assert.equal(exact40.events.length, 40);
  assert.equal(exact40.older, false);
  assert.equal(exact40.more, false);

  store.event(sid, 'notice', { text: 'm41' });
  const latest = store.events(sid, null, null);
  assert.equal(latest.events.length, 40);
  assert.equal(latest.older, true);
  assert.equal(latest.more, false);

  const olderPage = store.events(sid, latest.events[0].seq, null);
  assert.equal(olderPage.events.length, 1);
  assert.equal(olderPage.older, false);
  assert.equal(olderPage.more, true);

  const forwardPage = store.events(sid, null, 0);
  assert.equal(forwardPage.events.length, 40);
  assert.equal(forwardPage.older, false);
  assert.equal(forwardPage.more, true);
});
