import { useEffect, useRef, useState } from 'react'
import { prepareWallpaper, useWallpaperUrl, wallpaperStyle } from '../lib/wallpaper'

/**
 * Choose a chat background from the phone's photos.
 * scope = 'default' (all chats) or a contact id (just that chat).
 */
export default function WallpaperPicker({ client, scope, wallpaperVersion }) {
  const isDefault = scope === 'default'
  const own = useWallpaperUrl(() => client.getOwnWallpaper(scope), `${scope}:${wallpaperVersion}`)
  const fallback = useWallpaperUrl(() => (isDefault ? Promise.resolve(null) : client.getOwnWallpaper('default')), `default:${wallpaperVersion}`)
  const [dim, setDim] = useState(null) // while dragging the slider
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef(null)
  const commitTimer = useRef(0)

  useEffect(() => () => clearTimeout(commitTimer.current), [])

  const shown = own || fallback
  const shownDim = own && dim !== null ? dim : shown?.dim

  const choose = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setError('')
    setBusy(true)
    try {
      await client.setWallpaper(scope, { blob: await prepareWallpaper(file) })
    } catch (err) {
      setError(err.message || 'Could not use that image.')
    } finally {
      setBusy(false)
    }
  }

  const changeDim = (value) => {
    setDim(value)
    clearTimeout(commitTimer.current)
    commitTimer.current = setTimeout(async () => {
      await client.setWallpaper(scope, { dim: value })
      setDim(null)
    }, 300)
  }

  return (
    <section className="wallpaper">
      <h3>{isDefault ? 'Chat wallpaper' : 'Wallpaper for this chat'}</h3>
      <div className="wallpaper-preview" style={wallpaperStyle(shown && { ...shown, dim: shownDim })}>
        <span className="wp-bubble in">Hi! 👋</span>
        <span className="wp-bubble out">Looks great</span>
        {!own && <span className="wp-label">{fallback ? 'Using your default wallpaper' : 'No wallpaper'}</span>}
      </div>

      {own && (
        <label className="wallpaper-dim">
          <span className="small muted">Dim</span>
          <input
            type="range"
            min="0"
            max="0.7"
            step="0.05"
            value={shownDim ?? 0.2}
            onChange={(e) => changeDim(Number(e.target.value))}
            aria-label="Dim wallpaper"
          />
        </label>
      )}

      <div className="wallpaper-actions">
        <button className="btn-secondary" onClick={() => fileRef.current?.click()} disabled={busy}>
          {busy ? 'Processing…' : own ? 'Change image' : 'Choose image'}
        </button>
        {own && (
          <button className="btn-link" onClick={() => client.removeWallpaper(scope)} disabled={busy}>
            {isDefault ? 'Remove' : 'Use default'}
          </button>
        )}
        <input ref={fileRef} type="file" accept="image/*" hidden onChange={choose} />
      </div>
      {error && <p className="warn small">{error}</p>}
      <p className="muted small">Saved only on this phone. {isDefault ? 'Used for every chat without its own wallpaper.' : 'Only you see it.'}</p>
    </section>
  )
}
