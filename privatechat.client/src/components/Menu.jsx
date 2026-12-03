import { useEffect, useState } from 'react'
import Avatar from './Avatar'
import WallpaperPicker from './WallpaperPicker'
import { IconClose } from './Icons'
import { disablePush, enablePush, getPushSubscription, pushSupported } from '../lib/push'
import { biometricLabel, listPasskeys, passkeysAvailable, registerPasskey, removePasskey } from '../lib/passkey'
import { formatDay } from '../lib/format'

/** Settings → turn fingerprint / face sign-in on for this device, and manage registered devices. */
function PasskeySettings() {
  const [available, setAvailable] = useState(false)
  const [devices, setDevices] = useState(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  useEffect(() => {
    passkeysAvailable().then(setAvailable)
    listPasskeys()
      .then(setDevices)
      .catch(() => setDevices([]))
  }, [])

  const add = async () => {
    setBusy(true)
    setMsg('')
    try {
      const d = await registerPasskey()
      setDevices((list) => [...(list || []), d])
      setMsg(`${biometricLabel()} sign-in is on for this device.`)
    } catch (e) {
      setMsg(e.message)
    } finally {
      setBusy(false)
    }
  }

  const remove = async (d) => {
    if (!confirm(`Stop allowing "${d.name}" to sign in with fingerprint / face?`)) return
    setBusy(true)
    setMsg('')
    try {
      await removePasskey(d.id)
      setDevices((list) => list.filter((x) => x.id !== d.id))
    } catch (e) {
      setMsg(e.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="passkeys">
      <div className="menu-item">
        <div>
          <strong>Fingerprint &amp; face sign-in</strong>
          <p className="muted small">
            {available
              ? `Sign in with ${biometricLabel()} instead of Google. Your fingerprint and face never leave this device.`
              : 'This device or browser has no fingerprint, face or Windows Hello sign-in.'}
          </p>
        </div>
        <button className="btn-secondary" onClick={add} disabled={busy || !available}>
          Set up
        </button>
      </div>
      {devices?.length > 0 && (
        <ul className="passkey-list" aria-label="Devices that can sign in with fingerprint or face">
          {devices.map((d) => (
            <li key={d.id}>
              <span>
                🔐 {d.name}
                <span className="muted small"> · {d.lastUsedAt ? `last used ${formatDay(d.lastUsedAt).toLowerCase()}` : `added ${formatDay(d.createdAt).toLowerCase()}`}</span>
              </span>
              <button className="btn-link" onClick={() => remove(d)} disabled={busy} aria-label={`Remove ${d.name}`}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
      {msg && <p className="small menu-msg">{msg}</p>}
    </div>
  )
}

export default function Menu({ client, me, config, onClose, onLogout }) {
  const [pushOn, setPushOn] = useState(false)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')

  useEffect(() => {
    getPushSubscription().then((s) => setPushOn(!!s)).catch(() => {})
  }, [])

  const togglePush = async () => {
    setBusy(true)
    setMsg('')
    try {
      if (pushOn) {
        await disablePush()
        setPushOn(false)
      } else {
        await enablePush(config?.vapidPublicKey)
        setPushOn(true)
        setMsg('Notifications enabled.')
      }
    } catch (e) {
      setMsg(e.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Settings" onClick={(e) => e.stopPropagation()}>
        <button className="icon-btn modal-close" onClick={onClose} aria-label="Close">
          <IconClose />
        </button>
        <div className="contact-head">
          <Avatar user={me} size={72} />
          <h2>{me.name}</h2>
          <p className="muted">{me.email}</p>
        </div>

        <div className="menu-item">
          <div>
            <strong>Notifications</strong>
            <p className="muted small">
              {pushSupported()
                ? 'Get notified about new messages when the app is closed. Notifications never include message text.'
                : 'Not available in this browser. On iPhone: Share → Add to Home Screen, then open the app from there.'}
            </p>
          </div>
          <button className={`switch ${pushOn ? 'on' : ''}`} onClick={togglePush} disabled={busy || !pushSupported()} aria-pressed={pushOn} aria-label="Toggle notifications">
            <span />
          </button>
        </div>
        {msg && <p className="small menu-msg">{msg}</p>}

        {config?.passkeysEnabled && <PasskeySettings />}

        <WallpaperPicker client={client} scope="default" wallpaperVersion={client.wallpaperVersion} />

        <div className="menu-item">
          <div>
            <strong>Install the app</strong>
            <p className="muted small">
              Android (Chrome): menu ⋮ → Install app. iPhone (Safari): Share → Add to Home Screen.
            </p>
          </div>
        </div>

        <button className="btn-secondary wide" onClick={onLogout}>
          Sign out
        </button>
        <p className="muted small center">Your chat history stays on this phone after signing out.</p>
      </div>
    </div>
  )
}
