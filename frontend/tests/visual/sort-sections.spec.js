import { mkdirSync } from 'node:fs'
import { expect, test } from '@playwright/test'

const SHOTS6 = '/tmp/opencode/sort-new-cards/shots-step6'
mkdirSync(SHOTS6, { recursive: true })

function makeBinder({ id, name, color, pages, columns = 4, rows = 3, protected: isProtected = false }) {
  const layout = pages ? { page_count: pages, rows, columns } : null
  return {
    id, name, color, layout, protected: isProtected,
    pages: layout
      ? Array.from({ length: pages }, (_, index) => ({
        page: index + 1, section: null, placed: 0, wished: 0,
      }))
      : [],
  }
}

function demoState() {
  const red = makeBinder({ id: 3, name: 'Red Binder', color: '#EE1515', pages: 40, columns: 4, rows: 3 })
  const blue = makeBinder({ id: 4, name: 'Blue Binder', color: '#3b82f6', pages: 20, columns: 3, rows: 3 })
  const shelf = makeBinder({ id: 5, name: 'Shoebox', color: '#22c55e', pages: null })
  const defs = new Map([[3, red], [4, blue], [5, shelf]])
  const marks = {
    3: {
      1: 'grass', 2: 'grass', 3: 'grass', 4: 'fire', 5: 'fire', 6: 'water',
      7: 'lightning', 8: 'psychic', 9: 'fighting', 10: 'darkness', 11: 'metal',
      12: 'dragon', 13: 'colorless', 21: 'items', 22: 'items', 23: 'supporters',
      24: 'stadiums', 25: 'tools', 26: 'energy', 31: 'ex',
    },
    4: { 1: 'items', 2: 'items' },
    5: {},
  }
  const placed = { 3: { 1: 3, 2: 9, 3: 12, 4: 2, 21: 5 } }
  const wished = { 3: { 2: 1, 3: 0, 4: 1, 22: 2 } }
  const protection = { 3: false, 4: false, 5: false }
  function serialize(id) {
    const base = defs.get(id)
    if (!base.layout) return { ...base, protected: protection[id], pages: [] }
    return {
      ...base,
      protected: protection[id],
      pages: Array.from({ length: base.layout.page_count }, (_, index) => {
        const page = index + 1
        return {
          page,
          section: marks[id]?.[page] ?? null,
          placed: placed[id]?.[page] ?? 0,
          wished: wished[id]?.[page] ?? 0,
        }
      }),
    }
  }
  return {
    serialize,
    addBinder(binder) {
      defs.set(binder.id, binder)
      marks[binder.id] = {}
      protection[binder.id] = false
    },
    all: () => Array.from(defs.keys()).map(serialize),
    patch(id, body) {
      if (body.pages) {
        marks[id] ||= {}
        for (const [page, section] of Object.entries(body.pages)) {
          if (section === null) delete marks[id][page]
          else marks[id][page] = section
        }
      }
      if (body.protected !== undefined) protection[id] = Boolean(body.protected)
      return serialize(id)
    },
    marks, protection,
  }
}

const ROOM = {
  grass: 2, fire: 3, water: 4, lightning: 1, psychic: 2, fighting: 2,
  darkness: 1, metal: 1, dragon: 1, colorless: 0, ex: 2, supporters: 2,
  items: 4, tools: 3, stadiums: 2, energy: 4,
}
const SPARES = {
  grass: { binder_id: 3, page: 14 }, fire: { binder_id: 3, page: 15 },
  lightning: { binder_id: 3, page: 16 }, psychic: { binder_id: 3, page: 17 },
  fighting: { binder_id: 3, page: 18 }, darkness: { binder_id: 3, page: 19 },
  metal: { binder_id: 3, page: 20 }, dragon: { binder_id: 3, page: 27 },
  colorless: { binder_id: 3, page: 28 },
}

async function install(page, { binderCount = null, failNext = false, noSpare = false } = {}) {
  const state = demoState()
  if (binderCount) {
    state.addBinder(makeBinder({ id: 9, name: 'Big Binder', color: '#8b5cf6', pages: binderCount, columns: 4, rows: 3 }))
  }
  const writes = []
  let fail = failNext
  await page.addInitScript(() => {
    localStorage.setItem('token', 'synthetic-test-token')
    localStorage.setItem('app_language', 'en')
  })
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (path === '/api/sort/binders') {
      return json({
        binders: state.all(),
        room: ROOM,
        spares: noSpare ? {} : SPARES,
        roomTarget: 4,
        boxBinderName: 'Shoebox',
      })
    }
    if (path === '/api/collection/unfiled-summary') return json({ copies: 0, value: 0 })
    if (path.startsWith('/api/sort/binders/') && request.method() === 'PATCH') {
      const id = Number(path.split('/').pop())
      const body = request.postDataJSON()
      writes.push({ id, body })
      if (fail) {
        fail = false
        return json({ detail: 'Placeholder failure' }, 500)
      }
      return json(state.patch(id, body))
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
  return { state, writes, setFail: value => { fail = value } }
}

test('sections screen marks pages, batches taps, toggles protection, restores on error and disables offline', async ({ page, isMobile }, testInfo) => {
  const fixture = await install(page)
  await page.goto('/sort/sections')
  await expect(page.getByRole('heading', { name: 'Binder sections' })).toBeVisible()
  await expect(page.getByText('40 pages, 4 × 3')).toBeVisible()
  await expect(page.getByRole('button', { name: /^Red Binder/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Grass', exact: true })).toHaveAttribute('aria-pressed', 'true')
  const pageButton = number => page.locator(`button[aria-label^="Page ${number},"]`)
  const page2 = pageButton(2)
  await expect(page2).toHaveAttribute('aria-pressed', 'true')
  const page14 = pageButton(14)
  await expect(page14).toHaveAttribute('aria-pressed', 'false')
  await page14.click()
  const page15 = pageButton(15)
  await page15.click()
  await expect(page14).toHaveAttribute('aria-pressed', 'true')
  await expect(page15).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => fixture.writes.length).toBe(1)
  expect(fixture.writes[0].body).toEqual({ pages: { 14: 'grass', 15: 'grass' } })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  await expect(page.getByText('Tap a page again to clear it.')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Room to grow' })).toBeVisible()
  await expect(page.getByText('Room for 2 more').first()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add Red Binder p14' })).toBeVisible()
  await page14.click()
  await expect(page14).toHaveAttribute('aria-pressed', 'false')
  await expect.poll(() => fixture.writes.length).toBe(2)
  expect(fixture.writes[1].body).toEqual({ pages: { 14: null } })

  const protection = page.getByRole('button', { name: /Never swap cards out of this binder/ })
  await expect(protection).toHaveAttribute('aria-pressed', 'false')
  await protection.click()
  await expect(protection).toHaveAttribute('aria-pressed', 'true')
  await expect.poll(() => fixture.writes.length).toBe(3)
  expect(fixture.writes[2].body).toEqual({ protected: true })

  // A failed save restores the server snapshot and shows a toast.
  fixture.setFail(true)
  const page16 = pageButton(16)
  await page16.click()
  await expect(page16).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByText('The change could not be saved. Your earlier marks are back.')).toBeVisible()
  await expect(page16).toHaveAttribute('aria-pressed', 'false')

  if (isMobile) {
    await page.context().setOffline(true)
    await expect(page.getByText('Offline. Reconnect to change page sections.')).toBeVisible()
    await expect(page16).toBeDisabled()
    await page.context().setOffline(false)
    await expect(page16).toBeEnabled()
  }

  await page.screenshot({ path: testInfo.outputPath('sections-grass.png'), fullPage: true })
})

test('section labels fit at 390px without truncating Supporters', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Phone width at 390px')
  await install(page)
  await page.goto('/sort/sections')
  await page.getByRole('button', { name: /^Red Binder/ }).click()
  const supporters = page.getByRole('button', { name: 'Supporters', exact: true })
  await expect(supporters).toBeVisible()
  const label = supporters.locator('span').last()
  const fit = await label.evaluate(el => ({
    text: el.textContent,
    overflow: getComputedStyle(el).textOverflow,
    scrollWidth: el.scrollWidth,
    clientWidth: el.clientWidth,
  }))
  expect(fit.text).toBe('Supporters')
  expect(fit.overflow).not.toBe('ellipsis')
  expect(fit.scrollWidth).toBeLessThanOrEqual(fit.clientWidth + 1)
  await page.screenshot({ path: '/tmp/opencode/sort-new-cards/shots-step4/09-sections-supporters-390.png', fullPage: true })
})

test('sections screen demo states for screenshots and 500-page grid', async ({ page, isMobile }, testInfo) => {
  test.skip(!isMobile, 'Phone screenshots at 390px')
  const fixture = await install(page)
  await page.goto('/sort/sections')
  await expect(page.getByText('40 pages, 4 × 3')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('sections-red-390.png'), fullPage: true })
  const protection = page.getByRole('button', { name: /Never swap cards out of this binder/ })
  await protection.click()
  await expect(protection).toHaveAttribute('aria-pressed', 'true')
  await page.screenshot({ path: testInfo.outputPath('sections-protected-390.png'), fullPage: true })
  await page.getByRole('button', { name: /^Shoebox/ }).click()
  await expect(page.getByText('Pages are off for this binder.')).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open binder settings' })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('sections-pages-off-390.png'), fullPage: true })
  await page.getByRole('button', { name: /^Blue Binder/ }).click()
  await expect(page.getByText('20 pages, 3 × 3')).toBeVisible()
  await page.getByRole('button', { name: 'Water', exact: true }).click()
  await page.screenshot({ path: testInfo.outputPath('sections-blue-390.png'), fullPage: true })
  await expect.poll(() => fixture.writes.length).toBe(1)

  const big = await install(page, { binderCount: 500 })
  await page.goto('/sort/sections')
  await page.getByRole('button', { name: /^Big Binder/ }).click()
  await expect(page.getByRole('button', { name: /Page 500, not marked/ })).toHaveCount(1)
  expect(big.writes).toHaveLength(0)
})

test('room to grow offers a spare page and add binder opens the create form', async ({ page, isMobile }) => {
  const fixture = await install(page)
  await page.goto('/sort/sections')
  await expect(page.getByRole('heading', { name: 'Room to grow' })).toBeVisible()
  await page.getByRole('button', { name: 'Add Red Binder p14' }).click()
  await expect.poll(() => fixture.writes.length).toBe(1)
  expect(fixture.writes[0].body).toEqual({ pages: { 14: 'grass' } })

  await page.screenshot({
    path: `${SHOTS6}/sections-room-${isMobile ? '390' : 'desktop'}.png`, fullPage: true,
  })

  await install(page, { noSpare: true })
  await page.goto('/sort/sections')
  await expect(page.getByText('No spare pages left in any binder. When a type fills up, its new cards wait in Shoebox.')).toBeVisible()
  await page.screenshot({
    path: `${SHOTS6}/sections-no-spare-${isMobile ? '390' : 'desktop'}.png`, fullPage: true,
  })
  const addBinder = page.getByRole('link', { name: 'Add a binder' })
  await expect(addBinder).toHaveAttribute('href', '/binders?new=1')
  await addBinder.click()
  await expect(page.getByPlaceholder('Card List name...')).toBeVisible()
  if (isMobile) {
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  }
})
