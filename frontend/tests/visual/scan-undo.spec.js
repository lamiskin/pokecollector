import { expect, test } from '@playwright/test'
import {
  compareQuickAdd, dismissRow, isPhone, openPhoneTab,
  expandSummaryGroups,
} from './fixtures/phoneReview.js'

// Undo for scan adds and instant, restorable dismissals. The API mock behaves
// like the real server: a resolve or resolve-and-add stores can_reopen and a
// review outcome, reopen clears them and returns the item to review, and a
// refused reopen changes nothing.

const USER = { id: 1, username: 'admin', role: 'admin', is_active: true, must_change_password: false }
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const card = (id, name, set = 'Delta Reign', number = '001') => ({
  id: `${id}_en`, tcg_card_id: id, name, set, number, lang: 'en',
  image: `https://assets.tcgdex.net/en/me/${id.split('-')[0]}/${number}/low.webp`,
})

const agreed = cardId => ({ agrees: true, cardId, cvScore: 0.9, reason: 'agree' })

const item = (id, cardId, name, position, { auto = true, resolved = false, result = null, canReopen = false, matches = null, extra = {} } = {}) => ({
  id,
  position,
  status: 'done',
  resolved,
  can_reopen: canReopen,
  has_image: true,
  recognized: {
    name, number: '001', language: 'en',
    ...(auto ? { _agreement: agreed(`${cardId}_en`) } : {}),
  },
  matches: matches === null ? [card(cardId, name)] : matches,
  ...(resolved ? {
    confirmedCardId: result === 'added' ? `${cardId}_en` : undefined,
    reviewOutcome: {
      result: result || 'dismissed',
      group: auto ? 'autoApproved' : 'needsReview',
      cardId: result === 'added' ? `${cardId}_en` : null,
      name, set: 'Delta Reign', number: '001',
      quantity: result === 'added' ? 1 : 0,
      condition: result === 'added' ? 'NM' : null,
      variant: result === 'added' ? 'Normal' : null,
      duplicateOf: null, ownedBefore: null, dismissReason: null,
    },
  } : {}),
  ...extra,
})

async function installUndoApi(page, {
  items,
  debug = false,
  photoUpload = null,
  failReopen = new Set(),
  reopenGate = null,
  addGate = null,
  resolveGate = null,
} = {}) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-scan-undo-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  const state = {
    items,
    resolves: [],
    reopens: [],
    adds: [],
    dismissReasons: [],
    photoPosts: [],
    reopenCalls: 0,
    addCalls: 0,
    resolveCalls: 0,
    failReopen,
  }
  const allResolved = () => state.items.length > 0 && state.items.every(entry => entry.resolved)
  const job = () => ({
    id: 601,
    status: 'done',
    total: state.items.length,
    processed: state.items.length,
    pending: 0,
    processing: 0,
    retrying: 0,
    done: state.items.length,
    failed: 0,
    active: 0,
    attention: state.items.filter(entry => !entry.resolved).length,
    failed_attention: 0,
    unresolved: state.items.filter(entry => !entry.resolved).length,
    created_at: '2026-12-29T04:15:00',
    expires_at: '2030-01-01T00:00:00Z',
    reviewed_at: allResolved() ? '2026-12-29T10:00:00' : null,
    error_message: null,
    binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' },
    items: state.items,
  })
  await page.route('https://assets.tcgdex.net/**', route => route.fulfill({ body: PIXEL, contentType: 'image/png' }))
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    const fulfill = json => route.fulfill({ json })
    if (path === '/api/auth/mode') return fulfill({ multi_user: true, locked: false })
    if (path === '/api/auth/me') return fulfill(USER)
    if (path === '/api/settings/') {
      return fulfill({
        language: 'en', currency: 'EUR', exchange_rate: 1,
        price_primary: 'trend', price_display: '["trend"]',
        debug_mode: debug ? 'true' : 'false',
      })
    }
    if (path === '/api/settings/exchange-rate') return fulfill({ rate: 1 })
    if (path === '/api/settings/tcgdex-filter-languages') return fulfill({ languages: [{ code: 'en', name: 'English' }] })
    if (path === '/api/binders/') {
      return fulfill([
        { id: 4, name: 'Sitting binder', binder_type: 'collection' },
        { id: 9, name: 'Trade binder', binder_type: 'collection' },
      ])
    }
    if (path === '/api/cards/recognize/jobs') {
      const reviewed = url.searchParams.get('reviewed') === 'true'
      const jobs = reviewed
        ? (allResolved() ? [{ ...job(), items: undefined }] : [])
        : (allResolved() ? [] : [{ ...job(), items: undefined }])
      return fulfill({ jobs })
    }
    if (path === '/api/cards/collection-defaults' && request.method() === 'POST') {
      return fulfill({ results: {}, missing: [] })
    }
    const ownImage = path.match(/\/api\/cards\/recognize\/jobs\/601\/items\/(\d+)\/image$/)
    if (ownImage) return route.fulfill({ body: PIXEL, contentType: 'image/png' })
    if (/\/api\/cards\/recognize\/jobs\/601\/items\/\d+\/candidates\/\d+\/image$/.test(path)) {
      return route.fulfill({ body: PIXEL, contentType: 'image/png' })
    }
    if (path === '/api/cards/recognize/jobs/601') return fulfill(job())
    const resolve = path.match(/\/api\/cards\/recognize\/jobs\/601\/items\/(\d+)\/resolve$/)
    if (resolve && request.method() === 'POST') {
      const body = request.postDataJSON()
      const entry = state.items.find(candidate => candidate.id === Number(resolve[1]))
      state.resolveCalls += 1
      state.resolves.push({ item: entry.id, body })
      if (resolveGate && state.resolveCalls === 1) await resolveGate
      entry.resolved = true
      entry.can_reopen = true
      const topMatch = entry.matches?.[0] || {}
      entry.reviewOutcome = {
        result: 'dismissed',
        group: body.review_group || 'reviewed',
        cardId: null,
        name: topMatch.name || entry.recognized?.name,
        set: topMatch.set || null,
        number: topMatch.number || null,
        quantity: 0, condition: null, variant: null, duplicateOf: null, ownedBefore: null,
        dismissReason: body.dismiss_reason || null,
      }
      return fulfill(entry)
    }
    const dismissReason = path.match(/\/api\/cards\/recognize\/jobs\/601\/items\/(\d+)\/dismiss-reason$/)
    if (dismissReason && request.method() === 'POST') {
      const body = request.postDataJSON()
      const entry = state.items.find(candidate => candidate.id === Number(dismissReason[1]))
      state.dismissReasons.push({ item: entry.id, body })
      entry.reviewOutcome = { ...(entry.reviewOutcome || {}), dismissReason: body.dismiss_reason }
      return fulfill(entry)
    }
    const add = path.match(/\/api\/cards\/recognize\/jobs\/601\/items\/(\d+)\/resolve-and-add$/)
    if (add && request.method() === 'POST') {
      const body = request.postDataJSON()
      const entry = state.items.find(candidate => candidate.id === Number(add[1]))
      state.addCalls += 1
      if (addGate && state.addCalls === 1) await addGate
      state.adds.push({ item: entry.id, body })
      entry.resolved = true
      entry.can_reopen = true
      entry.confirmedCardId = body.card_id
      entry.reviewOutcome = {
        result: 'added',
        group: body.review_group || 'autoApproved',
        cardId: body.card_id,
        name: entry.matches[0].name,
        set: entry.matches[0].set,
        number: entry.matches[0].number,
        quantity: 1, condition: body.condition, variant: body.variant,
        duplicateOf: null, ownedBefore: false,
      }
      const collectionItem = {
        id: 900 + entry.id,
        card_id: body.card_id,
        quantity: 1,
        condition: body.condition,
        variant: body.variant,
        lang: 'en',
      }
      if (photoUpload) collectionItem.card = { id: body.card_id }
      return fulfill({ item: entry, collection_item: collectionItem, binder_allocation: null })
    }
    const reopen = path.match(/\/api\/cards\/recognize\/jobs\/601\/items\/(\d+)\/reopen$/)
    if (reopen && request.method() === 'POST') {
      const entry = state.items.find(candidate => candidate.id === Number(reopen[1]))
      state.reopens.push(entry.id)
      state.reopenCalls += 1
      if (reopenGate && state.reopenCalls === 1) {
        await reopenGate
      }
      if (state.failReopen.has(entry.id)) {
        return route.fulfill({
          status: 409,
          json: {
            detail: {
              code: 'collection_row_changed',
              message: 'The collection row this scan added was changed since, so it cannot be undone safely. Nothing was changed.',
            },
          },
        })
      }
      entry.resolved = false
      entry.can_reopen = false
      delete entry.confirmedCardId
      delete entry.reviewOutcome
      return fulfill(entry)
    }
    if (/^\/api\/collection\/\d+\/photo$/.test(path) && request.method() === 'POST') {
      const collectionId = Number(path.split('/')[3])
      const itemId = collectionId - 900
      const post = { itemId, done: false, release: null, fail: false }
      state.photoPosts.push(post)
      if (photoUpload?.hold) {
        await new Promise(resolve => {
          post.release = ({ fail = false } = {}) => { post.fail = fail; post.done = true; resolve() }
        })
      } else {
        post.done = true
      }
      if (post.fail) return route.fulfill({ status: 500, json: { detail: 'Photo upload failed' } })
      return fulfill({ has_scan_photo: true })
    }
    const catalogue = path.match(/^\/api\/cards\/([^/]+_en)$/)
    if (catalogue) return fulfill({ id: catalogue[1], lang: 'en', variants_normal: true })
    if (path === '/api/wishlist/binder-wishes') return fulfill([])
    if (path === '/api/wishlist/') return fulfill([])
    if (path === '/api/sync/status') return fulfill({ is_running: false, is_price_sync_running: false })
    if (path === '/api/sets/') return fulfill([])
    if (path === '/api/collection/unfiled-summary') return fulfill({ copies: 0 })
    return fulfill({})
  })
  return state
}

const undoBar = page => page.getByRole('status').filter({ has: page.getByRole('button', { name: 'Undo' }) })

test('Add all then undo reverses newest first, keeps the bar on the summary and fits a phone', async ({ page }) => {
  test.setTimeout(90_000)
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  const state = await installUndoApi(page, {
    items: [
      item(701, 'me06-039', 'Pawmot', 0),
      item(702, 'me05-026', 'Vikavolt', 1),
      item(703, 'me05-044', 'Cranidos', 2),
    ],
    reopenGate: gate,
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })

  await page.getByRole('button', { name: 'Add all 3' }).click()
  await expect.poll(() => state.adds.length).toBe(3)
  // The review finished on the summary, and the bar is still there.
  await expect(page.getByRole('region', { name: 'Scan summary' })).toBeVisible()
  const bar = undoBar(page)
  await expect(bar).toBeVisible()
  await expect(bar).toBeInViewport()
  await expect(bar).toContainText('Added 3 cards')
  await expect(bar.getByRole('button', { name: 'Undo' })).toBeVisible()
  // The toast does not hide the bar or stop it being clicked.
  await expect(page.getByText('Added 3 cards to your collection.')).toBeVisible()
  await expect(bar).toBeInViewport()
  const box = await bar.boundingBox()
  const viewport = page.viewportSize()
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width + 1)
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height + 1)

  await bar.getByRole('button', { name: 'Undo' }).click()
  await expect(bar).toContainText('Undoing 0 of 3…')
  await expect(bar.getByRole('button', { name: 'Undo' })).toBeDisabled()
  releaseGate()
  await expect.poll(() => state.reopens.length).toBe(3)
  expect(state.reopens).toEqual([703, 702, 701])
  await expect(bar).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible()
})

test('a partial undo keeps going, then says how many were undone and why the rest were not', async ({ page }) => {
  test.setTimeout(90_000)
  const state = await installUndoApi(page, {
    items: [
      item(711, 'me06-039', 'Pawmot', 0),
      item(712, 'me05-026', 'Vikavolt', 1),
      item(713, 'me05-044', 'Cranidos', 2),
    ],
    failReopen: new Set([712]),
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await page.getByRole('button', { name: 'Add all 3' }).click({ timeout: 20_000 })
  await expect.poll(() => state.adds.length).toBe(3)

  await undoBar(page).getByRole('button', { name: 'Undo' }).click()

  await expect.poll(() => state.reopens.length).toBe(3)
  expect(state.reopens).toEqual([713, 712, 711])
  // The bar stays for the item that failed, with the reason visible in it.
  const bar = undoBar(page)
  await expect(bar).toBeVisible()
  await expect(bar).toBeInViewport()
  await expect(bar).toContainText(/Undid 2 of 3\. 1 could not be undone:/)
  await expect(bar).toContainText('The collection row this scan added was changed since')
  await expect(bar.getByRole('button', { name: 'Undo' })).toBeEnabled()
  await expect(bar.getByRole('button', { name: 'Dismiss bar' })).toBeVisible()
  await expect(page.getByText('Undid 3.')).toHaveCount(0)
  expect(state.items.find(entry => entry.id === 712).resolved).toBe(true)
  expect(state.items.find(entry => entry.id === 713).resolved).toBe(false)
  expect(state.items.find(entry => entry.id === 711).resolved).toBe(false)

  // Retry still works on the remaining item, and clears the bar once it succeeds.
  state.failReopen.delete(712)
  await bar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens).toEqual([713, 712, 711, 712])
  await expect(undoBar(page)).toHaveCount(0)
  expect(state.items.find(entry => entry.id === 712).resolved).toBe(false)
})

test('the undo bar stays in the viewport after scrolling without covering the last content', async ({ page }) => {
  test.setTimeout(90_000)
  const items = Array.from({ length: 12 }, (_, index) => item(
    760 + index,
    `me06-${String(100 + index).padStart(3, '0')}`,
    `Card ${index + 1}`,
    index,
  ))
  const state = await installUndoApi(page, { items })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (12)' })).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Add all 12' }).click()
  await expect.poll(() => state.adds.length).toBe(12)
  await expect(page.getByRole('region', { name: 'Scan summary' })).toBeVisible()
  const bar = undoBar(page)
  await expect(bar).toBeInViewport()

  const scroller = await page.evaluate(() => {
    const dialog = document.querySelector('[role="dialog"]')
    const node = [...dialog.querySelectorAll('*')].find(element => (
      ['auto', 'scroll'].includes(getComputedStyle(element).overflowY)
      && element.scrollHeight > element.clientHeight
    ))
    if (!node) return null
    node.scrollTop = node.scrollHeight
    const rect = node.getBoundingClientRect()
    return { bottom: rect.bottom, top: rect.top, scrollHeight: node.scrollHeight, scrollTop: node.scrollTop }
  })
  expect(scroller).not.toBeNull()
  expect(scroller.scrollTop).toBeGreaterThan(0)
  await expect(bar).toBeInViewport()
  // The bar lives in the modal footer, so the scrolling content ends above it.
  const barBox = await bar.boundingBox()
  expect(scroller.bottom).toBeLessThanOrEqual(barBox.y + 1)
  const viewport = page.viewportSize()
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(viewport.height + 1)
  await bar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens.length).toBe(12)
  await expect(bar).toHaveCount(0)
})

test('undo keeps the chosen finish, condition and destination for a re-add', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const state = await installUndoApi(page, {
    items: [
      item(771, 'me06-039', 'Pawmot', 0, { extra: { captureDefaults: { variant: 'Holo', condition: 'LP' } } }),
    ],
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible({ timeout: 20_000 })

  await page.getByRole('button', { name: 'Select', exact: true }).click()
  await page.getByRole('button', { name: 'Auto-approved', exact: true }).click()
  if (isPhone(testInfo)) {
    await page.getByRole('button', { name: 'File into', exact: true }).click()
    const bulk = page.getByRole('dialog', { name: 'Bulk edit' })
    await bulk.getByLabel('File into').selectOption({ label: 'Trade binder' })
    await bulk.getByRole('button', { name: 'Move 1' }).click()
    await bulk.getByRole('button', { name: 'Done' }).click()
    await page.getByRole('button', { name: 'Cancel' }).click()
  } else {
    await page.getByLabel('File into').selectOption({ label: 'Trade binder' })
    await page.getByRole('button', { name: 'Move 1' }).click()
  }
  await expect(page.getByText('Files into Trade binder')).toBeVisible()
  await page.getByRole('button', { name: 'Add all 1' }).click()
  await expect.poll(() => state.adds.length).toBe(1)
  expect(state.adds[0].body).toMatchObject({ variant: 'Holo', condition: 'LP', binder_id: 9 })

  const bar = undoBar(page)
  await bar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens).toEqual([771])
  await expect(bar).toHaveCount(0)
  await expect(auto.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  await page.getByRole('button', { name: 'Add all 1' }).click()
  await expect.poll(() => state.adds.length).toBe(2)
  expect(state.adds[1].body).toMatchObject({
    variant: 'Holo',
    condition: 'LP',
    binder_id: 9,
  })
})

test('undo keeps a card excluded with Not this one out of Auto-approved', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const state = await installUndoApi(page, {
    items: [
      item(781, 'me06-039', 'Pawmot', 0),
      item(782, 'me05-026', 'Vikavolt', 1),
    ],
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible({ timeout: 20_000 })
  await auto.getByRole('button', { name: 'Not this one: Pawmot' }).click()
  await expect(auto.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Needs review')
  await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()

  const row781 = page.locator('article[data-scan-item-id="781"]')
  if (isPhone(testInfo)) await row781.getByRole('button', { name: /^Compare and review / }).click()
  else await row781.getByRole('button', { name: 'Compare with your photo' }).click()
  const dialog = page.getByRole('dialog', { name: 'Compare with your photo' })
  const quickAdd = compareQuickAdd(dialog, testInfo)
  await expect(quickAdd).toBeEnabled()
  await quickAdd.click()
  await expect.poll(() => state.adds.length).toBe(1)
  const bar = undoBar(page)
  await expect(bar).toContainText('Added 1 card')
  await bar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens).toEqual([781])
  await expect(bar).toHaveCount(0)
  // The next unresolved card opened after the quick add: close it to inspect the list.
  if (await dialog.count()) await dialog.getByRole('button', { name: 'Close' }).click()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  await expect(auto.locator('article[data-scan-item-id="781"]')).toHaveCount(0)
  await openPhoneTab(page, testInfo, 'Needs review')
  await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
  await expect(page.locator('article[data-scan-item-id="781"]')).toBeVisible()
})

test('Add all is disabled while an undo is running', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  const state = await installUndoApi(page, {
    items: [
      item(791, 'me06-039', 'Pawmot', 0),
      item(792, 'me05-026', 'Vikavolt', 1),
      item(793, 'sv03-177', 'Gumshoos', 2, { auto: false }),
    ],
    reopenGate: gate,
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible({ timeout: 20_000 })
  await openPhoneTab(page, testInfo, 'Needs review')
  const row793 = page.locator('article[data-scan-item-id="793"]')
  await dismissRow(page, testInfo, row793, 'Gumshoos')
  await expect.poll(() => state.resolves.length).toBe(1)
  const bar = undoBar(page)
  await bar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens).toEqual([793])
  await expect(bar).toContainText('Undoing 0 of 1…')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('button', { name: 'Add all 2' })).toBeDisabled()
  await expect(bar.getByRole('button', { name: 'Undo' })).toBeDisabled()
  releaseGate()
  await expect(bar).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add all 2' })).toBeEnabled()
})

test('Undo is unavailable while Add all is running', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  const state = await installUndoApi(page, {
    items: [
      item(801, 'me06-039', 'Pawmot', 0),
      item(802, 'me05-026', 'Vikavolt', 1),
      item(803, 'sv03-177', 'Gumshoos', 2, { auto: false }),
    ],
    addGate: gate,
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible({ timeout: 20_000 })
  await openPhoneTab(page, testInfo, 'Needs review')
  const row803 = page.locator('article[data-scan-item-id="803"]')
  await dismissRow(page, testInfo, row803, 'Gumshoos')
  await expect.poll(() => state.resolves.length).toBe(1)
  const bar = undoBar(page)
  await expect(bar).toContainText('Dismissed 1 scan')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await page.getByRole('button', { name: 'Add all 2' }).click()
  await expect.poll(() => state.addCalls).toBe(1)
  await expect(bar).toContainText('Dismissed 1 scan')
  await expect(bar.getByRole('button', { name: 'Undo' })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Add all 2' })).toBeDisabled()
  releaseGate()
  await expect.poll(() => state.adds.length).toBe(2)
  await expect(undoBar(page)).toContainText('Added 2 cards')
  await expect(undoBar(page).getByRole('button', { name: 'Undo' })).toBeEnabled()
})

test('dismiss ignores a second tap while its request is pending', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  const state = await installUndoApi(page, {
    items: [item(811, 'sv03-177', 'Gumshoos', 0, { auto: false })],
    resolveGate: gate,
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const button = page.locator('article[data-scan-item-id="811"]').getByRole(
    'button',
    { name: isPhone(testInfo) ? /^Don't add / : 'Dismiss scan' },
  )
  await expect(button).toBeVisible({ timeout: 20_000 })
  await button.evaluate(node => { node.click(); node.click() })
  await expect.poll(() => state.resolveCalls).toBe(1)
  await expect(button).toBeDisabled()
  releaseGate()
  await expect(undoBar(page)).toContainText('Dismissed 1 scan')
  expect(state.resolves).toHaveLength(1)
})

test('undo waits for an in-flight photo upload and suppresses its failure', async ({ page }) => {
  test.setTimeout(90_000)
  const state = await installUndoApi(page, {
    items: [
      item(721, 'me06-039', 'Pawmot', 0),
      item(722, 'me05-026', 'Vikavolt', 1),
    ],
    photoUpload: { hold: true },
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await page.getByRole('button', { name: 'Add all 2' }).click({ timeout: 20_000 })
  await expect.poll(() => state.photoPosts.length).toBe(2)
  expect(state.photoPosts.every(post => !post.done)).toBe(true)

  await undoBar(page).getByRole('button', { name: 'Undo' }).click()
  // The newest item's upload is still running: reopen must wait for it.
  await expect(undoBar(page)).toContainText('Undoing 0 of 2…')
  expect(state.reopens).toEqual([])
  state.photoPosts.find(post => post.itemId === 722).release({ fail: true })
  await expect.poll(() => state.reopens).toEqual([722])
  // The older item's upload is still running before the next reopen.
  expect(state.reopens).toEqual([722])
  state.photoPosts.find(post => post.itemId === 721).release()
  await expect.poll(() => state.reopens).toEqual([722, 721])
  // A cancelled upload that fails never becomes a "could not save photo" alert.
  await expect(page.getByRole('alert').filter({ hasText: 'Could not save 1 card photo(s).' })).toHaveCount(0)
  await expect(undoBar(page)).toHaveCount(0)
})

test('quick add in full-screen review shows a usable undo bar inside the review', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const state = await installUndoApi(page, {
    items: [
      item(821, 'me06-039', 'Pawmot', 0, { auto: false }),
      item(822, 'me05-026', 'Mystery', 1, { auto: false, matches: [] }),
    ],
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const row821 = page.locator('article[data-scan-item-id="821"]')
  if (isPhone(testInfo)) await row821.getByRole('button', { name: /^Compare and review / }).click()
  else await row821.getByRole('button', { name: 'Compare with your photo' }).click()
  const dialog = page.getByRole('dialog', { name: 'Compare with your photo' })
  const quickAdd = compareQuickAdd(dialog, testInfo)
  await expect(quickAdd).toBeEnabled()
  await quickAdd.click()
  await expect.poll(() => state.adds.length).toBe(1)
  // The review advanced to the next photo; the bar is inside that dialog.
  const dialogBar = dialog.getByRole('status').filter({ has: page.getByRole('button', { name: 'Undo' }) })
  await expect(dialogBar).toBeVisible()
  await expect(dialogBar).toBeInViewport()
  await expect(dialogBar).toContainText('Added 1 card')
  const dismissBox = await dialog.getByRole('button', { name: isPhone(testInfo) ? 'Don\'t add' : 'Dismiss scan' }).boundingBox()
  const barBox = await dialogBar.boundingBox()
  if (isPhone(testInfo)) {
    // On the phone the bar sits above the sheet's action row, never over its buttons.
    expect(barBox.y + barBox.height).toBeLessThanOrEqual(dismissBox.y + 1)
  } else {
    expect(dismissBox.y + dismissBox.height).toBeLessThanOrEqual(barBox.y + 1)
  }
  await dialogBar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens).toEqual([821])
  await expect(dialogBar).toHaveCount(0)
  expect(state.items.find(entry => entry.id === 821).resolved).toBe(false)
})

test('dismiss in full-screen review advances to the next photo with the undo bar inside it', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const state = await installUndoApi(page, {
    items: [
      item(831, 'me06-039', 'Pawmot', 0, { auto: false }),
      item(832, 'me05-026', 'Mystery', 1, { auto: false, matches: [] }),
      item(833, 'me05-044', 'Solo', 2, { auto: false }),
    ],
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const row831 = page.locator('article[data-scan-item-id="831"]')
  if (isPhone(testInfo)) await row831.getByRole('button', { name: /^Compare and review / }).click()
  else await row831.getByRole('button', { name: 'Compare with your photo' }).click()
  const dialog = page.getByRole('dialog', { name: 'Compare with your photo' })
  const quickAdd = compareQuickAdd(dialog, testInfo)
  await expect(quickAdd).toBeEnabled()
  await quickAdd.click()
  await expect.poll(() => state.adds.length).toBe(1)
  // Walked on to Mystery (no matches): dismiss it to walk on to Solo.
  await dialog.getByRole('button', { name: isPhone(testInfo) ? 'Don\'t add' : 'Dismiss scan' }).click()
  await expect.poll(() => state.resolves.length).toBe(1)
  const dialogBar = dialog.getByRole('status').filter({ has: page.getByRole('button', { name: 'Undo' }) })
  await expect(dialogBar).toBeVisible()
  await expect(dialogBar).toBeInViewport()
  await expect(dialogBar).toContainText('Dismissed 1 scan')
  await expect(dialog).toContainText('Solo')
  const acceptButton = isPhone(testInfo) ? compareQuickAdd(dialog, testInfo) : dialog.getByRole('button', { name: 'Accept match' })
  await expect(acceptButton).toBeVisible()
  const acceptBox = await acceptButton.boundingBox()
  const barBox = await dialogBar.boundingBox()
  if (isPhone(testInfo)) {
    expect(barBox.y + barBox.height).toBeLessThanOrEqual(acceptBox.y + 1)
  } else {
    expect(acceptBox.y + acceptBox.height).toBeLessThanOrEqual(barBox.y + 1)
  }
  await dialogBar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens).toEqual([832])
  await expect(dialogBar).toHaveCount(0)
})

test('dismiss is instant, the bar undoes it, and a restored card returns to its group', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const state = await installUndoApi(page, {
    items: [item(731, 'sv03-177', 'Gumshoos', 0, { auto: false })],
    debug: true,
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const row = page.locator('article[data-scan-item-id="731"]')
  await expect(row).toBeVisible({ timeout: 20_000 })
  await dismissRow(page, testInfo, row, 'Gumshoos')
  await expect.poll(() => state.resolves.length).toBe(1)
  expect(state.resolves[0].body).toEqual({ card_id: null, review_group: 'needsReview' })
  await expect(page.getByRole('dialog').filter({ hasText: 'Dismiss this scan?' })).toHaveCount(0)
  const bar = undoBar(page)
  await expect(bar).toContainText('Dismissed 1 scan')
  // Debug Mode's optional reason is in the bar and does not block the dismissal.
  await bar.getByLabel('Why? (Debug Mode: kept with the scan corpus)').selectOption('bad_photo')
  await expect.poll(() => state.dismissReasons.length).toBe(1)
  expect(state.dismissReasons[0]).toEqual({ item: 731, body: { dismiss_reason: 'bad_photo' } })

  await bar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens).toEqual([731])
  await expect(page.getByRole('region', { name: 'Scan summary' })).toHaveCount(0)
  await expect(page.locator('article[data-scan-item-id="731"]')).toBeVisible()
})

test('the resolved list offers Restore and Undo add only when the server allows reopening', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const state = await installUndoApi(page, {
    items: [
      item(751, 'sv03-177', 'Gumshoos', 0, { auto: false }),
      item(752, 'sv03-178', 'Porygon', 1, { auto: false, resolved: true, result: 'dismissed', canReopen: true }),
      item(753, 'me06-039', 'Eevee', 2, { resolved: true, result: 'added', canReopen: true }),
      item(754, 'me05-026', 'Legacy', 3, { resolved: true, result: 'added', canReopen: false }),
    ],
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const restore = page.getByRole('button', { name: 'Restore: Porygon' })
  if (isPhone(testInfo)) {
    await page.getByText(/Done this scan|Not added this scan/).click()
  }
  await expect(restore).toBeVisible({ timeout: 20_000 })
  const restoreBox = await restore.boundingBox()
  expect(restoreBox.width).toBeGreaterThanOrEqual(44)
  expect(restoreBox.height).toBeGreaterThanOrEqual(44)
  await restore.click()
  await expect.poll(() => state.reopens).toEqual([752])
  await expect(page.locator('article[data-scan-item-id="752"]')).toBeVisible()

  await openPhoneTab(page, testInfo, 'Auto-approved')
  if (isPhone(testInfo)) {
    await page.getByText(/Done this scan/).click()
  }
  const undoAdd = page.getByRole('button', { name: 'Undo add: Eevee' })
  await expect(undoAdd).toBeVisible()
  await expect(page.getByRole('button', { name: 'Undo add: Legacy' })).toHaveCount(0)
  const undoAddBox = await undoAdd.boundingBox()
  expect(undoAddBox.width).toBeGreaterThanOrEqual(44)
  expect(undoAddBox.height).toBeGreaterThanOrEqual(44)
})

test('the summary offers Restore and Undo add only when the server allows reopening', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const state = await installUndoApi(page, {
    items: [
      item(741, 'sv03-177', 'Porygon', 0, { auto: false, resolved: true, result: 'dismissed', canReopen: true }),
      item(742, 'me06-039', 'Eevee', 1, { resolved: true, result: 'added', canReopen: true }),
      item(743, 'me05-026', 'Legacy', 2, { resolved: true, result: 'added', canReopen: false }),
    ],
  })
  await page.goto('/scans/601', { waitUntil: 'domcontentloaded' })
  const summary = page.getByRole('region', { name: 'Scan summary' })
  await expect(summary).toBeVisible({ timeout: 20_000 })

  await expandSummaryGroups(page, testInfo)

  const restore = summary.getByRole('button', { name: 'Restore: Porygon' })
  const undoAdd = summary.getByRole('button', { name: 'Undo add: Eevee' })
  await expect(restore).toBeVisible()
  await expect(undoAdd).toBeVisible()
  await expect(summary.getByRole('button', { name: 'Undo add: Legacy' })).toHaveCount(0)
  for (const button of [restore, undoAdd]) {
    const buttonBox = await button.boundingBox()
    expect(buttonBox.width).toBeGreaterThanOrEqual(44)
    expect(buttonBox.height).toBeGreaterThanOrEqual(44)
  }

  await restore.click()
  await expect.poll(() => state.reopens).toEqual([741])
  await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
  await expect(page.locator('article[data-scan-item-id="741"]')).toBeVisible()
})
