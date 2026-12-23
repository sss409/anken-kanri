// オフラインでも開けるようにする
// 通信できるときは常に最新を取りに行き（取れたものを保存）、圏外のときだけ保存してあるものを使う
const CACHE = 'anken-kanri';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  // Google のログイン・ドライブとの通信には手を出さない
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      const res = await fetch(e.request, { cache: 'no-cache' });
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    } catch {
      return (await cache.match(e.request, { ignoreSearch: true })) ?? Response.error();
    }
  })());
});

// 公開の通知（js/share.js）を押した時。「X で共有」なら投稿画面を開き、ほかは実績公開タブを開く
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const { id, site, url } = e.notification.data ?? {};
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    if (e.action === 'share' && url) {
      wins[0]?.postMessage({ type: 'share-done', id, site });
      await self.clients.openWindow(url);
      return;
    }
    if (!wins.length) { await self.clients.openWindow(`./${id ? `#share=${id}` : '#share'}`); return; }
    wins[0].postMessage({ type: 'share-open', id });
    await wins[0].focus();
  })());
});
