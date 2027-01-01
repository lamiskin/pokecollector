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

test('which card compares, zooms, collapses in reverse scan order and finds a searched card', async ({ page }, testInfo) => {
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
    const answered = Object.keys(choices).filter(key => key !== '_stage')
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
        choices[key] = { ...(choices[key] || {}), ...(value || {}) }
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
  await expect(page.getByRole('heading', { name: 'Which card is this?' })).toBeVisible()
  const cards = page.locator('[data-sort-match]')
  await expect(cards).toHaveCount(3)
  await expect.poll(() => cards.evaluateAll(elements => elements.map(element => element.getAttribute('data-sort-match'))))
    .toEqual(['203', '202', '201'])
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-guide-which-card-expanded.png`, fullPage: true })

  const top = page.locator('[data-sort-match="203"]')
  await expect(top.locator('figure img')).toHaveCount(2)
  await top.getByRole('button', { name: 'Zoom Top Scan A' }).click()
  const zoom = page.getByRole('dialog')
  await expect(zoom).toBeVisible()
  await expect(zoom).toContainText('Top Scan A')
  await page.getByRole('button', { name: 'Next match' }).click()
  await expect(zoom).toContainText('Top Scan B')
  await page.getByRole('button', { name: 'Close' }).click()
  await expect(zoom).toHaveCount(0)

  await top.getByRole('button', { name: 'Use Top Scan B', exact: true }).click()
  const topSummary = page.locator('[data-sort-match="203"][data-sort-match-answered="true"]')
  await expect(topSummary).toContainText('Top Scan B')
  await topSummary.getByRole('button', { name: 'Change chosen card: Top Scan B' }).click()
  await expect(page.locator('[data-sort-match="203"]').getByRole('button', { name: 'Use Top Scan A', exact: true })).toBeVisible()
  await page.locator('[data-sort-match="203"]').getByRole('button', { name: 'Use Top Scan A', exact: true }).click()
  await expect(topSummary).toContainText('Top Scan A')
  await page.screenshot({ path: `${SHOTS}/${project}-guide-which-card-collapsed.png`, fullPage: true })

  const middle = page.locator('[data-sort-match="202"]')
  await middle.getByRole('button', { name: 'Not one of these? Find the card' }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toContainText('Find the card')
  await dialog.getByLabel('Card number').fill('077')
  await expect(dialog.getByRole('button', { name: 'Use this card' })).toBeVisible()
  await dialog.getByRole('button', { name: 'Use this card' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.locator('[data-sort-match="202"][data-sort-match-answered="true"]')).toContainText('Found Card')
  expect(candidateWrites).toEqual([{ card_id: 'card-found_en' }])
  await expect(page.locator('[data-sort-match="201"]')).toBeVisible()
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
})

test('preference answers collapse and reopen in reverse scan order with screenshots', async ({ page }, testInfo) => {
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
        choices[key] = { ...(choices[key] || {}), ...(value || {}) }
      }
      rev += 1
      return json(buildView())
    }
    return json([])
  })

  await page.goto('/sort/142')
  await expect(page.getByRole('heading', { name: 'Which one do you prefer?' })).toBeVisible()
  const topSummary = page.locator('[data-sort-answered="choose:403"]')
  await expect(topSummary).toContainText('Top Choice')
  await expect(topSummary).toContainText('Put the new one in')
  const articles = page.locator('article')
  await expect(articles).toHaveCount(2)
  await expect(articles.nth(0)).toContainText('Middle Choice')
  await expect(articles.nth(1)).toContainText('Bottom Choice')
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-guide-preference.png`, fullPage: true })

  await articles.nth(0).getByRole('button', { name: 'Keep both' }).click()
  await expect(page.locator('article', { hasText: 'Middle Choice' })).toHaveCount(0)
  const middleSummary = page.locator('[data-sort-answered="choose:402"]')
  await expect(middleSummary).toContainText('Middle Choice')
  await expect(middleSummary).toContainText('Keep both')
  await expect(page.locator('article', { hasText: 'Bottom Choice' })).toBeVisible()
  await middleSummary.getByRole('button', { name: 'Change answer' }).click()
  const reopened = page.locator('article', { hasText: 'Middle Choice' })
  await expect(reopened).toBeVisible()
  await reopened.getByRole('button', { name: 'Put the new one in' }).click()
  await expect(page.locator('article', { hasText: 'Middle Choice' })).toHaveCount(0)
  await expect(middleSummary).toContainText('Put the new one in')
})
