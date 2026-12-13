import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const supervisor = fileURLToPath(new URL('../scripts/pi-supervisor.py', import.meta.url));
const observer = fileURLToPath(new URL('../scripts/pi-observer.ts', import.meta.url));
const wslPathCache = new Map();

function wslPrefix(config) {
  return config.distribution ? ['--distribution', config.distribution] : [];
}

export async function wslPath(config, path) {
  const key = `${config.distribution ?? ''}\0${path}`;
  const cached = wslPathCache.get(key);
  if (cached) return cached;
  const { stdout } = await exec('wsl.exe', [...wslPrefix(config), '--exec', '/usr/bin/wslpath', '-a', '-u', path],
    { windowsHide: true, timeout: 10_000 });
  const value = stdout.trim();
  if (!value.startsWith('/')) throw new Error('WSL のパスに変換できません。');
  if (wslPathCache.size > 256) wslPathCache.clear();
  wslPathCache.set(key, value);
  return value;
}

export async function verifyPi(config) {
  const wsl = config.mode === 'wsl';
  const args = [...(config.args ?? []), '--version'];
  const { stdout } = await exec(wsl ? 'wsl.exe' : config.executable,
    wsl ? [...wslPrefix(config), '--exec', config.executable, ...args] : args,
    { windowsHide: true, timeout: 20_000 });
  if (stdout.trim() !== config.version) throw new Error('Pi のバージョンが検証対象と一致しません。');
}

export function keepWslAlive(config) {
  if (config?.mode !== 'wsl') return () => {};
  let stopped = false;
  let child = null;
  let timer = null;
  let delayMs = 3000;
  const start = () => {
    if (stopped) return;
    const startedAt = Date.now();
    child = spawn('wsl.exe', [...wslPrefix(config), '--exec', '/bin/sleep', 'infinity'], {
      windowsHide: true, stdio: 'ignore',
    });
    child.unref();
    child.on('error', () => {});
    child.on('exit', () => {
      child = null;
      if (stopped) return;
      delayMs = Date.now() - startedAt < 10_000 ? Math.min(delayMs * 2, 60_000) : 3000;
      timer = setTimeout(start, delayMs);
      timer.unref();
    });
  };
  start();
  return () => {
    stopped = true;
    clearTimeout(timer);
    if (child && !child.killed) child.kill();
  };
}

export async function checkLease(config, data, id) {
  if (config.mode !== 'wsl') return;
  const directory = await wslPath(config, join(data, 'pi'));
  await exec('wsl.exe', [...wslPrefix(config), '--exec', '/usr/bin/flock', '-n', `${directory}/${id}.lease`, '/usr/bin/true'],
    { windowsHide: true, timeout: 10_000 });
}

export async function listModels(config) {
  const fallback = [{
    provider: config.provider,
    id: config.model,
    name: config.model,
    baseUrl: config.baseUrl,
    supportsImage: true,
  }];
  try {
    let raw = '';
    if (config.mode === 'wsl') {
      const { stdout } = await exec('wsl.exe', [...wslPrefix(config), '--exec', '/bin/sh', '-c', 'cat "$HOME/.pi/agent/models.json" 2>/dev/null || true'],
        { windowsHide: true, timeout: 8_000 });
      raw = stdout;
    } else {
      const file = join(homedir(), '.pi', 'agent', 'models.json');
      if (existsSync(file)) raw = readFileSync(file, 'utf8');
    }
    if (!raw.trim()) return fallback;
    const parsed = JSON.parse(raw);
    const providers = parsed?.providers;
    if (!providers || typeof providers !== 'object') return fallback;
    const list = [];
    for (const [provider, info] of Object.entries(providers)) {
      if (!info || typeof info.baseUrl !== 'string' || !Array.isArray(info.models)) continue;
      for (const m of info.models) {
        if (!m || typeof m.id !== 'string') continue;
        list.push({
          provider,
          id: m.id,
          name: typeof m.name === 'string' && m.name ? m.name : m.id,
          baseUrl: info.baseUrl,
          supportsImage: !Array.isArray(m.input) || m.input.includes('image'),
        });
      }
    }
    if (!list.length) return fallback;
    const hasDefault = list.some(m => m.provider === config.provider && m.id === config.model);
    if (!hasDefault) list.unshift(fallback[0]);
    return list;
  } catch {
    return fallback;
  }
}

export async function summarizeTitle(config, session, userText, assistantText) {
  const provider = session.provider || config.provider;
  const model = session.model || config.model;
  const systemPrompt = '以下のやり取りから、簡潔な日本語の会話タイトル（24文字以内、鍵括弧や引用符や改行なし）を1行だけ出力してください。';
  const snippet = `ユーザー: ${String(userText ?? '').slice(0, 600)}\nアシスタント: ${String(assistantText ?? '').slice(0, 800)}`;
  const args = [
    ...(config.args ?? []),
    '--no-session', '--no-tools', '--no-extensions', '--no-mcp',
    '--thinking', 'off', '--print',
    '--provider', provider, '--model', model,
    '--system-prompt', systemPrompt,
    snippet,
  ];
  try {
    const wsl = config.mode === 'wsl';
    const { stdout } = await exec(
      wsl ? 'wsl.exe' : config.executable,
      wsl ? [...wslPrefix(config), '--exec', config.executable, ...args] : args,
      { windowsHide: true, timeout: 20_000, maxBuffer: 256 * 1024 },
    );
    const line = stdout.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? '';
    const cleaned = line.replace(/^["'「『【]+|["'」』】]+$/g, '').trim();
    if (!cleaned || cleaned.length > 80) return cleaned ? cleaned.slice(0, 60) : null;
    return cleaned;
  } catch {
    return null;
  }
}

export async function launchPi(config, data, session, handlers) {
  const directory = join(data, 'pi');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const isChat = session.kind === 'chat';
  const cwd = isChat ? join(data, 'chat-cwd') : session.path;
  if (isChat) mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const wsl = config.mode === 'wsl';
  const [base, observerExtension, supervisorPath] = wsl
    ? await Promise.all([wslPath(config, directory), wslPath(config, observer), wslPath(config, supervisor)])
    : [directory, observer, supervisor];
  const sessionFile = wsl ? `${base}/${session.id}.jsonl` : join(base, `${session.id}.jsonl`);
  const provider = session.provider || config.provider;
  const model = session.model || config.model;
  const args = [
    ...(config.args ?? []), '--mode', 'rpc', '--session', sessionFile,
    '--provider', provider, '--model', model,
    ...(isChat ? ['--no-builtin-tools'] : []),
    ...(!session.web_search ? ['--no-mcp'] : []),
    ...(session.system_prompt ? ['--append-system-prompt', session.system_prompt] : []),
    '--extension', observerExtension,
    ...(config.extension ? ['--extension', config.extension] : []),
  ];
  const child = wsl
    ? spawn('wsl.exe', [...wslPrefix(config), '--cd', cwd, '--exec', '/usr/bin/python3',
      supervisorPath, `${base}/${session.id}.lease`, config.executable, ...args],
    { windowsHide: true, stdio: 'pipe' })
    : spawn(config.executable, args, { cwd, windowsHide: true, stdio: 'pipe' });
  const connection = new PiConnection(child, handlers, sessionFile, wsl);
  connection.sessionExists = () => existsSync(join(directory, `${session.id}.jsonl`));
  return connection;
}

const MAX_LINE_LENGTH = 8_000_000;

class PiConnection {
  constructor(child, handlers, sessionFile, supervised) {
    this.child = child;
    this.sessionFile = sessionFile;
    this.supervised = supervised;
    this.pending = new Map();
    this.drained = false;
    this.ended = false;
    let line = '';
    let skipping = false;
    let diagnostic = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      let start = 0;
      while (start <= chunk.length) {
        const nl = chunk.indexOf('\n', start);
        const piece = nl === -1 ? chunk.slice(start) : chunk.slice(start, nl);
        if (!skipping) {
          line = line ? line + piece : piece;
          if (line.length > MAX_LINE_LENGTH) {
            skipping = true;
            line = '';
            handlers.record({ type: 'remote_diagnostic', source: 'oversize' });
          }
        }
        if (nl === -1) break;
        if (!skipping && line.trim()) this.read(line, handlers);
        line = '';
        skipping = false;
        start = nl + 1;
      }
    });
    child.stderr.on('data', chunk => {
      if (diagnostic) return;
      diagnostic = true;
      const detail = Buffer.from(chunk).toString('utf8').replace(/\0/g, '').trim().slice(0, 300);
      handlers.record({ type: 'remote_diagnostic', source: 'stderr', detail });
    });
    child.stdin.on('error', () => {});
    child.on('error', () => handlers.record({ type: 'remote_diagnostic', source: 'spawn' }));
    child.on('close', code => {
      this.ended = true;
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(new Error('Pi RPC が切断されました。'));
      }
      this.pending.clear();
      handlers.close({ code, drained: this.drained, supervised: this.supervised });
    });
  }

  read(line, handlers) {
    let message;
    try { message = JSON.parse(line); } catch {
      handlers.record({ type: 'remote_diagnostic', source: 'invalid_json' });
      return;
    }
    if (!message || typeof message.type !== 'string') return;
    if (message.type === 'response') {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.success) pending.resolve(message.data ?? {});
      else pending.reject(Object.assign(new Error(message.error || 'Pi RPC の操作に失敗しました。'), { rejected: true }));
      return;
    }
    if (message.type === 'remote_supervisor' && message.state === 'drained') this.drained = true;
    handlers.record(message);
  }

  write(message) {
    return new Promise((resolve, reject) => {
      this.child.stdin.write(JSON.stringify(message) + '\n', error => error ? reject(error) : resolve());
    });
  }

  call(type, args = {}, timeout = 15_000) {
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Pi RPC の応答がタイムアウトしました。'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ type, id, ...args }).catch(error => {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      });
    });
  }

  end() {
    if (!this.ended) this.child.stdin.end();
  }
}
