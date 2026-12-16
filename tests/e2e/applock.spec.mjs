// End-to-end: fingerprint app lock (asked on open and when coming back from the background).
// Chromium's virtual authenticator stands in for the phone's fingerprint sensor; flipping its
// "user verified" flag simulates a finger that is / isn't recognised.
import { expect, test } from '@playwright/test'
import { seedUsers } from './seed.mjs'

const APP = 'http://localhost:5173/'

test.describe.serial('Fingerprint app lock', () => {
  let ctx, page, cdp, authenticatorId, dave

  test.beforeAll(async ({ browser }) => {
    ;({ dave } = seedUsers([{ key: 'dave', name: 'Dave', email: 'dave@e2e.test' }]))
    ctx = await browser.newContext({ viewport: { width: 1100, height: 800 } })
    const session = {
      accessToken: 'expired',
      refreshToken: dave.refreshToken,
      expiresAt: 0,
      user: { id: dave.id, email: dave.email, name: dave.name, pictureUrl: null, publicKey: null, lastSeenAt: new Date().toISOString() },
    }
    await ctx.addInitScript((s) => {
      if (sessionStorage.getItem('seeded')) return
      sessionStorage.setItem('seeded', '1')
      localStorage.setItem('pc.session', s)
    }, JSON.stringify(session))
    page = await ctx.newPage()

    cdp = await ctx.newCDPSession(page)
    await cdp.send('WebAuthn.enable')
    ;({ authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    }))

    await page.goto(APP)
    await expect(page.locator('.conn-connected')).toBeVisible({ timeout: 60_000 })
  })

  test.afterAll(async () => {
    await ctx?.close()
  })

  const fingerprintRecognised = (isUserVerified) =>
    cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified })

  const openSettings = async () => {
    await page.getByRole('button', { name: 'Menu' }).click()
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible()
  }

  /** Minimise the app for a moment and bring it back (what pressing Home and reopening does). */
  const minimiseAndReturn = async () => {
    await page.waitForTimeout(1600) // past the grace period that follows our own fingerprint prompt
    await page.evaluate(() => {
      const set = (v) => {
        Object.defineProperty(document, 'visibilityState', { value: v, configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
      }
      set('hidden')
      set('visible')
    })
  }

  const lockScreen = () => page.getByRole('dialog', { name: 'The One is locked' })

  test('turning the lock on asks for the fingerprint and sets up the passkey', async () => {
    await openSettings()
    await page.getByRole('button', { name: 'Toggle app lock' }).click()
    await expect(page.getByText('App lock is on')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Toggle app lock' })).toHaveAttribute('aria-pressed', 'true')
    // It reused fingerprint sign-in, so this device now shows up there too.
    await expect(page.getByRole('list', { name: 'Devices that can sign in with fingerprint or face' }).locator('li')).toHaveCount(1)
    await page.getByRole('button', { name: 'Close' }).click()
  })

  test('opening the app is blocked until the fingerprint is recognised', async () => {
    await fingerprintRecognised(false)
    await page.reload()
    await expect(lockScreen()).toBeVisible()
    await expect(page.locator('.layout')).toHaveAttribute('inert', '')

    await page.getByRole('button', { name: 'Unlock' }).click()
    await expect(page.locator('.lock-card .login-error')).toContainText('cancelled')
    await expect(lockScreen()).toBeVisible()

    await fingerprintRecognised(true)
    await page.getByRole('button', { name: 'Unlock' }).click()
    await expect(lockScreen()).toBeHidden()
    await expect(page.locator('.layout')).not.toHaveAttribute('inert')
  })

  test('minimising the app locks it again', async () => {
    await fingerprintRecognised(false) // keep it locked so we can see it
    await minimiseAndReturn()
    await expect(lockScreen()).toBeVisible()
    await fingerprintRecognised(true)
    await page.getByRole('button', { name: 'Unlock' }).click()
    await expect(lockScreen()).toBeHidden()
  })

  test('with a delay, a short trip to the background does not lock', async () => {
    await openSettings()
    await page.getByRole('combobox', { name: 'When to lock' }).selectOption({ label: 'After 1 minute in the background' })
    await page.getByRole('button', { name: 'Close' }).click()
    await minimiseAndReturn()
    await page.waitForTimeout(500)
    await expect(lockScreen()).toBeHidden()
  })

  test('turning the lock off needs the fingerprint too', async () => {
    await openSettings()
    await fingerprintRecognised(false)
    await page.getByRole('button', { name: 'Toggle app lock' }).click()
    await expect(page.getByText('cancelled')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Toggle app lock' })).toHaveAttribute('aria-pressed', 'true')

    await fingerprintRecognised(true)
    await page.getByRole('button', { name: 'Toggle app lock' }).click()
    await expect(page.getByText('App lock is off')).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).click()

    await page.reload()
    await expect(page.locator('.conn-connected')).toBeVisible({ timeout: 60_000 })
    await expect(lockScreen()).toBeHidden()
  })

  test('someone who can’t pass the fingerprint check can sign out instead', async () => {
    await openSettings()
    await page.getByRole('button', { name: 'Toggle app lock' }).click() // on again
    await expect(page.getByText('App lock is on')).toBeVisible()
    await page.getByRole('button', { name: 'Close' }).click()

    await fingerprintRecognised(false)
    await page.reload()
    await expect(lockScreen()).toBeVisible()
    page.once('dialog', (d) => d.accept())
    await page.getByRole('button', { name: /Sign out/ }).click()
    await expect(page.locator('.login')).toBeVisible()
    expect(await page.evaluate(() => localStorage.getItem('pc.applock'))).toBeNull()
  })
})
