// The chat engine: SignalR connection, encryption, offline outbox, receipts and file transfer.
import * as signalR from '@microsoft/signalr'
import { api, API_URL, getAccessToken } from './api'
import {
  decryptFile,
  decryptJson,
  deriveSharedKey,
  encryptFile,
  encryptJson,
  generateIdentity,
  normalizeJwk,
} from './crypto'
import { getMessages, getPendingOutgoing, openLocalDb, preview, refreshChatPreview, touchChat } from './db'
import { CallManager } from './call'
import { LiveLocation, sanitizeLocation } from './location'

const STATUS_RANK = { pending: 0, failed: 0, sent: 1, delivered: 2, read: 3 }

/** A small snapshot of the message being replied to, shown as a quote above the reply. */
function replySnapshot(m) {
  if (!m || m.type === 'system' || m.type === 'deleted') return undefined
  return { id: m.id, dir: m.dir, text: preview(m).slice(0, 200) }
}

/** Turns a message into a "This message was deleted" placeholder, dropping its content. */
function tombstone(m) {
  return { id: m.id, peerId: m.peerId, dir: m.dir, type: 'deleted', text: '', ts: m.ts, status: m.status, read: m.read }
}

export class ChatClient extends EventTarget {
  constructor(me) {
    super()
    this.me = me
    this.db = null
    this.identity = null
    this.contacts = new Map() // id -> contact (with pinned publicKey)
    this.online = new Set()
    this.typing = new Map() // peerId -> timestamp
    this.sharedKeys = new Map() // peerId -> { jwk, key }
    this.activePeer = null
    this.connectionState = 'disconnected'
    this._flushing = null
    this._lastTypingSent = 0
    this._downloads = new Set()
    this.wallpaperVersion = 0 // bumps when a wallpaper changes, so screens reload it
  }

  // ---------- lifecycle ----------

  async init() {
    this.db = await openLocalDb(this.me.id)
    await this._ensureIdentity()
    for (const c of await this.db.getAll('contacts')) this.contacts.set(c.id, c)
    this.calls = new CallManager(this)
    this.location = new LiveLocation(this)
    await this.location.resume() // keep sharing live location after a reload, if still within its time
    await this._sweepExpired()
    this._sweepTimer ??= setInterval(() => this._sweepExpired().catch(() => {}), 30_000)
  }

  async start() {
    this._stopped = false
    this._fastConnect = typeof WebSocket !== 'undefined'
    this._buildConnection()

    // Come back online immediately when the network returns or the app is reopened,
    // instead of waiting for the next scheduled retry (phones freeze background tabs).
    this._onOnline = () => {
      this.ensureConnected()
      this.calls?.onNetworkBack()
    }
    this._onVisible = () => {
      this._reportActive()
      if (document.visibilityState === 'visible') this.ensureConnected()
    }
    // Leaving the app: tell the server right away, so new messages and calls arrive as push notifications.
    this._onHide = () => this._reportActive(false)
    window.addEventListener('online', this._onOnline)
    window.addEventListener('pageshow', this._onOnline)
    window.addEventListener('pagehide', this._onHide)
    document.addEventListener('visibilitychange', this._onVisible)

    // Contacts are already loaded from this phone's storage, so connect straight away;
    // the server's contact list is refreshed once connected.
    await this._connect()
  }

  /**
   * Builds the SignalR connection. The first try goes straight to WebSockets (skipping the extra
   * "negotiate" HTTP round trip); if that fails, later tries use normal negotiation, which can fall
   * back to other transports on networks that block WebSockets.
   */
  _buildConnection() {
    const options = { accessTokenFactory: () => getAccessToken(), withCredentials: false }
    if (this._fastConnect) {
      options.transport = signalR.HttpTransportType.WebSockets
      options.skipNegotiation = true
    }
    this.connection = new signalR.HubConnectionBuilder()
      .withUrl(`${API_URL}/hubs/chat`, options)
      // Retry quickly at first (most drops are brief network blips), then every 10 s at most. Never gives up.
      .withAutomaticReconnect({ nextRetryDelayInMilliseconds: (ctx) => [0, 1000, 2000, 5000][ctx.previousRetryCount] ?? 10_000 })
      .configureLogging(signalR.LogLevel.Warning)
      .build()
    // Notice a dead connection sooner (default is 30 s); the server pings every 15 s.
    this.connection.serverTimeoutInMilliseconds = 40_000
    this.connection.keepAliveIntervalInMilliseconds = 15_000

    this.connection.on('envelope', (env) => this._processEnvelopes([env]))
    this.connection.on('signal', (from, payload) => this._onSignal(from, payload))
    this.connection.on('presence', (userId, isOnline, at) => {
      if (isOnline) this.online.add(userId)
      else {
        this.online.delete(userId)
        const c = this.contacts.get(userId)
        if (c) c.lastSeenAt = at
      }
      this._emit('presence')
    })
    this.connection.on('typing', (userId) => {
      this.typing.set(userId, Date.now())
      this._emit('typing')
      setTimeout(() => this._emit('typing'), 3500)
    })
    this.connection.on('keyChanged', (userId, jwk) => {
      if (userId === this.me.id) {
        // Our account was set up on another device (it replaced this phone's key).
        if (jwk !== this.identity.publicJwk) this._emit('replaced')
        return
      }
      this.loadContacts().then(() => this.flushOutbox())
    })
    this.connection.onreconnecting(() => this._setState('connecting'))
    this.connection.onreconnected(() => {
      this._setState('connected')
      this.calls?.onNetworkBack() // a call that dropped with the network can reconnect right away
      this._afterConnect()
    })
    this.connection.onclose(() => {
      this._setState('disconnected')
      // Closed for good (e.g. the server was asleep on the free plan) – keep trying.
      if (!this._stopped && !this._restarting) this._scheduleRetry()
    })
  }

  async stop() {
    this._stopped = true
    clearTimeout(this._retryTimer)
    clearInterval(this._sweepTimer)
    this._sweepTimer = null
    this.calls?.dispose()
    this.location?.pause()
    window.removeEventListener('online', this._onOnline)
    window.removeEventListener('pageshow', this._onOnline)
    window.removeEventListener('pagehide', this._onHide)
    document.removeEventListener('visibilitychange', this._onVisible)
    await this.connection?.stop().catch(() => {})
    this.db?.close()
  }

  /** Retries soon at first, then backs off to every 15 s while the server stays unreachable. */
  _scheduleRetry() {
    clearTimeout(this._retryTimer)
    const delay = Math.min(15_000, 1000 * 2 ** (this._failures || 0))
    this._failures = (this._failures || 0) + 1
    this._retryTimer = setTimeout(() => this._connect(), delay)
  }

  async _connect() {
    clearTimeout(this._retryTimer)
    if (this._stopped || this.connection.state !== 'Disconnected') return
    this._setState('connecting')
    try {
      await this.connection.start()
      this._failures = 0
      this._setState('connected')
      await this._afterConnect()
    } catch (e) {
      if (this._stopped) return
      this._setState('disconnected')
      if (this._fastConnect && this.connection.state === 'Disconnected') {
        // Direct WebSocket failed: use normal negotiation from now on (it picks the best transport).
        console.warn('Direct WebSocket connection failed, using negotiation', e)
        this._fastConnect = false
        this._buildConnection()
      }
      this._scheduleRetry()
    }
  }

  /**
   * Called when the app comes back to the foreground or the network returns. Reconnects right away
   * if needed; if the connection looks open, checks it really is (a phone that slept can hold a dead socket).
   */
  async ensureConnected() {
    if (this._stopped || !this.connection) return
    const state = this.connection.state
    if (state === 'Disconnected') return this._connect()
    if (state === 'Reconnecting') return this._restart()
    if (state !== 'Connected') return
    try {
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000))
      await Promise.race([this.connection.invoke('Online'), timeout])
      await this.syncPending() // pick up anything that arrived while the app was in the background
      this._emit('messages')
    } catch {
      await this._restart()
    }
  }

  async _restart() {
    if (this._restarting || this._stopped) return
    this._restarting = true
    try {
      await this.connection.stop().catch(() => {})
    } finally {
      this._restarting = false
    }
    this._failures = 0
    await this._connect()
  }

  /**
   * Tells the server whether this app is open on screen. While it isn't, the server sends push
   * notifications for new messages and calls even though the connection is still open.
   */
  _reportActive(active = document.visibilityState === 'visible') {
    if (this.connection?.state !== 'Connected') return
    this.connection.invoke('SetActive', active).catch(() => {})
  }

  async _afterConnect() {
    this._reportActive()
    try {
      // Messages first: deliver what's waiting and send what's queued, in parallel with the refreshes.
      const online = this.connection.invoke('Online').then((ids) => {
        this.online = new Set(ids)
        this._emit('presence')
      })
      const contacts = this.loadContacts().catch((e) => console.warn('contacts refresh failed', e))
      await Promise.all([online, contacts, this.syncPending(), this.flushOutbox()])
      // A contact who just finished setting up may have messages waiting for their key.
      await this.flushOutbox()
    } catch (e) {
      console.warn('sync failed', e)
    }
  }

  // ---------- identity & contacts ----------

  async _ensureIdentity() {
    let identity = await this.db.get('identity', 'self')
    if (!identity) {
      const fresh = await generateIdentity()
      try {
        // add() (not put) fails if another tab / app instance created a key meanwhile –
        // then everyone uses that one, so the phone and the server never end up with different keys.
        await this.db.add('identity', fresh, 'self')
        identity = fresh
      } catch {
        identity = await this.db.get('identity', 'self')
        if (!identity) throw new Error('Could not set up encryption on this device.')
      }
    }
    this.identity = identity
    if (!this.me.publicKey || normalizeJwk(this.me.publicKey) !== identity.publicJwk) {
      this.me = await api('/api/users/me/key', { method: 'PUT', body: { publicKey: identity.publicJwk } })
    }
  }

  /** Re-publish this phone's key after the account was used on another device. */
  async reclaimDevice() {
    this.me = await api('/api/users/me/key', { method: 'PUT', body: { publicKey: this.identity.publicJwk } })
  }

  /** Refreshes contacts from the server. Concurrent callers share one request. */
  loadContacts() {
    if (!this._loadingContacts) {
      this._loadingContacts = this._loadContacts().finally(() => {
        this._loadingContacts = null
      })
    }
    return this._loadingContacts
  }

  async _loadContacts() {
    const users = await api('/api/users/')
    for (const u of users) {
      const known = this.contacts.get(u.id)
      const contact = { ...known, ...u, pinnedKey: known?.pinnedKey ?? u.publicKey, keyChanged: known?.keyChanged ?? false }
      // Key pinning: if the server hands us a different key than before, warn the user.
      if (known?.pinnedKey && u.publicKey && normalizeJwk(known.pinnedKey) !== normalizeJwk(u.publicKey)) {
        contact.pinnedKey = u.publicKey
        contact.keyChanged = true
        contact.verified = false
        this.sharedKeys.delete(u.id)
        await this._addSystemMessage(
          u.id,
          `${u.name}'s security code changed (new phone or reinstalled app). Messages to them are on hold until you review it in contact info.`,
        )
      }
      if (!contact.pinnedKey && u.publicKey) contact.pinnedKey = u.publicKey
      this.contacts.set(u.id, contact)
      await this.db.put('contacts', contact)
    }
    this._emit('contacts')
  }

  /**
   * "Deletes" a contact from this phone: removes the chat and hides them from the list.
   * (Contacts come from the server's allow-list, so they can't be removed for real.)
   * They come back automatically when they send a new message.
   */
  async deleteContact(peerId) {
    await this.deleteChat(peerId)
    const c = this.contacts.get(peerId)
    if (!c) return
    c.hidden = true
    await this.db.put('contacts', c)
    await this.db.delete('wallpapers', peerId)
    this.wallpaperVersion++
    // Drop any queued "delete for everyone" requests to them – the chat is gone anyway.
    for (const op of await this.db.getAll('outbox')) if (op.peerId === peerId) await this.db.delete('outbox', op.oid)
    this._emit('contacts')
  }

  async _unhide(peerId) {
    const c = this.contacts.get(peerId)
    if (!c?.hidden) return
    c.hidden = false
    await this.db.put('contacts', c)
    this._emit('contacts')
  }

  /** Lets this contact see your location whenever they ask, without asking you each time. */
  async setAllowLocation(peerId, allow) {
    const c = this.contacts.get(peerId)
    if (!c) return
    c.allowLocation = !!allow
    await this.db.put('contacts', c)
    this._emit('contacts')
  }

  async setVerified(peerId, verified) {
    const c = this.contacts.get(peerId)
    if (!c) return
    c.verified = verified
    c.keyChanged = false
    await this.db.put('contacts', c)
    this._emit('contacts')
    this.flushOutbox() // anything held while the key change was unreviewed goes out now
  }

  /** Accepts a contact's new security code without marking it verified, releasing held messages. */
  acceptKeyChange(peerId) {
    return this.setVerified(peerId, false)
  }

  /**
   * True while a contact's key has changed and the user hasn't reviewed it. Nothing is encrypted to
   * an unreviewed key: if the server (or someone with a stolen token) swapped it, they get nothing.
   */
  isOnHold(peerId) {
    return !!this.contacts.get(peerId)?.keyChanged
  }

  async _sharedKey(peerId) {
    const contact = this.contacts.get(peerId)
    const jwk = contact?.pinnedKey
    if (!jwk) return null
    const cached = this.sharedKeys.get(peerId)
    if (cached?.jwk === jwk) return cached.key
    const key = await deriveSharedKey(this.identity.privateKey, jwk, this.me.id, peerId)
    this.sharedKeys.set(peerId, { jwk, key })
    return key
  }

  // ---------- receiving ----------

  async syncPending() {
    for (let i = 0; i < 20; i++) {
      const batch = await this.connection.invoke('Pending')
      if (!batch.length) break
      await this._processEnvelopes(batch)
      if (batch.length < 300) break
    }
  }

  /**
   * Decrypts with the sender's pinned key. If that fails, the sender may have just switched
   * devices and the 'keyChanged' refresh hasn't landed yet, so fetch their current key and retry once.
   */
  async _decryptFrom(env) {
    const aad = `${env.from}>${this.me.id}`
    const before = this.contacts.get(env.from)?.pinnedKey
    try {
      const key = await this._sharedKey(env.from)
      if (!key) throw new Error('No key for sender')
      return await decryptJson(key, env.payload, aad)
    } catch (e) {
      await this.loadContacts().catch(() => {})
      if (this.contacts.get(env.from)?.pinnedKey === before) throw e // key didn't change – genuinely undecryptable
      const key = await this._sharedKey(env.from)
      if (!key) throw e
      return decryptJson(key, env.payload, aad)
    }
  }

  async _processEnvelopes(envelopes) {
    const ack = []
    const delivered = new Map() // peerId -> [message ids]

    // The same envelope can arrive live and again from a sync before the ack lands: handle it once.
    this._doneEnvelopes ??= new Set()
    this._busyEnvelopes ??= new Set()
    if (this._doneEnvelopes.size > 5000) this._doneEnvelopes.clear()
    envelopes = envelopes.filter((env) => {
      if (this._busyEnvelopes.has(env.id)) return false // the other copy will ack it once stored
      if (this._doneEnvelopes.has(env.id)) {
        ack.push(env.id) // already stored – just make sure the server forgets it
        return false
      }
      this._busyEnvelopes.add(env.id)
      return true
    })
    if (!envelopes.length) {
      if (ack.length) await this.connection.invoke('Ack', ack).catch(() => {})
      return
    }
    try {
      await this._handleEnvelopes(envelopes, ack, delivered)
    } finally {
      for (const env of envelopes) {
        this._busyEnvelopes.delete(env.id)
        this._doneEnvelopes.add(env.id)
      }
    }
  }

  async _handleEnvelopes(envelopes, ack, delivered) {
    for (const env of envelopes) {
      try {
        if (!this.contacts.has(env.from)) await this.loadContacts()
        const body = await this._decryptFrom(env)

        if (env.kind === 'rcpt' && body.t === 'rcpt') {
          await this._applyReceipt(env.from, body.ids || [], body.s)
        } else if (env.kind === 'ctl' && body.t === 'del') {
          await this._applyRemoteDelete(env.from, body.ids || [])
        } else if (env.kind === 'ctl' && body.t === 'edit') {
          await this._applyRemoteEdit(env.from, body.id, body.text)
        } else if (env.kind === 'ctl' && body.t === 'react') {
          await this._applyRemoteReaction(env.from, body.id, body.e)
        } else if (env.kind === 'ctl' && body.t === 'locstop') {
          await this.location?.applyRemoteStop(env.from, body.id)
        } else if (env.kind === 'ctl' && body.t === 'locdecline') {
          await this.location?.applyDecline(env.from, body.id, body.r)
        } else if (env.kind === 'ctl' && body.t === 'timer') {
          await this.setDisappearing(env.from, body.s, { remote: true })
        } else if (env.kind === 'ctl' && body.t === 'missed') {
          await this.calls?.onRemoteMissed(env.from, body)
        } else if (env.kind === 'msg' && ['text', 'file', 'location', 'locreq'].includes(body.t)) {
          const isNew = await this._storeIncoming(env, body)
          if (!delivered.has(env.from)) delivered.set(env.from, [])
          delivered.get(env.from).push(body.id)
          if (isNew) {
            await this._unhide(env.from) // a deleted contact comes back when they write again
            // A location request is answered by the location manager (asks you, or shares if you allow it).
            if (body.t === 'locreq') this.location?.onRequest(env.from, String(body.id).slice(0, 64))
            else this._notifyLocal(env.from, body)
          }
        }
      } catch (e) {
        console.warn('Could not decrypt envelope', e)
        if (env.kind === 'msg') {
          await this._addSystemMessage(env.from, '⚠️ A message could not be decrypted (the security code may have changed).')
        }
      }
      ack.push(env.id) // always ack – an undecryptable envelope would otherwise be retried forever
    }

    // Show the new messages now; acks and receipts are network round trips the user shouldn't wait for.
    this._emit('messages')

    const reads = []
    for (const [peerId, ids] of delivered) {
      const status = this.activePeer === peerId && document.visibilityState === 'visible' ? 'read' : 'delivered'
      if (status === 'read') reads.push(this._markLocalRead(peerId))
      this._sendReceipt(peerId, ids, status).catch(() => {})
    }
    await Promise.all(reads)
    if (ack.length) await this.connection.invoke('Ack', ack).catch(() => {})
  }

  async _storeIncoming(env, body) {
    const id = String(body.id).slice(0, 64)
    if (await this.db.get('messages', id)) return false // duplicate (e.g. two open tabs)

    const msg = {
      id,
      peerId: env.from,
      dir: 'in',
      type: body.t,
      text: typeof body.text === 'string' ? body.text.slice(0, 10_000) : '',
      ts: Math.min(Number(body.ts) || Date.now(), Date.now()),
      status: 'received',
      read: false,
      forwarded: body.fwd === true || undefined,
      exp: cleanTimer(body.exp),
    }
    if (body.reply && typeof body.reply === 'object') {
      // "mine" is from the sender's point of view: their own message is an incoming one for us.
      msg.reply = { id: String(body.reply.id).slice(0, 64), dir: body.reply.mine ? 'in' : 'out', text: String(body.reply.text || '').slice(0, 200) }
    }
    if (body.t === 'location') {
      const loc = sanitizeLocation(body.loc, msg.ts)
      if (!loc) return false
      msg.loc = loc
      // Sent in answer to our "ask for location" request?
      if (typeof body.req === 'string') {
        msg.answerTo = body.req.slice(0, 64)
        await this.location?.applyAnswered(env.from, msg.answerTo)
      }
    }
    if (body.t === 'locreq') {
      msg.text = ''
      msg.req = { state: 'pending' }
    }
    if (body.t === 'file' && body.file) {
      const f = body.file
      msg.file = { aid: f.aid, key: f.key, iv: f.iv, name: String(f.name || 'file').slice(0, 200), mime: String(f.mime || 'application/octet-stream'), size: Number(f.size) || 0, local: false }
    }
    await this.db.put('messages', msg)
    const isActive = this.activePeer === env.from && document.visibilityState === 'visible'
    await touchChat(this.db, msg, { incrementUnread: !isActive })
    if (msg.file) this.downloadFile(msg.id)
    return true
  }

  async _applyReceipt(peerId, ids, status) {
    if (!STATUS_RANK[status]) return
    const tx = this.db.transaction('messages', 'readwrite')
    for (const id of ids.slice(0, 500)) {
      const m = await tx.store.get(String(id))
      if (m && m.dir === 'out' && m.peerId === peerId && STATUS_RANK[status] > (STATUS_RANK[m.status] ?? 0)) {
        m.status = status
        await tx.store.put(m)
      }
    }
    await tx.done
  }

  async _sendReceipt(peerId, ids, status) {
    if (!ids.length || this.connection?.state !== 'Connected') return
    const key = await this._sharedKey(peerId)
    if (!key) return
    for (let i = 0; i < ids.length; i += 200) {
      const payload = await encryptJson(key, { t: 'rcpt', ids: ids.slice(i, i + 200), s: status }, `${this.me.id}>${peerId}`)
      await this.connection.invoke('Send', { to: peerId, kind: 'rcpt', payload }).catch(() => {})
    }
  }

  async downloadFile(messageId) {
    if (this._downloads.has(messageId)) return
    this._downloads.add(messageId)
    try {
      const msg = await this.db.get('messages', messageId)
      if (!msg?.file || msg.file.local) return
      const res = await api(`/api/attachments/${msg.file.aid}`, { raw: true })
      const encrypted = await res.arrayBuffer()
      const plain = await decryptFile(encrypted, msg.file.key, msg.file.iv)
      if ((await this.db.get('messages', messageId))?.type !== 'file') return // deleted meanwhile
      await this.db.put('files', new Blob([plain], { type: msg.file.mime }), msg.id)
      msg.file = { ...msg.file, local: true, key: undefined, iv: undefined }
      await this.db.put('messages', msg)
      await api(`/api/attachments/${msg.file.aid}`, { method: 'DELETE' }).catch(() => {})
      this._emit('messages')
    } catch (e) {
      console.warn('File download failed', e)
      const msg = await this.db.get('messages', messageId)
      if (msg?.file && e.status === 404) {
        msg.file.missing = true
        await this.db.put('messages', msg)
        this._emit('messages')
      }
    } finally {
      this._downloads.delete(messageId)
    }
  }

  // ---------- sending ----------

  /** opts: { replyTo?: message, forwarded?: boolean } */
  async sendText(peerId, text, { replyTo, forwarded } = {}) {
    text = text.trim()
    if (!text) return
    const msg = {
      id: crypto.randomUUID(),
      peerId,
      dir: 'out',
      type: 'text',
      text: text.slice(0, 10_000),
      ts: Date.now(),
      status: 'pending',
      reply: replySnapshot(replyTo),
      forwarded: forwarded || undefined,
      exp: this._timer(peerId),
    }
    await this.db.put('messages', msg)
    await touchChat(this.db, msg)
    await this._unhide(peerId)
    this._emit('messages')
    this.flushOutbox()
  }

  async sendFile(peerId, file, caption = '', maxBytes = 5 * 1024 * 1024, { replyTo, forwarded } = {}) {
    maxBytes ||= 5 * 1024 * 1024
    if (file.size > maxBytes) throw new Error(`File is too large (max ${Math.round(maxBytes / 1024 / 1024)} MB).`)
    const id = crypto.randomUUID()
    await this.db.put('files', file, id)
    const msg = {
      id,
      peerId,
      dir: 'out',
      type: 'file',
      text: caption.trim().slice(0, 2000),
      file: { name: file.name, mime: file.type || 'application/octet-stream', size: file.size, local: true },
      ts: Date.now(),
      status: 'pending',
      reply: replySnapshot(replyTo),
      forwarded: forwarded || undefined,
      exp: this._timer(peerId),
    }
    await this.db.put('messages', msg)
    await touchChat(this.db, msg)
    await this._unhide(peerId)
    this._emit('messages')
    this.flushOutbox()
  }

  async retry(messageId) {
    const m = await this.db.get('messages', messageId)
    if (m?.status === 'failed') {
      m.status = 'pending'
      await this.db.put('messages', m)
      this._emit('messages')
      this.flushOutbox()
    }
  }

  /** Sends every queued message. Messages typed while offline wait here until we reconnect. */
  flushOutbox() {
    if (!this._flushing) {
      this._flushing = this._flush().finally(() => {
        this._flushing = null
      })
    }
    return this._flushing
  }

  async _flush() {
    const pending = await getPendingOutgoing(this.db)
    for (const m of pending) {
      if (this.connection?.state !== 'Connected') return
      if (this.isOnHold(m.peerId)) continue // security code changed – keep it queued until reviewed
      const key = await this._sharedKey(m.peerId)
      if (!key) continue // contact hasn't finished setting up yet – keep it queued
      try {
        const body = { t: m.type, id: m.id, ts: m.ts, text: m.text }
        if (m.reply) body.reply = { id: m.reply.id, mine: m.reply.dir === 'out', text: m.reply.text }
        if (m.forwarded) body.fwd = true
        if (m.exp) body.exp = m.exp
        if (m.type === 'location') body.loc = m.loc
        if (m.type === 'location' && m.answerTo) body.req = m.answerTo
        if (m.type === 'file') {
          const blob = await this.db.get('files', m.id)
          if (!blob) throw new Error('File missing')
          const encrypted = await encryptFile(await blob.arrayBuffer())
          const up = await api(`/api/attachments/?to=${m.peerId}`, {
            method: 'POST',
            body: encrypted.data,
            headers: { 'Content-Type': 'application/octet-stream' },
          })
          body.file = { aid: up.id, key: encrypted.key, iv: encrypted.iv, name: m.file.name, mime: m.file.mime, size: m.file.size }
        }
        const payload = await encryptJson(key, body, `${this.me.id}>${m.peerId}`)
        await this.connection.invoke('Send', { to: m.peerId, kind: 'msg', payload })
        await this._setStatus(m.id, 'sent')
      } catch (e) {
        console.warn('Send failed', e)
        if (this.connection?.state !== 'Connected' || e.status === 429) return // retry later
        await this._setStatus(m.id, 'failed')
      }
    }

    // Control messages ("delete for everyone"). They stay queued until the server accepts them.
    for (const op of await this.db.getAll('outbox')) {
      if (this.connection?.state !== 'Connected') return
      if (this.isOnHold(op.peerId)) continue
      const key = await this._sharedKey(op.peerId)
      if (!key) continue
      try {
        const payload = await encryptJson(key, op.body, `${this.me.id}>${op.peerId}`)
        await this.connection.invoke('Send', { to: op.peerId, kind: 'ctl', payload })
        await this.db.delete('outbox', op.oid)
      } catch (e) {
        console.warn('Control message failed', e)
        if (this.connection?.state !== 'Connected') return
      }
    }
  }

  async _setStatus(id, status) {
    // One transaction: a read receipt can arrive while "sent" is being saved, and must not be overwritten.
    const tx = this.db.transaction('messages', 'readwrite')
    const m = await tx.store.get(id)
    let changed = false
    if (m && (status === 'failed' ? m.status === 'pending' : STATUS_RANK[status] > (STATUS_RANK[m.status] ?? 0))) {
      m.status = status
      await tx.store.put(m)
      changed = true
    }
    await tx.done
    if (changed) this._emit('messages')
  }

  // ---------- reading / typing ----------

  setActivePeer(peerId) {
    this.activePeer = peerId
    if (peerId) this.markRead(peerId)
  }

  async markRead(peerId) {
    const ids = await this._markLocalRead(peerId)
    if (ids.length) await this._sendReceipt(peerId, ids, 'read')
  }

  async _markLocalRead(peerId) {
    const ids = []
    const tx = this.db.transaction(['messages', 'chats'], 'readwrite')
    const range = IDBKeyRange.bound([peerId, -Infinity], [peerId, Infinity])
    let cursor = await tx.objectStore('messages').index('peer_ts').openCursor(range)
    while (cursor) {
      const m = cursor.value
      if (m.dir === 'in' && !m.read) {
        m.read = true
        ids.push(m.id)
        await cursor.update(m)
      }
      cursor = await cursor.continue()
    }
    const chat = await tx.objectStore('chats').get(peerId)
    if (chat?.unread) {
      chat.unread = 0
      await tx.objectStore('chats').put(chat)
    }
    await tx.done
    if (ids.length || chat?.unread === 0) this._emit('messages')
    return ids
  }

  sendTyping(peerId) {
    const now = Date.now()
    if (now - this._lastTypingSent < 2500 || this.connection?.state !== 'Connected') return
    this._lastTypingSent = now
    this.connection.invoke('Typing', peerId).catch(() => {})
  }

  isTyping(peerId) {
    return Date.now() - (this.typing.get(peerId) || 0) < 3500
  }

  // ---------- queries ----------

  getMessages(peerId, limit = 300) {
    return getMessages(this.db, peerId, limit)
  }

  getChats() {
    return this.db.getAll('chats')
  }

  getFile(id) {
    return this.db.get('files', id)
  }

  async deleteChat(peerId) {
    const msgs = await getMessages(this.db, peerId, Infinity)
    const tx = this.db.transaction(['messages', 'files', 'chats'], 'readwrite')
    for (const m of msgs) {
      await tx.objectStore('messages').delete(m.id)
      if (m.type === 'file') await tx.objectStore('files').delete(m.id)
    }
    await tx.objectStore('chats').delete(peerId)
    await tx.done
    this._emit('messages')
  }

  // ---------- live signals (calls, live location) ----------

  /**
   * Sends an end-to-end encrypted signal through the server's live relay. It is never stored:
   * returns true if the peer is online right now, false otherwise.
   */
  async sendSignal(peerId, body, { ring = false } = {}) {
    if (this.connection?.state !== 'Connected') throw new Error('You are offline.')
    // Calls and live location go nowhere until a changed security code has been reviewed.
    if (this.isOnHold(peerId)) throw new Error('Their security code changed. Review it in contact info first.')
    const key = await this._sharedKey(peerId)
    if (!key) throw new Error('This contact hasn’t finished setting up The One yet.')
    const payload = await encryptJson(key, body, `${this.me.id}>${peerId}`)
    return this.connection.invoke('Signal', { to: peerId, payload, ring })
  }

  async _onSignal(from, payload) {
    try {
      if (!this.contacts.has(from)) await this.loadContacts()
      const body = await this._decryptFrom({ from, payload })
      if (body.t === 'loc') await this.location?.applyRemoteUpdate(from, body)
      else this.calls?.onSignal(from, body)
    } catch (e) {
      console.warn('Could not read signal', e)
    }
  }

  /** Adds a call to the chat history (only on this phone). Returns false if that call is already logged. */
  async addCallLog(peerId, { id, dir, video, result, duration = 0, ts = Date.now() }) {
    const missed = dir === 'in' && result === 'missed'
    const msgId = id ? `call-${id}` : crypto.randomUUID()
    if (id && (await this.db.get('messages', msgId))) return false
    const msg = { id: msgId, peerId, dir, type: 'call', text: '', ts, status: 'received', read: !missed, call: { video, result, duration } }
    await this.db.put('messages', msg)
    const isActive = this.activePeer === peerId && document.visibilityState === 'visible'
    await touchChat(this.db, msg, { incrementUnread: missed && !isActive })
    if (dir === 'in') await this._unhide(peerId) // a deleted contact comes back when they call
    this._emit('messages')
    return true
  }

  /** Every call on this phone, newest first (for the Calls tab). */
  async getCallHistory(limit = 300) {
    const out = []
    let cursor = await this.db.transaction('messages').store.openCursor()
    while (cursor) {
      if (cursor.value.type === 'call') out.push(cursor.value)
      cursor = await cursor.continue()
    }
    return out.sort((a, b) => b.ts - a.ts).slice(0, limit)
  }

  /** Queues an encrypted control message that is stored until the contact's phone receives it. */
  queueControl(peerId, body) {
    return this._queueControl(peerId, body)
  }

  /** Stores and sends a location message (used by the live-location manager). */
  async sendLocationMessage(peerId, loc, { reqId } = {}) {
    const msg = { id: crypto.randomUUID(), peerId, dir: 'out', type: 'location', text: '', ts: Date.now(), status: 'pending', loc, answerTo: reqId, exp: this._timer(peerId) }
    await this.db.put('messages', msg)
    await touchChat(this.db, msg)
    await this._unhide(peerId)
    this._emit('messages')
    this.flushOutbox()
    return msg
  }

  // ---------- deleting messages ----------

  /** Removes messages from this phone only. The other person still has their copy. */
  async deleteForMe(peerId, ids) {
    for (const id of ids) await this.location?.stop(id) // deleting a live share stops it
    const tx = this.db.transaction(['messages', 'files'], 'readwrite')
    for (const id of ids) {
      const m = await tx.objectStore('messages').get(id)
      if (!m || m.peerId !== peerId) continue
      await tx.objectStore('messages').delete(id)
      if (m.type === 'file') await tx.objectStore('files').delete(id)
    }
    await tx.done
    await refreshChatPreview(this.db, peerId)
    this._emit('messages')
  }

  /**
   * Deletes your own messages on both phones. Messages that never left this phone are simply removed;
   * sent ones become "You deleted this message" here and an encrypted delete request goes to the peer.
   */
  async deleteForEveryone(peerId, ids) {
    for (const id of ids) await this.location?.stop(id)
    const remote = []
    const tx = this.db.transaction(['messages', 'files'], 'readwrite')
    for (const id of ids) {
      const m = await tx.objectStore('messages').get(id)
      if (!m || m.peerId !== peerId || m.dir !== 'out') continue
      if (m.type === 'file') await tx.objectStore('files').delete(id)
      if (m.status === 'pending' || m.status === 'failed') {
        await tx.objectStore('messages').delete(id)
      } else {
        await tx.objectStore('messages').put(tombstone(m))
        remote.push(id)
      }
    }
    await tx.done
    if (remote.length) {
      await this._scrubReplies(peerId, remote)
      for (let i = 0; i < remote.length; i += 200) {
        await this._queueControl(peerId, { t: 'del', ids: remote.slice(i, i + 200) }, false)
      }
    }
    await refreshChatPreview(this.db, peerId)
    this._emit('messages')
    this.flushOutbox()
  }

  /** Queues an encrypted control message; it is sent now, or after reconnecting. */
  async _queueControl(peerId, body, flush = true) {
    await this.db.add('outbox', { peerId, body })
    if (flush) this.flushOutbox()
  }

  // ---------- editing ----------

  /** Changes the text of one of your own messages on both phones. */
  async editMessage(peerId, id, text) {
    text = text.trim().slice(0, 10_000)
    const m = await this.db.get('messages', id)
    if (!m || m.peerId !== peerId || m.dir !== 'out' || m.type !== 'text' || !text || text === m.text) return
    m.text = text
    m.edited = Date.now()
    await this.db.put('messages', m)
    await refreshChatPreview(this.db, peerId)
    this._emit('messages')
    // Not sent yet: the outbox will simply send the new text.
    if (m.status !== 'pending' && m.status !== 'failed') await this._queueControl(peerId, { t: 'edit', id, text })
    else this.flushOutbox()
  }

  async _applyRemoteEdit(peerId, id, text) {
    if (typeof text !== 'string' || !text.trim()) return
    const m = await this.db.get('messages', String(id))
    if (!m || m.peerId !== peerId || m.dir !== 'in' || m.type !== 'text') return
    m.text = text.slice(0, 10_000)
    m.edited = Date.now()
    await this.db.put('messages', m)
    await refreshChatPreview(this.db, peerId)
  }

  // ---------- reactions ----------

  /** Sets (or with null, removes) your emoji reaction on a message. */
  async react(peerId, id, emoji) {
    const m = await this.db.get('messages', id)
    if (!m || m.peerId !== peerId || m.type === 'deleted' || m.type === 'system') return
    const mine = emoji || undefined
    if ((m.reactions?.mine || undefined) === mine) return
    m.reactions = { ...m.reactions, mine }
    await this.db.put('messages', m)
    this._emit('messages')
    await this._queueControl(peerId, { t: 'react', id, e: emoji || '' })
  }

  async _applyRemoteReaction(peerId, id, emoji) {
    const m = await this.db.get('messages', String(id))
    if (!m || m.peerId !== peerId || m.type === 'deleted' || m.type === 'system') return
    const theirs = typeof emoji === 'string' && emoji ? [...emoji].slice(0, 8).join('') : undefined
    m.reactions = { ...m.reactions, theirs }
    await this.db.put('messages', m)
  }

  // ---------- forwarding ----------

  /** Re-sends messages (text and downloaded files) to another contact, marked "Forwarded". */
  async forward(toPeerId, messages, maxBytes) {
    for (const m of [...messages].sort((a, b) => a.ts - b.ts)) {
      if (m.type === 'text') {
        await this.sendText(toPeerId, m.text, { forwarded: true })
      } else if (m.type === 'file' && m.file?.local) {
        const blob = await this.getFile(m.id)
        if (!blob) continue
        const file = new File([blob], m.file.name, { type: m.file.mime })
        await this.sendFile(toPeerId, file, m.text, maxBytes, { forwarded: true })
      }
    }
    await this._unhide(toPeerId)
  }

  // ---------- disappearing messages ----------

  /** Seconds after sending that new messages in this chat are deleted on both phones (undefined = off). */
  _timer(peerId) {
    return cleanTimer(this.contacts.get(peerId)?.timer)
  }

  /** Turns disappearing messages on or off for a chat, on both phones. */
  async setDisappearing(peerId, seconds, { remote = false } = {}) {
    const c = this.contacts.get(peerId)
    if (!c) return
    const timer = cleanTimer(seconds)
    if (cleanTimer(c.timer) === timer) return
    c.timer = timer
    await this.db.put('contacts', c)
    const who = remote ? c.name : 'You'
    await this._addSystemMessage(peerId, timer
      ? `${who} turned on disappearing messages. New messages will disappear ${timerLabel(timer)} after they're sent.`
      : `${who} turned off disappearing messages.`)
    if (!remote) await this._queueControl(peerId, { t: 'timer', s: timer || 0 })
    this._emit('contacts')
  }

  /** Deletes messages whose time is up (files too), on this phone. The other phone does the same. */
  async _sweepExpired() {
    const now = Date.now()
    const expired = []
    let cursor = await this.db.transaction('messages').store.openCursor()
    while (cursor) {
      const m = cursor.value
      if (m.exp && m.ts + m.exp * 1000 <= now) expired.push(m)
      cursor = await cursor.continue()
    }
    if (!expired.length) return
    const peers = new Set()
    for (const m of expired) {
      if (m.type === 'location') await this.location?.stop(m.id)
      peers.add(m.peerId)
    }
    const tx = this.db.transaction(['messages', 'files'], 'readwrite')
    for (const m of expired) {
      await tx.objectStore('messages').delete(m.id)
      if (m.type === 'file') await tx.objectStore('files').delete(m.id)
    }
    await tx.done
    for (const p of peers) {
      await this._scrubReplies(p, expired.filter((m) => m.peerId === p).map((m) => m.id))
      await refreshChatPreview(this.db, p)
    }
    this._emit('messages')
  }

  // ---------- wallpapers (local only) ----------

  /** The chat's own wallpaper, else the default one, else null. */
  async getWallpaper(peerId) {
    return (peerId && (await this.db.get('wallpapers', peerId))) || (await this.db.get('wallpapers', 'default')) || null
  }

  /** scope is 'default' (all chats) or a peer id. */
  getOwnWallpaper(scope) {
    return this.db.get('wallpapers', scope)
  }

  async setWallpaper(scope, { blob, dim }) {
    const current = await this.db.get('wallpapers', scope)
    const next = { blob: blob ?? current?.blob, dim: dim ?? current?.dim ?? 0.2 }
    if (!next.blob) return
    await this.db.put('wallpapers', next, scope)
    this.wallpaperVersion++
    this._emit('wallpaper')
  }

  async removeWallpaper(scope) {
    await this.db.delete('wallpapers', scope)
    this.wallpaperVersion++
    this._emit('wallpaper')
  }

  // ---------- search ----------

  /** Finds messages in a chat containing the query. Returns matches oldest-first plus the chat size. */
  async searchMessages(peerId, query) {
    const q = query.trim().toLowerCase()
    const all = await getMessages(this.db, peerId, Infinity)
    if (!q) return { matches: [], total: all.length }
    const matches = []
    all.forEach((m, index) => {
      const haystack = `${m.text || ''} ${m.type === 'file' ? m.file?.name || '' : ''}`.toLowerCase()
      if (m.type !== 'deleted' && m.type !== 'system' && haystack.includes(q)) matches.push({ id: m.id, fromEnd: all.length - index })
    })
    return { matches, total: all.length }
  }

  /** The peer deleted some of their messages for everyone. */
  async _applyRemoteDelete(peerId, ids) {
    const done = []
    for (const raw of ids.slice(0, 500)) {
      const id = String(raw)
      const m = await this.db.get('messages', id)
      if (!m || m.peerId !== peerId || m.dir !== 'in' || m.type === 'deleted') continue
      if (m.file && !m.file.local && m.file.aid) api(`/api/attachments/${m.file.aid}`, { method: 'DELETE' }).catch(() => {})
      await this.db.delete('files', id)
      await this.db.put('messages', tombstone(m))
      done.push(id)
    }
    if (done.length) {
      await this._scrubReplies(peerId, done)
      await refreshChatPreview(this.db, peerId)
    }
  }

  /** Removes the quoted text of deleted messages from replies that quoted them. */
  async _scrubReplies(peerId, ids) {
    const gone = new Set(ids)
    for (const m of await getMessages(this.db, peerId, Infinity)) {
      if (m.reply && gone.has(m.reply.id) && !m.reply.deleted) {
        m.reply = { ...m.reply, text: '', deleted: true }
        await this.db.put('messages', m)
      }
    }
  }

  // ---------- helpers ----------

  async _addSystemMessage(peerId, text) {
    const msg = { id: crypto.randomUUID(), peerId, dir: 'sys', type: 'system', text, ts: Date.now(), status: 'received', read: true }
    await this.db.put('messages', msg)
    await touchChat(this.db, msg)
    this._emit('messages')
  }

  async _notifyLocal(peerId, body) {
    if (document.visibilityState === 'visible') return
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const reg = await navigator.serviceWorker?.getRegistration()
    const name = this.contacts.get(peerId)?.name || 'The One'
    const text =
      body.t === 'file' ? '📎 Attachment' : body.t === 'location' ? '📍 Location' : body.t === 'locreq' ? '📍 Wants to see your location' : body.text
    reg?.showNotification(name, { body: text?.slice(0, 120), tag: peerId, icon: '/icons/icon-192.png', data: { peerId } })
  }

  _setState(state) {
    this.connectionState = state
    this._emit('connection')
  }

  _emit(type) {
    this.dispatchEvent(new Event(type))
    this.dispatchEvent(new Event('change'))
  }
}

/** Allowed disappearing-message times, in seconds. */
export const TIMERS = [3600, 86400, 7 * 86400, 90 * 86400]

function cleanTimer(v) {
  const n = Number(v)
  return TIMERS.includes(n) ? n : undefined
}

export function timerLabel(seconds) {
  return { 3600: '1 hour', 86400: '24 hours', [7 * 86400]: '7 days', [90 * 86400]: '90 days' }[seconds] || ''
}
