// Ringtones generated with Web Audio, so no sound files are needed.
//   'incoming': two-tone ring (we are being called)
//   'ringback': the "ring… ring…" tone the caller hears

let ctx = null

function audioContext() {
  const AC = window.AudioContext || window.webkitAudioContext
  if (!AC) return null
  ctx ||= new AC()
  if (ctx.state === 'suspended') ctx.resume().catch(() => {})
  return ctx
}

function beep(ac, freqs, start, length, volume) {
  const gain = ac.createGain()
  gain.gain.setValueAtTime(0, start)
  gain.gain.linearRampToValueAtTime(volume, start + 0.02)
  gain.gain.setValueAtTime(volume, start + length - 0.05)
  gain.gain.linearRampToValueAtTime(0, start + length)
  gain.connect(ac.destination)
  for (const f of freqs) {
    const osc = ac.createOscillator()
    osc.frequency.value = f
    osc.connect(gain)
    osc.start(start)
    osc.stop(start + length)
  }
}

/**
 * Plays a short one-off call sound:
 *   'connected' – rising chirp when the call connects
 *   'ended'     – falling tones when the call ends
 *   'busy'      – the "engaged" beeps when the other person is on another call
 *   'drop'      – a soft double beep when the connection drops and the call starts reconnecting
 */
export function playOnce(kind) {
  const ac = audioContext()
  if (!ac) return
  const t = ac.currentTime + 0.03
  if (kind === 'connected') {
    beep(ac, [660], t, 0.12, 0.12)
    beep(ac, [990], t + 0.14, 0.16, 0.12)
  } else if (kind === 'ended') {
    beep(ac, [880], t, 0.14, 0.1)
    beep(ac, [660], t + 0.17, 0.14, 0.1)
    beep(ac, [440], t + 0.34, 0.22, 0.1)
  } else if (kind === 'busy') {
    for (let i = 0; i < 4; i++) beep(ac, [480, 620], t + i * 0.5, 0.25, 0.08)
  } else if (kind === 'drop') {
    beep(ac, [520], t, 0.1, 0.08)
    beep(ac, [520], t + 0.18, 0.1, 0.08)
  }
}

/** Starts a looping tone; returns a function that stops it. */
export function playTone(kind) {
  const ac = audioContext()
  let stopped = false
  const cycle = () => {
    if (stopped || !ac) return
    const t = ac.currentTime + 0.05
    if (kind === 'incoming') {
      beep(ac, [880, 1100], t, 0.35, 0.18)
      beep(ac, [880, 1100], t + 0.5, 0.35, 0.18)
      navigator.vibrate?.([400, 150, 400])
    } else {
      beep(ac, [440, 480], t, 1.2, 0.08)
    }
  }
  cycle()
  const timer = setInterval(cycle, kind === 'incoming' ? 2500 : 3000)
  return () => {
    stopped = true
    clearInterval(timer)
    navigator.vibrate?.(0)
  }
}
