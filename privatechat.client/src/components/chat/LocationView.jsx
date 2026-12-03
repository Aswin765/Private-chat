import { useEffect, useMemo, useRef, useState } from 'react'
import { IconClose, IconPin } from '../Icons'
import { distanceMeters, formatDistance, isLiveNow } from '../../lib/location'
import { formatAgo, formatTime } from '../../lib/format'

function initials(name = '?') {
  return (
    name
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 2)
      .map((w) => w[0].toUpperCase())
      .join('') || '?'
  )
}

/** Marker element built with textContent (never innerHTML) so names can't inject markup. */
function pinElement(label, kind) {
  const el = document.createElement('div')
  el.className = `map-pin map-pin-${kind}`
  el.textContent = label
  return el
}

/**
 * Full-screen map showing the contact's location and yours.
 * - Theirs: the location message you tapped, otherwise their latest (live first).
 * - Yours: your live share in this chat, otherwise your current position (shown only to you).
 */
export default function LocationView({ client, peerId, focusId, version, onClose, onShare, onAsk }) {
  const peer = client.contacts.get(peerId)
  const mapEl = useRef(null)
  const mapRef = useRef(null) // { L, map, layers: { peer, me } }
  const fitted = useRef(false)
  const [ready, setReady] = useState(false)
  const [mapError, setMapError] = useState('')
  const [messages, setMessages] = useState([])
  const [device, setDevice] = useState(null) // your own position, not shared
  const [deviceError, setDeviceError] = useState('')

  useEffect(() => {
    let alive = true
    client.getMessages(peerId, 1000).then((m) => alive && setMessages(m.filter((x) => x.type === 'location' && x.loc)))
    return () => {
      alive = false
    }
  }, [client, peerId, version])

  const { theirs, mine } = useMemo(() => {
    const focus = messages.find((m) => m.id === focusId)
    const latest = (dir) => {
      const list = messages.filter((m) => m.dir === dir)
      return list.filter((m) => isLiveNow(m.loc)).at(-1) || list.at(-1)
    }
    const myLive = messages.filter((m) => m.dir === 'out' && isLiveNow(m.loc)).at(-1)
    return {
      theirs: focus?.dir === 'in' ? focus : latest('in'),
      mine: focus?.dir === 'out' ? focus : myLive,
    }
  }, [messages, focusId])

  const sharingIds = client.location.sharingWith(peerId)

  // Your own position (only on this phone) when you aren't sharing in this chat.
  const showDevice = !mine
  const watchDevice = () => {
    if (!navigator.geolocation) return setDeviceError('Location is not supported in this browser.')
    setDeviceError('')
    const id = navigator.geolocation.watchPosition(
      (p) => setDevice({ lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy || 0), at: Date.now() }),
      () => setDeviceError('Couldn’t get your position.'),
      { enableHighAccuracy: true, maximumAge: 15_000 },
    )
    return () => navigator.geolocation.clearWatch(id)
  }
  const [wantDevice, setWantDevice] = useState(false)
  useEffect(() => {
    if (!showDevice) return
    let stop
    let alive = true
    const begin = () => {
      if (alive && !stop) stop = watchDevice()
    }
    if (wantDevice) begin()
    // Otherwise only start by itself if location permission was already granted (no surprise prompt).
    else navigator.permissions?.query({ name: 'geolocation' }).then((p) => p.state === 'granted' && begin(), () => {})
    return () => {
      alive = false
      stop?.()
    }
  }, [showDevice, wantDevice])

  const theirPoint = theirs?.loc
  const myPoint = mine?.loc || (showDevice ? device : null)

  // Load Leaflet only when the map opens (keeps the main app small).
  useEffect(() => {
    let alive = true
    let map
    ;(async () => {
      try {
        const L = (await import('leaflet')).default
        await import('leaflet/dist/leaflet.css')
        if (!alive || !mapEl.current) return
        map = L.map(mapEl.current, { zoomControl: true }).setView([20, 0], 2)
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          maxZoom: 19,
          attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
          // OpenStreetMap requires a referrer; send only this site's origin, never the page path.
          referrerPolicy: 'strict-origin-when-cross-origin',
        }).addTo(map)
        mapRef.current = { L, map, layers: {} }
        setReady(true)
      } catch {
        if (alive) setMapError('The map couldn’t be loaded. Check your connection.')
      }
    })()
    return () => {
      alive = false
      map?.remove()
      mapRef.current = null
    }
  }, [])

  // Place / move the two markers.
  useEffect(() => {
    const m = mapRef.current
    if (!ready || !m) return
    const { L, map, layers } = m
    const place = (key, point, label, kind) => {
      if (!point) {
        layers[key]?.marker.remove()
        layers[key]?.circle.remove()
        delete layers[key]
        return
      }
      const ll = [point.lat, point.lng]
      if (!layers[key]) {
        const icon = L.divIcon({ html: pinElement(label, kind), className: 'map-pin-wrap', iconSize: [40, 40], iconAnchor: [20, 20] })
        layers[key] = {
          marker: L.marker(ll, { icon, keyboard: false }).addTo(map),
          circle: L.circle(ll, { radius: point.acc || 0, weight: 1, fillOpacity: 0.12, className: `acc-${kind}` }).addTo(map),
        }
      } else {
        layers[key].marker.setLatLng(ll)
        layers[key].circle.setLatLng(ll).setRadius(point.acc || 0)
      }
    }
    place('peer', theirPoint, initials(peer?.name), 'peer')
    place('me', myPoint, 'You', 'me')

    const pts = [theirPoint, myPoint].filter(Boolean).map((p) => [p.lat, p.lng])
    if (!fitted.current && pts.length) {
      fitted.current = true
      if (pts.length === 1) map.setView(pts[0], 16)
      else map.fitBounds(pts, { padding: [60, 60], maxZoom: 17 })
    }
  }, [ready, theirPoint, myPoint, peer?.name])

  const recenter = () => {
    const m = mapRef.current
    const pts = [theirPoint, myPoint].filter(Boolean).map((p) => [p.lat, p.lng])
    if (!m || !pts.length) return
    if (pts.length === 1) m.map.setView(pts[0], 16)
    else m.map.fitBounds(pts, { padding: [60, 60], maxZoom: 17 })
  }

  const theirStatus = theirs
    ? isLiveNow(theirs.loc)
      ? `Live · updated ${formatAgo(theirs.loc.at)} · until ${formatTime(theirs.loc.until)}`
      : theirs.loc.live
        ? `Live location ended · last seen ${formatAgo(theirs.loc.at)}`
        : `Shared ${formatAgo(theirs.ts)}`
    : `${peer?.name || 'They'} hasn’t shared a location yet`

  return (
    <div className="location-view" role="dialog" aria-modal="true" aria-label="Map">
      <header className="bar">
        <button className="icon-btn" onClick={onClose} aria-label="Close map">
          <IconClose />
        </button>
        <span className="bar-title">
          <strong>Location</strong>
          <span className="peer-status">{peer?.name}</span>
        </span>
        <button className="btn-link" onClick={recenter}>
          Recenter
        </button>
      </header>

      <div className="map" ref={mapEl}>
        {mapError && <p className="map-error">{mapError}</p>}
      </div>

      <div className="location-panel">
        <div className="loc-row">
          <span className="map-pin map-pin-peer small-pin">{initials(peer?.name)}</span>
          <span className="file-meta">
            <strong>{peer?.name}</strong>
            <span className="muted small">{theirStatus}</span>
          </span>
          {!isLiveNow(theirs?.loc) && (
            <button className="btn-link" onClick={onAsk}>
              Ask
            </button>
          )}
          {theirPoint && (
            <a
              className="btn-link"
              href={`https://www.google.com/maps/dir/?api=1&destination=${theirPoint.lat},${theirPoint.lng}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Directions
            </a>
          )}
        </div>

        <div className="loc-row">
          <span className="map-pin map-pin-me small-pin">You</span>
          <span className="file-meta">
            <strong>You</strong>
            <span className="muted small">
              {mine
                ? isLiveNow(mine.loc)
                  ? `Sharing live until ${formatTime(mine.loc.until)}`
                  : 'Shared location'
                : device
                  ? 'Your position – only you can see this'
                  : deviceError || 'Not sharing'}
            </span>
          </span>
          {sharingIds.length > 0 ? (
            <button className="btn-link danger-text" onClick={() => sharingIds.forEach((id) => client.location.stop(id))}>
              Stop sharing
            </button>
          ) : (
            <span className="loc-actions">
              {showDevice && !device && (
                <button className="btn-link" onClick={() => setWantDevice(true)}>
                  Show me
                </button>
              )}
              <button className="btn-link" onClick={onShare}>
                <IconPin size={16} /> Share
              </button>
            </span>
          )}
        </div>

        {theirPoint && myPoint && (
          <p className="loc-distance">
            {formatDistance(distanceMeters(theirPoint, myPoint))} apart
          </p>
        )}
      </div>
    </div>
  )
}
