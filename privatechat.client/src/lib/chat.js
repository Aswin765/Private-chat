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
import { getMessages, getPendingOutgoing, openLocalDb, touchChat } from './db'

const STATUS_RANK = { pending: 0, failed: 0, sent: 1, delivered: 2, read: 3 }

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
  }

  // ---------- lifecycle ----------

  async init() {
    this.db = await openLocalDb(this.me.id)
    await this._ensureIdentity()
    for (const c of await this.db.getAll('contacts')) this.contacts.set(c.id, c)
  }

  async start() {
    this.connection = new signalR.HubConnectionBuilder()
      .withUrl(`${API_URL}/hubs/chat`, { accessTokenFactory: () => getAccessToken(), withCredentials: false })
      .withAutomaticReconnect({ nextRetryDelayInMilliseconds: (ctx) => Math.min(30_000, 1000 * 2 ** ctx.previousRetryCount) })
      .configureLogging(signalR.LogLevel.Warning)
      .build()

    this.connection.on('envelope', (env) => this._processEnvelopes([env]))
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
      this._afterConnect()
    })
    this.connection.onclose(() => {
      this._setState('disconnected')
      // automatic reconnect gave up (e.g. server asleep on the free plan) – keep trying slowly
      this._retryTimer = setTimeout(() => this._connect(), 15_000)
    })

    this._onOnline = () => this.connection.state === 'Disconnected' && this._connect()
    window.addEventListener('online', this._onOnline)

    await this.loadContacts().catch(() => {})
    await this._connect()
  }

  async stop() {
    clearTimeout(this._retryTimer)
    window.removeEventListener('online', this._onOnline)
    if (this.connection) {
      this.connection.onclose(() => {})
      await this.connection.stop().catch(() => {})
    }
    this.db?.close()
  }

  async _connect() {
    clearTimeout(this._retryTimer)
    if (this.connection.state !== 'Disconnected') return
    this._setState('connecting')
    try {
      await this.connection.start()
      this._setState('connected')
      await this._afterConnect()
    } catch {
      this._setState('disconnected')
      this._retryTimer = setTimeout(() => this._connect(), 10_000)
    }
  }

  async _afterConnect() {
    try {
      const ids = await this.connection.invoke('Online')
      this.online = new Set(ids)
      this._emit('presence')
      await this.loadContacts()
      await this.syncPending()
      await this.flushOutbox()
    } catch (e) {
      console.warn('sync failed', e)
    }
  }

  // ---------- identity & contacts ----------

  async _ensureIdentity() {
    let identity = await this.db.get('identity', 'self')
    if (!identity) {
      identity = await generateIdentity()
      await this.db.put('identity', identity, 'self')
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

  async loadContacts() {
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
        await this._addSystemMessage(u.id, `${u.name}'s security code changed (new phone or reinstalled app). Verify it in contact info.`)
      }
      if (!contact.pinnedKey && u.publicKey) contact.pinnedKey = u.publicKey
      this.contacts.set(u.id, contact)
      await this.db.put('contacts', contact)
    }
    this._emit('contacts')
  }

  async setVerified(peerId, verified) {
    const c = this.contacts.get(peerId)
    if (!c) return
    c.verified = verified
    c.keyChanged = false
    await this.db.put('contacts', c)
    this._emit('contacts')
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

    for (const env of envelopes) {
      try {
        if (!this.contacts.has(env.from)) await this.loadContacts()
        const body = await this._decryptFrom(env)

        if (env.kind === 'rcpt' && body.t === 'rcpt') {
          await this._applyReceipt(env.from, body.ids || [], body.s)
        } else if (env.kind === 'msg' && (body.t === 'text' || body.t === 'file')) {
          const isNew = await this._storeIncoming(env, body)
          if (!delivered.has(env.from)) delivered.set(env.from, [])
          delivered.get(env.from).push(body.id)
          if (isNew) this._notifyLocal(env.from, body)
        }
      } catch (e) {
        console.warn('Could not decrypt envelope', e)
        if (env.kind === 'msg') {
          await this._addSystemMessage(env.from, '⚠️ A message could not be decrypted (the security code may have changed).')
        }
      }
      ack.push(env.id) // always ack – an undecryptable envelope would otherwise be retried forever
    }

    if (ack.length) await this.connection.invoke('Ack', ack).catch(() => {})
    for (const [peerId, ids] of delivered) {
      const status = this.activePeer === peerId && document.visibilityState === 'visible' ? 'read' : 'delivered'
      await this._sendReceipt(peerId, ids, status)
      if (status === 'read') await this._markLocalRead(peerId)
    }
    this._emit('messages')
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

  async sendText(peerId, text) {
    text = text.trim()
    if (!text) return
    const msg = { id: crypto.randomUUID(), peerId, dir: 'out', type: 'text', text: text.slice(0, 10_000), ts: Date.now(), status: 'pending' }
    await this.db.put('messages', msg)
    await touchChat(this.db, msg)
    this._emit('messages')
    this.flushOutbox()
  }

  async sendFile(peerId, file, caption = '', maxBytes = 5 * 1024 * 1024) {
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
    }
    await this.db.put('messages', msg)
    await touchChat(this.db, msg)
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
      const key = await this._sharedKey(m.peerId)
      if (!key) continue // contact hasn't finished setting up yet – keep it queued
      try {
        const body = { t: m.type, id: m.id, ts: m.ts, text: m.text }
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
  }

  async _setStatus(id, status) {
    const m = await this.db.get('messages', id)
    if (!m) return
    if (status === 'failed' || STATUS_RANK[status] > (STATUS_RANK[m.status] ?? 0)) {
      m.status = status
      await this.db.put('messages', m)
      this._emit('messages')
    }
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

  getMessages(peerId) {
    return getMessages(this.db, peerId)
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
    const name = this.contacts.get(peerId)?.name || 'PrivateChat'
    const text = body.t === 'file' ? '📎 Attachment' : body.text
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
