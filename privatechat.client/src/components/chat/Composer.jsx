import { useEffect, useRef, useState } from 'react'
import { IconAttach, IconCheck, IconClose, IconEdit, IconMic, IconPin, IconSend, IconTrash } from '../Icons'
import { Quote } from './MessageItem'

const MAX_RECORDING_MS = 5 * 60 * 1000
const AUDIO_TYPES = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus', 'audio/webm']

function formatDuration(ms) {
  const s = Math.floor(ms / 1000)
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** Records a voice message with the microphone. Tap to start, then send or discard. */
function useRecorder({ onRecorded, onError }) {
  const [recording, setRecording] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const state = useRef(null) // { recorder, stream, chunks, started, cancelled, tick, limit }

  const cleanup = () => {
    const s = state.current
    if (!s) return
    clearInterval(s.tick)
    clearTimeout(s.limit)
    s.stream.getTracks().forEach((t) => t.stop())
    state.current = null
    setRecording(false)
    setElapsed(0)
  }

  const start = async () => {
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === 'undefined') {
      onError('Voice messages are not supported in this browser.')
      return
    }
    let stream
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      onError('Microphone access was blocked. Allow it in your browser settings to record voice messages.')
      return
    }
    const mimeType = AUDIO_TYPES.find((t) => MediaRecorder.isTypeSupported(t))
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType, audioBitsPerSecond: 32_000 } : undefined)
    const s = { recorder, stream, chunks: [], started: Date.now(), cancelled: false }
    recorder.ondataavailable = (e) => e.data.size && s.chunks.push(e.data)
    recorder.onstop = () => {
      const type = (recorder.mimeType || mimeType || 'audio/webm').split(';')[0]
      const blob = new Blob(s.chunks, { type })
      const cancelled = s.cancelled
      cleanup()
      if (cancelled || blob.size < 500) return
      const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm'
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
      onRecorded(new File([blob], `Voice message ${stamp}.${ext}`, { type }))
    }
    s.tick = setInterval(() => setElapsed(Date.now() - s.started), 250)
    s.limit = setTimeout(() => recorder.state === 'recording' && recorder.stop(), MAX_RECORDING_MS)
    state.current = s
    recorder.start(1000)
    setRecording(true)
  }

  const stop = (send) => {
    const s = state.current
    if (!s) return
    s.cancelled = !send
    if (s.recorder.state !== 'inactive') s.recorder.stop()
    else cleanup()
  }

  // Release the microphone if the chat is closed mid-recording.
  useEffect(
    () => () => {
      const s = state.current
      if (s) {
        s.cancelled = true
        if (s.recorder.state !== 'inactive') s.recorder.stop()
        s.stream.getTracks().forEach((t) => t.stop())
      }
    },
    [],
  )

  return { recording, elapsed, start, stop }
}

export default function Composer({
  client,
  peerId,
  peerName,
  replyTo,
  editing,
  inputRef,
  onCancelReply,
  onCancelEdit,
  onDoneEdit,
  onSent,
  onFiles,
  onError,
  onLocation,
}) {
  const [text, setText] = useState('')
  const [draftBeforeEdit, setDraftBeforeEdit] = useState(null) // the unsent draft, kept aside while editing
  const fileRef = useRef(null)
  const recorder = useRecorder({ onRecorded: (file) => onFiles([file], ''), onError })

  // Entering edit mode puts the message text in the box; leaving it brings the draft back.
  const editingId = editing?.id
  const [shownEditId, setShownEditId] = useState(null)
  if (editingId !== shownEditId) {
    // Adjusting state during render (React's recommended alternative to an effect here).
    setShownEditId(editingId)
    if (editingId) {
      if (draftBeforeEdit === null) setDraftBeforeEdit(text)
      setText(editing.text)
    } else if (draftBeforeEdit !== null) {
      setText(draftBeforeEdit)
      setDraftBeforeEdit(null)
    }
  }
  useEffect(() => {
    if (editingId) inputRef.current?.focus()
  }, [editingId, inputRef])

  const submit = async () => {
    const value = text.trim()
    if (!value) return
    if (editing) {
      await client.editMessage(peerId, editing.id, value)
      onDoneEdit()
      return
    }
    setText('')
    await client.sendText(peerId, value, { replyTo })
    onSent()
    inputRef.current?.focus()
  }

  const pickFiles = async (e) => {
    const files = [...(e.target.files || [])]
    e.target.value = ''
    if (files.length && (await onFiles(files, text))) setText('')
  }

  const onPaste = async (e) => {
    const files = [...(e.clipboardData?.files || [])]
    if (!files.length) return
    e.preventDefault()
    if (await onFiles(files, text)) setText('')
  }

  if (recorder.recording) {
    return (
      <footer className="composer recording">
        <button className="icon-btn danger" onClick={() => recorder.stop(false)} aria-label="Discard recording">
          <IconTrash />
        </button>
        <span className="rec-status" role="status">
          <span className="rec-dot" aria-hidden /> Recording {formatDuration(recorder.elapsed)}
        </span>
        <button className="send-btn" onClick={() => recorder.stop(true)} aria-label="Send voice message">
          <IconSend />
        </button>
      </footer>
    )
  }

  const hasText = !!text.trim()
  return (
    <>
      {editing ? (
        <div className="reply-preview">
          <div className="quote quote-out edit-quote">
            <strong className="quote-name">
              <IconEdit /> Edit message
            </strong>
            <span className="quote-text">{editing.text}</span>
          </div>
          <button className="icon-btn" onClick={onCancelEdit} aria-label="Cancel editing">
            <IconClose />
          </button>
        </div>
      ) : (
        replyTo && (
          <div className="reply-preview">
            <Quote reply={{ id: replyTo.id, dir: replyTo.dir }} original={replyTo} peerName={peerName} />
            <button className="icon-btn" onClick={onCancelReply} aria-label="Cancel reply">
              <IconClose />
            </button>
          </div>
        )
      )}

      <footer className="composer">
        {!editing && (
          <>
            <button className="icon-btn" onClick={() => fileRef.current?.click()} aria-label="Attach files">
              <IconAttach />
            </button>
            <input ref={fileRef} type="file" multiple hidden onChange={pickFiles} />
            <button className="icon-btn" onClick={onLocation} aria-label="Share location">
              <IconPin />
            </button>
          </>
        )}
        <textarea
          ref={inputRef}
          rows={1}
          value={text}
          placeholder={editing ? 'Edit message' : replyTo ? 'Reply' : 'Message'}
          aria-label="Message"
          maxLength={10000}
          onPaste={onPaste}
          onChange={(e) => {
            setText(e.target.value)
            if (!editing) client.sendTyping(peerId)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia('(pointer: fine)').matches) {
              e.preventDefault()
              submit()
            }
          }}
        />
        {editing ? (
          <button className="send-btn" onClick={submit} disabled={!hasText} aria-label="Save edit">
            <IconCheck />
          </button>
        ) : hasText ? (
          <button className="send-btn" onClick={submit} aria-label="Send">
            <IconSend />
          </button>
        ) : (
          <button className="send-btn" onClick={recorder.start} aria-label="Record voice message">
            <IconMic />
          </button>
        )}
      </footer>
    </>
  )
}
