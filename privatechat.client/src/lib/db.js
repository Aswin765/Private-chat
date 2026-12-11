// On-phone database (IndexedDB). This is where the chat history lives – the server never keeps it.
import { openDB } from 'idb'

export async function openLocalDb(userId) {
  // A separate database per account, so two people sharing a browser never see each other's chats.
  // Keep this name as it is (the app's old name): changing it would lose the chat history and keys on every phone.
  return openDB(`privatechat-${userId}`, 3, {
    upgrade(db, oldVersion) {
      if (oldVersion < 1) {
        db.createObjectStore('identity') // 'self' -> { privateKey (CryptoKey), publicJwk }
        const messages = db.createObjectStore('messages', { keyPath: 'id' })
        messages.createIndex('peer_ts', ['peerId', 'ts'])
        messages.createIndex('status', 'status')
        db.createObjectStore('chats', { keyPath: 'peerId' })
        db.createObjectStore('contacts', { keyPath: 'id' })
        db.createObjectStore('files') // message id -> Blob (decrypted, local only)
      }
      if (oldVersion < 2) {
        // Control messages (e.g. "delete for everyone") waiting to be sent, so they survive going offline.
        db.createObjectStore('outbox', { keyPath: 'oid', autoIncrement: true })
      }
      if (oldVersion < 3) {
        // Chat backgrounds: 'default' or a peer id -> { blob, dim }. Never leaves the phone.
        db.createObjectStore('wallpapers')
      }
    },
  })
}

export async function getMessages(db, peerId, limit = 300) {
  const range = IDBKeyRange.bound([peerId, -Infinity], [peerId, Infinity])
  const out = []
  let cursor = await db.transaction('messages').store.index('peer_ts').openCursor(range, 'prev')
  while (cursor && out.length < limit) {
    out.push(cursor.value)
    cursor = await cursor.continue()
  }
  return out.reverse()
}

export async function getPendingOutgoing(db) {
  const all = await db.getAllFromIndex('messages', 'status', 'pending')
  return all.filter((m) => m.dir === 'out').sort((a, b) => a.ts - b.ts)
}

export async function touchChat(db, msg, { incrementUnread = false } = {}) {
  const tx = db.transaction('chats', 'readwrite')
  const chat = (await tx.store.get(msg.peerId)) || { peerId: msg.peerId, unread: 0, lastTs: 0 }
  if (msg.ts >= chat.lastTs) {
    chat.lastTs = msg.ts
    chat.lastId = msg.id
    chat.lastText = preview(msg)
    chat.lastDir = msg.dir
  }
  if (incrementUnread) chat.unread = (chat.unread || 0) + 1
  await tx.store.put(chat)
  await tx.done
}

/** "Missed voice call", "Video call · 3:12", ... */
export function callLabel(msg) {
  const c = msg.call || {}
  const kind = c.video ? 'video call' : 'voice call'
  const icon = c.video ? '🎥 ' : '📞 '
  const secs = Math.round((c.duration || 0) / 1000)
  const dur = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, '0')}`
  switch (c.result) {
    case 'completed':
      return `${icon}${kind[0].toUpperCase()}${kind.slice(1)} · ${dur}`
    case 'missed':
      return `${icon}Missed ${kind}`
    case 'declined':
      return msg.dir === 'in' ? `${icon}Declined ${kind}` : `${icon}${kind[0].toUpperCase()}${kind.slice(1)} declined`
    case 'busy':
      return `${icon}Busy – ${kind} not answered`
    case 'no-answer':
      return `${icon}No answer`
    case 'cancelled':
      return `${icon}Cancelled ${kind}`
    default:
      return `${icon}${kind[0].toUpperCase()}${kind.slice(1)} failed`
  }
}

/** Recomputes a chat's last-message preview, e.g. after messages were deleted. */
export async function refreshChatPreview(db, peerId) {
  const [last] = await getMessages(db, peerId, 1)
  const tx = db.transaction('chats', 'readwrite')
  const chat = await tx.store.get(peerId)
  if (chat) {
    if (last) Object.assign(chat, { lastTs: last.ts, lastId: last.id, lastText: preview(last), lastDir: last.dir })
    else Object.assign(chat, { lastId: null, lastText: '', lastDir: null })
    await tx.store.put(chat)
  }
  await tx.done
}

export function preview(msg) {
  if (msg.type === 'deleted') return msg.dir === 'out' ? '🚫 You deleted this message' : '🚫 This message was deleted'
  if (msg.type === 'location') return msg.loc?.live ? '📍 Live location' : '📍 Location'
  if (msg.type === 'call') return callLabel(msg)
  if (msg.type === 'locreq') return msg.dir === 'out' ? '📍 You asked for their location' : '📍 Asked for your location'
  if (msg.type === 'file' && msg.file?.mime?.startsWith('audio/')) return '🎤 ' + (msg.text || 'Voice message')
  if (msg.type === 'file') return (msg.file?.mime?.startsWith('image/') ? '📷 ' : '📎 ') + (msg.text || msg.file?.name || 'File')
  if (msg.type === 'system') return msg.text
  return msg.text || ''
}
