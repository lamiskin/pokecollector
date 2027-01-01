import { expect, test } from '@playwright/test'

const USER = { id: 1, username: 'Range owner', role: 'admin', is_active: true, must_change_password: false }

const BASE_RESPONSES = {
  '/api/auth/mode': { multi_user: true, locked: false },
  '/api/auth/me': USER,
  '/api/settings/': {
    language: 'en', currency: 'EUR', exchange_rate: 1, price_primary: 'trend', price_display: '["trend"]',
    tcgdex_sync_languages: 'en', hidden_set_ids: '[]', set_overview_filters: '{}',
  },
  '/api/settings/tcgdex-filter-languages': ['en'],
  '/api/settings/exchange-rate': { rate: 1 },
  '/api/profile/': { feature_enabled: false },
  '/api/collection/': [],
  '/api/collection/printing-detail-tags': [],
  '/api/collection/unfiled-summary': { items: 0, copies: 0 },
  '/api/sets/': [],
  '/api/binders/': [],
  '/api/decks/': [],
  '/api/wishlist/': [],
  '/api/wishlist/binder-wishes': [],
  '/api/wishlist/open': [],
  '/api/cards/custom': [],
  '/api/cards/rarities': [],
  '/api/cards/recognize/jobs': { jobs: [] },
  '/api/products/summary': {},
  '/api/dashboard/': {},
  '/api/sync/status': {},
  '/api/health': { status: 'ok', service: 'pokemon-tcg-collection', api_level: 1, features: [] },
}

const stampFor = (index, total) => new Date(Date.UTC(2026, 0, 1) + (total - index) * 1000).toISOString()

function makeCard(id, name, index = 0, total = 1) {
  return {
    id,
    tcg_card_id: id.replace(/_en$/, ''),
    card_id: id,
    name,
    number: String(index + 1),
    lang: 'en',
    category: 'Pokemon',
    supertype: 'Pokemon',
    rarity: 'Common',
    set_id: 'range_en',
    set_ref: { id: 'range_en', name: 'Range set', abbreviation: 'RNG' },
    images_small: 'https://example.invalid/small.webp',
    images_large: 'https://example.invalid/large.webp',
    added_at: stampFor(index, total),
    purchase_price: null,
  }
}

async function install(page, responses) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'range-selection-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await page.route('**/api/**', route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path.startsWith('/api/images/')) return route.fulfill({ status: 404, json: { detail: 'No test artwork' } })
    const value = typeof responses === 'function' ? responses(path, request, url) : responses[path]
    if (value === undefined) {
      if (request.method() !== 'GET') return route.fulfill({ json: {} })
      return route.fulfill({ json: {} })
    }
    return route.fulfill({ json: value })
  })
}

async function collectionRange(page, { count = 4, names } = {}) {
  const items = Array.from({ length: count }, (_, index) => {
    const id = index + 1
    const name = names?.[index] ?? `Range card ${id}`
    const card = makeCard(`range-${id}_en`, name, index, count)
    return {
      id,
      card_id: card.id,
      card,
      quantity: 1,
      condition: 'NM',
      variant: 'Normal',
      lang: 'en',
      printing_details: [],
      added_at: card.added_at,
    }
  })
  await install(page, { ...BASE_RESPONSES, '/api/collection/': items })
  await page.goto('/collection')
  await expect(page.locator('.binder-grid [data-window-item]').first()).toBeVisible({ timeout: 20_000 })
  return items
}

async function enterCollectionSelect(page) {
  await page.getByRole('button', { name: 'Select cards', exact: true }).click()
  await expect(page.getByText(/entries · .* copies selected/)).toBeVisible()
}

const cardButton = (page, id) => page.locator(`.binder-grid [data-window-item="${id}"] .unified-card-primary-action`)

test('collection grid selects a range and clears it with Shift-click', async ({ page }) => {
  await collectionRange(page)
  await enterCollectionSelect(page)

  await cardButton(page, 1).click()
  await expect(page.getByText('1 entries · 1 copies selected', { exact: true })).toBeVisible()

  await cardButton(page, 3).click({ modifiers: ['Shift'] })
  await expect(page.getByText('3 entries · 3 copies selected', { exact: true })).toBeVisible()
  for (const id of [1, 2, 3]) await expect(cardButton(page, id)).toHaveAttribute('aria-pressed', 'true')
  await expect(cardButton(page, 4)).toHaveAttribute('aria-pressed', 'false')

  await cardButton(page, 1).click({ modifiers: ['Shift'] })
  await expect(page.getByText('0 entries · 0 copies selected', { exact: true })).toBeVisible()
  for (const id of [1, 2, 3, 4]) await expect(cardButton(page, id)).toHaveAttribute('aria-pressed', 'false')
})

test('sorting resets the range anchor', async ({ page }) => {
  await collectionRange(page, { names: ['Alpha', 'Gamma', 'Delta', 'Beta'] })
  await enterCollectionSelect(page)

  await cardButton(page, 1).click()
  await expect(page.getByText('1 entries · 1 copies selected', { exact: true })).toBeVisible()

  await page.getByLabel('Sort by', { exact: true }).selectOption('name')
  await expect(page.locator('.binder-grid [data-window-item]').first()).toHaveAttribute('data-window-item', '2')

  await cardButton(page, 3).click({ modifiers: ['Shift'] })
  await expect(page.getByText('2 entries · 2 copies selected', { exact: true })).toBeVisible()
  await expect(cardButton(page, 1)).toHaveAttribute('aria-pressed', 'true')
  await expect(cardButton(page, 3)).toHaveAttribute('aria-pressed', 'true')
  await expect(cardButton(page, 4)).toHaveAttribute('aria-pressed', 'false')
})

test('leaving and re-entering select mode clears the anchor', async ({ page }) => {
  await collectionRange(page)
  await enterCollectionSelect(page)

  await cardButton(page, 1).click()
  await expect(page.getByText('1 entries · 1 copies selected', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Cancel selection', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Select cards', exact: true })).toBeVisible()

  await enterCollectionSelect(page)
  await cardButton(page, 3).click({ modifiers: ['Shift'] })
  await expect(page.getByText('1 entries · 1 copies selected', { exact: true })).toBeVisible()
  await expect(cardButton(page, 3)).toHaveAttribute('aria-pressed', 'true')
  await expect(cardButton(page, 1)).toHaveAttribute('aria-pressed', 'false')
})

test('a range over 500 entries is rejected with the existing limit error', async ({ page }) => {
  await collectionRange(page, { count: 502 })
  await enterCollectionSelect(page)

  await cardButton(page, 1).click()
  await expect(page.getByText('1 entries · 1 copies selected', { exact: true })).toBeVisible()
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
  const last = cardButton(page, 502)
  await expect(last).toBeVisible({ timeout: 15_000 })
  expect(await page.locator('.binder-grid [data-window-item]').count()).toBeLessThan(502)

  await last.click({ modifiers: ['Shift'] })
  await expect(page.getByRole('alert')).toContainText('Select up to 500 entries at a time')
  await expect(page.getByText('1 entries · 1 copies selected', { exact: true })).toBeVisible()
})

test('collection list checkboxes select a range with Shift-click', async ({ page }) => {
  await collectionRange(page, { names: ['List card 1', 'List card 2', 'List card 3', 'List card 4'] })
  await page.getByRole('button', { name: 'List view', exact: true }).click()
  await page.getByRole('button', { name: 'Select cards', exact: true }).click()
  const checkbox = name => page.getByRole('checkbox', { name: `Select cards ${name}`, exact: true })
  await checkbox('List card 1').click()
  await expect(checkbox('List card 1')).toBeChecked()
  await checkbox('List card 3').click({ modifiers: ['Shift'] })
  await expect(checkbox('List card 1')).toBeChecked()
  await expect(checkbox('List card 2')).toBeChecked()
  await expect(checkbox('List card 3')).toBeChecked()
  await expect(checkbox('List card 4')).not.toBeChecked()
  await expect(page.getByText('3 entries · 3 copies selected', { exact: true })).toBeVisible()
})

test('a long virtualized range selects 80+ cards without selecting text', async ({ page }) => {
  await collectionRange(page, { count: 120 })
  await enterCollectionSelect(page)

  await cardButton(page, 1).click()
  await page.evaluate(() => window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'instant' }))
  const last = cardButton(page, 120)
  await expect(last).toBeVisible({ timeout: 15_000 })
  expect(await page.locator('.binder-grid [data-window-item]').count()).toBeLessThan(120)

  await last.click({ modifiers: ['Shift'] })
  await expect(page.getByText('120 entries · 120 copies selected', { exact: true })).toBeVisible()
  await expect(last).toHaveAttribute('aria-pressed', 'true')
  expect(await page.evaluate(() => window.getSelection()?.toString() || '')).toBe('')
})

test('Shift+Space and Shift+Enter activate card ranges from the keyboard', async ({ page }) => {
  await collectionRange(page)
  await enterCollectionSelect(page)

  await cardButton(page, 1).click()
  await cardButton(page, 2).focus()
  await page.keyboard.down('Shift')
  await page.keyboard.press('Space')
  await page.keyboard.up('Shift')
  await expect(page.getByText('2 entries · 2 copies selected', { exact: true })).toBeVisible()

  await cardButton(page, 3).focus()
  await page.keyboard.down('Shift')
  await page.keyboard.press('Enter')
  await page.keyboard.up('Shift')
  await expect(page.getByText('3 entries · 3 copies selected', { exact: true })).toBeVisible()
})

test('set detail selects card ranges', async ({ page }) => {
  const cards = Array.from({ length: 4 }, (_, index) => ({
    ...makeCard(`set-${index + 1}_en`, `Set card ${index + 1}`, index, 4),
    owned: false,
    variants_normal: true,
  }))
  await install(page, {
    ...BASE_RESPONSES,
    '/api/sets/set-range/checklist': {
      set: { id: 'set-range', name: 'Range set', lang: 'en', series: 'Range' },
      cards,
      total_count: cards.length,
      owned_count: 0,
      progress: 0,
    },
  })
  await page.goto('/sets/set-range')
  await expect(page.locator('[data-window-item]').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Select cards', exact: true }).click()
  await expect(page.getByRole('toolbar', { name: 'Select cards' })).toBeVisible()
  const button = id => page.locator(`[data-window-item="${id}"] .unified-card-primary-action`)
  await button('set-1_en').click()
  await button('set-3_en').click({ modifiers: ['Shift'] })
  await expect(page.getByText('3 selected', { exact: true })).toBeVisible()
})

test('card search selects a range within the current page', async ({ page }) => {
  const cards = Array.from({ length: 4 }, (_, index) => ({
    ...makeCard(`search-${index + 1}_en`, `Search card ${index + 1}`, index, 4),
    price_market: 2,
    price_trend: 2,
  }))
  await install(page, {
    ...BASE_RESPONSES,
    '/api/cards/search': { data: cards, total_count: cards.length, page: 1, page_size: 20 },
  })
  await page.goto('/search?q=range')
  await expect(page.locator('[data-window-item]').first()).toBeVisible({ timeout: 20_000 })
  await page.getByRole('button', { name: 'Select cards', exact: true }).click()
  const actions = page.getByRole('toolbar', { name: 'Select cards' })
  await expect(actions).toBeVisible()
  const button = id => page.locator(`[data-window-item="${id}"] .unified-card-primary-action`)
  await button('search-1_en').click()
  await button('search-3_en').click({ modifiers: ['Shift'] })
  await expect(actions).toContainText('3 selected')
})

test('wishlist selects a range and has a select-all-shown button', async ({ page }) => {
  const items = Array.from({ length: 4 }, (_, index) => {
    const id = index + 1
    const card = makeCard(`wish-${id}_en`, `Wish card ${id}`, index, 4)
    return {
      id,
      card_id: card.id,
      quantity: 1,
      card,
      price_alert_above: null,
      price_alert_below: null,
      created_at: card.added_at,
    }
  })
  await install(page, { ...BASE_RESPONSES, '/api/wishlist/': items })
  await page.goto('/wishlist')
  await expect(page.locator('[data-wishlist-entry]')).toHaveCount(4)
  await page.getByRole('button', { name: 'Select cards', exact: true }).click()
  const entries = page.locator('[data-wishlist-entry] button[aria-pressed]')
  await expect(entries).toHaveCount(4)
  await entries.nth(0).click()
  await entries.nth(2).click({ modifiers: ['Shift'] })
  await expect(page.getByRole('region', { name: 'Selection actions' })).toContainText('3 selected')
  await page.getByRole('button', { name: 'Select all shown', exact: true }).click()
  await expect(page.getByRole('region', { name: 'Selection actions' })).toContainText('4 selected')
})

async function productsPicker(page, count) {
  const collection = Array.from({ length: count }, (_, index) => {
    const id = index + 1
    const card = makeCard(`product-${id}_en`, `Product card ${id}`, index, count)
    return {
      id,
      card_id: card.id,
      card,
      quantity: 1,
      variant: 'Normal',
      condition: 'NM',
      lang: 'en',
      printing_details: [],
      purchase_price: null,
      added_at: card.added_at,
    }
  })
  const product = {
    id: 71,
    product_name: 'Fixture product',
    product_type: 'Booster Box',
    purchase_price: 100,
    purchase_date: '2026-05-30',
    lifecycle_status: 'opened',
    product_cards: [],
    ledger_entries: [],
  }
  await install(page, {
    ...BASE_RESPONSES,
    '/api/products/': [product],
    '/api/products/summary': {},
    '/api/collection/': collection,
  })
  await page.goto('/products?productId=71')
  const productDialog = page.getByRole('dialog', { name: 'Cards for Fixture product' })
  await expect(productDialog).toBeVisible({ timeout: 20_000 })
  await productDialog.getByRole('button', { name: 'Select cards', exact: true }).click()
  const picker = page.getByRole('dialog', { name: 'Link cards to Fixture product' })
  await expect(picker).toBeVisible()
  return picker
}

test('products selects a range of collection cards', async ({ page }) => {
  const picker = await productsPicker(page, 4)
  const rows = picker.locator('button.min-w-0.flex-1')
  await expect(rows).toHaveCount(4)
  await rows.nth(0).click()
  await rows.nth(2).click({ modifiers: ['Shift'] })
  await expect(picker.getByText('3 selected', { exact: true })).toBeVisible()
  for (let index = 0; index < 4; index += 1) {
    const checkbox = picker.getByRole('checkbox', { name: `Select Product card ${index + 1}`, exact: true })
    if (index < 3) await expect(checkbox).toBeChecked()
    else await expect(checkbox).not.toBeChecked()
  }
})

test('products fills a range up to 200 entries and shows the limit notice', async ({ page }) => {
  const picker = await productsPicker(page, 205)
  const rows = picker.locator('button.min-w-0.flex-1')
  await expect(rows).toHaveCount(205)
  await rows.nth(0).click()
  const last = rows.nth(204)
  await last.scrollIntoViewIfNeeded()
  await last.click({ modifiers: ['Shift'] })
  await expect(picker.getByText('200 selected', { exact: true })).toBeVisible()
  await expect(picker.getByRole('status')).toHaveText('Selected from visible cards: 199. Skipped due to the 200-entry limit: 5.')
})

test('binder gallery forwards Shift-click ranges', async ({ page }) => {
  const binder = { id: 11, name: 'Range binder', binder_type: 'wishlist', color: '#e3000b' }
  const rows = Array.from({ length: 4 }, (_, index) => {
    const id = index + 1
    const card = makeCard(`binder-${id}_en`, `Binder card ${id}`, index, 4)
    return {
      ...card,
      id: 100 + id,
      binder_card_id: 100 + id,
      card_id: card.id,
      card,
      collection_item_id: id,
      required_quantity: 1,
      quantity: 1,
      owned_quantity: 0,
      available_quantity: 0,
      missing_quantity: 1,
    }
  })
  await install(page, {
    ...BASE_RESPONSES,
    '/api/binders/': [binder],
    '/api/binders/11/cards': { binder, cards: rows, available_collection_item_quantities: {} },
  })
  await page.goto('/binders/11')
  await expect(page.locator('[data-window-item]').first()).toBeVisible({ timeout: 20_000 })
  if (page.viewportSize().width < 640) {
    await page.getByRole('button', { name: 'More actions', exact: true }).click()
  }
  await page.getByRole('button', { name: 'Select cards', exact: true }).click()
  const button = id => page.locator(`[data-window-item="${id}"] .unified-card-primary-action`)
  await button(101).click()
  await button(103).click({ modifiers: ['Shift'] })
  await expect(page.getByText('3 entries · 3 copies selected', { exact: true })).toBeVisible()
})
