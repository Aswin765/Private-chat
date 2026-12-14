// One-to-one audio and video calls over WebRTC.
//
// Security: call audio/video goes phone-to-phone, encrypted by WebRTC (DTLS-SRTP). The call set-up
// (SDP, which contains the encryption fingerprints) is itself end-to-end encrypted with the chat keys
// and sent through the server's live relay, so the server can't swap in its own keys and listen in.
// A TURN relay (if configured) only ever forwards already-encrypted packets.
import { api } from './api'

const RING_TIMEOUT_MS = 45_000
const OFFER_RESEND_MS = 4_000
const GATHER_TIMEOUT_MS = 3_500
const RECONNECT_GRACE_MS = 30_000 // how long a dropped call keeps trying to reconnect before giving up
const RESTART_EVERY_MS = 5_000 // ICE restart attempts while reconnecting
const RENEG_TIMEOUT_MS = 10_000
const ENDED_SCREEN_MS = 1_800
const WAITING_NOTICE_MS = 8_000

/** Quick replies offered when declining a call. */
export const QUICK_REPLIES = [
  'Can’t talk now. What’s up?',
  'I’ll call you right back.',
  'I’ll call you later.',
  'Can’t talk now. Call me later?',
]

function mediaError(e, video) {
  if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError')
    return new Error(`${video ? 'Camera/microphone' : 'Microphone'} permission was blocked. Allow it for this site in your browser settings.`)
  if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError')
    return new Error(video ? 'No camera or microphone was found on this device.' : 'No microphone was found on this device.')
  if (e?.name === 'NotReadableError') return new Error('Your camera or microphone is being used by another app.')
  return new Error('Could not start the call on this device.')
}

const AUDIO = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
const videoConstraints = (facing) => ({ facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } })

async function getMedia(video, facing = 'user') {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Calls are not supported in this browser.')
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: AUDIO, video: video ? videoConstraints(facing) : false })
  } catch (e) {
    throw mediaError(e, video)
  }
}

/** Waits until the browser has collected its network addresses, so they travel in one message. */
function gathered(pc) {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener('icegatheringstatechange', check)
      clearTimeout(t)
      resolve()
    }
    const check = () => pc.iceGatheringState === 'complete' && done()
    const t = setTimeout(done, GATHER_TIMEOUT_MS)
    pc.addEventListener('icegatheringstatechange', check)
  })
}

/** True when the browser can choose where call audio plays (speaker, earpiece, headset…). */
export const canChooseAudioOutput = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype

/**
 * call.state: 'outgoing' (setting up) → 'ringing' (their phone rings) → 'connecting' → 'active' → 'ended'
 *             'incoming' (we are being called) → 'connecting' → 'active' → 'ended'
 * While active, call.reconnecting is true when the network dropped and the call is trying to recover.
 */
export class CallManager extends EventTarget {
  constructor(client) {
    super()
    this.client = client
    this.call = null
    this._iceServers = null
    this._endedIds = new Set() // ignore late re-sent offers of calls that already ended
  }

  _emit() {
    this.dispatchEvent(new Event('change'))
  }

  async _getIceServers() {
    if (!this._iceServers) {
      try {
        this._iceServers = (await api('/api/rtc/ice')).iceServers
      } catch {
        this._iceServers = [{ urls: ['stun:stun.l.google.com:19302'] }]
      }
    }
    return this._iceServers
  }

  async _createPc(call) {
    const pc = new RTCPeerConnection({ iceServers: await this._getIceServers() })
    call.pc = pc
    call.remoteStream = new MediaStream()
    pc.ontrack = (e) => {
      if (!call.remoteStream.getTracks().includes(e.track)) call.remoteStream.addTrack(e.track)
      // A video track only counts once pictures actually arrive (see CallScreen).
      e.track.onunmute = () => this._emit()
      e.track.onmute = () => this._emit()
      this._emit()
    }
    const onState = () => {
      if (this.call !== call || call.state === 'ended') return
      const s = pc.connectionState || pc.iceConnectionState
      if (s === 'connected' || s === 'completed') {
        this._recovered(call)
        if (call.state !== 'active') {
          call.state = 'active'
          call.connectedAt = Date.now()
        }
        this._emit()
      } else if (s === 'disconnected' || s === 'failed') {
        this._lostConnection(call)
      }
    }
    pc.onconnectionstatechange = onState
    pc.oniceconnectionstatechange = onState
    for (const track of call.localStream.getTracks()) pc.addTrack(track, call.localStream)
    return pc
  }

  // ---------- reconnecting (network changes, Wi-Fi ↔ mobile data) ----------

  _lostConnection(call) {
    if (!call.connectedAt) {
      // Never connected: nothing to recover.
      if (call.pc?.connectionState === 'failed') this._end(call, 'failed', { tell: true })
      return
    }
    if (!call.reconnecting) {
      call.reconnecting = true
      call.reconnectDeadline = setTimeout(() => this._end(call, 'failed', { tell: true }), RECONNECT_GRACE_MS)
      this._emit()
    }
    this._scheduleRestart(call, 1500) // a short blip often recovers by itself
  }

  _scheduleRestart(call, delay = RESTART_EVERY_MS) {
    clearTimeout(call.restartTimer)
    call.restartTimer = setTimeout(() => {
      if (this.call !== call || !call.reconnecting || call.state === 'ended') return
      this._restartIce(call)
      this._scheduleRestart(call)
    }, delay)
  }

  /** The caller restarts ICE (new network paths); the person called asks the caller to do it. */
  _restartIce(call) {
    if (call.dir === 'out') this._renegotiate(call, { iceRestart: true })
    else this.client.sendSignal(call.peerId, { t: 'restart', cid: call.id }).catch(() => {})
  }

  _recovered(call) {
    clearTimeout(call.reconnectDeadline)
    clearTimeout(call.restartTimer)
    call.reconnecting = false
  }

  /** The chat connection or the network came back: retry a dropped call right away. */
  onNetworkBack() {
    const c = this.call
    if (c?.reconnecting && c.state !== 'ended') this._restartIce(c)
  }

  // ---------- renegotiation (adding video, ICE restarts) ----------

  /**
   * Sends a new offer for the running call. If both phones start one at the same moment,
   * the person who was called ("polite") gives way and the caller's offer wins.
   */
  async _renegotiate(call, { iceRestart = false } = {}) {
    const pc = call.pc
    if (!pc || call.state === 'ended' || this.call !== call) return
    if (call.negotiating || pc.signalingState !== 'stable') {
      call.renegPending = true
      call.renegIceRestart ||= iceRestart
      return
    }
    call.negotiating = true
    try {
      const offer = await pc.createOffer({ iceRestart })
      if (pc.signalingState !== 'stable') throw new Error('glare')
      await pc.setLocalDescription(offer)
      await gathered(pc)
      if (call.state === 'ended' || pc.signalingState !== 'have-local-offer') throw new Error('superseded')
      clearTimeout(call.renegTimer)
      call.renegTimer = setTimeout(() => this._renegotiationFailed(call), RENEG_TIMEOUT_MS)
      await this.client.sendSignal(call.peerId, { t: 'reneg', cid: call.id, sdp: pc.localDescription.sdp, video: call.video })
    } catch {
      this._renegotiationFailed(call)
    }
  }

  async _renegotiationFailed(call) {
    clearTimeout(call.renegTimer)
    if (call.pc?.signalingState === 'have-local-offer') await call.pc.setLocalDescription({ type: 'rollback' }).catch(() => {})
    call.negotiating = false
    // While reconnecting, the restart timer tries again; anything else (video) is retried once now.
    if (call.renegPending && !call.reconnecting) this._runPending(call)
  }

  _runPending(call) {
    if (!call.renegPending) return
    const iceRestart = call.renegIceRestart
    call.renegPending = false
    call.renegIceRestart = false
    this._renegotiate(call, { iceRestart })
  }

  async _onRenegOffer(call, body) {
    const pc = call.pc
    if (!pc || typeof body.sdp !== 'string' || body.sdp.length > 30_000) return
    if (pc.signalingState !== 'stable') {
      if (call.dir === 'out') return // impolite: our own offer wins, theirs is ignored
      await pc.setLocalDescription({ type: 'rollback' }).catch(() => {})
      clearTimeout(call.renegTimer)
      call.negotiating = false
      call.renegPending = true // send ours again afterwards
    }
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: body.sdp })
      if (body.video && !call.video) {
        // They turned their camera on: this becomes a video call. Our own camera stays off until we choose.
        call.video = true
        call.cameraOff = !call.localStream.getVideoTracks().length || call.cameraOff
      }
      await pc.setLocalDescription(await pc.createAnswer())
      await gathered(pc)
      await this.client.sendSignal(call.peerId, { t: 'reneg-answer', cid: call.id, sdp: pc.localDescription.sdp })
      this._emit()
    } catch (e) {
      console.warn('Renegotiation failed', e)
    }
    this._runPending(call)
  }

  async _onRenegAnswer(call, body) {
    const pc = call.pc
    if (!pc || pc.signalingState !== 'have-local-offer' || typeof body.sdp !== 'string' || body.sdp.length > 30_000) return
    clearTimeout(call.renegTimer)
    try {
      await pc.setRemoteDescription({ type: 'answer', sdp: body.sdp })
    } catch (e) {
      console.warn('Renegotiation answer rejected', e)
    }
    call.negotiating = false
    this._runPending(call)
  }

  // ---------- outgoing ----------

  async start(peerId, video) {
    if (this.call) throw new Error('You are already in a call.')
    if (!this.client.contacts.get(peerId)?.publicKey) throw new Error('This contact hasn’t finished setting up The One yet.')
    if (this.client.isOnHold(peerId)) throw new Error('Their security code changed. Review it in contact info before calling.')
    if (this.client.connection?.state !== 'Connected') throw new Error('You are offline. Calls need an internet connection.')

    const call = { id: crypto.randomUUID(), peerId, video, dir: 'out', state: 'outgoing', startedAt: Date.now(), muted: false, cameraOff: false, facing: 'user' }
    this.call = call
    this._emit()
    try {
      call.localStream = await getMedia(video)
      if (call.state === 'ended') return void call.localStream.getTracks().forEach((t) => t.stop())
      const pc = await this._createPc(call)
      await pc.setLocalDescription(await pc.createOffer())
      await gathered(pc)
      if (call.state === 'ended') return
      call.offer = { t: 'call', cid: call.id, video, sdp: pc.localDescription.sdp }
      await this._sendOffer(call)
      // Keep re-sending while ringing, so a phone that opens the app (e.g. from the push) still gets it.
      call.resendTimer = setInterval(() => this._sendOffer(call), OFFER_RESEND_MS)
      call.ringTimer = setTimeout(() => this._end(call, 'no-answer', { tell: true }), RING_TIMEOUT_MS)
    } catch (e) {
      this._end(call, 'failed', { tell: false, log: false })
      throw e
    }
  }

  async _sendOffer(call) {
    if (this.call !== call || (call.state !== 'outgoing' && call.state !== 'ringing')) return
    try {
      call.peerOnline = await this.client.sendSignal(call.peerId, call.offer, { ring: true })
      this._emit()
    } catch {
      /* offline for a moment – the next re-send retries */
    }
  }

  // ---------- incoming ----------

  async accept() {
    const call = this.call
    if (!call || call.state !== 'incoming') return
    // Never send our camera / microphone to an unreviewed key. The call keeps ringing so this
    // message shows on the call screen; the user can still decline.
    if (this.client.isOnHold(call.peerId))
      throw new Error('Their security code changed. Review it in contact info, then call them back.')
    call.state = 'connecting'
    clearTimeout(call.ringTimer)
    this._emit()
    try {
      try {
        call.localStream = await getMedia(call.video)
      } catch (e) {
        if (!call.video) throw e
        call.localStream = await getMedia(false) // no camera? join with audio only
        call.cameraOff = true
      }
      if (call.state === 'ended') return void call.localStream.getTracks().forEach((t) => t.stop())
      const pc = await this._createPc(call)
      await pc.setRemoteDescription({ type: 'offer', sdp: call.offerSdp })
      await pc.setLocalDescription(await pc.createAnswer())
      await gathered(pc)
      if (call.state === 'ended') return
      await this.client.sendSignal(call.peerId, { t: 'answer', cid: call.id, sdp: pc.localDescription.sdp })
    } catch (e) {
      this._end(call, 'failed', { tell: true })
      throw e
    }
  }

  decline() {
    if (this.call?.state === 'incoming') this._end(this.call, 'declined', { tell: true })
  }

  /** Declines the call and sends the caller a short text message instead. */
  async declineWithMessage(text) {
    const call = this.call
    if (call?.state !== 'incoming') return
    this._end(call, 'declined', { tell: true })
    await this.client.sendText(call.peerId, text)
  }

  hangup() {
    if (!this.call || this.call.state === 'ended') return
    const c = this.call
    this._end(c, c.connectedAt ? 'completed' : c.dir === 'out' ? 'cancelled' : 'declined', { tell: true })
  }

  // ---------- in-call controls ----------

  toggleMute() {
    const c = this.call
    if (!c?.localStream) return
    c.muted = !c.muted
    c.localStream.getAudioTracks().forEach((t) => (t.enabled = !c.muted))
    this._emit()
  }

  async toggleCamera() {
    const c = this.call
    if (!c?.localStream) return
    const tracks = c.localStream.getVideoTracks().filter((t) => t.readyState === 'live')
    if (!tracks.length) return this.enableVideo() // no camera yet (voice call, or joined without one)
    c.cameraOff = !c.cameraOff
    tracks.forEach((t) => (t.enabled = !c.cameraOff))
    this._emit()
  }

  /** Turns the camera on during a call: a voice call becomes a video call on both phones. */
  async enableVideo() {
    const c = this.call
    if (!c?.pc || c.state !== 'active') return
    const existing = c.localStream.getVideoTracks().find((t) => t.readyState === 'live')
    if (existing) {
      existing.enabled = true
      c.cameraOff = false
      c.video = true
      this._emit()
      return
    }
    let track
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: videoConstraints(c.facing) })
      track = s.getVideoTracks()[0]
    } catch (e) {
      throw mediaError(e, true)
    }
    if (this.call !== c || c.state === 'ended') return void track.stop()
    c.localStream.addTrack(track)
    // Reuse the video slot the other phone already offered, if there is one; otherwise add a new one.
    const slot = c.pc.getTransceivers().find((t) => t.receiver.track?.kind === 'video' && !t.sender.track && !t.stopped)
    if (slot) {
      await slot.sender.replaceTrack(track)
      slot.direction = 'sendrecv'
    } else {
      c.pc.addTrack(track, c.localStream)
    }
    c.video = true
    c.cameraOff = false
    this._emit()
    await this._renegotiate(c)
  }

  async switchCamera() {
    const c = this.call
    const old = c?.localStream?.getVideoTracks()[0]
    if (!old || !c.pc) return
    const facing = c.facing === 'user' ? 'environment' : 'user'
    try {
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { exact: facing } } })
      const track = s.getVideoTracks()[0]
      track.enabled = !c.cameraOff
      await c.pc.getSenders().find((x) => x.track?.kind === 'video')?.replaceTrack(track)
      old.stop()
      c.localStream.removeTrack(old)
      c.localStream.addTrack(track)
      c.facing = facing
      this._emit()
    } catch {
      /* the device has only one camera */
    }
  }

  /** Lists the places call audio can play (speaker, earpiece, headsets) – empty if the browser can't choose. */
  async audioOutputs() {
    if (!canChooseAudioOutput || !navigator.mediaDevices?.enumerateDevices) return []
    const devices = await navigator.mediaDevices.enumerateDevices()
    return devices.filter((d) => d.kind === 'audiooutput' && d.deviceId)
  }

  setAudioOutput(deviceId) {
    if (!this.call) return
    this.call.sinkId = deviceId
    this._emit()
  }

  /** Shows the call as a small bubble, so you can keep using the app during the call. */
  setMinimized(minimized) {
    if (!this.call) return
    this.call.minimized = minimized
    this._emit()
  }

  // ---------- signals from the other phone ----------

  onSignal(from, body) {
    const cid = typeof body.cid === 'string' ? body.cid.slice(0, 64) : null
    if (!cid) return
    const c = this.call

    if (body.t === 'call') {
      if (typeof body.sdp !== 'string' || body.sdp.length > 30_000) return
      if (c?.id === cid || this._endedIds.has(cid)) return // re-sent offer we already have / already ended
      if (c) {
        // Busy: tell them, note the missed call, and show "X is calling" on our call screen.
        this.client.sendSignal(from, { t: 'end', cid, r: 'busy' }).catch(() => {})
        this._endedIds.add(cid)
        this.client.addCallLog(from, { id: cid, dir: 'in', video: !!body.video, result: 'missed' })
        this._showWaiting(c, from)
        return
      }
      const call = { id: cid, peerId: from, video: !!body.video, dir: 'in', state: 'incoming', offerSdp: body.sdp, startedAt: Date.now(), muted: false, cameraOff: false, facing: 'user' }
      this.call = call
      call.ringTimer = setTimeout(() => this._end(call, 'missed', { tell: false }), RING_TIMEOUT_MS + 5_000)
      this.client.sendSignal(from, { t: 'ringing', cid }).catch(() => {})
      this._notifyIncoming(call)
      this._emit()
      return
    }

    if (!c || c.id !== cid || c.peerId !== from) return

    if (body.t === 'ringing' && c.state === 'outgoing') {
      c.state = 'ringing'
      c.peerRang = true
      this._emit()
    } else if (body.t === 'answer' && c.dir === 'out' && (c.state === 'outgoing' || c.state === 'ringing')) {
      if (typeof body.sdp !== 'string' || body.sdp.length > 30_000) return
      clearInterval(c.resendTimer)
      clearTimeout(c.ringTimer)
      c.state = 'connecting'
      this._emit()
      c.pc.setRemoteDescription({ type: 'answer', sdp: body.sdp }).catch(() => this._end(c, 'failed', { tell: true }))
    } else if (body.t === 'reneg' && c.connectedAt) {
      this._onRenegOffer(c, body)
    } else if (body.t === 'reneg-answer') {
      this._onRenegAnswer(c, body)
    } else if (body.t === 'restart' && c.dir === 'out' && c.connectedAt) {
      this._renegotiate(c, { iceRestart: true })
    } else if (body.t === 'end') {
      const r = body.r
      let result
      if (c.connectedAt) result = 'completed'
      else if (c.dir === 'out') result = r === 'busy' ? 'busy' : r === 'declined' ? 'declined' : 'no-answer'
      else result = 'missed'
      this._end(c, result, { tell: false })
    }
  }

  _showWaiting(call, from) {
    call.waiting = this.client.contacts.get(from)?.name || 'Someone'
    clearTimeout(call.waitingTimer)
    call.waitingTimer = setTimeout(() => {
      call.waiting = null
      this._emit()
    }, WAITING_NOTICE_MS)
    this._emit()
  }

  /**
   * The caller tells us about a call we never saw (our app was closed or offline). This arrives as a
   * stored message, so it also reaches a phone that comes online later.
   */
  async onRemoteMissed(from, body) {
    const cid = typeof body.cid === 'string' ? body.cid.slice(0, 64) : null
    if (!cid || this.call?.id === cid) return
    const ts = Math.min(Number(body.ts) || Date.now(), Date.now())
    const logged = await this.client.addCallLog(from, { id: cid, dir: 'in', video: !!body.video, result: 'missed', ts })
    if (logged) this._notifyMissed(from, !!body.video)
  }

  async _notifyIncoming(call) {
    if (document.visibilityState === 'visible') return
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const name = this.client.contacts.get(call.peerId)?.name || 'Someone'
    const reg = await navigator.serviceWorker?.getRegistration()
    reg?.showNotification('The One', {
      body: `📞 Incoming ${call.video ? 'video' : 'voice'} call from ${name}`,
      tag: `call-${call.peerId}`,
      requireInteraction: true,
      icon: '/icons/icon-192.png',
      data: { peerId: call.peerId },
    })
  }

  /** "Missed call from X" with a Call back button (replaces the "Incoming call" notification). */
  async _notifyMissed(peerId, video) {
    if (document.visibilityState === 'visible') return
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const name = this.client.contacts.get(peerId)?.name || 'Someone'
    const reg = await navigator.serviceWorker?.getRegistration()
    reg?.showNotification('The One', {
      body: `Missed ${video ? 'video' : 'voice'} call from ${name}`,
      tag: `call-${peerId}`,
      renotify: true,
      icon: '/icons/icon-192.png',
      data: { peerId, call: video ? 'video' : 'voice' },
      actions: [
        { action: 'call', title: 'Call back' },
        { action: 'open', title: 'Message' },
      ],
    })
  }

  // ---------- ending ----------

  _end(call, result, { tell, log = true }) {
    if (!call || call.state === 'ended') return
    const reason = { completed: 'ended', cancelled: 'cancelled', declined: 'declined', 'no-answer': 'cancelled', failed: 'failed' }[result] || 'ended'
    if (tell) this.client.sendSignal(call.peerId, { t: 'end', cid: call.id, r: reason }).catch(() => {})

    // Their phone never got the call (app closed / offline): leave a "missed call" note for when it's back.
    if (call.dir === 'out' && !call.connectedAt && !call.peerRang && (result === 'no-answer' || result === 'cancelled') && call.offer) {
      this.client.queueControl(call.peerId, { t: 'missed', cid: call.id, video: call.video, ts: call.startedAt }).catch(() => {})
    }

    clearInterval(call.resendTimer)
    clearTimeout(call.ringTimer)
    clearTimeout(call.reconnectDeadline)
    clearTimeout(call.restartTimer)
    clearTimeout(call.renegTimer)
    clearTimeout(call.waitingTimer)
    call.localStream?.getTracks().forEach((t) => t.stop())
    call.pc?.close()
    this._endedIds.add(call.id)

    const duration = call.connectedAt ? Date.now() - call.connectedAt : 0
    call.state = 'ended'
    call.result = result
    call.duration = duration
    call.reconnecting = false
    if (log) this.client.addCallLog(call.peerId, { id: call.id, dir: call.dir, video: call.video, result, duration, ts: call.startedAt })
    if (call.dir === 'in' && result === 'missed') this._notifyMissed(call.peerId, call.video)
    this._emit()

    // Show "Call ended" briefly, then close the call screen.
    setTimeout(() => {
      if (this.call === call) {
        this.call = null
        this._emit()
      }
    }, ENDED_SCREEN_MS)
  }

  /** Signing out / closing: end any call. */
  dispose() {
    if (this.call) this._end(this.call, this.call.connectedAt ? 'completed' : 'cancelled', { tell: true })
  }
}
