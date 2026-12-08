import { useEffect, useReducer, useRef, useState } from 'react'
import Avatar from './Avatar'
import {
  IconChat,
  IconHangup,
  IconLock,
  IconMic,
  IconMicOff,
  IconMinimize,
  IconPhone,
  IconPip,
  IconSpeaker,
  IconSwitchCamera,
  IconVideo,
  IconVideoOff,
} from './Icons'
import { playOnce, playTone } from '../lib/ringtone'
import { QUICK_REPLIES, canChooseAudioOutput } from '../lib/call'

function Media({ stream, muted = false, video, className, mirrored, sinkId }) {
  const ref = useRef(null)
  useEffect(() => {
    const el = ref.current
    if (!el || !stream) return
    if (el.srcObject !== stream) el.srcObject = stream
    el.play?.().catch(() => {})
  }, [stream, video])
  useEffect(() => {
    const el = ref.current
    if (el && sinkId !== undefined && el.setSinkId && el.sinkId !== sinkId) el.setSinkId(sinkId).catch(() => {})
  }, [sinkId, video])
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

/** Plays the short call sounds when the call connects, drops, recovers or ends. */
function useCallSounds(call) {
  const state = call?.state
  const reconnecting = !!call?.reconnecting
  const prev = useRef({ state: undefined, reconnecting: false })
  useEffect(() => {
    const p = prev.current
    if (state === 'active' && p.state && p.state !== 'active') playOnce('connected')
    if (state === 'active' && reconnecting && !p.reconnecting) playOnce('drop')
    if (state === 'active' && !reconnecting && p.reconnecting) playOnce('connected')
    if (state === 'ended' && p.state && p.state !== 'ended') playOnce(call?.result === 'busy' ? 'busy' : 'ended')
    prev.current = { state, reconnecting }
  }, [state, reconnecting, call?.result])
}

export default function CallScreen({ client }) {
  const calls = client.calls
  const [, rerender] = useReducer((x) => x + 1, 0)
  const [error, setError] = useState('')
  const [showReplies, setShowReplies] = useState(false)
  const [outputs, setOutputs] = useState(null) // audio output menu (null = closed)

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
  useCallSounds(call)

  // Close the little menus when the call changes state.
  const stateKey = `${call?.id}:${state}`
  const [seenKey, setSeenKey] = useState(stateKey)
  if (seenKey !== stateKey) {
    setSeenKey(stateKey)
    setShowReplies(false)
    setOutputs(null)
    setError('')
  }

  const timer = useTimer(state === 'active', call?.connectedAt)

  if (!call) return null
  const peer = client.contacts.get(call.peerId) || { name: 'Unknown' }
  const remoteHasVideo = call.video && call.remoteStream?.getVideoTracks().some((t) => t.readyState === 'live' && !t.muted)
  const showVideo = call.video && (state === 'active' || state === 'connecting') && remoteHasVideo
  const hasCamera = call.localStream?.getVideoTracks().some((t) => t.readyState === 'live')
  const inCall = state === 'active' || state === 'connecting' || state === 'outgoing' || state === 'ringing'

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

  const openOutputs = act(async () => {
    const list = await calls.audioOutputs()
    if (!list.length) throw new Error('This browser can’t switch the audio output. Use your phone’s volume or Bluetooth controls.')
    setOutputs(list)
  })

  const pip = act(async () => {
    const el = document.querySelector('.call-screen .remote-video')
    if (document.pictureInPictureElement) await document.exitPictureInPicture()
    else if (el?.requestPictureInPicture) await el.requestPictureInPicture()
  })
  const canPip = showVideo && typeof document !== 'undefined' && document.pictureInPictureEnabled

  // ---------- minimised: a small bubble over the app ----------
  if (call.minimized && state !== 'incoming') {
    return (
      <div className={`call-bubble ${call.reconnecting ? 'warn' : ''}`} role="region" aria-label={`Call with ${peer.name}`}>
        {call.remoteStream && (
          <Media stream={call.remoteStream} video={showVideo} className="bubble-video" sinkId={call.sinkId} />
        )}
        <button className="call-bubble-main" onClick={() => calls.setMinimized(false)} aria-label="Return to call">
          {!showVideo && <Avatar user={peer} size={36} />}
          <span className="call-bubble-text">
            <strong>{peer.name}</strong>
            <span className="call-status">{status}</span>
          </span>
        </button>
        {state !== 'ended' && (
          <>
            <button className={`call-btn small ${call.muted ? 'on' : ''}`} onClick={() => calls.toggleMute()} aria-label={call.muted ? 'Unmute' : 'Mute'}>
              {call.muted ? <IconMicOff /> : <IconMic />}
            </button>
            <button className="call-btn small decline" onClick={() => calls.hangup()} aria-label="End call">
              <IconHangup />
            </button>
          </>
        )}
      </div>
    )
  }

  // ---------- full screen ----------
  return (
    <div className={`call-screen ${showVideo ? 'with-video' : ''}`} role="dialog" aria-modal="true" aria-label={`Call with ${peer.name}`}>
      {/* Remote media: full-screen video, or a hidden audio element for voice calls. */}
      {call.remoteStream && <Media stream={call.remoteStream} video={call.video} className="remote-video" sinkId={call.sinkId} />}

      {inCall && (
        <div className="call-corner">
          <button className="icon-btn light" onClick={() => calls.setMinimized(true)} aria-label="Minimise call" title="Minimise – keep chatting during the call">
            <IconMinimize />
          </button>
          {canPip && (
            <button className="icon-btn light" onClick={pip} aria-label="Picture in picture" title="Picture in picture">
              <IconPip />
            </button>
          )}
        </div>
      )}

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

      {call.waiting && (
        <p className="call-waiting" role="status">
          📞 {call.waiting} tried to call you – they’ll see you’re busy
        </p>
      )}

      {call.video && call.localStream && hasCamera && state !== 'ended' && (
        <Media stream={call.localStream} video muted className={`local-video ${call.cameraOff ? 'off' : ''}`} mirrored={call.facing === 'user'} />
      )}

      {error && (
        <p className="call-error" role="alert">
          {error}
        </p>
      )}

      {showReplies && (
        <div className="call-sheet" role="menu" aria-label="Reply with a message">
          {QUICK_REPLIES.map((text) => (
            <button key={text} role="menuitem" onClick={act(() => calls.declineWithMessage(text))}>
              {text}
            </button>
          ))}
          <button className="muted" onClick={() => setShowReplies(false)}>
            Cancel
          </button>
        </div>
      )}

      {outputs && (
        <div className="call-sheet" role="menu" aria-label="Play call audio on">
          {outputs.map((d, i) => (
            <button
              key={d.deviceId}
              role="menuitemradio"
              aria-checked={(call.sinkId || 'default') === d.deviceId}
              className={(call.sinkId || 'default') === d.deviceId ? 'selected' : ''}
              onClick={() => {
                calls.setAudioOutput(d.deviceId)
                setOutputs(null)
              }}
            >
              {d.label || (d.deviceId === 'default' ? 'Default' : `Output ${i + 1}`)}
            </button>
          ))}
          <button className="muted" onClick={() => setOutputs(null)}>
            Cancel
          </button>
        </div>
      )}

      <div className="call-controls">
        {state === 'incoming' ? (
          <>
            <button className="call-btn decline" onClick={() => calls.decline()} aria-label="Decline">
              <IconHangup />
            </button>
            <button className="call-btn" onClick={() => setShowReplies((v) => !v)} aria-label="Reply with a message" title="Can’t talk? Send a quick message instead">
              <IconChat />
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
            {canChooseAudioOutput && (
              <button className={`call-btn ${call.sinkId && call.sinkId !== 'default' ? 'on' : ''}`} onClick={openOutputs} aria-label="Audio output" title="Speaker / earpiece / headset">
                <IconSpeaker />
              </button>
            )}
            {call.video ? (
              <button
                className={`call-btn ${call.cameraOff ? 'on' : ''}`}
                onClick={act(() => calls.toggleCamera())}
                aria-label={call.cameraOff ? 'Turn camera on' : 'Turn camera off'}
                aria-pressed={call.cameraOff}
              >
                {call.cameraOff ? <IconVideoOff /> : <IconVideo />}
              </button>
            ) : (
              state === 'active' && (
                <button className="call-btn" onClick={act(() => calls.enableVideo())} aria-label="Switch to video" title="Turn your camera on">
                  <IconVideo />
                </button>
              )
            )}
            {call.video && hasCamera && (
              <button className="call-btn" onClick={() => calls.switchCamera()} aria-label="Switch camera">
                <IconSwitchCamera />
              </button>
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
