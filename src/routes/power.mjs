import { Problem } from '../store.mjs';
import { send } from '../http.mjs';

export function handleWakePost(ctx, data) {
  const { res, path, store, device, power } = ctx;
  if (path !== '/api/power/start') throw new Problem(404, '操作が見つかりません。');
  if (!device.scopes.wake) throw new Problem(403, '電源操作の権限がありません。');
  if (data.confirm !== true) throw new Problem(400, 'GPU 起動の確認が必要です。');
  send(res, 202, store.request(device, data.request, 'power.start', { confirm: true },
    () => power.start(device, data.request)));
  return true;
}

export function handleDevPowerPost(ctx, data) {
  const { res, path, store, device, power } = ctx;
  if (path !== '/api/power/start' && path !== '/api/power/stop' && path !== '/api/power/refresh') {
    return false;
  }
  if (!power) throw new Problem(404, 'GPU 電源設定がありません。');
  if (path.endsWith('/refresh')) {
    send(res, 200, { power: power.refresh() });
    return true;
  }
  if (data.confirm !== true) throw new Problem(400, 'GPU 電源操作の確認が必要です。');
  if (path.endsWith('/start')) {
    send(res, 202, store.request(device, data.request, 'power.start', { confirm: true },
      () => power.start(device, data.request)));
    return true;
  }
  send(res, 202, store.request(device, data.request, 'power.stop', { confirm: true },
    () => power.stop(device, data.request)));
  return true;
}
