self.addEventListener('push', event => {
  event.waitUntil((async () => {
    const data = event.data?.json();
    if (!data || typeof data.text !== 'string' || !/^\/\?session=[a-f0-9-]{36}$/i.test(data.url)) return;
    await self.registration.showNotification('RemoteLLM', {
      body: data.text,
      icon: '/icon-192.png',
      tag: data.url,
      data: { url: data.url },
    });
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const target = new URL(event.notification.data.url, self.location.origin);
  if (target.origin !== self.location.origin) return;
  event.waitUntil(self.clients.openWindow(target.href));
});
