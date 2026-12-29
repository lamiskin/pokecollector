import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

test.afterEach(({ page }) => expectNoCardPageErrors(page))

for (const width of [390, 1440]) {
  test(`duplicates Where column lists linked copies and loose count at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await collectionFixture(page, {
      routePath: '/analytics', readySelector: 'h1',
      extraResponses: items => ({
        '/api/analytics/duplicates': [{
          ...items[0].card,
          id: items[0].id,
          card_id: items[0].card_id,
          quantity: 3,
          price_market: 3.5,
          price_min: 2,
          price_max: 5,
          total_value: 10.5,
          locations: [
            { list_id: 5, list_name: 'Trade binder', list_type: 'collection', quantity: 1 },
            { list_id: 9, list_name: 'Play deck', list_type: 'physical_deck', quantity: 1 },
          ],
          loose_copies: 1,
        }],
      }),
    })
    await expect(page.getByRole('heading', { name: 'Analytics' })).toBeVisible()
    if (width >= 768) {
      await expect(page.getByRole('columnheader', { name: 'Where', exact: true })).toBeVisible()
      const row = page.locator('tbody tr').filter({ hasText: 'Window card 0000' })
      await expect(row).toHaveCount(1)
      const where = row.locator('td').filter({ hasText: 'Trade binder' })
      await expect(where.getByRole('link', { name: 'Trade binder ×1', exact: true })).toHaveAttribute('href', '/binders/5')
      await expect(where.getByRole('link', { name: 'Play deck ×1', exact: true })).toHaveAttribute('href', '/decks/9')
      await expect(where).toContainText('1 loose')
      await expect(row).toContainText('€2.00 – €5.00')
    } else {
      const mobile = page.locator('div.md\\:hidden').last()
      await expect(mobile.getByRole('link', { name: 'Trade binder ×1', exact: true })).toHaveAttribute('href', '/binders/5')
      await expect(mobile.getByRole('link', { name: 'Play deck ×1', exact: true })).toHaveAttribute('href', '/decks/9')
      await expect(mobile).toContainText('1 loose')
      await expect(mobile).toContainText('€2.00 – €5.00')
    }
  })
}
