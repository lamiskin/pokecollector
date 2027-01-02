import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/organise-swap-shots'
const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
mkdirSync(SHOTS, { recursive: true })

function baseItem(id, position, extra = {}) {
  return {
    id,
    position,
    status: 'done',
    resolved: false,
    has_image: true,
    imageStem: null,
    matches: [],
    recognized: {},
    reviewOutcome: null,
    confirmedCardId: null,
    can_reopen: false,
    captureDefaults: { variant: 'Normal', condition: 'NM' },
    ...extra,
  }
}

function match(id, name) {
  return {
    id,
    tcg_card_id: id.replace(/_en$/, ''),
    name,
    set: 'Demo Set',
    set_id: 'demo',
    set_abbreviation: 'DEM',
    number: '010',
    rarity: 'Common',
    lang: 'en',
  }
}

async function installScan(page, { appendFrozen = false } = {}) {
  let items = [
    baseItem(801, 0, { recognized: { text: 'table edge' } }),
    baseItem(802, 1, { recognized: { text: 'empty' } }),
    baseItem(803, 2, {
      matches: [match('card-known_en', 'Known Card')],
      recognized: { name: 'Known Card' },
    }),
  ]
  const resolveWrites = []
  const appendWrites = []

  const job = () => ({
    id: 388,
    total: items.length,
    processed: items.length,
    pending: 0,
    processing: 0,
    retrying: 0,
    failed: 0,
    active: 0,
    attention: items.filter(item => !item.resolved).length,
    failed_attention: 0,
    expires_at: '2030-01-01T00:00:00Z',
    reviewed_at: items.every(item => item.resolved) ? '2026-12-29T10:00:00' : null,
    binder: { id: 4, name: 'Demo Binder', binder_type: 'collection' },
    items: items.map(item => ({ ...item })),
  })

  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-missed-card-token')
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
        language: 'en', currency: 'EUR', exchange_rate: 1,
        price_primary: 'trend', price_display: '["trend"]', debug_mode: 'false',
      })
    }
    if (path === '/api/settings/exchange-rate') return json({ rate: 1 })
    if (path === '/api/settings/tcgdex-filter-languages') return json({ languages: [{ code: 'en', name: 'English' }] })
    if (path === '/api/binders/' || path === '/api/binders') {
      return json([{ id: 4, name: 'Demo Binder', binder_type: 'collection' }])
    }
    if (path === '/api/cards/recognize/jobs') {
      return json({ jobs: [job()] })
    }
    if (path === '/api/cards/collection-defaults' && method === 'POST') {
      return json({ results: {}, missing: [] })
    }
    if (path === '/api/cards/recognize/jobs/388' && method === 'GET') {
      return json(job())
    }
    if (/\/api\/cards\/recognize\/jobs\/388\/items\/\d+\/image$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'image/png', body: PNG })
    }
    if (path === '/api/cards/recognize/jobs/388/items' && method === 'POST') {
      if (appendFrozen) {
        return json({
          detail: {
            code: 'sort_plan_frozen',
            message: 'server raw frozen message',
          },
        }, 409)
      }
      appendWrites.push(request.postData() || '')
      items = [
        ...items,
        baseItem(804, 3, {
          matches: [match('card-newfound_en', 'New Found')],
          recognized: { name: 'New Found' },
        }),
      ]
      return json({ ...job(), appended: [{ id: 804, position: 3 }] })
    }
    const resolve = path.match(/\/api\/cards\/recognize\/jobs\/388\/items\/(\d+)\/resolve$/)
    if (resolve && method === 'POST') {
      const item = items.find(entry => entry.id === Number(resolve[1]))
      resolveWrites.push({ id: Number(resolve[1]), body: request.postDataJSON() })
      if (item) {
        item.resolved = true
        item.can_reopen = true
        item.reviewOutcome = {
          result: 'dismissed', group: request.postDataJSON()?.review_group || 'failed',
          cardId: null, name: null, set: null, number: null, quantity: 0,
          condition: null, variant: null, duplicateOf: null, ownedBefore: null,
        }
      }
      return json(item)
    }
    if (/\/api\/cards\/recognize\/jobs\/388\/items\/\d+\/reopen$/.test(path)) {
      const id = Number(path.split('/').at(-2))
      const item = items.find(entry => entry.id === id)
      if (item) {
        item.resolved = false
        item.reviewOutcome = null
      }
      return json(item)
    }
    if (path === '/api/wishlist/binder-wishes') return json([])
    if (path === '/api/wishlist/') return json([])
    if (path === '/api/sync/status') return json({ is_running: false, is_price_sync_running: false })
    if (path === '/api/sets/') return json([])
    const catalogue = path.match(/^\/api\/cards\/([^/]+_en)$/)
    if (catalogue) return json({ id: catalogue[1], lang: 'en', variants_normal: true })
    return json({})
  })
  return { resolveWrites, appendWrites }
}

test('ordinary review keeps the photo for no-candidate items and offers skip all', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 })
  const project = testInfo.project.name
  const fixture = await installScan(page)
  await page.goto('/scans/388')
  await expect(page.getByText('Known Card').first()).toBeVisible()
  if (isMobile) {
    await page.getByRole('tab', { name: /Failed/ }).click()
  }
  await expect(page.getByText('No matches found').first()).toBeVisible()
  // The scanned photo itself stays visible for a no-candidate item.
  await expect(page.locator('img').first()).toBeVisible()
  await expect(page.locator('img').count()).resolves.toBeGreaterThan(0)
  const skipAll = page.locator('[data-skip-no-suggestions="true"]')
  await expect(skipAll).toHaveText('Skip all photos with no suggestions')
  await page.screenshot({ path: `${SHOTS}/${project}-scan-review-no-match.png`, fullPage: true })
  await skipAll.click()
  await expect.poll(() => fixture.resolveWrites.map(entry => entry.id).sort()).toEqual([801, 802])
})

test('a frozen sort explains why a missed card photo cannot be added', async ({ page, isMobile }) => {
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 })
  const fixture = await installScan(page, { appendFrozen: true })
  await page.goto('/scans/388')
  await expect(page.getByText('Known Card').first()).toBeVisible()
  await page.locator('[data-scan-missed-card="true"]').click()
  const dialog = page.locator('[data-scan-missed-dialog="true"]')
  await expect(dialog).toBeVisible()
  await page.locator('[data-scan-missed-gallery="true"]').setInputFiles({
    name: 'missed.png', mimeType: 'image/png', buffer: PNG,
  })
  await dialog.getByRole('button', { name: 'Add to this scan' }).click()
  await expect(dialog.getByRole('alert')).toHaveText(
    "This scan's sort list is already made. Finish or stop the sort before adding photos.",
  )
  expect(fixture.appendWrites).toHaveLength(0)
})

test('ordinary review scans a missed card into the same job', async ({ page, isMobile }, testInfo) => {
  if (isMobile) await page.setViewportSize({ width: 390, height: 844 })
  const project = testInfo.project.name
  const fixture = await installScan(page)
  await page.goto('/scans/388')
  await expect(page.getByText('Known Card').first()).toBeVisible()
  await page.locator('[data-scan-missed-card="true"]').click()
  const dialog = page.locator('[data-scan-missed-dialog="true"]')
  await expect(dialog).toBeVisible()
  await page.locator('[data-scan-missed-gallery="true"]').setInputFiles({
    name: 'missed.png', mimeType: 'image/png', buffer: PNG,
  })
  await dialog.getByRole('button', { name: 'Add to this scan' }).click()
  await expect.poll(() => fixture.appendWrites.length).toBe(1)
  await expect.poll(() => fixture.appendWrites[0]).toContain('name="files"')
  await expect(page.getByText('New Found').first()).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-scan-review-missed.png`, fullPage: true })
})
