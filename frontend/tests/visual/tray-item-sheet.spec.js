// The Live scan tray's capture sheet (components/TrayItemSheet.jsx), mounted
// alone through tests/visual/fixtures/component-harness.html. Its callbacks are
// recorded in window.__calls: what a tap on rotate, use-rotation, remove or
// close actually sends.
import { expect, test } from '@playwright/test'

const HARNESS = '/tests/visual/fixtures/component-harness.html'

// A 4:3 pixel: enough for the sheet to show an image.
const PIXEL = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

const phone = { sequence: 2, previewUrl: PIXEL, previewSource: 'phone', rotationCW: null, width: 1200, height: 1600 }
const crop = {
  sequence: 5,
  previewUrl: PIXEL,
  uploadPreviewUrl: PIXEL,
  previewSource: 'cv',
  rotationCW: 180,
  width: 1200,
  height: 1600,
}

async function open(page, item) {
  await page.goto(HARNESS)
  await page.waitForFunction(() => typeof window.__renderSheet === 'function')
  await page.evaluate(next => window.__renderSheet(next), item)
  await expect(page.getByRole('dialog')).toBeVisible()
}

const calls = page => page.evaluate(() => window.__calls.slice())

test.describe('tray item sheet', () => {
  test('opens on the capture, focusing its close button', async ({ page }) => {
    await open(page, phone)
    await expect(page.getByRole('heading', { name: 'Capture #2' })).toBeVisible()
    await expect(page.getByText('As photographed', { exact: true })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Close capture' })).toBeFocused()
  })

  test('rotate, use the rotation and remove each send their own action once', async ({ page }) => {
    await open(page, phone)
    await page.getByRole('button', { name: 'Rotate 90 degrees clockwise' }).click()
    await page.getByRole('button', { name: 'Use this rotation for the next cards' }).click()
    await page.getByRole('button', { name: 'Remove' }).click()
    expect(await calls(page)).toEqual(['rotate', 'use', 'remove'])
  })

  test('a close button, Escape and a tap on the backdrop close; a tap inside does not', async ({ page }) => {
    await open(page, phone)
    await page.getByRole('dialog').click({ position: { x: 20, y: 20 } })
    expect(await calls(page)).toEqual([])

    await page.getByRole('button', { name: 'Close capture' }).click()
    await page.keyboard.press('Escape')
    await page.mouse.click(4, 4)
    expect(await calls(page)).toEqual(['close', 'close', 'close'])
  })

  test('Tab stays inside the sheet, wrapping from the last control to the first', async ({ page }) => {
    await open(page, phone)
    await page.getByRole('button', { name: 'Remove' }).focus()
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name: 'Close capture' })).toBeFocused()

    await page.keyboard.press('Shift+Tab')
    await expect(page.getByRole('button', { name: 'Remove' })).toBeFocused()
  })

  test('a straightened crop says so, and "Show upload" swaps to the full photo and back', async ({ page }) => {
    await open(page, crop)
    await expect(page.getByText('Straightened preview. The uploaded image is the full photo.')).toBeVisible()
    await expect(page.getByText('180°', { exact: true })).toBeVisible()

    await page.getByRole('button', { name: 'Show upload' }).click()
    await expect(page.getByText('Showing the full photo that is uploaded.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Show crop' })).toBeVisible()

    await page.getByRole('button', { name: 'Show crop' }).click()
    await expect(page.getByRole('button', { name: 'Show upload' })).toBeVisible()
    expect(await calls(page)).toEqual([])
  })

  test('an alerted capture says why, in each dot\'s colour, and for which card', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 })
    await open(page, {
      ...phone,
      owned: { level: 'exact', text: 'Already own ×1', card: 'Raticate · sv03.5 020', source: 'live' },
      setAside: { text: 'Over A$20 · sowsow', card: 'Raticate · sv03.5 020', source: 'scanner' },
    })
    const alerts = page.locator('.tray-item-alerts')
    await expect(alerts).toContainText('Set aside · Over A$20 · sowsow')
    await expect(alerts).toContainText('Already own ×1')
    await expect(alerts).toContainText('Matched as Raticate · sv03.5 020')
    if (process.env.SHOT_DIR) await page.getByRole('dialog').screenshot({ path: `${process.env.SHOT_DIR}/tray-sheet-alerts.png` })
  })

  test('a capture with no alert shows no alerts block', async ({ page }) => {
    await open(page, phone)
    await expect(page.locator('.tray-item-alerts')).toHaveCount(0)
  })
})
