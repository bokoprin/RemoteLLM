import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';
import { launcherCodePattern, launchSignature, matchingSignature } from '../src/launcher-auth.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

async function browserUrl(config) {
  const controlFile = join(config.data, 'manager-control');
  let secret;
  try { secret = readFileSync(controlFile, 'utf8').trim(); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!launcherCodePattern.test(secret)) return null;
  const nonce = randomBytes(32).toString('base64url');
  try {
    const response = await fetch(config.localOrigin + '/internal/launch', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(800),
      headers: {
        Origin: config.localOrigin,
        'Content-Type': 'application/json',
        'X-RemoteLLM-Launch': launchSignature(secret, 'request', nonce),
      },
      body: JSON.stringify({ nonce }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return null;
    }
    const { code, signature } = await response.json();
    if (typeof code !== 'string' || !launcherCodePattern.test(code) ||
        !matchingSignature(signature, launchSignature(secret, 'response', nonce, code))) return null;
    return config.localOrigin + '/#launcher=' + code;
  } catch {
    return null;
  }
}

async function main() {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major < 24 || (major === 24 && minor < 13)) throw new Error('Node.js 24.13.0 以降が必要です。');
  const configPath = resolve(root, process.env.REMOTELLM_CONFIG ?? 'config.local.json');
  if (!process.env.REMOTELLM_CONFIG && !existsSync(configPath)) {
    try {
      copyFileSync(join(root, 'config.windows.example.json'), configPath, constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  const config = loadConfig(configPath);
  if (config.role !== 'dev') throw new Error('このランチャーは Windows の開発画面を起動します。');
  const existing = await browserUrl(config);
  if (existing) return existing;
  if (!['marked', 'web-push'].every(name => existsSync(join(root, 'node_modules', name, 'package.json')))) {
    throw new Error('依存パッケージが見つかりません。初回のセットアップは README.md を参照してください。');
  }

  mkdirSync(config.data, { recursive: true, mode: 0o700 });
  const logFile = join(config.data, 'launcher.log');
  const log = openSync(logFile, 'a', 0o600);
  let child;
  try {
    child = spawn(process.execPath, ['src/cli.mjs', '--config', configPath, 'serve'], {
      cwd: root, detached: true, windowsHide: true, stdio: ['ignore', log, log],
    });
  } finally {
    closeSync(log);
  }
  let launchError;
  child.once('error', error => { launchError = error; });
  child.unref();
  const deadline = Date.now() + 23_000;
  while (Date.now() < deadline) {
    if (launchError) throw launchError;
    const url = await browserUrl(config);
    if (url) return url;
    await wait(250);
  }
  throw new Error('実行管理の起動を確認できませんでした。設定、Pi の起動状態、ログを確認してください。\n' + logFile);
}

main().then(url => { process.stdout.write(url + '\n'); }).catch(error => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
