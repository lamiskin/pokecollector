import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/sort-sweep-shots'
mkdirSync(SHOTS, { recursive: true })

const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const CARD_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#0ea5e9"/></svg>'

const BINDERS = [
  { id: 3, name: 'Hold Binder', color: '#22c55e', layout: null, protected: false, pages: [] },
  {
    id: 4, name: 'Red Binder', color: '#ef1515', protected: false,
    layout: { page_count: 6, rows: 2, columns: 3 },
    pages: Array.from({ length: 6 }, (_, index) => ({
      page: index + 1, section: index < 2 ? 'fire' : 'water', placed: 0, wished: 0,
    })),
  },
  { id: 5, name: 'Singles Box', color: '#eab308', layout: null, protected: false, pages: [] },
  {
    id: 6, name: 'Black Binder', color: '#111111', protected: false,
    layout: { page_count: 2, rows: 2, columns: 3 },
    pages: [1, 2].map(page => ({ page, section: 'fire', placed: 0, wished: 0 })),
  },
]

function sortItem(id, position, name, extra = {}) {
  return {
    id,
    position,
    status: 'done',
    resolved: true,
    matches: [{ id: `card-${id}_en`, name, set: 'Demo Set', number: `00${id}`, tcg_card_id: `card-${id}` }],
    recognized: {},
    reviewOutcome: { result: 'added' },
    confirmedCardId: `card-${id}_en`,
    captureDefaults: { variant: 'Normal', condition: 'NM' },
    has_image: false,
    ...extra,
  }
}

function sortRecord(id, position, name, extra = {}) {
  return {
    item_id: id,
    position,
    card_id: `card-${id}_en`,
    tcg_card_id: `card-${id}`,
    name,
    lang: 'en',
    rarity: 'Rare',
    variant: 'Normal',
    condition: 'NM',
    section: 'fire',
    member_key: String(id),
    set_id: 'ME05',
    number: '001',
    images_small: `/api/images/card/card-${id}_en/small`,
    images_large: `/api/images/card/card-${id}_en/large`,
    verdict: 'new',
    question: null,
    question_id: null,
    reason: null,
    unit_key: `card:card-${id}_en`,
    chosen_copy: null,
    copies: [],
    place: null,
    ...extra,
  }
}

function cardSnapshot(record) {
  return {
    id: record.card_id,
    card_id: record.card_id,
    tcg_card_id: record.tcg_card_id,
    name: record.name,
    lang: 'en',
    rarity: record.rarity,
    variant: record.variant,
    condition: record.condition,
    images_small: record.images_small,
    images_large: record.images_large,
  }
}

function pocketTask(id, itemId, name, to, extra = {}) {
  const record = sortRecord(itemId, 0, name)
  return {
    id: `put:${itemId}`,
    unit_key: `card:${record.card_id}`,
    kind: 'put',
    item_id: itemId,
    card_id: record.card_id,
    card: cardSnapshot(record),
    to,
    section: 'fire',
    shape: 1,
    changed: false,
    changed_reason: null,
    ...extra,
  }
}

function emptyLayout(id) {
  return { binder_id: id, layout: null, placements: [], entries: [], wishes: [] }
}

function layoutFor(id) {
  const binder = BINDERS.find(entry => entry.id === id)
  if (!binder?.layout) return emptyLayout(id)
  return {
    binder_id: id,
    layout: binder.layout,
    placements: [],
    entries: [],
    wishes: [],
  }
}

async function mountGuide(page, {
  jobId,
  getView,
  getLayout = layoutFor,
  applyChoices = null,
  applyTick = null,
  applyBulkTick = null,
  respondChoices = null,
  binders = BINDERS,
}) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-sort-sweep-token')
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
    if (path.startsWith('/api/images/card/')) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: CARD_SVG })
    }
    if (/^\/api\/cards\/recognize\/jobs\/\d+\/items\/\d+\/image$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: CARD_SVG })
    }
    if (path === '/api/sort/binders') {
      return json({ binders, room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box' })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs') return json({ jobs: [] })
    const layoutMatch = path.match(/^\/api\/binders\/(\d+)\/layout$/)
    if (layoutMatch && method === 'GET') return json(getLayout(Number(layoutMatch[1])))
    if (path === `/api/sort/jobs/${jobId}/begin` && method === 'POST') return json(getView())
    if (path === `/api/sort/jobs/${jobId}` && method === 'GET') return json(getView())
    if (path === `/api/sort/jobs/${jobId}/choices` && method === 'PUT') {
      const body = request.postDataJSON() || {}
      if (respondChoices) {
        const response = respondChoices(body)
        if (response) return json(response.body, response.status || 200)
      }
      if (applyChoices) applyChoices(body)
      return json(getView())
    }
    if (path === `/api/sort/jobs/${jobId}/ticks` && method === 'POST') {
      const body = request.postDataJSON() || {}
      if (applyTick) applyTick(body)
      return json(getView())
    }
    if (path === `/api/sort/jobs/${jobId}/ticks/bulk` && method === 'POST') {
      const body = request.postDataJSON() || {}
      if (applyBulkTick) {
        const response = applyBulkTick(body)
        if (response) return json(response.body, response.status || 200)
      } else if (applyTick) {
        for (const taskId of body.task_ids || []) {
          applyTick({ task_id: taskId, on: body.on, rev: body.rev })
        }
      }
      return json(getView())
    }
    return json([])
  })
}

test('held ordered cards appear in the piles, tick list and check staying list', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const choices = { _stage: 'piles' }
  const held = sortRecord(301, 0, 'Held Card', {
    verdict: 'new',
    ordered: { dex: 4, label: 'Kanto', binder_id: 4, page: 1, slot: 4, action: 'hold' },
    ordered_action: 'hold',
  })
  const getView = () => ({
    job_id: 81, status: 'open', rev: 1,
    choices: { ...choices },
    items: [sortItem(301, 0, 'Held Card')],
    verdicts: { 301: held },
    questions: [], places: {},
    plan: { v: 1, frozen_at: '2027-01-01T00:00:00', holdBinderId: 3, boxBinderId: 5, tasks: [] },
    ticks: {},
  })
  await mountGuide(page, {
    jobId: 81,
    getView,
    applyChoices: body => {
      Object.assign(choices, body.choices || {})
    },
  })
  await page.goto('/sort/81')
  await expect(page.getByRole('heading', { name: 'Check each pile' })).toBeVisible()
  const holdPile = page.locator('[data-pile-destination="hold:3"]')
  await expect(holdPile).toBeVisible()
  await expect(holdPile).toContainText('Hold Binder')
  await expect(holdPile.locator('[data-pile-item="301"]')).toContainText('Held Card')
  await page.screenshot({ path: `${SHOTS}/${project}-held-piles.png`, fullPage: true })

  await page.getByRole('button', { name: 'Skip this step' }).click()
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
  await expect(page.getByText('Staying where they are')).toBeVisible()
  await expect(page.getByText('Held Card')).toBeVisible()

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Check before you put them away' })).toBeVisible()
  await expect(page.getByText('Staying in Hold Binder')).toBeVisible()
  await expect(page.getByText('Waiting for a place')).toHaveCount(0)
  await expect(page.getByText('Held Card')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-held-check.png`, fullPage: true })
})

test('check says what blocks it and links to the question', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const choices = { _stage: 'check' }
  const question = {
    id: 'duplicate:401', type: 'duplicate', item_id: 401, item_ids: [401, 402],
    blocking: true,
    options: [{ item_id: 401, variant: 'Normal', condition: 'NM' }, { item_id: 402, variant: 'Normal', condition: 'NM' }],
  }
  const getView = () => ({
    job_id: 82, status: 'open', rev: 1,
    choices: { ...choices },
    items: [sortItem(401, 0, 'Twin Card'), sortItem(402, 1, 'Twin Card')],
    verdicts: {
      401: sortRecord(401, 0, 'Twin Card', { verdict: 'ask', question: 'duplicate', reason: 'duplicate' }),
      402: sortRecord(402, 1, 'Twin Card', { verdict: 'ask', question: 'duplicate', reason: 'duplicate' }),
    },
    questions: [question],
    places: {},
    plan: null,
    ticks: {},
  })
  await mountGuide(page, {
    jobId: 82,
    getView,
    applyChoices: body => {
      Object.assign(choices, body.choices || {})
    },
  })
  await page.goto('/sort/82')
  await expect(page.getByRole('heading', { name: 'Check before you put them away' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Put them away' })).toBeDisabled()
  await expect(page.getByText('Answer the questions on Choose before putting cards away.')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-check-blocked.png`, fullPage: true })
  await page.getByRole('button', { name: 'Go to Choose' }).click()
  await expect(choices._stage).toBe('choose')
  await expect(page.getByRole('heading', { name: 'Which new one goes in?' })).toBeVisible()
})

test('moving to the next spread scrolls its heading into view', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const choices = { _stage: 'list' }
  const ticks = {}
  let rev = 1
  const tasks = [
    pocketTask('put:311', 311, 'First Card', { kind: 'pocket', binder_id: 4, page: 1, slot: 1 }),
    pocketTask('put:312', 312, 'Second Card', { kind: 'pocket', binder_id: 4, page: 1, slot: 2 }),
    pocketTask('put:313', 313, 'Third Card', { kind: 'pocket', binder_id: 4, page: 1, slot: 3 }),
    pocketTask('put:314', 314, 'Fourth Card', { kind: 'pocket', binder_id: 4, page: 3, slot: 1 }),
  ]
  const items = [311, 312, 313, 314].map((id, index) => sortItem(id, index, `Card ${id}`))
  const getView = () => ({
    job_id: 83, status: 'open', rev,
    choices: { ...choices },
    items,
    verdicts: {},
    questions: [], places: {},
    plan: { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks },
    ticks: { ...ticks },
  })
  await mountGuide(page, {
    jobId: 83,
    getView,
    applyChoices: body => {
      Object.assign(choices, body.choices || {})
      rev += 1
    },
    applyTick: body => {
      if (body.on) ticks[body.task_id] = { task_id: body.task_id }
      else delete ticks[body.task_id]
      rev += 1
    },
  })
  await page.goto('/sort/83')
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 1–2' })).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await page.locator('[data-fill-spread="true"]').click()
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 3–4' })).toBeVisible()
  await expect.poll(async () => {
    const box = await page.getByRole('heading', { name: 'Red Binder, pages 3–4' }).boundingBox()
    return Boolean(box && box.y >= -1 && box.y < 140)
  }).toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-spread-scrolled.png`, fullPage: true })
})

test('pile ticks clear when a card moves to another pile and keep for cards that stay', async ({ page }) => {
  const choices = { _stage: 'piles' }
  const originalTasks = [
    pocketTask('put:321', 321, 'Moving Card', { kind: 'pocket', binder_id: 4, page: 1, slot: 1 }),
    pocketTask('put:322', 322, 'Other Card', { kind: 'pocket', binder_id: 6, page: 1, slot: 1 }),
    pocketTask('put:323', 323, 'Steady Card', { kind: 'pocket', binder_id: 4, page: 1, slot: 2 }),
  ]
  let tasks = originalTasks
  const getView = () => ({
    job_id: 84, status: 'open', rev: 1,
    choices: { ...choices },
    items: [321, 322, 323].map((id, index) => sortItem(id, index, `Card ${id}`)),
    verdicts: {},
    questions: [], places: {},
    plan: { v: 1, frozen_at: 'same-frozen-at', holdBinderId: 3, boxBinderId: 5, tasks },
    ticks: {},
  })
  await mountGuide(page, {
    jobId: 84,
    getView,
    applyChoices: body => {
      Object.assign(choices, body.choices || {})
    },
  })
  await page.goto('/sort/84')
  await expect(page.getByRole('heading', { name: 'Check each pile' })).toBeVisible()
  await page.locator('[data-pile-item="321"] button[aria-pressed]').first().click()
  await page.locator('[data-pile-item="323"] button[aria-pressed]').first().click()
  await expect(page.locator('[data-pile-item="321"]')).toHaveAttribute('data-pile-checked', 'true')
  await expect(page.locator('[data-pile-item="323"]')).toHaveAttribute('data-pile-checked', 'true')

  tasks = [
    pocketTask('put:321', 321, 'Moving Card', { kind: 'pocket', binder_id: 6, page: 1, slot: 2 }),
    originalTasks[1],
    originalTasks[2],
  ]
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Check each pile' })).toBeVisible()
  await expect(page.locator('[data-pile-item="321"]')).toHaveAttribute('data-pile-checked', 'false')
  await expect(page.locator('[data-pile-item="323"]')).toHaveAttribute('data-pile-checked', 'true')
  await expect(page.locator('[data-piles-summary="true"]')).toContainText('1 checked')
})

test('check counts filed cards and opens the piles', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const choices = { _stage: 'check' }
  const getView = () => ({
    job_id: 85, status: 'open', rev: 1,
    choices: { ...choices },
    items: [
      sortItem(331, 0, 'Skipped Photo', {
        resolved: true, reviewOutcome: { result: 'dismissed', group: 'failed' }, matches: [],
      }),
      sortItem(332, 1, 'First Card'),
      sortItem(333, 2, 'Second Card'),
    ],
    verdicts: {
      332: sortRecord(332, 1, 'First Card', { place: { binder_id: 4, page: 1, slots: [1], moves: [] } }),
      333: sortRecord(333, 2, 'Second Card', { place: { binder_id: 4, page: 1, slots: [2], moves: [] } }),
    },
    questions: [], places: {},
    plan: { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks: [] },
    ticks: {},
  })
  await mountGuide(page, {
    jobId: 85,
    getView,
    applyChoices: body => {
      Object.assign(choices, body.choices || {})
    },
  })
  await page.goto('/sort/85')
  await expect(page.getByRole('heading', { name: 'Check before you put them away' })).toBeVisible()
  await expect(page.getByText('All 2 go into Hold Binder first. Each card moves when you tick it.')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Open the piles' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Open the tick list' })).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/${project}-check-count.png`, fullPage: true })
  await page.getByRole('button', { name: 'Open the piles' }).click()
  await expect(page.getByRole('heading', { name: 'Check each pile' })).toBeVisible()
})

test('choose subtitle names all cards that have copies', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const choices = { _stage: 'choose' }
  const copyFor = (id, slot) => ({
    copy_id: `copy:${id}`, item_id: id, card_id: `card-${id}_en`, name: `Card ${id}`,
    lang: 'en', rarity: 'Rare', variant: 'Normal', condition: 'LP', movable: true,
    has_scan_photo: false,
    images_small: `/api/images/card/card-${id}_en/small`,
    images_large: `/api/images/card/card-${id}_en/large`,
    location: { kind: 'pocket', binder_id: 4, binder_name: 'Red Binder', page: 1, slot },
  })
  const getView = () => ({
    job_id: 86, status: 'open', rev: 1,
    choices: { ...choices },
    items: [sortItem(341, 0, 'Card One'), sortItem(342, 1, 'Card Two')],
    verdicts: {
      341: sortRecord(341, 0, 'Card One', { verdict: 'ask', copies: [copyFor(341, 1)] }),
      342: sortRecord(342, 1, 'Card Two', { verdict: 'ask', copies: [copyFor(342, 2)] }),
    },
    questions: [], places: {}, plan: null, ticks: {},
  })
  await mountGuide(page, { jobId: 86, getView })
  await page.goto('/sort/86')
  await expect(page.getByRole('heading', { name: 'New card or your current one?' })).toBeVisible()
  await expect(page.getByText('Which copies come out for these 2 cards?')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-choose-subtitle.png`, fullPage: true })
})

test('the floating Poke Ball does not cover phone controls in the sort guide', async ({ page, isMobile }) => {
  const getView = () => ({
    job_id: 87, status: 'open', rev: 1,
    choices: { _stage: 'which_card' },
    items: [sortItem(351, 0, 'Unsettled Card', { resolved: false, reviewOutcome: null, matches: [{ id: 'card-351_en', name: 'Unsettled Card' }] })],
    verdicts: {}, questions: [], places: {}, plan: null, ticks: {},
  })
  await mountGuide(page, { jobId: 87, getView })
  await page.goto('/sort/87')
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
  const fab = page.locator('.pokeball-home-button')
  if (isMobile) {
    await expect(fab).toBeHidden()
  } else {
    await expect(fab).toBeVisible()
  }
})

test('pile checklist rows never nest buttons, check the whole pile and still zoom', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const choices = { _stage: 'piles' }
  const tasks = [
    pocketTask('put:361', 361, 'Pile One', { kind: 'pocket', binder_id: 4, page: 1, slot: 1 }),
    pocketTask('put:362', 362, 'Pile Two', { kind: 'pocket', binder_id: 4, page: 1, slot: 2 }),
  ]
  const getView = () => ({
    job_id: 88, status: 'open', rev: 1,
    choices: { ...choices },
    items: [sortItem(361, 0, 'Pile One'), sortItem(362, 1, 'Pile Two')],
    verdicts: {},
    questions: [], places: {},
    plan: { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks },
    ticks: {},
  })
  await mountGuide(page, {
    jobId: 88,
    getView,
    applyChoices: body => {
      Object.assign(choices, body.choices || {})
    },
  })
  await page.goto('/sort/88')
  await expect(page.getByRole('heading', { name: 'Check each pile' })).toBeVisible()
  const group = page.locator('[data-pile-destination="binder:4"]')
  await expect(group.locator('[data-pile-artwork="catalogue"]').first()).toBeVisible()
  await expect(page.locator('button button')).toHaveCount(0)

  const checkAll = group.locator('[data-pile-check-all="true"]')
  await expect(checkAll).toBeVisible()
  await checkAll.click()
  await expect(group.locator('[data-pile-item="361"]')).toHaveAttribute('data-pile-checked', 'true')
  await expect(group.locator('[data-pile-item="362"]')).toHaveAttribute('data-pile-checked', 'true')
  await expect(page.locator('[data-piles-summary="true"]')).toContainText('2 checked')
  await page.screenshot({ path: `${SHOTS}/${project}-whole-pile.png`, fullPage: true })
  await checkAll.click()
  await expect(group.locator('[data-pile-item="361"]')).toHaveAttribute('data-pile-checked', 'false')
  await expect(group.locator('[data-pile-item="362"]')).toHaveAttribute('data-pile-checked', 'false')

  await group.locator('[data-pile-item="361"] button[aria-label^="Zoom"]').click()
  const zoomDialog = page.getByRole('dialog')
  await expect(zoomDialog).toBeVisible()
  await expect(zoomDialog).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('phone neighbour previews shrink to one row and open the full peek', async ({ page, isMobile }, testInfo) => {
  const project = testInfo.project.name
  const choices = { _stage: 'list' }
  const tasks = [
    pocketTask('put:371', 371, 'First Spread', { kind: 'pocket', binder_id: 4, page: 1, slot: 1 }),
    pocketTask('put:372', 372, 'Second Spread', { kind: 'pocket', binder_id: 4, page: 3, slot: 1 }),
  ]
  const getView = () => ({
    job_id: 89, status: 'open', rev: 1,
    choices: { ...choices },
    items: [sortItem(371, 0, 'First Spread'), sortItem(372, 1, 'Second Spread')],
    verdicts: {},
    questions: [], places: {},
    plan: { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks },
    ticks: {},
  })
  await mountGuide(page, { jobId: 89, getView })
  await page.goto('/sort/89')
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 1–2' })).toBeVisible()
  const preview = page.locator('[data-spread-peek="next"]')
  await expect(preview).toBeVisible()
  if (isMobile) {
    await expect(preview.locator('.sort-peek-pages')).toBeHidden()
    const box = await preview.boundingBox()
    expect(box).toBeTruthy()
    expect(box.height).toBeLessThanOrEqual(64)
  } else {
    await expect(preview.locator('.sort-peek-pages')).toBeVisible()
  }
  await preview.click()
  const dialog = page.locator('[data-spread-peek-dialog="true"]')
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('[data-peek-pocket]').first()).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-neighbour-peek.png`, fullPage: true })
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
})

test('the whole pocket ticks and zoom sits in the row below', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const choices = { _stage: 'list' }
  const ticks = {}
  let rev = 1
  const tasks = [
    pocketTask('put:381', 381, 'Pocket Card', { kind: 'pocket', binder_id: 4, page: 1, slot: 1 }),
  ]
  const getView = () => ({
    job_id: 90, status: 'open', rev,
    choices: { ...choices },
    items: [sortItem(381, 0, 'Pocket Card')],
    verdicts: {},
    questions: [], places: {},
    plan: { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks },
    ticks: { ...ticks },
  })
  await mountGuide(page, {
    jobId: 90,
    getView,
    applyTick: body => {
      if (body.on) ticks[body.task_id] = { task_id: body.task_id }
      else delete ticks[body.task_id]
      rev += 1
    },
  })
  await page.goto('/sort/90')
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 1–2' })).toBeVisible()
  await expect(page.locator('.sort-pocket-zoom')).toHaveCount(0)
  const pocket = page.locator('[data-task-id="put:381"]')
  await expect(pocket).toBeVisible()
  await pocket.evaluate(element => element.scrollIntoView({ block: 'center' }))
  const box = await pocket.boundingBox()
  expect(box).toBeTruthy()
  await page.mouse.click(box.x + box.width - 8, box.y + box.height - 8)
  await expect(pocket).toHaveAttribute('data-pocket-state', 'ticked')
  await expect(page.locator('[data-sort-task="put:381"] button[aria-pressed]')).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: `${SHOTS}/${project}-pocket-whole-tick.png`, fullPage: true })

  const rowZoom = page.locator('[data-sort-task="put:381"] button[aria-label^="Zoom"]').first()
  await expect(rowZoom).toBeVisible()
  await rowZoom.click()
  const rowDialog = page.getByRole('dialog')
  await expect(rowDialog).toBeVisible()
  await expect(rowDialog).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('[data-sort-task="put:381"] button[aria-pressed]')).toHaveAttribute('aria-pressed', 'true')
})

test('Your answers reaches answered finish and section before the list and returns', async ({ page }, testInfo) => {
  const project = testInfo.project.name
  const choices = { _stage: 'scan_check' }
  let rev = 1
  const writes = []
  const baseAnswer = (id, position, name, extra = {}) => ({
    item_id: id, position, status: 'done', name,
    card_id: `card-${id}_en`, tcg_card_id: `card-${id}`,
    verdict: 'new', reason: null, question: null, question_id: null,
    section: 'fire', variant: 'Normal', condition: 'NM', unit_key: `card:card-${id}_en`,
    ordered: null, ordered_action: null, ordered_after_available: null, place: null,
    box_reason: null, box_binder_id: null, staying: false,
    task_id: null, task_ids: [], ticked: false, locked: false, editable: true,
    choice: {}, variant_choice: null, condition_choice: null, section_choice: null,
    decision: null, copy_id: null, duplicate_winner: null,
    accept_spare: null, special: null,
    ...extra,
  })
  const answers = [
    baseAnswer(411, 0, 'Finish Friend', {
      verdict: 'ask', question: 'finish', question_id: 'finish:411',
    }),
    baseAnswer(412, 1, 'Section Pal'),
    baseAnswer(413, 2, 'Locked Copy', {
      verdict: 'swap', decision: 'swap', copy_id: 'copy:413',
      ticked: true, locked: true, editable: false,
      task_id: 'put:413', task_ids: ['put:413'],
    }),
  ]
  const getView = () => ({
    job_id: 91, status: 'open', rev,
    choices: { ...choices },
    items: [
      sortItem(411, 0, 'Finish Friend'),
      sortItem(412, 1, 'Section Pal'),
      sortItem(413, 2, 'Locked Copy'),
    ],
    verdicts: {
      411: sortRecord(411, 0, 'Finish Friend', { verdict: 'ask', question: 'finish' }),
      412: sortRecord(412, 1, 'Section Pal'),
      413: sortRecord(413, 2, 'Locked Copy', { verdict: 'swap', copies: [] }),
    },
    questions: [], places: {}, plan: null,
    ticks: { 'put:413': { task_id: 'put:413', on: true, at: '2026-12-30T08:00:00' } },
    sections: ['fire', 'water'],
    holos: [],
    answers,
  })
  await mountGuide(page, {
    jobId: 91,
    getView,
    applyChoices: body => {
      writes.push(body)
      Object.assign(choices, body.choices || {})
      rev += 1
    },
  })
  await page.goto('/sort/91')
  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
  await page.locator('[data-your-answers="true"]').click()
  await expect(page.getByRole('heading', { name: 'Your answers' })).toBeVisible()

  const lookGroup = page.locator('[data-answer-group="look"]')
  await expect(lookGroup.locator('[data-answer-item="411"]')).toContainText('Finish Friend')
  const restGroup = page.locator('[data-answer-group="rest"]')
  await expect(restGroup.locator('[data-answer-item]').nth(0)).toHaveAttribute('data-answer-item', '412')
  await expect(restGroup.locator('[data-answer-item]').nth(1)).toHaveAttribute('data-answer-item', '413')

  const locked = page.locator('[data-answer-item="413"]')
  await expect(locked).toHaveAttribute('data-answer-editable', 'false')
  await expect(locked.locator('[data-answer-why-locked="true"]')).toHaveText(
    'This card is ticked in the list. Untick it there to change this answer.',
  )
  await expect(locked.locator('[data-answer-toggle="true"]')).toHaveCount(0)

  const finishItem = page.locator('[data-answer-item="411"]')
  await finishItem.locator('[data-answer-toggle="true"]').click()
  await expect(finishItem.locator('[data-answer-control="variant"]')).toBeVisible()
  await finishItem.getByRole('button', { name: 'Reverse', exact: true }).click()
  await expect.poll(() => writes.at(-1)).toEqual({
    rev: 1, choices: { 411: { variant: 'Reverse Holo' } },
  })

  const sectionItem = page.locator('[data-answer-item="412"]')
  await sectionItem.locator('[data-answer-toggle="true"]').click()
  await expect(page.locator('[data-answer-item]').filter({ hasText: /\{\w+\}/ })).toHaveCount(0)
  await sectionItem.getByRole('button', { name: 'Water', exact: true }).click()
  await expect.poll(() => writes.at(-1)).toEqual({
    rev: 2, choices: { 412: { section: 'water' } },
  })
  await page.screenshot({ path: `${SHOTS}/${project}-your-answers.png`, fullPage: true })

  await page.locator('[data-answers-back="true"]').click()
  await expect(page.getByRole('heading', { name: 'Check your scanned cards' })).toBeVisible()
})

test('Your answers changes from the list, explains server refusals and moves to the question', async ({ page }) => {
  const choices = { _stage: 'list' }
  const writes = []
  let calls = 0
  const answers = [{
    item_id: 421, position: 0, status: 'done', name: 'Error Card',
    card_id: 'card-421_en', tcg_card_id: 'card-421',
    verdict: 'new', reason: null, question: null, question_id: null,
    section: 'fire', variant: 'Normal', condition: 'NM', unit_key: 'card:card-421_en',
    ordered: null, ordered_action: null, ordered_after_available: null, place: null,
    box_reason: null, box_binder_id: null, staying: false,
    task_id: 'put:421', task_ids: ['put:421'], ticked: false, locked: false, editable: true,
    choice: {}, variant_choice: null, condition_choice: null, section_choice: null,
    decision: null, copy_id: null, duplicate_winner: null,
    accept_spare: null, special: null,
  }]
  const task = pocketTask('put:421', 421, 'Error Card', {
    kind: 'pocket', binder_id: 4, page: 1, slot: 1,
  })
  const getView = () => ({
    job_id: 94, status: 'open', rev: 1,
    choices: { ...choices },
    items: [sortItem(421, 0, 'Error Card')],
    verdicts: { 421: sortRecord(421, 0, 'Error Card', { place: { binder_id: 4, page: 1, slots: [1], moves: [] } }) },
    questions: [], places: {},
    plan: { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks: [task] },
    ticks: {},
    sections: ['fire'],
    holos: [{ item_id: 421, special: null }],
    answers,
  })
  await mountGuide(page, {
    jobId: 94,
    getView,
    respondChoices: body => {
      writes.push(body)
      calls += 1
      if (calls === 1) {
        return {
          status: 409,
          body: {
            detail: {
              code: 'sort_answer_needs_question',
              message: 'needs an answer',
              item_id: 421,
              question_ids: ['holo:421'],
              question_types: ['holo'],
            },
          },
        }
      }
      if (calls === 2) {
        return { status: 409, body: { detail: { code: 'sort_answer_ticked', message: 'raw' } } }
      }
      if (calls === 3) {
        return { status: 409, body: { detail: { code: 'stale_rev', rev: 2, message: 'raw' } } }
      }
      if (calls === 4) {
        return {
          status: 409,
          body: {
            detail: {
              code: 'sort_answer_filed',
              message: 'This scan is already in your collection.',
            },
          },
        }
      }
      return null
    },
  })
  await page.goto('/sort/94')
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
  await page.locator('[data-change-answers="true"]').click()
  await expect(page.getByRole('heading', { name: 'Your answers' })).toBeVisible()

  const item = page.locator('[data-answer-item="421"]')
  await item.locator('[data-answer-toggle="true"]').click()
  await item.getByRole('button', { name: 'Reverse', exact: true }).click()
  const needsQuestion = page.locator('[data-answer-error="sort_answer_needs_question"]')
  await expect(needsQuestion).toBeVisible()
  await expect(needsQuestion).toContainText('whether the holo is special')
  await expect(item.locator('[data-answer-control="special"] button').first()).toBeFocused()

  await item.getByRole('button', { name: 'Not special', exact: true }).click()
  await expect(page.locator('[data-answer-error="sort_answer_ticked"]')).toContainText(
    'That card is ticked, so its answer cannot be changed.',
  )

  await item.getByRole('button', { name: 'LP', exact: true }).click()
  await expect(page.locator('[data-answer-error="stale_rev"]')).toContainText(
    'The sort changed while you were editing.',
  )

  await item.getByRole('button', { name: 'MP', exact: true }).click()
  await expect(page.locator('[data-answer-error="sort_answer_filed"]')).toContainText(
    'This scan is already in your collection.',
  )
  expect(writes.length).toBe(4)

  await page.locator('[data-answers-back="true"]').click()
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
})

test('filling and unticking a spread uses one ordered bulk tick request', async ({ page }) => {
  const choices = { _stage: 'list' }
  let rev = 1
  let ticks = {}
  const bulkCalls = []
  const singleCalls = []
  const tasks = [
    pocketTask('put:432', 432, 'Second Card', {
      kind: 'pocket', binder_id: 4, page: 1, slot: 1,
    }, { after: ['put:431'] }),
    pocketTask('put:431', 431, 'First Card', {
      kind: 'pocket', binder_id: 4, page: 1, slot: 2,
    }),
  ]
  const getView = () => ({
    job_id: 95, status: 'open', rev,
    choices: { ...choices },
    items: [sortItem(431, 0, 'First Card'), sortItem(432, 1, 'Second Card')],
    verdicts: {}, questions: [], places: {},
    plan: { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks },
    ticks: { ...ticks },
    answers: [],
  })
  await mountGuide(page, {
    jobId: 95,
    getView,
    applyTick: body => { singleCalls.push(body) },
    applyBulkTick: body => {
      bulkCalls.push(body)
      if (body.on) {
        let second = 1
        for (const taskId of body.task_ids) {
          ticks[taskId] = {
            task_id: taskId, on: true,
            at: `2026-12-30T08:00:0${second++}`,
          }
        }
      } else {
        const next = { ...ticks }
        for (const taskId of body.task_ids) delete next[taskId]
        ticks = next
      }
      rev += 1
      return null
    },
  })
  await page.goto('/sort/95')
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 1–2' })).toBeVisible()
  await page.locator('[data-fill-spread="true"]').click()
  await expect.poll(() => bulkCalls.length).toBe(1)
  expect(bulkCalls[0]).toEqual({
    task_ids: ['put:431', 'put:432'],
    on: true,
    rev: 1,
  })
  expect(singleCalls).toHaveLength(0)

  await page.getByRole('button', { name: 'Red Binder, pages 1–2' }).click()
  await expect(page.locator('[data-untick-spread="true"]')).toBeVisible()
  await page.locator('[data-untick-spread="true"]').click()
  await expect.poll(() => bulkCalls.length).toBe(2)
  expect(bulkCalls[1]).toEqual({
    task_ids: ['put:432', 'put:431'],
    on: false,
    rev: 2,
  })
})

test('a failed bulk tick names the failing card and keeps every tick unchanged', async ({ page }) => {
  const choices = { _stage: 'list' }
  const bulkCalls = []
  let mode = 'fail'
  const tasks = [
    pocketTask('put:441', 441, 'First Card', {
      kind: 'pocket', binder_id: 4, page: 1, slot: 1,
    }),
    pocketTask('put:442', 442, 'Second Card', {
      kind: 'pocket', binder_id: 4, page: 1, slot: 2,
    }),
  ]
  const getView = () => ({
    job_id: 96, status: 'open', rev: 1,
    choices: { ...choices },
    items: [sortItem(441, 0, 'First Card'), sortItem(442, 1, 'Second Card')],
    verdicts: {}, questions: [], places: {},
    plan: { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks },
    ticks: {},
    answers: [],
  })
  await mountGuide(page, {
    jobId: 96,
    getView,
    applyBulkTick: body => {
      bulkCalls.push(body)
      if (mode === 'fail') {
        return {
          status: 409,
          body: {
            detail: {
              code: 'pocket_taken',
              message: 'That pocket is no longer empty. Nothing was changed.',
              task_id: 'put:442',
            },
          },
        }
      }
      return {
        status: 409,
        body: { detail: { code: 'stale_rev', rev: 2, message: 'The sort changed.' } },
      }
    },
  })
  await page.goto('/sort/96')
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 1–2' })).toBeVisible()
  await page.locator('[data-fill-spread="true"]').click()
  await expect(page.locator('[data-sort-task="put:442"]')).toContainText(
    'Could not move Second Card. That pocket is no longer empty.',
  )
  await expect(page.getByRole('alert').filter({ hasText: 'Could not move Second Card.' }).first())
    .toBeVisible()
  await expect(page.locator('[data-sort-ticked="true"]')).toHaveCount(0)

  mode = 'stale'
  await page.locator('[data-fill-spread="true"]').click()
  await expect.poll(() => bulkCalls.length).toBe(2)
  await expect(page.getByRole('alert').filter({ hasText: 'The sort was out of date.' }).first())
    .toBeVisible()
})

test('a blocked pocket says which page to do first and fill does not send a partial tick', async ({ page }) => {
  const choices = { _stage: 'list' }
  const bulkCalls = []
  const tasks = [
    pocketTask('put:451', 451, 'Blocked Card', {
      kind: 'pocket', binder_id: 4, page: 1, slot: 1,
    }, { after: ['put:452'] }),
    pocketTask('put:452', 452, 'Earlier Card', {
      kind: 'pocket', binder_id: 6, page: 1, slot: 1,
    }),
  ]
  const getView = () => ({
    job_id: 97, status: 'open', rev: 1,
    choices: { ...choices },
    items: [sortItem(451, 0, 'Blocked Card'), sortItem(452, 1, 'Earlier Card')],
    verdicts: {}, questions: [], places: {},
    plan: { v: 1, frozen_at: 'fixed', holdBinderId: 3, boxBinderId: 5, tasks },
    ticks: {},
    answers: [],
  })
  await mountGuide(page, {
    jobId: 97,
    getView,
    applyBulkTick: body => { bulkCalls.push(body); return null },
  })
  await page.goto('/sort/97')
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 1–2' })).toBeVisible()
  const blockedText = 'First move Earlier Card (Black Binder · Page 1, pocket 1)'
  await expect(page.locator('[data-sort-task="put:451"]')).toContainText(blockedText)
  await expect(page.locator('[data-task-id="put:451"] button')).toHaveAttribute(
    'aria-label',
    /First move Earlier Card \(Black Binder · Page 1, pocket 1\)/,
  )
  await page.locator('[data-fill-spread="true"]').click()
  await expect(page.getByRole('alert').filter({
    hasText: blockedText,
  }).first()).toBeVisible()
  expect(bulkCalls).toHaveLength(0)
})
