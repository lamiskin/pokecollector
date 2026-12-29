// The scan review page's "Set aside (n)" group (docs/FORK_LIVE_CAPTURE_PLAN.md,
// Live scan set-aside rules): a scan worth over the collector's amount, or by
// one of their artists, waits in its own group, even when the scanner and the
// camera agree (2026-12-06): "Add all" never adds it.
//
// Uses the sitting from scan-review-groups.spec.js. The rules are the
// collector's, kept on the server (GET /api/live-scan/setup), or this browser's
// copy without it (utils/liveScanSetup.js); the prices and artists come from
// POST /api/live-scan/card-facts, which only Live scan servers answer.
import { expect, test } from '@playwright/test'
import { isPhone, openPhoneTab, phoneTabCount } from './fixtures/phoneReview.js'

const USER = { id: 1, username: 'admin', role: 'admin', is_active: true, must_change_password: false }
const SETUP_KEY = 'live-scan-setup-v1'
const RULES = { setAside: { minValue: 20, artists: ['Mitsuhiro Arita'] } }

const pixel = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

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

// Prices in EUR (price_trend) and artists, for the top matches of the sitting.
const FACTS = {
  'me06-039_en': { id: 'me06-039_en', lang: 'en', name: 'Pawmot', artist: 'Ken Sugimori', price_trend: 40, playable_fingerprint: 'fp-pawmot-1', dex_ids: [922] },
  'me06-040_en': { id: 'me06-040_en', lang: 'en', name: 'Pawmot', artist: 'Ken Sugimori', price_trend: 5, playable_fingerprint: 'fp-pawmot-2', dex_ids: [922] },
  'me06-041_en': { id: 'me06-041_en', lang: 'en', name: 'Pawmot', artist: 'Ken Sugimori', price_trend: 5, playable_fingerprint: 'fp-pawmot-3', dex_ids: [922] },
  'me05-026_en': { id: 'me05-026_en', lang: 'en', name: 'Vikavolt', artist: 'Mitsuhiro Arita', price_trend: 10, playable_fingerprint: 'fp-vikavolt', dex_ids: [738] },
  'sm1-110_en': { id: 'sm1-110_en', lang: 'en', name: 'Gumshoos GX', artist: 'Mitsuhiro Arita', price_trend: 25, playable_fingerprint: 'fp-gumshoos', dex_ids: [735] },
  'me05-044_en': { id: 'me05-044_en', lang: 'en', name: 'Cranidos', artist: 'Ken Sugimori', price_trend: 3, playable_fingerprint: 'fp-cranidos', dex_ids: [408] },
}

async function installSitting(page, { setup = null, serverSetup = null, factsStatus = 200, adjust = items => items } = {}) {
  await page.addInitScript(([user, key, stored]) => {
    localStorage.setItem('token', 'scan-review-set-aside-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
    if (stored) localStorage.setItem(key, JSON.stringify(stored))
  }, [USER, SETUP_KEY, setup])
  const items = adjust(sitting())
  const evidence = { facts: [], adds: [], setupSaves: [] }
  const job = () => ({
    id: 377, total: items.length, processed: items.length - 1, pending: 0, processing: 1, retrying: 0,
    failed: 1, active: 1, attention: items.filter(item => !item.resolved).length,
    expires_at: '2030-01-01T00:00:00Z', binder: { id: 4, name: 'Sitting binder', binder_type: 'collection' }, items,
  })
  await page.route('https://assets.tcgdex.net/**', route => route.fulfill({ body: pixel, contentType: 'image/png' }))
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return route.fulfill({ json: { multi_user: true, locked: false } })
    if (path === '/api/auth/me') return route.fulfill({ json: USER })
    if (path === '/api/settings/') return route.fulfill({ json: { language: 'en', currency: 'EUR', exchange_rate: 1, price_primary: 'trend', price_display: '["trend"]', debug_mode: 'false' } })
    if (path === '/api/settings/exchange-rate') return route.fulfill({ json: { rate: 1 } })
    if (path === '/api/settings/tcgdex-filter-languages') return route.fulfill({ json: { languages: [{ code: 'en', name: 'English' }] } })
    if (path === '/api/binders/') {
      return route.fulfill({ json: [{ id: 4, name: 'Sitting binder', binder_type: 'collection' }] })
    }
    if (path === '/api/live-scan/status') return route.fulfill({ json: { live_scan: true, identity_languages: ['en'] } })
    if (path === '/api/live-scan/setup') {
      if (request.method() === 'PUT') {
        evidence.setupSaves.push(request.postDataJSON().setup)
        return route.fulfill({ json: { setup: request.postDataJSON().setup } })
      }
      return route.fulfill({ json: { setup: serverSetup } })
    }
    if (path === '/api/live-scan/card-facts' && request.method() === 'POST') {
      const body = request.postDataJSON()
      evidence.facts.push(body)
      if (factsStatus !== 200) return route.fulfill({ status: factsStatus, json: { detail: 'Not found' } })
      const facts = Object.fromEntries((body.card_ids || []).filter(id => FACTS[id]).map(id => [id, FACTS[id]]))
      return route.fulfill({ json: { facts } })
    }
    if (path === '/api/cards/recognize/jobs') return route.fulfill({ json: { jobs: [job()] } })
    if (path === '/api/cards/recognize/jobs/377') return route.fulfill({ json: job() })
    if (/\/api\/cards\/recognize\/jobs\/377\/items\/\d+\/(image|candidates\/\d+\/image)$/.test(path)) {
      return route.fulfill({ body: pixel, contentType: 'image/png' })
    }
    const add = path.match(/\/api\/cards\/recognize\/jobs\/377\/items\/(\d+)\/resolve-and-add$/)
    if (add && request.method() === 'POST') {
      evidence.adds.push({ item: Number(add[1]), body: request.postDataJSON() })
      return route.fulfill({ json: { item: items.find(entry => entry.id === Number(add[1])) } })
    }
    const catalogue = path.match(/^\/api\/cards\/([^/]+_en)$/)
    if (catalogue) return route.fulfill({ json: { id: catalogue[1], lang: 'en', variants_normal: true } })
    if (path === '/api/sync/status') return route.fulfill({ json: { is_running: false, is_price_sync_running: false } })
    if (path === '/api/sets/') return route.fulfill({ json: [] })
    return route.fulfill({ json: {} })
  })
  return evidence
}

const setAsideSection = page => page.locator('section[aria-labelledby="scan-set-aside-heading"]')

test('scans worth over the amount, or by a chosen artist, are set aside with their reasons', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { setup: RULES })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Set aside')
  const section = setAsideSection(page)
  await expect(section.getByRole('heading', { name: 'Set aside (3)' })).toBeVisible({ timeout: 20_000 })
  await expect(section.locator('article').filter({ hasText: 'Gumshoos' })).toBeVisible()
  // Pawmot (worth €40) and Vikavolt (by the artist) leave Auto-approved though both agree.
  await expect(section.locator('article').filter({ hasText: 'Pawmot' })).toBeVisible()
  await expect(section.locator('article').filter({ hasText: 'Vikavolt' })).toBeVisible()
  await expect(section.getByText('Set aside', { exact: true })).toHaveCount(3)
  await expect(section.getByText(/Over €20/).first()).toBeVisible()
  await expect(section.getByText(/Mitsuhiro Arita/).first()).toBeVisible()

  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Add all 1/ })).toBeEnabled()
  if (isPhone(testInfo)) {
    expect(await phoneTabCount(page, 'Needs review')).toBe(0)
  } else {
    await expect(page.getByRole('heading', { name: 'Needs review' })).toHaveCount(0)
  }
  await page.screenshot({ path: testInfo.outputPath(`set-aside-${testInfo.project.name}.png`), fullPage: false })

  // One request, for the sitting's top matches only, sorted.
  expect(evidence.facts).toHaveLength(1)
  expect(evidence.facts[0].card_ids).toEqual(['me05-026_en', 'me05-044_en', 'me06-039_en', 'sm1-110_en'])
  expect(evidence.adds).toHaveLength(0)
  // This browser's rules, saved before the server kept them, are uploaded once.
  expect(evidence.setupSaves.map(setup => setup.setAside)).toEqual([RULES.setAside])
})

test('rules saved on another device (the phone) apply on this one', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { serverSetup: RULES })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Set aside')
  await expect(setAsideSection(page).getByRole('heading', { name: 'Set aside (3)' })).toBeVisible({ timeout: 20_000 })
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  expect(evidence.setupSaves).toHaveLength(0)
})

test('with the rules off there is no set-aside group and no card-facts request', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page)
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await openPhoneTab(page, testInfo, 'Needs review')
  await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
  if (isPhone(testInfo)) {
    expect(await phoneTabCount(page, 'Set aside')).toBe(0)
  } else {
    await expect(page.getByRole('heading', { name: /^Set aside/ })).toHaveCount(0)
  }
  expect(evidence.setupSaves).toHaveLength(0)
  if (!isPhone(testInfo)) {
    await expect(page.locator('section[aria-labelledby="scan-set-aside-heading"]')).toHaveCount(0)
  }
  expect(evidence.facts).toHaveLength(0)
})

test('when card-facts is not offered, the page works without the group', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { setup: RULES, factsStatus: 404 })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Needs review')
  await expect(page.locator('article').filter({ hasText: 'Gumshoos' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  if (isPhone(testInfo)) {
    expect(await phoneTabCount(page, 'Needs review')).toBe(1)
    expect(await phoneTabCount(page, 'Set aside')).toBe(0)
  } else {
    await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
    await expect(page.locator('section[aria-labelledby="scan-set-aside-heading"]')).toHaveCount(0)
  }
  await expect.poll(() => evidence.facts.length).toBe(1)
  await expect(page.getByRole('button', { name: 'Add all 3' })).toBeEnabled()
  await expect(page.getByRole('alert').filter({ hasText: 'Add all is paused' })).toHaveCount(0)
})

test('when card-facts fails, Add all waits with a retryable message', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  await installSitting(page, { setup: RULES })
  let fail = true
  let calls = 0
  await page.route('**/api/live-scan/card-facts', async route => {
    calls += 1
    if (fail) return route.fulfill({ status: 500, json: { detail: 'Card facts failed' } })
    const body = route.request().postDataJSON()
    const facts = Object.fromEntries((body.card_ids || []).filter(id => FACTS[id]).map(id => [id, FACTS[id]]))
    return route.fulfill({ json: { facts } })
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: 'Add all 3' })).toBeDisabled()
  const alert = page.getByRole('alert').filter({ hasText: 'Add all is paused' })
  await expect(alert).toBeVisible()
  await expect.poll(() => calls).toBe(1)
  fail = false
  await alert.getByRole('button', { name: 'Retry' }).click()
  await expect.poll(() => calls).toBe(2)
  await openPhoneTab(page, testInfo, 'Set aside')
  await expect(setAsideSection(page).getByRole('heading', { name: 'Set aside (3)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  await expect(alert).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add all 1' })).toBeEnabled()
})

test('a value rule waits for a missing exchange rate and Retry refetches it', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  await installSitting(page, { setup: RULES })
  let rateCalls = 0
  let failRate = true
  await page.route('**/api/settings/', route => route.fulfill({ json: {
    language: 'en', currency: 'USD', exchange_rate: 1,
    price_primary: 'trend', price_display: '["trend"]', debug_mode: 'false',
  } }))
  await page.route('**/api/settings/exchange-rate**', route => {
    rateCalls += 1
    if (failRate) return route.fulfill({ status: 500, json: { detail: 'Rate unavailable' } })
    return route.fulfill({ json: { rate: 1.1 } })
  })
  await page.goto('/scans/377')
  // Artist rules do not need a rate: Vikavolt and Gumshoos are set aside,
  // while Pawmot's value rule waits until the USD rate is available.
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: 'Add all 2' })).toBeDisabled()
  const alert = page.getByRole('alert').filter({ hasText: 'Add all is paused' })
  await expect(alert).toBeVisible()
  await expect.poll(() => rateCalls).toBeGreaterThan(0)
  const callsBefore = rateCalls
  failRate = false
  await alert.getByRole('button', { name: 'Retry' }).click()
  await expect.poll(() => rateCalls).toBeGreaterThan(callsBefore)
  await openPhoneTab(page, testInfo, 'Set aside')
  await expect(setAsideSection(page).getByRole('heading', { name: 'Set aside (3)' })).toBeVisible()
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  await expect(alert).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add all 1' })).toBeEnabled()
})

test('card facts are fetched for more than 200 distinct cards in bounded chunks', async ({ page }) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, {
    setup: RULES,
    adjust: () => Array.from({ length: 205 }, (_, index) => ({
      id: 2000 + index, position: index, status: 'processing', resolved: false, has_image: false,
      recognized: { name: `Batch ${index}`, number: String(index), language: 'en' },
      matches: [card(`batch-${String(index).padStart(3, '0')}`, 'Batch Set', String(index))],
    })),
  })
  await page.goto('/scans/377')
  await expect.poll(() => evidence.facts.length, { timeout: 30_000 }).toBe(2)
  const sizes = evidence.facts.map(body => body.card_ids.length)
  expect(sizes.every(size => size <= 200)).toBe(true)
  expect(sizes.reduce((sum, size) => sum + size, 0)).toBe(205)
  expect(new Set(evidence.facts.flatMap(body => body.card_ids)).size).toBe(205)
})

test('a Live scan duplicate of a card already in the queue is set aside, even with the rules off', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  // Cranidos was captured while the same card was already waiting in the queue.
  const evidence = await installSitting(page, {
    adjust: items => items.map(item => (item.id === 1533 ? { ...item, captureDefaults: { duplicateOf: 'queue' } } : item)),
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Set aside')
  const section = setAsideSection(page)
  await expect(section.getByRole('heading', { name: 'Set aside (1)' })).toBeVisible({ timeout: 20_000 })
  await expect(section.locator('article').filter({ hasText: 'Cranidos' })).toBeVisible()
  await expect(section.getByText('Duplicate', { exact: true })).toBeVisible()
  await expect(section.getByText(/already in its tray or your scan queue/)).toBeVisible()
  await expect(section.getByText(/set-aside rules/)).toHaveCount(0)
  // Pawmot and Vikavolt still agree and are added by "Add all"; Cranidos is not.
  await section.scrollIntoViewIfNeeded()
  await section.screenshot({ path: testInfo.outputPath(`duplicate-${testInfo.project.name}.png`) })
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Add all 2/ })).toBeEnabled()
  // Rules off: no card-facts request is needed for a duplicate.
  expect(evidence.facts).toHaveLength(0)
  expect(evidence.adds).toHaveLength(0)
})

test('an unflagged second copy in the same scan is set aside, not added by Add all', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  // Vikavolt is a second Pawmot the camera did not flag.
  const evidence = await installSitting(page, {
    adjust: items => {
      const first = items.find(item => item.id === 1530)
      return items.map(item => (item.id === 1531 ? { ...item, recognized: first.recognized, matches: first.matches } : item))
    },
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Set aside')
  const section = setAsideSection(page)
  await expect(section.getByRole('heading', { name: 'Set aside (1)' })).toBeVisible({ timeout: 20_000 })
  await expect(section.locator('article').filter({ hasText: 'Pawmot' })).toHaveCount(1)
  await expect(section.getByText('Duplicate', { exact: true })).toBeVisible()
  await expect(section.getByText(/already in this scan/)).toBeVisible()
  await expect(section.getByText(/already in its tray/)).toHaveCount(0)
  await section.screenshot({ path: testInfo.outputPath(`repeat-${testInfo.project.name}.png`) })
  // Pawmot's first copy and Cranidos.
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await page.getByRole('button', { name: /Add all 2/ }).click()
  await expect.poll(() => evidence.adds.length).toBe(2)
  await openPhoneTab(page, testInfo, 'Set aside')
  await expect(section.locator('article').filter({ hasText: 'Pawmot' })).toHaveCount(1)
})

test('species level sets aside two other printings and blocks Add all while their facts fail', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const printings = [
    ['me06-039', 'Pawmot', 'Delta Reign', '039'],
    ['me06-040', 'Pawmot', 'Delta Reign', '040'],
    ['me06-041', 'Pawmot', 'Pitch Black', '026'],
  ]
  const evidence = await installSitting(page, {
    setup: { duplicates: 'species' },
    adjust: () => printings.map(([id, name, set, number], position) => ({
      id: 2100 + position, position, status: 'done', resolved: false, has_image: true,
      recognized: { name, number, language: 'en', _agreement: agreed(`${id}_en`, 0.9) },
      matches: [card(id, name, set, number)],
    })),
  })
  let fail = true
  await page.route('**/api/live-scan/card-facts', async route => {
    if (fail) return route.fulfill({ status: 500, json: { detail: 'Card facts failed' } })
    return route.fallback()
  })
  await page.goto('/scans/377')
  const alert = page.getByRole('alert').filter({ hasText: 'Add all is paused' })
  await expect(alert).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('button', { name: /Add all/ })).toBeDisabled()
  fail = false
  await alert.getByRole('button', { name: 'Retry' }).click()
  await openPhoneTab(page, testInfo, 'Set aside')
  const section = setAsideSection(page)
  await expect(section.getByRole('heading', { name: 'Set aside (2)' })).toBeVisible()
  await expect(section.getByText('Same Pokémon', { exact: true })).toHaveCount(2)
  await expect(section.getByText(/same Pokémon is already in this scan/)).toBeVisible()
  await expect(section.getByText(/already in its tray/)).toHaveCount(0)
  await section.screenshot({ path: testInfo.outputPath(`species-${testInfo.project.name}.png`) })
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Add all 1/ })).toBeEnabled()
  await expect.poll(() => evidence.facts.length).toBe(1)
  expect(evidence.facts[0].card_ids).toEqual(['me06-039_en', 'me06-040_en', 'me06-041_en'])
  await page.getByRole('button', { name: /Add all 1/ }).click()
  await expect.poll(() => evidence.adds.length).toBe(1)
  expect(evidence.adds[0].item).toBe(2100)
  await openPhoneTab(page, testInfo, 'Set aside')
  await expect(section.locator('article')).toHaveCount(2)
})

test('off leaves an exact repeat in Auto-approved and asks for no facts', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, {
    setup: { duplicates: 'off' },
    adjust: items => {
      const first = items.find(item => item.id === 1530)
      return items.map(item => (item.id === 1531 ? { ...item, recognized: first.recognized, matches: first.matches } : item))
    },
  })
  await page.goto('/scans/377')
  await openPhoneTab(page, testInfo, 'Auto-approved')
  await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  if (isPhone(testInfo)) {
    expect(await phoneTabCount(page, 'Needs review')).toBe(1)
    expect(await phoneTabCount(page, 'Set aside')).toBe(0)
  } else {
    await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
    await expect(page.locator('section[aria-labelledby="scan-set-aside-heading"]')).toHaveCount(0)
  }
  await expect(page.getByRole('button', { name: /Add all 3/ })).toBeEnabled()
  expect(evidence.facts).toHaveLength(0)
})
