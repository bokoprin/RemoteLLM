import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createServer as reservePort } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { test } from 'node:test';
import { createApp } from '../src/server.mjs';
import { registerProject, review, safeDirectory, treeRoot } from '../src/projects.mjs';
import { Store, token } from '../src/store.mjs';
import { launchSignature, matchingSignature } from '../src/launcher-auth.mjs';

export async function port() {
  const server = reservePort();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port: value } = server.address();
  await new Promise(resolve => server.close(resolve));
  return value;
}

const pi = { version: '1.7.0', mode: 'native', provider: 'local', model: 'test-model', baseUrl: 'http://127.0.0.1:10001/v1' };
const command = (data = {}) => ({ ...data, request: randomUUID() });

async function eventually(what, check, limit = 5000) {
  const deadline = Date.now() + limit;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await wait(20);
  }
  assert.fail(what);
}

function fake() {
  const agents = new Map();
  async function launch(config, data, session, handlers) {
    let compacted = false;
    const agent = {
      calls: [], answers: [], settled: false, hold: false,
      sessionFile: join(data, session.id + '.jsonl'),
      emit: handlers.record,
      close: (result = {}) => handlers.close({ code: 0, drained: true, supervised: true, ...result }),
      settle(aborted = false) { this.emit({ type: 'agent_settled', aborted }); },
      async call(type, args) {
        this.calls.push({ type, args });
        if (type === 'get_state') {
          return { model: { provider: pi.provider, id: pi.model, baseUrl: pi.baseUrl },
            sessionFile: this.sessionFile, sessionId: session.id };
        }
        if (type === 'get_session_stats') {
          const used = compacted ? 320 : 1200;
          return {
            tokens: { input: used, output: 200, cacheRead: 0, cacheWrite: 0, total: used + 200 },
            cost: 0,
            contextUsage: { tokens: used, contextWindow: 10_000, percent: used / 100 },
            userMessages: 1, assistantMessages: 1, toolCalls: 0, totalMessages: 2,
          };
        }
        if (type === 'compact') {
          compacted = true;
          return { tokensBefore: 1200, estimatedTokensAfter: 320 };
        }
        if (type === 'abort') this.settle(true);
        return { disposition: type === 'prompt' ? 'started' : 'queued' };
      },
      async write(answer) { this.answers.push(answer); },
      end() { if (!this.hold) setImmediate(this.close); },
    };
    agents.set(session.id, agent);
    return agent;
  }
  return { agents, launch };
}

async function fixture(t, role = 'dev', options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'remotellm-test-'));
  const portNum = await port();
  const localOrigin = 'http://127.0.0.1:' + portNum;
  const config = { role, port: portNum, localOrigin, publicOrigin: 'https://test.example.ts.net', maxConcurrent: 2, pi,
    data: join(directory, 'state'), gpu: { model: pi.model, deadlineMs: 150 }, ...options.config };
  const store = new Store(config.data);
  const app = createApp(config, store, options);
  await new Promise(resolve => app.server.listen(Number(new URL(localOrigin).port), '127.0.0.1', resolve));
  t.after(async () => {
    app.runtime?.shutdown();
    await eventually('試験の実行終了', () => !app.runtime?.runs.size);
    app.server.closeAllConnections();
    await new Promise(resolve => app.server.close(resolve));
    store.db.close();
    rmSync(directory, { recursive: true, force: true });
  });
  function client() {
    let cookie = '';
    return async (path, data, headers = {}) => {
      const response = await fetch(localOrigin + path, {
        method: data === undefined ? 'GET' : 'POST',
        headers: { Origin: localOrigin, 'Content-Type': 'application/json', Cookie: cookie, ...headers },
        body: data === undefined ? undefined : JSON.stringify(data),
      });
      if (response.headers.has('set-cookie')) cookie = response.headers.get('set-cookie').split(';')[0];
      return { code: response.status, data: await response.json() };
    };
  }
  async function login(name, scopes) {
    const device = store.issue(name, scopes);
    const request = client();
    assert.equal((await request('/api/pair', { code: device.code })).code, 200);
    return { request, ...device };
  }
  return { ...app, directory, config, store, client, login };
}

test('Windowsランチャーはローカルでのみ短時間・一回限りの登録を発行する', async t => {
  const stopSecret = token();
  const app = await fixture(t, 'dev', { stopSecret });
  const launch = app.client();
  const nonce = token();
  const signature = launchSignature(stopSecret, 'request', nonce);
  const signed = { 'X-RemoteLLM-Launch': signature };
  assert.equal((await launch('/internal/launch', { nonce })).code, 404);
  assert.equal((await launch('/internal/launch', { nonce: token() }, signed)).code, 404);
  assert.equal((await launch('/internal/launch', { nonce }, { ...signed, 'X-Forwarded-Proto': 'https' })).code, 404);

  const issued = await launch('/internal/launch', { nonce }, signed);
  assert.equal(issued.code, 200);
  assert.ok(matchingSignature(issued.data.signature, launchSignature(stopSecret, 'response', nonce, issued.data.code)));
  const { code } = issued.data;
  const proxy = app.client();
  assert.equal((await proxy('/api/pair', { code }, { 'X-Forwarded-Proto': 'https' })).code, 401);
  const browsers = [app.client(), app.client()];
  const outcomes = await Promise.all(browsers.map(browser => browser('/api/pair', { code })));
  assert.deepEqual(outcomes.map(result => result.code).sort(), [200, 401]);
  const registered = browsers[outcomes.findIndex(result => result.code === 200)];
  assert.equal((await registered('/api/home')).data.manage, true);
  const expired = (await launch('/internal/launch', { nonce }, signed)).data.code;
  app.store.run('UPDATE launcher_codes SET expires=0');
  assert.equal((await launch('/api/pair', { code: expired })).code, 401);
});

test('遠隔端末は指定の親フォルダにだけ新規プロジェクトを作成できる', async t => {
  const root = mkdtempSync(join(tmpdir(), 'remotellm-project-root-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = await fixture(t, 'dev', { config: { remoteProjectRoot: root } });
  const phone = (await app.login('スマホ', { projects: '*', control: true })).request;
  const scoped = (await app.login('限定端末', { projects: [], control: true })).request;
  const viewer = (await app.login('閲覧端末', { projects: '*', control: false })).request;
  const proxy = { 'X-Forwarded-Proto': 'https' };
  assert.equal((await phone('/api/home', undefined, proxy)).data.projectCreationRoot, root);
  assert.equal((await scoped('/api/home')).data.projectCreationRoot, null);
  assert.equal((await viewer('/api/home')).data.projectCreationRoot, null);
  for (const client of [scoped, viewer]) {
    assert.equal((await client('/api/project/create', command({ name: '拒否' }), proxy)).code, 403);
  }
  for (const name of ['..', '../escape', 'a/b', 'C:\\escape', 'CON.txt', 'LPT¹', '.git', '末尾.', 'a'.repeat(81)]) {
    assert.equal((await phone('/api/project/create', command({ name }), proxy)).code, 400, name);
  }
  mkdirSync(join(root, '既存'));
  assert.equal((await phone('/api/project/create', command({ name: '既存' }), proxy)).code, 409);
  assert.equal((await phone('/api/project/register', command({ path: join(root, '他'), create: true }), proxy)).code, 403);
  const request = command({ name: '新規 プロジェクト', path: join(root, '無視するパス') });
  const [first, again] = await Promise.all([
    phone('/api/project/create', request, proxy),
    phone('/api/project/create', request, proxy),
  ]);
  assert.equal(first.code, 201);
  assert.equal(again.code, 201);
  assert.equal(first.data.target, again.data.target);
  assert.equal([first, again].filter(result => result.data.duplicate).length, 1);
  assert.deepEqual(readdirSync(root).sort(), ['新規 プロジェクト', '既存'].sort());
  const project = (await phone('/api/home')).data.projects.find(item => item.id === first.data.target);
  assert.equal(project.name, '新規 プロジェクト');
  assert.equal(project.path, safeDirectory(join(root, '新規 プロジェクト')));
  assert.equal((await phone('/api/session', command({ kind: 'coding', project: project.id, title: '最初の作業' }), proxy)).code, 201);
});

test('遠隔端末は設定された階層をたどり、既存または新規のフォルダを登録できる', async t => {
  const app = await fixture(t);
  const root = join(app.directory, 'projects');
  const category = join(root, '分類');
  const existing = join(category, '既存');
  const repo = join(root, 'GitRepo');
  const outside = join(app.directory, 'outside');
  app.config.remoteProjectRoot = root;
  for (const directory of [existing, join(repo, 'src'), outside, join(root, '.hidden')]) {
    mkdirSync(directory, { recursive: true });
  }
  execFileSync('git', ['init', '-q', repo], { windowsHide: true });
  symlinkSync(outside, join(root, '外部リンク'), process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(join(root, 'メモ.txt'), 'file');
  const pcProject = registerProject(app.store, safeDirectory(repo), safeDirectory(repo), 'Git のプロジェクト');
  const phone = (await app.login('スマホ', { projects: '*', control: true })).request;
  const limited = (await app.login('限定操作', { projects: [pcProject], control: true })).request;
  const readOnly = (await app.login('閲覧', { projects: '*', control: false })).request;
  const proxy = { 'X-Forwarded-Proto': 'https' };
  const browse = (folder = '', client = phone) => client(`/api/project/folders?folder=${encodeURIComponent(folder)}`, undefined, proxy);
  const register = (folder, client = phone) => client('/api/project/register-folder', command({ folder }), proxy);
  const create = (folder, name) => phone('/api/project/create', command({ folder, name }), proxy);

  assert.equal((await browse('', app.client())).code, 401);
  for (const client of [limited, readOnly]) {
    assert.equal((await browse('', client)).code, 403);
    assert.equal((await register('分類/既存', client)).code, 403);
  }
  const top = (await browse()).data;
  assert.equal(top.root, safeDirectory(root));
  assert.equal(top.canRegister, false);
  assert.equal(top.canCreate, true);
  assert.deepEqual(top.folders,
    [{ name: 'GitRepo', project: { id: pcProject, name: 'Git のプロジェクト' } }, { name: '分類', project: null }]);
  for (const folder of ['../outside', outside, '/分類', '分類/../GitRepo', '外部リンク', '.hidden', 'GitRepo/.git']) {
    assert.equal((await browse(folder)).code, 400);
    assert.equal((await register(folder)).code, 400);
  }
  assert.equal((await register('')).code, 400);
  assert.equal((await browse('GitRepo')).data.canCreate, false);
  assert.equal((await browse('GitRepo/src')).data.canRegister, false);
  assert.equal((await register('GitRepo/src')).code, 409);
  assert.equal((await create('GitRepo/src', '拒否')).code, 409);
  assert.equal((await create('外部リンク', '拒否')).code, 400);
  assert.deepEqual(readdirSync(outside), []);

  assert.deepEqual((await browse('分類')).data.folders, [{ name: '既存', project: null }]);
  const registration = await register('分類/既存');
  assert.equal(registration.code, 201);
  assert.equal((await register('分類/既存')).code, 409);
  assert.equal((await create('分類', '既存')).code, 409);
  const creation = await create('分類', '新しいプロジェクト');
  assert.equal(creation.code, 201);
  const listing = (await browse('分類')).data;
  assert.equal(listing.folders.find(entry => entry.name === '既存').project.id, registration.data.target);
  assert.equal(listing.folders.find(entry => entry.name === '新しいプロジェクト').project.id, creation.data.target);
  assert.equal(app.store.get('SELECT path FROM projects WHERE id=?', creation.data.target).path,
    safeDirectory(join(category, '新しいプロジェクト')));
});

test('未認証・権限外・失効・オリジン・ジャンクションを拒否する', async t => {
  const app = await fixture(t);
  const folder = join(app.directory, '日本語 開発');
  mkdirSync(folder);
  const admin = await app.login('PC', { manage: true, control: true, projects: '*' });
  const other = await app.login('スマホ', { projects: [], control: true });
  const anonymous = app.client();
  assert.equal((await anonymous('/api/home')).code, 401);
  const indexRes = await fetch(app.config.localOrigin + '/');
  assert.equal(indexRes.status, 200);
  const indexHtml = await indexRes.text();
  assert.ok(indexHtml.includes('<div id="root"></div>'));
  for (const asset of indexHtml.matchAll(/\/assets\/[^"']+/g)) {
    const assetRes = await fetch(app.config.localOrigin + asset[0]);
    assert.equal(assetRes.status, 200, asset[0]);
  }
  assert.equal((await admin.request('/api/project/register', command({ path: folder }), { Origin: 'https://outside.invalid' })).code, 403);
  assert.equal((await admin.request('/api/project/register', command({ path: folder }), { 'X-Forwarded-Proto': 'https' })).code, 403);
  assert.equal((await admin.request('/api/project/register', command({ path: folder + '/..' }))).code, 400);
  const shortcut = join(app.directory, 'junction');
  symlinkSync(folder, shortcut, 'junction');
  assert.equal((await admin.request('/api/project/register', command({ path: shortcut }))).code, 400);
  assert.equal((await admin.request('/api/project/register', command({ path: join(shortcut, 'child'), create: true }))).code, 400);
  const createdFolder = join(app.directory, 'created-project', 'nested');
  const createdProject = (await admin.request('/api/project/register', command({ path: createdFolder, create: true }))).data.target;
  assert.ok(createdProject);
  const createdSession = (await admin.request('/api/session', command({ title: '新規フォルダ試験', project: createdProject }))).data.target;
  assert.ok(createdSession);
  const project = (await admin.request('/api/project/register', command({ path: folder }))).data.target;
  assert.ok(project);
  const session = (await admin.request('/api/session', command({ title: '試験', project }))).data.target;
  assert.deepEqual((await other.request('/api/home')).data.projects, []);
  assert.equal((await other.request('/api/session/' + session + '/history')).code, 404);
  const read = await app.login('閲覧端末', { projects: [project], control: false });
  assert.equal((await read.request('/api/session/' + session + '/history')).code, 200);
  assert.equal((await read.request('/api/session/' + session + '/instruction', command({ text: '変更', mode: 'start' }))).code, 403);
  const poll = read.request('/api/session/' + session + '/history?after=0&wait');
  await wait(50);
  app.store.run('UPDATE devices SET revoked=1 WHERE id=?', read.id);
  assert.equal((await poll).code, 401);
  assert.equal((await read.request('/api/pair', { code: read.code })).code, 401);
  writeFileSync(join(folder, 'keep.txt'), 'keep');
  const filesRes = await admin.request(`/api/project/${project}/files`);
  assert.equal(filesRes.code, 200);
  assert.ok(filesRes.data.entries.some(e => e.name === 'keep.txt' && e.kind === 'file'));
  const fileRead = await admin.request(`/api/project/${project}/file?path=keep.txt`);
  assert.equal(fileRead.code, 200);
  assert.equal(fileRead.data.content, 'keep');
  assert.equal((await admin.request(`/api/project/${project}/file?path=../secret`)).code, 400);
  assert.equal((await other.request(`/api/project/${project}/files`)).code, 404);
  assert.equal((await admin.request('/api/project/remove', command({ project, confirm: true }))).code, 200);
  assert.equal((await admin.request('/api/session/' + session + '/history')).code, 404);
  assert.equal(readFileSync(join(folder, 'keep.txt'), 'utf8'), 'keep');
});

test('HTTPSプロキシの接続形を受け付け、Funnelと外部の管理端末登録を拒否する', async t => {
  const app = await fixture(t);
  const target = new URL(app.config.publicOrigin);
  const headers = { Host: target.host, Origin: target.origin, 'Content-Type': 'application/json' };
  const trusted = { 'X-Forwarded-Host': target.host, 'X-Forwarded-Proto': 'https' };
  const admin = app.store.issue('Local', { manage: true, control: true, projects: '*' });
  const control = app.store.issue('Phone', { control: true, projects: [] });
  const pair = (code, extra = {}) => new Promise((resolve, reject) => {
    const request = httpRequest(app.config.localOrigin + '/api/pair', { method: 'POST', headers: { ...headers, ...extra } }, response => {
      response.resume();
      resolve({ status: response.statusCode, cookie: response.headers['set-cookie']?.[0] });
    });
    request.on('error', reject);
    request.end(JSON.stringify({ code }));
  });
  assert.equal((await pair(control.code)).status, 403);
  assert.equal((await pair(control.code, { ...trusted, 'Tailscale-Funnel-Request': '?1' })).status, 403);
  assert.equal((await pair(admin.code, trusted)).status, 403);
  const response = await pair(control.code, trusted);
  assert.equal(response.status, 200);
  assert.match(response.cookie, /; HttpOnly; SameSite=Strict; Max-Age=2592000; Secure$/);
});

test('複数端末の受付・同時送信・直列化・承認・停止・復元', async t => {
  const worker = fake();
  const app = await fixture(t, 'dev', worker);
  const folders = ['base', 'other'].map(name => join(app.directory, name));
  for (const folder of folders) mkdirSync(folder);
  const [project, other] = folders.map(folder => registerProject(app.store, safeDirectory(folder), safeDirectory(folder), folder));
  const pc = (await app.login('PC', { projects: '*', control: true })).request;
  const phone = (await app.login('スマホ', { projects: '*', control: true })).request;
  const create = async (client, project, title) => (await client('/api/session', command({ project, title }))).data.target;
  const sessions = await Promise.all([create(pc, project, '作業'), create(phone, project, '同じフォルダ'), create(phone, other, '別フォルダ')]);
  const [first, second, third] = sessions.map(id => '/api/session/' + id);
  const start = command({ text: '最初の指示', mode: 'start', run: null, images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }] });
  const startTime = performance.now();
  const acceptance = await pc(first + '/instruction', start);
  const latency = performance.now() - startTime;
  assert.equal(acceptance.code, 202);
  assert.ok(latency < 1000);
  assert.equal((await pc(first + '/instruction', start)).data.duplicate, true);
  assert.equal((await phone(first + '/instruction', start)).code, 409);
  assert.equal((await phone(first + '/instruction', command({ text: '別要求', mode: 'start' }))).code, 409);
  assert.equal((await phone(second + '/instruction', command({ text: '待機', mode: 'start' }))).code, 202);
  assert.equal((await phone(third + '/instruction', command({ text: '並行', mode: 'start' }))).code, 202);
  await eventually('最初と別フォルダが同時に実行される', () => worker.agents.has(sessions[0]) && worker.agents.has(sessions[2]));
  assert.equal(worker.agents.has(sessions[1]), false);
  assert.equal((await phone(second + '/history')).data.session.state, 'queued');
  const agent = worker.agents.get(sessions[0]);
  const thirdAgent = worker.agents.get(sessions[2]);
  await eventually('追加受付可能', async () => (await pc(first + '/history')).data.session.canQueue);
  assert.equal(agent.calls.find(m => m.type === 'prompt')?.args?.images?.[0]?.mimeType, 'image/png');
  const run = acceptance.data.run;
  assert.equal((await pc(first + '/instruction', command({ text: '追加', mode: 'steer', run }))).code, 202);
  assert.equal((await phone(first + '/instruction', command({ text: '完了後', mode: 'follow_up', run }))).code, 202);
  const dialog = randomUUID();
  agent.emit({ type: 'extension_ui_request', id: dialog, method: 'confirm', title: '実行しますか' });
  assert.equal((await phone(first + '/history')).data.session.pending.id, dialog);
  const votes = await Promise.all([
    pc(first + '/answer', command({ dialog, confirmed: false })),
    phone(first + '/answer', command({ dialog, confirmed: true })),
  ]);
  assert.deepEqual(votes.map(vote => vote.code).sort(), [202, 409]);
  assert.equal(agent.answers.length, 1);
  const expiring = randomUUID();
  agent.emit({ type: 'extension_ui_request', id: expiring, method: 'confirm', title: '有効期限つき', timeout: 35 });
  await eventually('回答期限が反映される', async () => (await pc(first + '/history')).data.session.pending === null);
  assert.equal((await phone(first + '/answer', command({ dialog: expiring, confirmed: true }))).code, 409);
  assert.equal(agent.answers.length, 1);
  agent.hold = true;
  assert.equal((await phone(first + '/stop', command({ run }))).code, 202);
  assert.equal((await pc(first + '/history')).data.session.state, 'stopping');
  assert.deepEqual(agent.calls.map(call => call.type), ['get_state', 'prompt', 'steer', 'follow_up', 'clear_queue', 'abort']);
  agent.close();
  thirdAgent.emit({ type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error', errorMessage: 'GPU service unavailable' } });
  thirdAgent.settle();
  await eventually('待機中のセッションが開始する', () => worker.agents.has(sessions[1]));
  const secondAgent = worker.agents.get(sessions[1]);
  await eventually('先行実行が停止済み', async () => (await pc(first + '/history')).data.session.state === 'stopped');
  await eventually('モデル失敗が表示される', async () => (await pc(third + '/history')).data.session.state === 'failed');
  secondAgent.settle();
  const pcLog = (await pc(first + '/history?after=0')).data.events;
  const phoneLog = (await phone(first + '/history?after=0')).data.events;
  assert.deepEqual(pcLog, phoneLog);
  assert.equal(new Set(pcLog.map(event => event.seq)).size, pcLog.length);
});

test('Pi が終了した時点で結果を表示し、子プロセスの終了まで再開を保留する', async t => {
  const worker = fake();
  const app = await fixture(t, 'dev', worker);
  const folder = safeDirectory(app.directory);
  const project = registerProject(app.store, folder, folder, 'Android');
  const { request } = await app.login('スマホ', { projects: '*', control: true });
  const { data: { target } } = await request('/api/session', command({ project, title: 'アプリを調査' }));
  const path = '/api/session/' + target;
  const start = run => request(path + '/instruction', command({ mode: 'start', text: '検証して', run }));
  const history = async () => (await request(path + '/history')).data;
  const ready = () => eventually('Pi の指示受付', async () => (await history()).session.canQueue);

  assert.equal((await start()).code, 202);
  await ready();
  const agent = worker.agents.get(target);
  agent.hold = true;
  agent.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '検証しました。' }] } });
  assert.equal((await history()).session.state, 'running');
  agent.settle();
  agent.emit({ type: 'remote_supervisor', state: 'pi_exited', code: 0 });
  const finishing = await history();
  assert.equal(finishing.session.state, 'complete');
  assert.equal(finishing.session.cleanupPending, true);
  assert.equal(finishing.session.unresolved, true);
  assert.equal(finishing.session.canQueue, false);
  assert.equal((await start(finishing.session.run)).code, 409);

  agent.close();
  const finished = await history();
  assert.equal(finished.session.cleanupPending, false);
  assert.equal(finished.session.unresolved, false);
  assert.deepEqual(finished.events.filter(e => e.kind === 'state' && e.body.state === 'complete'),
    finishing.events.filter(e => e.kind === 'state' && e.body.state === 'complete'));

  assert.equal((await start(finished.session.run)).code, 202);
  await ready();
  const next = worker.agents.get(target);
  next.hold = true;
  next.emit({ type: 'tool_execution_start', toolName: 'bash', toolCallId: 'lost-result' });
  next.settle();
  next.emit({ type: 'remote_supervisor', state: 'pi_exited', code: 0 });
  assert.equal((await history()).session.state, 'interrupted');
  next.close({ drained: false });
  const interrupted = await history();
  assert.equal(interrupted.session.state, 'interrupted');
  assert.equal(interrupted.session.unresolved, true);
  assert.equal(interrupted.session.cleanupPending, false);
});

test('再起動は未確定の作業を再実行せず保存履歴を残す', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'remotellm-restart-'));
  const config = { role: 'dev', localOrigin: 'http://127.0.0.1:43902', maxConcurrent: 2, data: directory, pi };
  const project = randomUUID();
  const session = randomUUID();
  const store = new Store(config.data);
  t.after(() => { store.db.close(); rmSync(directory, { recursive: true, force: true }); });
  store.run('INSERT INTO projects(id,name,path,root) VALUES(?,?,?,?)', project, 'test', directory, directory);
  store.run("INSERT INTO sessions(id,project,title,state,updated) VALUES(?,?,?,'running',?)", session, project, 'test', new Date().toISOString());
  store.event(session, 'assistant', { text: '保存済み' });
  const { runtime, server } = createApp(config, store, { launch: () => assert.fail('Pi を再起動してはいけない') });
  assert.equal(runtime.runs.size, 0);
  assert.deepEqual({ ...store.get('SELECT state,unresolved FROM sessions WHERE id=?', session) }, { state: 'interrupted', unresolved: 1 });
  assert.equal(store.events(session, null, 0).events[0].body.text, '保存済み');
  await new Promise(resolve => server.listen(Number(new URL(config.localOrigin).port), '127.0.0.1', resolve));
  t.after(() => server.close());
  const { code } = store.issue('PC', { manage: true, control: true, projects: '*' });
  const pairRes = await fetch(config.localOrigin + '/api/pair', {
    method: 'POST',
    headers: { Origin: config.localOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const cookie = pairRes.headers.get('set-cookie').split(';')[0];
  const recRes = await fetch(config.localOrigin + `/api/session/${session}/recover`, {
    method: 'POST',
    headers: { Origin: config.localOrigin, 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ request: randomUUID(), confirm: true }),
  });
  assert.equal(recRes.status, 200);
  assert.equal(store.get('SELECT unresolved FROM sessions WHERE id=?', session).unresolved, 0);
});

test('自動タイトル要約・コンテキスト統計・圧縮が動作する', async t => {
  const worker = fake();
  const app = await fixture(t, 'dev', worker);
  app.runtime.summarize = async () => 'ログイン機能の調査';
  const folder = join(app.directory, 'proj');
  mkdirSync(folder);
  const project = registerProject(app.store, safeDirectory(folder), safeDirectory(folder), 'proj');
  const pc = (await app.login('PC', { projects: '*', control: true })).request;
  const created = await pc('/api/session', command({ project, title: '仮タイトル', autoTitle: true }));
  assert.equal(created.code, 201);
  const sid = created.data.target;
  assert.equal((await pc(`/api/session/${sid}/instruction`, command({ text: '認証の仕組みを調べて', mode: 'start', run: null }))).code, 202);
  await eventually('Pi 起動', () => worker.agents.has(sid));
  const agent = worker.agents.get(sid);
  agent.emit({ type: 'turn_start' });
  agent.emit({ type: 'tool_execution_start', toolCallId: 'c1', toolName: 'bash', args: { command: 'echo ok' } });
  agent.emit({ type: 'tool_execution_end', toolCallId: 'c1', toolName: 'bash', result: { content: [{ type: 'text', text: 'ok' }] } });
  agent.emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'JWT を使っています。' }], stopReason: 'stop' } });
  agent.settle();
  await eventually('要約タイトルと統計が反映される', async () => {
    const s = (await pc(`/api/session/${sid}/history`)).data.session;
    return s.state === 'complete' && s.title === 'ログイン機能の調査' &&
      s.stats?.contextUsage?.tokens === 1200 && s.metrics?.toolCount === 1;
  });
  const compacted = await pc(`/api/session/${sid}/compact`, command({}));
  assert.equal(compacted.code, 202);
  await eventually('コンテキスト圧縮が完了する', async () => {
    const s = (await pc(`/api/session/${sid}/history`)).data.session;
    return s.state === 'complete' && s.stats?.contextUsage?.tokens === 320;
  });

  const presetRes = await pc('/api/presets', command({
    presets: [{ id: 'default', name: '標準', prompt: '' }, { id: 'p1', name: '調査', prompt: '簡潔に' }],
  }));
  assert.equal(presetRes.code, 200);
  const chatRes = await pc('/api/session', command({
    kind: 'chat', title: '雑談', webSearch: true, systemPrompt: '簡潔に', pinned: true,
  }));
  assert.equal(chatRes.code, 201);
  const chatId = chatRes.data.target;
  const homeData = (await pc('/api/home')).data;
  const chatSession = homeData.sessions.find(s => s.id === chatId);
  assert.equal(chatSession.kind, 'chat');
  assert.equal(chatSession.pinned, true);
  assert.equal(chatSession.webSearch, true);
  assert.equal(chatSession.systemPrompt, '簡潔に');
  assert.equal(homeData.presets.length, 2);
  assert.equal((await pc(`/api/session/${chatId}/delete`, command({}))).code, 202);
  assert.equal((await pc(`/api/session/${chatId}/history`)).code, 404);
});

test('dev モードからも GPU 状態確認・起動・シャットダウンを実行できる', async t => {
  const tokenFile = join(mkdtempSync(join(tmpdir(), 'remotellm-gputok-')), 'secret.txt');
  writeFileSync(tokenFile, 'test-secret-token');
  const { createServer } = await import('node:http');
  let shutdownCalled = false;
  const agentServer = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/shutdown' && req.headers.authorization === 'Bearer test-secret-token') {
      shutdownCalled = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => agentServer.listen(0, '127.0.0.1', resolve));
  const agentPort = agentServer.address().port;
  t.after(() => agentServer.close());

  let ready = false;
  const app = await fixture(t, 'dev', {
    config: {
      gpu: {
        mac: 'D8:43:AE:12:D1:4E',
        broadcast: '192.168.10.255',
        apiBase: 'http://127.0.0.1:18080/v1',
        agentUrl: `http://127.0.0.1:${agentPort}`,
        agentTokenFile: tokenFile,
        model: pi.model,
        deadlineMs: 2000,
      },
    },
    probe: async () => ready ? { phase: 'ready', detail: '推論 API が稼働しています。' } : { phase: 'unreachable', detail: '停止中' },
    magicPacket: async () => { ready = true; },
  });
  const pc = (await app.login('PC', { projects: '*', control: true })).request;
  const homeRes = await pc('/api/home');
  assert.equal(homeRes.code, 200);
  assert.equal(homeRes.data.gpuCanShutdown, true);
  assert.ok(homeRes.data.power);
  assert.equal((await pc('/api/power/start', command({ confirm: true }))).code, 202);
  await eventually('GPU が推論可能になる', async () => (await pc('/api/home')).data.power.phase === 'ready');
  assert.equal((await pc('/api/power/stop', command({ confirm: true }))).code, 202);
  await eventually('シャットダウンが送信される', async () => shutdownCalled && (await pc('/api/home')).data.power.phase === 'unreachable');
});

test('GPUのSSH停止では受付と到達確認を区別する', async t => {
  const calls = [];
  let checks = 0;
  const target = 'operator@gpu.test';
  const app = await fixture(t, 'dev', {
    config: { gpu: { model: pi.model, shutdownSshTarget: target } },
    probe: async () => ({ phase: 'ready', detail: '推論可能' }),
    runPowerSsh: async (program, args) => { calls.push({ program, args }); },
    checkPowerSsh: async endpoint => {
      assert.deepEqual(endpoint, { host: 'gpu.test', port: 22 });
      return checks++ === 0;
    },
  });
  const operator = (await app.login('PC', { projects: '*', control: true })).request;
  const viewer = (await app.login('閲覧', { projects: '*', control: false })).request;
  assert.equal((await operator('/api/home')).data.gpuCanShutdown, true);
  assert.equal((await viewer('/api/power/stop', command({ confirm: true }))).code, 403);
  assert.equal((await operator('/api/power/stop', command({ confirm: false }))).code, 400);
  const request = command({ confirm: true, target: 'other@other.test', shell: 'false' });
  assert.equal((await operator('/api/power/stop', request)).code, 202);
  assert.equal((await operator('/api/request/' + request.request)).data.delivery, 'accepted');
  assert.equal((await operator('/api/home')).data.power.phase, 'stopping');
  assert.equal((await operator('/api/power/stop', command({ confirm: true }))).code, 409);
  await eventually('SSH の到達性を確認', async () => (await operator('/api/home')).data.power.phase === 'unreachable');
  assert.equal(checks, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].program, 'ssh');
  assert.ok(calls[0].args.includes('StrictHostKeyChecking=yes'));
  assert.deepEqual(calls[0].args.slice(-2), [target, 'sudo -n /sbin/poweroff']);
});

test('停止直後にSSHの応答が途切れた場合は受付不明を保持する', async t => {
  const app = await fixture(t, 'dev', {
    config: { gpu: { model: pi.model, shutdownSshTarget: 'operator@gpu.test' } },
    probe: async () => ({ phase: 'ready', detail: '推論可能' }),
    runPowerSsh: async () => { throw Object.assign(new Error('SSH closed'), { code: 255, stderr: 'Connection closed by remote host.' }); },
    checkPowerSsh: async () => false,
  });
  const pc = (await app.login('PC', { projects: '*', control: true })).request;
  const request = command({ confirm: true });
  assert.equal((await pc('/api/power/stop', request)).code, 202);
  await eventually('SSH の到達性を確認', async () => (await pc('/api/home')).data.power.phase === 'unreachable');
  assert.equal((await pc('/api/request/' + request.request)).data.delivery, 'unknown');
  assert.match((await pc('/api/home')).data.power.detail, /要求の応答を受け取れませんでした/);
});

test('Git差分は既存変更・削除・未追跡を表示し、Git未使用も扱う', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'remotellm-diff-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.equal((await review(directory)).kind, 'none');
  const git = (...args) => execFileSync('git', args, { cwd: directory, windowsHide: true, stdio: 'ignore' });
  git('init', '-q');
  writeFileSync(join(directory, 'before.txt'), 'before\n');
  writeFileSync(join(directory, 'deleted.txt'), 'delete\n');
  git('add', '.');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base');
  writeFileSync(join(directory, 'before.txt'), 'after\n');
  rmSync(join(directory, 'deleted.txt'));
  writeFileSync(join(directory, '新規 ファイル.txt'), '日本語\n');
  const data = await review(directory);
  assert.equal(data.base, 'HEAD');
  assert.match(data.diff, /\+after/);
  assert.deepEqual(data.files.map(file => file.status).sort(), ['A?', 'D', 'M']);
  assert.equal(data.files.find(file => file.status === 'A?').patch, '+日本語\n+');
  assert.equal(await treeRoot(directory), safeDirectory(directory));
});

test('GPU中継は端末認証・明示確認・二重起動抑制・推論準備確認を独立処理する', async t => {
  let checked = 0;
  let packets = 0;
  const app = await fixture(t, 'wake', {
    config: { gpu: { model: pi.model, deadlineMs: 6000 } },
    probe: async () => ++checked === 1 ? { phase: 'unreachable', detail: '不通' } : { phase: 'ready', detail: '推論成功' },
    magicPacket: async () => { packets++; },
  });
  const anonymous = app.client();
  const first = (await app.login('PC', { wake: true })).request;
  const second = (await app.login('スマホ', { wake: true })).request;
  assert.equal((await anonymous('/api/power/start', command({ confirm: true }))).code, 401);
  assert.equal((await first('/api/power/start', command({ confirm: false }))).code, 400);
  const power = command({ confirm: true });
  const result = await first('/api/power/start', power);
  assert.equal(result.code, 202);
  assert.equal((await first('/api/power/start', power)).data.duplicate, true);
  assert.equal((await second('/api/power/start', command({ confirm: true }))).data.delivery, 'coalesced');
  assert.equal((await first('/api/home')).data.power.phase, 'wol_sent');
  const ready = await eventually('推論可能を確認', async () => (await first('/api/home')).data.power.phase === 'ready', 8000);
  assert.equal(ready, true);
  assert.equal(packets, 1);
  assert.equal((await first('/api/request/' + power.request)).data.delivery, 'ready');
});

test('GPU中継が応答しないとタイムアウトとなり、失効端末から操作できない', async t => {
  const app = await fixture(t, 'wake', {
    config: { gpu: { model: pi.model, deadlineMs: 100 } },
    probe: async () => ({ phase: 'unreachable', detail: '疎通なし' }),
    magicPacket: async () => {},
  });
  const device = await app.login('PC', { wake: true });
  const action = command({ confirm: true });
  assert.equal((await device.request('/api/power/start', action)).code, 202);
  const result = await eventually('到達不能をタイムアウトとして保持', async () => {
    const phase = (await device.request('/api/request/' + action.request)).data.delivery;
    return phase === 'timeout' && phase;
  });
  assert.equal(result, 'timeout');
  app.store.run('UPDATE devices SET revoked=1 WHERE id=?', device.id);
  assert.equal((await device.request('/api/power/start', command({ confirm: true }))).code, 401);
});

test('WindowsローカルHTTPで受付と別クライアントへの状態反映を計測する', async t => {
  const worker = fake();
  const app = await fixture(t, 'dev', worker);
  const folder = safeDirectory(app.directory);
  const project = registerProject(app.store, folder, folder, '計測');
  const sender = (await app.login('送信', { projects: [project], control: true })).request;
  const watcher = (await app.login('観測', { projects: [project], control: false })).request;
  const results = [];
  for (let i = 0; i < 20; i++) {
    const id = (await sender('/api/session', command({ project, title: '計測' }))).data.target;
    const endpoint = '/api/session/' + id;
    const event = watcher(endpoint + '/history?after=0&wait');
    await wait(12);
    const time = performance.now();
    const response = await sender(endpoint + '/instruction', command({ mode: 'start', text: '計測' }));
    const acknowledged = performance.now() - time;
    assert.equal(response.code, 202);
    const update = await event;
    const reflected = performance.now() - time;
    assert.ok(update.data.events.some(record => record.kind === 'state' && record.body.state === 'queued'));
    results.push({ acknowledged, reflected });
    const agent = await eventually('計測用Piが起動する', () => worker.agents.get(id));
    agent.settle();
    await eventually('計測用Piが終了する', () => !app.runtime.runs.has(id));
  }
  for (const name of ['acknowledged', 'reflected']) {
    const values = results.map(result => result[name]).sort((a, b) => a - b);
    t.diagnostic(name + ' p50=' + values[9].toFixed(1) + 'ms p95=' + values[18].toFixed(1) + 'ms');
  }
});

test('lanAccess 有効時はプライベートIPと.localを許可し、無効時や外部ホスト・admin登録を拒否する', async t => {
  const { request: httpRequest } = await import('node:http');
  const sendRaw = (targetUrl, { method = 'GET', headers = {}, body = null } = {}) => new Promise((resolve, reject) => {
    const u = new URL(targetUrl);
    const req = httpRequest({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });

  const appOff = await fixture(t, 'dev', { config: { lanAccess: false } });
  const offPort = appOff.config.port;
  assert.equal((await sendRaw(appOff.config.localOrigin + '/', { headers: { Host: `192.168.10.7:${offPort}` } })).status, 403);

  const appOn = await fixture(t, 'dev', { config: { lanAccess: true } });
  const onPort = appOn.config.port;
  for (const lanHost of [`192.168.10.7:${onPort}`, `zenbook.local:${onPort}`]) {
    assert.equal((await sendRaw(appOn.config.localOrigin + '/', { headers: { Host: lanHost } })).status, 200);
  }

  const lanHost = `192.168.10.7:${onPort}`;
  const lanOrigin = `http://${lanHost}`;
  const ctrlCode = appOn.store.issue('スマホ', { manage: false, control: true, projects: '*' }).code;
  const pairRes = await sendRaw(appOn.config.localOrigin + '/api/pair', {
    method: 'POST',
    headers: { Host: lanHost, Origin: lanOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: ctrlCode }),
  });
  assert.equal(pairRes.status, 200);
  const setCookie = pairRes.headers['set-cookie'][0];
  assert.ok(!setCookie.includes('Secure'));
  const cookie = setCookie.split(';')[0];

  assert.equal((await sendRaw(appOn.config.localOrigin + '/api/home', { headers: { Host: lanHost, Cookie: cookie } })).status, 200);

  const admCode = appOn.store.issue('LanAdmin', { manage: true, control: true, projects: '*' }).code;
  const admPair = await sendRaw(appOn.config.localOrigin + '/api/pair', {
    method: 'POST',
    headers: { Host: lanHost, Origin: lanOrigin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: admCode }),
  });
  assert.equal(admPair.status, 403);

  for (const badHost of [`evil.example:${onPort}`, `8.8.8.8:${onPort}`, '192.168.10.7:9999', `sub.zenbook.local:${onPort}`]) {
    assert.equal((await sendRaw(appOn.config.localOrigin + '/', { headers: { Host: badHost } })).status, 403);
  }
  assert.equal((await sendRaw(appOn.config.localOrigin + '/', { headers: { Host: lanHost, 'X-Forwarded-For': '192.168.10.50' } })).status, 403);
});
