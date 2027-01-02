import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/organise-swap-shots'
const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const PHOTO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#1f2937"/><circle cx="150" cy="180" r="90" fill="#b45309"/><text x="150" y="310" text-anchor="middle" fill="#f9fafb" font-size="24">Scan photo</text></svg>'
mkdirSync(SHOTS, { recursive: true })

function noMatchItem(id, position, recognized = {}) {
  return {
    id,
    position,
    status: 'done',
    resolved: false,
    matches: [],
    recognized,
    reviewOutcome: null,
    confirmedCardId: null,
    captureDefaults: { variant: 'Normal', condition: 'NM' },
    has_image: true,
    imageStem: null,
  }
}

const INITIAL_ITEMS = [
  noMatchItem(601, 0, { name: 'Seen Name', set_code: 'SV1', number: '12' }),
  noMatchItem(602, 1, {}),
  noMatchItem(603, 2, {}),
]

function installNoMatchPage(page) {
  let rev = 1
  let choices = { _stage: 'which_card' }
  let items = INITIAL_ITEMS.map(item => ({ ...item }))
  const resolveWrites = []
  const reopenWrites = []
  const choiceWrites = []

  const buildView = () => ({
    job_id: 155, status: 'open', rev,
    choices: { ...choices },
    items: items.map(item => ({ ...item })),
    verdicts: {},
    questions: [],
    places: {},
    plan: choices._stage === 'piles'
      ? { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks: [] }
      : null,
    ticks: {},
    holos: [],
  })

  async function mount(page) {
    await page.addInitScript(user => {
      localStorage.setItem('token', 'synthetic-no-match-token')
      localStorage.setItem('user', JSON.stringify(user))
      localStorage.setItem('app_language', 'en')
    }, USER)
    await page.route('**/api/**', async route => {
      const request = route.request()
      const path = new URL(request.url()).pathname
      const method = request.method()
      const json = (body, status = 200) => route.fulfill({ status, json: body })
      if (!path.startsWith('/api/')) return route.continue()
      if (path === '/api/auth/mode') return json({ multi_user: true, locked: false })
      if (path === '/api/auth/me') return json(USER)
      if (path === '/api/settings/' || path === '/api/settings') {
        return json({
          language: 'en', price_primary: 'trend', currency: 'EUR',
          sort_cards_enabled: 'true', holo_effects_enabled: 'false', debug_mode: 'false',
        })
      }
      if (path === '/api/profile/') return json({ feature_enabled: false })
      if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
      if (path === '/api/pokedex/species') return json([])
      if (path.startsWith('/api/images/')) {
        return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PHOTO_SVG })
      }
      if (/^\/api\/cards\/recognize\/jobs\/155\/items\/\d+\/image$/.test(path)) {
        return route.fulfill({
          status: 200, contentType: 'image/svg+xml', body: PHOTO_SVG,
        })
      }
      const resolveMatch = path.match(/^\/api\/cards\/recognize\/jobs\/155\/items\/(\d+)\/resolve$/)
      if (resolveMatch && method === 'POST') {
        resolveWrites.push({ id: Number(resolveMatch[1]), body: request.postDataJSON() })
        items = items.map(item => (
          item.id === Number(resolveMatch[1])
            ? {
              ...item,
              resolved: true,
              reviewOutcome: { result: 'dismissed', group: request.postDataJSON()?.review_group || 'failed' },
            }
            : item
        ))
        rev += 1
        return json(items.find(item => item.id === Number(resolveMatch[1])))
      }
      const reopenMatch = path.match(/^\/api\/cards\/recognize\/jobs\/155\/items\/(\d+)\/reopen$/)
      if (reopenMatch && method === 'POST') {
        reopenWrites.push(Number(reopenMatch[1]))
        items = items.map(item => (
          item.id === Number(reopenMatch[1])
            ? { ...item, resolved: false, reviewOutcome: null }
            : item
        ))
        rev += 1
        return json(items.find(item => item.id === Number(reopenMatch[1])))
      }
      if (path === '/api/sort/binders') {
        return json({
          binders: [
            { id: 3, name: 'Starting Binder', color: '#eab308', layout: null, protected: false, pages: [] },
            { id: 5, name: 'Singles Box', color: '#22c55e', layout: null, protected: false, pages: [] },
          ],
          room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box',
        })
      }
      if (path === '/api/sort/setup') {
        return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
      }
      if (path === '/api/sort/jobs') return json({ jobs: [] })
      if (path === '/api/sort/jobs/155' && method === 'GET') return json(buildView())
      if (path === '/api/sort/jobs/155/begin' && method === 'POST') return json(buildView())
      if (path === '/api/sort/jobs/155/choices' && method === 'PUT') {
        const body = request.postDataJSON() || {}
        choiceWrites.push(body.choices)
        for (const [key, value] of Object.entries(body.choices || {})) {
          if (value === null) delete choices[key]
          else choices[key] = { ...(choices[key] || {}), ...value }
        }
        rev += 1
        return json(buildView())
      }
      return json([])
    })
  }

  return { mount, resolveWrites, reopenWrites, choiceWrites }
}

test('photos with no candidates show the scan, context, zoom and skip to put-back rows', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 900 })
  const project = testInfo.project.name
  const fixture = installNoMatchPage(page)
  await fixture.mount(page)
  await page.goto('/sort/155')
  await expect(page.getByRole('heading', { name: 'Question 1 of 3' })).toBeVisible()
  await expect(page.locator('[data-review-question-type="empty"]')).toBeVisible()

  // Questions follow stack order: the last scanned photo is asked first.
  await page.locator('[data-review-question-dot="empty:601"]').click()
  await expect(page.getByRole('heading', { name: 'Is there a card in this photo?' })).toBeVisible()
  await expect(page.getByText('Seen Name · SV1 · #12')).toBeVisible()
  const photoButton = page.locator('[data-review-photo="true"]')
  await expect(photoButton.locator('img')).toHaveCount(1)
  await expect(page.locator('[data-review-card="true"]')).toBeDisabled()
  // Zero-match photos have no candidate artwork, so the zoom shows the scan alone.
  await photoButton.click()
  const zoomDialog = page.getByRole('dialog')
  await expect(zoomDialog).toBeVisible()
  await expect(zoomDialog.locator('img')).toHaveCount(1)
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-no-match-open.png`, fullPage: true })

  // Explicitly skipping each empty scan leaves it out and advances to the next.
  await page.locator('[data-review-skip="true"]').click()
  await expect.poll(() => fixture.resolveWrites.map(entry => entry.id).sort()).toEqual([601])
  await page.locator('[data-review-skip="true"]').click()
  await expect.poll(() => fixture.resolveWrites.map(entry => entry.id).sort()).toEqual([601, 603])
  await page.locator('[data-review-skip="true"]').click()
  await expect.poll(() => fixture.resolveWrites.map(entry => entry.id).sort()).toEqual([601, 602, 603])
  await expect(page.locator('[data-review-question-type]')).toHaveCount(0)
  await expect(page.locator('[data-review-all-answered]')).toBeVisible()
  await expect(page.locator('[data-review-row-dismissed="true"]')).toHaveCount(3)
  await expect(page.locator('[data-review-row="601"]')).toContainText('Removed from this sort')
  await expect(page.locator('[data-review-row="601"]')).toContainText('Seen Name')
  await expect(page.locator('[data-review-row="601"]').locator('button[aria-label^="Enlarge photo"]')).toBeVisible()
  expect(fixture.choiceWrites.flatMap(entry => Object.entries(entry || {}))
    .filter(([, value]) => value?.skipped === true).length).toBeGreaterThanOrEqual(3)
  await page.screenshot({ path: `${SHOTS}/${project}-no-match-skipped.png`, fullPage: true })

  // Skipping is reversible per photo and clears the saved skip.
  const skippedFirst = page.locator('[data-review-row="601"]')
  await skippedFirst.locator('[data-review-put-back="601"]').click()
  await expect.poll(() => fixture.reopenWrites).toEqual([601])
  await expect(page.locator('[data-review-row="601"]')).toHaveAttribute('data-review-row-dismissed', 'false')
  await expect.poll(() => fixture.choiceWrites.some(entry => entry?.['601']?.skipped === null)).toBe(true)
  await expect(page.locator('[data-review-question-type="empty"]')).toBeVisible()
})

test('explicitly skipped questions move to piles without the warning and persist on reload', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const fixture = installNoMatchPage(page)
  await fixture.mount(page)
  await page.goto('/sort/155')
  for (let skip = 0; skip < 3; skip += 1) {
    await page.locator('[data-review-skip="true"]').click()
  }
  await expect.poll(() => fixture.resolveWrites.length).toBe(3)
  await expect(page.locator('[data-review-question-type]')).toHaveCount(0)
  await page.reload()
  await expect(page.locator('[data-review-row-dismissed="true"]')).toHaveCount(3)
  const makePiles = page.getByRole('button', { name: /^Make piles$/ })
  await expect(makePiles).toBeVisible()
  await expect(page.locator('[data-review-all-answered]')).toBeVisible()
  await makePiles.click()
  await expect(page.locator('[data-review-warning="true"]')).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Make your piles' })).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-no-match-piles.png`, fullPage: true })
})

test('one photo with no suggestions shows its photo without a bulk skip action', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const fixture = installNoMatchPage(page)
  await fixture.mount(page)
  await page.goto('/sort/155')
  await expect(page.locator('[data-skip-no-suggestions]')).toHaveCount(0)
  // Skip two of three photos; one question remains and still shows its photo.
  await page.locator('[data-review-skip="true"]').click()
  await page.locator('[data-review-skip="true"]').click()
  await expect(page.locator('[data-review-question-type="empty"]')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Question 1 of 1' })).toBeVisible()
  await expect(page.locator('[data-review-photo="true"]').locator('img')).toHaveCount(1)
  await page.screenshot({ path: `${SHOTS}/${project}-no-match-single.png`, fullPage: true })
})
