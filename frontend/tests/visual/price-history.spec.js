import { expect, test } from '@playwright/test'

const USER = { id: 1, username: 'Visual Reviewer', role: 'admin', is_active: true, must_change_password: false }
const CARD = {
  id: 'visual-card', card_id: 'visual-card', name: 'Visual card', number: '001', lang: 'en',
  set_id: 'visual-set_en', set_ref: { id: 'visual-set_en', name: 'Visual Set', abbreviation: 'VIS' },
  price_trend: 5, price_market: 5, price_tcg_normal_market: 7, price_tcg_usd_to_eur: 0.9,
}
const day = (index, trend, usd) => ({
  id: index, card_id: CARD.id, date: `2026-09-${String(index).padStart(2, '0')}`, price_trend: trend, price_market: trend,
  quotes: usd == null ? [] : [{ source: 'tcgplayer', finish: 'Normal', amount: usd, currency: 'USD', eur_rate: 0.9 }],
})

async function openPrices(page, history) {
  await page.addInitScript(user => {
    localStorage.setItem('token', 'visual-test-token')
    localStorage.setItem('user', JSON.stringify(user))
    localStorage.setItem('app_language', 'en')
  }, USER)
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname
    if (!path.startsWith('/api/')) return route.continue()
    if (path.startsWith('/api/images/')) return route.fulfill({ status: 404, json: {} })
    if (path.endsWith('/price-history')) return route.fulfill({ json: history })
    if (path === '/api/auth/mode') return route.fulfill({ json: { multi_user: true } })
    if (path === '/api/auth/me') return route.fulfill({ json: USER })
    if (path === '/api/settings/') return route.fulfill({ json: { language: 'en', currency: 'EUR', price_primary: 'trend' } })
    if (path === '/api/collection/') {
      return route.fulfill({ json: [{
        id: 1, card_id: CARD.id, quantity: 1, variant: 'Normal', condition: 'NM', lang: 'en',
        printing_details: [], added_at: '2026-07-20T12:00:00', card: CARD,
      }] })
    }
    return route.fulfill({ json: [] })
  })
  await page.goto('/collection')
  await page.getByRole('button', { name: /Visual card/ }).first().click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('tab', { name: 'Prices' }).click()
  const panel = dialog.locator('[data-price-history]')
  await panel.scrollIntoViewIfNeeded()
  return panel
}

const lines = panel => panel.locator('.recharts-area-curve')

test('price history draws a labelled line for each market', async ({ page }) => {
  const panel = await openPrices(page, [day(1, 4, 6), day(8, 4.6, 6.4), day(15, 4.4, 6.2), day(22, 5, 7)])
  await expect(lines(panel)).toHaveCount(2)
  await expect(panel.getByRole('listitem')).toHaveText([/Cardmarket · Trend.*25\.0%/, /TCGPlayer · Normal.*16\.7%/])
})

test('price history shows a card only TCGplayer prices', async ({ page }) => {
  const panel = await openPrices(page, [day(1, null, 6), day(8, null, 7)])
  await expect(lines(panel)).toHaveCount(1)
  await expect(panel.getByRole('listitem')).toHaveText([/TCGPlayer · Normal/])
})

test('price history marks a single recorded day', async ({ page }) => {
  const panel = await openPrices(page, [day(1, null, 6)])
  await expect(panel.locator('.recharts-area-dot')).toHaveCount(1)
})

test('price history says when nothing has been recorded', async ({ page }) => {
  const panel = await openPrices(page, [day(1, null, null), day(8, null, null)])
  await expect(panel).toContainText('No price history yet')
  await expect(panel.locator('svg')).toHaveCount(0)
})

test('price history shows yen prices for a Japanese card', async ({ page }) => {
  const yen = (index, amount) => ({
    ...day(index, null, null), quotes: [{ source: 'suruga_ya', finish: 'Normal', amount, currency: 'JPY', eur_rate: 0.0054 }],
  })
  const panel = await openPrices(page, [yen(1, 1000), yen(8, 1100), yen(15, 1250)])
  await expect(lines(panel)).toHaveCount(1)
  await expect(panel.getByRole('listitem')).toHaveText([/Suruga-ya · Normal.*25\.0%/])
})
