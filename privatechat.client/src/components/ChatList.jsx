import { useEffect, useMemo, useState } from 'react'
import Avatar from './Avatar'
import CallHistory from './CallHistory'
import { IconMenu, IconSearch, Ticks } from './Icons'
import { formatListTime } from '../lib/format'

export default function ChatList({ client, version, me, activePeer, onOpen, onOpenMenu, connectionState }) {
  const [tab, setTab] = useState('chats')
  const [chats, setChats] = useState([])
  const [query, setQuery] = useState('')
  const [lastStatus, setLastStatus] = useState({})

  useEffect(() => {
    let alive = true
    client.getChats().then(async (list) => {
      // status ticks for the last outgoing message of each chat
      const statuses = {}
      for (const c of list) {
        if (c.lastDir === 'out' && c.lastId) statuses[c.peerId] = (await client.db.get('messages', c.lastId))?.status
      }
      if (alive) {
        setChats(list)
        setLastStatus(statuses)
      }
    })
    return () => {
      alive = false
    }
  }, [client, version])

  const rows = useMemo(() => {
    const byPeer = new Map(chats.map((c) => [c.peerId, c]))
    const q = query.trim().toLowerCase()
    // Deleted (hidden) contacts only show up when searching, so you can still start a chat with them.
    const contacts = [...client.contacts.values()].filter((c) =>
      q ? c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q) : !c.hidden,
    )
    const withChat = contacts.filter((c) => byPeer.has(c.id)).sort((a, b) => byPeer.get(b.id).lastTs - byPeer.get(a.id).lastTs)
    const without = contacts.filter((c) => !byPeer.has(c.id)).sort((a, b) => a.name.localeCompare(b.name))
    return { withChat, without, byPeer }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chats, query, client, version])

  const renderRow = (c) => {
    const chat = rows.byPeer.get(c.id)
    const typing = client.isTyping(c.id)
    return (
      <li key={c.id}>
        <button className={`chat-row ${activePeer === c.id ? 'active' : ''}`} onClick={() => onOpen(c.id)}>
          <Avatar user={c} online={client.online.has(c.id)} />
          <span className="chat-row-main">
            <span className="chat-row-top">
              <span className="chat-row-name">{c.name}</span>
              {chat && <span className={`chat-row-time ${chat.unread ? 'unread' : ''}`}>{formatListTime(chat.lastTs)}</span>}
            </span>
            <span className="chat-row-bottom">
              <span className="chat-row-preview">
                {typing ? (
                  <em className="typing-text">typing…</em>
                ) : chat ? (
                  <>
                    {chat.lastDir === 'out' && lastStatus[c.id] && <Ticks status={lastStatus[c.id]} />}
                    {chat.lastText}
                  </>
                ) : (
                  <span className="muted">{c.publicKey ? c.email : 'Hasn’t opened PrivateChat yet'}</span>
                )}
              </span>
              {chat?.unread > 0 && <span className="badge">{chat.unread}</span>}
            </span>
          </span>
        </button>
      </li>
    )
  }

  return (
    <aside className="sidebar">
      <header className="bar">
        <Avatar user={me} size={38} />
        <div className="bar-title">
          <strong>PrivateChat</strong>
          <span className={`conn conn-${connectionState}`}>
            {connectionState === 'connected' ? 'Connected' : connectionState === 'connecting' ? 'Connecting…' : 'Offline – messages will be queued'}
          </span>
        </div>
        <button className="icon-btn" onClick={onOpenMenu} aria-label="Menu">
          <IconMenu />
        </button>
      </header>

      <div className="tabs" role="tablist" aria-label="Chats or calls">
        <button role="tab" aria-selected={tab === 'chats'} className={tab === 'chats' ? 'active' : ''} onClick={() => setTab('chats')}>
          Chats
        </button>
        <button role="tab" aria-selected={tab === 'calls'} className={tab === 'calls' ? 'active' : ''} onClick={() => setTab('calls')}>
          Calls
        </button>
      </div>

      {tab === 'calls' ? (
        <CallHistory client={client} version={version} onOpen={onOpen} />
      ) : (
        <>
      <div className="search">
        <IconSearch />
        <input placeholder="Search contacts" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search contacts" />
      </div>

      <ul className="chat-list">
        {rows.withChat.map(renderRow)}
        {rows.without.length > 0 && <li className="list-section">Contacts</li>}
        {rows.without.map(renderRow)}
        {rows.withChat.length + rows.without.length === 0 && (
          <li className="empty">
            {query ? 'No matches.' : 'No contacts yet. People appear here after they sign in once with an approved Gmail address.'}
          </li>
        )}
      </ul>
        </>
      )}
    </aside>
  )
}
