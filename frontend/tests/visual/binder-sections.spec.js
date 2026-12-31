import { expect, test } from '@playwright/test'

const initial = () => ({
  binder_id: 11,
  layout: { page_count: 2, rows: 3, columns: 3, first_page_single: false },
  revision: 'r1',
  can_undo: false,
  wishes: [],
  entries: [
    {
      binder_card_id: 71, card_id: 'sample-1_en', name: 'Sample Pikachu', quantity: 1,
      unplaced_quantity: 0, owned_quantity: 1, collection_item_id: 21, variant: 'Holo',
      lang: 'en', unresolved: false, has_scan_photo: false,
    },
  ],
  placements: [
    { id: '11111111-1111-4111-8111-111111111111', binder_card_id: 71, card_id: 'sample-1_en', page: 1, slot: 2 },
  ],
  placed_count: 1,
  unplaced_count: 0,
})

const binder = {
  id: 11, name: 'Sample physical binder', color: '#3b82f6', binder_type: 'collection',
  card_count: 1, unique_card_count: 1, is_public: true,
}

async function install(page, {
  sortEnabled = true,
  sections = {},
  holdBinderId = 3,
  boxBinderId = 5,
  patchFail = null,
} = {}) {
  const state = initial()
  const sortSections = {}
  for (const [page, section] of Object.entries(sections)) {
    if (section) sortSections[String(page)] = section
  }
  const sortWrites = []
  const sortRequests = []
  const serializeSortBinder = () => ({
    id: 11,
    name: binder.name,
    color: binder.color,
    layout: state.layout,
    protected: false,
    pages: Array.from({ length: state.layout.page_count }, (_, index) => {
      const page = index + 1
      return {
        page,
        section: sortSections[String(page)] ?? null,
        placed: state.placements.filter(placement => placement.page === page).length,
        wished: 0,
      }
    }),
  })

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
    if (path.startsWith('/api/images/') || path.startsWith('/api/pokedex/images/')) {
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="126" height="176"><rect width="126" height="176" fill="#17294d"/><rect x="8" y="8" width="110" height="160" rx="5" fill="#dfbd49"/></svg>',
      })
    }
    if (path.startsWith('/api/sort/')) sortRequests.push(`${request.method()} ${path}`)
    if (path === '/api/sort/binders') {
      return json({
        binders: [serializeSortBinder()],
        room: {},
        spares: {},
        roomTarget: 4,
        boxBinderName: boxBinderId === 11 ? binder.name : '',
      })
    }
    if (path === '/api/sort/setup') {
      return json({
        holdBinderId, boxBinderId, variant: 'Reverse Holo', condition: 'NM', room: 4,
      })
    }
    if (path === '/api/sort/binders/11' && request.method() === 'PATCH') {
      const body = request.postDataJSON()
      sortWrites.push({ id: 11, body })
      if (patchFail) return json({ detail: patchFail }, 409)
      for (const [page, section] of Object.entries(body.pages || {})) {
        if (section === null) delete sortSections[page]
        else sortSections[page] = section
      }
      return json(serializeSortBinder())
    }
    if (path === '/api/settings/') {
      return json({
        language: 'en', price_primary: 'trend', currency: 'EUR',
        sort_cards_enabled: sortEnabled ? 'true' : 'false',
        holo_effects_enabled: 'false',
      })
    }
    if (path === '/api/auth/mode') return json({ multi_user: true })
    if (path === '/api/auth/me') {
      return json({ id: 1, username: 'Test Trainer', role: 'admin', is_active: true, must_change_password: false })
    }
    if (path === '/api/profile/') return json({ feature_enabled: false })
    if (path === '/api/settings/tcgdex-filter-languages') return json(['en'])
    if (path === '/api/pokedex/species') return json([])
    if (path === '/api/binders/11/layout') return json(state)
    if (path === '/api/binders/') return json([binder])
    const cards = state.entries.map(entry => ({
      ...entry,
      id: entry.card_id,
      number: '001',
      set_name: 'Sample set',
      quantity: entry.quantity,
      required_quantity: entry.quantity,
      owned_quantity: entry.owned_quantity ?? entry.quantity,
      collection_quantity: entry.quantity,
      max_assignable_quantity: entry.quantity,
    }))
    if (path === '/api/binders/11/cards') {
      return json({
        binder,
        cards,
        total_count: cards.length,
        unique_count: cards.length,
        owned_count: cards.length,
        available_collection_item_quantities: {},
      })
    }
    if (path === '/api/collection/') {
      return json(cards.map(card => ({
        id: card.collection_item_id, card_id: card.card_id, quantity: card.quantity, card,
      })))
    }
    return json([])
  })
  return { state, sortWrites, sortRequests }
}

test('a marked page shows its section label and an unmarked page shows nothing', async ({ page }) => {
  const fixture = await install(page, { sections: { 1: 'fire' } })
  await page.goto('/binders/11')
  const page1 = page.locator('section[aria-label="Page 1"]')
  await expect(page1.getByRole('button', { name: 'Section: Fire. Change' })).toBeVisible()
  await expect(page1.locator('.binder-section-label-text')).toHaveText('Fire')

  await page.getByLabel('Go to page', { exact: true }).selectOption('2')
  const page2 = page.locator('section[aria-label="Page 2"]')
  await expect(page2).toBeVisible()
  await expect(page2.locator('.binder-section-label')).toHaveCount(0)

  await page.getByRole('button', { name: 'Page overview', exact: true }).click()
  const overview = page.getByRole('dialog', { name: 'Page overview' })
  await expect(overview.getByRole('button', { name: /Page 1/ }).locator('.binder-section-label-text')).toHaveText('Fire')
  await expect(overview.getByRole('button', { name: /Page 2/ }).locator('.binder-section-label')).toHaveCount(0)
  expect(fixture.sortWrites).toHaveLength(0)
})

test('sorting off shows no labels or Sections button and makes no sort requests', async ({ page }) => {
  const fixture = await install(page, { sortEnabled: false, sections: { 1: 'fire' } })
  await page.goto('/binders/11')
  await expect(page.getByRole('button', { name: 'Layout settings' })).toBeVisible()
  await expect(page.locator('.binder-section-label')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Sections', exact: true })).toHaveCount(0)
  await page.waitForTimeout(250)
  expect(fixture.sortRequests).toEqual([])
  expect(fixture.sortWrites).toHaveLength(0)
})

test('open from the label, mark page 2 and save only the changed page', async ({ page }) => {
  const fixture = await install(page, { sections: { 1: 'fire' } })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Section: Fire. Change' }).click()
  const dialog = page.getByRole('dialog', { name: 'Sections in Sample physical binder' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Fire', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await dialog.getByRole('button', { name: /^Page 2, not marked/ }).click()
  await expect(dialog.getByRole('button', { name: /^Page 2, Fire/ })).toHaveAttribute('aria-pressed', 'true')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  expect(fixture.sortWrites).toHaveLength(1)
  expect(fixture.sortWrites[0].body).toEqual({ pages: { '2': 'fire' } })

  if (!(await page.locator('section[aria-label="Page 2"]').count())) {
    await page.getByLabel('Go to page', { exact: true }).selectOption('2')
  }
  const page2 = page.locator('section[aria-label="Page 2"]')
  await expect(page2.getByRole('button', { name: 'Section: Fire. Change' })).toBeVisible()
})

test('a failed save keeps the dialog open with its message and the draft', async ({ page }) => {
  const message = 'The starting binder and Singles box cannot have marked pages.'
  const fixture = await install(page, {
    sections: { 1: 'fire' },
    patchFail: { code: 'sort_binder_in_use', message },
  })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Section: Fire. Change' }).click()
  const dialog = page.getByRole('dialog', { name: 'Sections in Sample physical binder' })
  await dialog.getByRole('button', { name: /^Page 2, not marked/ }).click()
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('alert')).toContainText(message)
  await expect(dialog.getByRole('button', { name: /^Page 2, Fire/ })).toHaveAttribute('aria-pressed', 'true')
  expect(fixture.sortWrites).toHaveLength(1)
  await expect(dialog.getByRole('button', { name: 'Save', exact: true })).toBeEnabled()
})

test('the starting binder has no Sections button', async ({ page }) => {
  await install(page, { sections: { 1: 'fire' }, holdBinderId: 11 })
  await page.goto('/binders/11')
  await expect(page.getByRole('button', { name: 'Layout settings' })).toBeVisible()
  await expect(page.locator('.binder-section-label').first()).toBeVisible()
  await expect(page.locator('button.binder-section-label')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Sections', exact: true })).toHaveCount(0)
})

test('the longest section name causes no sideways scroll at 390px', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await install(page, { sections: { 1: 'supporters' } })
  await page.goto('/binders/11')
  const page1 = page.locator('section[aria-label="Page 1"]')
  await expect(page1.getByRole('button', { name: 'Section: Supporters. Change' })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)

  await page1.getByRole('button', { name: 'Section: Supporters. Change' }).click()
  const dialog = page.getByRole('dialog', { name: 'Sections in Sample physical binder' })
  await expect(dialog).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(await dialog.locator('form').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
})
