import { useMemo, useState } from 'react'
import Avatar from '../Avatar'
import { IconClose, IconSearch } from '../Icons'

export function DeleteDialog({ count, canDeleteForEveryone, onForEveryone, onForMe, onCancel }) {
  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal dialog" role="alertdialog" aria-modal="true" aria-labelledby="del-title" onClick={(e) => e.stopPropagation()}>
        <h3 id="del-title">{count === 1 ? 'Delete message?' : `Delete ${count} messages?`}</h3>
        <div className="dialog-actions">
          {canDeleteForEveryone && (
            <button className="btn-link" onClick={onForEveryone}>
              Delete for everyone
            </button>
          )}
          <button className="btn-link" onClick={onForMe}>
            Delete for me
          </button>
          <button className="btn-link muted" onClick={onCancel} autoFocus>
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}

/** Pick a contact to forward the selected messages to. */
export function ForwardDialog({ client, count, onForward, onCancel }) {
  const [query, setQuery] = useState('')
  const contacts = useMemo(() => {
    const q = query.trim().toLowerCase()
    return [...client.contacts.values()]
      .filter((c) => (q ? c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q) : !c.hidden))
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [client, query])

  return (
    <div className="modal-backdrop" onClick={onCancel}>
      <div className="modal forward-dialog" role="dialog" aria-modal="true" aria-labelledby="fwd-title" onClick={(e) => e.stopPropagation()}>
        <button className="icon-btn modal-close" onClick={onCancel} aria-label="Close">
          <IconClose />
        </button>
        <h3 id="fwd-title">{count === 1 ? 'Forward message to…' : `Forward ${count} messages to…`}</h3>
        <div className="search">
          <IconSearch />
          <input autoFocus placeholder="Search contacts" value={query} onChange={(e) => setQuery(e.target.value)} aria-label="Search contacts" />
        </div>
        <ul className="forward-list">
          {contacts.map((c) => (
            <li key={c.id}>
              <button className="chat-row" onClick={() => onForward(c.id)}>
                <Avatar user={c} size={40} online={client.online.has(c.id)} />
                <span className="chat-row-main">
                  <span className="chat-row-name">{c.name}</span>
                  <span className="muted small">{c.publicKey ? c.email : 'Hasn’t opened PrivateChat yet'}</span>
                </span>
              </button>
            </li>
          ))}
          {contacts.length === 0 && <li className="empty">No matches.</li>}
        </ul>
      </div>
    </div>
  )
}
