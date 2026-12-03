// End-to-end: fingerprint / face sign-in (WebAuthn passkeys).
// Chromium's virtual authenticator stands in for the phone's fingerprint / face sensor and always
// "recognises" the user, so the real browser ↔ API ceremony runs without hardware.
import { expect, test } from '@playwright/test'
import { seedUsers } from './seed.mjs'

const APP = 'http://localhost:5173/'

test.describe.serial('Fingerprint / face sign-in', () => {
  let ctx, page, carol

  test.beforeAll(async ({ browser }) => {
    ;({ carol } = seedUsers([{ key: 'carol', name: 'Carol', email: 'carol@e2e.test' }]))
    ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } })
    const session = {
      accessToken: 'expired',
      refreshToken: carol.refreshToken,
      expiresAt: 0,
      user: { id: carol.id, email: carol.email, name: carol.name, pictureUrl: null, publicKey: null, lastSeenAt: new Date().toISOString() },
    }
    // Seed the Google-style session once only, so that after "Sign out" a reload stays signed out.
    await ctx.addInitScript((s) => {
      if (sessionStorage.getItem('seeded')) return
      sessionStorage.setItem('seeded', '1')
      localStorage.setItem('pc.session', s)
    }, JSON.stringify(session))
    page = await ctx.newPage()

    // A built-in authenticator with user verification, like a phone's fingerprint / face sensor.
    const cdp = await ctx.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })

    await page.goto(APP)
    await expect(page.locator('.conn-connected')).toBeVisible({ timeout: 60_000 })
  })

  test.afterAll(async () => {
    await ctx?.close()
  })

  const openSettings = async () => {
    await page.getByRole('button', { name: 'Menu' }).click()
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  }

  const signOut = async () => {
    await openSettings()
    await page.getByRole('button', { name: 'Sign out' }).click()
    await expect(page.locator('.login')).toBeVisible()
  }

  test('set up on this device, sign out, sign back in with fingerprint / face', async () => {
    await openSettings()
    await page.getByRole('button', { name: 'Set up' }).click()
    await expect(page.getByText('sign-in is on for this device')).toBeVisible()
    const devices = page.getByRole('list', { name: 'Devices that can sign in with fingerprint or face' })
    await expect(devices.locator('li')).toHaveCount(1)
    await expect(devices).toContainText('Chrome on')

    // Setting it up twice on the same device is refused by the device itself.
    await page.getByRole('button', { name: 'Set up' }).click()
    await expect(page.getByText('already set up')).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).click()

    await signOut()
    const button = page.locator('.passkey-btn')
    await expect(button).toBeVisible()
    await expect(button).toHaveClass(/btn-primary/) // this device has a passkey → offered first
    await button.click()
    await expect(page.locator('.conn-connected')).toBeVisible({ timeout: 60_000 })

    await openSettings()
    await expect(devices).toContainText('last used')
  })

  test('a removed device can no longer sign in', async () => {
    page.once('dialog', (d) => d.accept())
    await page.getByRole('button', { name: /^Remove / }).click()
    const devices = page.getByRole('list', { name: 'Devices that can sign in with fingerprint or face' })
    await expect(devices).toHaveCount(0)
    await page.getByRole('button', { name: 'Close' }).click()

    await signOut()
    await page.locator('.passkey-btn').click()
    await expect(page.locator('.login-error')).toContainText('no longer set up')
    await expect(page.locator('.login')).toBeVisible()
  })
})
