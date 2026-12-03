// Location sharing: "send current location" and "share live location" (15 min / 1 h / 8 h).
// Positions are end-to-end encrypted. The first position travels as a normal chat message; live
// updates go through the server's relay, which never stores them.
//
// Browser limitation: a web app can only read the GPS while it is open on screen. When the phone
// locks or the app is in the background, updates pause until it is opened again.

import { touchChat } from './db'

const MIN_INTERVAL_MS = 5_000 // never send more often than this
const MIN_MOVE_M = 15 // ... unless moved at least this far
const MAX_SILENCE_MS = 30_000 // ... or this long passed (so "updated x ago" stays fresh)

export const LIVE_DURATIONS = [
  { label: '15 minutes', ms: 15 * 60_000 },
  { label: '1 hour', ms: 60 * 60_000 },
  { label: '8 hours', ms: 8 * 60 * 60_000 },
]

/** Validates a location from the network. Returns null if it isn't a real coordinate. */
export function sanitizeLocation(loc, ts = Date.now()) {
  if (!loc || typeof loc !== 'object') return null
  const lat = Number(loc.lat)
  const lng = Number(loc.lng)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null
  const now = Date.now()
  const live = loc.live === true
  return {
    lat,
    lng,
    acc: Math.min(Math.max(Number(loc.acc) || 0, 0), 100_000),
    at: Math.min(Number(loc.at) || now, now),
    live,
    until: live ? Math.min(Number(loc.until) || 0, ts + 8 * 3600_000 + 60_000) : null,
  }
}

/** True while a live share is still running. */
export function isLiveNow(loc) {
  return !!loc?.live && loc.until > Date.now()
}

/** Distance in metres between two { lat, lng } points. */
export function distanceMeters(a, b) {
  const R = 6_371_000
  const rad = (d) => (d * Math.PI) / 180
  const dLat = rad(b.lat - a.lat)
  const dLng = rad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * R * Math.asin(Math.sqrt(h))
}

export function formatDistance(m) {
  if (m < 1000) return `${Math.round(m)} m`
  return `${(m / 1000).toFixed(m < 10_000 ? 1 : 0)} km`
}

function geoError(e) {
  if (e?.code === 1) return new Error('Location permission was blocked. Allow location for this site in your browser settings.')
  if (e?.code === 3) return new Error('Couldn’t get your location in time. Try again, ideally outdoors or with Wi-Fi on.')
  return new Error('Couldn’t get your location. Make sure location services are turned on.')
}

export function getCurrentPosition() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error('Location is not supported in this browser.'))
      return
    }
    navigator.geolocation.getCurrentPosition(resolve, (e) => reject(geoError(e)), {
      enableHighAccuracy: true,
      timeout: 20_000,
      maximumAge: 15_000,
    })
  })
}

export class LiveLocation {
  constructor(client) {
    this.client = client
    this.active = new Map() // message id -> { id, peerId, until, watchId, timer, lastSent }
    this.storageKey = `privatechat-live-shares-${client.me.id}`
  }

  get db() {
    return this.client.db
  }

  /** Ids of this phone's live shares that are running in a chat. */
  sharingWith(peerId) {
    return [...this.active.values()].filter((e) => e.peerId === peerId).map((e) => e.id)
  }

  /** Sends the current position once (durationMs = 0) or starts a live share. */
  async share(peerId, durationMs = 0, { reqId } = {}) {
    const pos = await getCurrentPosition()
    const now = Date.now()
    const loc = {
      lat: pos.coords.latitude,
      lng: pos.coords.longitude,
      acc: Math.round(pos.coords.accuracy || 0),
      at: now,
      live: durationMs > 0,
      until: durationMs > 0 ? now + durationMs : null,
    }
    const msg = await this.client.sendLocationMessage(peerId, loc, { reqId })
    if (loc.live) this._watch(msg)
    return msg
  }

  // ---------- asking for someone's location ----------
  //
  // Consent-based: the other person approves each request, unless they chose
  // "Let <you> see my location when they ask" for you in contact info. Either way
  // their chat shows every request and what was shared.

  /** Sends "<you> wants to see your location". Returns the request message. */
  async request(peerId) {
    const msg = { id: crypto.randomUUID(), peerId, dir: 'out', type: 'locreq', text: '', ts: Date.now(), status: 'pending', req: { state: 'waiting' } }
    await this.db.put('messages', msg)
    await touchChat(this.db, msg)
    this.client._emit('messages')
    this.client.flushOutbox()
    return msg
  }

  /** Your request to this contact that is still waiting for an answer (if any, from the last 10 minutes). */
  async waitingRequest(peerId) {
    const recent = await this.client.getMessages(peerId, 200)
    return recent.filter((m) => m.type === 'locreq' && m.dir === 'out' && m.req?.state === 'waiting' && Date.now() - m.ts < 10 * 60_000).at(-1)
  }

  /** Called when a request arrives (already stored as a 'pending' message). */
  async onRequest(peerId, id) {
    const contact = this.client.contacts.get(peerId)
    if (contact?.allowLocation) {
      await this._setRequestState(id, 'auto')
      try {
        await this.share(peerId, 0, { reqId: id })
      } catch {
        await this._setRequestState(id, 'unavailable')
        await this.client._queueControl(peerId, { t: 'locdecline', id, r: 'unavailable' })
      }
      this._notify(peerId, `📍 Shared your location with ${contact.name} (they asked – you allow this)`)
    } else {
      this._notify(peerId, `📍 ${contact?.name || 'Someone'} wants to see your location`)
    }
  }

  /** Your answer to a request: 'decline', 0 (share current location once) or a live duration in ms. */
  async respond(id, choice) {
    const m = await this.db.get('messages', id)
    if (!m || m.type !== 'locreq' || m.dir !== 'in' || m.req?.state !== 'pending') return
    if (choice === 'decline') {
      await this._setRequestState(id, 'declined')
      await this.client._queueControl(m.peerId, { t: 'locdecline', id, r: 'declined' })
      return
    }
    await this.share(m.peerId, Number(choice) || 0, { reqId: id }) // throws if location is unavailable
    await this._setRequestState(id, 'shared')
  }

  async applyAnswered(peerId, id) {
    const m = await this.db.get('messages', String(id))
    if (m?.type === 'locreq' && m.dir === 'out' && m.peerId === peerId) await this._setRequestState(m.id, 'shared')
  }

  async applyDecline(peerId, id, reason) {
    const m = await this.db.get('messages', String(id))
    if (m?.type === 'locreq' && m.dir === 'out' && m.peerId === peerId && m.req?.state === 'waiting')
      await this._setRequestState(m.id, reason === 'unavailable' ? 'unavailable' : 'declined')
  }

  async _setRequestState(id, state) {
    const m = await this.db.get('messages', id)
    if (!m || m.type !== 'locreq') return
    m.req = { ...m.req, state, at: Date.now() }
    await this.db.put('messages', m)
    this.client._emit('messages')
  }

  async _notify(peerId, body) {
    if (document.visibilityState === 'visible') return
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const reg = await navigator.serviceWorker?.getRegistration()
    reg?.showNotification('PrivateChat', { body, tag: `loc-${peerId}`, icon: '/icons/icon-192.png', data: { peerId } })
  }

  _watch(msg) {
    if (this.active.has(msg.id) || !navigator.geolocation) return
    const entry = { id: msg.id, peerId: msg.peerId, until: msg.loc.until, lastSent: { lat: msg.loc.lat, lng: msg.loc.lng, at: Date.now() } }
    entry.watchId = navigator.geolocation.watchPosition(
      (p) => this._onPosition(entry, p),
      (e) => {
        if (e.code === 1) this.stop(msg.id) // permission revoked
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 60_000 },
    )
    entry.timer = setTimeout(() => this.stop(msg.id), Math.max(0, entry.until - Date.now()))
    this.active.set(msg.id, entry)
    this._save()
    this.client._emit('location')
  }

  async _onPosition(entry, p) {
    const now = Date.now()
    const cur = { lat: p.coords.latitude, lng: p.coords.longitude }
    const since = now - entry.lastSent.at
    if (since < MIN_INTERVAL_MS) return
    if (distanceMeters(entry.lastSent, cur) < MIN_MOVE_M && since < MAX_SILENCE_MS) return
    entry.lastSent = { ...cur, at: now }

    const acc = Math.round(p.coords.accuracy || 0)
    const m = await this.db.get('messages', entry.id)
    if (!m || m.type !== 'location') {
      this._clear(entry.id) // the message was deleted
      return
    }
    m.loc = { ...m.loc, ...cur, acc, at: now }
    await this.db.put('messages', m)
    this.client._emit('messages')
    this.client.sendSignal(entry.peerId, { t: 'loc', id: entry.id, ...cur, acc, at: now }).catch(() => {})
  }

  _clear(id) {
    const e = this.active.get(id)
    if (!e) return
    navigator.geolocation?.clearWatch(e.watchId)
    clearTimeout(e.timer)
    this.active.delete(id)
    this._save()
    this.client._emit('location')
  }

  /** Ends a live share now and tells the other phone. */
  async stop(id) {
    const e = this.active.get(id)
    if (!e) return
    this._clear(id)
    const m = await this.db.get('messages', id)
    if (m?.type === 'location' && m.loc?.live) {
      m.loc = { ...m.loc, until: Math.min(m.loc.until, Date.now()) }
      await this.db.put('messages', m)
      this.client._emit('messages')
      await this.client._queueControl(e.peerId, { t: 'locstop', id })
    }
  }

  /** Stops watching the GPS without ending the shares (sign-out / app closing). */
  pause() {
    for (const e of this.active.values()) {
      navigator.geolocation?.clearWatch(e.watchId)
      clearTimeout(e.timer)
    }
    this.active.clear()
  }

  /** After a reload, continues live shares that haven't expired yet. */
  async resume() {
    let ids = []
    try {
      ids = JSON.parse(localStorage.getItem(this.storageKey) || '[]')
    } catch {
      /* ignore */
    }
    for (const id of ids) {
      const m = await this.db.get('messages', id)
      if (m?.type === 'location' && m.dir === 'out' && isLiveNow(m.loc)) this._watch(m)
    }
    this._save()
  }

  _save() {
    try {
      localStorage.setItem(this.storageKey, JSON.stringify([...this.active.keys()]))
    } catch {
      /* storage full or blocked – sharing still works until reload */
    }
  }

  // ---------- from the other phone ----------

  async applyRemoteUpdate(from, body) {
    const m = await this.db.get('messages', String(body.id))
    if (!m || m.peerId !== from || m.dir !== 'in' || m.type !== 'location' || !isLiveNow(m.loc)) return
    const loc = sanitizeLocation({ ...body, live: true, until: m.loc.until }, m.ts)
    if (!loc) return
    m.loc = { ...m.loc, lat: loc.lat, lng: loc.lng, acc: loc.acc, at: loc.at }
    await this.db.put('messages', m)
    this.client._emit('messages')
  }

  async applyRemoteStop(from, id) {
    const m = await this.db.get('messages', String(id))
    if (!m || m.peerId !== from || m.dir !== 'in' || m.type !== 'location' || !m.loc?.live) return
    m.loc = { ...m.loc, until: Math.min(m.loc.until, Date.now()) }
    await this.db.put('messages', m)
  }
}
