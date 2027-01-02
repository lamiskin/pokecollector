import { expect, test } from '@playwright/test'

function makeBinder({ id, name, color, pages, columns = 4, rows = 3 }) {
  const layout = pages ? { page_count: pages, rows, columns } : null
  return {
    id, name, color, layout, protected: false,
    ordered: null,
    pages: layout
      ? Array.from({ length: pages }, (_, index) => ({
        page: index + 1, section: null, placed: 0, wished: 0,
      }))
      : [],
  }
}

function serializeBinder(binder, marks, ordered) {
  const layout = binder.layout
  if (!layout) return { ...binder, ordered: null, pages: [] }
  return {
    ...binder,
    ordered,
    pages: Array.from({ length: layout.page_count }, (_, index) => {
      const page = index + 1
      return {
        page,
        section: marks[page] ?? null,
        placed: 0,
        wished: 0,
      }
    }),
  }
}

async function installSections(page) {
  const red = makeBinder({ id: 3, name: 'Red Binder', color: '#EE1515', pages: 40, columns: 4, rows: 3 })
  const marks = { 3: { 2: 'fire' } }
  const ordered = { 3: null }
  const writes = []
  const sections = [
    'grass', 'fire', 'water', 'lightning', 'psychic', 'fighting',
    'darkness', 'metal', 'dragon', 'colorless', 'ex', 'supporters',
    'items', 'tools', 'stadiums', 'energy', 'ordered',
  ]
  await page.addInitScript(() => {
    localStorage.setItem('token', 'synthetic-test-token')
    localStorage.setItem('app_language', 'en')
  })
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/sort/binders') {
      return json({
        binders: [serializeBinder(red, marks[3], ordered[3])],
        room: {},
        spares: {},
        roomTarget: 4,
        boxBinderName: 'Shoebox',
        sections,
      })
    }
    if (path.startsWith('/api/sort/binders/') && request.method() === 'PATCH') {
      const body = request.postDataJSON()
      writes.push(body)
      if (body.pages) {
        for (const [rawPage, section] of Object.entries(body.pages)) {
          if (rawPage === '_ordered') continue
          if (section === null) delete marks[3][rawPage]
          else marks[3][rawPage] = section
        }
      }
      const orderedPages = Object.entries(marks[3])
        .filter(([, section]) => section === 'ordered')
        .map(([rawPage]) => Number(rawPage))
        .sort((a, b) => a - b)
      if (body.ordered !== undefined) {
        ordered[3] = body.ordered && orderedPages.length
          ? { pages: orderedPages, dex: body.ordered.dex, label: body.ordered.label }
          : null
      } else if (!orderedPages.length) {
        ordered[3] = null
      } else if (ordered[3]) {
        ordered[3] = { ...ordered[3], pages: orderedPages }
      }
      return json(serializeBinder(red, marks[3], ordered[3]))
    }
    if (path === '/api/settings/') {
      return json({
        language: 'en', price_primary: 'trend', currency: 'EUR',
        sort_cards_enabled: 'true', holo_effects_enabled: 'false',
      })
    }
    if (path === '/api/auth/mode') return json({ multi_user: true })
    if (path === '/api/auth/me') {
      return json({ id: 1, username: 'Placeholder Trainer', role: 'admin', is_active: true, must_change_password: false })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    return json([])
  })
  return { writes }
}

test('ordered mark opens the range panel, shows the range chip and clears with the last page', async ({ page, isMobile }) => {
  const fixture = await installSections(page)
  await page.goto('/sort/sections')
  await expect(page.getByRole('heading', { name: 'Binder sections' })).toBeVisible()
  const orderedChoice = page.getByRole('button', { name: 'Ordered', exact: true })
  await expect(orderedChoice).toBeVisible()
  await orderedChoice.click()
  const page1 = page.locator('button[aria-label^="Page 1,"]')
  await page1.click()
  await expect(page.getByRole('heading', { name: 'Ordered section' })).toBeVisible()
  await page.getByLabel('Label').fill('Kanto 1–151')
  await page.getByLabel('Dex from').fill('1')
  await page.getByLabel('Dex to').fill('151')
  await expect.poll(() => fixture.writes.length).toBeGreaterThanOrEqual(1)
  const saved = fixture.writes[fixture.writes.length - 1]
  expect(saved.pages).toEqual({ 1: 'ordered' })
  expect(saved.ordered).toEqual({ dex: [1, 151], label: 'Kanto 1–151' })
  await expect(page1).toHaveAttribute('aria-label', /Page 1, Kanto 1–151/)
  await expect(page1.getByText('Kanto 1–151')).toBeVisible()

  // Clearing the last ordered page removes _ordered and hides the panel.
  await page1.click()
  await expect.poll(() => fixture.writes.length).toBeGreaterThanOrEqual(2)
  const cleared = fixture.writes[fixture.writes.length - 1]
  expect(cleared.pages).toEqual({ 1: null })
  await expect(page.getByRole('heading', { name: 'Ordered section' })).toHaveCount(0)
  await expect(page1).toHaveAttribute('aria-label', /Page 1, not marked/)
  if (isMobile) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  }
})

function orderedGuideView(choices, withPlan = false) {
  const action = choices['201']?.ordered_action
  const record = {
    item_id: 201, position: 0, card_id: 'card-demo_en', tcg_card_id: 'card-demo',
    name: 'Demo Sprout', lang: 'en', rarity: 'Common', variant: 'Normal',
    condition: 'NM', section: 'fire', member_key: '4',
    images_small: '/api/images/card/card-demo_en/small',
    images_large: '/api/images/card/card-demo_en/large',
    verdict: 'new', question: null, question_id: null, reason: null,
    unit_key: 'line:4:en', chosen_copy: null, copies: [],
    ordered: {
      dex: 4, label: 'Kanto 1–151', binder_id: 4, page: 1, slot: 4,
      action: action || null,
    },
    place: null,
  }
  const questions = []
  if (!action) {
    questions.push({
      id: 'ordered_slot', type: 'ordered_slot', item_id: 201, item_ids: [201],
      rows: [{
        item_id: 201, card_id: 'card-demo_en', name: 'Demo Sprout',
        section: 'fire', dex: 4, label: 'Kanto 1–151',
        binder_id: 4, page: 1, slot: 4, chosen: null,
        after: { binder_id: 4, page: 2, slot: 1 },
      }],
    })
  } else if (action === 'after') {
    record.ordered.action = 'after'
    record.place = {
      binder_id: 4, page: 2, slot: 1, slots: [1], moves: [],
      ordered: { dex: 4, label: 'Kanto 1–151' },
    }
  } else if (action === 'hold') {
    record.ordered.action = 'hold'
    record.ordered_action = 'hold'
  } else {
    record.place = { binder_id: 4, page: 2, slot: 1, slots: [1], moves: [] }
  }
  const plan = withPlan ? {
    v: 1, holdBinderId: 3, boxBinderId: 5,
    tasks: [{
      id: 'put:201', unit_key: 'line:4:en', kind: 'put', item_id: 201,
      card_id: 'card-demo_en',
      card: {
        id: 'card-demo_en', card_id: 'card-demo_en', name: 'Demo Sprout',
        lang: 'en', rarity: 'Common', variant: 'Normal', condition: 'NM',
      },
      to: { kind: 'pocket', binder_id: 4, page: 1, slot: 4 },
      section: 'ordered', shape: 1,
      ordered: { dex: 4, label: 'Kanto 1–151' },
      changed: false, changed_reason: null,
    }],
  } : null
  return {
    job_id: 77, status: 'open', rev: 1,
    choices: { ...choices },
    items: [{
      id: 201, position: 0, status: 'done', resolved: true,
      matches: [{ id: 'card-demo_en', name: 'Demo Sprout', tcg_card_id: 'card-demo' }],
      recognized: {}, reviewOutcome: { result: 'added' }, confirmedCardId: 'card-demo_en',
      captureDefaults: { variant: 'Normal', condition: 'NM' }, has_image: true,
    }],
    verdicts: { 201: record },
    questions,
    places: {},
    plan,
    ticks: {},
  }
}

async function installGuide(page) {
  const choices = {}
  let withPlan = false
  const binders = [
    { id: 3, name: 'Hold Binder', color: '#22c55e', layout: null, protected: false, pages: [] },
    { id: 5, name: 'Singles Box', color: '#eab308', layout: null, protected: false, pages: [] },
    {
      id: 4, name: 'Red Binder', color: '#ef1515', protected: false,
      layout: { page_count: 4, rows: 3, columns: 4 },
      ordered: { pages: [1], dex: [1, 151], label: 'Kanto 1–151' },
      pages: [
        { page: 1, section: 'ordered', placed: 0, wished: 0 },
        { page: 2, section: 'fire', placed: 0, wished: 0 },
        { page: 3, section: 'water', placed: 0, wished: 0 },
        { page: 4, section: 'items', placed: 0, wished: 0 },
      ],
    },
  ]
  await page.addInitScript(() => {
    localStorage.setItem('token', 'synthetic-test-token')
    localStorage.setItem('app_language', 'en')
  })
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return json({ multi_user: true, locked: false })
    if (path === '/api/auth/me') {
      return json({ id: 1, username: 'Placeholder Trainer', role: 'editor', is_active: true, must_change_password: false })
    }
    if (path === '/api/settings/') {
      return json({
        language: 'en', price_primary: 'trend', currency: 'EUR',
        sort_cards_enabled: 'true', holo_effects_enabled: 'false',
      })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    if (path.startsWith('/api/images/card/')) {
      return route.fulfill({
        status: 200,
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/></svg>',
      })
    }
    if (path === '/api/sort/binders') {
      return json({ binders, room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box' })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs/77' && method === 'GET') {
      return json(orderedGuideView(choices, withPlan))
    }
    if (path === '/api/sort/jobs/77/choices' && method === 'PUT') {
      const body = request.postDataJSON()
      for (const [key, value] of Object.entries(body.choices || {})) {
        choices[key] = { ...(choices[key] || {}), ...value }
      }
      if (choices['201']?.ordered_action === 'after') withPlan = true
      return json(orderedGuideView(choices, withPlan))
    }
    return json({})
  })
}

test('ordered slot question shows three buttons and the tick list shows label and slot', async ({ page, isMobile }) => {
  await installGuide(page)
  await page.goto('/sort/77')
  await expect(page.getByRole('heading', { name: 'Ordered section slot taken' })).toBeVisible()
  const card = page.locator('[data-review-question-card="true"]')
  await expect(card).toContainText('Demo Sprout')
  await expect(card.getByRole('button', { name: 'Stay in starting binder', exact: true })).toBeVisible()
  await expect(card.getByRole('button', { name: 'After the ordered pages', exact: true })).toBeVisible()
  await expect(card.getByRole('button', { name: 'Use its normal place', exact: true })).toBeVisible()
  if (isMobile) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  }
  await card.getByRole('button', { name: 'After the ordered pages', exact: true }).click()
  await expect(page.locator('[data-review-row="201"]')).toContainText('After the ordered pages')
  await page.locator('[data-review-row="201"] [data-review-row-actions]').click()
  await expect(page.locator('[data-review-row-detail="201"]'))
    .toContainText('Kanto 1–151 · Red Binder · Page 2, pocket 1')
  await page.getByRole('button', { name: 'Go to piles' }).click()
  await expect(page.getByRole('heading', { name: 'Make your piles' })).toBeVisible()
  await page.getByRole('button', { name: 'Skip checklist' }).click()
  await expect(page.getByRole('heading', { name: 'Put the cards away' })).toBeVisible()
  await expect(page.locator('[data-sort-task="put:201"]')).toContainText('Demo Sprout')
})
