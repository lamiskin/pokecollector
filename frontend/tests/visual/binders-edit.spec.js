import { expect, test } from '@playwright/test'

const USER = { id: 1, username: 'demo', role: 'admin', is_active: true, must_change_password: false }

const binders = [
  { id: 61, name: 'Alpha binder', binder_type: 'collection', color: '#3b82f6', card_count: 3, unique_card_count: 2 },
  { id: 62, name: 'Beta binder', binder_type: 'collection', color: '#22c55e', card_count: 2, unique_card_count: 2 },
]

async function install(page) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'synthetic-binders-edit-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path === '/api/auth/mode') return route.fulfill({ json: { multi_user: true, locked: false } })
    if (path === '/api/auth/me') return route.fulfill({ json: USER })
    if (path === '/api/settings/') {
      return route.fulfill({
        json: {
          language: 'en', currency: 'EUR', exchange_rate: 1, price_primary: 'trend',
          price_display: '["trend"]', debug_mode: 'false', holo_effects_enabled: 'false',
        },
      })
    }
    if (path === '/api/settings/exchange-rate') return route.fulfill({ json: { rate: 1 } })
    if (path === '/api/settings/tcgdex-filter-languages') {
      return route.fulfill({ json: { languages: [{ code: 'en', name: 'English' }] } })
    }
    if (path === '/api/profile/') return route.fulfill({ json: { feature_enabled: false, is_profile_public: false } })
    if (path === '/api/wishlist/' || path === '/api/wishlist/binder-wishes' || path === '/api/wishlist/open') {
      return route.fulfill({ json: [] })
    }
    if (path === '/api/sync/status') return route.fulfill({ json: { is_running: false, is_price_sync_running: false } })
    if (path === '/api/sets/') return route.fulfill({ json: [] })
    if (path === '/api/collection/unfiled-summary') return route.fulfill({ json: { copies: 0 } })
    if (path === '/api/binders/') return route.fulfill({ json: binders })
    if (path === '/api/cards/collection-defaults') return route.fulfill({ json: { results: {}, missing: [] } })
    return route.fulfill({ json: {} })
  })
}

test('editing a binder uses the full grid width on a phone without sideways scroll', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'checks the 390 px phone layout')
  await install(page)
  await page.goto('/binders', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Card Lists' })).toBeVisible()
  const alpha = page.locator('.card').filter({ has: page.getByRole('heading', { name: 'Alpha binder', exact: true }) })
  await alpha.getByRole('button', { name: 'Rename Alpha binder' }).click()
  await expect(page.getByPlaceholder('Card List name...')).toBeVisible()

  const metrics = await page.evaluate(() => {
    const input = document.querySelector('input[placeholder="Card List name..."]')
    const formCard = input.closest('.card')
    const wrapper = formCard.parentElement
    const grid = wrapper.parentElement
    const gridBox = grid.getBoundingClientRect()
    const formBox = formCard.getBoundingClientRect()
    const otherCard = [...grid.querySelectorAll('.card')].find(card => card !== formCard)
    const otherBox = otherCard?.getBoundingClientRect()
    const label = [...document.querySelectorAll('p')].find(el => el.textContent === 'Choose Pokémon icon')
    let lines = 0
    if (label) {
      const range = document.createRange()
      range.selectNodeContents(label)
      lines = new Set([...range.getClientRects()].filter(rect => rect.width > 0).map(rect => Math.round(rect.top))).size
    }
    return {
      gridWidth: gridBox.width,
      formWidth: formBox.width,
      otherWidth: otherBox?.width ?? 0,
      labelLines: lines,
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }
  })

  expect(metrics.otherWidth).toBeGreaterThan(0)
  expect(Math.abs(metrics.formWidth - metrics.gridWidth)).toBeLessThanOrEqual(2)
  expect(metrics.labelLines).toBeGreaterThan(0)
  expect(metrics.labelLines).toBeLessThanOrEqual(2)
  expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.innerWidth)
  // The binder that is not being edited stays in its own half-width cell.
  expect(metrics.otherWidth).toBeLessThan(metrics.gridWidth * 0.6)
})
