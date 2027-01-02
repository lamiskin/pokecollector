import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS = '/tmp/opencode/sort-visual-shots'
const USER = { id: 1, username: 'demo', role: 'editor', is_active: true, must_change_password: false }
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="250" height="350"><rect width="250" height="350" fill="#111827"/><rect x="14" y="14" width="222" height="322" rx="12" fill="#7c3aed"/></svg>'

mkdirSync(SHOTS, { recursive: true })

function imageFor(path) {
  return { status: 200, contentType: 'image/svg+xml', body: SVG }
}

function binder({ id, name, color = '#b45309', pages = null, rows = 2, columns = 3, firstPageSingle = false }) {
  const layout = pages ? { page_count: pages, rows, columns } : null
  return {
    id, name, color, layout, protected: false,
    pages: layout
      ? Array.from({ length: pages }, (_, index) => ({
        page: index + 1, section: index === 0 ? 'fire' : null, placed: 0, wished: 0,
      }))
      : [],
    firstPageSingle,
  }
}

function card(id, name) {
  return {
    id, card_id: id, name,
    images_small: `/api/images/card/${id}/small`,
    images_large: `/api/images/card/${id}/large`,
  }
}

async function baseRoutes(page) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-visual-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
}

function handleCommon(path, method, json, route) {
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
  if (path.startsWith('/api/images/card/')) return route.fulfill(imageFor(path))
  if (path.includes('/photo')) return route.fulfill({ status: 404, json: { detail: 'Not found' } })
  return null
}

test('organise visual spread board, box check and screenshots', async ({ page }, testInfo) => {
  await baseRoutes(page)
  const project = testInfo.project.name
  const binders = [
    binder({ id: 3, name: 'Red Binder', color: '#EE1515', pages: 4, rows: 2, columns: 3 }),
    binder({ id: 5, name: 'Starting Binder', color: '#EAB308', pages: 2, rows: 2, columns: 3 }),
    binder({ id: 6, name: 'Singles Box', color: '#22C55E', pages: null }),
    binder({ id: 7, name: 'Black Binder', color: '#111111', pages: 6, rows: 2, columns: 3, firstPageSingle: true }),
    binder({ id: 8, name: 'Blue Binder', color: '#3B82F6', pages: 2, rows: 1, columns: 2 }),
    binder({ id: 9, name: 'Loose Binder', color: '#64748B', pages: null }),
  ]
  const ember = card('card-ember', 'Ember Buddy')
  const tide = card('card-tide', 'Tide Pals')
  const leaf = card('card-leaf', 'Leafy Folk')
  const spark = card('card-spark', 'Odd Spark')
  const stay = card('card-stay', 'Full Family')
  const leave = card('card-leave', 'Moving Pal')
  const noPages = card('card-nopages', 'No Pages Pal')
  const existingWant = card('card-want-existing', 'Jangmo-o')
  const plannedWant = card('card-want-planned', 'Hakamo-o')

  function makeTask({ id, record, from, to, reason = null, after = [], plannedWishes = [] }) {
    return {
      id: `organise:${id}`,
      unit_key: `unit:${id}`,
      item_id: null,
      card_id: record.card_id,
      card: { ...record, images_small: `/api/images/card/${record.card_id}/small`, images_large: `/api/images/card/${record.card_id}/large` },
      copy: {
        copy_id: id, item_id: 100 + id.length, card_id: record.card_id, name: record.name,
        has_scan_photo: false, images_small: `/api/images/card/${record.card_id}/small`,
      },
      from,
      to,
      section: 'fire',
      reason,
      member_key: `member:${id}`,
      after,
      planned_wishes: plannedWishes,
    }
  }

  const tasks = [
    makeTask({
      id: 'a', record: ember,
      from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 1, slot: 2 },
      to: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 2, slot: 1 },
    }),
    makeTask({
      id: 'b', record: tide,
      from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 1, slot: 3 },
      to: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 2, slot: 2 },
    }),
    makeTask({
      id: 'c', record: leaf,
      from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 2, slot: 1 },
      to: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 3, slot: 5 },
      plannedWishes: [{
        binder_id: 7, page: 3, slot: 2, card_id: plannedWant.card_id,
        name: plannedWant.name, images_small: plannedWant.images_small,
        images_large: plannedWant.images_large, planned: true,
      }],
    }),
    makeTask({
      id: 'd', record: spark,
      from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 2, slot: 2 },
      to: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 3, slot: 6 },
      after: ['organise:a'],
    }),
    makeTask({
      id: 'i', record: leave,
      from: { kind: 'pocket', binder_id: 7, binder_name: 'Black Binder', page: 2, slot: 4 },
      to: { kind: 'pocket', binder_id: 8, binder_name: 'Blue Binder', page: 1, slot: 1 },
    }),
    makeTask({
      id: 'f', record: tide,
      from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 3, slot: 1 },
      to: { kind: 'pocket', binder_id: 8, binder_name: 'Blue Binder', page: 1, slot: 2 },
    }),
    makeTask({
      id: 'g', record: leaf,
      from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 3, slot: 2 },
      to: { kind: 'box', binder_id: 6 },
      reason: 'lone',
    }),
    makeTask({
      id: 'h', record: ember,
      from: { kind: 'not_placed', binder_id: 3, binder_name: 'Red Binder' },
      to: { kind: 'hold', binder_id: 5 },
      reason: 'extra',
    }),
    makeTask({
      id: 'j', record: noPages,
      from: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 3, slot: 3 },
      to: { kind: 'pocket', binder_id: 9, binder_name: 'Loose Binder', page: 1, slot: 1 },
    }),
  ]

  let rev = 1
  const ticks = new Set()
  const tickWrites = []
  const listView = () => ({
    status: 'open',
    rev,
    source: { binder_ids: [3] },
    tasks,
    left: [
      {
        reason: 'full',
        cards: [{
          card_id: stay.card_id, name: stay.name,
          images_small: '/api/images/card/card-stay/small',
          location: { kind: 'pocket', binder_id: 3, binder_name: 'Red Binder', page: 2, slot: 3 },
        }],
      },
      {
        reason: 'blocked',
        cards: [{
          card_id: 'card-protected', name: 'Protected Pal',
          location: { kind: 'not_placed', binder_id: 3, binder_name: 'Red Binder' },
        }],
      },
    ],
    ticks: Array.from(ticks),
  })
  const snap7 = {
    layout: { page_count: 6, rows: 2, columns: 3, first_page_single: true },
    placements: [
      { id: 1, binder_card_id: 11, card_id: 'card-there', page: 3, slot: 1 },
      { id: 2, binder_card_id: 12, card_id: 'card-leave', page: 2, slot: 4 },
    ],
    entries: [
      { binder_card_id: 11, card_id: 'card-there', name: 'Already There', images_small: '/api/images/card/card-there/small', has_scan_photo: false },
      { binder_card_id: 12, card_id: 'card-leave', name: 'Moving Pal', images_small: '/api/images/card/card-leave/small', has_scan_photo: false },
    ],
    wishes: [{
      id: 'wish-existing', page: 2, slot: 5, card_id: existingWant.card_id,
      dex_id: null, name: existingWant.name, images_small: existingWant.images_small,
      images_large: existingWant.images_large, rule: 'name',
    }],
  }
  const snap8 = {
    layout: { page_count: 2, rows: 1, columns: 2, first_page_single: false },
    placements: [], entries: [], wishes: [],
  }

  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    const common = handleCommon(path, method, json, route)
    if (common) return common
    if (path === '/api/sort/binders') {
      return json({ binders, room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box' })
    }
    if (path === '/api/sort/setup') {
      return json({ holdBinderId: 5, boxBinderId: 6, variant: '', condition: 'NM', room: 4 })
    }
    if (path === '/api/sort/jobs') return json({ jobs: [] })
    if (path === '/api/sort/organise' && method === 'GET') {
      return json({ setup_ready: true, binders: [], sections: [], open: listView() })
    }
    if (path === '/api/sort/organise/ticks' && method === 'POST') {
      const body = request.postDataJSON()
      tickWrites.push(body)
      if (body.rev !== rev) return json({ detail: { code: 'stale_rev', message: 'List changed.' } }, 409)
      if (body.on) ticks.add(String(body.task_id))
      else ticks.delete(String(body.task_id))
      rev += 1
      return json({ rev, ticks: Array.from(ticks), changed: {} })
    }
    if (path === '/api/binders/7/layout') return json(snap7)
    if (path === '/api/binders/8/layout') return json(snap8)
    if (/^\/api\/binders\/\d+\/layout$/.test(path)) {
      return json({ layout: null, placements: [], entries: [], wishes: [] })
    }
    return json([])
  })

  await page.goto('/sort/organise')
  await expect(page.getByRole('heading', { name: 'Black Binder, pages 2–3' })).toBeVisible()
  await expect(page.getByText('0 of 9 moved')).toBeVisible()
  await expect(page.locator('.sort-pocket--incoming')).toHaveCount(4)
  await expect(page.locator('.sort-pocket--there')).toHaveCount(1)
  await expect(page.locator('.sort-pocket--leaving')).toHaveCount(1)
  await expect(page.locator('.sort-pocket--empty:not(.sort-pocket--peek)').first()).toBeVisible()
  await expect(page.locator('.sort-pocket--wanted')).toHaveCount(2)
  await expect(page.locator('[data-pocket-state="wanted"][data-wish-planned="false"]'))
    .toContainText('Jangmo-o')
  await expect(page.locator('[data-pocket-state="wanted"][data-wish-planned="false"]'))
    .toContainText('Wanted')
  await expect(page.locator('[data-pocket-state="wanted"][data-wish-planned="true"]'))
    .toContainText('Hakamo-o')
  await expect(page.getByText('Wanted pockets are kept empty for missing family cards.')).toBeVisible()
  await expect(page.locator('.sort-pocket--wanted .sort-pocket-hit')).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/${project}-organise-wanted.png`, fullPage: true })
  await expect(page.getByRole('heading', { name: 'Take from Red Binder' })).toBeVisible()
  await expect(page.locator('[data-sort-task="organise:a"]')).toContainText('Ember Buddy')
  await expect(page.locator('[data-sort-task="organise:a"]')).toContainText('Page 1, pocket 2')
  await expect(page.locator('[data-pocket-state="incoming"] .sort-pocket-number').first()).toHaveText('1')

  await expect(page.locator('.sort-pocket--incoming .sort-pocket-art').first()).toHaveCSS('transform', /matrix/)
  const rowZoom = page.locator('[data-sort-task="organise:a"] button[aria-label^="Zoom"]').first()
  await rowZoom.click()
  const pocketZoom = page.getByRole('dialog')
  await expect(pocketZoom).toBeVisible()
  await expect(pocketZoom).toBeFocused()
  await expect(pocketZoom.locator('img').first()).toHaveCSS('object-fit', 'contain')
  await page.keyboard.press('Escape')
  await expect(pocketZoom).toHaveCount(0)
  await expect(rowZoom).toBeFocused()
  await expect(page.locator('.sort-pocket-zoom')).toHaveCount(0)
  expect(tickWrites).toHaveLength(0)
  await expect(page.locator('[data-sort-task="organise:a"] button[aria-pressed]')).toHaveAttribute('aria-pressed', 'false')
  const reduced = await page.evaluate(() => {
    const style = document.styleSheets
    return Array.from(style).some(sheet => {
      try {
        return Array.from(sheet.cssRules).some(rule => rule.cssText.includes('prefers-reduced-motion'))
      } catch {
        return false
      }
    })
  })
  expect(reduced).toBe(true)
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)

  await page.screenshot({ path: `${SHOTS}/${project}-organise-spread.png`, fullPage: true })

  await page.locator('[data-task-id="organise:a"]').click()
  await expect(page.locator('[data-task-id="organise:a"]')).toHaveAttribute('data-pocket-state', 'ticked')
  await expect(page.locator('[data-sort-task="organise:a"] button[aria-pressed]')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('1 of 9 moved')).toBeVisible()

  const writesBeforeFill = tickWrites.length
  await page.getByRole('button', { name: 'All 4 slots are filled → next' }).click()
  await expect(page.getByRole('heading', { name: 'Blue Binder, pages 1–2' })).toBeVisible()
  await expect(page.locator('[data-step-key="spread:7:2"]')).toHaveAttribute('data-step-complete', 'true')
  await expect(page.locator('[data-step-key="spread:7:2"]')).toContainText('✓')
  const fillWrites = tickWrites.slice(writesBeforeFill)
  expect(fillWrites.map(write => write.task_id)).toEqual([
    'organise:b', 'organise:c', 'organise:d',
  ])
  expect(fillWrites.map(write => write.rev)).toEqual([2, 3, 4])
  await expect(page.getByText('4 of 9 moved')).toBeVisible()

  await page.getByRole('button', { name: /Box check/ }).click()
  await expect(page.getByRole('heading', { name: 'Cards going to Starting Binder' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Cards going to Singles Box' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Other places' })).toBeVisible()
  await expect(page.locator('[data-sort-task="organise:h"]')).toBeVisible()
  await expect(page.locator('[data-sort-task="organise:g"]')).toBeVisible()
  await expect(page.locator('[data-sort-task="organise:j"]')).toContainText('No Pages Pal')
  await expect(page.locator('[data-sort-staying]')).toHaveCount(2)
  await expect(page.locator('[data-sort-staying]').first()).toContainText('Full Family')
  await expect(page.locator('[data-sort-staying]').first()).toContainText('No room in the section')
  await page.locator('[data-sort-staying] button[aria-label^="Zoom"]').first().click()
  const boxZoom = page.getByRole('dialog')
  await expect(boxZoom).toBeVisible()
  await expect(boxZoom).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(boxZoom).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Finish', exact: true })).toBeVisible()
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-organise-box.png`, fullPage: true })
})

test('sort guide visual spread board, box check, reload and screenshots', async ({ page }, testInfo) => {
  await baseRoutes(page)
  const project = testInfo.project.name
  const binders = [
    binder({ id: 3, name: 'Hold Binder', color: '#22C55E', pages: null }),
    binder({ id: 5, name: 'Singles Box', color: '#EAB308', pages: null }),
    binder({ id: 4, name: 'Red Binder', color: '#EF1515', pages: 4, rows: 2, columns: 3 }),
    binder({ id: 6, name: 'Blue Binder', color: '#3B82F6', pages: 2, rows: 2, columns: 3 }),
  ]
  const ember = card('card-ember_en', 'Ember Pup')
  const tide = card('card-tide_en', 'Tide Pals')
  const compare = card('card-compare_en', 'Compare Card')
  const friend = card('card-friend_en', 'Finish Friend')
  const trainer = card('card-trainer_en', 'Mystery Trainer')
  const kept = card('card-kept_en', 'Kept Friend')
  const guideWantExisting = card('card-guide-want-existing', 'Jangmo-o')
  const guideWantPlanned = card('card-guide-want-planned', 'Hakamo-o')
  const items = [
    { id: 101, position: 0, status: 'done', resolved: false, matches: [{ id: ember.card_id, name: ember.name }], has_image: true },
    { id: 102, position: 1, status: 'done', resolved: false, matches: [{ id: tide.card_id, name: tide.name }], has_image: false },
    { id: 103, position: 2, status: 'done', resolved: false, matches: [{ id: compare.card_id, name: compare.name }], has_image: true },
    { id: 104, position: 3, status: 'done', resolved: false, matches: [{ id: trainer.card_id, name: trainer.name }], has_image: false },
    { id: 105, position: 4, status: 'done', resolved: false, matches: [{ id: kept.card_id, name: kept.name }], has_image: false },
  ]
  function taskCard(record, itemId) {
    return {
      ...record, id: record.card_id, tcg_card_id: record.card_id, item_id: itemId,
      lang: 'en', rarity: 'Rare', variant: 'Normal', condition: 'NM',
    }
  }
  const tasks = [
    {
      id: 'put:101', unit_key: 'card:card-ember_en', kind: 'put', item_id: 101,
      card_id: ember.card_id, card: taskCard(ember, 101),
      to: { kind: 'pocket', binder_id: 4, page: 1, slot: 1 },
      section: 'fire', shape: 1, changed: false, changed_reason: null,
      planned_wishes: [{
        binder_id: 4, page: 2, slot: 2, card_id: guideWantPlanned.card_id,
        name: guideWantPlanned.name, images_small: guideWantPlanned.images_small,
        images_large: guideWantPlanned.images_large, planned: true,
      }],
    },
    {
      id: 'move:102', unit_key: 'card:card-tide_en', kind: 'move', item_id: null,
      card_id: tide.card_id,
      card: { ...taskCard(tide, null), copy_id: 'placement:tide', location: { kind: 'pocket', binder_id: 6, page: 1, slot: 2 } },
      copy: {
        ...taskCard(tide, null), copy_id: 'placement:tide', item_id: 200, movable: true,
        has_scan_photo: false,
        location: { kind: 'pocket', binder_id: 6, binder_name: 'Blue Binder', page: 1, slot: 2 },
      },
      from: { kind: 'pocket', binder_id: 6, binder_name: 'Blue Binder', page: 1, slot: 2 },
      to: { kind: 'pocket', binder_id: 4, page: 2, slot: 1 },
      section: 'water', shape: 1, changed: false, changed_reason: null,
    },
    {
      id: 'swap:103', unit_key: 'swap:103', kind: 'swap', item_id: 103,
      card_id: compare.card_id, card: taskCard(compare, 103),
      copy: {
        ...taskCard(friend, null), copy_id: 'placement:friend', item_id: 201, movable: true,
        has_scan_photo: false,
        location: {
          kind: 'pocket', binder_id: 4, binder_name: 'Red Binder', page: 2, slot: 3,
          placement_id: 'friend', binder_card_id: 21,
        },
      },
      from: { kind: 'pocket', binder_id: 4, binder_name: 'Red Binder', page: 2, slot: 3, placement_id: 'friend', binder_card_id: 21 },
      old_to: { kind: 'hold', binder_id: 3 },
      to: { kind: 'pocket', binder_id: 4, page: 2, slot: 3, placement_id: 'friend', binder_card_id: 21 },
      section: 'fire', shape: 1, changed: false, changed_reason: null,
    },
    {
      id: 'box:104', unit_key: 'card:card-trainer_en', kind: 'box', item_id: 104,
      card_id: trainer.card_id, card: taskCard(trainer, 104),
      to: { kind: 'box', binder_id: 5 },
      section: null, shape: 1, reason: 'lone', changed: false, changed_reason: null,
    },
  ]
  const verdicts = {
    101: { item_id: 101, ...ember, verdict: 'new', reason: null, copies: [] },
    102: { item_id: 102, ...tide, verdict: 'new', reason: null, copies: [] },
    103: { item_id: 103, ...compare, verdict: 'swap', reason: null, copies: [] },
    104: { item_id: 104, ...trainer, verdict: 'new', reason: null, copies: [] },
    105: { item_id: 105, ...kept, verdict: 'same', reason: 'duplicate_owned', copies: [] },
  }
  let rev = 1
  let ticks = {}
  let closed = false
  const snap4 = {
    layout: { page_count: 4, rows: 2, columns: 3, first_page_single: false },
    placements: [
      { id: 1, binder_card_id: 21, card_id: friend.card_id, page: 2, slot: 3 },
      { id: 2, binder_card_id: 22, card_id: 'card-there', page: 1, slot: 3 },
    ],
    entries: [
      { binder_card_id: 21, card_id: friend.card_id, name: friend.name, images_small: `/api/images/card/${friend.card_id}/small`, collection_item_id: 201, has_scan_photo: false },
      { binder_card_id: 22, card_id: 'card-there', name: 'Already There', images_small: '/api/images/card/card-there/small', collection_item_id: 202, has_scan_photo: false },
    ],
    wishes: [{
      id: 'guide-wish-existing', page: 1, slot: 5, card_id: guideWantExisting.card_id,
      dex_id: null, name: guideWantExisting.name, images_small: guideWantExisting.images_small,
      images_large: guideWantExisting.images_large, rule: 'name',
    }],
  }
  const buildView = () => ({
    job_id: 42,
    status: closed ? 'closed' : 'open',
    rev,
    choices: { _stage: 'list' },
    items,
    verdicts,
    questions: [],
    places: {},
    sections: ['fire', 'water'],
    holos: [],
    plan: { v: 1, holdBinderId: 3, boxBinderId: 5, tasks },
    ticks: { ...ticks },
  })

  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    const method = request.method()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (!path.startsWith('/api/')) return route.continue()
    const common = handleCommon(path, method, json, route)
    if (common) return common
    if (path === '/api/binders/4/layout') return json(snap4)
    if (/^\/api\/cards\/recognize\/jobs\/42\/items\/\d+\/image$/.test(path)) {
      return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: SVG })
    }
    if (path === '/api/sort/binders') return json({ binders, room: {}, spares: {}, roomTarget: 4, boxBinderName: 'Singles Box' })
    if (path === '/api/sort/setup') return json({ holdBinderId: 3, boxBinderId: 5, variant: 'Reverse Holo', condition: 'NM', room: 4 })
    if (path === '/api/sort/jobs') return json({ jobs: [{ id: 42, total: 5, unresolved: 0, status: 'done', sort_status: 'open' }] })
    if (path === '/api/sort/jobs/42/begin' && method === 'POST') return json(buildView())
    if (path === '/api/sort/jobs/42' && method === 'GET') return json(buildView())
    if (path === '/api/sort/jobs/42/ticks' && method === 'POST') {
      const body = request.postDataJSON()
      if (body.rev !== rev) return json({ detail: { code: 'stale_rev', rev, message: 'The sort changed.' } }, 409)
      if (body.on) ticks = { ...ticks, [body.task_id]: { task_id: body.task_id, on: true } }
      else {
        const next = { ...ticks }
        delete next[body.task_id]
        ticks = next
      }
      rev += 1
      return json(buildView())
    }
    if (path === '/api/sort/jobs/42/ticks/bulk' && method === 'POST') {
      const body = request.postDataJSON()
      if (body.rev !== rev) return json({ detail: { code: 'stale_rev', rev, message: 'The sort changed.' } }, 409)
      for (const taskId of body.task_ids || []) {
        if (body.on) ticks = { ...ticks, [taskId]: { task_id: taskId, on: true } }
        else {
          const next = { ...ticks }
          delete next[taskId]
          ticks = next
        }
      }
      rev += 1
      return json(buildView())
    }
    return json([])
  })

  await page.goto('/sort/42')
  await expect(page.getByRole('heading', { name: 'Red Binder, pages 1–2' })).toBeVisible()
  await page.locator('[data-sort-task="put:101"] button[aria-label^="Zoom"]').first().click()
  const spreadZoom = page.getByRole('dialog')
  await expect(spreadZoom).toBeVisible()
  await expect(spreadZoom).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(spreadZoom).toHaveCount(0)
  await expect(page.getByText('0 of 4 moved')).toBeVisible()
  await expect(page.getByRole('button', { name: 'All 3 slots are filled → next' })).toBeVisible()
  await expect(page.locator('.sort-pocket--incoming')).toHaveCount(3)
  await expect(page.locator('.sort-pocket--there')).toHaveCount(1)
  await expect(page.locator('.sort-pocket--wanted')).toHaveCount(2)
  await expect(page.locator('[data-pocket-state="wanted"][data-wish-planned="false"]'))
    .toContainText('Jangmo-o')
  await expect(page.locator('[data-pocket-state="wanted"][data-wish-planned="true"]'))
    .toContainText('Hakamo-o')
  await expect(page.locator('.sort-pocket--wanted .sort-pocket-hit')).toHaveCount(0)
  await page.screenshot({ path: `${SHOTS}/${project}-guide-wanted.png`, fullPage: true })
  await expect(page.getByRole('heading', { name: /^Take from / })).toHaveText(['Take from Hold Binder', 'Take from Blue Binder', 'Take from Hold Binder'])
  await expect(page.getByRole('heading', { name: 'Take from Blue Binder' })).toBeVisible()
  await expect(page.locator('[data-sort-task="move:102"]')).toContainText('Page 1, pocket 2')
  await expect(page.locator('[data-sort-task="swap:103"]')).toContainText('Page 2, pocket 3')
  await expect(page.locator('[data-sort-task="swap:103"]')).toContainText('Finish Friend leaves')
  await expect(page.locator('[data-task-id="swap:103"] .sort-pocket-leaving-chip')).toHaveText('Leaves')
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-guide-spread.png`, fullPage: true })

  await page.getByRole('button', { name: 'All 3 slots are filled → next' }).click()
  await expect(page.getByRole('heading', { name: 'Box check' })).toBeVisible()
  await expect(page.getByText('3 of 4 moved')).toBeVisible()
  await expect(page.getByRole('heading', { name: /Cards going to Hold Binder/ })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Cards going to Singles Box' })).toBeVisible()
  await expect(page.locator('[data-sort-task="box:104"]')).toContainText('Mystery Trainer')
  await expect(page.locator('[data-sort-old-copy="true"]')).toContainText('Finish Friend')
  await expect(page.locator('[data-sort-staying]')).toHaveCount(1)
  await expect(page.locator('[data-sort-staying]')).toContainText('Kept Friend')
  await expect(page.locator('[data-sort-staying]')).toContainText('Duplicate: same card, finish and condition as one you already own')
  await page.locator('[data-sort-staying] button[aria-label^="Zoom"]').first().click()
  const guideBoxZoom = page.getByRole('dialog')
  await expect(guideBoxZoom).toBeVisible()
  await expect(guideBoxZoom).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(guideBoxZoom).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Finish', exact: true })).toBeVisible()
  await expect(page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).resolves.toBe(true)
  await page.screenshot({ path: `${SHOTS}/${project}-guide-box.png`, fullPage: true })

  await page.reload()
  await expect(page.getByRole('heading', { name: 'Box check' })).toBeVisible()
  await expect(page.locator('[data-sort-staying]')).toContainText('Kept Friend')
  await expect(page.locator('[data-sort-staying]')).toContainText('Duplicate: same card, finish and condition as one you already own')
})
