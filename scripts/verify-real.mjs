import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { loadConfig } from '../src/config.mjs';
import { verifyPi } from '../src/pi.mjs';
import { safeDirectory, treeRoot, registerProject } from '../src/projects.mjs';
import { createApp } from '../src/server.mjs';
import { Store } from '../src/store.mjs';

const config = loadConfig(process.argv[2] ?? 'config.windows.example.json');
const directory = mkdtempSync(join(tmpdir(), 'remotellm-e2e-'));
const project = join(directory, '日本語 テスト開発');
mkdirSync(project);
const root = safeDirectory(project);
const git = (...args) => execFileSync('git', args, { cwd: root, windowsHide: true, stdio: 'ignore' });
git('init', '-q');
writeFileSync(join(root, 'existing.txt'), 'baseline\n');
git('add', 'existing.txt');
git('-c', 'user.name=RemoteLLM E2E', '-c', 'user.email=e2e@example.invalid', 'commit', '-qm', 'baseline');
writeFileSync(join(root, 'existing.txt'), 'existing edit\n');

const reserve = createServer();
await new Promise(resolve => reserve.listen(0, '127.0.0.1', resolve));
const { port } = reserve.address();
await new Promise(resolve => reserve.close(resolve));
config.localOrigin = 'http://127.0.0.1:' + port;
config.publicOrigin = null;
config.data = join(directory, 'data');
await verifyPi(config.pi);
const store = new Store(config.data);
const id = registerProject(store, root, await treeRoot(root), '実機検証');
const pair = store.issue('実機検証', { projects: [id], control: true });
const { server, runtime } = createApp(config, store);
await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
const headers = { Origin: config.localOrigin, 'Content-Type': 'application/json' };
const events = [];
let session;

async function request(path, body) {
  const response = await fetch(config.localOrigin + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!headers.Cookie && response.headers.has('set-cookie')) headers.Cookie = response.headers.get('set-cookie').split(';')[0];
  const data = await response.json();
  assert.ok(response.ok, JSON.stringify(data));
  return data;
}

try {
  await request('/api/pair', { code: pair.code });
  session = (await request('/api/session', { request: randomUUID(), project: id, title: '日本語の実機試験' })).target;
  const endpoint = '/api/session/' + session;
  const started = performance.now();
  await request(endpoint + '/instruction', {
    request: randomUUID(), mode: 'start',
    text: '実機検証です。writeツールで demo.mjs を作り、node:assert/strictを使い 2+3 が5であることを検証する短いJavaScriptを書いてください。続けてbashツールで node --check demo.mjs と node demo.mjs を両方実行してください。最後に日本語で結果を報告してください。既存のexisting.txtは変更しないでください。',
  });
  let state;
  let cursor = 0;
  for (let i = 0; i < 300; i++) {
    const page = await request(endpoint + '/history?after=' + cursor);
    state = page.session;
    events.push(...page.events);
    cursor = page.events.at(-1)?.seq ?? cursor;
    if (!page.more && ['complete', 'failed', 'interrupted'].includes(state.state)) break;
    if (!page.more) await wait(600);
  }
  const result = await request(endpoint + '/review');
  const toolResults = events.filter(event => event.kind === 'tool' && event.body.phase === 'end').map(event => event.body);
  const summary = {
    session, piId: state?.piId, model: state?.model, state: state?.state,
    seconds: Math.round((performance.now() - started) / 100) / 10,
    stream: events.some(event => event.kind === 'stream'),
    tools: toolResults.map(({ tool, exitCode, failed }) => ({ tool, exitCode, failed })),
    files: result.files?.map(({ path, status }) => ({ path, status })),
  };
  console.log(JSON.stringify(summary, null, 2));
  assert.equal(state?.state, 'complete', 'Pi が完了すること');
  assert.ok(summary.stream, '逐次応答があること');
  assert.ok(summary.tools.some(tool => tool.tool === 'bash' && tool.exitCode === 0), 'Pi が bash の終了コード 0 を報告すること');
  assert.ok(result.files?.some(file => file.path === 'demo.mjs' && file.status === 'A?'));
  assert.ok(result.files?.some(file => file.path === 'existing.txt' && file.status === 'M'));
  assert.equal(readFileSync(join(root, 'existing.txt'), 'utf8'), 'existing edit\n');
  assert.ok(readFileSync(join(root, 'demo.mjs'), 'utf8').includes('node:assert'));
  console.log('実ファイル、Pi の実行ログ、Git 差分が一致しました。');
} finally {
  writeFileSync(join(directory, 'events.json'), JSON.stringify({ session, events }, null, 2));
  console.log('ローカル試験の記録 ' + directory);
  runtime.shutdown();
  server.closeAllConnections();
  server.close();
}
