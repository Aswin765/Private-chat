import { useState } from 'react'
import { IconClose, IconPin } from '../Icons'
import { LIVE_DURATIONS } from '../../lib/location'

/** Choose: send current location once, or share live location for a while. */
export default function LocationSheet({ client, peerId, peerName, onDone, onCancel, onAsk }) {
  const [busy, setBusy] = useState(null)
  const [error, setError] = useState('')

  const share = async (ms, key) => {
    setBusy(key)
    setError('')
    try {
      await client.location.share(peerId, ms)
      onDone()
    } catch (e) {
      setError(e.message)
      setBusy(null)
    }
  }

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal location-sheet" role="dialog" aria-modal="true" aria-labelledby="loc-title" onClick={(e) => e.stopPropagation()}>
        <button className="icon-btn modal-close" onClick={onCancel} aria-label="Close">
          <IconClose />
        </button>
        <h3 id="loc-title">
          <IconPin size={18} /> Share location with {peerName}
        </h3>

        <button className="sheet-option" onClick={() => share(0, 'now')} disabled={!!busy}>
          <strong>{busy === 'now' ? 'Getting your location…' : 'Send current location'}</strong>
          <span className="muted small">One-time position, not updated.</span>
        </button>

        <p className="sheet-label">Share live location for</p>
        <div className="sheet-durations">
          {LIVE_DURATIONS.map((d) => (
            <button key={d.ms} className="btn-secondary" onClick={() => share(d.ms, d.ms)} disabled={!!busy}>
              {busy === d.ms ? 'Starting…' : d.label}
            </button>
          ))}
        </div>

        <p className="sheet-label">Where is {peerName}?</p>
        <button className="sheet-option" onClick={onAsk} disabled={!!busy}>
          <strong>Ask {peerName} for their location</strong>
          <span className="muted small">They get a request and choose whether to share.</span>
        </button>

        {error && <p className="warn small">{error}</p>}
        <p className="muted small">
          End-to-end encrypted. Live location updates only while PrivateChat is open on your screen (a browser limitation) and you
          can stop sharing at any time.
        </p>
      </div>
    </div>
  )
}
