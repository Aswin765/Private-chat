import { useCallback, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import './App.css'
import LockScreen from './components/LockScreen'
import { clearLock, getLock, hiddenByUs } from './lib/applock'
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
  // Opening the app while already signed in asks for the fingerprint; having just signed in doesn't.
  const [lockOnStart, setLockOnStart] = useState(!!session)

  const fetchConfig = useCallback(
    () =>
      getConfig()
        .then(setConfig)
        .catch(() => setConfigError('Can’t reach the server. It may be waking up – please try again in a moment.')),
    [],
  )

  useEffect(() => {
    fetchConfig()
    return onSessionChange((s) => {
      if (!s) setLockOnStart(false)
      setSession(s)
    })
  }, [fetchConfig])

  const retryConfig = () => {
    setConfigError('')
    fetchConfig()
  }

  if (!session) return <Login config={config} configError={configError} onRetry={retryConfig} />
  return <ChatApp key={session.user.id} me={session.user} config={config} lockOnStart={lockOnStart} />
}

/**
 * Fingerprint app lock: locked when the app opens, and again when it comes back after being
 * minimised for longer than the chosen delay. While the app is in the background with the lock on,
 * the chats are blurred so they don't show in Android's recent-apps preview.
 */
function useAppLock(me, lockOnStart) {
  const [locked, setLocked] = useState(() => lockOnStart && !!getLock(me.id))

  useEffect(() => {
    let hiddenAt = 0
    const onVisibility = () => {
      const lock = getLock(me.id)
      if (document.visibilityState === 'hidden') {
        // Our own fingerprint prompt or the photo picker briefly hide the page: that isn't leaving.
        if (!lock || hiddenByUs()) return
        hiddenAt = Date.now()
        document.body.classList.add('privacy-blur')
        // Render the lock screen now, before Android takes the recent-apps snapshot.
        if (lock.delay === 0) flushSync(() => setLocked(true))
      } else {
        document.body.classList.remove('privacy-blur')
        if (lock && hiddenAt && Date.now() - hiddenAt >= lock.delay * 1000) setLocked(true)
        hiddenAt = 0
      }
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      document.body.classList.remove('privacy-blur')
    }
  }, [me.id])

  return [locked, setLocked]
}

function ChatApp({ me, config, lockOnStart }) {
  const [locked, setLocked] = useAppLock(me, lockOnStart)
  const onUnlocked = useCallback(() => setLocked(false), [setLocked])
  const lockedRef = useRef(locked)
  useEffect(() => {
    lockedRef.current = locked
  }, [locked])

  // A "call back" from a notification waits until the app is unlocked.
  const pendingCall = useRef(null)
  const placePendingCall = useCallback((c) => {
    const req = pendingCall.current
    if (!c || !req || lockedRef.current) return
    pendingCall.current = null
    const peer = c.contacts.get(req.peerId)
    if (!peer) return
    // Anyone can craft the ?call= URL (e.g. send it as a link in a chat), so never start a call,
    // let alone switch the camera on, without the user confirming who they are calling.
    if (req.ask && !confirm(`Start a ${req.video ? 'video' : 'voice'} call with ${peer.name}?`)) return
    c.calls.start(req.peerId, req.video).catch(() => {})
  }, [])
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
        pendingCall.current = { peerId: params.get('chat'), video: callBack === 'video', ask: true }
        placePendingCall(c)
      })
      .catch((e) => !stopped && setError(e.message || 'Could not start.'))

    return () => {
      stopped = true
      c.removeEventListener('change', onChange)
      c.removeEventListener('connection', onConn)
      c.removeEventListener('replaced', onReplaced)
      c.stop()
    }
  }, [me, placePendingCall])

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
      if (e.data.call) {
        pendingCall.current = { peerId: e.data.peerId, video: e.data.call === 'video', ask: false }
        placePendingCall(client)
      }
    }
    document.addEventListener('visibilitychange', onVisible)
    navigator.serviceWorker?.addEventListener('message', onSwMessage)
    return () => {
      document.removeEventListener('visibilitychange', onVisible)
      navigator.serviceWorker?.removeEventListener('message', onSwMessage)
    }
  }, [client, activePeer, placePendingCall])

  // Place a "call back" that was waiting for the app to be unlocked.
  useEffect(() => {
    if (!locked) placePendingCall(client)
  }, [locked, client, placePendingCall])

  const doLogout = async () => {
    // Signing out is also the way out for someone who can no longer pass the fingerprint check.
    clearLock()
    // Best effort: unsubscribe from push, but never let it block signing out.
    await Promise.race([disablePush().catch(() => {}), new Promise((r) => setTimeout(r, 3000))])
    await logout()
  }

  const lockScreen = locked && <LockScreen me={me} onUnlocked={onUnlocked} onLogout={doLogout} />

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
  if (!client)
    return (
      <>
        <div className="center-screen muted">Unlocking your chats…</div>
        {lockScreen}
      </>
    )

  return (
    <>
    {/* While locked, nothing behind the lock screen can be reached by tapping, keyboard or screen reader. */}
    <div className={`layout ${activePeer ? 'has-chat' : ''}`} inert={locked}>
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
        onDeleted={(id) => activePeer === id && setActivePeer(null)}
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
      {showMenu && <Menu client={client} me={me} config={config} onClose={() => setShowMenu(false)} onLogout={doLogout} />}
    </div>
    {/* Outside the inert layout and above the lock screen, so incoming calls can still be answered. */}
    <CallScreen client={client} />
    {lockScreen}
    </>
  )
}
