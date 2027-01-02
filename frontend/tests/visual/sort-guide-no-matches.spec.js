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
  let items = INITIAL_ITEMS.map(item => ({ ...item }))
  const resolveWrites = []
  const reopenWrites = []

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
      if (path === '/api/sort/jobs/155' && method === 'GET') {
        return json({
          job_id: 155, status: 'open', rev,
          choices: { _stage: 'which_card' },
          items: items.map(item => ({ ...item })),
          verdicts: {},
          questions: [],
          places: {},
          plan: null,
          ticks: {},
        })
      }
      if (path === '/api/sort/jobs/155/begin' && method === 'POST') {
        return json({
          job_id: 155, status: 'open', rev,
          choices: { _stage: 'which_card' },
          items: items.map(item => ({ ...item })),
          verdicts: {},
          questions: [],
          places: {},
          plan: null,
          ticks: {},
        })
      }
      return json([])
    })
  }

  return { mount, resolveWrites, reopenWrites }
}

test('photos with no candidates show the scan, context, zoom and bulk skip to skipped thumbnails', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 900 })
  const project = testInfo.project.name
  const fixture = installNoMatchPage(page)
  await fixture.mount(page)
  await page.goto('/sort/155')
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()

  const first = page.locator('[data-sort-match="601"]')
  await expect(first).toBeVisible()
  await expect(first).toContainText('Photo 1')
  await expect(first).toContainText('Seen Name')
  await expect(first).toContainText('SV1 · #12')
  await expect(first.locator('figure img')).toHaveCount(1)
  await expect(first.locator('[data-no-candidates="true"]')).toContainText('No card candidates match this photo')
  // Zero-match photos have no candidate artwork, so the scan opens zoom alone.
  await first.getByRole('button', { name: 'Expand photo' }).click()
  const zoomDialog = page.getByRole('dialog')
  await expect(zoomDialog).toBeVisible()
  await expect(zoomDialog.locator('img')).toHaveCount(1)
  await expect(zoomDialog.locator('[data-sort-match]')).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/${project}-no-match-zoom.png`, fullPage: true })
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)

  const second = page.locator('[data-sort-match="602"]')
  await expect(second.locator('figure img')).toHaveCount(1)
  const bulkSkip = page.locator('[data-skip-no-suggestions="true"]')
  await expect(bulkSkip).toHaveText('Skip all photos with no suggestions')
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-no-match-open.png`, fullPage: true })

  // Photos stay visible until the bulk action is pressed, then skip one by one.
  await bulkSkip.click()
  await expect.poll(() => fixture.resolveWrites.map(entry => entry.id).sort()).toEqual([601, 602, 603])
  await expect(page.locator('[data-sort-match]')).toHaveCount(0)
  await expect(bulkSkip).toHaveCount(0)
  const skipped = page.locator('[data-sort-skipped]')
  await expect(skipped).toHaveCount(3)
  await expect(skipped.first().locator('button[aria-label^="Zoom"]')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Skipped photos' })).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-no-match-skipped.png`, fullPage: true })

  // Skipping is reversible per photo.
  const skippedFirst = page.locator('[data-sort-skipped="601"]')
  await skippedFirst.getByRole('button', { name: 'Show again' }).click()
  await expect.poll(() => fixture.reopenWrites).toEqual([601])
  await expect(page.locator('[data-sort-match="601"]')).toBeVisible()
  await expect(page.locator('[data-sort-skipped="601"]')).toHaveCount(0)
  await expect(page.locator('[data-sort-skipped]')).toHaveCount(2)
})

test('one photo with no suggestions shows its photo without the bulk skip action', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const fixture = installNoMatchPage(page)
  // Single no-match photo: reuse the same fixture and only mount items after.
  await fixture.mount(page)
  await page.goto('/sort/155')
  await expect(page.locator('[data-sort-match="601"]').locator('figure img')).toHaveCount(1)
  // Bulk skip is for 2+ unanswered no-suggestion photos; collapse to one by skipping two.
  await page.locator('[data-sort-match="602"]').getByRole('button', { name: 'Skip this photo' }).click()
  await expect(page.locator('[data-skip-no-suggestions="true"]')).toBeVisible()
  await page.locator('[data-sort-match="603"]').getByRole('button', { name: 'Skip this photo' }).click()
  await expect(page.locator('[data-sort-match]')).toHaveCount(1)
  await expect(page.locator('[data-skip-no-suggestions="true"]')).toHaveCount(0)
  await expect(page.locator('[data-sort-skipped]')).toHaveCount(2)
  await page.locator('[data-sort-match="601"]').scrollIntoViewIfNeeded()
  await page.screenshot({ path: `${SHOTS}/${project}-no-match-single.png`, fullPage: true })
})
