// On-phone database (IndexedDB). This is where the chat history lives – the server never keeps it.
import { openDB } from 'idb'

export async function openLocalDb(userId) {
  // A separate database per account, so two people sharing a browser never see each other's chats.
  return openDB(`privatechat-${userId}`, 1, {
    upgrade(db) {
      db.createObjectStore('identity') // 'self' -> { privateKey (CryptoKey), publicJwk }
      const messages = db.createObjectStore('messages', { keyPath: 'id' })
      messages.createIndex('peer_ts', ['peerId', 'ts'])
      messages.createIndex('status', 'status')
      db.createObjectStore('chats', { keyPath: 'peerId' })
      db.createObjectStore('contacts', { keyPath: 'id' })
      db.createObjectStore('files') // message id -> Blob (decrypted, local only)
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

export function preview(msg) {
  if (msg.type === 'file') return (msg.file?.mime?.startsWith('image/') ? '📷 ' : '📎 ') + (msg.text || msg.file?.name || 'File')
  if (msg.type === 'system') return msg.text
  return msg.text || ''
}
