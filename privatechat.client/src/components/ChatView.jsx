import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react'
import Avatar from './Avatar'
import { IconAttach, IconBack, IconFile, IconLock, IconSend, Ticks } from './Icons'
import { formatDay, formatLastSeen, formatSize, formatTime } from '../lib/format'

function FileContent({ client, msg }) {
  const [url, setUrl] = useState(null)
  const { file } = msg
  const isImage = file.mime?.startsWith('image/')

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
        <IconFile />
        <span className="file-meta">
          <span className="file-name">{file.name}</span>
          <span className="muted">
            {file.missing ? 'File expired on server' : `Decrypting… ${formatSize(file.size)}`}
          </span>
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
        <img src={url} alt={file.name} className="msg-image" />
      </a>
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

function Message({ client, msg }) {
  if (msg.type === 'system') {
    return (
      <div className="sys-msg">
        <span>{msg.text}</span>
      </div>
    )
  }
  const out = msg.dir === 'out'
  return (
    <div className={`msg-row ${out ? 'out' : 'in'}`}>
      <div className={`bubble ${out ? 'bubble-out' : 'bubble-in'} ${msg.type === 'file' ? 'bubble-file' : ''}`}>
        {msg.type === 'file' && <FileContent client={client} msg={msg} />}
        {msg.text && <span className="msg-text">{msg.text}</span>}
        <span className="msg-meta">
          {formatTime(msg.ts)}
          {out && <Ticks status={msg.status} />}
        </span>
        {out && msg.status === 'failed' && (
          <button className="btn-link retry" onClick={() => client.retry(msg.id)}>
            Not sent – tap to retry
          </button>
        )}
      </div>
    </div>
  )
}

export default function ChatView({ client, version, peerId, onBack, onInfo, maxBytes }) {
  const peer = client.contacts.get(peerId)
  const [messages, setMessages] = useState([])
  const [text, setText] = useState('')
  const [error, setError] = useState('')
  const scrollRef = useRef(null)
  const stickToBottom = useRef(true)
  const fileRef = useRef(null)
  const inputRef = useRef(null)

  useEffect(() => {
    let alive = true
    client.getMessages(peerId).then((m) => alive && setMessages(m))
    return () => {
      alive = false
    }
  }, [client, peerId, version])

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight
  }, [messages])

  if (!peer) return <div className="chat-empty">Contact not found.</div>

  const status = client.isTyping(peerId)
    ? 'typing…'
    : client.online.has(peerId)
      ? 'online'
      : formatLastSeen(peer.lastSeenAt)

  const send = async () => {
    if (!text.trim()) return
    const value = text
    setText('')
    stickToBottom.current = true
    await client.sendText(peerId, value)
    inputRef.current?.focus()
  }

  const onFile = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setError('')
    try {
      stickToBottom.current = true
      await client.sendFile(peerId, file, text, maxBytes)
      setText('')
    } catch (err) {
      setError(err.message)
    }
  }

  return (
    <section className="chat">
      <header className="bar">
        <button className="icon-btn back-btn" onClick={onBack} aria-label="Back">
          <IconBack />
        </button>
        <button className="chat-peer" onClick={onInfo}>
          <Avatar user={peer} size={38} online={client.online.has(peerId)} />
          <span className="bar-title">
            <strong>{peer.name}</strong>
            <span className={`peer-status ${status === 'typing…' ? 'typing-text' : ''}`}>{status}</span>
          </span>
        </button>
      </header>

      <div
        className="messages"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget
          stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
        }}
      >
        <div className="e2e-note">
          <IconLock /> Messages and files are end-to-end encrypted. Only you and {peer.name} can read them.
          {peer.keyChanged && (
            <button className="btn-link" onClick={onInfo}>
              Security code changed – verify
            </button>
          )}
        </div>
        {!peer.publicKey && (
          <div className="sys-msg">
            <span>{peer.name} hasn’t finished setting up PrivateChat. Your messages will be sent automatically once they open the app.</span>
          </div>
        )}

        {messages.map((m, i) => {
          const day = formatDay(m.ts)
          const showDay = i === 0 || day !== formatDay(messages[i - 1].ts)
          return (
            <Fragment key={m.id}>
              {showDay && (
                <div className="day-sep">
                  <span>{day}</span>
                </div>
              )}
              <Message client={client} msg={m} />
            </Fragment>
          )
        })}
      </div>

      {error && (
        <div className="composer-error" role="alert">
          {error}
          <button className="btn-link" onClick={() => setError('')}>
            Dismiss
          </button>
        </div>
      )}

      <footer className="composer">
        <button className="icon-btn" onClick={() => fileRef.current?.click()} aria-label="Attach file">
          <IconAttach />
        </button>
        <input ref={fileRef} type="file" hidden onChange={onFile} />
        <textarea
          ref={inputRef}
          rows={1}
          value={text}
          placeholder="Message"
          aria-label="Message"
          maxLength={10000}
          onChange={(e) => {
            setText(e.target.value)
            client.sendTyping(peerId)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && window.matchMedia('(pointer: fine)').matches) {
              e.preventDefault()
              send()
            }
          }}
        />
        <button className="send-btn" onClick={send} disabled={!text.trim()} aria-label="Send">
          <IconSend />
        </button>
      </footer>
    </section>
  )
}
