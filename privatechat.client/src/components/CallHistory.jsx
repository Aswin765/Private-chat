import { useEffect, useState } from 'react'
import Avatar from './Avatar'
import { IconCallIn, IconCallOut, IconPhone, IconVideo } from './Icons'
import { callLabel } from '../lib/db'
import { formatListTime } from '../lib/format'

/** The Calls tab: every call on this phone, newest first, with one-tap redial. */
export default function CallHistory({ client, version, onOpen }) {
  const [calls, setCalls] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    client.getCallHistory().then((list) => alive && setCalls(list))
    return () => {
      alive = false
    }
  }, [client, version])

  const redial = async (peerId, video) => {
    setError('')
    try {
      await client.calls.start(peerId, video)
    } catch (e) {
      setError(e.message)
    }
  }

  if (!calls) return <p className="empty">Loading…</p>

  return (
    <>
      {error && (
        <p className="call-history-error" role="alert">
          {error}
        </p>
      )}
      <ul className="chat-list call-history" aria-label="Call history">
        {calls.length === 0 && <li className="empty">No calls yet. Tap the phone or camera in a chat to call someone.</li>}
        {calls.map((m) => {
          const peer = client.contacts.get(m.peerId) || { id: m.peerId, name: 'Unknown' }
          const missed = m.dir === 'in' && m.call?.result === 'missed'
          const video = !!m.call?.video
          return (
            <li key={m.id} className="call-history-row">
              <button className="chat-row" onClick={() => onOpen(m.peerId)}>
                <Avatar user={peer} />
                <span className="chat-row-main">
                  <span className="chat-row-top">
                    <span className={`chat-row-name ${missed ? 'missed' : ''}`}>{peer.name}</span>
                    <span className="chat-row-time">{formatListTime(m.ts)}</span>
                  </span>
                  <span className="chat-row-bottom">
                    <span className={`chat-row-preview call-dir ${missed ? 'missed' : ''}`}>
                      {m.dir === 'in' ? <IconCallIn /> : <IconCallOut />}
                      {callLabel(m).replace(/^\S+\s/, '')}
                    </span>
                  </span>
                </span>
              </button>
              <button
                className="icon-btn call-redial"
                onClick={() => redial(m.peerId, video)}
                aria-label={`${video ? 'Video' : 'Voice'} call ${peer.name}`}
                title={`${video ? 'Video' : 'Voice'} call`}
              >
                {video ? <IconVideo size={20} /> : <IconPhone size={20} />}
              </button>
            </li>
          )
        })}
      </ul>
    </>
  )
}
