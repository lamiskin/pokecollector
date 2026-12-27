// Live scan's capture lifecycle against a fake camera and a scripted server
// (docs/FORK_LIVE_CAPTURE_PLAN.md, "Must be true before release" and "Gates").
//
// Chromium's fake camera shows a test pattern, not a card, so these drive the
// manual Capture button: the tray, sending, taking back, failures, sign-in
// expiry, leaving and returning, offline and a refused camera. Automatic
// capture of a real card needs a real camera and is checked on a phone.
import { expect, test } from '@playwright/test'

import { installServer } from './fixtures/liveScanServer.js'

const FAKE_CAMERA = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']

test.use({ permissions: ['camera'], launchOptions: { args: FAKE_CAMERA } })

async function startSitting(page) {
  await page.goto('/scan/live')
  await page.getByRole('button', { name: 'Start scanning' }).click({ timeout: 30_000 })
  await expect(page.getByRole('button', { name: 'Capture', exact: true })).toBeVisible({ timeout: 20_000 })
  // A capture needs a frame: wait until the camera is actually delivering.
  await page.waitForFunction(() => {
    const video = document.querySelector('video')
    return Boolean(video && video.videoWidth > 0 && video.readyState >= 2)
  }, null, { timeout: 20_000 })
}

const capture = page => page.getByRole('button', { name: 'Capture', exact: true }).click()
// The tray's thumbnails (the "N/50 in tray" text is hidden on a phone).
const trayCount = (page, count) => expect(page.getByRole('button', { name: /^Capture \d+.*Tap to inspect\.$/ }))
  .toHaveCount(count, { timeout: 15_000 })
// A capture goes up once it is 6 s old (utils/captureTray.js, AUTO_SEND_AFTER_MS).
const SENT_WITHIN_MS = 12_000

test.describe('Live scan capture lifecycle', () => {
  test.setTimeout(120_000)

  test('a capture is staged once and sent once, and stays in the tray marked sent', async ({ page }) => {
    const server = await installServer(page)
    await startSitting(page)
    await capture(page)
    await trayCount(page, 1)
    await expect.poll(() => server.posts.length, { timeout: SENT_WITHIN_MS }).toBe(1)
    await page.waitForTimeout(7000)
    expect(server.posts).toEqual([200])
    await trayCount(page, 1)
    expect(server.errors).toEqual([])
  })

  test('Finish & review stays on once everything has gone up, and opens the review', async ({ page }) => {
    const server = await installServer(page)
    await startSitting(page)
    const finish = page.getByRole('button', { name: 'Finish & review' })
    await expect(finish).toBeDisabled()
    await capture(page)
    await expect.poll(() => server.posts.length, { timeout: SENT_WITHIN_MS }).toBe(1)
    // Nothing is left to send, and the sitting can still be finished.
    await expect(finish).toBeEnabled()
    await finish.click()
    await expect(page).toHaveURL(/\/scans\/[^/]+$/, { timeout: 15_000 })
    expect(server.posts).toEqual([200])
    expect(server.errors).toEqual([])
  })

  test('later captures join the same sitting job', async ({ page }) => {
    const server = await installServer(page)
    await startSitting(page)
    await capture(page)
    await expect.poll(() => server.posts.length, { timeout: SENT_WITHIN_MS }).toBe(1)
    await capture(page)
    await expect.poll(() => server.appends.length, { timeout: SENT_WITHIN_MS }).toBe(1)
    expect(server.posts.length).toBe(1)
    expect(server.errors).toEqual([])
  })

  test('a capture undone before it goes up is never uploaded', async ({ page }) => {
    const server = await installServer(page)
    await startSitting(page)
    await capture(page)
    await trayCount(page, 1)
    await page.getByRole('button', { name: 'Undo last', exact: true }).click()
    await trayCount(page, 0)
    await page.waitForTimeout(9000)
    expect(server.posts).toEqual([])
    expect(server.errors).toEqual([])
  })

  test('Undo last takes back a capture that already went up', async ({ page }) => {
    const server = await installServer(page)
    await startSitting(page)
    await capture(page)
    await expect.poll(() => server.posts.length, { timeout: SENT_WITHIN_MS }).toBe(1)
    await page.getByRole('button', { name: 'Undo last', exact: true }).click()
    await expect.poll(() => server.withdrawals).toEqual([1])
    await trayCount(page, 0)
    expect(server.errors).toEqual([])
  })

  test('a failed send (503) keeps the capture, and Finish & review tries again', async ({ page }) => {
    const server = await installServer(page, { enqueue: [503] })
    await startSitting(page)
    await capture(page)
    await expect.poll(() => server.posts, { timeout: SENT_WITHIN_MS }).toEqual([503])
    await expect(page.getByText(/^Sending failed:/)).toBeVisible()
    await trayCount(page, 1)
    await page.waitForTimeout(7000)
    expect(server.posts, 'a failed send is not retried on its own while online').toEqual([503])
    await page.getByRole('button', { name: 'Finish & review' }).click()
    await expect(page).toHaveURL(/\/scans\/9$/, { timeout: 15_000 })
    expect(server.posts).toEqual([503, 200])
    expect(server.errors).toEqual([])
  })

  test('a capture sent again keeps its id, so the server can recognise it', async ({ page }) => {
    const server = await installServer(page, { enqueue: [503, 200] })
    await startSitting(page)
    await capture(page)
    await expect.poll(() => server.posts.length, { timeout: SENT_WITHIN_MS }).toBe(1)
    await page.getByRole('button', { name: 'Finish & review' }).click()
    await expect.poll(() => server.posts).toEqual([503, 200])
    expect(JSON.parse(server.captureIds[0])).toHaveLength(1)
    expect(server.captureIds[1]).toBe(server.captureIds[0])
    expect(server.errors).toEqual([])
  })

  test('an expired sign-in (401) keeps unsent captures on the device for after sign-in', async ({ page }) => {
    const server = await installServer(page, { enqueue: [401] })
    await startSitting(page)
    await capture(page)
    await expect.poll(() => server.posts, { timeout: SENT_WITHIN_MS }).toEqual([401])
    // Sent to sign in (the test's init script signs straight back in on load,
    // so the login page may already have moved on to the home page).
    await expect(page).not.toHaveURL(/\/scan\/live$/, { timeout: 15_000 })
    await startSitting(page)
    await trayCount(page, 1)
    await expect.poll(() => server.posts, { timeout: SENT_WITHIN_MS }).toEqual([401, 200])
  })

  test('leaving the page and coming back keeps an unsent capture', async ({ page }) => {
    const server = await installServer(page)
    await startSitting(page)
    await capture(page)
    await trayCount(page, 1)
    await page.goto('/search')
    await startSitting(page)
    await trayCount(page, 1)
    await expect.poll(() => server.posts.length, { timeout: SENT_WITHIN_MS }).toBe(1)
    expect(server.errors).toEqual([])
  })

  test('offline, nothing is sent and the page says so; back online, it goes up', async ({ page, context }) => {
    const server = await installServer(page)
    await startSitting(page)
    await context.setOffline(true)
    await capture(page)
    await expect(page.getByText(/You're offline/)).toBeVisible()
    await page.waitForTimeout(9000)
    expect(server.posts).toEqual([])
    await trayCount(page, 1)
    await context.setOffline(false)
    await expect.poll(() => server.posts.length, { timeout: SENT_WITHIN_MS }).toBe(1)
    await expect(page.getByText(/You're offline/)).toHaveCount(0)
    expect(server.errors).toEqual([])
  })

  test('backgrounding and returning keeps the page working', async ({ page }) => {
    const server = await installServer(page)
    await startSitting(page)
    for (const state of ['hidden', 'visible']) {
      await page.waitForTimeout(500)
      await page.evaluate(value => {
        Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => value })
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => value === 'hidden' })
        document.dispatchEvent(new Event('visibilitychange'))
      }, state)
    }
    // Back in view, the camera carries on: wait for a fresh frame.
    await page.waitForTimeout(1000)
    await page.waitForFunction(() => {
      const video = document.querySelector('video')
      return Boolean(video && video.videoWidth > 0 && video.readyState >= 2)
    }, null, { timeout: 20_000 })
    await capture(page)
    await trayCount(page, 1)
    await expect.poll(() => server.posts.length, { timeout: SENT_WITHIN_MS }).toBe(1)
    expect(server.errors).toEqual([])
  })
})
