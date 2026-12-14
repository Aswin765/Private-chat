import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Avatar from './Avatar'
import {
  IconBack,
  IconChevron,
  IconClose,
  IconCopy,
  IconEdit,
  IconForward,
  IconLock,
  IconReply,
  IconSearchBig,
  IconPhone,
  IconPin,
  IconVideo,
  IconTrash,
} from './Icons'
import MessageItem from './chat/MessageItem'
import Composer from './chat/Composer'
import { DeleteDialog, ForwardDialog } from './chat/Dialogs'
import LocationSheet from './chat/LocationSheet'
import LocationView from './chat/LocationView'
import { isLiveNow } from '../lib/location'
import { formatDay, formatLastSeen } from '../lib/format'
import { useWallpaperUrl, wallpaperStyle } from '../lib/wallpaper'

const PAGE = 300
const REACTIONS = ['👍', '❤️', '😂', '😮', '😢', '🙏']

export default function ChatView({ client, version, peerId, onBack, onInfo, onOpenChat, maxBytes }) {
  const peer = client.contacts.get(peerId)
  const [limit, setLimit] = useState(PAGE)
  const [messages, setMessages] = useState([])
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [replyTo, setReplyTo] = useState(null)
  const [editing, setEditing] = useState(null)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [forwarding, setForwarding] = useState(false)
  const [flashId, setFlashId] = useState(null)
  const [atBottom, setAtBottom] = useState(true)
  const [newCount, setNewCount] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [search, setSearch] = useState(null) // null = closed, else { query, matches: [ids], index }
  const [locationSheet, setLocationSheet] = useState(false)
  const [mapFocus, setMapFocus] = useState(null) // null = map closed, '' = open without a specific message
  const scrollRef = useRef(null)
  const stickToBottom = useRef(true)
  const keepScrollFromBottom = useRef(null) // set before loading older messages, so the view doesn't jump
  const pendingJump = useRef(null)
  const lastSeenId = useRef(null)
  const inputRef = useRef(null)
  const wallpaper = useWallpaperUrl(() => client.getWallpaper(peerId), `${peerId}:${client.wallpaperVersion}`)

  useEffect(() => {
    let alive = true
    client.getMessages(peerId, limit).then((m) => alive && setMessages(m))
    return () => {
      alive = false
    }
  }, [client, peerId, version, limit])

  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages])

  const flash = (id) => {
    const el = document.getElementById(`m-${id}`)
    if (!el) return false
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    setFlashId(null)
    requestAnimationFrame(() => setFlashId(id))
    return true
  }

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (keepScrollFromBottom.current !== null) {
      el.scrollTop = el.scrollHeight - keepScrollFromBottom.current
      keepScrollFromBottom.current = null
    } else if (stickToBottom.current) {
      el.scrollTop = el.scrollHeight
    }
    if (pendingJump.current && byId.has(pendingJump.current)) {
      const id = pendingJump.current
      pendingJump.current = null
      flash(id)
    }
  }, [messages, byId])

  // Count new incoming messages that arrive while scrolled up.
  useEffect(() => {
    const last = messages.at(-1)
    const prev = lastSeenId.current
    lastSeenId.current = last?.id ?? null
    if (!last || !prev || last.id === prev || stickToBottom.current) return
    const from = messages.findIndex((m) => m.id === prev)
    if (from === -1) return
    const incoming = messages.slice(from + 1).filter((m) => m.dir === 'in').length
    if (incoming) setNewCount((n) => n + incoming)
  }, [messages])

  // Only keep selections that still exist (a message may have been deleted remotely meanwhile).
  const selected = useMemo(() => messages.filter((m) => selectedIds.has(m.id)), [messages, selectedIds])
  const selecting = selected.length > 0
  const liveReplyTo = replyTo && byId.get(replyTo.id)?.type !== 'deleted' ? replyTo : null
  const liveEditing = editing && byId.get(editing.id)?.type === 'text' ? editing : null

  const clearSelection = () => setSelectedIds(new Set())

  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return
      if (client.calls.call) return // the call screen is on top
      if (mapFocus !== null) setMapFocus(null)
      else if (locationSheet) setLocationSheet(false)
      else if (forwarding) setForwarding(false)
      else if (confirmDelete) setConfirmDelete(false)
      else if (selecting) setSelectedIds(new Set())
      else if (editing) setEditing(null)
      else if (replyTo) setReplyTo(null)
      else if (search) setSearch(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [client, mapFocus, locationSheet, forwarding, confirmDelete, selecting, editing, replyTo, search])

  useEffect(() => {
    if (!toast) return
    const t = setTimeout(() => setToast(''), 2200)
    return () => clearTimeout(t)
  }, [toast])

  // In-chat search (debounced). Matches are listed oldest-first; we start at the newest.
  const searchQuery = search?.query ?? ''
  useEffect(() => {
    if (!searchQuery.trim()) return
    let alive = true
    const t = setTimeout(async () => {
      const { matches } = await client.searchMessages(peerId, searchQuery)
      if (!alive) return
      setSearch((s) => s && { ...s, matches: matches.map((m) => m.id), index: matches.length - 1 })
      if (matches.length) jumpTo(matches.at(-1).id)
    }, 250)
    return () => {
      alive = false
      clearTimeout(t)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, peerId, searchQuery])

  if (!peer) return <div className="chat-empty">Contact not found.</div>

  const status = client.isTyping(peerId)
    ? 'typing…'
    : client.online.has(peerId)
      ? 'online'
      : formatLastSeen(peer.lastSeenAt)

  // ---------- navigation ----------

  /** Scrolls to a message, loading older history first if it isn't on screen yet. */
  async function jumpTo(id) {
    if (flash(id)) return
    const all = await client.getMessages(peerId, Infinity)
    const index = all.findIndex((m) => m.id === id)
    if (index === -1) {
      setToast('The original message is no longer on this phone')
      return
    }
    stickToBottom.current = false
    pendingJump.current = id
    setLimit((l) => Math.max(l, all.length - index + 20))
  }

  const scrollToBottom = () => {
    const el = scrollRef.current
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    setNewCount(0)
  }

  const loadOlder = () => {
    const el = scrollRef.current
    if (el) keepScrollFromBottom.current = el.scrollHeight - el.scrollTop
    setLimit((l) => l + PAGE)
  }

  const moveSearch = (delta) => {
    if (!search?.matches?.length) return
    const index = (search.index + delta + search.matches.length) % search.matches.length
    setSearch({ ...search, index })
    jumpTo(search.matches[index])
  }

  // ---------- selection actions ----------

  const select = (msg) => setSelectedIds((s) => (s.has(msg.id) ? s : new Set(s).add(msg.id)))
  const toggle = (msg) =>
    setSelectedIds((s) => {
      const next = new Set(s)
      if (!next.delete(msg.id)) next.add(msg.id)
      return next
    })

  const single = selected.length === 1 ? selected[0] : null
  const canReply = single && !['deleted', 'call', 'locreq'].includes(single.type)
  const canEdit = single && single.dir === 'out' && single.type === 'text'
  const copyable = selected.filter((m) => m.type !== 'deleted' && m.text)
  const forwardable = selected.every((m) => m.type === 'text' || (m.type === 'file' && m.file?.local))
  // Call history only exists on this phone, so it can only be deleted "for me".
  const canDeleteForEveryone = selected.every((m) => m.dir === 'out' && m.type !== 'deleted' && m.type !== 'call')

  const startCall = async (video) => {
    setError('')
    try {
      await client.calls.start(peerId, video)
    } catch (e) {
      setError(e.message)
    }
  }

  /** Asks the contact for their location (they approve it, unless they allow you in their contact info). */
  const askLocation = async () => {
    setError('')
    try {
      if (await client.location.waitingRequest(peerId)) {
        setToast(`Already asked – waiting for ${peer.name}`)
        return
      }
      stickToBottom.current = true
      await client.location.request(peerId)
      setToast(`Asked ${peer.name} for their location`)
    } catch (e) {
      setError(e.message)
    }
  }

  const myLiveShares = client.location.sharingWith(peerId)
  const theirLive = messages.filter((m) => m.type === 'location' && m.dir === 'in' && isLiveNow(m.loc)).at(-1)

  const startReply = (msg) => {
    if (['deleted', 'system', 'call', 'locreq'].includes(msg.type)) return
    setEditing(null)
    setReplyTo(msg)
    clearSelection()
    inputRef.current?.focus()
  }

  const startEdit = () => {
    setReplyTo(null)
    setEditing(single)
    clearSelection()
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(copyable.map((m) => m.text).join('\n'))
      setToast(copyable.length === 1 ? 'Message copied' : `${copyable.length} messages copied`)
    } catch {
      setToast('Could not copy')
    }
    clearSelection()
  }

  const react = async (emoji) => {
    const msg = single
    clearSelection()
    await client.react(peerId, msg.id, msg.reactions?.mine === emoji ? null : emoji)
  }

  const doDelete = async (forEveryone) => {
    const ids = selected.map((m) => m.id)
    setConfirmDelete(false)
    clearSelection()
    if (replyTo && ids.includes(replyTo.id)) setReplyTo(null)
    if (editing && ids.includes(editing.id)) setEditing(null)
    if (forEveryone) await client.deleteForEveryone(peerId, ids)
    else await client.deleteForMe(peerId, ids)
  }

  const doForward = async (toPeerId) => {
    const msgs = selected
    setForwarding(false)
    clearSelection()
    try {
      await client.forward(toPeerId, msgs, maxBytes)
      if (toPeerId !== peerId) onOpenChat(toPeerId)
      else setToast('Forwarded')
    } catch (e) {
      setError(e.message)
    }
  }

  // ---------- sending files (picker, paste, drag & drop, voice) ----------

  const sendFiles = async (files, caption = '') => {
    setError('')
    stickToBottom.current = true
    const problems = []
    for (const [i, file] of files.entries()) {
      try {
        await client.sendFile(peerId, file, i === 0 ? caption : '', maxBytes, { replyTo: i === 0 ? liveReplyTo : undefined })
      } catch (e) {
        problems.push(`${file.name}: ${e.message}`)
      }
    }
    setReplyTo(null)
    if (problems.length) setError(problems.join(' '))
    return problems.length < files.length
  }

  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files')
  const dropHandlers = {
    onDragEnter: (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      setDragging(true)
    },
    onDragOver: (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      e.dataTransfer.dropEffect = 'copy'
    },
    onDragLeave: (e) => {
      if (!e.currentTarget.contains(e.relatedTarget)) setDragging(false)
    },
    onDrop: (e) => {
      if (!hasFiles(e)) return
      e.preventDefault()
      setDragging(false)
      const files = [...e.dataTransfer.files]
      if (files.length) sendFiles(files)
    },
  }

  // ---------- render ----------

  let header
  if (selecting) {
    header = (
      <header className="bar select-bar">
        <button className="icon-btn" onClick={clearSelection} aria-label="Cancel selection">
          <IconClose />
        </button>
        <strong className="select-count" aria-live="polite">
          {selected.length}
        </strong>
        {canReply && (
          <button className="icon-btn" onClick={() => startReply(single)} aria-label="Reply" title="Reply">
            <IconReply />
          </button>
        )}
        {canEdit && (
          <button className="icon-btn" onClick={startEdit} aria-label="Edit" title="Edit">
            <IconEdit />
          </button>
        )}
        {copyable.length > 0 && (
          <button className="icon-btn" onClick={copy} aria-label="Copy" title="Copy">
            <IconCopy />
          </button>
        )}
        {forwardable && (
          <button className="icon-btn" onClick={() => setForwarding(true)} aria-label="Forward" title="Forward">
            <IconForward />
          </button>
        )}
        <button className="icon-btn" onClick={() => setConfirmDelete(true)} aria-label="Delete" title="Delete">
          <IconTrash />
        </button>
      </header>
    )
  } else if (search) {
    const count = search.matches?.length ?? 0
    header = (
      <header className="bar search-bar">
        <button className="icon-btn" onClick={() => setSearch(null)} aria-label="Close search">
          <IconBack />
        </button>
        <input
          autoFocus
          className="search-input"
          placeholder="Search this chat"
          aria-label="Search this chat"
          value={search.query}
          onChange={(e) => setSearch({ query: e.target.value, matches: null, index: 0 })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              moveSearch(e.shiftKey ? 1 : -1)
            }
          }}
        />
        {search.query.trim() && search.matches && (
          <span className="search-count muted small" aria-live="polite">
            {count ? `${search.index + 1} of ${count}` : 'No results'}
          </span>
        )}
        <button className="icon-btn" onClick={() => moveSearch(-1)} disabled={!count} aria-label="Older match">
          <IconChevron up />
        </button>
        <button className="icon-btn" onClick={() => moveSearch(1)} disabled={!count} aria-label="Newer match">
          <IconChevron />
        </button>
      </header>
    )
  } else {
    header = (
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
        <button className="icon-btn" onClick={() => startCall(true)} disabled={!peer.publicKey} aria-label="Video call" title="Video call">
          <IconVideo />
        </button>
        <button className="icon-btn" onClick={() => startCall(false)} disabled={!peer.publicKey} aria-label="Voice call" title="Voice call">
          <IconPhone />
        </button>
        <button className="icon-btn" onClick={() => setSearch({ query: '', matches: null, index: 0 })} aria-label="Search this chat">
          <IconSearchBig />
        </button>
      </header>
    )
  }

  const highlight = search?.query.trim() || ''
  const currentMatch = search?.matches?.[search.index]

  return (
    <section className={`chat ${selecting ? 'is-selecting' : ''}`} {...dropHandlers}>
      {header}

      {single && single.type !== 'deleted' && (
        <div className="reaction-bar" role="toolbar" aria-label="React">
          {REACTIONS.map((e) => (
            <button key={e} className={single.reactions?.mine === e ? 'active' : ''} onClick={() => react(e)} aria-label={`React ${e}`}>
              {e}
            </button>
          ))}
        </div>
      )}

      <div
        className={`messages ${wallpaper ? 'has-wallpaper' : ''}`}
        style={wallpaperStyle(wallpaper)}
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget
          const near = el.scrollHeight - el.scrollTop - el.clientHeight < 80
          stickToBottom.current = near
          if (near !== atBottom) setAtBottom(near)
          if (near && newCount) setNewCount(0)
        }}
      >
        {messages.length >= limit ? (
          <button className="load-older" onClick={loadOlder}>
            Load older messages
          </button>
        ) : (
          <div className="e2e-note">
            <IconLock /> Messages and files are end-to-end encrypted. Only you and {peer.name} can read them.
            {peer.keyChanged && (
              <button className="btn-link" onClick={onInfo}>
                Security code changed – verify
              </button>
            )}
          </div>
        )}
        {!peer.publicKey && (
          <div className="sys-msg">
            <span>{peer.name} hasn’t finished setting up The One. Your messages will be sent automatically once they open the app.</span>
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
              <MessageItem
                client={client}
                msg={m}
                original={m.reply ? byId.get(m.reply.id) : undefined}
                peerName={peer.name}
                selected={selectedIds.has(m.id)}
                selecting={selecting}
                flash={flashId === m.id || currentMatch === m.id}
                highlight={highlight}
                onSelect={select}
                onToggle={toggle}
                onJump={jumpTo}
                onReply={startReply}
                onReactionClick={(msg) => msg.reactions?.mine && client.react(peerId, msg.id, null)}
                onOpenLocation={(id) => setMapFocus(id)}
                onCall={startCall}
                onRespondLocation={(id, choice) => client.location.respond(id, choice)}
              />
            </Fragment>
          )
        })}
      </div>

      {!atBottom && (
        <button className="to-bottom" onClick={scrollToBottom} aria-label="Scroll to latest messages">
          <IconChevron />
          {newCount > 0 && <span className="badge">{newCount}</span>}
        </button>
      )}

      {(myLiveShares.length > 0 || theirLive) && !selecting && (
        <div className="live-bar" role="status">
          <IconPin size={16} />
          <span className="live-bar-text">
            {myLiveShares.length > 0 && theirLive
              ? `You and ${peer.name} are sharing live location`
              : myLiveShares.length > 0
                ? 'You are sharing your live location'
                : `${peer.name} is sharing live location`}
          </span>
          <button className="btn-link" onClick={() => setMapFocus('')}>
            View
          </button>
          {myLiveShares.length > 0 && (
            <button className="btn-link danger-text" onClick={() => myLiveShares.forEach((id) => client.location.stop(id))}>
              Stop
            </button>
          )}
        </div>
      )}

      {dragging && (
        <div className="drop-overlay" aria-hidden>
          Drop files to send to {peer.name}
        </div>
      )}

      {toast && (
        <div className="toast" role="status">
          {toast}
        </div>
      )}

      {error && (
        <div className="composer-error" role="alert">
          {error}
          <button className="btn-link" onClick={() => setError('')}>
            Dismiss
          </button>
        </div>
      )}

      {peer.keyChanged && (
        <div className="composer-error" role="status">
          {peer.name}&apos;s security code changed. Messages and calls to them are on hold until you review it.
          <button className="btn-link" onClick={onInfo}>
            Review
          </button>
        </div>
      )}

      <Composer
        client={client}
        peerId={peerId}
        peerName={peer.name}
        replyTo={liveReplyTo}
        editing={liveEditing}
        inputRef={inputRef}
        onCancelReply={() => setReplyTo(null)}
        onCancelEdit={() => setEditing(null)}
        onDoneEdit={() => setEditing(null)}
        onSent={() => {
          stickToBottom.current = true
          setReplyTo(null)
        }}
        onFiles={sendFiles}
        onLocation={() => setLocationSheet(true)}
        onError={setError}
      />

      {confirmDelete && selecting && (
        <DeleteDialog
          count={selected.length}
          canDeleteForEveryone={canDeleteForEveryone}
          onForEveryone={() => doDelete(true)}
          onForMe={() => doDelete(false)}
          onCancel={() => setConfirmDelete(false)}
        />
      )}
      {locationSheet && (
        <LocationSheet
          client={client}
          peerId={peerId}
          peerName={peer.name}
          onDone={() => {
            setLocationSheet(false)
            stickToBottom.current = true
          }}
          onCancel={() => setLocationSheet(false)}
          onAsk={() => {
            setLocationSheet(false)
            askLocation()
          }}
        />
      )}
      {mapFocus !== null && (
        <LocationView
          client={client}
          peerId={peerId}
          focusId={mapFocus}
          version={version}
          onClose={() => setMapFocus(null)}
          onShare={() => {
            setMapFocus(null)
            setLocationSheet(true)
          }}
          onAsk={askLocation}
        />
      )}
      {forwarding && selecting && (
        <ForwardDialog client={client} count={selected.length} onForward={doForward} onCancel={() => setForwarding(false)} />
      )}
    </section>
  )
}
