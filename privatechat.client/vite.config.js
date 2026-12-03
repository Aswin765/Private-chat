import react from '@vitejs/plugin-react'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import process from 'node:process'
import { defineConfig, loadEnv } from 'vite'

/**
 * Writes dist/_headers for Netlify with a strict Content-Security-Policy that only allows
 * this site, Google Sign-In and your API (from VITE_API_URL). This blocks injected scripts
 * from sending your data anywhere else.
 */
function securityHeaders(apiUrl) {
  return {
    name: 'netlify-security-headers',
    apply: 'build',
    closeBundle() {
      const api = new URL(apiUrl)
      const ws = `${api.protocol === 'https:' ? 'wss:' : 'ws:'}//${api.host}`
      const csp = [
        "default-src 'self'",
        "script-src 'self' https://accounts.google.com/gsi/client",
        "style-src 'self' 'unsafe-inline' https://accounts.google.com/gsi/style",
        `connect-src 'self' ${api.origin} ${ws} https://accounts.google.com/gsi/`,
        'frame-src https://accounts.google.com/gsi/',
        // tile.openstreetmap.org: map images for the location view
        "img-src 'self' blob: data: https://*.googleusercontent.com https://tile.openstreetmap.org",
        "media-src 'self' blob:",
        "worker-src 'self'",
        "manifest-src 'self'",
        "object-src 'none'",
        "base-uri 'self'",
        "form-action 'self'",
        "frame-ancestors 'none'",
      ].join('; ')

      const headers = `/*
  Content-Security-Policy: ${csp}
  X-Content-Type-Options: nosniff
  X-Frame-Options: DENY
  Referrer-Policy: no-referrer
  Permissions-Policy: camera=(self), microphone=(self), geolocation=(self), payment=()
  Cross-Origin-Opener-Policy: same-origin-allow-popups
  Strict-Transport-Security: max-age=31536000; includeSubDomains

/sw.js
  Cache-Control: no-cache

/index.html
  Cache-Control: no-cache

/assets/*
  Cache-Control: public, max-age=31536000, immutable
`
      writeFileSync(resolve('dist', '_headers'), headers)
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const apiUrl = env.VITE_API_URL || 'http://localhost:5099'
  return {
    plugins: [react(), securityHeaders(apiUrl)],
    server: { port: 5173, strictPort: true },
    build: { sourcemap: false },
  }
})
