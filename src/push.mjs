import webPush from 'web-push';
import { Problem } from './store.mjs';

const pushHosts = ['fcm.googleapis.com', 'updates.push.services.mozilla.com', 'web.push.apple.com', 'notify.windows.com'];
const labels = { complete: '作業が完了しました', failed: '作業が失敗しました', interrupted: '作業が中断しました', waiting: 'Pi が入力を待っています' };

function validated(subscription) {
  try {
    const endpoint = new URL(subscription.endpoint);
    if (endpoint.protocol !== 'https:' || endpoint.port || endpoint.username || endpoint.password || endpoint.hash ||
        endpoint.href.length > 2048 || !pushHosts.some(host => endpoint.hostname === host || endpoint.hostname.endsWith('.' + host))) throw new Error();
    const { p256dh, auth } = subscription.keys;
    if (!/^[\w-]{87}$/.test(p256dh) || !/^[\w-]{22}$/.test(auth)) throw new Error();
    return { endpoint: endpoint.href, keys: { p256dh, auth } };
  } catch {
    throw new Problem(400, 'このプッシュ通知の購読情報には対応していません。');
  }
}

export class Push {
  constructor(store, config) {
    this.store = store;
    this.config = config;
    this.keys = store.setting('vapid', null);
    if (!this.keys) {
      this.keys = webPush.generateVAPIDKeys();
      store.save('vapid', this.keys);
    }
  }

  status(device) {
    const row = this.store.get('SELECT push,push_error FROM devices WHERE id=? AND revoked=0', device.id);
    return { subscribed: Boolean(row?.push), error: row?.push_error, publicKey: this.keys.publicKey };
  }

  subscribe(device, data) {
    const subscription = data ? JSON.stringify(validated(data)) : null;
    this.store.run('UPDATE devices SET push=?,push_error=NULL WHERE id=? AND revoked=0', subscription, device.id);
    this.store.audit(device.id, 'push.subscription', null, null, subscription ? 'enabled' : 'disabled');
    return this.status(device);
  }

  async notify(session, state) {
    const payload = JSON.stringify({ title: 'RemoteLLM', text: labels[state], url: '/?session=' + session.id });
    const devices = this.store.all('SELECT id,scopes,push FROM devices WHERE revoked=0 AND push IS NOT NULL');
    await Promise.allSettled(devices.map(async row => {
      if (!this.store.visible({ scopes: JSON.parse(row.scopes) }, session.project)) return;
      try {
        await webPush.sendNotification(JSON.parse(row.push), payload, {
          TTL: 3600, timeout: 8000,
          vapidDetails: { subject: this.config.pushSubject, ...this.keys },
        });
        this.store.run('UPDATE devices SET push_error=NULL WHERE id=? AND push=?', row.id, row.push);
      } catch (error) {
        const expired = [404, 410].includes(error.statusCode);
        const reason = expired ? '購読の期限が切れました。' : `通知を送信できませんでした（${Number(error.statusCode) || '通信エラー'}）。`;
        this.store.run('UPDATE devices SET push_error=?,push=? WHERE id=? AND push=?', reason, expired ? null : row.push, row.id, row.push);
        this.store.audit(row.id, 'push.send', session.id, null, 'failed');
      }
    }));
  }
}
