import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/sort-visual-shots'
const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#7c3aed"/></svg>'

mkdirSync(SHOTS, { recursive: true })

function match(id, name, extra = {}) {
  return {
    id,
    tcg_card_id: id.replace(/_en$/, ''),
    name,
    set: 'Demo Set',
    set_id: 'demo',
    set_abbreviation: 'DEM',
    number: id === 'card-found_en' ? '077' : '010',
    rarity: 'Rare',
    lang: 'en',
    ...extra,
  }
}

async function installCommon(page, { sets = false } = {}) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-question-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
}

function handleCommon(path, method, json, route, { sets = false } = {}) {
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
  if (sets && path === '/api/sets/' && method === 'GET') {
    return json([{
      id: 'demo', tcg_set_id: 'demo', name: 'Demo Set', abbreviation: 'DEM',
      printed_total: 100, release_date: '2026-01-01', lang: 'en',
    }])
  }
  if (path.startsWith('/api/images/card/')) {
    return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG })
  }
  if (/^\/api\/cards\/recognize\/jobs\/142\/items\/\d+\/image$/.test(path)
    || /^\/api\/cards\/recognize\/jobs\/142\/items\/\d+\/candidates\/\d+\/image$/.test(path)) {
    return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG })
  }
  if (path === '/api/sort/binders') {
    return json({
      binders: [
        { id: 3, name: 'Hold Binder', color: '#22c55e', layout: null, protected: false, pages: [] },
        { id: 4, name: 'Black Binder', color: '#111111', layout: { page_count: 40, rows: 3, columns: 4 }, protected: false, pages: [] },
        { id: 5, name: 'Singles Box', color: '#eab308', layout: null, protected: false, pages: [] },
      ],
      room: {},
      spares: {},
      roomTarget: 4,
      boxBinderName: 'Singles Box',
    })
  }
  if (path === '/api/sort/setup' && method === 'GET') {
    return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Normal', condition: 'NM', room: 4 })
  }
  if (path === '/api/sort/jobs' && method === 'GET') {
    return json({ jobs: [{ id: 142, total: 3, unresolved: 3, status: 'done', sort_status: 'open' }] })
  }
  return null
}

test('which card compares, zooms, moves in reverse scan order and finds a searched card', async ({ page }, testInfo) => {
  await installCommon(page, { sets: true })
  const project = testInfo.project.name
  const items = [
    {
      id: 201, position: 0, status: 'done', resolved: false,
      matches: [match('card-first-a_en', 'First Scan A'), match('card-first-b_en', 'First Scan B')],
      recognized: { name: 'First Scan' }, has_image: true,
      captureDefaults: { variant: 'Reverse Holo', condition: 'LP' },
    },
    {
      id: 202, position: 1, status: 'done', resolved: false,
      matches: [match('card-middle_en', 'Middle Scan')],
      recognized: { name: 'Middle Scan', set_code: 'DEM', number: '12' }, has_image: true,
      captureDefaults: { variant: 'Normal', condition: 'NM' },
    },
    {
      id: 203, position: 2, status: 'done', resolved: false,
      matches: [match('card-top-a_en', 'Top Scan A'), match('card-top-b_en', 'Top Scan B')],
      recognized: { name: 'Top Scan' }, has_image: true,
      captureDefaults: { variant: 'Normal', condition: 'NM' },
    },
  ]
  let rev = 1
  let choices = {}
  const candidateWrites = []
  const buildView = () => {
    const verdicts = {}
    for (const item of items) {
      if (!choices[String(item.id)]?.card_id) continue
      const chosen = item.matches.find(entry => entry.id === choices[String(item.id)].card_id)
      if (chosen) {
        verdicts[String(item.id)] = {
          item_id: item.id, position: item.position, card_id: chosen.id,
          name: chosen.name, verdict: 'new', question: null, copies: [], place: null,
        }
      }
    }
    return {
      job_id: 142, status: 'open', rev,
      choices: { ...choices },
      items: items.map(item => ({ ...item, matches: [...item.matches] })),
      verdicts,
      questions: [],
      places: {},
      sections: ['fire', 'water'],
      holos: [],
      plan: null,
      ticks: {},
    }
  }
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    const common = handleCommon(path, method, json, route, { sets: true })
    if (common) return common
    if (path === '/api/sort/jobs/142' && method === 'GET') return json(buildView())
    if (path === '/api/sort/jobs/142/begin' && method === 'POST') return json(buildView())
    if (path === '/api/sort/jobs/142/choices' && method === 'PUT') {
      const body = request.postDataJSON()
      if (body.rev !== rev) return json({ detail: { code: 'stale_rev', rev } }, 409)
      for (const [key, value] of Object.entries(body.choices || {})) {
        if (value === null) delete choices[key]
        else choices[key] = { ...(choices[key] || {}), ...(value || {}) }
      }
      rev += 1
      return json(buildView())
    }
    const candidateMatch = path.match(/^\/api\/cards\/recognize\/jobs\/142\/items\/(\d+)\/candidates$/)
    if (candidateMatch && method === 'POST') {
      const item = items.find(entry => String(entry.id) === candidateMatch[1])
      const body = request.postDataJSON()
      candidateWrites.push(body)
      const found = match(body.card_id, 'Found Card', { number: '077' })
      const chosen = item.matches.find(entry => entry.id === body.card_id) || found
      if (!item.matches.some(entry => entry.id === chosen.id)) item.matches.unshift(chosen)
      return json({ ...item, matches: [...item.matches] })
    }
    if (/^\/api\/cards\/recognize\/jobs\/142\/items\/\d+\/lookup$/.test(path)) {
      return json({ cards: [match('card-found_en', 'Found Card', { number: '077' })] })
    }
    return json([])
  })

  await page.goto('/sort/142')
  await expect(page.getByRole('heading', { name: 'Question 1 of 3' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
  // Top of the stack is asked first: the last scanned photo is question 1.
  await expect(page.locator('[data-review-question-dot]')).toHaveCount(3)
  await page.locator('[data-review-photo="true"]').click()
  const zoom = page.getByRole('dialog')
  await expect(zoom).toBeVisible()
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(zoom).toHaveCount(0)
  await page.locator('[data-review-card="true"]').click()
  const cardZoom = page.getByRole('dialog')
  await expect(cardZoom).toBeVisible()
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(cardZoom).toHaveCount(0)
  await expect(page.locator('[data-review-question-card] [data-review-option]')).toHaveCount(2)
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-guide-which-card-expanded.png`, fullPage: true })

  // Choose Top Scan B for the first question; it advances to the next photo.
  await page.locator('[data-review-option="card-top-b_en"]').click()
  await expect(page.getByRole('heading', { name: 'Question 2 of 3' })).toBeVisible()
  await expect(page.locator('[data-review-option="card-middle_en"]')).toBeVisible()
  await page.screenshot({ path: `${SHOTS}/${project}-guide-which-card-collapsed.png`, fullPage: true })

  const topRow = page.locator('[data-review-row="203"]')
  await expect(topRow).toContainText('Top Scan B')
  await topRow.locator('[data-review-change-answer]').click()
  await expect(page.locator('[data-review-option="card-top-b_en"]')).toHaveAttribute('aria-pressed', 'true')
  await page.locator('[data-review-option="card-top-a_en"]').click()
  await expect(topRow).toContainText('Top Scan A')

  // The next open photo is the middle one; search for its card by set/number.
  if (await page.locator('[data-review-question-dot="which_card:202"][aria-current="true"]').count() === 0) {
    await page.locator('[data-review-question-dot="which_card:202"]').click()
  }
  await page.locator('[data-review-action="search"]').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Find the card')
  await dialog.getByLabel('Card number').fill('077')
  await expect(dialog.getByRole('button', { name: 'Use this card' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Use this card' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-review-row="202"]')).toContainText('Found Card')
  expect(candidateWrites).toEqual([{ card_id: 'card-found_en' }])

  // All rows are listed in stack order, with the remaining question open.
  const rows = page.locator('[data-review-row]')
  await expect.poll(() => rows.evaluateAll(elements => elements.map(el => el.getAttribute('data-review-row'))))
    .toEqual(['203', '202', '201'])
  await expect(page.locator('[data-review-question-dot="which_card:201"]')).toBeVisible()
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
})

test('review rows show each family card its own pocket', async ({ page }, testInfo) => {
  await installCommon(page)
  const project = testInfo.project.name
  const place = {
    binder_id: 4,
    page: 28,
    slots: [2, 6, 10],
    member_slots: { '4': 2, '5': 6, '6': 10 },
  }
  const items = [
    {
      id: 501, position: 0, status: 'done', resolved: true,
      matches: [match('card-deino_en', 'Deino')], has_image: false,
    },
    {
      id: 502, position: 1, status: 'done', resolved: true,
      matches: [match('card-hydreigon_en', 'Hydreigon')], has_image: false,
    },
    {
      id: 503, position: 2, status: 'done', resolved: true,
      matches: [match('card-sneasel_en', 'Sneasel')], has_image: false,
    },
  ]
  const verdict = (item, name, memberKey) => ({
    item_id: item.id, position: item.position, card_id: `card-${name.toLowerCase()}_en`,
    tcg_card_id: `card-${name.toLowerCase()}`, name, lang: 'en', rarity: 'Rare',
    variant: 'Normal', condition: 'NM', section: 'darkness', member_key: memberKey,
    images_small: `/api/images/card/card-${name.toLowerCase()}_en/small`,
    verdict: 'new', question: null, question_id: null, reason: null,
    unit_key: 'line:246:en', chosen_copy: null, copies: [], place,
  })
  const view = {
    job_id: 142, status: 'open', rev: 1,
    choices: { _stage: 'place' },
    items,
    verdicts: {
      501: verdict(items[0], 'Deino', '5'),
      502: verdict(items[1], 'Hydreigon', '6'),
      503: {
        ...verdict(items[2], 'Sneasel', '215'),
        place: null,
        box_reason: 'blocked',
        box_binder_id: 5,
      },
    },
    questions: [], places: {}, sections: ['darkness'], holos: [], plan: null, ticks: {},
  }
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    const common = handleCommon(path, method, json, route)
    if (common) return common
    if (path === '/api/sort/jobs/142' && method === 'GET') return json(view)
    if (path === '/api/sort/jobs/142/begin' && method === 'POST') return json(view)
    return json([])
  })
  await page.goto('/sort/142')
  await expect(page.getByRole('heading', { name: 'Review your cards' })).toBeVisible()
  const openDetail = async id => {
    const row = page.locator(`[data-review-row="${id}"]`)
    if (await row.locator('[data-review-row-detail]').count() === 0) {
      await row.locator('[data-review-row-actions]').click()
    }
    return row.locator('[data-review-row-detail]')
  }
  const deino = await openDetail(501)
  const hydreigon = await openDetail(502)
  await expect(deino).toContainText('Black Binder · Page 28, pocket 6')
  await expect(deino).not.toContainText('pockets')
  await expect(hydreigon).toContainText('Black Binder · Page 28, pocket 10')
  await expect(hydreigon).not.toContainText('pockets')
  const sneasel = await openDetail(503)
  await expect(sneasel).toContainText('Waits in Singles Box until the protected page is changed')
  await expect(sneasel).toContainText('A relative is in a protected binder or on an unmarked page.')
  await page.screenshot({ path: `${SHOTS}/${project}-guide-place-own-pocket.png`, fullPage: true })
})

test('preference answers stay in reverse scan order, collapse to rows and reopen with zoom', async ({ page }, testInfo) => {
  await installCommon(page)
  const project = testInfo.project.name
  const copy = name => ({
    copy_id: `copy:${name}`,
    card_id: `card-${name}_en`,
    name,
    rarity: 'Rare',
    variant: 'Normal',
    condition: 'NM',
    movable: true,
    location: { kind: 'pocket', binder_id: 4, binder_name: 'Red Binder', page: 2, slot: 3 },
  })
  const items = [
    {
      id: 401, position: 0, status: 'done', resolved: false,
      matches: [match('card-bottom_en', 'Bottom Choice')],
      recognized: { _agreement: { agrees: true, cardId: 'card-bottom_en' } }, has_image: false,
    },
    {
      id: 402, position: 1, status: 'done', resolved: false,
      matches: [match('card-middle-choice_en', 'Middle Choice')],
      recognized: { _agreement: { agrees: true, cardId: 'card-middle-choice_en' } }, has_image: false,
    },
    {
      id: 403, position: 2, status: 'done', resolved: false,
      matches: [match('card-top-choice_en', 'Top Choice')],
      recognized: { _agreement: { agrees: true, cardId: 'card-top-choice_en' } }, has_image: false,
    },
  ]
  let rev = 1
  let choices = { _stage: 'choose', 403: { decision: 'swap' } }
  const record = (item, name, verdict) => ({
    item_id: item.id,
    position: item.position,
    card_id: `card-${name}_en`,
    tcg_card_id: `card-${name}`,
    name,
    lang: 'en',
    rarity: 'Rare',
    variant: 'Normal',
    condition: 'NM',
    section: 'fire',
    member_key: String(item.id),
    images_small: `/api/images/card/card-${name}_en/small`,
    images_large: `/api/images/card/card-${name}_en/large`,
    verdict,
    question: null,
    question_id: null,
    reason: null,
    unit_key: `unit:${item.id}`,
    chosen_copy: null,
    copies: [copy(name)],
    place: { binder_id: 4, page: 1, slots: [1], moves: [] },
  })
  const buildView = () => ({
    job_id: 142,
    status: 'open',
    rev,
    choices: { ...choices },
    items,
    verdicts: {
      401: record(items[0], 'Bottom Choice', 'swap'),
      402: record(items[1], 'Middle Choice', 'keep_both'),
      403: record(items[2], 'Top Choice', 'swap'),
    },
    questions: [],
    places: {},
    sections: ['fire', 'water'],
    holos: [],
    plan: null,
    ticks: {},
  })
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    const common = handleCommon(path, method, json, route)
    if (common) return common
    if (path === '/api/sort/jobs/142' && method === 'GET') return json(buildView())
    if (path === '/api/sort/jobs/142/begin' && method === 'POST') return json(buildView())
    if (path === '/api/sort/jobs/142/choices' && method === 'PUT') {
      const body = request.postDataJSON()
      if (body.rev !== rev) return json({ detail: { code: 'stale_rev', rev } }, 409)
      for (const [key, value] of Object.entries(body.choices || {})) {
        if (value === null) delete choices[key]
        else choices[key] = { ...(choices[key] || {}), ...(value || {}) }
      }
      rev += 1
      return json(buildView())
    }
    return json([])
  })

  await page.goto('/sort/142')
  await expect(page.getByRole('heading', { name: 'Question 2 of 3' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'New card or your current one?' })).toBeVisible()
  // Top of the stack (403) is already answered, so its dot is answered and the
  // next open question (Middle Choice) is shown first.
  await expect(page.locator('[data-review-row="403"]')).toContainText('Put the new one in')
  await expect(page.locator('[data-review-row="402"]')).toContainText('Not answered')
  await expect(page.locator('[data-review-copy]')).toContainText('Black Binder · Page 2, pocket 3')
  const copyZoom = page.locator('[data-review-copy] button[aria-label^="Zoom"]').first()
  await copyZoom.click()
  const zoom = page.getByRole('dialog')
  await expect(zoom).toBeVisible()
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(zoom).toHaveCount(0)
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-guide-preference.png`, fullPage: true })

  await page.locator('[data-review-option="keep_both"]').click()
  await expect(page.getByRole('heading', { name: 'Question 3 of 3' })).toBeVisible()
  await page.locator('[data-review-option="swap"]').click()
  await expect(page.locator('[data-review-all-answered="true"]')).toBeVisible()
  // Rows stay in reverse scan order and show the answers.
  const rows = page.locator('[data-review-row]')
  await expect.poll(() => rows.evaluateAll(elements => elements.map(el => el.getAttribute('data-review-row'))))
    .toEqual(['403', '402', '401'])
  await expect(page.locator('[data-review-row="402"]')).toContainText('Keep both')
  await expect(page.locator('[data-review-row="401"]')).toContainText('Put the new one in')
  await page.locator('[data-review-row="402"] [data-review-change-answer]').click()
  await expect(page.getByRole('heading', { name: 'New card or your current one?' })).toBeVisible()
  await expect(page.locator('[data-review-option="keep_both"]')).toHaveAttribute('aria-pressed', 'true')
  await page.locator('[data-review-option="swap"]').click()
  await expect(page.locator('[data-review-row="402"]')).toContainText('Put the new one in')
})
