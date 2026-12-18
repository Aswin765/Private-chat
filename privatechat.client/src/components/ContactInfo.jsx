import { useEffect, useState } from 'react'
import Avatar from './Avatar'
import WallpaperPicker from './WallpaperPicker'
import { IconClose, IconLock } from './Icons'
import { safetyNumber } from '../lib/crypto'
import { TIMERS, timerLabel } from '../lib/chat'

export default function ContactInfo({ client, peerId, onClose, onDeleted }) {
  const peer = client.contacts.get(peerId)
  const [code, setCode] = useState(null)

  useEffect(() => {
    if (peer?.pinnedKey) safetyNumber(client.identity.publicJwk, peer.pinnedKey).then(setCode)
  }, [client, peer?.pinnedKey])

  if (!peer) return null

  const deleteChat = async () => {
    if (!confirm(`Delete all messages with ${peer.name} from this phone? This cannot be undone.`)) return
    await client.deleteChat(peerId)
    onDeleted()
  }

  const deleteContact = async () => {
    if (
      !confirm(
        `Delete ${peer.name} from your contacts? All messages with them are deleted from this phone. ` +
          `They will appear again if they send you a new message.`,
      )
    )
      return
    await client.deleteContact(peerId)
    onDeleted()
  }

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal" role="dialog" aria-modal="true" aria-label="Contact info" onClick={(e) => e.stopPropagation()}>
        <button className="icon-btn modal-close" onClick={onClose} aria-label="Close">
          <IconClose />
        </button>
        <div className="contact-head">
          <Avatar user={peer} size={88} />
          <h2>{peer.name}</h2>
          <p className="muted">{peer.email}</p>
        </div>

        <section className="safety">
          <h3>
            <IconLock size={16} /> Encryption
          </h3>
          {peer.keyChanged && (
            <div className="warn">
              <p>
                {peer.name}&apos;s security code changed. This is normal if they got a new phone or reinstalled the app. Compare the
                numbers below to be sure. Messages and calls to them are on hold until you accept the new code or mark it as verified.
              </p>
              <button className="btn-link" onClick={() => client.acceptKeyChange(peerId)}>
                Accept new code
              </button>
            </div>
          )}
          {code ? (
            <>
              <p className="muted small">
                Compare this safety number with {peer.name} (in person or on a call). If it matches on both phones, your chat is
                private end to end and nobody, including the server, can read it.
              </p>
              <div className="safety-grid">
                {code.map((g, i) => (
                  <span key={i}>{g}</span>
                ))}
              </div>
              <label className="check">
                <input type="checkbox" checked={!!peer.verified} onChange={(e) => client.setVerified(peerId, e.target.checked)} />
                Mark as verified
              </label>
            </>
          ) : (
            <p className="muted small">{peer.name} hasn&apos;t set up encryption yet.</p>
          )}
        </section>

        <div className="menu-item">
          <div>
            <strong>Let {peer.name} see my location when they ask</strong>
            <p className="muted small">
              {peer.allowLocation
                ? `Your phone shares your current location automatically when ${peer.name} asks, and notes it in this chat. Only while The One is open.`
                : `Off: you approve each request from ${peer.name} yourself.`}
            </p>
          </div>
          <button
            className={`switch ${peer.allowLocation ? 'on' : ''}`}
            onClick={() => client.setAllowLocation(peerId, !peer.allowLocation)}
            aria-pressed={!!peer.allowLocation}
            aria-label={`Let ${peer.name} see my location when they ask`}
          >
            <span />
          </button>
        </div>

        <div className="menu-item">
          <div>
            <strong>Disappearing messages</strong>
            <p className="muted small">
              {peer.timer
                ? `New messages disappear from both phones ${timerLabel(peer.timer)} after they're sent.`
                : 'Off: messages stay until someone deletes them.'}
            </p>
          </div>
          <select
            value={peer.timer || 0}
            onChange={(e) => client.setDisappearing(peerId, Number(e.target.value))}
            aria-label="Disappearing messages"
          >
            <option value={0}>Off</option>
            {TIMERS.map((t) => (
              <option key={t} value={t}>
                {timerLabel(t)}
              </option>
            ))}
          </select>
        </div>

        <WallpaperPicker client={client} scope={peerId} wallpaperVersion={client.wallpaperVersion} />

        <button className="btn-danger" onClick={deleteChat}>
          Delete chat from this phone
        </button>
        <button className="btn-danger" onClick={deleteContact}>
          Delete contact
        </button>
        <p className="muted small center">A deleted contact comes back when they send you a new message.</p>
      </div>
    </div>
  )
}
