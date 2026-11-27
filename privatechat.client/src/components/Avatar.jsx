import { useState } from 'react'

const COLORS = ['#0b7d62', '#2563eb', '#9333ea', '#c2410c', '#be123c', '#0e7490', '#4d7c0f', '#7c3aed']

export default function Avatar({ user, size = 44, online = false }) {
  const [broken, setBroken] = useState(false)
  const name = user?.name || user?.email || '?'
  const initials = name
    .split(/\s+/)
    .map((p) => p[0])
    .slice(0, 2)
    .join('')
    .toUpperCase()
  const color = COLORS[[...(user?.id || name)].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length]

  return (
    <span className="avatar" style={{ width: size, height: size, fontSize: size * 0.4 }}>
      {user?.pictureUrl && !broken ? (
        <img src={user.pictureUrl} alt="" referrerPolicy="no-referrer" onError={() => setBroken(true)} />
      ) : (
        <span className="avatar-initials" style={{ background: color }}>
          {initials}
        </span>
      )}
      {online && <span className="avatar-online" aria-label="online" />}
    </span>
  )
}
