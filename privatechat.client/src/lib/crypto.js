// End-to-end encryption using the browser's built-in Web Crypto API.
//
//  * Each device has an ECDH P-256 identity key pair. The private key is created NON-EXTRACTABLE,
//    so not even JavaScript on this page can read its bytes; it never leaves the phone.
//  * For each contact we derive a shared AES-256-GCM key: ECDH -> HKDF-SHA256.
//  * Every message uses a fresh random 96-bit IV, and the sender/recipient ids are bound in as
//    additional authenticated data, so a message can't be replayed in the other direction.
//  * Files are encrypted with their own random AES key, which travels inside the encrypted message.

const subtle = globalThis.crypto.subtle
const enc = new TextEncoder()
const dec = new TextDecoder()

export const b64u = {
  encode(buf) {
    const bytes = new Uint8Array(buf)
    let s = ''
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  },
  decode(str) {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4))
    const out = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
    return out
  },
}

export async function generateIdentity() {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  const jwk = await subtle.exportKey('jwk', pair.publicKey)
  return {
    privateKey: pair.privateKey,
    publicJwk: JSON.stringify({ kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }),
  }
}

/** Normalised form used for comparisons (server returns the same shape). */
export function normalizeJwk(jwkString) {
  const j = JSON.parse(jwkString)
  return JSON.stringify({ kty: 'EC', crv: 'P-256', x: j.x, y: j.y })
}

export async function deriveSharedKey(myPrivateKey, peerJwkString, myId, peerId) {
  const peerKey = await subtle.importKey('jwk', JSON.parse(peerJwkString), { name: 'ECDH', namedCurve: 'P-256' }, false, [])
  const secret = await subtle.deriveBits({ name: 'ECDH', public: peerKey }, myPrivateKey, 256)
  const hkdfKey = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey'])
  const salt = await subtle.digest('SHA-256', enc.encode([myId, peerId].sort().join('|')))
  return subtle.deriveKey(
    // Keep this label as it is (the app's old name): changing it would make every existing message unreadable.
    { name: 'HKDF', hash: 'SHA-256', salt, info: enc.encode('PrivateChat message key v1') },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function encryptJson(key, obj, aad) {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(aad) },
    key,
    enc.encode(JSON.stringify(obj)),
  )
  return `v1.${b64u.encode(iv)}.${b64u.encode(ct)}`
}

export async function decryptJson(key, payload, aad) {
  const [v, iv, ct] = payload.split('.')
  if (v !== 'v1' || !iv || !ct) throw new Error('Unknown payload format')
  const pt = await subtle.decrypt(
    { name: 'AES-GCM', iv: b64u.decode(iv), additionalData: enc.encode(aad) },
    key,
    b64u.decode(ct),
  )
  return JSON.parse(dec.decode(pt))
}

export async function encryptFile(data) {
  const key = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, data)
  const raw = await subtle.exportKey('raw', key)
  return { data: ct, key: b64u.encode(raw), iv: b64u.encode(iv) }
}

export async function decryptFile(data, keyB64, ivB64) {
  const key = await subtle.importKey('raw', b64u.decode(keyB64), 'AES-GCM', false, ['decrypt'])
  return subtle.decrypt({ name: 'AES-GCM', iv: b64u.decode(ivB64) }, key, data)
}

/**
 * "Safety number" both people can compare in person or on a call. If it matches on both phones,
 * nobody (not even the server) is sitting in the middle of the conversation.
 */
export async function safetyNumber(jwkA, jwkB) {
  const [a, b] = [normalizeJwk(jwkA), normalizeJwk(jwkB)].sort()
  const hash = new Uint8Array(await subtle.digest('SHA-256', enc.encode(a + b)))
  const groups = []
  for (let i = 0; i < 12; i++) {
    const n = ((hash[i * 2] << 8) | hash[i * 2 + 1]) % 100000
    groups.push(String(n).padStart(5, '0'))
  }
  return groups
}
