// App lock: ask for the device's fingerprint / face (or screen-lock PIN) whenever the app is opened,
// or brought back after being minimised – the way banking apps do.
//
// It reuses the WebAuthn passkey that fingerprint sign-in already puts on this device, so Android
// shows its own built-in fingerprint prompt. The check runs entirely on the phone (no server round
// trip), so unlocking is instant and works offline or while the free server is asleep.
//
// What it protects against: someone picking up an unlocked phone and opening, or switching back to,
// the app. Like any app lock it is a gate in front of the UI, not encryption of the data behind it.

import { getPasskeyId, registerPasskey, toB64url, toBytes } from './passkey'

const LOCK_KEY = 'pc.applock' // { userId, credId, delay } – per device, for one account

/** "Lock after" choices, in seconds. 0 = as soon as the app is minimised. */
export const LOCK_DELAYS = [
  { value: 0, label: 'Immediately when minimised' },
  { value: 60, label: 'After 1 minute in the background' },
  { value: 300, label: 'After 5 minutes in the background' },
  { value: 1800, label: 'After 30 minutes in the background' },
]

// ---------- settings ----------

/** The lock settings for this account on this device, or null if the lock is off. */
export function getLock(userId) {
  try {
    const lock = JSON.parse(localStorage.getItem(LOCK_KEY))
    return lock && lock.userId === userId && lock.credId ? lock : null
  } catch {
    return null
  }
}

const saveLock = (lock) => localStorage.setItem(LOCK_KEY, JSON.stringify(lock))

export function clearLock() {
  localStorage.removeItem(LOCK_KEY)
}

export function setLockDelay(userId, delay) {
  const lock = getLock(userId)
  if (lock) saveLock({ ...lock, delay })
}

// ---------- the fingerprint check ----------

// Opening the fingerprint prompt (and the photo picker) sends the page to the background on some
// Android versions. Those trips must not count as "the user left the app", or the lock would
// re-lock straight after unlocking.
let promptOpen = false
let promptClosedAt = 0
let pickerOpenedAt = 0

if (typeof document !== 'undefined') {
  document.addEventListener(
    'click',
    (e) => {
      if (e.target instanceof HTMLInputElement && e.target.type === 'file') pickerOpenedAt = Date.now()
    },
    true,
  )
}

/** True while the page is hidden for a reason of our own (fingerprint prompt, file picker). */
export function hiddenByUs() {
  const now = Date.now()
  return promptOpen || now - promptClosedAt < 1500 || now - pickerOpenedAt < 3000
}

function friendly(e) {
  switch (e?.name) {
    case 'NotAllowedError':
      return new Error('Fingerprint check was cancelled or not recognised. Please try again.')
    case 'SecurityError':
      return new Error('The app lock only works on the app’s own https address.')
    case 'NotSupportedError':
      return new Error('This device has no fingerprint, face or screen-lock check.')
    default:
      return new Error(e?.message || 'Fingerprint check failed.')
  }
}

const randomChallenge = () => crypto.getRandomValues(new Uint8Array(32))

/**
 * Shows the device's fingerprint prompt for `credId` (or lets the user pick a passkey when credId
 * is omitted) and checks that the device really verified the person. Resolves with the passkey id.
 */
async function verify(credId) {
  const challenge = randomChallenge()
  let cred
  promptOpen = true
  try {
    cred = await navigator.credentials.get({
      publicKey: {
        challenge,
        allowCredentials: credId ? [{ type: 'public-key', id: toBytes(credId) }] : [],
        userVerification: 'required',
        timeout: 60_000,
      },
    })
  } catch (e) {
    throw friendly(e)
  } finally {
    promptOpen = false
    promptClosedAt = Date.now()
  }
  if (!cred) throw new Error('Fingerprint check failed.')

  // The browser fills these in, so they confirm this is the answer to *our* prompt on *this* app.
  const client = JSON.parse(new TextDecoder().decode(cred.response.clientDataJSON))
  if (client.type !== 'webauthn.get' || client.challenge !== toB64url(challenge) || client.origin !== location.origin)
    throw new Error('Fingerprint check failed.')
  // Authenticator data: 32-byte RP id hash, then flags. 0x04 = "user verified" (fingerprint / face / PIN).
  const flags = new Uint8Array(cred.response.authenticatorData)[32]
  if (!(flags & 0x04)) throw new Error('This device did not check your fingerprint. Please try again.')
  return cred.id
}

/** Unlocks the app with the fingerprint. Throws with a readable message if it did not succeed. */
export async function unlock(userId) {
  const lock = getLock(userId)
  if (!lock) return
  await verify(lock.credId)
}

/** Fallback when the server has fingerprint sign-in turned off: a passkey that only this device knows. */
async function createLocalCredential(me) {
  promptOpen = true
  try {
    const cred = await navigator.credentials.create({
      publicKey: {
        challenge: randomChallenge(),
        rp: { name: 'The One' },
        user: { id: randomChallenge().slice(0, 16), name: `${me.email} (app lock)`, displayName: `${me.name} – app lock` },
        pubKeyCredParams: [
          { type: 'public-key', alg: -7 },
          { type: 'public-key', alg: -257 },
        ],
        authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'discouraged', userVerification: 'required' },
        attestation: 'none',
        timeout: 60_000,
      },
    })
    return cred.id
  } catch (e) {
    throw friendly(e)
  } finally {
    promptOpen = false
    promptClosedAt = Date.now()
  }
}

/**
 * Turns the lock on for `me` on this device, after one successful fingerprint check.
 * Uses this device's fingerprint sign-in passkey, setting one up first if there is none.
 */
export async function enableLock(me, { passkeysEnabled }) {
  let credId = getPasskeyId()
  if (credId) {
    await verify(credId)
  } else if (passkeysEnabled) {
    try {
      credId = (await registerPasskey()).credentialId
      await verify(credId)
    } catch (e) {
      // Already set up on this phone before we started remembering which passkey it was:
      // let the user pick it once, and remember it from now on.
      if (e.webauthn !== 'InvalidStateError') throw e
      credId = await verify(null)
    }
  } else {
    credId = await createLocalCredential(me)
    await verify(credId)
  }
  saveLock({ userId: me.id, credId, delay: getLock(me.id)?.delay ?? 0 })
}

/** Turns the lock off – only after the fingerprint check, so a borrowed phone can't switch it off. */
export async function disableLock(userId) {
  await unlock(userId)
  clearLock()
}
