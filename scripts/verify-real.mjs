import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { loadConfig } from '../src/config.mjs';
import { verifyPi, wslPath } from '../src/pi.mjs';
import { safeDirectory, treeRoot, registerProject } from '../src/projects.mjs';
import { createApp } from '../src/server.mjs';
import { Store } from '../src/store.mjs';

const browserMode = process.argv.includes('--browser');
const config = loadConfig(process.argv.slice(2).find(value => !value.startsWith('--')) ?? 'config.windows.example.json');
function cliFingerprint() {
  if (config.pi.mode !== 'wsl') return null;
  const args = config.pi.distribution ? ['--distribution', config.pi.distribution] : [];
  return execFileSync('wsl.exe', [...args, '--exec', '/bin/sh', '-c',
    'sha256sum "$HOME/.pi/agent/settings.json" "$HOME/.pi/agent/models.json" 2>/dev/null || true'],
  { windowsHide: true, encoding: 'utf8' }).trim();
}
const fingerprintBefore = cliFingerprint();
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
if (browserMode) {
  const extension = join(directory, 'approval.ts');
  writeFileSync(extension, `export default function (pi) {
    const granted = new Set();
    pi.on("tool_call", async (event, ctx) => {
      if (event.toolName !== "write") return;
      const file = String(event.input.path).split(/[\\/]/).at(-1);
      if (!["demo.mjs", "stop-check.txt"].includes(file)) return { block: true, reason: "試験の対象外です。" };
      if (granted.has(file)) return;
      const allowed = await ctx.ui.confirm("ファイル作成の確認", "試験プロジェクトへの書き込みを許可しますか？");
      if (!allowed) return { block: true, reason: "ユーザーが拒否しました。" };
      granted.add(file);
    });
  }`);
  config.pi.extension = config.pi.mode === 'wsl' ? await wslPath(config.pi, extension) : extension;
}
await verifyPi(config.pi);
const store = new Store(config.data);
const id = registerProject(store, root, await treeRoot(root), '実機検証');
const pair = store.issue('実機検証', { projects: [id], control: true });
const browserPC = browserMode ? store.issue('Windows Edge', { projects: [id], control: true }) : null;
const browserMobile = browserMode ? store.issue('縦画面 Edge', { projects: [id], control: true }) : null;
const { server, runtime } = createApp(config, store);
await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
const headers = { Origin: config.localOrigin, 'Content-Type': 'application/json' };
const events = [];
let session;
let browser;
let pc;
let mobile;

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

async function collect(endpoint, cursor = 0) {
  for (let i = 0; i < 300; i++) {
    const page = await request(endpoint + '/history?after=' + cursor);
    events.push(...page.events);
    cursor = page.events.at(-1)?.seq ?? cursor;
    if (!page.more && ['complete', 'failed', 'interrupted', 'stopped'].includes(page.session.state)) {
      return { state: page.session, cursor };
    }
    if (!page.more) await wait(600);
  }
  assert.fail('実機試験がタイムアウトしました。');
}

try {
  await request('/api/pair', { code: pair.code });
  const title = '日本語の実機試験';
  const prompt = '実機検証です。writeツールで demo.mjs を作り、node:assert/strictを使い 2+3 が5であることを検証する短いJavaScriptを書いてください。続けてbashツールで node --check demo.mjs と node demo.mjs を両方実行してください。最後に日本語で結果を報告してください。既存のexisting.txtは変更しないでください。';
  const pageErrors = [];
  if (browserMode) {
    const { chromium } = await import('playwright-core');
    browser = await chromium.launch({ channel: 'msedge' });
    const desktop = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const handset = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    pc = await desktop.newPage();
    mobile = await handset.newPage();
    for (const page of [pc, mobile]) page.on('pageerror', error => pageErrors.push(error.message));
    const pairInBrowser = async (page, code) => {
      await page.goto(config.localOrigin);
      await page.locator('#pair-code').fill(code);
      await page.getByRole('button', { name: '接続する' }).click();
      await page.locator('#workspace').waitFor({ state: 'visible' });
    };
    await Promise.all([pairInBrowser(pc, browserPC.code), pairInBrowser(mobile, browserMobile.code)]);
    await pc.getByRole('button', { name: '新規', exact: true }).click();
    await pc.locator('#new-title').fill(title);
    await pc.getByRole('button', { name: '作成', exact: true }).click();
    await pc.getByRole('heading', { name: title }).waitFor();
    session = new URL(pc.url()).searchParams.get('session');
    await mobile.goto(pc.url());
    await mobile.getByRole('heading', { name: title }).waitFor();
  } else {
    session = (await request('/api/session', { request: randomUUID(), project: id, title })).target;
  }
  const endpoint = '/api/session/' + session;
  const started = performance.now();
  if (browserMode) {
    await pc.locator('#instruction').fill(prompt);
    await pc.getByRole('button', { name: '送信', exact: true }).click();
    await Promise.all([pc, mobile].map(page => page.getByRole('button', { name: '承認', exact: true }).waitFor({ timeout: 90_000 })));
    assert.ok(store.get('SELECT pi_id FROM sessions WHERE id=?', session)?.pi_id);
    await mobile.screenshot({ path: join(directory, 'mobile-approval.png') });
    await mobile.getByRole('button', { name: '承認', exact: true }).click();
    await pc.getByRole('button', { name: '承認', exact: true }).waitFor({ state: 'hidden' });
  } else await request(endpoint + '/instruction', { request: randomUUID(), mode: 'start', text: prompt });
  const { state, cursor } = await collect(endpoint);
  const result = await request(endpoint + '/review');
  const toolResults = events.filter(event => event.kind === 'tool' && event.body.phase === 'end').map(event => event.body);
  const summary = {
    session, piId: state?.piId, model: state?.model, state: state?.state,
    seconds: Math.round((performance.now() - started) / 100) / 10,
    stream: events.some(event => event.kind === 'stream'),
    browser: browserMode ? 'Windows Edge desktop + 390px viewport' : null,
    tools: toolResults.map(({ tool, exitCode, failed }) => ({ tool, exitCode, failed })),
    files: result.files?.map(({ path, status }) => ({ path, status })),
  };
  assert.equal(state?.state, 'complete', 'Pi が完了すること');
  assert.ok(summary.stream, '逐次応答があること');
  assert.ok(summary.tools.some(tool => tool.tool === 'bash' && tool.exitCode === 0), 'Pi が bash の終了コード 0 を報告すること');
  assert.ok(result.files?.some(file => file.path === 'demo.mjs' && file.status === 'A?'));
  assert.ok(result.files?.some(file => file.path === 'existing.txt' && file.status === 'M'));
  assert.equal(readFileSync(join(root, 'existing.txt'), 'utf8'), 'existing edit\n');
  assert.ok(readFileSync(join(root, 'demo.mjs'), 'utf8').includes('node:assert'));
  const observations = readFileSync(join(config.data, 'pi', 'observer', session + '.ndjson'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line));
  assert.equal(observations[0].type, 'run_start');
  assert.equal(observations.at(-1).type, 'run_end');
  assert.ok(observations.some(event => event.type === 'tool_start' && event.tool === 'write' &&
    event.target?.path.split(/[\\/]/).at(-1) === 'demo.mjs'));
  const observedBash = observations.find(event => event.type === 'tool_end' && event.tool === 'bash' && event.exitCode === 0);
  assert.ok(observedBash?.elapsedMs >= 0);
  assert.ok(observations.some(event => event.type === 'tool_start' && event.callId === observedBash.callId));
  summary.observedTools = observations.filter(event => event.type === 'tool_end').length;
  if (browserMode) {
    await Promise.all([pc, mobile].map(page => page.waitForFunction(() => document.querySelector('#session-state').textContent === '完了')));
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
    await pc.screenshot({ path: join(directory, 'desktop-chat.png') });
    await mobile.getByRole('button', { name: '変更レビュー', exact: true }).click();
    await mobile.getByText('新規・未追跡 demo.mjs').waitFor();
    await mobile.screenshot({ path: join(directory, 'mobile-review.png') });
    assert.deepEqual(pageErrors, []);
  }
  if (browserMode) {
    const count = events.length;
    const approvalExtension = config.pi.extension;
    delete config.pi.extension;
    await request(endpoint + '/instruction', { request: randomUUID(), mode: 'start', run: state.run,
      text: "前の実行に続く異常系試験です。bashツールで正確に printf 'REMOTE_TEST_EXIT_7\\n'; exit 7 を実行してください。終了コード7を観測したら追加の修正やコマンドを実行せず、結果だけ報告してください。" });
    const second = await collect(endpoint, cursor);
    assert.equal(second.state.piId, state.piId, 'Pi の保存セッションを同じ ID で再開');
    assert.ok(events.slice(count).some(event => event.kind === 'tool' && event.body.exitCode === 7 && event.body.failed));
    summary.continued = true;
    summary.intentionalCommandFailure = 7;

    config.pi.extension = approvalExtension;
    const stopSession = (await request('/api/session', { request: randomUUID(), project: id, title: '停止の実機試験' })).target;
    const stopUrl = '/api/session/' + stopSession;
    await request(stopUrl + '/instruction', { request: randomUUID(), mode: 'start',
      text: 'writeツールで stop-check.txt を作成する試験です。他のツールを使わず write ツールを一度だけ使ってください。' });
    await mobile.goto(config.localOrigin + '/?session=' + stopSession);
    await mobile.getByRole('button', { name: '承認', exact: true }).waitFor({ timeout: 90_000 });
    await mobile.getByRole('button', { name: '停止', exact: true }).click();
    const stopped = await collect(stopUrl);
    assert.equal(stopped.state.state, 'stopped');
    assert.ok(events.some(event => event.kind === 'state' && event.body.state === 'stopping'));
    assert.throws(() => readFileSync(join(root, 'stop-check.txt')), { code: 'ENOENT' });
    summary.stopAtDialog = stopped.state.state;
  }
  await verifyPi(config.pi);
  if (fingerprintBefore !== null) {
    summary.cliSettingsMatch = Boolean(fingerprintBefore && fingerprintBefore === cliFingerprint());
    assert.ok(summary.cliSettingsMatch);
  }
  console.log(JSON.stringify(summary, null, 2));
  writeFileSync(join(directory, 'summary.json'), JSON.stringify(summary, null, 2));
  console.log('実ファイル、Pi の実行ログ、Git 差分が一致しました。');
} finally {
  writeFileSync(join(directory, 'events.json'), JSON.stringify({ session, browserMode, events }, null, 2));
  console.log('ローカル試験の記録 ' + directory);
  await browser?.close();
  runtime.shutdown();
  server.closeAllConnections();
  server.close();
}
