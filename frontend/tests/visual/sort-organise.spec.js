import { expect, test } from '@playwright/test'

const PLACEHOLDER_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="16" y="16" width="218" height="318" rx="12" fill="#b45309"/></svg>'

const SECTIONS = [
  { section: 'fire', pages: 4 },
  { section: 'water', pages: 2 },
  { section: 'grass', pages: 2 },
]

const ORGANISE_BINDERS = [
  { id: 3, name: 'Red Binder', color: '#EE1515', cards: 9 },
  { id: 4, name: 'Blue Binder', color: '#3B82F6', cards: 4 },
]

function sortBinder({ id, name, color, pages = 4, rows = 3, columns = 4 }) {
  const layout = pages ? { page_count: pages, rows, columns } : null
  return {
    id,
    name,
    color,
    layout,
    protected: false,
    pages: layout
      ? Array.from({ length: pages }, (_, index) => ({
        page: index + 1,
        section: id === 7 && index < 4 ? 'fire' : null,
        placed: 0,
        wished: 0,
      }))
      : [],
  }
}

const SORT_BINDERS = [
  sortBinder({ id: 3, name: 'Red Binder', color: '#EE1515', pages: 40 }),
  sortBinder({ id: 4, name: 'Blue Binder', color: '#3B82F6', pages: 20 }),
  sortBinder({ id: 5, name: 'Starting Binder', color: '#EAB308', pages: 10 }),
  sortBinder({ id: 6, name: 'Singles Box', color: '#22C55E', pages: null }),
  sortBinder({ id: 7, name: 'Black Binder', color: '#111111', pages: 40, rows: 5, columns: 4 }),
]

function makeTask({
  id, name, cardId, from, to, reason = null, after = [],
}) {
  return {
    id: `organise:${id}`,
    unit_key: `unit:${id}`,
    item_id: null,
    card_id: cardId,
    card: { card_id: cardId, name, images_small: `/api/images/card/${cardId}/small` },
    copy: {
      copy_id: id, item_id: 100 + id.length, card_id: cardId, name, has_scan_photo: false,
    },
    from,
    to,
    section: 'fire',
    reason,
    member_key: `member:${id}`,
    after,
  }
}

const DEFAULT_TASKS = [
  makeTask({
    id: 'copy-1',
    name: 'Ember Buddy',
    cardId: 'card-ember',
    from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 2, slot: 1 },
    to: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 3, slot: 5 },
  }),
  makeTask({
    id: 'copy-2',
    name: 'Tide Pals',
    cardId: 'card-tide',
    from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 4, slot: 2 },
    to: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 1, slot: 1 },
  }),
  makeTask({
    id: 'copy-3',
    name: 'Leafy Folk',
    cardId: 'card-leaf',
    from: { kind: 'pocket', binder_id: 4, binder_name: 'Blue Binder', page: 1, slot: 1 },
    to: { kind: 'box', binder_id: 6 },
    reason: 'lone',
  }),
  makeTask({
    id: 'copy-4',
    name: 'Odd Spark',
    cardId: 'card-odd',
    from: { kind: 'not_placed', binder_id: 3, binder_name: 'Red Binder' },
    to: { kind: 'hold', binder_id: 5 },
    reason: 'extra',
  }),
  makeTask({
    id: 'copy-5',
    name: 'Second Spark',
    cardId: 'card-second',
    from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 2, slot: 2 },
    to: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 3, slot: 6 },
    after: ['organise:copy-1'],
  }),
]

const LONG_TASK = makeTask({
  id: 'copy-long',
  name: 'Extraordinarily Long Demo Card Name That Should Wrap Nicely',
  cardId: 'card-long',
  from: { kind: 'pocket', binder_id: 4, binder_name: 'Blue Binder', page: 1, slot: 2 },
  to: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 2, slot: 1 },
})

function buildPreview() {
  return {
    counts: { place: 3, box: 1, hold: 1, left: 2 },
    sections: [
      {
        section: 'fire',
        cards: 2,
        pages: [
          {
            binder_id: 7,
            binder_name: 'Black Binder',
            page: 3,
            rows: 2,
            columns: 2,
            slots: [
              {
                slot: 1, card_id: 'card-ember', name: 'Ember Buddy',
                images_small: '/api/images/card/card-ember/small', state: 'new',
              },
              {
                slot: 2, card_id: 'card-there', name: 'Already There',
                images_small: null, state: 'there',
              },
              {
                slot: 3, card_id: 'card-wanted', name: 'Wanted Card',
                images_small: null, state: 'wanted',
              },
            ],
          },
        ],
      },
    ],
    left: [
      { reason: 'full', cards: [{ card_id: 'card-full', name: 'Full Family', location: {} }] },
      { reason: 'blocked', cards: [{ card_id: 'card-blocked', name: 'Blocked Buddy', location: {} }] },
      { reason: 'better', cards: [{ card_id: 'card-better', name: 'Better Copy', location: {} }] },
      { reason: 'unknown', cards: [{ card_id: 'card-unknown', name: 'Unknown Place', location: {} }] },
      { reason: 'colour', cards: [{ card_id: 'card-colour', name: 'Colourless Pal', location: {} }] },
      { reason: 'no_pages', cards: [{ card_id: 'card-nopages', name: 'No Pages Card', location: {} }] },
      { reason: 'not_chosen', cards: [{ card_id: 'card-notchosen', name: 'Not Chosen Card', location: {} }] },
    ],
    holos: [
      { copy_id: 'copy-holo-1', card_id: 'card-holo', name: 'Shiny Spark', images_small: null },
    ],
    colours: [
      { key: 'line-1', name: 'Mystery Mon', lang: 'en' },
    ],
    moves_others: [
      { card_id: 'card-other', name: 'Helper Buddy', location: {} },
    ],
  }
}

function makeManyTasks() {
  const tasks = []
  const ticks = []
  for (let group = 1; group <= 35; group += 1) {
    for (let index = 1; index <= 20; index += 1) {
      const id = `many-${group}-${index}`
      const task = makeTask({
        id,
        name: `Card ${group}-${index}`,
        cardId: `card-${id}`,
        from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: group, slot: index },
        to: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: group, slot: index },
      })
      tasks.push(task)
      if (group < 35) ticks.push(task.id)
    }
  }
  return { tasks, ticks }
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function taskRow(page, name) {
  return page.locator('[data-sort-task]').filter({ hasText: name })
}

function tickButton(page, name) {
  return taskRow(page, name).locator('button[aria-pressed]').first()
}

async function install(page, options = {}) {
  const sortEnabled = options.sortEnabled !== false
  const setupReady = options.setupReady !== false
  const sections = options.sections ?? SECTIONS
  const tasks = [...(options.tasks || DEFAULT_TASKS), ...(options.extraTasks || [])]
  const organiseRequests = []
  const tickWrites = []
  const startWrites = []
  const finishWrites = []
  const previewWrites = []
  let serverTicks = new Set((options.initialTicks || []).map(String))
  let rev = 1
  let openList = Boolean(options.open)
  let stale = Boolean(options.staleOnce)
  let changedState = {}
  const tickConflict = { ...(options.tickConflict || {}) }
  const changedOnTick = { ...(options.changedOnTick || {}) }

  function listView() {
    return {
      status: 'open',
      rev,
      source: { binder_ids: [3] },
      tasks: tasks.map(task => ({ ...task })),
      left: [
        {
          reason: 'full',
          cards: [{
            card_id: 'card-full', name: 'Full Family',
            location: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 1, slot: 2 },
          }],
        },
        {
          reason: 'blocked',
          cards: [{
            card_id: 'card-blocked', name: 'Blocked Buddy',
            location: { kind: 'not_placed', binder_id: 3, binder_name: 'Red Binder' },
          }],
        },
      ],
      ticks: Array.from(serverTicks),
    }
  }

  await page.addInitScript(() => {
    localStorage.setItem('token', 'synthetic-test-token')
    localStorage.setItem('app_language', 'en')
  })

  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    const body = method === 'GET' || method === 'HEAD' ? null : request.postDataJSON()

    if (path.startsWith('/api/images/')) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: PLACEHOLDER_SVG })
    }

    if (path === '/api/sort/organise' || path.startsWith('/api/sort/organise/')) {
      organiseRequests.push({ method, path, body })
    }

    if (path === '/api/settings/' || path === '/api/settings') {
      return json({
        language: 'en',
        price_primary: 'trend',
        currency: 'EUR',
        sort_cards_enabled: sortEnabled ? 'true' : 'false',
        holo_effects_enabled: 'false',
      })
    }
    if (path === '/api/auth/mode') return json({ multi_user: true })
    if (path === '/api/auth/me') {
      return json({
        id: 1, username: 'Placeholder Trainer', role: 'admin', is_active: true, must_change_password: false,
      })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    if (path === '/api/collection/unfiled-summary') return json({ copies: 0, value: 0 })

    if (path === '/api/sort/binders' && method === 'GET') {
      return json({
        binders: SORT_BINDERS,
        room: {},
        spares: {},
        roomTarget: 4,
        boxBinderName: 'Singles Box',
      })
    }
    const layoutMatch = path.match(/^\/api\/binders\/(\d+)\/layout$/)
    if (layoutMatch && method === 'GET') {
      const binder = SORT_BINDERS.find(item => Number(item.id) === Number(layoutMatch[1]))
      return json({
        binder_id: Number(layoutMatch[1]),
        layout: binder?.layout ? { ...binder.layout, first_page_single: false } : null,
        placements: [],
        entries: [],
        wishes: [],
      })
    }
    if (path === '/api/sort/setup' && method === 'GET') {
      return json({
        holdBinderId: 5, boxBinderId: 6, variant: '', condition: 'NM', room: 4,
      })
    }
    if (path === '/api/sort/jobs' && method === 'GET') return json({ jobs: [] })

    if (path === '/api/sort/organise' && method === 'GET') {
      return json({
        setup_ready: setupReady,
        binders: ORGANISE_BINDERS,
        sections,
        open: openList ? listView() : null,
      })
    }
    if (path === '/api/sort/organise/preview' && method === 'POST') {
      previewWrites.push(body)
      return json(buildPreview())
    }
    if (path === '/api/sort/organise/start' && method === 'POST') {
      startWrites.push(body)
      if (openList) {
        return json({ detail: { code: 'organise_open_exists', message: 'An organise list is already open.' } }, 409)
      }
      openList = true
      return json(listView())
    }
    if (path === '/api/sort/organise/ticks' && method === 'POST') {
      tickWrites.push(body)
      const taskId = String(body?.task_id)
      if (stale) {
        stale = false
        rev += 1
        return json({ detail: { code: 'stale_rev', message: 'List changed.' } }, 409)
      }
      if (body?.rev !== rev) {
        return json({ detail: { code: 'stale_rev', message: 'List changed.' } }, 409)
      }
      if (tickConflict[taskId]) {
        return json({ detail: { code: 'organise_conflict', message: tickConflict[taskId] } }, 409)
      }
      if (body.on) serverTicks.add(taskId)
      else serverTicks.delete(taskId)
      rev += 1
      changedState = body.on && changedOnTick[taskId]
        ? { [taskId]: changedOnTick[taskId] }
        : {}
      return json({ rev, ticks: Array.from(serverTicks), changed: changedState })
    }
    if (path === '/api/sort/organise/finish' && method === 'POST') {
      finishWrites.push(body)
      if (options.finishFailure) {
        return json({ detail: { code: 'finish_failed', message: 'The list could not be finished. Try again.' } }, 500)
      }
      if (options.alreadyFinished) {
        return json({ detail: { code: 'organise_not_started', message: 'There is no open organise list.' } }, 409)
      }
      if (body?.rev !== rev) {
        return json({ detail: { code: 'stale_rev', message: 'List changed.' } }, 409)
      }
      openList = false
      return json({ ok: true })
    }

    return json([])
  })

  return {
    organiseRequests,
    previewWrites,
    startWrites,
    tickWrites,
    finishWrites,
    setOpen(value) { openList = Boolean(value) },
  }
}

async function openTicks(page, installOptions = {}) {
  const fixture = await install(page, { open: true, ...installOptions })
  await page.goto('/sort/organise')
  await expect(page.getByText('You can leave and come back. Your place is saved.')).toBeVisible()
  return fixture
}

async function goToPreview(page, fixture) {
  await page.goto('/sort/organise')
  await expect(page.getByRole('heading', { name: 'Organise my cards' })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Fire/ })).toHaveAttribute('aria-pressed', 'true')
  const binder = page.getByRole('button', { name: /Red Binder/ })
  await expect(binder).toHaveAttribute('aria-pressed', 'false')
  await binder.click()
  await expect(binder).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Show me the plan' }).click()
  await expect(page.getByText('Nothing has moved yet.')).toBeVisible()
  return fixture
}

test('choose, preview, start, tick and untick send the expected request bodies', async ({ page }) => {
  const fixture = await install(page)
  await goToPreview(page, fixture)

  expect(fixture.previewWrites).toHaveLength(1)
  expect(fixture.previewWrites[0]).toEqual({
    binder_ids: [3],
    sections: ['fire', 'water', 'grass'],
    special_copy_ids: [],
    answers: {},
    ordered_swaps: {},
    add_wishes: true,
  })
  await expect(page.getByRole('button', { name: 'Fire 2 cards' })).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByText('Into sections')).toBeVisible()
  await expect(page.getByText('Singles box')).toBeVisible()
  await expect(page.getByText('Starting Binder')).toBeVisible()
  await expect(page.getByText('Staying put')).toBeVisible()

  await page.getByRole('button', { name: 'Start with 5 cards' }).click()
  await expect(page.getByText('You can leave and come back. Your place is saved.')).toBeVisible()
  expect(fixture.startWrites).toHaveLength(1)
  expect(fixture.startWrites[0]).toEqual(fixture.previewWrites[0])
  await expect(page.getByRole('heading', { name: 'Black Binder, pages 1–2' })).toBeVisible()
  await page.getByRole('button', { name: /Black Binder, pages 3–4/ }).click()

  const row = tickButton(page, 'Ember Buddy')
  await expect(row).toHaveAttribute('aria-pressed', 'false')
  await row.click()
  await expect(row).toHaveAttribute('aria-pressed', 'true')
  await expect(row).toBeEnabled()
  expect(fixture.tickWrites[0]).toEqual({ task_id: 'organise:copy-1', on: true, rev: 1 })

  await row.click()
  await expect(row).toHaveAttribute('aria-pressed', 'false')
  expect(fixture.tickWrites[1]).toEqual({ task_id: 'organise:copy-1', on: false, rev: 2 })
  await expect(page.getByRole('heading', { name: 'Black Binder, pages 3–4' })).toBeVisible()
  expect(fixture.organiseRequests.filter(request => request.method === 'GET')).toHaveLength(1)
})

test('control: opening the preview and going back sends no start or tick request', async ({ page }) => {
  const fixture = await install(page)
  await goToPreview(page, fixture)
  await page.getByRole('button', { name: 'Back' }).click()
  await expect(page.getByRole('button', { name: 'Show me the plan' })).toBeVisible()
  expect(fixture.startWrites).toHaveLength(0)
  expect(fixture.tickWrites).toHaveLength(0)
  const paths = fixture.organiseRequests.map(request => `${request.method} ${request.path}`)
  expect(paths).toEqual([
    'GET /api/sort/organise',
    'POST /api/sort/organise/preview',
  ])
})

test('ticking a holo disables Start until Update plan and Start carries special_copy_ids', async ({ page }) => {
  const fixture = await install(page)
  await goToPreview(page, fixture)
  const start = page.getByRole('button', { name: 'Start with 5 cards' })
  await expect(start).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Update plan' })).toHaveCount(0)

  await page.getByRole('button', { name: 'Which holos are special?' }).click()
  const holo = page.getByRole('button', { name: /^Shiny Spark/ })
  await expect(holo).toHaveAttribute('aria-pressed', 'false')
  await holo.click()
  await expect(holo).toHaveAttribute('aria-pressed', 'true')
  await expect(start).toBeDisabled()
  await page.getByRole('button', { name: 'Update plan' }).click()
  await expect(start).toBeEnabled()

  expect(fixture.previewWrites).toHaveLength(2)
  expect(fixture.previewWrites[0].special_copy_ids).toEqual([])
  expect(fixture.previewWrites[1].special_copy_ids).toEqual(['copy-holo-1'])

  await start.click()
  await expect(page.getByText('You can leave and come back. Your place is saved.')).toBeVisible()
  expect(fixture.startWrites[0].special_copy_ids).toEqual(['copy-holo-1'])
})

test('spreads show real origins and keep box, holding and staying decisions', async ({ page }) => {
  await openTicks(page, {
    extraViews: true,
  })
  await expect(page.getByText('0 of 5 moved')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Black Binder, pages 1–2' })).toBeVisible()
  await expect(page.getByRole('button', { name: /Black Binder, pages 1–2/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /Black Binder, pages 3–4/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /Box check/ })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Take from Red Binder' })).toBeVisible()
  await expect(taskRow(page, 'Tide Pals')).toContainText('Page 4, pocket 2')

  await page.getByRole('button', { name: /Black Binder, pages 3–4/ }).click()
  await expect(page.locator('[data-sort-task="organise:copy-1"]')).toContainText('Page 2, pocket 1')
  await expect(taskRow(page, 'Second Spark')).toContainText('Page 2, pocket 2')

  await page.getByRole('button', { name: /Box check/ }).click()
  await expect(page.getByRole('heading', { name: 'Cards going to Starting Binder' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Cards going to Singles Box' })).toBeVisible()
  await expect(taskRow(page, 'Leafy Folk')).toContainText('Singles Box')
  await expect(taskRow(page, 'Odd Spark')).toContainText('Starting Binder')
  await expect(page.locator('[data-sort-staying]')).toHaveCount(2)
  await expect(page.locator('[data-sort-staying]').first()).toContainText('Full Family')
})

test('a 409 on one tick shows the server message on that row and leaves other rows working', async ({ page }) => {
  const fixture = await openTicks(page, {
    tickConflict: { 'organise:copy-2': 'That pocket is now full.' },
  })
  const tideRow = taskRow(page, 'Tide Pals')
  const tideButton = tickButton(page, 'Tide Pals')
  await tideButton.click()
  await expect(tideRow.getByRole('alert')).toBeVisible()
  await expect(tideRow.getByRole('alert')).toContainText('That pocket is now full.')
  await expect(tideButton).toHaveAttribute('aria-pressed', 'false')
  await expect(tideButton).toBeEnabled()

  await page.getByRole('button', { name: /Black Binder, pages 3–4/ }).click()
  const ember = tickButton(page, 'Ember Buddy')
  await ember.click()
  await expect(ember).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: /Black Binder, pages 1–2/ }).click()
  await expect(tideButton).toHaveAttribute('aria-pressed', 'false')
  expect(fixture.tickWrites.map(write => write.task_id)).toEqual([
    'organise:copy-2',
    'organise:copy-1',
  ])
})

test('reloading with an open list goes straight to the tick list with ticks kept', async ({ page }) => {
  const fixture = await openTicks(page, { initialTicks: ['organise:copy-1'] })
  expect(fixture.organiseRequests.filter(request => request.method === 'GET')).toHaveLength(1)
  await expect(page.getByRole('button', { name: 'Show me the plan' })).toHaveCount(0)
  await expect(page.getByText('1 of 5 moved')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Black Binder, pages 1–2' })).toBeVisible()
  await expect(tickButton(page, 'Tide Pals')).toHaveAttribute('aria-pressed', 'false')
  await page.getByRole('button', { name: /Black Binder, pages 3–4/ }).click()
  await expect(tickButton(page, 'Ember Buddy')).toHaveAttribute('aria-pressed', 'true')
})

test('a row with after is disabled until its first card is ticked', async ({ page }) => {
  const fixture = await openTicks(page)
  await page.getByRole('button', { name: /Black Binder, pages 3–4/ }).click()
  const second = tickButton(page, 'Second Spark')
  const first = tickButton(page, 'Ember Buddy')
  await expect(second).toBeDisabled()
  await expect(taskRow(page, 'Second Spark')).toContainText('First move Ember Buddy')
  await expect(first).toBeEnabled()
  expect(fixture.tickWrites).toHaveLength(0)

  await first.click()
  await expect(first).toHaveAttribute('aria-pressed', 'true')
  await expect(second).toBeEnabled()
  await expect(taskRow(page, 'Second Spark')).not.toContainText('First move Ember Buddy')
  await second.click()
  await expect(second).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: /Black Binder, pages 3–4/ })).toHaveAttribute('data-step-complete', 'true')
  await expect(page.getByRole('button', { name: /^Next$/ })).toBeVisible()
  expect(fixture.tickWrites[1]).toEqual({ task_id: 'organise:copy-5', on: true, rev: 2 })
})

test('700 tasks render only open groups and a tick shows a result within one second', async ({ page }) => {
  const many = makeManyTasks()
  await openTicks(page, { tasks: many.tasks, initialTicks: many.ticks })
  await expect(page.getByRole('heading', { name: 'Black Binder, pages 35–36' })).toBeVisible()
  const rows = page.locator('[data-sort-task]')
  await expect(rows).toHaveCount(20)
  await expect(page.getByText('Card 1-1', { exact: true })).toHaveCount(0)

  const elapsed = await page.evaluate(async () => {
    const button = document.querySelector('[data-sort-task] button[aria-pressed]')
    const started = performance.now()
    button.click()
    for (let attempt = 0; attempt < 2000; attempt += 1) {
      if (button.getAttribute('aria-pressed') === 'true') return performance.now() - started
      await new Promise(resolve => setTimeout(resolve, 1))
    }
    return Number.POSITIVE_INFINITY
  })
  expect(elapsed).toBeLessThan(1000)
  await expect(rows.first().locator('button[aria-pressed]')).toHaveAttribute('aria-pressed', 'true')
})

test('no sideways scroll at 390 px and ticks are at least 44 px high', async ({ page }) => {
  const fixture = await install(page, { extraTasks: [LONG_TASK] })
  await page.goto('/sort/organise')
  await expect(page.getByRole('heading', { name: 'Organise my cards' })).toBeVisible()
  const noSidewaysScroll = async () => {
    const size = await page.evaluate(() => ({
      scroll: document.documentElement.scrollWidth,
      viewport: window.innerWidth,
    }))
    expect(size.scroll).toBeLessThanOrEqual(size.viewport + 1)
  }
  await noSidewaysScroll()
  await goToPreview(page, fixture)
  await noSidewaysScroll()
  await page.getByRole('button', { name: 'Start with 5 cards' }).click()
  await expect(page.getByText('You can leave and come back. Your place is saved.')).toBeVisible()
  await noSidewaysScroll()
  const heights = await page.locator('[data-sort-task] button[aria-pressed]').evaluateAll(elements => (
    elements.map(element => element.getBoundingClientRect().height)
  ))
  expect(heights.length).toBeGreaterThan(0)
  for (const height of heights) expect(height).toBeGreaterThanOrEqual(44)
})

test('control: with sorting off, /sort/organise redirects to /binders and sends no request', async ({ page }) => {
  const fixture = await install(page, { sortEnabled: false })
  await page.goto('/sort/organise')
  await expect(page).toHaveURL(/\/binders$/)
  expect(fixture.organiseRequests).toHaveLength(0)
})

test('stale_rev reloads the list and says so; changed shows the message and keeps the tick available', async ({ page }) => {
  const fixture = await openTicks(page, {
    staleOnce: true,
    changedOnTick: { 'organise:copy-2': 'pocket_changed' },
  })
  const tide = tickButton(page, 'Tide Pals')
  await tide.click()
  await expect(page.getByRole('status').filter({ hasText: 'This list was out of date. It has been reloaded.' })).toBeVisible()
  await expect(tide).toHaveAttribute('aria-pressed', 'false')
  expect(fixture.organiseRequests.filter(request => request.method === 'GET')).toHaveLength(2)

  await tide.click()
  await expect(tide).toHaveAttribute('aria-pressed', 'true')
  const tideRow = taskRow(page, 'Tide Pals')
  await expect(tideRow).toContainText(
    'This card or pocket has changed. Leave it, and run Organise again later.',
  )
  await expect(tide).toBeEnabled()
  await page.getByRole('button', { name: /Box check/ }).click()
  await expect(page.getByText('Staying where they are')).toBeVisible()
})

test('preview shows colours, reasons and moves_others; colour answers update the plan and start body', async ({ page }) => {
  const fixture = await install(page)
  await goToPreview(page, fixture)
  await expect(page.getByRole('heading', { name: 'Which colour?' })).toBeVisible()
  await expect(page.getByText('Also moves 1 cards from other places to keep families together')).toBeVisible()
  await expect(page.getByText('Helper Buddy', { exact: true })).toBeVisible()
  for (const text of [
    'No room in the section',
    "Its family can't be moved",
    'Better than the copy already filed. Compare them yourself',
    "The app can't tell where it belongs",
    'No pages for its section',
    'Section not chosen',
  ]) {
    await expect(page.getByText(text, { exact: true })).toBeVisible()
  }

  const start = page.getByRole('button', { name: 'Start with 5 cards' })
  await expect(start).toBeEnabled()
  const colourGroup = page.getByRole('group', { name: 'Which colour is Mystery Mon' })
  await colourGroup.getByRole('button', { name: 'Water', exact: true }).click()
  await expect(start).toBeDisabled()
  await page.getByRole('button', { name: 'Update plan' }).click()
  await expect(start).toBeEnabled()
  expect(fixture.previewWrites[1].answers).toEqual({ 'line-1:en': 'water' })
  await start.click()
  await expect(page.getByText('You can leave and come back. Your place is saved.')).toBeVisible()
  expect(fixture.startWrites[0].answers).toEqual({ 'line-1:en': 'water' })
})

test('preview sections start closed and lazy-load their page grid when opened', async ({ page }) => {
  const fixture = await install(page)
  await goToPreview(page, fixture)
  await expect(page.getByText('Black Binder · Page 3', { exact: true })).toHaveCount(0)
  await expect(page.getByText('Arriving', { exact: true })).toBeVisible()
  await expect(page.getByText('Already there', { exact: true })).toBeVisible()
  await expect(page.getByText('Wanted', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: /^Fire.*cards$/ }).click()
  await expect(page.getByText('Black Binder · Page 3', { exact: true })).toBeVisible()
  const lazyImages = page.locator('img[loading="lazy"]')
  expect(await lazyImages.count()).toBeGreaterThan(0)
})

test('finish confirms both messages, posts rev and returns to binders', async ({ page }) => {
  const fixture = await openTicks(page)
  await page.getByRole('button', { name: /Box check/ }).click()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('5 cards stay where they are.')
  await expect(dialog).toContainText("You can't untick after finishing.")
  await dialog.getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(page).toHaveURL(/\/binders$/)
  await expect(page.getByText('Organise list finished. Your cards are filed.').first()).toBeVisible()
  expect(fixture.finishWrites).toEqual([{ rev: 1 }])
})

test('finish shows an error and stays when the request fails', async ({ page }) => {
  const fixture = await openTicks(page, { finishFailure: true })
  await page.getByRole('button', { name: /Box check/ }).click()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(page).toHaveURL(/\/sort\/organise$/)
  await expect(page.getByText('The list could not be finished. Try again.').first()).toBeVisible()
  expect(fixture.finishWrites).toHaveLength(1)
})

test('finishing an already-closed organise list still leaves the flow', async ({ page }) => {
  const fixture = await openTicks(page, { alreadyFinished: true })
  await page.getByRole('button', { name: /Box check/ }).click()
  await page.getByRole('button', { name: 'Finish', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Finish', exact: true }).click()
  await expect(page).toHaveURL(/\/binders$/)
  await expect(page.getByText('Organise list finished. Your cards are filed.').first()).toBeVisible()
  expect(fixture.finishWrites).toHaveLength(1)
})

test('links reach organise and an open list switches the start card to Continue organising', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/sort')
  const organiseLink = page.getByRole('link', { name: /Organise my cards/ })
  await expect(organiseLink).toBeVisible()
  await expect(page.getByText('Move cards you already have into your sections.')).toBeVisible()
  await expect(organiseLink).toHaveAttribute('href', '/sort/organise')

  await page.goto('/sort/sections')
  await expect(page.getByRole('link', { name: 'Organise my cards' })).toBeVisible()

  fixture.setOpen(true)
  await page.goto('/sort')
  await expect(page.getByRole('link', { name: /Continue organising/ })).toBeVisible()
})

test('setup not ready and missing sections explain what to do first', async ({ page }) => {
  await install(page, { setupReady: false })
  await page.goto('/sort/organise')
  await expect(page.getByText('Set up sorting before organising your cards.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Sort setup' })).toHaveAttribute('href', '/sort')
  await expect(page.getByRole('button', { name: 'Show me the plan' })).toBeDisabled()
})

test('no reserved sections links to the sections screen', async ({ page }) => {
  await install(page, { sections: [] })
  await page.goto('/sort/organise')
  await expect(page.getByText('No binder pages have a section yet.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Set up sections' })).toHaveAttribute('href', '/sort/sections')
  await expect(page.getByRole('button', { name: 'Show me the plan' })).toBeDisabled()
})
