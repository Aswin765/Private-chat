/* The One service worker: offline app shell + push notifications.
   Chat data is NOT cached here – it lives encrypted-in-transit / in IndexedDB only. */
const CACHE = 'theone-shell-v3'
const SHELL = ['/', '/index.html', '/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png']

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()))
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  )
})

self.addEventListener('fetch', (event) => {
  const req = event.request
  const url = new URL(req.url)
  if (req.method !== 'GET' || url.origin !== self.location.origin) return // never touch API calls

  if (req.mode === 'navigate') {
    // Network first so updates arrive quickly; fall back to the cached shell when offline.
    event.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone()
          caches.open(CACHE).then((c) => c.put('/index.html', copy))
          return res
        })
        .catch(() => caches.match('/index.html')),
    )
    return
  }

  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/icons/')) {
    // Hashed build assets never change – cache first.
    event.respondWith(
      caches.match(req).then(
        (hit) =>
          hit ||
          fetch(req).then((res) => {
            if (res.ok) {
              const copy = res.clone()
              caches.open(CACHE).then((c) => c.put(req, copy))
            }
            return res
          }),
      ),
    )
  }
})

self.addEventListener('push', (event) => {
  let data = { title: 'The One', body: 'New message' }
  try {
    data = { ...data, ...event.data.json() }
  } catch {
    /* ignore malformed payload */
  }
  event.waitUntil(showPush(data))
})

async function showPush(data) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
  // App already open and visible – it shows the message / rings itself.
  if (clients.some((c) => c.visibilityState === 'visible')) return

  const isCall = data.kind === 'call'
  const tag = data.tag || 'theone'
  let body = data.body
  let renotify = true
  if (!isCall) {
    // The app (running in the background) may already have shown this message with its text –
    // keep that text rather than replacing it with the server's generic "New message from …".
    const [existing] = await self.registration.getNotifications({ tag })
    if (existing && Date.now() - (existing.timestamp || 0) < 15_000) {
      body = existing.body
      renotify = false
    }
  }
  return self.registration.showNotification(data.title, {
    body,
    tag,
    renotify,
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    // A call keeps ringing on screen until tapped; opening the app picks up the call.
    requireInteraction: isCall,
    vibrate: isCall ? [400, 200, 400, 200, 400, 200, 400] : [200, 100, 200],
    data: { peerId: data.peerId || data.tag },
  })
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close()
  const peerId = event.notification.data?.peerId
  // "Call back" on a missed-call notification: open the chat and start the call.
  const call = event.action === 'call' ? event.notification.data?.call || 'voice' : undefined
  let target = peerId ? `/?chat=${encodeURIComponent(peerId)}` : '/'
  if (peerId && call) target += `&call=${call}`
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      const existing = clients.find((c) => new URL(c.url).origin === self.location.origin)
      if (existing) {
        existing.postMessage({ type: 'open-chat', peerId, call })
        return existing.focus()
      }
      return self.clients.openWindow(target)
    }),
  )
})
