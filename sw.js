// 【Claude（Anthropic）制作 · 算鱼账 第一阶段】
// sw.js —— 离线：第一次联网打开时把全部文件存进手机，之后没网也能用
// 每次部署新版本，请把 VERSION 加 1，手机下次打开就会换新文件

const VERSION = 40;
const CACHE = 'suanyuzhang-v' + VERSION;
const FILES = [
  './', 'index.html', 'style.css', 'app.js', 'ui.js', 'receipts.js', 'calc.js', 'db.js', 'boats.js',
  'prices.js', 'zip.js', 'ocr.js', 'sync.js', 'manifest.json',
  'common.js', 'reads.js', 'photos.js', 'batch.js', 'slip.js', 'pages.js', 'month.js', 'boatpages.js', 'settings.js', 'login.js', 'weather.js', 'pics.js', 'voice.js',
  'icon-192.png', 'icon-512.png', 'apple-touch-icon.png',
  'sky.js', 'sky-night.svg', 'boat-day.svg', 'boat-night.svg', 'badge-96.png', 'bird.svg', 'cloud.svg', 'rain.svg', 'bolt.svg',
];

self.addEventListener('install', (e) => {
  // cache: 'reload'：绕过浏览器自己的缓存（GitHub Pages 会让旧文件留 10 分钟），新版本一定存到新文件
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k.startsWith('suanyuzhang-') && k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

// 手机通知：云端送来的内容已经解密，这里只负责显示；点通知就打开 App
const abs = (f) => new URL(f, self.registration.scope).href;
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { /* 格式不对就显示预设文字 */ }
  e.waitUntil(self.registration.showNotification(String(d.title || '算鱼账').slice(0, 60), {
    // icon = 通知右边的大图（彩色 App 图标）；badge = 状态栏小图标，Android 只看透明度，所以要白色小鱼 + 透明底
    body: String(d.body || '').slice(0, 200), icon: abs('icon-192.png'), badge: abs('badge-96.png'), lang: 'zh-CN',
    tag: d.tag || 'suanyuzhang', renotify: true, data: { url: typeof d.url === 'string' && d.url.startsWith('./') ? d.url : './' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((c) => c.url.startsWith(self.registration.scope));
    if (open) return open.navigate(url).then((c) => (c || open).focus()).catch(() => open.focus());
    return self.clients.openWindow(url);
  }));
});

// 本机开发（localhost）先用网络，方便改代码马上看到；正式网址先用缓存，没网也秒开
const DEV = ['localhost', '127.0.0.1'].includes(self.location.hostname);

// 在 WhatsApp、相册按「分享 → 算鱼账」：照片先放进缓存，再打开 App 拿出来排队（photos.js 的 pageShared）
async function takeShared(req) {
  try {
    const files = (await req.formData()).getAll('photos'), box = await caches.open('shared-photos');
    await Promise.all(files.map((f, i) => box.put(abs(`_shared/${Date.now()}-${i}`), new Response(f, { headers: { 'content-type': f.type || 'image/jpeg' } }))));
  } catch { /* 打开以后会说没有收到 */ }
  return Response.redirect(abs('./#/shared'), 303);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method === 'POST' && url.href === abs('share')) return e.respondWith(takeShared(req));
  if (req.method !== 'GET') return;
  if (url.origin !== self.location.origin) return; // 云端 Worker 的请求不缓存
  const fromCache = () => caches.match(req, { ignoreSearch: true })
    .then((hit) => hit || (req.mode === 'navigate' ? caches.match('index.html') : undefined));
  if (DEV) {
    // no-cache：每次都问服务器有没有新版，改完代码刷新就看到
    e.respondWith((req.mode === 'navigate' ? fetch(req) : fetch(req.url, { cache: 'no-cache' })).then((res) => {
      if (res.ok && FILES.some((f) => url.pathname.endsWith(f.replace('./', '/')))) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    }).catch(() => fromCache().then((r) => r || Response.error())));
    return;
  }
  e.respondWith(fromCache().then((hit) => hit || fetch(req)));
});
