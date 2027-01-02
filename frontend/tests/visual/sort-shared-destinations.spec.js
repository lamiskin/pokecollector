import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/sort-visual-shots'
mkdirSync(SHOTS, { recursive: true })

const USER = {
  id: 1, username: 'demo', role: 'editor', is_active: true,
  must_change_password: false,
}
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#7c3aed"/></svg>'

// One destination fixture rendered on both the preview and tick screens.
const SHARED_DESTINATIONS = [
  {
    itemId: 701,
    cardId: 'card-shared-pocket_en',
    name: 'Shared Pocket',
    destination: { kind: 'pocket', binderId: 4, binderName: 'Black Binder', page: 2, slot: 5 },
    place: { binder_id: 4, page: 2, slot: 5, slots: [5] },
    boxReason: null,
  },
  {
    itemId: 702,
    cardId: 'card-shared-blocked_en',
    name: 'Shared Blocked',
    destination: { kind: 'box', binderId: 5, binderName: 'Singles Box' },
    place: null,
    boxReason: 'blocked',
  },
  {
    itemId: 703,
    cardId: 'card-shared-lone_en',
    name: 'Shared Lone',
    destination: { kind: 'box', binderId: 5, binderName: 'Singles Box' },
    place: null,
    boxReason: 'lone',
  },
]

function match(cardId, name) {
  return {
    id: cardId, tcg_card_id: cardId.replace(/_en$/, ''), name,
    set: 'Demo Set', set_id: 'demo', set_abbreviation: 'DEM',
    number: '010', rarity: 'Rare', lang: 'en',
  }
}

function sharedItem(spec, index) {
  return {
    id: spec.itemId, position: index, status: 'done', resolved: true,
    matches: [match(spec.cardId, spec.name)], has_image: false,
  }
}

function sharedRecord(spec) {
  return {
    item_id: spec.itemId, position: SHARED_DESTINATIONS.indexOf(spec),
    card_id: spec.cardId, tcg_card_id: spec.cardId.replace(/_en$/, ''),
    name: spec.name, lang: 'en', rarity: 'Rare', variant: 'Normal',
    condition: 'NM', section: 'fire', member_key: String(spec.itemId),
    images_small: `/api/images/card/${spec.cardId}/small`,
    images_large: `/api/images/card/${spec.cardId}/large`,
    verdict: 'new', question: null, question_id: null, reason: null,
    unit_key: `card:${spec.cardId}`, chosen_copy: null, copies: [],
    place: spec.place,
    box_reason: spec.boxReason,
    box_binder_id: spec.boxReason ? spec.destination.binderId : null,
  }
}

function sharedPlanTask(spec) {
  const destination = spec.destination
  const card = {
    id: spec.cardId, card_id: spec.cardId, tcg_card_id: spec.cardId.replace(/_en$/, ''),
    item_id: spec.itemId, name: spec.name, lang: 'en', rarity: 'Rare',
    variant: 'Normal', condition: 'NM', section: 'fire',
    images_small: `/api/images/card/${spec.cardId}/small`,
    images_large: `/api/images/card/${spec.cardId}/large`,
  }
  if (destination.kind === 'pocket') {
    return {
      id: `put:${spec.itemId}`, unit_key: `card:${spec.cardId}`, kind: 'put',
      item_id: spec.itemId, card_id: spec.cardId, card,
      to: { kind: 'pocket', binder_id: destination.binderId, page: destination.page, slot: destination.slot },
      section: 'fire', shape: 1, changed: false, changed_reason: null,
    }
  }
  return {
    id: `box:${spec.itemId}`, unit_key: `card:${spec.cardId}`, kind: 'box',
    item_id: spec.itemId, card_id: spec.cardId, card,
    to: { kind: 'box', binder_id: destination.binderId },
    section: 'fire', shape: 1, reason: spec.boxReason,
    changed: false, changed_reason: null,
  }
}

async function mockShared(page) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-shared-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  const binders = [
    { id: 3, name: 'Hold Binder', color: '#22c55e', layout: null, protected: false, pages: [] },
    {
      id: 4, name: 'Black Binder', color: '#111111',
      layout: { page_count: 4, rows: 2, columns: 3 },
      protected: false, firstPageSingle: false,
      pages: [
        { page: 1, section: 'fire', placed: 0, wished: 0 },
        { page: 2, section: 'fire', placed: 0, wished: 0 },
        { page: 3, section: null, placed: 0, wished: 0 },
        { page: 4, section: null, placed: 0, wished: 0 },
      ],
    },
    { id: 5, name: 'Singles Box', color: '#eab308', layout: null, protected: false, pages: [] },
  ]
  const items = SHARED_DESTINATIONS.map(sharedItem)
  const verdicts = Object.fromEntries(
    SHARED_DESTINATIONS.map(spec => [String(spec.itemId), sharedRecord(spec)]),
  )
  const placeView = {
    job_id: 143, status: 'open', rev: 1,
    choices: { _stage: 'place' },
    items, verdicts, questions: [], places: {},
    sections: ['fire'], holos: [], plan: null, ticks: {},
  }
  const tickView = {
    job_id: 144, status: 'open', rev: 1,
    choices: { _stage: 'list' },
    items, verdicts, questions: [], places: {},
    sections: ['fire'], holos: [],
    plan: {
      v: 1, holdBinderId: 3, boxBinderId: 5,
      tasks: SHARED_DESTINATIONS.map(sharedPlanTask),
    },
    ticks: {},
  }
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
    if (path.startsWith('/api/images/card/')) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG })
    }
    if (path === '/api/sort/binders') {
      return json({
        binders, room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box',
      })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs') return json({ jobs: [] })
    if (path === '/api/binders/4/layout') {
      return json({
        layout: { page_count: 4, rows: 2, columns: 3, first_page_single: false },
        placements: [], entries: [], wishes: [],
      })
    }
    if (path === '/api/sort/jobs/143' || path === '/api/sort/jobs/144') {
      const view = path.endsWith('/143') ? placeView : tickView
      return json(view)
    }
    if (path === '/api/sort/jobs/143/begin' || path === '/api/sort/jobs/144/begin') {
      const view = path.includes('/143/') ? placeView : tickView
      return json(view)
    }
    if (/^\/api\/sort\/jobs\/144\/ticks$/.test(path) && method === 'POST') {
      return json({ rev: 2, ticks: {}, changed: {} })
    }
    if (/^\/api\/binders\/\d+\/layout$/.test(path)) {
      return json({ layout: null, placements: [], entries: [], wishes: [] })
    }
    return json([])
  })
}

test('where should these go and the tick page render the same shared destinations', async ({ page }, testInfo) => {
  await mockShared(page)
  const project = testInfo.project.name

  await page.goto('/sort/143')
  await expect(page.getByRole('heading', { name: 'Review your cards' })).toBeVisible()
  const openDetail = async id => {
    const row = page.locator(`[data-review-row="${id}"]`)
    if (await row.locator('[data-review-row-detail]').count() === 0) {
      await row.locator('[data-review-row-open]').click()
    }
    return row.locator('[data-review-row-detail]')
  }
  const pocketDetail = await openDetail(701)
  await expect(pocketDetail).toContainText('Black Binder · Page 2, pocket 5')
  const blockedDetail = await openDetail(702)
  await expect(blockedDetail).toContainText('Waits in Singles Box until the protected page is changed')
  const loneDetail = await openDetail(703)
  await expect(loneDetail).toContainText('Waits in Singles Box for its family')
  // Both box rows name the same binder as the shared fixture.
  for (const spec of SHARED_DESTINATIONS.slice(1)) {
    const detail = await openDetail(spec.itemId)
    await expect(detail).toContainText(spec.destination.binderName)
  }
  await page.screenshot({ path: `${SHOTS}/${project}-shared-place.png`, fullPage: true })

  await page.goto('/sort/144')
  const pocketSpec = SHARED_DESTINATIONS[0]
  await expect(page.getByRole('heading', { name: 'Black Binder, pages 1–2' })).toBeVisible()
  const pocketTarget = page.locator('[data-pocket-state="incoming"]')
  await expect(pocketTarget).toHaveCount(1)
  const label = await pocketTarget.locator('.sort-pocket-hit').getAttribute('aria-label')
  expect(label).toContain(
    `Page ${pocketSpec.destination.page}, pocket ${pocketSpec.destination.slot}`,
  )
  expect(label).toContain(pocketSpec.name)
  await page.screenshot({ path: `${SHOTS}/${project}-shared-tick.png`, fullPage: true })

  await page.getByRole('button', { name: /Box check/ }).click()
  await expect(page.getByRole('heading', { name: 'Box check' })).toBeVisible()
  for (const spec of SHARED_DESTINATIONS.slice(1)) {
    await expect(page.locator(`[data-sort-task="box:${spec.itemId}"]`))
      .toContainText(spec.name)
    await expect(page.locator(`[data-sort-task="box:${spec.itemId}"]`))
      .toContainText(spec.destination.binderName)
  }
  await page.screenshot({ path: `${SHOTS}/${project}-shared-tick-box.png`, fullPage: true })
})
