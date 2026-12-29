import { expect, test } from '@playwright/test'

// The phone review workspace (below the shared Modal's 1024px desktop
// breakpoint): triage tabs, compact rows with photo + match, the compare sheet
// with a full-screen zoom, the 4-up Auto-approved grid, and the shared
// add/undo/selection machinery. The mock server stores the same review outcome
// the real server freezes on resolve/reopen.

const USER = { id: 1, username: 'admin', role: 'admin', is_active: true, must_change_password: false }
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

const CARD_ART = 'https://assets.tcgdex.net/en/syn/01/001/low.webp'

const makeCard = (id, name, number = '001', set = 'Synthetic Set') => ({
  id: `${id}_en`,
  tcg_card_id: id,
  name,
  number,
  set,
  set_abbreviation: 'SYN',
  rarity: 'Common',
  lang: 'en',
  image: CARD_ART,
  image_hd: CARD_ART,
  variants_normal: true,
})

const agree = cardId => ({ agrees: true, cardId: `${cardId}_en`, cvScore: 0.92, reason: 'agree' })

let nextItemId = 1000
function makeItem(cardId, name, position, {
  auto = false,
  status = 'done',
  matches = null,
  resolved = false,
  result = null,
  canReopen = false,
  reviewGroup = null,
  hasImage = true,
  error = null,
} = {}) {
  const topMatch = makeCard(cardId, name, String(position + 1).padStart(3, '0'))
  const allMatches = matches === null ? [topMatch] : matches
  const item = {
    id: nextItemId++,
    position,
    status,
    resolved,
    can_reopen: canReopen,
    has_image: hasImage,
    recognized: {
      name,
      number: topMatch.number,
      language: 'en',
      ...(auto ? { _agreement: agree(cardId) } : {}),
    },
    matches: allMatches,
    ...(error ? { error } : {}),
    ...(resolved ? {
      confirmedCardId: result === 'added' ? topMatch.id : undefined,
      reviewOutcome: {
        result: result || 'dismissed',
        group: reviewGroup || (auto ? 'autoApproved' : 'needsReview'),
        cardId: result === 'added' ? topMatch.id : null,
        name,
        set: topMatch.set,
        number: topMatch.number,
        quantity: result === 'added' ? 1 : 0,
        condition: result === 'added' ? 'NM' : null,
        variant: result === 'added' ? 'Normal' : null,
        duplicateOf: null,
        ownedBefore: null,
        dismissReason: null,
      },
    } : {}),
  }
  return item
}

async function installPhoneApi(page, {
  items = [],
  ownedByCard = {},
  failDefaults = false,
  photoFailures = 0,
  debug = false,
} = {}) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-phone-review-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  const state = {
    items,
    defaults: { ...ownedByCard },
    failDefaults,
    photoFailures,
    adds: [],
    resolves: [],
    reopens: [],
    dismissReasons: [],
    defaultsCalls: 0,
    photoPosts: [],
  }
  const allResolved = () => state.items.length > 0 && state.items.every(entry => entry.resolved)
  const job = () => ({
    id: 701,
    status: 'done',
    total: state.items.length,
    processed: state.items.length,
    pending: 0,
    processing: 0,
    retrying: 0,
    done: state.items.length,
    failed: state.items.filter(entry => entry.status === 'failed').length,
    active: state.items.filter(entry => ['pending', 'processing', 'retrying'].includes(entry.status)).length,
    attention: state.items.filter(entry => !entry.resolved).length,
    failed_attention: state.items.filter(entry => !entry.resolved && entry.status === 'failed').length,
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
    if (path === '/api/cards/recognize/jobs/701') return fulfill(job())
    if (path === '/api/cards/collection-defaults' && request.method() === 'POST') {
      state.defaultsCalls += 1
      if (state.failDefaults) return route.fulfill({ status: 500, json: { detail: 'Defaults failed' } })
      const ids = request.postDataJSON()?.card_ids || []
      const results = {}
      for (const id of ids) {
        if (state.defaults[id]) results[id] = { quantity_owned: state.defaults[id] }
      }
      return fulfill({ results, missing: [] })
    }
    if (/\/api\/cards\/recognize\/jobs\/701\/items\/\d+\/(image|candidates\/\d+\/image)$/.test(path)) {
      return route.fulfill({ body: PIXEL, contentType: 'image/png' })
    }
    const resolve = path.match(/\/api\/cards\/recognize\/jobs\/701\/items\/(\d+)\/resolve$/)
    if (resolve && request.method() === 'POST') {
      const body = request.postDataJSON()
      const entry = state.items.find(candidate => candidate.id === Number(resolve[1]))
      state.resolves.push({ item: entry.id, body })
      entry.resolved = true
      entry.can_reopen = true
      const top = entry.matches?.[0] || {}
      entry.reviewOutcome = {
        result: 'dismissed',
        group: body.review_group || 'needsReview',
        cardId: null,
        name: top.name || entry.recognized?.name,
        set: top.set || null,
        number: top.number || null,
        quantity: 0,
        condition: null,
        variant: null,
        duplicateOf: null,
        ownedBefore: null,
        dismissReason: body.dismiss_reason || null,
      }
      return fulfill(entry)
    }
    const dismissReason = path.match(/\/api\/cards\/recognize\/jobs\/701\/items\/(\d+)\/dismiss-reason$/)
    if (dismissReason && request.method() === 'POST') {
      const body = request.postDataJSON()
      const entry = state.items.find(candidate => candidate.id === Number(dismissReason[1]))
      state.dismissReasons.push({ item: entry.id, body })
      entry.reviewOutcome = { ...(entry.reviewOutcome || {}), dismissReason: body.dismiss_reason }
      return fulfill(entry)
    }
    const add = path.match(/\/api\/cards\/recognize\/jobs\/701\/items\/(\d+)\/resolve-and-add$/)
    if (add && request.method() === 'POST') {
      const body = request.postDataJSON()
      const entry = state.items.find(candidate => candidate.id === Number(add[1]))
      state.adds.push({ item: entry.id, body })
      entry.resolved = true
      entry.has_image = false
      entry.can_reopen = true
      entry.confirmedCardId = body.card_id
      const top = entry.matches?.[0] || {}
      entry.reviewOutcome = {
        result: 'added',
        group: body.review_group || 'needsReview',
        cardId: body.card_id,
        name: top.name || entry.recognized?.name,
        set: top.set || null,
        number: top.number || null,
        quantity: body.quantity || 1,
        condition: body.condition,
        variant: body.variant,
        duplicateOf: null,
        ownedBefore: false,
        dismissReason: null,
      }
      return fulfill({
        item: entry,
        collection_item: {
          id: 900 + entry.id,
          card_id: body.card_id,
          quantity: body.quantity || 1,
          condition: body.condition,
          variant: body.variant,
          lang: body.lang || 'en',
          has_scan_photo: false,
          card: { id: body.card_id },
        },
        binder_allocation: null,
      })
    }
    const reopen = path.match(/\/api\/cards\/recognize\/jobs\/701\/items\/(\d+)\/reopen$/)
    if (reopen && request.method() === 'POST') {
      const entry = state.items.find(candidate => candidate.id === Number(reopen[1]))
      state.reopens.push(entry.id)
      entry.resolved = false
      entry.can_reopen = false
      entry.has_image = true
      delete entry.confirmedCardId
      delete entry.reviewOutcome
      return fulfill(entry)
    }
    const photo = path.match(/^\/api\/collection\/(\d+)\/photo$/)
    if (photo && request.method() === 'POST') {
      const collectionId = Number(photo[1])
      state.photoPosts.push(collectionId)
      if (state.photoFailures > 0) {
        state.photoFailures -= 1
        return route.fulfill({ status: 500, json: { detail: 'Photo upload failed' } })
      }
      return fulfill({ has_scan_photo: true })
    }
    const catalogue = path.match(/^\/api\/cards\/([^/]+_en)$/)
    if (catalogue) return fulfill({ id: catalogue[1], lang: 'en', variants_normal: true })
    if (path === '/api/live-scan/status') return fulfill({ live_scan: false })
    if (path === '/api/integrations/live-scan/status') return fulfill({ available: false, configured: false })
    if (path === '/api/wishlist/binder-wishes') return fulfill([])
    if (path === '/api/wishlist/') return fulfill([])
    if (path === '/api/sync/status') return fulfill({ is_running: false, is_price_sync_running: false })
    if (path === '/api/sets/') return fulfill([])
    if (path === '/api/collection/unfiled-summary') return fulfill({ copies: 0 })
    return fulfill({})
  })
  return state
}

const tab = (page, label) => page.getByRole('tab', { name: new RegExp(label) })
async function tabCount(page, label) {
  const text = await tab(page, label).locator('span').first().innerText()
  return Number(text.trim())
}
const undoBar = page => page.getByRole('status').filter({ has: page.getByRole('button', { name: 'Undo' }) })
const row = (page, name) => page.locator('article').filter({ hasText: name })

async function capture(page, name) {
  const dir = process.env.SCAN_PHONE_SHOTS_DIR
  if (!dir) return
  await page.screenshot({ path: `${dir}/${name}.png` })
}

function sixtyCardBatch() {
  nextItemId = 5000
  const items = []
  let position = 0
  const push = (cardId, name, options) => {
    items.push(makeItem(cardId, name, position++, options))
  }
  // 13 needs review
  for (let index = 0; index < 13; index += 1) {
    push(`need-${index}`, `Testmon Need ${String(index + 1).padStart(2, '0')}`)
  }
  // 32 auto-approved; four further copies of Testmon Shared land in Set aside.
  for (let index = 0; index < 31; index += 1) {
    push(`auto-${index}`, `Testmon Auto ${String(index + 1).padStart(2, '0')}`, { auto: true })
  }
  const sharedCard = makeCard('shared', 'Testmon Shared', '900')
  const sharedMatch = [sharedCard]
  // Repeat copies are catches of the same card already in the scan.
  for (let index = 0; index < 5; index += 1) {
    push('shared', 'Testmon Shared', { auto: true, matches: sharedMatch })
  }
  // 8 already owned
  for (let index = 0; index < 8; index += 1) {
    push(`own-${index}`, `Testmon Owned ${String(index + 1).padStart(2, '0')}`, { auto: true })
  }
  // 3 failed
  for (let index = 0; index < 3; index += 1) {
    push(`fail-${index}`, `Testmon Failed ${index + 1}`, {
      status: 'failed', matches: [], hasImage: false, error: 'Synthetic recognition failure',
    })
  }
  return items
}

test('opens on Needs review with cards on the first screen and updates counts on add, dismiss and undo', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  const state = await installPhoneApi(page, {
    items: [
      makeItem('needa', 'Testmon Needy A', 0),
      makeItem('needb', 'Testmon Needy B', 1),
    ],
  })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  await expect(tab(page, 'Needs review')).toHaveAttribute('aria-selected', 'true')
  expect(await tabCount(page, 'Needs review')).toBe(2)
  expect(await tabCount(page, 'Auto-approved')).toBe(0)
  expect(await tabCount(page, 'Already own')).toBe(0)
  expect(await tabCount(page, 'Set aside')).toBe(0)
  expect(await tabCount(page, 'Failed')).toBe(0)

  const firstRow = row(page, 'Testmon Needy A')
  await expect(firstRow).toBeVisible()
  const firstBox = await firstRow.boundingBox()
  expect(firstBox.y).toBeGreaterThan(0)
  expect(firstBox.y + firstBox.height).toBeLessThan(844)
  await expect(page.getByRole('button', { name: 'Add Testmon Needy A', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: "Don't add Testmon Needy A" })).toBeVisible()
  await capture(page, '01-needs-review')

  // Row Add resolves the item; the group count updates, and Undo puts it back.
  await page.getByRole('button', { name: 'Add Testmon Needy A', exact: true }).click()
  await expect.poll(() => state.adds.length).toBe(1)
  expect(state.adds[0].body.review_group).toBe('needsReview')
  await expect.poll(() => tabCount(page, 'Needs review')).toBe(1)
  const bar = undoBar(page)
  await expect(bar).toContainText('Added 1 card')
  await expect(bar).toBeInViewport()
  const barBox = await bar.boundingBox()
  const addAllBox = await page.getByRole('button', { name: 'Review next' }).boundingBox()
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(addAllBox.y + 1)
  await capture(page, '03-undo-bar')
  await bar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens).toEqual([state.items[0].id])
  await expect.poll(() => tabCount(page, 'Needs review')).toBe(2)
  await expect(undoBar(page)).toHaveCount(0)
  await expect(row(page, 'Testmon Needy A')).toBeVisible()

  // Dismissing is instant and restorable.
  await page.getByRole('button', { name: "Don't add Testmon Needy B" }).click()
  await expect.poll(() => state.resolves.length).toBe(1)
  expect(state.resolves[0].body).toEqual({ card_id: null, review_group: 'needsReview' })
  await expect.poll(() => tabCount(page, 'Needs review')).toBe(1)
  await expect(undoBar(page)).toContainText('Dismissed 1 scan')
  await undoBar(page).getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => tabCount(page, 'Needs review')).toBe(2)
  await expect(row(page, 'Testmon Needy B')).toBeVisible()
})

test('Add all on Auto-approved shows its summary and can be undone from the finished summary', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  test.setTimeout(90_000)
  const state = await installPhoneApi(page, {
    items: [
      makeItem('auto1', 'Testmon Auto A', 0, { auto: true }),
      makeItem('auto2', 'Testmon Auto B', 1, { auto: true }),
      makeItem('auto3', 'Testmon Auto C', 2, { auto: true }),
    ],
  })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  await expect(tab(page, 'Auto-approved')).toHaveAttribute('aria-selected', 'true')
  expect(await tabCount(page, 'Auto-approved')).toBe(3)
  await expect(page.locator('#scan-auto-summary')).toHaveText(/^Will save NM · default finish · Sitting binder/)

  const grid = page.getByRole('tabpanel').locator('div.grid').first()
  const columns = await grid.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').filter(Boolean).length)
  expect(columns).toBe(4)
  const addAll = page.getByRole('button', { name: 'Add all 3' })
  await expect(addAll).toBeEnabled()
  await capture(page, '05-auto-approved')
  await addAll.click()
  await expect.poll(() => state.adds.length).toBe(3)
  expect(state.adds.every(entry => entry.body.review_group === 'autoApproved')).toBe(true)

  // The finished batch lands on the summary, with the undo bar above its buttons.
  await expect(page.getByRole('region', { name: 'Scan summary' })).toBeVisible()
  const bar = undoBar(page)
  await expect(bar).toBeInViewport()
  await expect(bar).toContainText('Added 3 cards')
  const back = page.getByRole('link', { name: 'Back to scans' })
  const backBox = await back.boundingBox()
  const barBox = await bar.boundingBox()
  expect(barBox.y + barBox.height).toBeLessThanOrEqual(backBox.y + 1)
  await capture(page, '08-finished')
  await bar.getByRole('button', { name: 'Undo' }).click()
  await expect.poll(() => state.reopens.length).toBe(3)
  await expect(page.getByRole('region', { name: 'Scan summary' })).toHaveCount(0)
  await expect.poll(() => tabCount(page, 'Auto-approved')).toBe(3)
})

test('set-aside rows have no inline Add: compare first, then add from the sheet', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  const state = await installPhoneApi(page, {
    items: [
      makeItem('repeat', 'Testmon Repeat', 0, { auto: true }),
      makeItem('repeat', 'Testmon Repeat', 1, { auto: true }),
    ],
  })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  await expect(tab(page, 'Set aside')).toBeVisible()
  expect(await tabCount(page, 'Auto-approved')).toBe(1)
  expect(await tabCount(page, 'Set aside')).toBe(1)
  await tab(page, 'Set aside').click()
  await expect(tab(page, 'Set aside')).toHaveAttribute('aria-selected', 'true')
  const setRow = row(page, 'Testmon Repeat')
  await expect(setRow).toBeVisible()
  await expect(setRow.getByText('Set aside', { exact: true })).toBeVisible()
  await expect(setRow.getByRole('button', { name: /^Add / })).toHaveCount(0)
  await capture(page, '10-set-aside')

  await setRow.getByRole('button', { name: /Compare and review Testmon Repeat/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
  await expect(sheet).toBeVisible()
  const addButton = sheet.getByRole('button', { name: 'Add 1 · NM · Normal' })
  await expect(addButton).toBeVisible()
  await addButton.click()
  await expect.poll(() => state.adds.length).toBe(1)
  expect(state.adds[0].body.review_group).toBe('setAside')
  // The walk moves on to the next unresolved photo; close it to reach the list.
  if (await sheet.count()) await sheet.getByRole('button', { name: 'Close' }).click()
  await expect(sheet).toHaveCount(0)
  await expect(undoBar(page)).toContainText('Added 1 card')
  await capture(page, '04-sheet-added-undo')
})

test('tapping a picture while comparing opens the full-screen zoom and returns to the sheet', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  await installPhoneApi(page, {
    items: [makeItem('zoom', 'Testmon Zoom', 0)],
  })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  await row(page, 'Testmon Zoom').getByRole('button', { name: /Compare and review Testmon Zoom/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
  await expect(sheet).toBeVisible()
  await capture(page, '02-compare')

  await sheet.getByRole('button', { name: 'Zoom Testmon Zoom' }).click()
  const zoom = page.getByRole('dialog', { name: /Zoom/ })
  await expect(zoom).toBeVisible()
  await capture(page, '02b-zoom')
  // The overlay takes focus on the next frame; Escape before that reaches the sheet.
  await expect(zoom).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(zoom).toHaveCount(0)
  await expect(sheet).toBeVisible()

  await sheet.getByRole('button', { name: /^Zoom / }).first().click()
  await expect(zoom).toBeVisible()
  await zoom.getByRole('button', { name: 'Close' }).click()
  await expect(zoom).toHaveCount(0)
  await expect(sheet).toBeVisible()
})

test('Add all stays blocked while grouping fails, with a Retry banner that recovers', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  const state = await installPhoneApi(page, {
    failDefaults: true,
    items: [
      makeItem('blocked1', 'Testmon Blocked A', 0, { auto: true }),
      makeItem('blocked2', 'Testmon Blocked B', 1, { auto: true }),
    ],
  })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  const alert = page.getByRole('alert').filter({ hasText: 'Add all is paused' })
  await expect(alert).toBeVisible({ timeout: 20_000 })
  const addAll = page.getByRole('button', { name: 'Add all 2' })
  await expect(addAll).toBeDisabled()
  await expect.poll(() => state.defaultsCalls).toBe(1)

  state.failDefaults = false
  await alert.getByRole('button', { name: 'Retry' }).click()
  await expect.poll(() => state.defaultsCalls).toBe(2)
  await expect(alert).toHaveCount(0)
  await expect(addAll).toBeEnabled()
})

test('a failed card photo upload shows a retryable banner and Retry clears it', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  const state = await installPhoneApi(page, {
    photoFailures: 1,
    items: [makeItem('upload', 'Testmon Upload', 0)],
  })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Add Testmon Upload', exact: true }).click()
  await expect.poll(() => state.adds.length).toBe(1)
  const alert = page.getByRole('alert').filter({ hasText: 'Could not save 1 card photo(s).' })
  await expect(alert).toBeVisible({ timeout: 20_000 })
  await expect(alert.getByRole('button', { name: 'Retry' })).toBeVisible()
  await alert.getByRole('button', { name: 'Retry' }).click()
  await expect(alert).toHaveCount(0)
  await expect.poll(() => state.photoPosts.length).toBeGreaterThanOrEqual(2)
})

test('select mode offers bulk edit and file into, and a bulk apply can be undone', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  test.setTimeout(90_000)
  const state = await installPhoneApi(page, {
    items: [
      makeItem('bulk1', 'Testmon Bulk A', 0),
      makeItem('bulk2', 'Testmon Bulk B', 1),
    ],
  })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  await page.getByRole('button', { name: 'Select', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Cancel' })).toBeVisible()
  await page.getByLabel('Select scan 1', { exact: true }).check()
  await page.getByLabel('Select scan 2', { exact: true }).check()
  await expect(page.getByText('2 selected', { exact: true })).toBeVisible()
  await capture(page, '15-select-mode')

  await page.getByRole('button', { name: 'Edit 2' }).click()
  const bulk = page.getByRole('dialog', { name: 'Bulk edit' })
  await expect(bulk).toBeVisible()
  await bulk.getByLabel('Condition', { exact: true }).selectOption('LP')
  await bulk.getByRole('button', { name: 'Apply to 2' }).click()
  const confirm = page.getByRole('dialog', { name: 'Apply values to selected scans' })
  await expect(confirm).toBeVisible()
  await expect(confirm).toContainText('2 selected scans')
  await confirm.getByRole('button', { name: 'Apply to 2' }).click()
  await expect(confirm).toHaveCount(0)
  await bulk.getByRole('button', { name: 'Done' }).click()
  await expect(bulk).toHaveCount(0)
  for (const name of ['Testmon Bulk A', 'Testmon Bulk B']) {
    await expect(row(page, name).getByText('LP · default', { exact: true })).toBeVisible()
  }
  await page.getByRole('button', { name: 'Undo last bulk apply' }).click()
  for (const name of ['Testmon Bulk A', 'Testmon Bulk B']) {
    await expect(row(page, name).getByText('NM · default', { exact: true })).toBeVisible()
  }

  await page.getByRole('button', { name: 'File into' }).click()
  const destSheet = page.getByRole('dialog', { name: 'Bulk edit' })
  await destSheet.getByLabel('File into').selectOption({ label: 'Trade binder' })
  await destSheet.getByRole('button', { name: 'Move 2' }).click()
  await destSheet.getByRole('button', { name: 'Done' }).click()
  await expect(row(page, 'Testmon Bulk A').getByText('Files into Trade binder')).toBeVisible()

  await page.getByRole('button', { name: 'Add 2 selected' }).click()
  await expect.poll(() => state.adds.length).toBe(2)
  expect(state.adds.every(entry => entry.body.review_group === 'needsReview')).toBe(true)
  expect(state.adds.every(entry => entry.body.binder_id === 9)).toBe(true)
})

test('the group tabs are an accessible keyboard tablist', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  await installPhoneApi(page, {
    ownedByCard: { 'own-0_en': 1 },
    items: [
      makeItem('tabneed', 'Testmon Tab Need', 0),
      makeItem('tabauto', 'Testmon Tab Auto', 1, { auto: true }),
      makeItem('own-0', 'Testmon Tab Owned', 2, { auto: true }),
      makeItem('tabfail', 'Testmon Tab Failed', 3, { status: 'failed', matches: [], error: 'Failed' }),
    ],
  })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  const tablist = page.getByRole('tablist', { name: 'Review groups' })
  await expect(tablist).toBeVisible()
  await expect(tablist.getByRole('tab')).toHaveCount(5)
  await expect(tab(page, 'Needs review')).toHaveAttribute('aria-selected', 'true')
  expect(await tabCount(page, 'Already own')).toBe(1)
  await tab(page, 'Needs review').focus()
  await page.keyboard.press('ArrowRight')
  await expect(tab(page, 'Auto-approved')).toHaveAttribute('aria-selected', 'true')
  expect(await tab(page, 'Auto-approved').evaluate(node => document.activeElement === node)).toBe(true)
  await page.keyboard.press('End')
  await expect(tab(page, 'Failed')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Home')
  await expect(tab(page, 'Needs review')).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('ArrowLeft')
  await expect(tab(page, 'Failed')).toHaveAttribute('aria-selected', 'true')
})

test('no horizontal overflow at 360px and 44px targets across the phone workspace', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  await installPhoneApi(page, {
    ownedByCard: { 'narrow-owned_en': 1 },
    items: [
      makeItem('narrow-need', 'Testmon Narrow Need', 0, {
        matches: [makeCard('narrow-need', 'Testmon Narrow Need', '001'), makeCard('narrow-alt', 'Testmon Narrow Alt', '002')],
      }),
      makeItem('narrow-auto', 'Testmon Narrow Auto', 1, { auto: true }),
      makeItem('narrow-owned', 'Testmon Narrow Owned', 2, { auto: true }),
      makeItem('narrow-fail', 'Testmon Narrow Failed', 3, { status: 'failed', matches: [], error: 'Failed' }),
    ],
  })
  await page.setViewportSize({ width: 360, height: 740 })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  for (const label of ['Needs review', 'Auto-approved', 'Already own', 'Set aside', 'Failed']) {
    await tab(page, label).click()
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    const mainFits = await page.getByRole('tabpanel').evaluate(node => node.scrollWidth <= node.clientWidth)
    expect(mainFits).toBe(true)
    const tabBoxes = await page.getByRole('tab').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()))
    for (const box of tabBoxes) {
      expect(box.x).toBeGreaterThanOrEqual(-1)
      expect(box.x + box.width).toBeLessThanOrEqual(361)
      expect(box.height).toBeGreaterThanOrEqual(44)
    }
  }
  await tab(page, 'Needs review').click()
  const addBox = await page.getByRole('button', { name: 'Add Testmon Narrow Need', exact: true }).boundingBox()
  const dismissBox = await page.getByRole('button', { name: "Don't add Testmon Narrow Need" }).boundingBox()
  expect(addBox.height).toBeGreaterThanOrEqual(44)
  expect(addBox.width).toBeGreaterThanOrEqual(44)
  expect(dismissBox.height).toBeGreaterThanOrEqual(44)
  expect(dismissBox.width).toBeGreaterThanOrEqual(44)
  await row(page, 'Testmon Narrow Need').getByRole('button', { name: /Compare and review/ }).click()
  const sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
  await expect(sheet).toBeVisible()
  const sheetFits = await sheet.evaluate(node => node.scrollWidth <= node.clientWidth)
  expect(sheetFits).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await sheet.getByRole('button', { name: 'Close' }).click()
})

test('a 60-card batch opens fast on Needs review and keeps every group reachable', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'phone workspace is the mobile layout')
  const items = sixtyCardBatch()
  const ownedByCard = {}
  for (const item of items) {
    const top = item.matches?.[0]
    if (top && top.name.startsWith('Testmon Owned')) ownedByCard[top.id] = 1
  }
  await installPhoneApi(page, { items, ownedByCard })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  await expect(tab(page, 'Needs review')).toHaveAttribute('aria-selected', 'true')
  expect(await tabCount(page, 'Needs review')).toBe(13)
  await expect.poll(() => tabCount(page, 'Auto-approved')).toBe(32)
  await expect.poll(() => tabCount(page, 'Already own')).toBe(8)
  await expect.poll(() => tabCount(page, 'Set aside')).toBe(4)
  expect(await tabCount(page, 'Failed')).toBe(3)

  // The first row is on screen without scrolling, and the bottom bar is pinned.
  const firstBox = await row(page, 'Testmon Need 01').boundingBox()
  expect(firstBox.y).toBeGreaterThan(0)
  expect(firstBox.y + firstBox.height).toBeLessThan(844)
  await expect(page.getByRole('button', { name: 'Review next' })).toBeInViewport()
  await capture(page, '01-needs-review-60')

  const measurements = {}
  for (const label of ['Needs review', 'Auto-approved', 'Already own', 'Set aside', 'Failed']) {
    await tab(page, label).click()
    await expect(tab(page, label)).toHaveAttribute('aria-selected', 'true')
    measurements[label] = await page.getByRole('tabpanel').evaluate(node => ({
      scrollHeight: node.scrollHeight,
      clientHeight: node.clientHeight,
    }))
    if (label === 'Auto-approved') {
      const columns = await page.getByRole('tabpanel').locator('div.grid').first().evaluate(node => (
        getComputedStyle(node).gridTemplateColumns.split(' ').filter(Boolean).length
      ))
      expect(columns).toBe(4)
      await capture(page, '05-auto-approved-60')
    }
    if (label === 'Already own') await capture(page, '08-owned-60')
    if (label === 'Failed') await capture(page, '11-failed-60')
  }
  console.log('SCAN_PHONE_60_SCROLL', JSON.stringify(measurements))
})

test('desktop keeps the original review layout', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'desktop', 'desktop layout check')
  await installPhoneApi(page, {
    items: [
      makeItem('deskauto', 'Testmon Desktop Auto', 0, { auto: true }),
      makeItem('deskneed', 'Testmon Desktop Need', 1),
    ],
  })
  await page.goto('/scans/701', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('tablist')).toHaveCount(0)
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible({ timeout: 20_000 })
  await expect(auto.getByRole('button', { name: 'Add all 1' })).toBeEnabled()
  await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
  const needRow = page.locator('article').filter({ hasText: 'Testmon Desktop Need' })
  await expect(needRow.getByRole('button', { name: 'Compare with your photo' }).first()).toBeVisible()
  await capture(page, '30-desktop-review')
})
