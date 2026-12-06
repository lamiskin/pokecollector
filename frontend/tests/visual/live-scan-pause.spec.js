// Live scan's pause (pages/LiveScanCapture.jsx): the camera stays on, but
// detection, tracking and auto-capture stop, and the preview is greyed under a
// pause icon until the collector resumes from the button or the preview.
import { expect, test } from '@playwright/test'

import { installServer } from './fixtures/liveScanServer.js'

const FAKE_CAMERA = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']

test.use({ permissions: ['camera'], launchOptions: { args: FAKE_CAMERA }, viewport: { width: 390, height: 844 } })

test.describe('Live scan pause', () => {
  test.setTimeout(90_000)

  test('pausing greys the camera under a pause icon; the button or a tap on it resumes', async ({ page }) => {
    const server = await installServer(page)
    await page.goto('/scan/live')
    await page.getByRole('button', { name: 'Start scanning' }).click({ timeout: 30_000 })

    const pause = page.locator('.live-scan-pause-toggle')
    await expect(pause).toHaveText('Pause', { timeout: 20_000 })
    await expect(pause).toHaveAttribute('aria-pressed', 'false')
    await expect(page.locator('.live-scan-paused-overlay')).toHaveCount(0)

    await pause.click()
    await expect(pause).toHaveText('Resume')
    await expect(pause).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('video.live-scan-paused-video')).toHaveCount(1)
    // Nothing is captured while paused, the manual button included.
    await expect(page.getByRole('button', { name: 'Capture', exact: true })).toBeDisabled()
    const overlay = page.getByRole('button', { name: 'Resume', exact: true }).and(page.locator('.live-scan-paused-overlay'))
    await expect(overlay).toBeVisible()
    await expect(overlay).toContainText('Paused · tap to resume')
    if (process.env.SHOT_DIR) await page.screenshot({ path: `${process.env.SHOT_DIR}/live-scan-paused.png`, fullPage: false })

    // Tapping the greyed preview resumes.
    await overlay.click()
    await expect(page.locator('.live-scan-paused-overlay')).toHaveCount(0)
    await expect(page.locator('video.live-scan-paused-video')).toHaveCount(0)
    await expect(pause).toHaveText('Pause')
    await expect(page.getByRole('button', { name: 'Capture', exact: true })).toBeEnabled()

    // And the button pauses and resumes again.
    await pause.click()
    await expect(page.locator('.live-scan-paused-overlay')).toBeVisible()
    await pause.click()
    await expect(page.locator('.live-scan-paused-overlay')).toHaveCount(0)
    expect(server.errors).toEqual([])
  })
})
