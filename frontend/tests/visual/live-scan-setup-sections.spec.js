// The Live scan setup sheet (src/components/LiveScanSetup.jsx) groups its
// questions: Destination, Finish, Condition and the set hint sit under "Card
// defaults", the own-it and set-aside alerts under "Alerts". Both start closed
// with a one-line summary; what is chosen inside them is kept and reaches the
// capture page.
import { expect, test } from '@playwright/test'

import { installServer } from './fixtures/liveScanServer.js'

const FAKE_CAMERA = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']

test.use({ permissions: ['camera'], launchOptions: { args: FAKE_CAMERA } })

const DEFAULTS = '#live-scan-defaults-toggle'
const DEFAULTS_PANEL = '#live-scan-defaults-panel'
const ALERTS = '#live-scan-alerts-toggle'
const ALERTS_PANEL = '#live-scan-alerts-panel'

// One collection binder to file cards into.
async function serveBinders(page) {
  await page.route('**/api/binders/', route => route.fulfill({
    json: [{ id: 7, name: 'Summer Binder', binder_type: 'collection' }],
  }))
}

// The setup sheet's selects, labelled by their wrapping <label> text.
const sheetSelect = (page, name) => page.locator('#live-scan-defaults-panel label', { hasText: name }).locator('select')

async function openSection(page, toggle) {
  if ((await page.locator(toggle).getAttribute('aria-expanded')) !== 'true') await page.locator(toggle).click()
}

async function openSheet(page) {
  await page.goto('/scan/live')
  await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible({ timeout: 30_000 })
}

test.describe('Live scan setup sections', () => {
  test.setTimeout(90_000)

  test('both sections start collapsed, with their summaries', async ({ page }) => {
    await installServer(page)
    await serveBinders(page)
    await openSheet(page)

    await expect(page.locator(DEFAULTS)).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator(DEFAULTS)).toContainText('Collection only · Mixed finish · Mixed condition · Any set')
    await expect(page.locator(DEFAULTS_PANEL)).toHaveCount(0)
    await expect(sheetSelect(page, 'Finish')).toHaveCount(0)

    await expect(page.locator(ALERTS)).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator(ALERTS)).toContainText('None on')
    await expect(page.locator(ALERTS_PANEL)).toHaveCount(0)

    // Language and the buttons stay in view without opening anything.
    await expect(page.getByRole('radio', { name: 'English' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible()
  })

  test('opening Card defaults shows the destination, finish, condition and set hint', async ({ page }) => {
    await installServer(page)
    await serveBinders(page)
    await openSheet(page)

    await openSection(page, DEFAULTS)
    await expect(page.locator(DEFAULTS)).toHaveAttribute('aria-expanded', 'true')
    await expect(page.locator('#live-scan-destination')).toBeVisible()
    await expect(sheetSelect(page, 'Finish')).toBeVisible()
    await expect(sheetSelect(page, 'Condition')).toBeVisible()
    await expect(page.getByText('Set (optional)', { exact: true })).toBeVisible()
  })

  test('values chosen in the sections survive collapsing and reach the capture page', async ({ page }) => {
    await installServer(page)
    await serveBinders(page)
    await openSheet(page)

    await openSection(page, DEFAULTS)
    await page.locator('#live-scan-destination').selectOption('7')
    const finish = sheetSelect(page, 'Finish')
    const condition = sheetSelect(page, 'Condition')
    await finish.selectOption({ index: 1 })
    await condition.selectOption({ index: 1 })
    const finishValue = await finish.inputValue()
    const conditionValue = await condition.inputValue()
    expect(finishValue).not.toBe('')
    expect(conditionValue).not.toBe('')

    // The collapsed header shows the chosen values.
    await page.locator(DEFAULTS).click()
    await expect(page.locator(DEFAULTS_PANEL)).toHaveCount(0)
    await expect(page.locator(DEFAULTS)).toContainText(`Summer Binder · ${finishValue} · ${conditionValue} · Any set`)

    // Reopening keeps them.
    await page.locator(DEFAULTS).click()
    await expect(page.locator('#live-scan-destination')).toHaveValue('7')
    await expect(sheetSelect(page, 'Finish')).toHaveValue(finishValue)
    await expect(sheetSelect(page, 'Condition')).toHaveValue(conditionValue)

    // Start carries them onto the capture page.
    await page.getByRole('button', { name: 'Start scanning' }).click()
    await expect(page.getByRole('button', { name: 'Capture', exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(page.getByText('Into Summer Binder', { exact: true })).toBeVisible()
    await expect(page.getByLabel('Finish', { exact: true })).toHaveValue(finishValue)
    await expect(page.getByLabel('Condition', { exact: true })).toHaveValue(conditionValue)
  })
})
