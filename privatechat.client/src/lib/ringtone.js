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
