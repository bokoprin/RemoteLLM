import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const supervisor = fileURLToPath(new URL('../scripts/pi-supervisor.py', import.meta.url));

function wslPrefix(config) {
  return config.distribution ? ['--distribution', config.distribution] : [];
}

export async function wslPath(config, path) {
  const { stdout } = await exec('wsl.exe', [...wslPrefix(config), '--exec', '/usr/bin/wslpath', '-a', '-u', path],
    { windowsHide: true, timeout: 10_000 });
  const value = stdout.trim();
  if (!value.startsWith('/')) throw new Error('WSL のパスに変換できません。');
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

export async function checkLease(config, data, id) {
  if (config.mode !== 'wsl') return;
  const directory = await wslPath(config, join(data, 'pi'));
  await exec('wsl.exe', [...wslPrefix(config), '--exec', '/usr/bin/flock', '-n', `${directory}/${id}.lease`, '/usr/bin/true'],
    { windowsHide: true, timeout: 10_000 });
}

export async function launchPi(config, data, session, handlers) {
  const directory = join(data, 'pi');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const wsl = config.mode === 'wsl';
  const base = wsl ? await wslPath(config, directory) : directory;
  const sessionFile = wsl ? `${base}/${session.id}.jsonl` : join(base, `${session.id}.jsonl`);
  const args = [
    ...(config.args ?? []), '--mode', 'rpc', '--session', sessionFile,
    '--provider', config.provider, '--model', config.model,
    ...(config.extension ? ['--extension', config.extension] : []),
  ];
  const child = wsl
    ? spawn('wsl.exe', [...wslPrefix(config), '--cd', session.path, '--exec', '/usr/bin/python3',
      await wslPath(config, supervisor), `${base}/${session.id}.lease`, config.executable, ...args],
    { windowsHide: true, stdio: 'pipe' })
    : spawn(config.executable, args, { cwd: session.path, windowsHide: true, stdio: 'pipe' });
  const connection = new PiConnection(child, handlers, sessionFile, wsl);
  connection.sessionExists = () => existsSync(join(directory, `${session.id}.jsonl`));
  return connection;
}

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
      const pieces = chunk.split('\n');
      for (let i = 0; i < pieces.length; i++) {
        if (!skipping) line += pieces[i];
        if (line.length > 8_000_000) {
          skipping = true;
          line = '';
          handlers.record({ type: 'remote_diagnostic', source: 'oversize' });
        }
        if (i === pieces.length - 1) break;
        if (!skipping && line.trim()) this.read(line, handlers);
        line = '';
        skipping = false;
      }
    });
    child.stderr.on('data', () => {
      if (diagnostic) return;
      diagnostic = true;
      handlers.record({ type: 'remote_diagnostic', source: 'stderr' });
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
