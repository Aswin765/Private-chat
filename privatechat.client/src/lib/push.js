// Service worker registration + Web Push subscription.
import { api } from './api'

export function pushSupported() {
  return 'serviceWorker' in navigator && 'PushManager' in window && typeof Notification !== 'undefined'
}

export async function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return null
  try {
    return await navigator.serviceWorker.register('/sw.js')
  } catch (e) {
    console.warn('Service worker registration failed', e)
    return null
  }
}

function urlBase64ToUint8Array(base64) {
  const padding = '='.repeat((4 - (base64.length % 4)) % 4)
  const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'))
  return Uint8Array.from(raw, (c) => c.charCodeAt(0))
}

// Note: never await `navigator.serviceWorker.ready` when no worker is registered (e.g. `npm run dev`) –
// it never resolves and would hang sign-out.
async function getRegistration({ create = false } = {}) {
  if (!('serviceWorker' in navigator)) return null
  const reg = await navigator.serviceWorker.getRegistration()
  if (reg || !create) return reg ?? null
  await navigator.serviceWorker.register('/sw.js')
  return navigator.serviceWorker.ready
}

export async function getPushSubscription() {
  if (!pushSupported()) return null
  const reg = await getRegistration()
  return reg ? reg.pushManager.getSubscription() : null
}

export async function enablePush(vapidPublicKey) {
  if (!pushSupported()) throw new Error('Notifications are not supported here. On iPhone, add the app to your Home Screen first.')
  if (!vapidPublicKey) throw new Error('Push notifications are not configured on the server.')

  const permission = await Notification.requestPermission()
  if (permission !== 'granted') throw new Error('Notification permission was not granted.')

  const reg = await getRegistration({ create: true })
  let sub = await reg.pushManager.getSubscription()
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
    })
  }
  const json = sub.toJSON()
  await api('/api/push/subscribe', {
    method: 'POST',
    body: { endpoint: json.endpoint, p256dh: json.keys.p256dh, auth: json.keys.auth },
  })
  return sub
}

export async function disablePush() {
  const sub = await getPushSubscription()
  if (!sub) return
  await api('/api/push/unsubscribe', { method: 'POST', body: { endpoint: sub.endpoint } }).catch(() => {})
  await sub.unsubscribe()
}

/**
 * Silently (re-)registers this device for push when notifications are already allowed. Runs on every
 * app start, so notifications keep working after signing out and back in, after the browser rotates
 * the subscription, or after the server dropped an expired one. Never prompts and never throws.
 */
export async function ensurePush(vapidPublicKey) {
  try {
    if (!pushSupported() || !vapidPublicKey || Notification.permission !== 'granted') return
    await enablePush(vapidPublicKey)
  } catch (e) {
    console.warn('Could not register for push notifications', e)
  }
}
