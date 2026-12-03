import { useEffect, useReducer, useRef, useState } from 'react'
import Avatar from './Avatar'
import { IconHangup, IconLock, IconMic, IconMicOff, IconPhone, IconSwitchCamera, IconVideo, IconVideoOff } from './Icons'
import { playTone } from '../lib/ringtone'

function Media({ stream, muted = false, video, className, mirrored }) {
  const ref = useRef(null)
  useEffect(() => {
    const el = ref.current
    if (!el || !stream) return
    if (el.srcObject !== stream) el.srcObject = stream
    el.play?.().catch(() => {})
  }, [stream])
  if (video)
    return <video ref={ref} className={`${className} ${mirrored ? 'mirrored' : ''}`} autoPlay playsInline muted={muted} />
  return <audio ref={ref} autoPlay />
}

function useTimer(active, since) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [active])
  if (!active || !since) return ''
  const s = Math.max(0, Math.floor((now - since) / 1000))
  const h = Math.floor(s / 3600)
  const mm = String(Math.floor((s % 3600) / 60)).padStart(h ? 2 : 1, '0')
  return `${h ? `${h}:` : ''}${mm}:${String(s % 60).padStart(2, '0')}`
}

const ENDED_TEXT = {
  completed: 'Call ended',
  cancelled: 'Call cancelled',
  declined: 'Call declined',
  'no-answer': 'No answer',
  busy: 'Busy on another call',
  missed: 'Missed call',
  failed: 'Call failed – connection problem',
}

export default function CallScreen({ client }) {
  const calls = client.calls
  const [, rerender] = useReducer((x) => x + 1, 0)
  const [error, setError] = useState('')

  useEffect(() => {
    calls.addEventListener('change', rerender)
    return () => calls.removeEventListener('change', rerender)
  }, [calls])

  const call = calls.call
  const state = call?.state

  // Ring while we are being called; ring-back tone while their phone rings.
  useEffect(() => {
    if (state === 'incoming') return playTone('incoming')
    if (state === 'ringing') return playTone('ringback')
  }, [state])

  const timer = useTimer(state === 'active', call?.connectedAt)

  if (!call) return null
  const peer = client.contacts.get(call.peerId) || { name: 'Unknown' }
  const remoteHasVideo = call.video && call.remoteStream?.getVideoTracks().some((t) => t.readyState === 'live')
  const showVideo = call.video && (state === 'active' || state === 'connecting') && remoteHasVideo

  let status
  if (state === 'outgoing') status = call.peerOnline === false ? 'Calling… (notifying their phone)' : 'Calling…'
  else if (state === 'ringing') status = 'Ringing…'
  else if (state === 'incoming') status = `Incoming ${call.video ? 'video' : 'voice'} call`
  else if (state === 'connecting') status = 'Connecting…'
  else if (state === 'active') status = call.reconnecting ? 'Reconnecting…' : timer
  else status = ENDED_TEXT[call.result] || 'Call ended'

  const act = (fn) => async () => {
    setError('')
    try {
      await fn()
    } catch (e) {
      setError(e.message)
    }
  }

  return (
    <div className={`call-screen ${showVideo ? 'with-video' : ''}`} role="dialog" aria-modal="true" aria-label={`Call with ${peer.name}`}>
      {/* Remote media: full-screen video, or a hidden audio element for voice calls. */}
      {call.remoteStream && <Media stream={call.remoteStream} video={call.video} className="remote-video" />}

      {(!showVideo || state !== 'active') && (
        <div className="call-info">
          <Avatar user={peer} size={112} />
          <h2>{peer.name}</h2>
          <p className="call-status" aria-live="polite">
            {status}
          </p>
          <p className="call-e2e">
            <IconLock /> End-to-end encrypted
          </p>
        </div>
      )}
      {showVideo && state === 'active' && (
        <div className="call-top">
          <strong>{peer.name}</strong>
          <span>{status}</span>
        </div>
      )}

      {call.video && call.localStream && state !== 'ended' && (
        <Media stream={call.localStream} video muted className={`local-video ${call.cameraOff ? 'off' : ''}`} mirrored={call.facing === 'user'} />
      )}

      {error && (
        <p className="call-error" role="alert">
          {error}
        </p>
      )}

      <div className="call-controls">
        {state === 'incoming' ? (
          <>
            <button className="call-btn decline" onClick={() => calls.decline()} aria-label="Decline">
              <IconHangup />
            </button>
            <button className="call-btn accept" onClick={act(() => calls.accept())} aria-label="Accept">
              {call.video ? <IconVideo /> : <IconPhone />}
            </button>
          </>
        ) : state === 'ended' ? null : (
          <>
            <button className={`call-btn ${call.muted ? 'on' : ''}`} onClick={() => calls.toggleMute()} aria-label={call.muted ? 'Unmute' : 'Mute'} aria-pressed={call.muted}>
              {call.muted ? <IconMicOff /> : <IconMic />}
            </button>
            {call.video && (
              <>
                <button
                  className={`call-btn ${call.cameraOff ? 'on' : ''}`}
                  onClick={() => calls.toggleCamera()}
                  aria-label={call.cameraOff ? 'Turn camera on' : 'Turn camera off'}
                  aria-pressed={call.cameraOff}
                >
                  {call.cameraOff ? <IconVideoOff /> : <IconVideo />}
                </button>
                <button className="call-btn" onClick={() => calls.switchCamera()} aria-label="Switch camera">
                  <IconSwitchCamera />
                </button>
              </>
            )}
            <button className="call-btn decline" onClick={() => calls.hangup()} aria-label="End call">
              <IconHangup />
            </button>
          </>
        )}
      </div>
    </div>
  )
}
