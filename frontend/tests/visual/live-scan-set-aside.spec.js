// Live scan's "set aside" rules (src/utils/setAside.js) on the setup sheet, the
// session it starts, and the overlay's teal pill beside the own-it pill.
//
// A captured card is only named (and so only asked about with facts) once the
// browser's card detector finds a card in the camera, which Chromium's fake
// camera never shows. The capture-side answer is therefore covered by
// scripts/check-owned-cue.mjs (the request body and the wiring) and the
// component tests; this spec drives what a browser can reach: the sheet, the
// remembered rules, the session chip, and the pills as the overlay draws them.
import { expect, test } from '@playwright/test'

import { installServer } from './fixtures/liveScanServer.js'

const FAKE_CAMERA = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream']
const HARNESS = '/tests/visual/fixtures/component-harness.html'

test.use({ permissions: ['camera'], launchOptions: { args: FAKE_CAMERA } })

// Artist suggestions for the filter: the Artists index answers with names.
async function serveArtists(page) {
  await page.route('**/api/cards/artists**', route => route.fulfill({
    json: {
      artists: [{ name: 'Mitsuhiro Arita' }, { name: 'Ken Sugimori' }],
      total_count: 2,
      languages: ['en'],
    },
  }))
}

// The set-aside rules sit inside the Alerts section of the setup sheet.
const alertsSection = page => page.locator('#live-scan-alerts-toggle')

async function openAlerts(page) {
  const section = alertsSection(page)
  if ((await section.getAttribute('aria-expanded')) !== 'true') await section.click()
}

test.describe('Live scan set-aside rules', () => {
  test.setTimeout(90_000)

  test('the setup sheet saves a value and an artist, and they persist after reload', async ({ page }) => {
    const server = await installServer(page)
    await serveArtists(page)
    await page.goto('/scan/live')
    await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible({ timeout: 30_000 })

    // Collapsed to one line until opened.
    await expect(alertsSection(page)).toContainText('None on')
    await expect(page.getByLabel('Worth over')).toHaveCount(0)

    await openAlerts(page)
    await page.getByLabel('Worth over').fill('20')
    await page.getByPlaceholder('Add an artist').fill('Mitsuhiro')
    await page.getByRole('button', { name: 'Mitsuhiro Arita', exact: true }).click()
    // Enter adds the typed name as it is, and does not submit the sheet.
    await page.getByPlaceholder('Add an artist').fill('Ken Sugimori')
    await page.getByPlaceholder('Add an artist').press('Enter')
    await expect(page.getByRole('button', { name: 'Remove Ken Sugimori' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Remove Mitsuhiro Arita' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible()
    expect(server.errors).toEqual([])

    // Starting the session carries the rules onto the capture page.
    await page.getByRole('button', { name: 'Start scanning' }).click()
    await expect(page.getByText('Set-aside cue on', { exact: true })).toBeVisible({ timeout: 20_000 })

    // Reload: the rules are remembered with the rest of the setup.
    await page.goto('/scan/live')
    await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible({ timeout: 30_000 })
    await expect(alertsSection(page)).toContainText(/Set aside: Over .*20/)
    await expect(alertsSection(page)).toContainText('2 artists')
    await openAlerts(page)
    await expect(page.getByLabel('Worth over')).toHaveValue('20')
    await expect(page.getByRole('button', { name: 'Remove Mitsuhiro Arita' })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Remove Ken Sugimori' })).toBeVisible()
    expect(server.errors).toEqual([])
  })

  test('the set-aside duplicates dropdown saves and persists after reload', async ({ page }) => {
    const server = await installServer(page)
    await page.goto('/scan/live')
    await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible({ timeout: 30_000 })
    await openAlerts(page)
    const select = page.getByLabel('Set aside duplicates')
    await expect(select).toHaveValue('exact')
    await expect(select.locator('option')).toHaveText([
      'Off',
      'Exact printing',
      'Same card, any printing',
      'Any card of the same Pokémon',
    ])
    await select.selectOption('reprint')
    await expect(page.getByText('A repeat within a scan, or of a card still waiting for review, is set aside for you to check.')).toBeVisible()
    expect(server.errors).toEqual([])

    await page.getByRole('button', { name: 'Start scanning' }).click()
    await expect(page.getByRole('button', { name: 'Change' })).toBeVisible({ timeout: 20_000 })

    await page.goto('/scan/live')
    await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible({ timeout: 30_000 })
    await openAlerts(page)
    await expect(page.getByLabel('Set aside duplicates')).toHaveValue('reprint')
    expect(server.errors).toEqual([])
  })

  test('removing every rule turns set aside off', async ({ page }) => {
    await installServer(page)
    await serveArtists(page)
    await page.goto('/scan/live')
    await expect(page.getByRole('button', { name: 'Start scanning' })).toBeVisible({ timeout: 30_000 })
    await openAlerts(page)
    await page.getByLabel('Worth over').fill('5')
    await expect(alertsSection(page)).toBeVisible()
    await page.getByLabel('Worth over').fill('')
    await page.getByPlaceholder('Add an artist').fill('Ken Sugimori')
    await page.getByPlaceholder('Add an artist').press('Enter')
    await page.getByRole('button', { name: 'Remove Ken Sugimori' }).click()
    await expect(alertsSection(page)).toContainText('None on')
  })
})

// The overlay's pills, mounted through the component harness.
async function mountOverlay(page, props) {
  await page.goto(HARNESS)
  await page.waitForFunction(() => typeof window.__renderOverlay === 'function')
  await page.evaluate(next => window.__renderOverlay(next), props)
}

test.describe('capture overlay set-aside pill', () => {
  test('a set-aside match shows the teal pill with its reason', async ({ page }) => {
    await mountOverlay(page, {
      phase: 'captured',
      setAsideNotice: { token: 's1', title: 'Set aside', detail: 'Over $20 · Mitsuhiro Arita' },
    })
    const cue = page.locator('.capture-set-aside-pill')
    await expect(cue).toContainText('Set aside')
    await expect(cue).toContainText('Over $20 · Mitsuhiro Arita')
    await expect(page.locator('[role="status"][aria-live="assertive"]')).toHaveText('Set aside, Over $20 · Mitsuhiro Arita.')
  })

  test('the teal and the violet pills show together', async ({ page }) => {
    await mountOverlay(page, {
      phase: 'captured',
      owned: { token: 'both', level: 'exact', strong: true, title: 'Already own it', detail: 'Obsidian Flames' },
      setAsideNotice: { token: 'both', title: 'Set aside', detail: 'Over $20' },
    })
    await expect(page.locator('.capture-owned-pill')).toContainText('Already own it')
    await expect(page.locator('.capture-set-aside-pill')).toContainText('Over $20')
  })

  test('a duplicate capture shows the Duplicate reason on the set-aside pill', async ({ page }) => {
    await mountOverlay(page, {
      phase: 'captured',
      setAsideNotice: { token: 'dup', title: 'Set aside', detail: 'Over $20 · Duplicate' },
    })
    const cue = page.locator('.capture-set-aside-pill')
    await expect(cue).toContainText('Set aside')
    await expect(cue).toContainText('Duplicate')
    await expect(page.locator('[role="status"][aria-live="assertive"]')).toHaveText('Set aside, Over $20 · Duplicate.')
  })

  test('no set-aside pill when nothing matched', async ({ page }) => {
    await mountOverlay(page, { phase: 'captured', setAsideNotice: null })
    await expect(page.locator('.capture-set-aside-pill')).toHaveCount(0)
  })
})
