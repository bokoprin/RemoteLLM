import { readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, resolve, join } from 'node:path';

function url(value, protocols) {
  const parsed = new URL(value);
  if (!protocols.includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('URL の形式が無効です。');
  }
  return parsed;
}

export function origin(value, protocols = ['https:']) {
  const parsed = url(value, protocols);
  if (parsed.pathname !== '/') throw new Error('オリジンにパスを指定できません。');
  return parsed.origin;
}

function parseGpu(gpu, requireWakeFields) {
  if (!gpu || !/^([\da-f]{2}:){5}[\da-f]{2}$/i.test(gpu.mac) || isIP(gpu.broadcast) !== 4 ||
      !gpu.model || !gpu.apiBase || (requireWakeFields && (!gpu.healthUrl || !gpu.keyFile))) {
    throw new Error('固定 GPU 設定が不足しています。');
  }
  const api = url(gpu.apiBase, ['http:', 'https:']);
  const parsed = {
    ...gpu,
    apiBase: api.href.replace(/\/$/, ''),
    healthUrl: gpu.healthUrl ? url(gpu.healthUrl, ['http:', 'https:']).href : null,
    agentUrl: gpu.agentUrl ? url(gpu.agentUrl, ['http:', 'https:']).href.replace(/\/$/, '') : null,
    deadlineMs: gpu.deadlineMs ?? 300_000,
  };
  if (!Number.isInteger(parsed.deadlineMs) || parsed.deadlineMs < 1000 || parsed.deadlineMs > 900_000) {
    throw new Error('GPU 起動の待機時間が無効です。');
  }
  if (gpu.network && (typeof gpu.network.host !== 'string' || !Number.isInteger(gpu.network.port) ||
      gpu.network.port < 1 || gpu.network.port > 65535)) throw new Error('GPU の到達確認設定が無効です。');
  if (gpu.shutdownSshTarget !== undefined && (typeof gpu.shutdownSshTarget !== 'string' ||
      !/^[A-Za-z_][A-Za-z0-9_.-]*@[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(gpu.shutdownSshTarget))) {
    throw new Error('GPU の電源停止用 SSH 接続先は user@hostname 形式で指定してください。');
  }
  return parsed;
}

export function loadConfig(file) {
  const raw = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  const role = raw.role ?? 'dev';
  if (!['dev', 'wake'].includes(role)) throw new Error('role が無効です。');
  const port = raw.port ?? (role === 'dev' ? 43120 : 43121);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('port が無効です。');
  if (raw.lanAccess !== undefined && typeof raw.lanAccess !== 'boolean') {
    throw new Error('lanAccess は真偽値で指定してください。');
  }
  const config = {
    role,
    port,
    data: resolve(raw.dataDir ?? join(process.env.LOCALAPPDATA ?? homedir(), 'RemoteLLM', role)),
    localOrigin: `http://127.0.0.1:${port}`,
    publicOrigin: raw.publicOrigin ? origin(raw.publicOrigin) : null,
    wakeOrigin: raw.wakeOrigin ? origin(raw.wakeOrigin) : null,
    devOrigin: raw.devOrigin ? origin(raw.devOrigin) : null,
    pushSubject: raw.pushSubject ?? 'https://remote-llm.invalid',
    maxConcurrent: raw.maxConcurrent ?? 2,
    lanAccess: raw.lanAccess === true,
  };
  if (!Number.isInteger(config.maxConcurrent) || config.maxConcurrent < 1 || config.maxConcurrent > 8) {
    throw new Error('maxConcurrent は 1～8 です。');
  }
  if (role === 'dev') {
    if (raw.remoteProjectRoot != null) {
      if (typeof raw.remoteProjectRoot !== 'string' || !isAbsolute(raw.remoteProjectRoot)) {
        throw new Error('remoteProjectRoot には既存の親フォルダの絶対パスを指定してください。');
      }
      config.remoteProjectRoot = raw.remoteProjectRoot;
    }
    const pi = raw.pi;
    if (!pi || !['native', 'wsl'].includes(pi.mode) ||
        typeof pi.executable !== 'string' || !pi.provider || !pi.model ||
        (pi.mode === 'wsl' && !pi.executable.startsWith('/')) ||
        (pi.args !== undefined && (!Array.isArray(pi.args) || pi.args.some(arg => typeof arg !== 'string')))) {
      throw new Error('Pi の実行モード、実行ファイル、プロバイダー、モデルを指定してください。');
    }
    if (pi.mode === 'native' && process.platform === 'win32' && !Array.isArray(pi.args)) {
      throw new Error('Windows の native モードでは Node 実行ファイルと CLI の args を指定してください。');
    }
    config.pi = { ...pi, baseUrl: url(pi.baseUrl, ['http:', 'https:']).href, version: pi.version ?? '1.7.0' };
    if (raw.gpu) config.gpu = parseGpu(raw.gpu, false);
  } else {
    config.gpu = parseGpu(raw.gpu, true);
  }
  return config;
}
