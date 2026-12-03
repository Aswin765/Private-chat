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
const DISCONNECT_GRACE_MS = 12_000
const ENDED_SCREEN_MS = 1_800

function mediaError(e, video) {
  if (e?.name === 'NotAllowedError' || e?.name === 'SecurityError')
    return new Error(`${video ? 'Camera/microphone' : 'Microphone'} permission was blocked. Allow it for this site in your browser settings.`)
  if (e?.name === 'NotFoundError' || e?.name === 'OverconstrainedError')
    return new Error(video ? 'No camera or microphone was found on this device.' : 'No microphone was found on this device.')
  if (e?.name === 'NotReadableError') return new Error('Your camera or microphone is being used by another app.')
  return new Error('Could not start the call on this device.')
}

async function getMedia(video, facing = 'user') {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Calls are not supported in this browser.')
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio,
      video: video ? { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    })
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

/**
 * call.state: 'outgoing' (setting up) → 'ringing' (their phone rings) → 'connecting' → 'active' → 'ended'
 *             'incoming' (we are being called) → 'connecting' → 'active' → 'ended'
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
      this._emit()
    }
    const onState = () => {
      if (this.call !== call || call.state === 'ended') return
      const s = pc.connectionState || pc.iceConnectionState
      if (s === 'connected' || s === 'completed') {
        clearTimeout(call.disconnectTimer)
        call.reconnecting = false
        if (call.state !== 'active') {
          call.state = 'active'
          call.connectedAt = Date.now()
        }
        this._emit()
      } else if (s === 'disconnected') {
        call.reconnecting = true
        this._emit()
        clearTimeout(call.disconnectTimer)
        call.disconnectTimer = setTimeout(() => this._end(call, 'failed', { tell: true }), DISCONNECT_GRACE_MS)
      } else if (s === 'failed') {
        this._end(call, 'failed', { tell: true })
      }
    }
    pc.onconnectionstatechange = onState
    pc.oniceconnectionstatechange = onState
    for (const track of call.localStream.getTracks()) pc.addTrack(track, call.localStream)
    return pc
  }

  // ---------- outgoing ----------

  async start(peerId, video) {
    if (this.call) throw new Error('You are already in a call.')
    if (!this.client.contacts.get(peerId)?.publicKey) throw new Error('This contact hasn’t finished setting up PrivateChat yet.')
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

  toggleCamera() {
    const c = this.call
    if (!c?.localStream || !c.video) return
    const tracks = c.localStream.getVideoTracks()
    if (!tracks.length) return
    c.cameraOff = !c.cameraOff
    tracks.forEach((t) => (t.enabled = !c.cameraOff))
    this._emit()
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

  // ---------- signals from the other phone ----------

  onSignal(from, body) {
    const cid = typeof body.cid === 'string' ? body.cid.slice(0, 64) : null
    if (!cid) return
    const c = this.call

    if (body.t === 'call') {
      if (typeof body.sdp !== 'string' || body.sdp.length > 30_000) return
      if (c?.id === cid || this._endedIds.has(cid)) return // re-sent offer we already have / already ended
      if (c) {
        // Busy: tell them, and note the missed call.
        this.client.sendSignal(from, { t: 'end', cid, r: 'busy' }).catch(() => {})
        this._endedIds.add(cid)
        this.client.addCallLog(from, { dir: 'in', video: !!body.video, result: 'missed' })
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
      this._emit()
    } else if (body.t === 'answer' && c.dir === 'out' && (c.state === 'outgoing' || c.state === 'ringing')) {
      if (typeof body.sdp !== 'string' || body.sdp.length > 30_000) return
      clearInterval(c.resendTimer)
      clearTimeout(c.ringTimer)
      c.state = 'connecting'
      this._emit()
      c.pc.setRemoteDescription({ type: 'answer', sdp: body.sdp }).catch(() => this._end(c, 'failed', { tell: true }))
    } else if (body.t === 'end') {
      const r = body.r
      let result
      if (c.connectedAt) result = 'completed'
      else if (c.dir === 'out') result = r === 'busy' ? 'busy' : r === 'declined' ? 'declined' : 'no-answer'
      else result = 'missed'
      this._end(c, result, { tell: false })
    }
  }

  async _notifyIncoming(call) {
    if (document.visibilityState === 'visible') return
    if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
    const name = this.client.contacts.get(call.peerId)?.name || 'Someone'
    const reg = await navigator.serviceWorker?.getRegistration()
    reg?.showNotification('PrivateChat', {
      body: `📞 Incoming ${call.video ? 'video' : 'voice'} call from ${name}`,
      tag: `call-${call.peerId}`,
      requireInteraction: true,
      icon: '/icons/icon-192.png',
      data: { peerId: call.peerId },
    })
  }

  // ---------- ending ----------

  _end(call, result, { tell, log = true }) {
    if (!call || call.state === 'ended') return
    const reason = { completed: 'ended', cancelled: 'cancelled', declined: 'declined', 'no-answer': 'cancelled', failed: 'failed' }[result] || 'ended'
    if (tell) this.client.sendSignal(call.peerId, { t: 'end', cid: call.id, r: reason }).catch(() => {})

    clearInterval(call.resendTimer)
    clearTimeout(call.ringTimer)
    clearTimeout(call.disconnectTimer)
    call.localStream?.getTracks().forEach((t) => t.stop())
    call.pc?.close()
    this._endedIds.add(call.id)

    const duration = call.connectedAt ? Date.now() - call.connectedAt : 0
    call.state = 'ended'
    call.result = result
    call.duration = duration
    if (log) this.client.addCallLog(call.peerId, { dir: call.dir, video: call.video, result, duration, ts: call.startedAt })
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
