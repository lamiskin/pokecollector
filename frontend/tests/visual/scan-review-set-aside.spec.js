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
  'me06-039_en': { id: 'me06-039_en', lang: 'en', name: 'Pawmot', artist: 'Ken Sugimori', price_trend: 40 },
  'me05-026_en': { id: 'me05-026_en', lang: 'en', name: 'Vikavolt', artist: 'Mitsuhiro Arita', price_trend: 10 },
  'sm1-110_en': { id: 'sm1-110_en', lang: 'en', name: 'Gumshoos GX', artist: 'Mitsuhiro Arita', price_trend: 25 },
  'me05-044_en': { id: 'me05-044_en', lang: 'en', name: 'Cranidos', artist: 'Ken Sugimori', price_trend: 3 },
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
  const section = setAsideSection(page)
  await expect(section.getByRole('heading', { name: 'Set aside (3)' })).toBeVisible({ timeout: 20_000 })
  await expect(section.locator('article').filter({ hasText: 'Gumshoos' })).toBeVisible()
  // Pawmot (worth €40) and Vikavolt (by the artist) leave Auto-approved though both agree.
  await expect(section.locator('article').filter({ hasText: 'Pawmot' })).toBeVisible()
  await expect(section.locator('article').filter({ hasText: 'Vikavolt' })).toBeVisible()
  await expect(section.getByText('Set aside', { exact: true })).toHaveCount(3)
  await expect(section.getByText(/Over €20/).first()).toBeVisible()
  await expect(section.getByText(/Mitsuhiro Arita/).first()).toBeVisible()

  await expect(page.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Add all 1/ })).toBeEnabled()
  await expect(page.getByRole('heading', { name: 'Needs review' })).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath(`set-aside-${testInfo.project.name}.png`), fullPage: false })

  // One request, for the sitting's top matches only, sorted.
  expect(evidence.facts).toHaveLength(1)
  expect(evidence.facts[0].card_ids).toEqual(['me05-026_en', 'me05-044_en', 'me06-039_en', 'sm1-110_en'])
  expect(evidence.adds).toHaveLength(0)
  // This browser's rules, saved before the server kept them, are uploaded once.
  expect(evidence.setupSaves.map(setup => setup.setAside)).toEqual([RULES.setAside])
})

test('rules saved on another device (the phone) apply on this one', async ({ page }) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { serverSetup: RULES })
  await page.goto('/scans/377')
  await expect(setAsideSection(page).getByRole('heading', { name: 'Set aside (3)' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('heading', { name: 'Auto-approved (1)' })).toBeVisible()
  expect(evidence.setupSaves).toHaveLength(0)
})

test('with the rules off there is no set-aside group and no card-facts request', async ({ page }) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page)
  await page.goto('/scans/377')
  await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
  await expect(page.getByRole('heading', { name: /^Set aside/ })).toHaveCount(0)
  expect(evidence.setupSaves).toHaveLength(0)
  await expect(page.locator('section[aria-labelledby="scan-set-aside-heading"]')).toHaveCount(0)
  expect(evidence.facts).toHaveLength(0)
})

test('when card-facts is not offered, the page works without the group', async ({ page }) => {
  test.setTimeout(90_000)
  const evidence = await installSitting(page, { setup: RULES, factsStatus: 404 })
  await page.goto('/scans/377')
  await expect(page.getByRole('heading', { name: 'Auto-approved (3)' })).toBeVisible({ timeout: 20_000 })
  await expect(page.getByRole('heading', { name: 'Needs review (1)' })).toBeVisible()
  await expect(page.locator('section[aria-labelledby="scan-set-aside-heading"]')).toHaveCount(0)
  await expect(page.locator('article').filter({ hasText: 'Gumshoos' })).toBeVisible()
  await expect.poll(() => evidence.facts.length).toBe(1)
})

test('a Live scan duplicate of a card already in the queue is set aside, even with the rules off', async ({ page }, testInfo) => {
  test.setTimeout(90_000)
  // Cranidos was captured while the same card was already waiting in the queue.
  const evidence = await installSitting(page, {
    adjust: items => items.map(item => (item.id === 1533 ? { ...item, captureDefaults: { duplicateOf: 'queue' } } : item)),
  })
  await page.goto('/scans/377')
  const section = setAsideSection(page)
  await expect(section.getByRole('heading', { name: 'Set aside (1)' })).toBeVisible({ timeout: 20_000 })
  await expect(section.locator('article').filter({ hasText: 'Cranidos' })).toBeVisible()
  await expect(section.getByText('Duplicate', { exact: true })).toBeVisible()
  await expect(section.getByText(/already in its tray or your scan queue/)).toBeVisible()
  await expect(section.getByText(/set-aside rules/)).toHaveCount(0)
  // Pawmot and Vikavolt still agree and are added by "Add all"; Cranidos is not.
  await expect(page.getByRole('heading', { name: 'Auto-approved (2)' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Add all 2/ })).toBeEnabled()
  await section.scrollIntoViewIfNeeded()
  await section.screenshot({ path: testInfo.outputPath(`duplicate-${testInfo.project.name}.png`) })
  // Rules off: no card-facts request is needed for a duplicate.
  expect(evidence.facts).toHaveLength(0)
  expect(evidence.adds).toHaveLength(0)
})
