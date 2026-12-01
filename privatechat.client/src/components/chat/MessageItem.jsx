import { useEffect, useRef, useState } from 'react'
import { IconBlocked, IconFile, IconForward, IconMic, IconReply, Ticks } from '../Icons'
import { formatSize, formatTime } from '../../lib/format'
import { preview } from '../../lib/db'

const LONG_PRESS_MS = 450
const SWIPE_TRIGGER = 56
const SWIPE_MAX = 80
// Only http(s) links become clickable, never javascript: or other schemes.
const URL_RE = /\bhttps?:\/\/[^\s<>"]+[^\s<>".,:;!?)\]'}]/gi

function highlightText(text, query, keyPrefix) {
  if (!query) return text
  const lower = text.toLowerCase()
  const q = query.toLowerCase()
  const out = []
  let from = 0
  let at = lower.indexOf(q)
  while (at !== -1) {
    if (at > from) out.push(text.slice(from, at))
    out.push(<mark key={`${keyPrefix}-${at}`}>{text.slice(at, at + q.length)}</mark>)
    from = at + q.length
    at = lower.indexOf(q, from)
  }
  if (from < text.length) out.push(text.slice(from))
  return out
}

/** Message text with clickable links and highlighted search matches. */
export function RichText({ text, highlight }) {
  const parts = []
  let last = 0
  for (const m of text.matchAll(URL_RE)) {
    if (m.index > last) parts.push(highlightText(text.slice(last, m.index), highlight, `t${last}`))
    parts.push(
      <a key={`u${m.index}`} href={m[0]} target="_blank" rel="noopener noreferrer nofollow" className="msg-link">
        {highlightText(m[0], highlight, `u${m.index}`)}
      </a>,
    )
    last = m.index + m[0].length
  }
  if (last < text.length) parts.push(highlightText(text.slice(last), highlight, `t${last}`))
  return parts
}

function FileContent({ client, msg }) {
  const [url, setUrl] = useState(null)
  const { file } = msg
  const isImage = file.mime?.startsWith('image/')
  const isAudio = file.mime?.startsWith('audio/')

  useEffect(() => {
    if (!file.local) return
    let objectUrl
    let alive = true
    client.getFile(msg.id).then((blob) => {
      if (blob && alive) {
        objectUrl = URL.createObjectURL(blob)
        setUrl(objectUrl)
      }
    })
    return () => {
      alive = false
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [client, msg.id, file.local])

  if (!file.local) {
    return (
      <div className="file-box">
        {isAudio ? <IconMic /> : <IconFile />}
        <span className="file-meta">
          <span className="file-name">{isAudio ? 'Voice message' : file.name}</span>
          <span className="muted">{file.missing ? 'File expired on server' : `Decrypting… ${formatSize(file.size)}`}</span>
        </span>
        {!file.missing && (
          <button className="btn-link" onClick={() => client.downloadFile(msg.id)}>
            Retry
          </button>
        )}
      </div>
    )
  }

  if (isImage && url) {
    return (
      <a href={url} target="_blank" rel="noreferrer" className="img-link">
        <img src={url} alt={file.name} className="msg-image" draggable={false} />
      </a>
    )
  }

  if (isAudio && url) {
    return (
      <div className="audio-box">
        <IconMic />
        <audio controls preload="metadata" src={url} />
      </div>
    )
  }

  return (
    <a className="file-box" href={url || undefined} download={file.name}>
      <IconFile />
      <span className="file-meta">
        <span className="file-name">{file.name}</span>
        <span className="muted">{formatSize(file.size)}</span>
      </span>
    </a>
  )
}

/** The quoted message shown inside a reply bubble and above the composer. */
export function Quote({ reply, original, peerName, onClick }) {
  const deleted = reply.deleted || original?.type === 'deleted'
  const mine = reply.dir === 'out'
  const content = (
    <>
      <strong className="quote-name">{mine ? 'You' : peerName}</strong>
      <span className={`quote-text ${deleted ? 'quote-deleted' : ''}`}>
        {deleted ? 'Deleted message' : original ? preview(original) : reply.text}
      </span>
    </>
  )
  const cls = `quote ${mine ? 'quote-out' : 'quote-in'}`
  return onClick ? (
    <button type="button" className={cls} onClick={onClick}>
      {content}
    </button>
  ) : (
    <div className={cls}>{content}</div>
  )
}

function Reactions({ reactions, onClick }) {
  const list = [reactions?.mine, reactions?.theirs].filter(Boolean)
  if (!list.length) return null
  const same = list.length === 2 && list[0] === list[1]
  return (
    <button
      type="button"
      className="reactions"
      onClick={onClick}
      title={reactions?.mine ? 'Tap to remove your reaction' : undefined}
      aria-label={`Reactions: ${list.join(' ')}`}
    >
      {same ? (
        <>
          {list[0]}
          <span className="reactions-count">2</span>
        </>
      ) : (
        list.join('')
      )}
    </button>
  )
}

export default function MessageItem({
  client,
  msg,
  original,
  peerName,
  selected,
  selecting,
  flash,
  highlight,
  onSelect,
  onToggle,
  onJump,
  onReply,
  onReactionClick,
}) {
  const timer = useRef(0)
  const gesture = useRef(null) // { x, y, mode: null | 'swipe' | 'scroll' }
  const swallowClick = useRef(false)
  const [dx, setDx] = useState(0)

  useEffect(() => () => clearTimeout(timer.current), [])

  if (msg.type === 'system') {
    return (
      <div className="sys-msg">
        <span>{msg.text}</span>
      </div>
    )
  }

  const out = msg.dir === 'out'
  const deleted = msg.type === 'deleted'
  const canSwipe = !selecting && !deleted

  const cancelPress = () => clearTimeout(timer.current)
  const endGesture = () => {
    cancelPress()
    const g = gesture.current
    gesture.current = null
    if (g?.mode === 'swipe') {
      swallowClick.current = true
      if (dx >= SWIPE_TRIGGER) onReply(msg)
    }
    setDx(0)
  }

  const handlers = {
    onPointerDown: (e) => {
      swallowClick.current = false
      if (e.pointerType === 'mouse') return // mouse users right-click instead
      gesture.current = { x: e.clientX, y: e.clientY, mode: null }
      cancelPress()
      timer.current = setTimeout(() => {
        swallowClick.current = true
        navigator.vibrate?.(15)
        onSelect(msg)
      }, LONG_PRESS_MS)
    },
    onPointerMove: (e) => {
      const g = gesture.current
      if (!g) return
      const mx = e.clientX - g.x
      const my = e.clientY - g.y
      if (!g.mode && Math.hypot(mx, my) > 8) {
        cancelPress()
        g.mode = canSwipe && mx > 0 && Math.abs(mx) > Math.abs(my) ? 'swipe' : 'scroll'
        if (g.mode === 'swipe') e.currentTarget.setPointerCapture?.(e.pointerId)
      }
      if (g.mode === 'swipe') {
        const next = Math.max(0, Math.min(SWIPE_MAX, mx))
        if (dx < SWIPE_TRIGGER && next >= SWIPE_TRIGGER) navigator.vibrate?.(10)
        setDx(next)
      }
    },
    onPointerUp: endGesture,
    onPointerCancel: endGesture,
    onContextMenu: (e) => {
      // Right-click on desktop, or the browser's own long-press menu on Android.
      e.preventDefault()
      cancelPress()
      if (!swallowClick.current) {
        swallowClick.current = true
        onSelect(msg)
      }
    },
    onClickCapture: (e) => {
      if (swallowClick.current) {
        // The finger lifting after a long-press or swipe must not open links or toggle again.
        swallowClick.current = false
        e.preventDefault()
        e.stopPropagation()
      } else if (selecting) {
        e.preventDefault()
        e.stopPropagation()
        onToggle(msg)
      }
    },
  }

  const hasReactions = !deleted && (msg.reactions?.mine || msg.reactions?.theirs)

  return (
    <div
      id={`m-${msg.id}`}
      className={`msg-row ${out ? 'out' : 'in'} ${selected ? 'selected' : ''} ${flash ? 'flash' : ''} ${hasReactions ? 'has-reactions' : ''}`}
      aria-selected={selecting ? selected : undefined}
      {...handlers}
    >
      {dx > 0 && (
        <span className={`swipe-hint ${dx >= SWIPE_TRIGGER ? 'ready' : ''}`} style={{ opacity: dx / SWIPE_TRIGGER }} aria-hidden>
          <IconReply />
        </span>
      )}
      <div
        className={`bubble ${out ? 'bubble-out' : 'bubble-in'} ${msg.type === 'file' ? 'bubble-file' : ''}`}
        style={dx ? { transform: `translateX(${dx}px)` } : undefined}
      >
        {msg.forwarded && !deleted && (
          <span className="msg-fwd">
            <IconForward size={13} /> Forwarded
          </span>
        )}
        {msg.reply && !deleted && (
          <Quote reply={msg.reply} original={original} peerName={peerName} onClick={() => onJump(msg.reply.id)} />
        )}
        {deleted ? (
          <span className="msg-deleted">
            <IconBlocked /> {out ? 'You deleted this message' : 'This message was deleted'}
          </span>
        ) : (
          <>
            {msg.type === 'file' && <FileContent client={client} msg={msg} />}
            {msg.text && (
              <span className="msg-text">
                <RichText text={msg.text} highlight={highlight} />
              </span>
            )}
          </>
        )}
        <span className="msg-meta">
          {msg.edited && !deleted && <span className="msg-edited">edited</span>}
          {formatTime(msg.ts)}
          {out && !deleted && <Ticks status={msg.status} />}
        </span>
        {out && !deleted && msg.status === 'failed' && (
          <button className="btn-link retry" onClick={() => client.retry(msg.id)}>
            Not sent – tap to retry
          </button>
        )}
        {hasReactions && <Reactions reactions={msg.reactions} onClick={() => onReactionClick(msg)} />}
      </div>
    </div>
  )
}
