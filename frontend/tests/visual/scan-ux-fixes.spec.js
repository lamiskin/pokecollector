import { expect, test } from '@playwright/test'
import { expandSummaryGroups, isPhone, openSummaryViaMenu } from './fixtures/phoneReview.js'

// Focused checks for the scan and Card Lists UX fixes:
// 1. load failures are not empty states, and Retry recovers;
// 2. Card Lists actions are usable on touch and keyboard, and delete says what
//    actually happens for each list type;
// 3. the scans inbox row shows when the batch was scanned and its card count;
// 4. Add all summarises what it will save from the same resolver it files with;
// 5. the summary links to the destination and calls unconfirmed rows possible.

const USER = { id: 1, username: 'demo', role: 'admin', is_active: true, must_change_password: false }
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function baseRoutes(page, path, request, route) {
  if (path === '/api/auth/mode') return route.fulfill({ json: { multi_user: true, locked: false } })
  if (path === '/api/auth/me') return route.fulfill({ json: USER })
  if (path === '/api/settings/') {
    return route.fulfill({
      json: {
        language: 'en', currency: 'EUR', exchange_rate: 1, price_primary: 'trend',
        price_display: '["trend"]', debug_mode: 'false',
      },
    })
  }
  if (path === '/api/settings/exchange-rate') return route.fulfill({ json: { rate: 1 } })
  if (path === '/api/settings/tcgdex-filter-languages') {
    return route.fulfill({ json: { languages: [{ code: 'en', name: 'English' }] } })
  }
  if (path === '/api/profile/') return route.fulfill({ json: { feature_enabled: false, is_profile_public: false } })
  if (path === '/api/wishlist/') return route.fulfill({ json: [] })
  if (path === '/api/wishlist/binder-wishes') return route.fulfill({ json: [] })
  if (path === '/api/sync/status') return route.fulfill({ json: { is_running: false, is_price_sync_running: false } })
  if (path === '/api/sets/') return route.fulfill({ json: [] })
  if (path === '/api/collection/unfiled-summary') return route.fulfill({ json: { copies: 0 } })
  if (path === '/api/binders/') return route.fulfill({ json: [] })
  if (path === '/api/cards/collection-defaults') return route.fulfill({ json: { results: {}, missing: [] } })
  if (path === '/api/integrations/live-scan/status') return route.fulfill({ json: { available: false, configured: false } })
  return route.fulfill({ json: {} })
}

async function initSession(page) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-scan-ux-fixes-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
}

const card = (id, name, set = 'Delta Reign', number = '001') => ({
  id: `${id}_en`, tcg_card_id: id, name, set, number, lang: 'en',
  image: `https://assets.tcgdex.net/en/me/me1/${number}/low.webp`,
})

const autoItem = (id, cardId, name, position, extra = {}) => ({
  id, position, status: 'done', resolved: false, has_image: true,
  recognized: {
    name, number: extra.number || '001', language: 'en',
    _agreement: { agrees: true, cardId: `${cardId}_en`, cvScore: 0.9, reason: 'agree' },
  },
  matches: [card(cardId, name, extra.set || 'Delta Reign', extra.number || '001')],
  ...(extra.captureDefaults ? { captureDefaults: extra.captureDefaults } : {}),
})

const addedOutcome = (cardId, name, number) => ({
  result: 'added', group: 'autoApproved', cardId: `${cardId}_en`, name,
  set: 'Delta Reign', number, quantity: 1, condition: 'NM', variant: 'Holo',
  duplicateOf: null, ownedBefore: false,
})

test('scans inbox shows load failures with Retry instead of an empty state', async ({ page }) => {
  await initSession(page)
  const flags = { pendingFail: true, reviewedFail: true }
  const pendingJob = {
    id: 71, status: 'done', total: 24, processed: 24, pending: 0, processing: 0,
    retrying: 0, done: 24, failed: 0, active: 0, attention: 12, failed_attention: 0,
    unresolved: 12, created_at: '2026-12-29T04:15:00', finished_at: '2026-12-29T04:16:00',
    expires_at: '2027-01-12T04:15:00Z', reviewed_at: null, error_message: null,
    binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' },
  }
  const reviewedJob = { ...pendingJob, id: 72, attention: 0, unresolved: 0, reviewed_at: '2026-12-29T04:20:00' }
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/cards/recognize/jobs') {
      const reviewed = url.searchParams.get('reviewed') === 'true'
      if (reviewed) {
        return flags.reviewedFail
          ? route.fulfill({ status: 500, json: { detail: 'Reviewed scans failed' } })
          : route.fulfill({ json: { jobs: [reviewedJob] } })
      }
      return flags.pendingFail
        ? route.fulfill({ status: 500, json: { detail: 'Scans failed' } })
        : route.fulfill({ json: { jobs: [pendingJob] } })
    }
    return baseRoutes(page, path, request, route)
  })

  await page.goto('/scans', { waitUntil: 'domcontentloaded' })
  const pendingAlert = page.getByRole('alert').filter({ hasText: "Couldn't load your scans. Check your connection and try again." })
  const reviewedAlert = page.getByRole('alert').filter({ hasText: "Couldn't load reviewed scans." })
  await expect(pendingAlert).toBeVisible({ timeout: 20_000 })
  await expect(reviewedAlert).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('No scans need your attention.')).toHaveCount(0)

  flags.pendingFail = false
  await pendingAlert.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('button', { name: /24 cards/ })).toBeVisible({ timeout: 10_000 })
  await expect(page.getByText('No scans need your attention.')).toHaveCount(0)
  // A failed reviewed list never hides the pending scans.
  await expect(reviewedAlert).toBeVisible()

  flags.reviewedFail = false
  await reviewedAlert.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('heading', { name: 'Reviewed scans (1)' })).toBeVisible({ timeout: 10_000 })
})

test('Card Lists load failures are not an empty state and Retry recovers', async ({ page }) => {
  await initSession(page)
  const flags = { fail: true }
  const binder = {
    id: 31, name: 'Sitting binder', binder_type: 'collection', color: '#3b82f6',
    card_count: 5, unique_card_count: 3,
  }
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/binders/') {
      return flags.fail
        ? route.fulfill({ status: 500, json: { detail: 'Card Lists failed' } })
        : route.fulfill({ json: [binder] })
    }
    return baseRoutes(page, path, request, route)
  })

  await page.goto('/binders', { waitUntil: 'domcontentloaded' })
  const alert = page.getByRole('alert').filter({ hasText: "Couldn't load your card lists. Check your connection and try again." })
  await expect(alert).toBeVisible({ timeout: 20_000 })
  await expect(page.getByText('No card lists yet')).toHaveCount(0)
  await expect(page.getByText('Create First Card List')).toHaveCount(0)

  flags.fail = false
  await alert.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByRole('heading', { name: 'Sitting binder' })).toBeVisible({ timeout: 10_000 })
})

const binderFixtures = [
  { id: 31, name: 'Sitting binder', binder_type: 'collection', color: '#3b82f6', card_count: 5, unique_card_count: 3 },
  { id: 32, name: 'Wishlist binder', binder_type: 'wishlist', color: '#eab308', card_count: 2, unique_card_count: 2 },
  { id: 33, name: 'Planned deck', binder_type: 'deck', color: '#8b5cf6', card_count: 12, unique_card_count: 4, format: 'Casual', target_size: 40 },
  { id: 34, name: 'Real deck', binder_type: 'physical_deck', color: '#22c55e', card_count: 8, unique_card_count: 4, format: 'Standard', target_size: 60 },
]

async function installBinders(page, fixtures = binderFixtures) {
  await initSession(page)
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/binders/') return route.fulfill({ json: fixtures })
    return baseRoutes(page, path, request, route)
  })
}

const cardTile = (page, name) => page.locator('.card').filter({
  has: page.getByRole('heading', { name, exact: true }),
})

test('Card Lists actions are visible, 44px and safe on touch', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'touch behaviour is mobile-only')
  await installBinders(page)
  await page.goto('/binders', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Card Lists' })).toBeVisible()

  const tile = cardTile(page, 'Sitting binder')
  const rename = tile.getByRole('button', { name: 'Rename Sitting binder' })
  const remove = tile.getByRole('button', { name: 'Delete: Sitting binder' })
  await expect(rename).toBeVisible()
  await expect(remove).toBeVisible()

  const actions = rename.locator('xpath=..')
  expect(await actions.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
  expect(await actions.evaluate(el => getComputedStyle(el).pointerEvents)).toBe('auto')

  const renameBox = await rename.boundingBox()
  const removeBox = await remove.boundingBox()
  expect(renameBox.width).toBeGreaterThanOrEqual(44)
  expect(renameBox.height).toBeGreaterThanOrEqual(44)
  expect(removeBox.width).toBeGreaterThanOrEqual(44)
  expect(removeBox.height).toBeGreaterThanOrEqual(44)
  // The two targets do not overlap each other...
  const overlap = (a, b) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
  expect(overlap(renameBox, removeBox)).toBe(false)
  // ...and neither covers the list name.
  const nameBox = await tile.getByRole('heading', { name: 'Sitting binder' }).boundingBox()
  expect(overlap(renameBox, nameBox)).toBe(false)
  expect(overlap(removeBox, nameBox)).toBe(false)

  await remove.click()
  const dialog = page.getByRole('dialog').filter({ hasText: 'Delete card list "Sitting binder"?' })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText('Your owned cards stay in your collection')
  await expect(dialog).toContainText('page layout')
  await expect(dialog).toContainText('wanted slots')
  await dialog.getByRole('button', { name: 'Cancel' }).click()

  const plannedTile = cardTile(page, 'Wishlist binder')
  await plannedTile.getByRole('button', { name: 'Delete: Wishlist binder' }).click()
  const plannedDialog = page.getByRole('dialog').filter({ hasText: 'Delete card list "Wishlist binder"?' })
  await expect(plannedDialog).toContainText('Your owned cards stay in your collection')
  await expect(plannedDialog).toContainText('planned cards')
  await expect(plannedDialog).not.toContainText('page layout')
  await expect(plannedDialog).not.toContainText('wanted slots')
  await plannedDialog.getByRole('button', { name: 'Cancel' }).click()

  const plannedDeckTile = cardTile(page, 'Planned deck')
  await plannedDeckTile.getByRole('button', { name: 'Delete: Planned deck' }).click()
  const plannedDeckDialog = page.getByRole('dialog').filter({ hasText: 'Delete deck "Planned deck"?' })
  await expect(plannedDeckDialog).toContainText('planned deck list')
  await expect(plannedDeckDialog).not.toContainText('page layout')
  await expect(plannedDeckDialog).not.toContainText('wanted slots')
  await plannedDeckDialog.getByRole('button', { name: 'Cancel' }).click()

  const realDeckTile = cardTile(page, 'Real deck')
  await realDeckTile.getByRole('button', { name: 'Delete: Real deck' }).click()
  const realDeckDialog = page.getByRole('dialog').filter({ hasText: 'Delete deck "Real deck"?' })
  await expect(realDeckDialog).toContainText('cards stay in your collection')
  await expect(realDeckDialog).toContainText('copies assigned to it')
  await expect(realDeckDialog).not.toContainText('page layout')
  await realDeckDialog.getByRole('button', { name: 'Cancel' }).click()

  await rename.click()
  await expect(page.locator('input[placeholder="Card List name..."]')).toBeVisible()
})

test('Card Lists hidden actions are inert until hover or keyboard focus', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'mouse/keyboard hover behaviour is desktop-only')
  await installBinders(page, [binderFixtures[0]])
  await page.goto('/binders', { waitUntil: 'domcontentloaded' })
  const tile = cardTile(page, 'Sitting binder')
  const rename = tile.getByRole('button', { name: 'Rename Sitting binder' })
  const remove = tile.getByRole('button', { name: 'Delete: Sitting binder' })
  const actions = rename.locator('xpath=..')
  expect(await actions.evaluate(el => getComputedStyle(el).opacity)).toBe('0')
  expect(await actions.evaluate(el => getComputedStyle(el).pointerEvents)).toBe('none')

  const box = await remove.boundingBox()
  const hitsAction = await remove.evaluate((button, point) => {
    const hit = document.elementFromPoint(point.x, point.y)
    return Boolean(hit && button.parentElement.contains(hit))
  }, { x: box.x + box.width / 2, y: box.y + box.height / 2 })
  expect(hitsAction).toBe(false)

  await rename.focus()
  await expect.poll(() => actions.evaluate(el => getComputedStyle(el).opacity)).toBe('1')
  await expect.poll(() => actions.evaluate(el => getComputedStyle(el).pointerEvents)).toBe('auto')
})

test('Card Lists delete keeps the placed-cards confirmation flow', async ({ page }) => {
  await initSession(page)
  let calls = []
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/binders/') return route.fulfill({ json: [binderFixtures[0]] })
    if (path === '/api/binders/31' && request.method() === 'DELETE') {
      const token = url.searchParams.get('release_placed')
      calls.push(token)
      if (!token) {
        return route.fulfill({
          status: 409,
          json: {
            detail: {
              code: 'placed_copies',
              message: 'Some of these cards are in binder slots. Confirm taking them out first. Nothing was changed.',
              release_token: 'token-abc',
              count: 1,
              locations: [{ binder_name: 'Sitting binder', page: 1, slot: 2 }],
            },
          },
        })
      }
      return route.fulfill({ json: { message: 'Binder deleted' } })
    }
    return baseRoutes(page, path, request, route)
  })
  await page.goto('/binders', { waitUntil: 'domcontentloaded' })
  const tile = cardTile(page, 'Sitting binder')
  await tile.hover()
  await tile.getByRole('button', { name: 'Delete: Sitting binder' }).click()
  const deleteDialog = page.getByRole('dialog').filter({ hasText: 'Delete card list "Sitting binder"?' })
  await deleteDialog.getByRole('button', { name: 'Delete' }).click()
  const placedDialog = page.getByRole('dialog').filter({ hasText: 'Take cards out of their slots?' })
  await expect(placedDialog).toBeVisible()
  await placedDialog.getByRole('button', { name: 'Free slots and continue' }).click()
  await expect.poll(() => calls).toEqual([null, 'token-abc'])
})

test('scans inbox shows the scan date, time and card count', async ({ page }) => {
  await initSession(page)
  const job = {
    id: 81, status: 'done', total: 24, processed: 24, pending: 0, processing: 0,
    retrying: 0, done: 24, failed: 0, active: 0, attention: 12, failed_attention: 0,
    unresolved: 12, created_at: '2026-12-29T04:15:00', finished_at: '2026-12-29T04:16:00',
    expires_at: '2027-01-12T04:15:00Z', reviewed_at: null, error_message: null,
    binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' },
  }
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/cards/recognize/jobs') {
      return route.fulfill({ json: { jobs: url.searchParams.get('reviewed') === 'true' ? [] : [job] } })
    }
    return baseRoutes(page, path, request, route)
  })
  await page.goto('/scans', { waitUntil: 'domcontentloaded' })
  const row = page.getByRole('button', { name: /24 cards/ })
  await expect(row).toBeVisible({ timeout: 20_000 })
  const expectedDate = await page.evaluate(() => new Date(Date.parse('2026-12-29T04:15:00Z')).toLocaleString(undefined, {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  }))
  await expect(row).toContainText(expectedDate)
  await expect(row).toContainText('24 cards')
  await expect(row).toContainText('12 need review')
  await expect(row).toContainText('Sitting binder')
  await expect(row).toContainText('Deletes automatically on')
})

function autoAddJob() {
  return {
    id: 501, status: 'done', total: 5, processed: 5, pending: 0, processing: 0,
    retrying: 0, done: 5, failed: 0, active: 0, attention: 5, failed_attention: 0,
    unresolved: 5, expires_at: '2030-01-01T00:00:00Z', reviewed_at: null,
    binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' },
    items: [
      autoItem(601, 'me06-039', 'Pawmot', 0, { captureDefaults: { condition: 'NM', variant: 'Holo' } }),
      autoItem(602, 'me05-026', 'Vikavolt', 1, { captureDefaults: { condition: 'NM', variant: 'Holo' } }),
      autoItem(603, 'me05-044', 'Cranidos', 2, { captureDefaults: { condition: 'LP' } }),
      autoItem(604, 'sv03-177', 'Gumshoos', 3, { set: 'Obsidian Flames', number: '177' }),
      autoItem(605, 'me06-052', 'Steelix', 4),
    ],
  }
}

test('Add all says what it will save and updates with the include-owned switch', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  await initSession(page)
  const items = autoAddJob().items
  const adds = []
  const job = () => ({
    ...autoAddJob(),
    attention: items.filter(item => !item.resolved).length,
    processed: items.length,
    items,
  })
  await page.route('https://assets.tcgdex.net/**', route => route.fulfill({ body: PIXEL, contentType: 'image/png' }))
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/cards/recognize/jobs') {
      return route.fulfill({ json: { jobs: url.searchParams.get('reviewed') === 'true' ? [] : [job()] } })
    }
    if (path === '/api/cards/recognize/jobs/501') return route.fulfill({ json: job() })
    if (/^\/api\/cards\/recognize\/jobs\/501\/items\/\d+\/image$/.test(path)) {
      return route.fulfill({ body: PIXEL, contentType: 'image/png' })
    }
    if (/^\/api\/cards\/recognize\/jobs\/501\/items\/\d+\/candidates\/\d+\/image$/.test(path)) {
      return route.fulfill({ body: PIXEL, contentType: 'image/png' })
    }
    if (path === '/api/cards/collection-defaults' && request.method() === 'POST') {
      return route.fulfill({ json: { results: { 'sv03-177_en': { quantity_owned: 2 } }, missing: [] } })
    }
    const add = path.match(/^\/api\/cards\/recognize\/jobs\/501\/items\/(\d+)\/resolve-and-add$/)
    if (add && request.method() === 'POST') {
      const body = request.postDataJSON()
      const item = items.find(entry => entry.id === Number(add[1]))
      adds.push({ item: Number(add[1]), body })
      item.resolved = true
      item.confirmedCardId = body.card_id
      item.reviewOutcome = {
        ...addedOutcome(item.matches[0].tcg_card_id, item.matches[0].name, item.matches[0].number),
        condition: body.condition, variant: body.variant, group: body.review_group,
      }
      return route.fulfill({
        json: {
          item,
          collection_item: {
            id: 900 + item.id, card_id: body.card_id, quantity: 1,
            condition: body.condition, variant: body.variant, lang: 'en',
          },
          binder_allocation: null,
        },
      })
    }
    const catalogue = path.match(/^\/api\/cards\/([^/]+_en)$/)
    if (catalogue) return route.fulfill({ json: { id: catalogue[1], lang: 'en', variants_normal: true } })
    return baseRoutes(page, path, request, route)
  })

  await page.goto('/scans/501', { waitUntil: 'domcontentloaded' })
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (4)' })).toBeVisible({ timeout: 20_000 })
  const summary = page.locator('#scan-auto-summary')
  await expect(summary).toHaveText('Will save 3 NM, 1 LP · 2 Holo, 2 default finish · Sitting binder')

  const includeOwned = isPhone(testInfo)
    ? page.getByRole('checkbox', { name: /Include cards I already own in Auto-approved/ })
    : page.getByRole('button', { name: 'Include cards I already own in Auto-approved' })
  if (isPhone(testInfo)) await includeOwned.check()
  else await includeOwned.click()
  await expect(auto.getByRole('heading', { name: 'Auto-approved (5)' })).toBeVisible()
  await expect(summary).toHaveText('Will save 4 NM, 1 LP · 3 default finish, 2 Holo · Sitting binder')

  await page.getByRole('button', { name: 'Add all 5' }).click()
  await expect.poll(() => adds.length).toBe(5)
  const byItem = Object.fromEntries(adds.map(entry => [entry.item, entry.body]))
  expect(byItem[601]).toMatchObject({ condition: 'NM', variant: 'Holo' })
  expect(byItem[603]).toMatchObject({ condition: 'LP', variant: 'Normal' })
  expect(byItem[604]).toMatchObject({ condition: 'NM', variant: 'Normal' })
  expect(adds.every(entry => !('binder_id' in entry.body)), "the job's own list unless moved").toBe(true)
})

const summaryCard = (id, name, number) => ({
  id: `${id}_en`, tcg_card_id: id, name, set: 'Delta Reign', number, lang: 'en',
})

const resolvedAddedItem = (id, cardId, name, number, position = 0) => ({
  id, position, status: 'done', resolved: true, has_image: false,
  matches: [summaryCard(cardId, name, number)],
  confirmedCardId: `${cardId}_en`,
  reviewOutcome: addedOutcome(cardId, name, number),
})

const pendingItem = (id, cardId, name, number, position = 1) => ({
  id, position, status: 'done', resolved: false, has_image: false,
  recognized: { name, number, language: 'en' },
  matches: [summaryCard(cardId, name, number)],
})

test('scan summary links to the destination and labels pending guesses as possible', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  await initSession(page)
  const baseJob = {
    status: 'done', processed: 1, pending: 0, processing: 0, retrying: 0, done: 1,
    failed: 0, active: 0, attention: 0, failed_attention: 0, unresolved: 0,
    created_at: '2026-12-29T04:15:00', expires_at: '2030-01-01T00:00:00Z',
    reviewed_at: '2026-12-29T05:00:00', error_message: null,
    binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' },
  }
  const jobs = {
    502: {
      ...baseJob, id: 502, total: 2, processed: 2, done: 2, attention: 1, unresolved: 1, reviewed_at: null,
      binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' },
      items: [
        resolvedAddedItem(1, 'me06-039', 'Pawmot', '039', 0),
        pendingItem(2, 'sm1-110', 'Gumshoos GX', '110', 1),
      ],
    },
    503: {
      ...baseJob, id: 503, total: 1,
      binder: null,
      items: [resolvedAddedItem(3, 'me05-026', 'Vikavolt', '026', 0)],
    },
    504: {
      ...baseJob, id: 504, total: 1, attention: 1, unresolved: 1, reviewed_at: null,
      binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' },
      items: [pendingItem(4, 'me05-044', 'Cranidos', '044', 0)],
    },
  }
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    const jobMatch = path.match(/^\/api\/cards\/recognize\/jobs\/(50[234])$/)
    if (jobMatch) return route.fulfill({ json: jobs[Number(jobMatch[1])] })
    if (path === '/api/cards/recognize/jobs') return route.fulfill({ json: { jobs: [] } })
    return baseRoutes(page, path, request, route)
  })

  await page.goto('/scans/502', { waitUntil: 'domcontentloaded' })
  await openSummaryViaMenu(page, testInfo)
  const summary = page.getByRole('region', { name: 'Scan summary' })
  await expect(summary).toBeVisible()
  const destinationLink = summary.getByRole('link', { name: 'Open Sitting binder' })
  await expect(destinationLink).toBeVisible()
  expect(await destinationLink.getAttribute('href')).toBe('/binders/4')
  await expect(summary).toContainText("This scan's destination; individual cards may be filed elsewhere.")
  await expandSummaryGroups(page, testInfo)
  const pendingRow = summary.locator('li').filter({ hasText: 'Gumshoos GX' }).first()
  await expect(pendingRow.getByText('Possible match')).toBeVisible()
  const addedRow = summary.locator('li').filter({ hasText: 'Pawmot' }).first()
  await expect(addedRow.getByText('Possible match')).toHaveCount(0)

  await page.goto('/scans/503', { waitUntil: 'domcontentloaded' })
  const collectionLink = page.getByRole('region', { name: 'Scan summary' }).getByRole('link', { name: 'Open collection' })
  await expect(collectionLink).toBeVisible({ timeout: 20_000 })
  expect(await collectionLink.getAttribute('href')).toBe('/collection')

  await page.goto('/scans/504', { waitUntil: 'domcontentloaded' })
  await openSummaryViaMenu(page, testInfo)
  const emptySummary = page.getByRole('region', { name: 'Scan summary' })
  await expect(emptySummary).toBeVisible()
  await expect(emptySummary.getByRole('link', { name: /Open / })).toHaveCount(0)
})
