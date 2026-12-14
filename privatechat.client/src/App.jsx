import { useCallback, useEffect, useState } from 'react'
import './App.css'
import Login from './components/Login'
import ChatList from './components/ChatList'
import ChatView from './components/ChatView'
import ContactInfo from './components/ContactInfo'
import Menu from './components/Menu'
import CallScreen from './components/CallScreen'
import { IconLock } from './components/Icons'
import { getConfig, getSession, logout, onSessionChange } from './lib/api'
import { ChatClient } from './lib/chat'
import { disablePush, ensurePush } from './lib/push'

export default function App() {
  const [session, setSession] = useState(getSession)
  const [config, setConfig] = useState(null)
  const [configError, setConfigError] = useState('')

  const fetchConfig = useCallback(
    () =>
      getConfig()
        .then(setConfig)
        .catch(() => setConfigError('Can’t reach the server. It may be waking up – please try again in a moment.')),
    [],
  )

  useEffect(() => {
    fetchConfig()
    return onSessionChange(setSession)
  }, [fetchConfig])

  const retryConfig = () => {
    setConfigError('')
    fetchConfig()
  }

  if (!session) return <Login config={config} configError={configError} onRetry={retryConfig} />
  return <ChatApp key={session.user.id} me={session.user} config={config} />
}

function ChatApp({ me, config }) {
  const [client, setClient] = useState(null)
  const [error, setError] = useState('')
  const [version, setVersion] = useState(0)
  const [connectionState, setConnectionState] = useState('connecting')
  const [activePeer, setActivePeer] = useState(() => new URLSearchParams(location.search).get('chat'))
  const [showInfo, setShowInfo] = useState(false)
  const [showMenu, setShowMenu] = useState(false)
  const [replaced, setReplaced] = useState(false)

  // Boot the chat engine.
  useEffect(() => {
    // Opened from a missed-call notification's "Call back" button: call once connected.
    const params = new URLSearchParams(location.search)
    const callBack = params.get('chat') && params.get('call')
    const c = new ChatClient(me)
    let raf = 0
    const onChange = () => {
      cancelAnimationFrame(raf)
      raf = requestAnimationFrame(() => setVersion((v) => v + 1))
    }
    const onConn = () => setConnectionState(c.connectionState)
    const onReplaced = () => setReplaced(true)
    c.addEventListener('change', onChange)
    c.addEventListener('connection', onConn)
    c.addEventListener('replaced', onReplaced)

    let stopped = false
    c.init()
      .then(() => {
        if (stopped) return
        setClient(c)
        return c.start()
      })
      .then(() => {
        if (stopped || !callBack) return
        // Anyone can craft this URL (e.g. send it as a link in a chat), so never start a call,
        // let alone switch the camera on, without the user confirming who they are calling.
        const peerId = params.get('chat')
        const peer = c.contacts.get(peerId)
        const video = callBack === 'video'
        if (peer && confirm(`Start a ${video ? 'video' : 'voice'} call with ${peer.name}?`))
          c.calls.start(peerId, video).catch(() => {})
      })
      .catch((e) => !stopped && setError(e.message || 'Could not start.'))

    return () => {
      stopped = true
      c.removeEventListener('change', onChange)
      c.removeEventListener('connection', onConn)
      c.removeEventListener('replaced', onReplaced)
      c.stop()
    }
  }, [me])

  // Keep this device registered for message and call notifications (only if already allowed).
  const vapidKey = config?.vapidPublicKey
  useEffect(() => {
    if (client) ensurePush(vapidKey)
  }, [client, vapidKey])

  // Tell the engine which chat is open (for read receipts), and mirror it in the URL.
  useEffect(() => {
    client?.setActivePeer(activePeer)
    const url = activePeer ? `?chat=${encodeURIComponent(activePeer)}` : location.pathname
    history.replaceState(null, '', url)
  }, [client, activePeer])

  useEffect(() => {
    if (!client) return
    const onVisible = () => document.visibilityState === 'visible' && activePeer && client.markRead(activePeer)
    const onSwMessage = (e) => {
      if (e.data?.type !== 'open-chat' || !e.data.peerId) return
      setActivePeer(e.data.peerId)
      if (e.data.call) client.calls.start(e.data.peerId, e.data.call === 'video').catch(() => {})
    }
    document.addEventListener('visibilitychange', onVisible)
    navigator.serviceWorker?.addEventListener('message', onSwMessage)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      navigator.serviceWorker?.removeEventListener('message', onSwMessage)
    }
  }, [client, activePeer])

  const doLogout = async () => {
    // Best effort: unsubscribe from push, but never let it block signing out.
    await Promise.race([disablePush().catch(() => {}), new Promise((r) => setTimeout(r, 3000))])
    await logout()
  }

  if (error) {
    return (
      <div className="center-screen">
        <p>{error}</p>
        <button className="btn-secondary" onClick={() => location.reload()}>
          Retry
        </button>
        <button className="btn-link" onClick={doLogout}>
          Sign out
        </button>
      </div>
    )
  }
  if (!client) return <div className="center-screen muted">Unlocking your chats…</div>

  return (
    <div className={`layout ${activePeer ? 'has-chat' : ''}`}>
      {replaced && (
        <div className="banner">
          Your account was opened on another device, so new messages now go there.
          <button
            className="btn-link"
            onClick={async () => {
              await client.reclaimDevice()
              setReplaced(false)
            }}
          >
            Use this phone instead
          </button>
        </div>
      )}

      <ChatList
        client={client}
        version={version}
        me={me}
        activePeer={activePeer}
        onOpen={setActivePeer}
        onOpenMenu={() => setShowMenu(true)}
        connectionState={connectionState}
      />

      <main className="main">
        {activePeer && client.contacts.has(activePeer) ? (
          <ChatView
            key={activePeer}
            client={client}
            version={version}
            peerId={activePeer}
            onBack={() => setActivePeer(null)}
            onInfo={() => setShowInfo(true)}
            onOpenChat={setActivePeer}
            maxBytes={config?.maxAttachmentBytes}
          />
        ) : (
          <div className="chat-empty">
            <img src="/icons/icon-192.png" alt="" width="96" height="96" />
            <h2>The One</h2>
            <p className="muted">Pick a contact to start chatting.</p>
            <p className="muted small">
              <IconLock /> End-to-end encrypted
            </p>
          </div>
        )}
      </main>

      {showInfo && activePeer && (
        <ContactInfo
          client={client}
          peerId={activePeer}
          onClose={() => setShowInfo(false)}
          onDeleted={() => {
            setShowInfo(false)
            setActivePeer(null)
          }}
        />
      )}
      <CallScreen client={client} />
      {showMenu && <Menu client={client} me={me} config={config} onClose={() => setShowMenu(false)} onLogout={doLogout} />}
    </div>
  )
}
