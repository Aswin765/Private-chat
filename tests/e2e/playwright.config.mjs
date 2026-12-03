import { defineConfig } from '@playwright/test'

// End-to-end tests: two people (Alice and Bob) in two separate browser sessions, against a local API
// and the Vite dev server. Camera, microphone and GPS are simulated by Chromium.
export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.mjs',
  timeout: 180_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: 'list',
  use: {
    browserName: 'chromium',
    launchOptions: {
      args: [
        '--use-fake-ui-for-media-stream', // auto-allow camera/mic
        '--use-fake-device-for-media-stream', // synthetic camera + microphone
        '--autoplay-policy=no-user-gesture-required',
        '--disable-features=WebRtcHideLocalIpsWithMdns', // let the two local peers connect directly
      ],
    },
  },
  webServer: [
    {
      command: 'node start-api.mjs',
      url: 'http://localhost:5099/health',
      timeout: 180_000,
      reuseExistingServer: false,
      stdout: 'ignore',
    },
    {
      command: 'npm run dev -- --port 5173 --strictPort',
      cwd: '../../privatechat.client',
      url: 'http://localhost:5173',
      timeout: 60_000,
      reuseExistingServer: false,
    },
  ],
})
