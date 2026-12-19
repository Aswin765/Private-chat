// End-to-end: Alice and Bob in two separate browser sessions, talking through the real API.
import { expect, test } from '@playwright/test'
import { seedUsers } from './seed.mjs'

const APP = 'http://localhost:5173/'
const ALICE_POS = { latitude: 51.5007, longitude: -0.1246 } // London
const BOB_POS = { latitude: 51.5079, longitude: -0.0877 } // ~2.6 km away

const pageErrors = []
let users, alice, bob

async function openAs(browser, user, geolocation) {
  const ctx = await browser.newContext({
    permissions: ['geolocation', 'camera', 'microphone'],
    geolocation,
    viewport: { width: 1100, height: 800 },
  })
  const session = {
    accessToken: 'expired',
    refreshToken: user.refreshToken,
    expiresAt: 0, // forces the app to sign in through /api/auth/refresh
    user: { id: user.id, email: user.email, name: user.name, pictureUrl: null, publicKey: null, lastSeenAt: new Date().toISOString() },
  }
  // Only on first load: after that the app keeps its own rotated session.
  await ctx.addInitScript((s) => localStorage.getItem('pc.session') || localStorage.setItem('pc.session', s), JSON.stringify(session))
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(`${user.name}: ${e.message}`))
  await page.goto(APP)
  await expect(page.locator('.conn-connected')).toBeVisible({ timeout: 60_000 })
  return { ctx, page }
}

async function openChat(page, name) {
  await page.locator('.chat-row', { hasText: name }).first().click()
  await expect(page.locator('.chat .bar-title strong')).toHaveText(name)
}

async function send(page, text) {
  const box = page.getByLabel('Message', { exact: true })
  await box.fill(text)
  await box.press('Enter')
}

// A message row by its own text (not text inside a quoted reply).
const row = (page, text) =>
  page
    .locator('.msg-row')
    .filter({ has: page.locator('.msg-text, .msg-deleted', { hasText: text }) })
    .last()

async function select(page, text) {
  await row(page, text).click({ button: 'right' })
  await expect(page.locator('.select-bar')).toBeVisible()
}

test.describe.serial('The One', () => {
  test.beforeAll(async ({ browser }) => {
    users = seedUsers([
      { key: 'alice', name: 'Alice', email: 'alice@e2e.test' },
      { key: 'bob', name: 'Bob', email: 'bob@e2e.test' },
    ])
    alice = await openAs(browser, users.alice, ALICE_POS)
    bob = await openAs(browser, users.bob, BOB_POS)
    // Each sees the other once both have published their encryption keys.
    await expect(alice.page.locator('.chat-row', { hasText: 'Bob' })).toBeVisible()
    await alice.page.waitForTimeout(1500)
    await openChat(alice.page, 'Bob')
    await openChat(bob.page, 'Alice')
  })

  test.afterAll(async () => {
    await alice?.ctx.close()
    await bob?.ctx.close()
  })

  test('messages: send, reply, react, edit, delete for everyone', async () => {
    const a = alice.page
    const b = bob.page

    await send(a, 'Hello Bob 👋')
    await expect(row(b, 'Hello Bob 👋')).toBeVisible()
    await expect(row(a, 'Hello Bob 👋').locator('.tick-read')).toBeVisible() // blue ticks: Bob has the chat open

    // Bob replies to that exact message.
    await select(b, 'Hello Bob 👋')
    await b.getByRole('button', { name: 'Reply', exact: true }).click()
    await expect(b.locator('.reply-preview')).toContainText('Hello Bob')
    await send(b, 'Hi Alice!')
    await expect(row(a, 'Hi Alice!').locator('.quote')).toContainText('Hello Bob 👋')

    // Alice reacts with 👍.
    await select(a, 'Hi Alice!')
    await a.getByRole('button', { name: 'React 👍' }).click()
    await expect(row(b, 'Hi Alice!').locator('.reactions')).toContainText('👍')

    // Alice edits her message.
    await select(a, 'Hello Bob 👋')
    await a.getByRole('button', { name: 'Edit', exact: true }).click()
    await a.getByLabel('Message', { exact: true }).fill('Hello Bob, edited')
    await a.getByRole('button', { name: 'Save edit' }).click()
    await expect(row(b, 'Hello Bob, edited')).toContainText('edited')

    // Alice deletes a message for everyone.
    await send(a, 'oops, wrong chat')
    await expect(row(b, 'oops, wrong chat')).toBeVisible()
    await select(a, 'oops, wrong chat')
    await a.getByRole('button', { name: 'Delete', exact: true }).click()
    await a.getByRole('button', { name: 'Delete for everyone' }).click()
    await expect(row(a, 'You deleted this message')).toBeVisible()
    await expect(row(b, 'This message was deleted')).toBeVisible()
    await expect(b.locator('.msg-row', { hasText: 'oops, wrong chat' })).toHaveCount(0)
  })

  test('ask for location: Bob approves, then allows it automatically', async () => {
    const a = alice.page
    const b = bob.page

    await a.getByLabel('Share location').click()
    await a.getByRole('button', { name: /Ask Bob for their location/ }).click()
    const request = b.locator('.loc-request').last()
    await expect(request).toContainText('Alice wants to see your location')
    await request.getByRole('button', { name: 'Share once' }).click()

    await expect(a.locator('.loc-request').last()).toContainText('They shared their location')
    await expect(a.locator('.loc-card')).toHaveCount(1)

    // Map with both people and the distance between them.
    await a.locator('.loc-card').last().click()
    await expect(a.locator('.location-view')).toBeVisible()
    await expect(a.locator('.map .map-pin-peer')).toBeVisible()
    await expect(a.locator('.map .map-pin-me')).toBeVisible()
    await expect(a.locator('.loc-distance')).toHaveText(/^2\.\d km apart$/)
    await a.getByLabel('Close map').click()

    // Bob lets Alice see his location whenever she asks.
    await b.locator('.chat-peer').click()
    await b.getByLabel('Let Alice see my location when they ask').click()
    await b.locator('.modal').getByLabel('Close').click()

    await a.getByLabel('Share location').click()
    await a.getByRole('button', { name: /Ask Bob for their location/ }).click()
    await expect(b.locator('.loc-request').last()).toContainText('Shared automatically')
    await expect(a.locator('.loc-card')).toHaveCount(2)
    await expect(a.locator('.loc-request').last()).toContainText('They shared their location')
  })

  test('live location: Alice sees Bob move, then he stops sharing', async () => {
    const a = alice.page
    const b = bob.page

    await b.getByLabel('Share location').click()
    await b.getByRole('button', { name: '15 minutes' }).click()
    await expect(a.locator('.live-bar')).toContainText('Bob is sharing live location')
    await expect(b.locator('.live-bar')).toContainText('You are sharing your live location')

    await a.locator('.live-bar').getByRole('button', { name: 'View' }).click()
    const distance = a.locator('.loc-distance')
    await expect(distance).toHaveText(/^2\.\d km apart$/)

    // Bob walks ~2 km further east (updates are throttled to one per 5 s).
    await b.waitForTimeout(6000)
    await bob.ctx.setGeolocation({ latitude: BOB_POS.latitude, longitude: BOB_POS.longitude + 0.03 })
    await expect(distance).toHaveText(/^4\.\d km apart$/, { timeout: 30_000 })
    await a.getByLabel('Close map').click()

    await b.locator('.live-bar').getByRole('button', { name: 'Stop' }).click()
    await expect(a.locator('.live-bar')).toHaveCount(0)
    await expect(a.locator('.loc-card').last()).toContainText('Live location ended')
  })

  test('voice call: rings, connects, hangs up and is logged', async () => {
    const a = alice.page
    const b = bob.page

    await a.getByLabel('Voice call').click()
    await expect(b.locator('.call-status')).toHaveText('Incoming voice call')
    await expect(a.locator('.call-status')).toHaveText('Ringing…')
    await b.getByLabel('Accept').click()

    await expect(a.locator('.call-status')).toHaveText(/^\d+:\d\d$/, { timeout: 30_000 })
    await expect(b.locator('.call-status')).toHaveText(/^\d+:\d\d$/)
    await a.waitForTimeout(2500)

    // Mute toggles locally.
    await a.getByLabel('Mute').click()
    await expect(a.getByLabel('Unmute')).toBeVisible()

    await a.getByLabel('End call').click()
    await expect(b.locator('.call-screen')).toHaveCount(0, { timeout: 15_000 })
    await expect(a.locator('.call-screen')).toHaveCount(0, { timeout: 15_000 })
    await expect(a.locator('.call-log').last()).toContainText(/Voice call · 0:0\d/)
    await expect(b.locator('.call-log').last()).toContainText(/Voice call · 0:0\d/)
  })

  test('video call: both sides receive video', async () => {
    const a = alice.page
    const b = bob.page

    await b.getByLabel('Video call').click()
    await expect(a.locator('.call-status')).toHaveText('Incoming video call')
    await a.getByLabel('Accept').click()

    await expect(a.locator('.call-screen.with-video')).toBeVisible({ timeout: 30_000 })
    await expect(b.locator('.call-screen.with-video')).toBeVisible()
    for (const p of [a, b]) {
      await expect.poll(() => p.evaluate(() => document.querySelector('.remote-video')?.videoWidth || 0), { timeout: 20_000 }).toBeGreaterThan(0)
      await expect(p.locator('.local-video')).toBeVisible()
    }
    await expect(a.locator('.call-top span')).toHaveText(/^\d+:\d\d$/)

    await a.getByLabel('Turn camera off').click()
    await expect(a.getByLabel('Turn camera on')).toBeVisible()

    await b.getByLabel('End call').click()
    await expect(a.locator('.call-screen')).toHaveCount(0, { timeout: 15_000 })
    await expect(a.locator('.call-log').last()).toContainText('Video call ·')
  })

  test('declined call', async () => {
    const a = alice.page
    const b = bob.page

    await a.getByLabel('Voice call').click()
    await expect(b.locator('.call-status')).toHaveText('Incoming voice call')
    await b.getByLabel('Decline').click()
    await expect(a.locator('.call-status')).toHaveText('Call declined')
    await expect(a.locator('.call-log').last()).toContainText('Voice call declined')
    await expect(b.locator('.call-log').last()).toContainText('Declined voice call')
  })

  test('voice call: switch to video, minimise while chatting, audio output', async () => {
    const a = alice.page
    const b = bob.page

    await a.getByLabel('Voice call').click()
    await b.getByLabel('Accept').click()
    await expect(a.locator('.call-status')).toHaveText(/^\d+:\d\d$/, { timeout: 30_000 })

    // Alice turns her camera on: Bob now sees her video, and can turn his own camera on.
    await a.getByLabel('Switch to video').click()
    await expect(b.locator('.call-screen.with-video')).toBeVisible({ timeout: 20_000 })
    await expect.poll(() => b.evaluate(() => document.querySelector('.remote-video')?.videoWidth || 0), { timeout: 20_000 }).toBeGreaterThan(0)
    await expect(a.locator('.local-video')).toBeVisible()
    await b.getByLabel('Turn camera on').click()
    await expect(a.locator('.call-screen.with-video')).toBeVisible({ timeout: 20_000 })
    await expect.poll(() => a.evaluate(() => document.querySelector('.remote-video')?.videoWidth || 0), { timeout: 20_000 }).toBeGreaterThan(0)
    await expect(b.getByLabel('Turn camera off')).toBeVisible()

    // Audio output: a list of outputs, or a clear message when the browser can't switch.
    await a.getByLabel('Audio output').click()
    await expect(a.locator('.call-sheet, .call-error')).toBeVisible()
    if (await a.locator('.call-sheet').isVisible()) await a.locator('.call-sheet').getByText('Cancel').click()

    // Minimise: a bubble replaces the call screen and Alice can keep chatting during the call.
    await a.getByLabel('Minimise call').click()
    await expect(a.locator('.call-bubble')).toBeVisible()
    await expect(a.locator('.call-screen')).toHaveCount(0)
    await expect(a.locator('.call-bubble .call-status')).toHaveText(/^\d+:\d\d$/)
    await send(a, 'typing during the call')
    await expect(row(b, 'typing during the call')).toBeAttached()
    await a.getByLabel('Return to call').click()
    await expect(a.locator('.call-screen')).toBeVisible()

    await a.getByLabel('Minimise call').click()
    await a.locator('.call-bubble').getByLabel('End call').click()
    await expect(b.locator('.call-screen')).toHaveCount(0, { timeout: 15_000 })
    await expect(a.locator('.call-bubble')).toHaveCount(0, { timeout: 15_000 })
    await expect(a.locator('.call-log').last()).toContainText('Video call ·')
  })

  test('decline with a quick message', async () => {
    const a = alice.page
    const b = bob.page

    await a.getByLabel('Voice call').click()
    await expect(b.locator('.call-status')).toHaveText('Incoming voice call')
    await b.getByLabel('Reply with a message').click()
    await b.locator('.call-sheet').getByText('I’ll call you right back.').click()
    await expect(a.locator('.call-status')).toHaveText('Call declined')
    await expect(row(a, 'I’ll call you right back.')).toBeVisible()
  })

  test('calls tab lists the history and redials', async () => {
    const a = alice.page
    const b = bob.page

    await a.getByRole('tab', { name: 'Calls' }).click()
    const history = a.locator('.call-history')
    await expect(history.locator('.call-history-row').first()).toContainText('Bob')
    await expect(history).toContainText('Video call ·')
    await expect(history).toContainText('Voice call declined')

    await history.locator('.call-history-row').first().getByLabel(/call Bob$/).click()
    await expect(b.locator('.call-status')).toHaveText(/Incoming (voice|video) call/)
    await b.getByLabel('Decline').click()
    await expect(a.locator('.call-screen')).toHaveCount(0, { timeout: 15_000 })

    await a.getByRole('tab', { name: 'Chats' }).click()
    await expect(a.locator('.chat-row', { hasText: 'Bob' })).toBeVisible()
  })

  test('a call missed while the app was closed shows up when it opens', async () => {
    const a = alice.page

    // Bob closes the app.
    await bob.page.close()
    await a.waitForTimeout(1500)

    await a.getByLabel('Voice call').click()
    await expect(a.locator('.call-status')).toHaveText(/Calling/)
    await a.waitForTimeout(1500)
    await a.getByLabel('End call').click()
    await expect(a.locator('.call-screen')).toHaveCount(0, { timeout: 15_000 })

    // Bob opens the app again: the missed call is in his chat.
    const page = await bob.ctx.newPage()
    page.on('pageerror', (e) => pageErrors.push(`Bob: ${e.message}`))
    await page.goto(APP)
    await expect(page.locator('.conn-connected')).toBeVisible({ timeout: 60_000 })
    bob.page = page
    await openChat(page, 'Alice')
    await expect(page.locator('.call-log').last()).toContainText('Missed voice call', { timeout: 20_000 })
  })

  test('files and voice messages', async () => {
    const a = alice.page
    const b = bob.page

    // A tiny PNG image.
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC',
      'base64',
    )
    await a.locator('input[type=file][multiple]').setInputFiles({ name: 'photo.png', mimeType: 'image/png', buffer: png })
    await expect(b.locator('.msg-row.in img.msg-image').last()).toBeVisible()

    // Voice message from the (fake) microphone.
    await b.getByLabel('Record voice message').click()
    await expect(b.locator('.rec-status')).toContainText('Recording')
    await b.waitForTimeout(1500)
    await b.getByLabel('Send voice message').click()
    await expect(a.locator('.msg-row.in .audio-box audio').last()).toBeVisible()
    await expect(a.locator('.chat-row', { hasText: 'Bob' })).toContainText('Voice message')
  })

  test('forward, search, delete for me', async () => {
    const a = alice.page
    const b = bob.page

    await send(b, 'Meet at 7pm at the station')
    await expect(row(a, 'Meet at 7pm at the station')).toBeVisible()

    // Forward (to the same contact – the only other test user).
    await select(a, 'Meet at 7pm at the station')
    await a.getByRole('button', { name: 'Forward', exact: true }).click()
    await a.locator('.forward-list').getByRole('button', { name: /Bob/ }).click()
    await expect(b.locator('.msg-row.in', { hasText: 'Meet at 7pm at the station' }).locator('.msg-fwd')).toContainText('Forwarded')

    // Search inside the chat.
    await a.getByLabel('Search this chat').click()
    await a.getByLabel('Search this chat').fill('station')
    await expect(a.locator('.search-count')).toHaveText(/of 2$/)
    await expect(a.locator('.msg-text mark').first()).toHaveText('station')
    await a.getByLabel('Close search').click()

    // Delete for me only: gone for Alice, still there for Bob.
    await send(a, 'just for me')
    await expect(row(b, 'just for me')).toBeVisible()
    await select(a, 'just for me')
    await a.getByRole('button', { name: 'Delete', exact: true }).click()
    await a.getByRole('button', { name: 'Delete for me' }).click()
    await expect(a.locator('.msg-text', { hasText: 'just for me' })).toHaveCount(0)
    await b.waitForTimeout(1000)
    await expect(row(b, 'just for me')).toBeVisible()
  })

  test('chat wallpaper from a device image', async () => {
    const a = alice.page
    await a.locator('.chat-peer').click()
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEklEQVR4nGP4z8CAFWEXHbQSACj/P8Fu7N9hAAAAAElFTkSuQmCC',
      'base64',
    )
    await a.locator('.wallpaper input[type=file]').setInputFiles({ name: 'bg.png', mimeType: 'image/png', buffer: png })
    await expect(a.getByRole('button', { name: 'Change image' })).toBeVisible()
    await a.locator('.modal').getByLabel('Close').click()
    await expect(a.locator('.messages.has-wallpaper')).toBeVisible()
  })

  test('disappearing messages: turned on for both, then messages disappear', async () => {
    const a = alice.page
    const b = bob.page
    await a.locator('.chat-peer').click()
    await a.getByLabel('Disappearing messages').selectOption({ label: '1 hour' })
    await a.locator('.modal').getByLabel('Close').click()
    await expect(b.locator('.messages').getByText('Alice turned on disappearing messages')).toBeVisible()

    await send(a, 'This will vanish')
    await expect(row(b, 'This will vanish')).toBeVisible()

    // Two hours later on both phones: the message is gone on each.
    for (const p of [a, b]) await p.evaluate(() => { const real = Date.now; Date.now = () => real() + 2 * 3600e3 })
    await expect(row(b, 'This will vanish')).toHaveCount(0, { timeout: 40_000 })
    await expect(row(a, 'This will vanish')).toHaveCount(0, { timeout: 40_000 })

    await b.locator('.chat-peer').click()
    await b.getByLabel('Disappearing messages').selectOption({ label: 'Off' })
    await b.locator('.modal').getByLabel('Close').click()
    await expect(a.locator('.messages').getByText('Bob turned off disappearing messages')).toBeVisible()
  })

  test('delete contact, then they come back with a new message', async () => {
    const a = alice.page
    const b = bob.page

    b.once('dialog', (d) => d.accept())
    await b.locator('.chat-peer').click()
    await b.getByRole('button', { name: 'Delete contact' }).click()
    await expect(b.locator('.chat-row', { hasText: 'Alice' })).toHaveCount(0)

    await send(a, 'Are you there?')
    await expect(b.locator('.chat-row', { hasText: 'Alice' })).toContainText('Are you there?')
  })

  test('delete contact from the chat list, then they come back with a new message', async () => {
    const a = alice.page
    const b = bob.page
    b.once('dialog', (d) => d.accept())
    await b.locator('.chat-row', { hasText: 'Alice' }).click({ button: 'right' })
    await expect(b.locator('.chat-row', { hasText: 'Alice' })).toHaveCount(0)

    await send(a, 'Back again')
    await expect(b.locator('.chat-row', { hasText: 'Alice' })).toContainText('Back again')
  })

  test('no JavaScript errors on either side', async () => {
    expect(pageErrors).toEqual([])
  })
})
