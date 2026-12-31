// The scan review page's groups (docs/FORK_LIVE_CAPTURE_PLAN.md, phases 2-4):
// Auto-approved with "Add all", the "Both agree" badge, Needs review, and the
// select-mode helpers (quick selections, move to list, add selected).
//
// The job mirrors a real Dev sitting (2026-12-04, job 377): four cards, three
// where the scanner and CollectorVision named the same printing, and the
// Gumshoos the scanner misread (it took "No. 0735" for the number), where the
// camera named another card. Plus one still recognising and one that failed.
import { expect, test } from '@playwright/test'
import {
  compareQuickAdd, dismissRow, isPhone, openFirstCompare, openPhoneMenu, openPhoneTab,
  openSummaryViaMenu, phoneDiscardMenuItem, phoneTabCount,
  expandSummaryGroups,
} from './fixtures/phoneReview.js'

const USER = { id: 1, username: 'admin', role: 'admin', is_active: true, must_change_password: false }

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

// Generated placeholder card art for the mocked card images (demo only).
const artSvg = id => {
  const palettes = [
    ['#ffcb05', '#3b4cca'], ['#7c3aed', '#c4b5fd'], ['#0f766e', '#5eead4'],
    ['#9f1239', '#fda4af'], ['#b45309', '#fde68a'], ['#1d4ed8', '#93c5fd'],
  ]
  const seed = [...String(id)].reduce((sum, ch) => sum + ch.charCodeAt(0), 0)
  const [base, accent] = palettes[seed % palettes.length]
  return `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="140" viewBox="0 0 100 140"><rect width="100" height="140" fill="${base}"/><rect x="10" y="10" width="80" height="120" rx="8" fill="${accent}" opacity="0.35"/><circle cx="50" cy="62" r="24" fill="${accent}" opacity="0.8"/><rect x="22" y="104" width="56" height="8" rx="4" fill="#ffffff" opacity="0.75"/></svg>`
}

const card = (id, name, set, number, series = 'me') => ({
  id: `${id}_en`,
  tcg_card_id: id,
  name,
  set,
  number,
  lang: 'en',
  image: `https://assets.tcgdex.net/en/${series}/${id.split('-')[0]}/${number}/low.webp`,
})

const agreed = (cardId, score) => ({ agrees: true, cardId, cvScore: score, reason: 'agree' })

function sitting() {
  return [
    {
      id: 1530, position: 0, status: 'done', resolved: false, has_image: true,
      recognized: { name: 'Pawmot', number: '039', language: 'en', _agreement: agreed('me06-039_en', 0.8836) },
      matches: [card('me06-039', 'Pawmot', 'Delta Reign', '039')],
    },
    {
      id: 1531, position: 1, status: 'done', resolved: false, has_image: true,
      recognized: { name: 'Vikavolt', number: '026', language: 'en', _agreement: agreed('me05-026_en', 0.8768) },
      matches: [card('me05-026', 'Vikavolt', 'Pitch Black', '026')],
    },
    {
      id: 1532, position: 2, status: 'done', resolved: false, has_image: true,
      recognized: {
        name: 'Gumshoos', number: '0735/197', language: 'en',
        _agreement: { agrees: false, cardId: 'sv03-177_en', cvScore: 0.777, reason: 'different-card' },
      },
      matches: [
        card('sm1-110', 'Gumshoos GX', 'Sun & Moon', '110', 'sm'),
        { ...card('sv03-177', 'Gumshoos', 'Obsidian Flames', '177', 'sv'), _source: 'cv' },
      ],
    },
    {
      id: 1533, position: 3, status: 'done', resolved: false, has_image: true,
      recognized: { name: 'Cranidos', number: '044', language: 'en', _agreement: agreed('me05-044_en', 0.9044) },
      matches: [card('me05-044', 'Cranidos', 'Pitch Black', '044')],
    },
    { id: 1534, position: 4, status: 'processing', resolved: false, has_image: true, recognized: null, matches: null },
    { id: 1535, position: 5, status: 'failed', resolved: false, has_image: true, error: 'The scanner could not read this card.', matches: null },
  ]
}

async function installSitting(page, {
  debug = false, wishes = [], photoUpload = null, photoFetch = null, owned = null, adjust = value => value,
} = {}) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'scan-review-groups-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  const items = adjust(sitting())
  const evidence = { adds: [], resolves: [], dismissReasons: [], events: [], adding: false, photoPosts: [], jobsRequests: 0, reviewedRequests: 0, deleteRequests: 0 }
  const photoAttempts = new Map()
  const photoFetches = new Map()
  let deleted = false
  const allResolved = () => items.length > 0 && items.every(item => item.resolved)
  const job = () => ({
    id: 377, total: items.length,
    processed: items.filter(item => ['done', 'failed'].includes(item.status)).length,
    pending: items.filter(item => item.status === 'pending').length,
    processing: items.filter(item => item.status === 'processing').length,
    retrying: items.filter(item => item.status === 'retrying').length,
    failed: items.filter(item => item.status === 'failed').length,
    active: items.filter(item => ['pending', 'processing', 'retrying'].includes(item.status)).length,
    attention: items.filter(item => !item.resolved && ['done', 'failed'].includes(item.status)).length,
    failed_attention: items.filter(item => !item.resolved && item.status === 'failed').length,
    expires_at: '2030-01-01T00:00:00Z',
    reviewed_at: allResolved() ? '2026-12-29T10:00:00' : null,
    binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' }, items,
  })
  await page.route('https://assets.tcgdex.net/**', route => {
    const path = new URL(route.request().url()).pathname
    return route.fulfill({ body: artSvg(path), contentType: 'image/svg+xml' })
  })
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return route.fulfill({ json: { multi_user: true, locked: false } })
    if (path === '/api/auth/me') return route.fulfill({ json: USER })
    if (path === '/api/settings/') return route.fulfill({ json: { language: 'en', currency: 'EUR', exchange_rate: 1, price_primary: 'trend', price_display: '["trend"]', debug_mode: debug ? 'true' : 'false' } })
    if (path === '/api/settings/exchange-rate') return route.fulfill({ json: { rate: 1 } })
    if (path === '/api/settings/tcgdex-filter-languages') return route.fulfill({ json: { languages: [{ code: 'en', name: 'English' }] } })
    if (path === '/api/binders/') {
      return route.fulfill({ json: [
        { id: 4, name: 'Sitting binder', binder_type: 'collection' },
        { id: 9, name: 'Trade binder', binder_type: 'collection' },
        { id: 11, name: 'Wish list', binder_type: 'wishlist' },
      ] })
    }
    if (path === '/api/cards/recognize/jobs') {
      const reviewed = new URL(request.url()).searchParams.get('reviewed') === 'true'
      if (reviewed) {
        evidence.reviewedRequests += 1
        return route.fulfill({ json: { jobs: !deleted && allResolved() ? [{ ...job(), items: undefined }] : [] } })
      }
      evidence.jobsRequests += 1
      return route.fulfill({ json: { jobs: deleted ? [] : [job()] } })
    }
    if (path === '/api/cards/collection-defaults' && request.method() === 'POST') {
      const ids = request.postDataJSON()?.card_ids || []
      const results = {}
      for (const id of ids) {
        if (owned && owned[id]) results[id] = { quantity_owned: owned[id] }
      }
      return route.fulfill({ json: { results, missing: [] } })
    }
    if (path === '/api/cards/recognize/jobs/377' && request.method() === 'DELETE') {
      evidence.deleteRequests += 1
      deleted = true
      return route.fulfill({ json: { ok: true } })
    }
    if (path === '/api/cards/recognize/jobs/377') {
      return route.fulfill(deleted ? { status: 404, json: { detail: 'Not found' } } : { json: job() })
    }
    const ownImage = path.match(/\/api\/cards\/recognize\/jobs\/377\/items\/(\d+)\/image$/)
    if (ownImage) {
      const itemId = Number(ownImage[1])
      if (evidence.adding) {
        evidence.events.push(`photo ${itemId}`)
        const attempt = (photoFetches.get(itemId) || 0) + 1
        photoFetches.set(itemId, attempt)
        if (photoFetch?.failFirst?.has(itemId) && attempt === 1) {
          return route.fulfill({ status: 500, json: { detail: 'Photo fetch failed' } })
        }
        if (photoFetch?.absent?.has(itemId)) {
          return route.fulfill({ status: 404, json: { detail: 'Scan photo not found.' } })
        }
      }
      return route.fulfill({ body: pixel, contentType: 'image/png' })
    }
    if (/\/api\/cards\/recognize\/jobs\/377\/items\/\d+\/candidates\/\d+\/image$/.test(path)) {
      return route.fulfill({ body: pixel, contentType: 'image/png' })
    }
    const add = path.match(/\/api\/cards\/recognize\/jobs\/377\/items\/(\d+)\/resolve-and-add$/)
    if (add && request.method() === 'POST') {
      const body = request.postDataJSON()
      evidence.adds.push({ item: Number(add[1]), body })
      evidence.events.push(`add ${add[1]}`)
      const item = items.find(entry => entry.id === Number(add[1]))
      item.resolved = true
      item.has_image = false
      item.can_reopen = true
      // The server freezes what the capture became with the add.
      item.confirmedCardId = body.card_id
      item.reviewOutcome = {
        result: 'added', group: body.review_group, cardId: body.card_id,
        name: item.matches[0]?.name, set: item.matches[0]?.set, number: item.matches[0]?.number,
        quantity: 1, condition: body.condition, variant: body.variant, duplicateOf: null, ownedBefore: false,
      }
      const collectionItem = {
        id: 900 + item.id, card_id: body.card_id, quantity: 1,
        condition: body.condition, variant: body.variant, lang: 'en',
      }
      if (photoUpload) collectionItem.card = { id: body.card_id }
      return route.fulfill({ json: {
        item,
        collection_item: collectionItem,
        binder_allocation: null,
      } })
    }
    const collectionPhoto = path.match(/^\/api\/collection\/(\d+)\/photo$/)
    if (collectionPhoto && request.method() === 'POST' && photoUpload) {
      const itemId = Number(collectionPhoto[1]) - 900
      const attempt = (photoAttempts.get(itemId) || 0) + 1
      photoAttempts.set(itemId, attempt)
      const post = { itemId, attempt, done: false, release: null }
      evidence.photoPosts.push(post)
      if (photoUpload.failFirst?.has(itemId) && attempt === 1) {
        post.done = true
        return route.fulfill({ status: 500, json: { detail: 'Photo upload failed' } })
      }
      if (photoUpload.hold) {
        await new Promise(resolve => {
          post.release = () => { post.done = true; resolve() }
        })
      }
      post.done = true
      evidence.events.push(`photo-done ${itemId}`)
      return route.fulfill({ json: { has_scan_photo: true } })
    }
    const resolve = path.match(/\/api\/cards\/recognize\/jobs\/377\/items\/(\d+)\/resolve$/)
    if (resolve && request.method() === 'POST') {
      evidence.resolves.push({ item: Number(resolve[1]), body: request.postDataJSON() })
      const item = items.find(entry => entry.id === Number(resolve[1]))
      item.resolved = true
      item.can_reopen = true
      item.reviewOutcome = {
        result: 'dismissed', group: request.postDataJSON().review_group || 'reviewed', cardId: null,
        name: item.matches?.[0]?.name, set: item.matches?.[0]?.set, number: item.matches?.[0]?.number,
        quantity: 0, condition: null, variant: null, duplicateOf: null, ownedBefore: null,
        dismissReason: request.postDataJSON().dismiss_reason || null,
      }
      return route.fulfill({ json: item })
    }
    const dismissReason = path.match(/\/api\/cards\/recognize\/jobs\/377\/items\/(\d+)\/dismiss-reason$/)
    if (dismissReason && request.method() === 'POST') {
      const body = request.postDataJSON()
      evidence.dismissReasons.push({ item: Number(dismissReason[1]), body })
      const item = items.find(entry => entry.id === Number(dismissReason[1]))
      item.reviewOutcome = { ...(item.reviewOutcome || {}), dismissReason: body.dismiss_reason }
      return route.fulfill({ json: item })
    }
    const catalogue = path.match(/^\/api\/cards\/([^/]+_en)$/)
    if (catalogue) return route.fulfill({ json: { id: catalogue[1], lang: 'en', variants_normal: true } })
    if (path === '/api/wishlist/binder-wishes') return route.fulfill({ json: wishes })
    if (path === '/api/wishlist/') return route.fulfill({ json: [] })
    if (path === '/api/sync/status') return route.fulfill({ json: { is_running: false, is_price_sync_running: false } })
    // The search page behind the review lists sets; it needs a list.
    if (path === '/api/sets/') return route.fulfill({ json: [] })
    return route.fulfill({ json: {} })
  })
  return evidence
}

test('agreed scans wait in Auto-approved and are added on one tap', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page)
  await page.goto('/scans/377')
  if (isPhone(testInfo)) {
    expect(await phoneTabCount(page, 'Needs review')).toBe(1)
    expect(await phoneTabCount(page, 'Auto-approved')).toBe(3)
    expect(await phoneTabCount(page, 'Failed')).toBe(2)
    await openPhoneTab(page, testInfo, 'Failed')
    await expect(page.getByRole('heading', { name: 'Still recognising (1)' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Failed or no match (1)' })).toBeVisible()
    await openPhoneTab(page, testInfo, 'Auto-approved')
  }
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  if (!isPhone(testInfo)) {
    await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Still recognising (1)' })).toBeVisible()
    await expect(page.getByRole('heading', { name: 'Failed or no match (1)' })).toBeVisible()
  }
  await page.screenshot({ path: testInfo.outputPath(`groups-${testInfo.project.name}.png`), fullPage: false })

  // "Not this one" moves a card to Needs review, where it shows the badge.
  await auto.getByRole('button', { name: 'Not this one: Pawmot' }).click()
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Needs review')
  await expect(page.getByRole('heading', { name: 'Needs review (2)' })).toBeVisible()
  await expect(page.locator('article').filter({ hasText: 'Pawmot' }).getByText('Both agree')).toBeVisible()
  await expect(page.locator('article').filter({ hasText: 'Gumshoos' }).getByText('Both agree')).toHaveCount(0)

  await openPhoneTab(page, testInfo, 'Auto-approved')
  evidence.adding = true
  await page.getByRole('button', { name: 'Add all 2' }).click()
  await expect.poll(() => evidence.adds.length).toBe(2)
  expect(evidence.adds.map(add => [add.item, add.body.card_id, add.body.confirmed_card_id])).toEqual([
    [1531, 'me05-026_en', 'me05-026'],
    [1533, 'me05-044_en', 'me05-044'],
  ])
  expect(evidence.adds.every(add => !('binder_id' in add.body)), 'the job\'s own list unless moved').toBe(true)
  // The reviewed summary keeps the group the reviewer saw.
  expect(evidence.adds.map(add => add.body.review_group)).toEqual(['autoApproved', 'autoApproved'])
})

test('select mode picks a group or a set, moves cards to a list and adds them after asking', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page)
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Select', exact: true, pressed: false }).click()
  await page.getByRole('button', { name: 'Auto-approved', exact: true }).click()
  await expect(page.getByText('3 selected', { exact: true })).toBeVisible()
  await page.getByRole('combobox', { name: 'One set…' }).selectOption({ label: 'Pitch Black (2)' })
  await expect(page.getByText('2 selected', { exact: true })).toBeVisible()

  if (isPhone(testInfo)) {
    await page.getByRole('button', { name: 'File into', exact: true }).click()
    const bulk = page.getByRole('dialog', { name: 'Bulk edit' })
    await expect(bulk).toBeVisible()
    await bulk.getByLabel('File into').selectOption({ label: 'Trade binder' })
    await expect(bulk.getByLabel('File into').locator('option', { hasText: 'Wish list' })).toHaveCount(0)
    await bulk.getByRole('button', { name: 'Move 2' }).click()
    await bulk.getByRole('button', { name: 'Done' }).click()
    await expect(bulk).toHaveCount(0)
  } else {
    await page.getByLabel('File into').selectOption({ label: 'Trade binder' })
    await expect(page.getByLabel('File into').locator('option', { hasText: 'Wish list' })).toHaveCount(0)
    await page.getByRole('button', { name: 'Move 2' }).click()
  }
  await expect(page.getByText('Files into Trade binder')).toHaveCount(2)
  await page.screenshot({ path: testInfo.outputPath(`select-${testInfo.project.name}.png`), fullPage: false })

  await page.getByRole('button', { name: 'Add 2 selected' }).click()
  await expect.poll(() => evidence.adds.length).toBe(2)
  expect(evidence.adds.map(add => add.body.binder_id)).toEqual([9, 9])
})

test('with Debug Mode on, a dismissal says why through the undo bar', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { debug: true })
  await page.goto('/scans/377')
  const gumshoos = page.locator('article').filter({ hasText: 'Gumshoos' })
  await dismissRow(page, testInfo, gumshoos, 'Gumshoos')
  await expect.poll(() => evidence.resolves.length).toBe(1)
  expect(evidence.resolves[0]).toEqual({ item: 1532, body: { card_id: null, review_group: 'needsReview' } })
  await page.getByLabel('Why? (Debug Mode: kept with the scan corpus)').selectOption('bad_photo')
  await expect.poll(() => evidence.dismissReasons.length).toBe(1)
  expect(evidence.dismissReasons[0]).toEqual({ item: 1532, body: { dismiss_reason: 'bad_photo' } })
})

test('without Debug Mode, no reason is asked or sent', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page)
  await page.goto('/scans/377')
  await dismissRow(page, testInfo, page.locator('article').filter({ hasText: 'Gumshoos' }), 'Gumshoos')
  await expect.poll(() => evidence.resolves.length).toBe(1)
  expect(evidence.resolves[0].body).toEqual({ card_id: null, review_group: 'needsReview' })
  await expect(page.getByLabel('Why? (Debug Mode: kept with the scan corpus)')).toHaveCount(0)
})

test('in select mode, a press on a box can slide over other scans to select them all', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  await installSitting(page)
  await page.goto('/scans/377')
  if (isPhone(testInfo)) {
    // On the phone each group is its own tab; the 3-up Auto-approved grid is
    // the group with three selectable boxes.
    await openPhoneTab(page, testInfo, 'Auto-approved')
    await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
    await page.getByRole('button', { name: 'Select', exact: true, pressed: false }).click()
    const box = position => page.getByLabel(`Select scan ${position}`, { exact: true })
    await page.waitForLoadState('networkidle')
    const centre = async position => {
      const rect = await box(position).boundingBox()
      return [rect.x + rect.width / 2, rect.y + rect.height / 2]
    }
    await page.mouse.move(...await centre(1))
    await page.mouse.down()
    await page.mouse.move(...await centre(2), { steps: 6 })
    await page.mouse.move(...await centre(4), { steps: 6 })
    await page.mouse.up()
    await expect(page.getByText('3 selected', { exact: true })).toBeVisible()
    await expect(box(1)).toBeChecked()
    await expect(box(2)).toBeChecked()
    await expect(box(4)).toBeChecked()
    await box(4).click()
    await expect(page.getByText('2 selected', { exact: true })).toBeVisible()
    return
  }
  await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Select', exact: true, pressed: false }).click()
  const box = position => page.getByLabel(`Select scan ${position}`, { exact: true })
  // Candidate images load and grow the rows: measure each box right before
  // the pointer goes there, once the page has settled.
  await page.waitForLoadState('networkidle')
  const centre = async position => {
    const rect = await box(position).boundingBox()
    return [rect.x + rect.width / 2, rect.y + rect.height / 2]
  }
  // Start with the first scan at the top of the sheet, as a reviewer would.
  await page.locator('article[data-scan-item-id="1532"]').evaluate(element => element.scrollIntoView({ block: 'start' }))
  await page.mouse.move(...await centre(3))
  await page.mouse.down()
  await page.mouse.move(...await centre(5), { steps: 6 })
  await expect(box(5)).toBeChecked()
  // The next box is below the sheet's visible area now (the selection bar
  // opened above the list): holding near the bottom edge scrolls to it.
  const sheet = await page.locator('[role="dialog"] > div.overflow-y-auto').boundingBox()
  const [x] = await centre(5)
  await page.mouse.move(x, sheet.y + sheet.height - 20, { steps: 6 })
  await expect.poll(async () => {
    const rect = await box(6).boundingBox()
    return rect.y + rect.height < sheet.y + sheet.height - 60
  }, { timeout: 10_000 }).toBe(true)
  await page.mouse.move(...await centre(6), { steps: 4 })
  await page.mouse.up()
  await expect(page.getByText('3 selected', { exact: true })).toBeVisible()
  await expect(box(3)).toBeChecked()
  await expect(box(5)).toBeChecked()
  await expect(box(6)).toBeChecked()
  // An ordinary tap still toggles one box.
  await box(6).click()
  await expect(page.getByText('2 selected', { exact: true })).toBeVisible()
})

test('a photo is fetched after its card is added, not before', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { photoUpload: {} })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await auto.getByRole('button', { name: 'Not this one: Pawmot' }).click()
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()

  evidence.adding = true
  await page.getByRole('button', { name: 'Add all 2' }).click()
  await expect.poll(() => evidence.adds.length).toBe(2)
  await expect.poll(() => evidence.events.filter(event => event.startsWith('photo ')).length).toBe(2)
  const events = evidence.events
  expect(events.indexOf('photo 1531')).toBeGreaterThan(events.indexOf('add 1531'))
  expect(events.indexOf('photo 1533')).toBeGreaterThan(events.indexOf('add 1533'))
  expect(events.findIndex(event => event.startsWith('photo '))).toBeGreaterThan(events.indexOf('add 1531'))
})

test('a failed scan photo fetch reaches the upload retry', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, {
    photoUpload: {},
    photoFetch: { failFirst: new Set([1531]) },
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await auto.getByRole('button', { name: 'Not this one: Pawmot' }).click()

  evidence.adding = true
  await page.getByRole('button', { name: 'Add all 2' }).click()
  await expect.poll(() => evidence.adds.length).toBe(2)
  const failed = page.getByRole('alert').filter({ hasText: 'Could not save 1 card photo(s).' })
  await expect(failed).toBeVisible()
  await expect.poll(() => evidence.photoPosts.map(post => post.itemId)).toEqual([1533])
  // A photo that cannot be saved must not keep the scan from being discarded.
  if (isPhone(testInfo)) {
    await openPhoneMenu(page, testInfo)
    await expect(phoneDiscardMenuItem(page)).toBeEnabled()
    await page.keyboard.press('Escape')
  } else {
    await expect(page.getByRole('button', { name: 'Discard scan job' })).toBeEnabled()
  }

  await failed.getByRole('button', { name: 'Retry' }).click()
  await expect(failed).toHaveCount(0)
  await expect.poll(() => evidence.photoPosts.map(post => post.itemId).sort()).toEqual([1531, 1533])
})

test('a missing scan photo does not show an upload failure', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, {
    photoUpload: {},
    photoFetch: { absent: new Set([1531]) },
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await auto.getByRole('button', { name: 'Not this one: Pawmot' }).click()

  evidence.adding = true
  await page.getByRole('button', { name: 'Add all 2' }).click()
  await expect.poll(() => evidence.adds.length).toBe(2)
  await expect.poll(() => evidence.photoPosts.map(post => post.itemId)).toEqual([1533])
  await expect(page.getByRole('alert').filter({ hasText: 'Could not save' })).toHaveCount(0)
  await expect(page.getByText(/Saving \d+ card photo\(s\)/)).toHaveCount(0)
})

test('an unowned best match with an owned second candidate does not show its count', async ({ page }) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, {
    owned: { 'sv03-177_en': 2 },
    adjust: items => items.map(item => (item.id === 1532
      ? { ...item, matches: [
          card('sm1-110', 'Gumshoos GX', 'Sun & Moon', '110', 'sm'),
          card('sv03-177', 'Gumshoos', 'Obsidian Flames', '177', 'sv'),
        ] }
      : item)),
  })
  await page.goto('/scans/377')
  const gumshoos = page.locator('article[data-scan-item-id="1532"]')
  await expect(gumshoos).toBeVisible({ timeout: 20_000 })
  await expect(gumshoos.getByText('2 owned')).toHaveCount(0)
  await expect(gumshoos.getByText(/owned/i)).toHaveCount(0)
  expect(evidence.adds).toHaveLength(0)
})

test('an allowed extra copy of a non-agreed card can be held back from Needs review', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  await installSitting(page, { owned: { 'sm1-110_en': 1 } })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Already own')
  const ownedSection = page.locator('section[aria-labelledby="scan-owned-heading"]')
  await expect(ownedSection.getByRole('heading', { name: 'Already own (1)' })).toBeVisible({ timeout: 20_000 })
  if (isPhone(testInfo)) {
    await ownedSection.locator('article').filter({ hasText: 'Gumshoos' }).getByRole('button', { name: 'Allow extra copy' }).click()
  } else {
    const ownedRow = ownedSection.locator('div.space-y-1').filter({ hasText: 'Gumshoos' })
    await ownedRow.getByRole('button', { name: 'Allow extra copy' }).click()
  }
  await openPhoneTab(page, testInfo, 'Needs review')
  await expect(page.getByRole('heading', { name: 'Already own (1)' })).toHaveCount(0)
  await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
  const gumshoos = page.locator('article[data-scan-item-id="1532"]')
  if (isPhone(testInfo)) {
    await gumshoos.getByRole('button', { name: /^Compare and review / }).click()
    const sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
    await sheet.getByRole('button', { name: 'Hold back' }).click()
    await expect(sheet).toHaveCount(0)
    await openPhoneTab(page, testInfo, 'Already own')
  } else {
    await gumshoos.getByRole('button', { name: 'Hold back' }).click()
  }
  await expect(ownedSection.getByRole('heading', { name: 'Already own (1)' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toHaveCount(0)
})

test('wanted cards are offered once, on leaving the review', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const wish = (id, slot, item) => ({ id, page: 1, slot, binder_id: 4, binder_name: 'Sitting binder', card_id: null, dex_id: 6, name: 'Example', matches: [{ binder_card_id: null, collection_item_id: item }] })
  await installSitting(page, { wishes: [wish('w1', 2, 900 + 1530), wish('w2', 3, 900 + 1533)] })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await page.getByRole('button', { name: 'Add all 3' }).click({ timeout: 20_000 })
  if (isPhone(testInfo)) {
    await expect.poll(() => phoneTabCount(page, 'Auto-approved')).toBe(0)
  } else {
    await expect(auto).toHaveCount(0)
  }
  // Other scans are still open, so nothing interrupts the review yet.
  const ask = page.getByRole('dialog', { name: 'You got cards you wanted' })
  await expect(ask).toHaveCount(0)
  await page.evaluate(() => { history.pushState({}, '', '/scans'); dispatchEvent(new PopStateEvent('popstate')) })
  await expect(ask).toContainText('2 of your new cards are wanted.')
  await expect(ask.getByRole('checkbox', { name: /Pawmot.*Page 1 · Slot 2/ })).toBeChecked()
  await expect(ask.getByRole('checkbox', { name: /Cranidos.*Page 1 · Slot 3/ })).toBeChecked()
})

test('Add all finishes while its photo uploads are still pending', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { photoUpload: { hold: true } })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await auto.getByRole('button', { name: 'Not this one: Pawmot' }).click()
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()

  evidence.adding = true
  await page.getByRole('button', { name: 'Add all 2' }).click()
  await expect.poll(() => evidence.adds.length).toBe(2)
  // The add flow is complete and both uploads are still held open.
  await expect(page.getByText('Added 2 cards to your collection.')).toBeVisible()
  await expect(page.getByText('Saving 2 card photo(s)…')).toBeVisible()
  await expect(page.getByText(/Adding \d+ of 2/)).toHaveCount(0)
  await expect.poll(() => evidence.photoPosts.length).toBe(2)
  expect(evidence.photoPosts.every(post => !post.done)).toBe(true)
  // Discarding would delete the stored photos still being saved.
  if (isPhone(testInfo)) {
    await openPhoneMenu(page, testInfo)
    const discardItem = phoneDiscardMenuItem(page)
    await expect(discardItem).toBeDisabled()
    await expect(discardItem).toHaveAttribute('title', 'Wait for card photos to save before discarding this scan.')
    await page.keyboard.press('Escape')
  } else {
    const discardButton = page.getByRole('button', { name: 'Discard scan job' })
    await expect(discardButton).toBeDisabled()
    await expect(discardButton).toHaveAttribute('title', 'Wait for card photos to save before discarding this scan.')
  }

  for (const post of evidence.photoPosts) post.release()
  await expect.poll(() => evidence.photoPosts.every(post => post.done)).toBe(true)
  await expect(page.getByText(/Saving \d+ card photo\(s\)…/)).toHaveCount(0)
  if (isPhone(testInfo)) {
    await openPhoneMenu(page, testInfo)
    await expect(phoneDiscardMenuItem(page)).toBeEnabled()
    await page.keyboard.press('Escape')
  } else {
    await expect(page.getByRole('button', { name: 'Discard scan job' })).toBeEnabled()
  }
  expect(evidence.events.indexOf('add 1533')).toBeLessThan(evidence.events.indexOf('photo-done 1531'))
})

test('a failed background photo upload offers a retry without blocking review', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { photoUpload: { failFirst: new Set([1531]) } })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await auto.getByRole('button', { name: 'Not this one: Pawmot' }).click()
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()

  evidence.adding = true
  await page.getByRole('button', { name: 'Add all 2' }).click()
  await expect.poll(() => evidence.adds.length).toBe(2)
  const failed = page.getByRole('alert').filter({ hasText: 'Could not save 1 card photo(s).' })
  await expect(failed).toBeVisible()
  await expect(failed.getByRole('button', { name: 'Retry' })).toBeVisible()
  expect(evidence.photoPosts.filter(post => post.itemId === 1531)).toHaveLength(1)

  await failed.getByRole('button', { name: 'Retry' }).click()
  await expect.poll(() => evidence.photoPosts.filter(post => post.itemId === 1531)).toHaveLength(2)
  await expect(failed).toHaveCount(0)
  await openPhoneTab(page, testInfo, 'Needs review')
  await expect(page.getByRole('heading', { name: 'Needs review (2)' })).toBeVisible()
})

test('an owned card can be let into Auto-approved by Allow extra copy or the switch', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { owned: { 'me06-039_en': 2 } })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  const ownedSection = page.locator('section[aria-labelledby="scan-owned-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible({ timeout: 20_000 })
  await openPhoneTab(page, testInfo, 'Already own')
  await expect(ownedSection.getByRole('heading', { name: 'Already own (1)' })).toBeVisible()
  await ownedSection.scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath(`owned-held-${testInfo.project.name}.png`) })

  // One tap on the owned card's own "Allow extra copy" moves it into Auto-approved.
  const ownedPawmotRow = isPhone(testInfo)
    ? ownedSection.locator('article').filter({ hasText: 'Pawmot' })
    : ownedSection.locator('div.space-y-1').filter({ hasText: 'Pawmot' })
  await ownedPawmotRow.getByRole('button', { name: 'Allow extra copy' }).click()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible()
  await expect(ownedSection).toHaveCount(0)
  await expect(auto.getByText('Own ×2')).toBeVisible()
  // It can be held back again from Auto-approved.
  if (isPhone(testInfo)) {
    await auto.locator('article').filter({ hasText: 'Pawmot' }).getByRole('button', { name: /^Compare and review / }).click()
    const sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
    await sheet.getByRole('button', { name: 'Hold back' }).click()
    await expect(sheet).toHaveCount(0)
  } else {
    await auto.getByRole('button', { name: 'Hold back: Pawmot' }).click()
  }
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Already own')
  await expect(ownedSection.getByRole('heading', { name: 'Already own (1)' })).toBeVisible()

  // "Not this one" still wins: an allowed extra moves to Needs review and can
  // be held back there too.
  await ownedPawmotRow.getByRole('button', { name: 'Allow extra copy' }).click()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible()
  await auto.getByRole('button', { name: 'Not this one: Pawmot' }).click()
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Needs review')
  await expect(page.getByRole('heading', { name: 'Needs review (2)' })).toBeVisible()
  const pawmotRow = page.locator('article[data-scan-item-id="1530"]')
  if (isPhone(testInfo)) {
    await pawmotRow.getByRole('button', { name: /^Compare and review / }).click()
    const sheet = page.getByRole('dialog', { name: 'Compare with your photo' })
    await sheet.getByRole('button', { name: 'Hold back' }).click()
    await expect(sheet).toHaveCount(0)
  } else {
    await pawmotRow.getByRole('button', { name: 'Hold back' }).click()
  }
  await openPhoneTab(page, testInfo, 'Already own')
  await expect(ownedSection.getByRole('heading', { name: 'Already own (1)' })).toBeVisible()
  if (isPhone(testInfo)) {
    expect(await phoneTabCount(page, 'Needs review')).toBe(1)
  } else {
    await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
  }

  // The switch is for this scan only: a fresh load comes back with the owned card held.
  await page.reload()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible({ timeout: 20_000 })
  await openPhoneTab(page, testInfo, 'Already own')
  await expect(ownedSection.getByRole('heading', { name: 'Already own (1)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const includeOwned = isPhone(testInfo)
    ? page.getByRole('checkbox', { name: /Include cards I already own in Auto-approved/ })
    : page.getByRole('button', { name: 'Include cards I already own in Auto-approved' })
  if (isPhone(testInfo)) await expect(includeOwned).not.toBeChecked()
  else await expect(includeOwned).toHaveAttribute('aria-pressed', 'false')
  if (isPhone(testInfo)) await includeOwned.check()
  else await includeOwned.click()
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible()
  await expect(ownedSection).toHaveCount(0)
  await expect(auto.getByText('Own ×2')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath(`owned-included-${testInfo.project.name}.png`) })

  evidence.adding = true
  await page.getByRole('button', { name: 'Add all 3' }).click()
  await expect.poll(() => evidence.adds.length).toBe(3)
  expect(evidence.adds.map(add => add.item)).toEqual([1530, 1531, 1533])
  expect(evidence.adds.map(add => add.body.review_group)).toEqual(['autoApproved', 'autoApproved', 'autoApproved'])
})

test('Add all waits for ownership while it loads and never runs on empty data', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  await installSitting(page, { owned: { 'me06-039_en': 2 } })
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  await page.route('**/api/cards/collection-defaults', async route => {
    calls += 1
    await gate
    const ids = route.request().postDataJSON()?.card_ids || []
    const results = {}
    for (const id of ids) if (id === 'me06-039_en') results[id] = { quantity_owned: 2 }
    return route.fulfill({ json: { results, missing: [] } })
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => calls).toBeGreaterThan(0)
  await expect(page.getByRole('button', { name: 'Add all 3' })).toBeDisabled()
  release()
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Already own')
  await expect(page.locator('section[aria-labelledby="scan-owned-heading"]').getByRole('heading', { name: 'Already own (1)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('button', { name: 'Add all 2' })).toBeEnabled()
})

test('failed ownership disables Add all, explains why, and Retry recovers', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  await installSitting(page, { owned: { 'me06-039_en': 2 } })
  let calls = 0
  await page.route('**/api/cards/collection-defaults', async route => {
    calls += 1
    if (calls === 1) return route.fulfill({ status: 500, json: { detail: 'Ownership failed' } })
    const ids = route.request().postDataJSON()?.card_ids || []
    const results = {}
    for (const id of ids) if (id === 'me06-039_en') results[id] = { quantity_owned: 2 }
    return route.fulfill({ json: { results, missing: [] } })
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: 'Add all 3' })).toBeDisabled()
  const alert = page.getByRole('alert').filter({ hasText: 'Add all is paused' })
  await expect(alert).toBeVisible()
  await alert.getByRole('button', { name: 'Retry' }).click()
  await expect.poll(() => calls).toBe(2)
  await expect(auto.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Already own')
  await expect(page.locator('section[aria-labelledby="scan-owned-heading"]').getByRole('heading', { name: 'Already own (1)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(alert).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add all 2' })).toBeEnabled()
})

test('ownership refreshes after resolving a card when candidate ids stay the same', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const candidate = () => card('me06-039', 'Pawmot', 'Delta Reign', '039')
  const evidence = await installSitting(page, {
    adjust: () => [
      {
        id: 1601, position: 0, status: 'done', resolved: false, has_image: true,
        recognized: { name: 'Pawmot', number: '039', language: 'en', _agreement: agreed('me06-039_en', 0.9) },
        matches: [candidate()],
      },
      {
        id: 1602, position: 1, status: 'done', resolved: false, has_image: true,
        recognized: { name: 'Pawmot', number: '039', language: 'en' },
        matches: [candidate()],
      },
    ],
  })
  let defaultCalls = 0
  await page.route('**/api/cards/collection-defaults', async route => {
    defaultCalls += 1
    const ids = route.request().postDataJSON()?.card_ids || []
    const results = {}
    if (evidence.resolves.length > 0) {
      for (const id of ids) if (id === 'me06-039_en') results[id] = { quantity_owned: 1 }
    }
    return route.fulfill({ json: { results, missing: [] } })
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await expect(auto.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: 'Add all 1' })).toBeEnabled()
  const callsBefore = defaultCalls
  const item1602 = page.locator('article[data-scan-item-id="1602"]')
  await openPhoneTab(page, testInfo, 'Set aside')
  await dismissRow(page, testInfo, item1602, 'Pawmot')
  await expect.poll(() => evidence.resolves.length).toBe(1)
  // Both items shared the same candidate id, so the ownership query key did
  // not change; an explicit refresh still moves the remaining card to owned.
  await openPhoneTab(page, testInfo, 'Already own')
  await expect(page.locator('section[aria-labelledby="scan-owned-heading"]').getByRole('heading', { name: 'Already own (1)' })).toBeVisible()
  if (isPhone(testInfo)) {
    await expect.poll(() => phoneTabCount(page, 'Auto-approved')).toBe(0)
  } else {
    await expect(auto).toHaveCount(0)
  }
  await expect.poll(() => defaultCalls).toBeGreaterThan(callsBefore)
})

test('creating a card manually sends review_group', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  await installSitting(page, {
    adjust: items => items.map(item => item.id === 1535
      ? { ...item, recognized: { name: 'Mystery', number: '001', language: 'en', set_code: 'NEWSET' } }
      : item),
  })
  let customBody = null
  await page.route('**/api/cards/recognize/jobs/377/items/1535/create-custom', async route => {
    customBody = route.request().postDataJSON()
    return route.fulfill({ json: {
      card: { id: 'newset-001_en', name: 'Mystery', set: 'New Set', number: '001', lang: 'en' },
      collection_item: {
        id: 999, card_id: 'newset-001_en', quantity: 1, condition: 'NM', variant: 'Normal',
        lang: 'en', has_scan_photo: false, card: { id: 'newset-001_en' },
      },
    } })
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Failed')
  const failed = page.locator('article[data-scan-item-id="1535"]')
  if (isPhone(testInfo)) {
    await failed.getByRole('button', { name: 'Fix Mystery' }).click({ timeout: 20_000 })
    await page.getByRole('dialog', { name: 'Fix failed scan' }).getByRole('button', { name: 'Add card manually' }).click()
  } else {
    await failed.getByRole('button', { name: 'Add card manually' }).click({ timeout: 20_000 })
  }
  const dialog = page.getByRole('dialog', { name: 'Add this card manually' })
  await dialog.getByLabel(/^Name/).fill('Mystery')
  await dialog.getByLabel('Card number').fill('001')
  await dialog.getByLabel('Select or enter a set').selectOption('__custom__')
  await dialog.getByLabel(/^Set ID/).fill('newset')
  await dialog.getByRole('button', { name: 'Create card & add' }).click()
  await expect.poll(() => customBody).not.toBeNull()
  expect(customBody).toMatchObject({ name: 'Mystery', number: '001', set_id: 'newset', review_group: 'failed' })
  await expect(dialog).toHaveCount(0)
})

test('finishing by dismissing the last card stays on its summary and refreshes both lists', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, {
    adjust: () => [{
      id: 1601, position: 0, status: 'done', resolved: false, has_image: true,
      recognized: { name: 'Solo', number: '001', language: 'en' },
      matches: [card('me06-039', 'Solo', 'Delta Ring', '001')],
    }],
  })
  await page.goto('/scans/377')
  const row = page.locator('article[data-scan-item-id="1601"]')
  await expect(row).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => evidence.reviewedRequests).toBeGreaterThan(0)
  const reviewedBefore = evidence.reviewedRequests
  const jobsBefore = evidence.jobsRequests
  await dismissRow(page, testInfo, row, 'Solo')
  await expect(page.getByRole('region', { name: 'Scan summary' })).toBeVisible({ timeout: 20_000 })
  await expect(page).toHaveURL(/\/scans\/377$/)
  await expect.poll(() => evidence.reviewedRequests).toBeGreaterThan(reviewedBefore)
  await expect.poll(() => evidence.jobsRequests).toBeGreaterThan(jobsBefore)

  const reviewedAfterFinish = evidence.reviewedRequests
  if (isPhone(testInfo)) {
    await openPhoneMenu(page, testInfo)
    await phoneDiscardMenuItem(page).click()
  } else {
    await page.getByRole('button', { name: 'Discard scan job' }).click()
  }
  const discard = page.getByRole('dialog').filter({ hasText: 'Discard this entire scan job' })
  await discard.getByRole('button', { name: 'Discard scan job' }).click()
  await expect(page).toHaveURL(/\/scans$/)
  await expect.poll(() => evidence.reviewedRequests).toBeGreaterThan(reviewedAfterFinish)
})

test('finishing by adding from the form stays on the summary and sends review_group', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, {
    photoUpload: {},
    adjust: () => [{
      id: 1601, position: 0, status: 'done', resolved: false, has_image: true,
      recognized: { name: 'Solo', number: '001', language: 'en' },
      matches: [card('me06-039', 'Solo', 'Delta Ring', '001')],
    }],
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Needs review')
  const compare = await openFirstCompare(page, testInfo)
  if (isPhone(testInfo)) {
    await compareQuickAdd(compare, testInfo).click()
  } else {
    await compare.getByRole('button', { name: 'Accept match' }).click()
    const addDialog = page.getByRole('dialog', { name: 'Add to collection' })
    await addDialog.getByRole('button', { name: 'Add to collection' }).click()
  }
  await expect.poll(() => evidence.adds.length).toBe(1)
  expect(evidence.adds[0].body.review_group).toBe('needsReview')
  await expect.poll(() => evidence.photoPosts.map(post => post.itemId)).toEqual([1601])
  await expect(page.getByRole('region', { name: 'Scan summary' })).toBeVisible({ timeout: 20_000 })
  await expect(page).toHaveURL(/\/scans\/377$/)
  await expandSummaryGroups(page, testInfo)
  const captured = page.getByRole('region', { name: 'Scan summary' }).getByRole('listitem')
  await expect(captured).toHaveCount(1)
  await expect(captured).toContainText('Added')
  await expect(captured).not.toContainText('Not added')
  await expect(compare).toHaveCount(0)
  if (!isPhone(testInfo)) await expect(page.getByRole('dialog', { name: 'Add to collection' })).toHaveCount(0)
})

test('Add all finishing keeps pending photo uploads, offers wanted cards and stays on the summary', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const wish = { id: 'w1', page: 1, slot: 2, binder_id: 4, binder_name: 'Sitting binder', card_id: null, dex_id: 6, name: 'Example', matches: [{ binder_card_id: null, collection_item_id: 900 + 1530 }] }
  const evidence = await installSitting(page, {
    wishes: [wish],
    photoUpload: { hold: true },
    adjust: () => [{
      id: 1530, position: 0, status: 'done', resolved: false, has_image: true,
      recognized: { name: 'Pawmot', number: '039', language: 'en', _agreement: agreed('me06-039_en', 0.8836) },
      matches: [card('me06-039', 'Pawmot', 'Delta Reign', '039')],
    }],
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  const auto = page.locator('section[aria-labelledby="scan-auto-heading"]')
  await page.getByRole('button', { name: 'Add all 1' }).click({ timeout: 20_000 })
  await expect.poll(() => evidence.adds.length).toBe(1)
  await expect(page.getByRole('region', { name: 'Scan summary' })).toBeVisible({ timeout: 20_000 })
  await expect(page).toHaveURL(/\/scans\/377$/)
  await expect(page.getByText('Saving 1 card photo(s)…')).toBeVisible()
  await expect(page.getByRole('dialog', { name: 'Put it in your binder?' })).toBeVisible()
  await expect.poll(() => evidence.photoPosts.length).toBe(1)
  expect(evidence.photoPosts[0].done).toBe(false)
  evidence.photoPosts[0].release()
  await expect.poll(() => evidence.photoPosts[0].done).toBe(true)
  await expect(page.getByText(/Saving \d+ card photo\(s\)…/)).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Scan summary' })).toBeVisible()
})

const chosenFinish = () => [{
  id: 1601, position: 0, status: 'done', resolved: false, has_image: true,
  captureDefaults: { variant: 'Holo', condition: 'LP' },
  recognized: { name: 'Solo', number: '001', language: 'en' },
  matches: [card('me06-039', 'Solo', 'Delta Ring', '001')],
}]

test('quick add names and files the finish and condition chosen for the scan', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { adjust: chosenFinish })
  await page.goto('/scans/377')
  const compare = await openFirstCompare(page, testInfo)
  // The catalogue's default for this card is Normal.
  const quickAdd = compareQuickAdd(compare, testInfo)
  if (isPhone(testInfo)) {
    await expect(quickAdd).toHaveAccessibleName('Add 1 · LP · Holo')
  } else {
    await expect(quickAdd).toHaveAccessibleName('Add as LP · Holo')
  }
  await expect(quickAdd).toHaveAttribute('title', /condition and finish shown/)
  await quickAdd.click()
  await expect.poll(() => evidence.adds.length).toBe(1)
  expect(evidence.adds[0].body).toMatchObject({ variant: 'Holo', condition: 'LP' })
})

test('the add form starts on the chosen finish and condition, and files what it shows', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { adjust: chosenFinish })
  await page.goto('/scans/377')
  const compare = await openFirstCompare(page, testInfo)
  let form = compare
  if (!isPhone(testInfo)) {
    await compare.getByRole('button', { name: 'Accept match' }).click()
    form = page.getByRole('dialog', { name: 'Add to collection' })
  }
  const finish = form.locator('select').filter({ has: page.locator('option[value="Reverse Holo"]') })
  const condition = form.locator('select').filter({ has: page.locator('option[value="LP"]') })
  await expect(finish).toHaveValue('Holo')
  await expect(condition).toHaveValue('LP')
  await finish.selectOption('Reverse Holo')
  if (isPhone(testInfo)) {
    await form.getByRole('button', { name: 'Add 1 · LP · Reverse Holo' }).click()
  } else {
    await form.getByRole('button', { name: 'Add to collection' }).click()
  }
  await expect.poll(() => evidence.adds.length).toBe(1)
  expect(evidence.adds[0].body).toMatchObject({ variant: 'Reverse Holo', condition: 'LP' })
})
