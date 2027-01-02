import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/organise-swap-shots'
mkdirSync(SHOTS, { recursive: true })

const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const CATALOGUE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#0ea5e9"/></svg>'
const PHOTO_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="420"><rect width="300" height="420" fill="#1f2937"/><rect x="60" y="60" width="180" height="300" rx="12" fill="#b45309"/></svg>'

const BINDERS = [
  { id: 3, name: 'Hold Binder', color: '#eab308', layout: null, protected: false, pages: [] },
  { id: 4, name: 'Black Binder', color: '#ef1515', layout: null, protected: false, pages: [] },
  { id: 5, name: 'Singles Box', color: '#22c55e', layout: null, protected: false, pages: [] },
]

function item(id, position, name, extra = {}) {
  return {
    id,
    position,
    status: 'done',
    resolved: true,
    matches: [{ id: `card-${id}_en`, name }],
    recognized: { name },
    reviewOutcome: { result: 'added' },
    confirmedCardId: `card-${id}_en`,
    captureDefaults: { variant: 'Normal', condition: 'NM' },
    has_image: true,
    imageStem: null,
    ...extra,
  }
}

function record(id, position, name, extra = {}) {
  const cardId = extra.card_id !== undefined ? extra.card_id : `card-${id}_en`
  const imagesSmall = extra.images_small !== undefined ? extra.images_small : (cardId ? `/api/images/card/${cardId}/small` : null)
  const imagesLarge = extra.images_large !== undefined ? extra.images_large : (cardId ? `/api/images/card/${cardId}/large` : null)
  return {
    item_id: id,
    position,
    card_id: cardId,
    tcg_card_id: cardId,
    name,
    lang: 'en',
    rarity: 'Common',
    variant: 'Normal',
    condition: 'NM',
    section: 'fire',
    member_key: String(id),
    set_id: 'ME05',
    number: '001',
    images_small: imagesSmall,
    images_large: imagesLarge,
    verdict: 'new',
    question: null,
    question_id: null,
    reason: null,
    copies: [],
    place: null,
    ...extra,
  }
}

const ITEMS = [
  item(201, 3, 'Pikachu'),
  item(202, 2, 'Pikachu'),
  item(203, 1, 'Pikachu'),
  item(204, 0, 'Kept Card'),
  item(205, 4, 'Placed Card'),
  item(206, 5, 'No Art Card'),
  item(207, 6, 'Broken Art Card'),
]

const VERDICTS = {
  201: record(201, 3, 'Pikachu', { verdict: 'same', reason: 'duplicate_owned', set_id: 'ME05', number: '001' }),
  202: record(202, 2, 'Pikachu', { verdict: 'stay', reason: 'duplicate', set_id: 'ME05', number: '002' }),
  203: record(203, 1, 'Pikachu', { verdict: 'stay', reason: 'duplicate_other', set_id: 'SV10', number: '042' }),
  204: record(204, 0, 'Kept Card', { verdict: 'keep', reason: null, set_id: 'SV10', number: '099' }),
  205: record(205, 4, 'Placed Card', { verdict: 'new', wanted: true }),
  206: record(206, 5, 'No Art Card', { verdict: 'new', card_id: null, images_small: null, images_large: null, wishlisted: true }),
  207: record(207, 6, 'Broken Art Card', {
    verdict: 'new',
    card_id: 'card-broken_en',
    images_small: '/api/images/card/card-broken_en/small',
    images_large: '/api/images/card/card-broken_en/large',
  }),
}

const PLAN_TASKS = [
  {
    id: 'put:205', unit_key: 'card:card-205_en', kind: 'put', item_id: 205,
    card_id: 'card-205_en',
    card: { id: 'card-205_en', card_id: 'card-205_en', name: 'Placed Card', images_small: '/api/images/card/card-205_en/small' },
    to: { kind: 'pocket', binder_id: 4, page: 1, slot: 1 }, section: 'fire', shape: 1,
  },
  {
    id: 'put:206', unit_key: 'card:card-206_en', kind: 'put', item_id: 206,
    card_id: null,
    card: { id: null, card_id: null, name: 'No Art Card', images_small: null, images_large: null },
    to: { kind: 'pocket', binder_id: 4, page: 1, slot: 2 }, section: 'fire', shape: 1,
  },
  {
    id: 'put:207', unit_key: 'card:card-207_en', kind: 'put', item_id: 207,
    card_id: 'card-broken_en',
    card: {
      id: 'card-broken_en', card_id: 'card-broken_en', name: 'Broken Art Card',
      images_small: '/api/images/card/card-broken_en/small',
    },
    to: { kind: 'pocket', binder_id: 4, page: 1, slot: 3 }, section: 'fire', shape: 1,
  },
]

test('pile checklist uses catalogue art, falls back to the scan photo, and tags duplicates', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const scanImageRequests = []
  const view = {
    job_id: 162,
    status: 'open',
    rev: 1,
    choices: { _stage: 'piles' },
    items: ITEMS,
    verdicts: VERDICTS,
    questions: [],
    places: {},
    plan: { v: 1, holdBinderId: 3, boxBinderId: 5, tasks: PLAN_TASKS },
    ticks: {},
  }
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-pile-checklist-token')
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
    if (path === '/api/live-scan/status') {
      return json({ live_scan: true, identity: false, identity_languages: [], catalogues: {} })
    }
    if (path === '/api/images/card/card-broken_en/small' || path === '/api/images/card/card-broken_en/large') {
      return route.fulfill({ status: 404, body: '' })
    }
    if (path.startsWith('/api/images/card/')) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: CATALOGUE_SVG })
    }
    const photoMatch = path.match(/^\/api\/cards\/recognize\/jobs\/162\/items\/(\d+)\/image$/)
    if (photoMatch) {
      scanImageRequests.push(Number(photoMatch[1]))
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PHOTO_SVG })
    }
    if (path === '/api/sort/binders') {
      return json({ binders: BINDERS, room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box' })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs') return json({ jobs: [] })
    if (path === '/api/sort/jobs/162' && method === 'GET') return json(view)
    if (path === '/api/sort/jobs/162/begin' && method === 'POST') return json(view)
    if (path === '/api/sort/jobs/162/choices' && method === 'PUT') return json(view)
    return json([])
  })

  await page.goto('/sort/162')
  await expect(page.getByRole('heading', { name: 'Make your piles' })).toBeVisible()
  await expect(page.locator('[data-sort-step="piles"]')).toHaveAttribute('aria-current', 'step')

  // A row with catalogue art shows that art and never fetches the scan photo.
  const placed = page.locator('[data-pile-item="205"]')
  await expect(placed.locator('[data-pile-artwork="catalogue"]')).toBeVisible()
  await expect(placed.locator('img')).toHaveCount(1)
  await expect(placed.locator('[data-pile-wanted="true"]')).toContainText('Wanted')
  expect(scanImageRequests).not.toContain(205)

  // Missing catalogue art falls back to the scan photo, still as one picture.
  const noArt = page.locator('[data-pile-item="206"]')
  await expect(noArt.locator('[data-pile-artwork="photo"]')).toBeVisible()
  await expect(noArt.locator('[data-pile-wishlisted="true"]')).toContainText('On your wishlist')
  await expect(noArt.locator('img')).toHaveCount(1)
  await expect.poll(() => scanImageRequests).toContain(206)

  // A catalogue image that fails to load also falls back to the scan photo.
  const broken = page.locator('[data-pile-item="207"]')
  await expect(broken.locator('[data-pile-artwork="photo"]')).toBeVisible()
  await expect(broken.locator('img')).toHaveCount(1)
  await expect.poll(() => scanImageRequests).toContain(207)

  // Duplicate stays are tagged and show set + card number.
  for (const [id, meta] of [
    [201, 'ME05 · 001'],
    [202, 'ME05 · 002'],
    [203, 'SV10 · 042'],
  ]) {
    const row = page.locator(`[data-pile-item="${id}"]`)
    await expect(row.locator('[data-pile-duplicate="true"]')).toHaveText('Duplicate')
    await expect(row).toContainText(meta)
    await expect(row).toContainText(/Photo \d+/)
  }

  // Negative control: a card staying for another reason is not tagged.
  const kept = page.locator('[data-pile-item="204"]')
  await expect(kept.locator('[data-pile-duplicate="true"]')).toHaveCount(0)
  await expect(kept).toContainText('Stays in the starting binder')
  await expect(kept).toContainText(/Photo \d+/)

  // No later render fetched the scan photo for the catalogue-backed row either.
  expect(scanImageRequests).not.toContain(205)
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-pile-checklist-artwork-duplicates.png`, fullPage: true })
})
