import { createSocket } from 'node:dgram';
import { readFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { Problem, stamp } from './store.mjs';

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
  constructor(store, gpu, check = probe, send = magicPacket) {
    this.store = store;
    this.gpu = gpu;
    this.check = check;
    this.send = send;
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
