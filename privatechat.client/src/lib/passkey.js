// Fingerprint / face sign-in with WebAuthn passkeys.
//
// The phone or laptop keeps a private key that only unlocks after its own fingerprint / face check
// (or the device PIN as a fallback). The server only ever receives a public key and signatures:
// fingerprints and face data never leave the device.

import { api, ApiError, loginWithPasskey, postPublic } from './api'

const HINT_KEY = 'pc.passkey' // "this device has a passkey" – only decides which sign-in button comes first

// ---------- support ----------

/** True when this browser has a built-in fingerprint / face / Windows Hello authenticator. */
export async function passkeysAvailable() {
  try {
    return (
      typeof window !== 'undefined' &&
      !!window.PublicKeyCredential &&
      window.isSecureContext &&
      (await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable())
    )
  } catch {
    return false
  }
}

export const hasPasskeyHint = () => localStorage.getItem(HINT_KEY) === '1'
const setPasskeyHint = (on) => (on ? localStorage.setItem(HINT_KEY, '1') : localStorage.removeItem(HINT_KEY))

const ID_KEY = 'pc.passkeyId' // which passkey this device uses, so the app lock can ask for it directly
export const getPasskeyId = () => localStorage.getItem(ID_KEY)
const setPasskeyId = (id) => id && localStorage.setItem(ID_KEY, id)

/** What the device calls its unlock method, for button labels. */
export function biometricLabel() {
  const ua = navigator.userAgent
  if (/iPhone|iPad/.test(ua)) return 'Face ID / Touch ID'
  if (/Macintosh/.test(ua)) return 'Touch ID'
  if (/Windows/.test(ua)) return 'Windows Hello'
  return 'fingerprint / face'
}

// ---------- base64url <-> bytes ----------

export function toBytes(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=')
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))
}

export function toB64url(buf) {
  if (!buf) return null
  const bytes = new Uint8Array(buf instanceof ArrayBuffer ? buf : buf.buffer)
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

/** Drops null / undefined fields: browsers reject e.g. `authenticatorAttachment: null`. */
function clean(obj) {
  if (Array.isArray(obj)) return obj.map(clean)
  if (obj && typeof obj === 'object' && !(obj instanceof Uint8Array)) {
    return Object.fromEntries(
      Object.entries(obj)
        .filter(([, v]) => v !== null && v !== undefined)
        .map(([k, v]) => [k, clean(v)]),
    )
  }
  return obj
}

const descriptors = (list) => (list || []).map((d) => ({ ...d, id: toBytes(d.id) }))

function creationOptions(o) {
  return clean({
    ...o,
    challenge: toBytes(o.challenge),
    user: { ...o.user, id: toBytes(o.user.id) },
    excludeCredentials: descriptors(o.excludeCredentials),
    attestationFormats: undefined,
    hints: o.hints?.length ? o.hints : undefined,
    extensions: o.extensions && Object.keys(o.extensions).length ? o.extensions : undefined,
  })
}

function requestOptions(o) {
  return clean({
    ...o,
    challenge: toBytes(o.challenge),
    allowCredentials: descriptors(o.allowCredentials),
    hints: o.hints?.length ? o.hints : undefined,
    extensions: o.extensions && Object.keys(o.extensions).length ? o.extensions : undefined,
  })
}

function registrationJson(cred) {
  return {
    id: cred.id,
    rawId: toB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: toB64url(cred.response.clientDataJSON),
      attestationObject: toB64url(cred.response.attestationObject),
      transports: cred.response.getTransports?.() || [],
    },
    clientExtensionResults: cred.getClientExtensionResults?.() || {},
  }
}

function assertionJson(cred) {
  return {
    id: cred.id,
    rawId: toB64url(cred.rawId),
    type: cred.type,
    response: {
      clientDataJSON: toB64url(cred.response.clientDataJSON),
      authenticatorData: toB64url(cred.response.authenticatorData),
      signature: toB64url(cred.response.signature),
      userHandle: toB64url(cred.response.userHandle),
    },
    clientExtensionResults: cred.getClientExtensionResults?.() || {},
  }
}

/** Turns WebAuthn DOMExceptions into messages a person can act on. */
function friendly(e, action) {
  if (e instanceof ApiError) return e
  const err = message(e, action)
  err.webauthn = e?.name // lets callers tell "already set up" apart from other failures
  return err
}

function message(e, action) {
  switch (e?.name) {
    case 'NotAllowedError':
      return new Error(`${action} was cancelled or timed out.`)
    case 'InvalidStateError':
      return new Error('This device is already set up for fingerprint / face sign-in.')
    case 'SecurityError':
      return new Error('Fingerprint / face sign-in only works on the app’s own https address.')
    case 'NotSupportedError':
      return new Error('This device has no fingerprint, face or Windows Hello sign-in.')
    default:
      return new Error(e?.message || `${action} failed.`)
  }
}

/** A readable name for this device, shown in Settings → Fingerprint & face sign-in. */
function deviceName() {
  const ua = navigator.userAgent
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone/.test(ua)
      ? 'iPhone'
      : /iPad/.test(ua)
        ? 'iPad'
        : /Windows/.test(ua)
          ? 'Windows'
          : /Macintosh/.test(ua)
            ? 'Mac'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'device'
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /SamsungBrowser/.test(ua)
      ? 'Samsung Internet'
      : /Firefox|FxiOS/.test(ua)
        ? 'Firefox'
        : /Chrome|CriOS/.test(ua)
          ? 'Chrome'
          : /Safari/.test(ua)
            ? 'Safari'
            : 'Browser'
  return `${browser} on ${os}`
}

// ---------- flows ----------

/** Registers this device's fingerprint / face for sign-in. Requires being signed in (with Google). */
export async function registerPasskey() {
  const { flowId, options } = await api('/api/auth/passkeys/register/options', { method: 'POST', body: {} })
  let cred
  try {
    cred = await navigator.credentials.create({ publicKey: creationOptions(options) })
  } catch (e) {
    throw friendly(e, 'Setting up fingerprint / face sign-in')
  }
  const saved = await api('/api/auth/passkeys/register', {
    method: 'POST',
    body: { flowId, name: deviceName(), credential: registrationJson(cred) },
  })
  setPasskeyHint(true)
  setPasskeyId(cred.id)
  return { ...saved, credentialId: cred.id }
}

/** Signs in with the fingerprint / face of this device. */
export async function signInWithPasskey() {
  const { flowId, options } = await postPublic('/api/auth/passkeys/login/options')
  let cred
  try {
    cred = await navigator.credentials.get({ publicKey: requestOptions(options) })
  } catch (e) {
    throw friendly(e, 'Fingerprint / face sign-in')
  }
  try {
    const session = await loginWithPasskey(flowId, assertionJson(cred))
    setPasskeyId(cred.id)
    return session
  } catch (e) {
    if (e instanceof ApiError && e.status === 401) setPasskeyHint(false)
    throw e
  }
}

export const listPasskeys = () => api('/api/auth/passkeys')

export async function removePasskey(id) {
  await api(`/api/auth/passkeys/${id}`, { method: 'DELETE' })
}
