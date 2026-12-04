// Live scan when the person refuses the camera: said plainly, with a retry.
// The browser's refusal is simulated (getUserMedia rejects with NotAllowedError,
// as it does when someone taps "Block"); headless Chrome has no prompt to refuse.
import { expect, test } from '@playwright/test'

import { installServer } from './fixtures/liveScanServer.js'

test('a refused camera is stated plainly, with a retry', async ({ page }) => {
  test.setTimeout(90_000)
  const server = await installServer(page)
  await page.addInitScript(() => {
    const refuse = () => Promise.reject(new DOMException('Permission denied', 'NotAllowedError'))
    if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = refuse
  })
  await page.goto('/scan/live')
  await page.getByRole('button', { name: 'Start scanning' }).click({ timeout: 30_000 })
  await expect(page.getByText('Camera permission was denied. Allow camera access in the browser and retry.')).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Capture', exact: true })).toHaveCount(0)
  expect(server.errors).toEqual([])
})
