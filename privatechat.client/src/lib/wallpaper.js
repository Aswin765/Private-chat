// Chat wallpaper helpers. Wallpapers stay on this phone (IndexedDB) and are never uploaded.
import { useEffect, useState } from 'react'

const MAX_SIDE = 1920
const MAX_INPUT_BYTES = 25 * 1024 * 1024

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => resolve({ source: img, width: img.naturalWidth, height: img.naturalHeight, done: () => URL.revokeObjectURL(url) })
    img.onerror = () => {
      URL.revokeObjectURL(url)
      reject(new Error('This image format can’t be opened here. Try a JPG or PNG.'))
    }
    img.src = url
  })
}

/** Shrinks a photo to at most 1920px on its longest side and re-encodes it as JPEG (also strips metadata like GPS). */
export async function prepareWallpaper(file) {
  if (!file.type.startsWith('image/') && !/\.(heic|heif)$/i.test(file.name)) throw new Error('Please choose an image file.')
  if (file.size > MAX_INPUT_BYTES) throw new Error('That image is too large (max 25 MB).')

  let img
  try {
    const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' })
    img = { source: bitmap, width: bitmap.width, height: bitmap.height, done: () => bitmap.close() }
  } catch {
    img = await loadImage(file) // e.g. Safari with HEIC photos
  }
  try {
    const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.width * scale)
    canvas.height = Math.round(img.height * scale)
    canvas.getContext('2d').drawImage(img.source, 0, 0, canvas.width, canvas.height)
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.85))
    if (!blob) throw new Error('Could not process the image.')
    return blob
  } finally {
    img.done()
  }
}

/** CSS background for a wallpaper, with a dark layer on top so messages stay readable. */
export function wallpaperStyle(wp) {
  if (!wp?.url) return undefined
  const d = wp.dim ?? 0.2
  return {
    backgroundImage: `linear-gradient(rgb(0 0 0 / ${d}), rgb(0 0 0 / ${d})), url("${wp.url}")`,
    backgroundSize: 'cover',
    backgroundPosition: 'center',
    backgroundRepeat: 'no-repeat',
  }
}

/** Loads a wallpaper as an object URL. `load` returns { blob, dim } or null; `key` triggers a reload. */
export function useWallpaperUrl(load, key) {
  const [wp, setWp] = useState(null)
  useEffect(() => {
    let alive = true
    let url
    load().then((rec) => {
      if (!alive) return
      if (rec?.blob) {
        url = URL.createObjectURL(rec.blob)
        setWp({ url, dim: rec.dim })
      } else {
        setWp(null)
      }
    })
    return () => {
      alive = false
      if (url) URL.revokeObjectURL(url)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  return wp
}
