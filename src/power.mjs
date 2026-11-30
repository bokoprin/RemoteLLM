import { execFile } from 'node:child_process';
import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Problem, stamp } from './store.mjs';

const exec = promisify(execFile);

async function discard(response) {
  await response.body?.cancel().catch(() => {});
}

function reachable(target) {
  if (!target) return false;
  return new Promise(resolve => {
    const socket = createConnection(target);
    let settled = false;
    const finish = value => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(1600, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

async function probe(gpu) {
  const fetchProbe = (url, options) => fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(8000) });
  if (!gpu.keyFile) {
    try {
      const models = await fetchProbe(gpu.apiBase + '/models', {});
      await discard(models);
      if (models.ok || models.status === 401) {
        return { phase: 'ready', detail: '推論 API が稼働しています。' };
      }
      return { phase: 'preparing', detail: `推論 API 応答 HTTP ${models.status}。` };
    } catch {
      return await reachable(gpu.network)
        ? { phase: 'preparing', detail: 'GPU サーバーは起動中ですが、推論 API の応答を確認できません。' }
        : { phase: 'unreachable', detail: 'GPU サーバーは停止中または未到達です。' };
    }
  }
  let key;
  try {
    key = (await readFile(gpu.keyFile, 'utf8')).trim();
    if (!key) throw new Error();
  } catch { return { phase: 'auth_failed', detail: '推論 API の資格情報ファイルを読み取れません。' }; }

  let health;
  try { health = await fetchProbe(gpu.healthUrl, { headers: { Authorization: 'Bearer ' + key } }); }
  catch {
    return await reachable(gpu.network)
      ? { phase: 'preparing', detail: 'GPU に到達しました。推論サービスのヘルス応答を待っています。' }
      : { phase: 'unreachable', detail: 'GPU のネットワーク到達を確認できません。' };
  }
  await discard(health);
  if ([401, 403].includes(health.status)) return { phase: 'auth_failed', detail: 'ヘルス確認の認証に失敗しました。' };
  if (!health.ok) return { phase: 'preparing', detail: `GPU に到達しました。ヘルス応答 HTTP ${health.status}。` };

  try {
    const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
    const models = await fetchProbe(gpu.apiBase + '/models', { headers });
    if ([401, 403].includes(models.status)) {
      await discard(models);
      return { phase: 'auth_failed', detail: '推論 API の認証に失敗しました。' };
    }
    if (!models.ok) {
      await discard(models);
      return { phase: 'preparing', detail: `モデル一覧の取得を待っています（HTTP ${models.status}）。` };
    }
    if (!(await models.json()).data?.some(model => model.id === gpu.model)) {
      return { phase: 'model_missing', detail: '指定モデルが API の一覧にありません。' };
    }
    const response = await fetchProbe(gpu.apiBase + '/chat/completions', {
      method: 'POST', headers,
      body: JSON.stringify({ model: gpu.model, messages: [{ role: 'user', content: 'Reply OK.' }], max_tokens: 1, stream: false }),
    });
    if ([401, 403].includes(response.status)) {
      await discard(response);
      return { phase: 'auth_failed', detail: '最小推論の認証に失敗しました。' };
    }
    if (!response.ok) {
      await discard(response);
      return { phase: 'inference_failed', detail: `最小推論に失敗しました（HTTP ${response.status}）。` };
    }
    const choice = (await response.json()).choices?.[0];
    if (!choice?.message || typeof choice.finish_reason !== 'string' || choice.finish_reason === 'error') {
      return { phase: 'inference_failed', detail: '最小推論の出力形式を確認できません。' };
    }
    return { phase: 'ready', detail: 'ヘルス、指定モデル、最小推論を確認しました。' };
  } catch {
    return { phase: 'preparing', detail: 'GPU には到達しました。推論 API の準備完了を確認できません。' };
  }
}

async function magicPacket(gpu) {
  const mac = Buffer.from(gpu.mac.replaceAll(':', ''), 'hex');
  const packet = Buffer.alloc(102, 0xff);
  for (let i = 0; i < 16; i++) mac.copy(packet, 6 + i * 6);
  const socket = createSocket('udp4');
  await new Promise((resolve, reject) => {
    socket.once('error', reject);
    socket.bind(0, () => {
      try {
        socket.setBroadcast(true);
        socket.send(packet, 9, gpu.broadcast, error => error ? reject(error) : resolve());
      } catch (error) { reject(error); }
    });
  }).finally(() => socket.close());
}

export class Power {
  constructor(store, gpu, { probe: check = probe, magicPacket: send = magicPacket, runPowerSsh = exec, checkPowerSsh = reachable } = {}) {
    this.store = store;
    this.gpu = gpu;
    this.check = check;
    this.send = send;
    this.runSsh = runPowerSsh;
    this.checkSsh = checkPowerSsh;
    this.current = store.setting('power', { phase: 'unknown', detail: 'GPU の状態は未確認です。' });
    if (this.current.active) {
      const request = store.setting('powerRequest', null);
      if (request) store.result(request, { delivery: 'interrupted' });
      this.update('interrupted', '中継を再起動しました。WoL の再送は行いません。');
    }
    this.nextRefresh = 0;
  }

  update(phase, detail, active = false) {
    this.current = { phase, detail, active, time: stamp(), model: this.gpu.model };
    this.store.save('power', this.current);
  }

  status() {
    if (!this.current.active && !this.checking && Date.now() >= this.nextRefresh) {
      const previous = this.current;
      this.nextRefresh = Date.now() + 60_000;
      this.checking = this.check(this.gpu).then(result => {
        if (this.current === previous) this.update(result.phase, result.detail);
      }).catch(() => {
        if (this.current === previous) this.update('failed', '状態確認に失敗しました。');
      }).finally(() => { this.checking = null; });
    }
    return this.current;
  }

  refresh() {
    this.nextRefresh = 0;
    return this.status();
  }

  canShutdown() {
    return Boolean(this.gpu.shutdownSshTarget || (this.gpu.agentUrl && this.gpu.agentTokenFile));
  }

  stop(device, id) {
    if (!this.canShutdown()) {
      throw new Problem(400, 'GPU シャットダウン設定がありません。');
    }
    if (this.current.active) {
      throw new Problem(409, 'GPU の電源操作が進行中です。');
    }
    this.store.save('powerRequest', id);
    this.update('stopping', 'シャットダウン要求を送信しています。', true);
    queueMicrotask(() => { void this.runStop(device, id); });
    return { delivery: 'sending' };
  }

  async runStop(device, id) {
    const target = this.gpu.shutdownSshTarget;
    try {
      if (target) {
        await this.runSsh('ssh', [
          '-n', '-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
          '-o', 'ConnectTimeout=5', '-o', 'ConnectionAttempts=1',
          '--', target, 'sudo -n /sbin/poweroff',
        ], { windowsHide: true, timeout: 12_000, maxBuffer: 16_384 });
      } else {
        const token = (await readFile(this.gpu.agentTokenFile, 'utf8')).trim();
        if (!token) throw new Error('電源操作の認証トークンが空です。');
        const response = await fetch(`${this.gpu.agentUrl}/shutdown`, {
          method: 'POST',
          redirect: 'error',
          signal: AbortSignal.timeout(5000),
          headers: { Authorization: `Bearer ${token}` },
        });
        await discard(response);
        if (!response.ok) throw new Error(`シャットダウン要求が拒否されました（HTTP ${response.status}）。`);
      }
    } catch (error) {
      if (target && (error.killed || (error.code === 255 && !/permission denied|host key verification failed|could not resolve hostname|connection (?:refused|timed out)|no route to host/i.test(error.stderr ?? '')))) {
        this.store.result(id, { delivery: 'unknown' });
        this.store.audit(device.id, 'power.stop', 'gpu', id, 'ssh_response_unknown');
        await this.confirmSshStop(target, false);
        return;
      }
      const detail = target
        ? 'GPU の SSH または電源停止権限を確認できず、シャットダウンを受け付けませんでした。'
        : error instanceof Error ? error.message : 'シャットダウンに失敗しました。';
      this.nextRefresh = Date.now() + 15_000;
      this.update('failed', detail);
      this.store.result(id, { delivery: 'failed' });
      this.store.audit(device.id, 'power.stop', 'gpu', id, 'failed');
      return;
    }
    this.store.result(id, { delivery: 'accepted' });
    this.store.audit(device.id, 'power.stop', 'gpu', id, 'sent');
    if (target) {
      await this.confirmSshStop(target, true);
    } else {
      this.nextRefresh = Date.now() + 15_000;
      this.update('unreachable', 'シャットダウン要求を送信しました。');
    }
  }

  async confirmSshStop(target, acknowledged) {
    const endpoint = { host: target.split('@')[1], port: 22 };
    const result = acknowledged ? 'GPU がシャットダウン要求を受け付けました。' : 'GPU からシャットダウン要求の応答を受け取れませんでした。';
    this.update('stopping', result + ' SSH の到達状態を確認しています。', true);
    const deadline = Date.now() + 60_000;
    let misses = 0;
    try {
      do {
        misses = await this.checkSsh(endpoint) ? 0 : misses + 1;
        if (misses === 2) break;
        await delay(1000);
      } while (Date.now() < deadline);
    } catch {
      misses = 0;
    }
    this.nextRefresh = Date.now() + 15_000;
    if (misses === 2) this.update('unreachable', result + ' GPU の SSH に到達できなくなりました。');
    else this.update('timeout', result + ' 停止を確認できませんでした。');
  }

  start(device, id) {
    if (this.current.active) return { delivery: 'coalesced' };
    if (Date.now() - (this.store.setting('powerLastStart', 0)) < 15_000) {
      throw new Problem(429, '起動要求の間隔が短すぎます。少し待って状態を確認してください。');
    }
    this.store.save('powerLastStart', Date.now());
    this.store.save('powerRequest', id);
    this.update('accepted', '起動要求を受け付けました。現在の状態を確認しています。', true);
    queueMicrotask(() => { void this.run(device, id); });
    return { delivery: 'accepted' };
  }

  async run(device, id) {
    let result;
    try {
      result = await this.check(this.gpu);
      if (result.phase === 'unreachable') {
        await this.send(this.gpu);
        this.update('wol_sent', 'WoL パケットを送信しました。', true);
        this.store.audit(device.id, 'power.wol', 'gpu', id, 'sent');
        await delay(2000);
      }
      const deadline = Date.now() + this.gpu.deadlineMs;
      while (!['ready', 'auth_failed'].includes(result.phase) && Date.now() < deadline) {
        const phase = result.phase === 'unreachable' ? 'boot_wait' : result.phase;
        this.update(phase, result.detail, true);
        await delay(1500);
        result = await this.check(this.gpu);
      }
      if (!['ready', 'auth_failed'].includes(result.phase)) {
        result = { phase: 'timeout', detail: `起動確認がタイムアウトしました。最後の状態: ${result.detail}` };
      }
    } catch {
      result = { phase: 'failed', detail: 'WoL 送信または起動確認に失敗しました。' };
    }
    this.nextRefresh = Date.now() + 60_000;
    this.update(result.phase, result.detail);
    this.store.result(id, { delivery: result.phase });
    this.store.audit(device.id, 'power.result', 'gpu', id, result.phase);
  }
}
