import { useCallback, useEffect, useRef, useState } from 'react'
import { hiddenByUs, unlock } from '../lib/applock'
import { biometricLabel } from '../lib/passkey'
import { IconLock } from './Icons'

/**
 * Covers the app until the device's fingerprint / face / screen-lock check passes.
 * Calls (z-index above this screen) can still be answered while locked, but no chats are shown.
 */
export default function LockScreen({ me, onUnlocked, onLogout }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const busyRef = useRef(false)

  const tryUnlock = useCallback(
    async (auto) => {
      if (busyRef.current) return
      busyRef.current = true
      setBusy(true)
      setError('')
      try {
        await unlock(me.id)
        onUnlocked()
      } catch (e) {
        // An automatic prompt can be refused by the browser (no tap yet): just show the button.
        if (!auto) setError(e.message)
      } finally {
        busyRef.current = false
        setBusy(false)
      }
    },
    [me.id, onUnlocked],
  )

  // Ask straight away, like a banking app, and again whenever the user comes back to the app.
  useEffect(() => {
    // Not when the page is only coming back from our own prompt – cancelling it must not re-open it.
    const ask = () => document.visibilityState === 'visible' && !hiddenByUs() && tryUnlock(true)
    const t = setTimeout(ask, 250) // let the page settle and take focus first
    document.addEventListener('visibilitychange', ask)
    return () => {
      clearTimeout(t)
      document.removeEventListener('visibilitychange', ask)
    }
  }, [tryUnlock])

  return (
    <div className="lock-screen" role="dialog" aria-modal="true" aria-label="The One is locked">
      <div className="lock-card">
        <img src="/icons/icon-192.png" alt="" className="login-logo" width="80" height="80" />
        <h1>The One is locked</h1>
        <p className="muted">
          <IconLock /> Use your {biometricLabel()} to open your chats.
        </p>
        <button className="btn-primary passkey-btn" onClick={() => tryUnlock(false)} disabled={busy} autoFocus>
          <span aria-hidden="true">🔐</span> {busy ? 'Waiting for fingerprint…' : 'Unlock'}
        </button>
        {error && <div className="login-error">{error}</div>}
        <button
          className="btn-link lock-signout"
          onClick={() => confirm('Sign out? You can sign in again with Google. Your chat history stays on this phone.') && onLogout()}
        >
          Can’t use your fingerprint? Sign out
        </button>
      </div>
    </div>
  )
}
