import { useEffect, useRef, useState } from 'react'
import { loginWithGoogle } from '../lib/api'
import { biometricLabel, hasPasskeyHint, passkeysAvailable, signInWithPasskey } from '../lib/passkey'

const GSI_SRC = 'https://accounts.google.com/gsi/client'

function loadGoogleScript() {
  if (window.google?.accounts?.id) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const existing = document.querySelector(`script[src="${GSI_SRC}"]`)
    const script = existing || document.createElement('script')
    script.addEventListener('load', () => resolve())
    script.addEventListener('error', () => reject(new Error('Could not load Google Sign-In.')))
    if (!existing) {
      script.src = GSI_SRC
      script.async = true
      document.head.appendChild(script)
    }
  })
}

export default function Login({ config, configError, onRetry }) {
  const buttonRef = useRef(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)

  const [canPasskey, setCanPasskey] = useState(false)

  const clientId = config?.googleClientId
  const misconfigured = clientId && clientId.startsWith('PASTE-')

  useEffect(() => {
    if (!config?.passkeysEnabled) return
    let cancelled = false
    passkeysAvailable().then((ok) => !cancelled && setCanPasskey(ok))
    return () => {
      cancelled = true
    }
  }, [config?.passkeysEnabled])

  const passkeySignIn = async () => {
    setBusy(true)
    setError('')
    try {
      await signInWithPasskey()
    } catch (e) {
      setError(e.message)
      setBusy(false)
    }
  }

  const passkeyButton = canPasskey && (
    <button className={hasPasskeyHint() ? 'btn-primary passkey-btn' : 'btn-secondary passkey-btn'} onClick={passkeySignIn} disabled={busy}>
      <span aria-hidden="true">🔐</span> Sign in with {biometricLabel()}
    </button>
  )

  useEffect(() => {
    if (!clientId || misconfigured) return
    let cancelled = false
    loadGoogleScript()
      .then(() => {
        if (cancelled) return
        window.google.accounts.id.initialize({
          client_id: clientId,
          callback: async ({ credential }) => {
            setBusy(true)
            setError('')
            try {
              await loginWithGoogle(credential)
            } catch (e) {
              setError(e.message)
              setBusy(false)
            }
          },
          ux_mode: 'popup',
          auto_select: false,
          itp_support: true,
        })
        window.google.accounts.id.renderButton(buttonRef.current, {
          theme: 'filled_blue',
          size: 'large',
          shape: 'pill',
          text: 'continue_with',
          width: 280,
        })
      })
      .catch((e) => setError(e.message))
    return () => {
      cancelled = true
    }
  }, [clientId, misconfigured])

  return (
    <div className="login">
      <div className="login-card">
        <img src="/icons/icon-192.png" alt="" className="login-logo" width="88" height="88" />
        <h1>PrivateChat</h1>
        <p className="login-tag">Private messaging for people you trust.</p>

        <ul className="login-points">
          <li>🔒 Messages are end-to-end encrypted on your phone</li>
          <li>📱 Your chat history stays on your device</li>
          <li>✅ Only approved Gmail accounts can join</li>
        </ul>

        {configError ? (
          <div className="login-error">
            {configError}
            <button className="btn-secondary" onClick={onRetry}>
              Try again
            </button>
          </div>
        ) : !config ? (
          <p className="muted">Connecting to server… (the free server may take up to a minute to wake up)</p>
        ) : misconfigured ? (
          <div className="login-error">
            Google Sign-In isn&apos;t configured yet. Set <code>Auth:GoogleClientId</code> on the server (see README).
          </div>
        ) : (
          <>
            {/* Devices that already have a passkey get the biometric button first. */}
            {hasPasskeyHint() && passkeyButton}
            <div ref={buttonRef} className="google-btn" aria-busy={busy} />
            {!hasPasskeyHint() && passkeyButton}
            {canPasskey && !hasPasskeyHint() && (
              <p className="muted small">First time on this device? Sign in with Google, then turn on {biometricLabel()} in Settings.</p>
            )}
            {busy && <p className="muted">Signing in…</p>}
            {error && <div className="login-error">{error}</div>}
          </>
        )}
      </div>
    </div>
  )
}
