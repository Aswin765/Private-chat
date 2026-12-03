// REST client + session handling (short-lived access token, rotating refresh token).

export const API_URL = (import.meta.env.VITE_API_URL || 'http://localhost:5099').replace(/\/$/, '')

const SESSION_KEY = 'pc.session'
const listeners = new Set()

export function onSessionChange(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function getSession() {
  try {
    return JSON.parse(localStorage.getItem(SESSION_KEY)) || null
  } catch {
    return null
  }
}

function setSession(session) {
  if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session))
  else localStorage.removeItem(SESSION_KEY)
  listeners.forEach((fn) => fn(session))
}

function fromAuthResponse(r) {
  return {
    accessToken: r.accessToken,
    refreshToken: r.refreshToken,
    expiresAt: new Date(r.expiresAt).getTime(),
    user: r.user,
  }
}

export class ApiError extends Error {
  constructor(status, message) {
    super(message || `Request failed (${status})`)
    this.status = status
  }
}

async function readError(res) {
  try {
    const body = await res.json()
    return body.detail || body.title || JSON.stringify(body)
  } catch {
    return res.statusText
  }
}

export async function getConfig() {
  const res = await fetch(`${API_URL}/api/config`)
  if (!res.ok) throw new ApiError(res.status, 'Could not reach the server.')
  return res.json()
}

export async function loginWithGoogle(credential) {
  const res = await fetch(`${API_URL}/api/auth/google`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ credential }),
  })
  if (!res.ok) {
    throw new ApiError(res.status, res.status === 401 ? 'Google sign-in failed. Please try again.' : await readError(res))
  }
  const session = fromAuthResponse(await res.json())
  setSession(session)
  return session
}

/** Unauthenticated JSON POST (used by the passkey sign-in steps). */
export async function postPublic(path, body) {
  const res = await fetch(`${API_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  })
  if (!res.ok) throw new ApiError(res.status, await readError(res))
  return res.json()
}

/** Finishes a fingerprint / face sign-in: the server verifies the signed challenge and returns a session. */
export async function loginWithPasskey(flowId, credential) {
  const session = fromAuthResponse(await postPublic('/api/auth/passkeys/login', { flowId, credential }))
  setSession(session)
  return session
}

let refreshing = null

async function refresh() {
  // Single-flight: concurrent callers share one refresh request (refresh tokens are one-time use).
  if (!refreshing) {
    refreshing = (async () => {
      const current = getSession()
      if (!current?.refreshToken) throw new ApiError(401, 'Not signed in')
      const res = await fetch(`${API_URL}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: current.refreshToken }),
      })
      if (res.status === 401 || res.status === 403) {
        setSession(null)
        throw new ApiError(res.status, 'Session expired. Please sign in again.')
      }
      if (!res.ok) throw new ApiError(res.status, await readError(res))
      const session = fromAuthResponse(await res.json())
      setSession(session)
      return session
    })().finally(() => {
      refreshing = null
    })
  }
  return refreshing
}

export async function getAccessToken() {
  const s = getSession()
  if (!s) throw new ApiError(401, 'Not signed in')
  if (s.expiresAt - Date.now() > 60_000) return s.accessToken
  return (await refresh()).accessToken
}

export async function api(path, { method = 'GET', body, headers = {}, raw = false } = {}) {
  const doFetch = async (token) =>
    fetch(`${API_URL}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined && !(body instanceof ArrayBuffer) && !(body instanceof Blob)
          ? { 'Content-Type': 'application/json' }
          : {}),
        ...headers,
      },
      body:
        body === undefined || body instanceof ArrayBuffer || body instanceof Blob ? body : JSON.stringify(body),
    })

  let res = await doFetch(await getAccessToken())
  if (res.status === 401) res = await doFetch((await refresh()).accessToken)
  if (!res.ok) throw new ApiError(res.status, await readError(res))
  if (raw) return res
  if (res.status === 204) return null
  const type = res.headers.get('content-type') || ''
  return type.includes('json') ? res.json() : res.text()
}

export async function logout() {
  const s = getSession()
  setSession(null)
  if (s?.refreshToken) {
    try {
      await fetch(`${API_URL}/api/auth/logout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken: s.refreshToken }),
      })
    } catch {
      /* offline – token expires anyway */
    }
  }
}

export function updateSessionUser(user) {
  const s = getSession()
  if (s) setSession({ ...s, user })
}
