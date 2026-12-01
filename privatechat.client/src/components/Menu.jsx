import { useEffect, useState } from 'react'
import Avatar from './Avatar'
import WallpaperPicker from './WallpaperPicker'
import { IconClose } from './Icons'
import { disablePush, enablePush, getPushSubscription, pushSupported } from '../lib/push'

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
