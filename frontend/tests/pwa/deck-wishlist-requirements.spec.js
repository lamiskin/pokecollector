import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

for (const width of [1100, 390]) {
  for (const equivalentShortage of [true, false]) {
    test(`wishlist explains equivalent shortages ${equivalentShortage} at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      const writes = []
      await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => ({
        '/api/decks/1': { id: 1, name: 'Wishlist requirements', binder_type: 'deck', target_size: 60, format: 'Casual', missing_copy_count: 1, composition_counts: {}, entries: [
          { id: 11, card: items[0].card, card_id: items[0].card.id, requirement_mode: 'equivalent', required_quantity: 1, shortage: equivalentShortage ? 1 : 0 },
          { id: 12, card: items[1].card, card_id: items[1].card.id, requirement_mode: 'exact', required_quantity: 1, shortage: equivalentShortage ? 0 : 1 },
        ] },
      }) })
      await page.route('**/api/binders/1/wishlist', route => { writes.push(route.request().method()); return route.fulfill({ json: { added: 1 } }) })
      const button = page.getByRole('button', { name: 'Add missing to wishlist', exact: true })
      if (equivalentShortage) {
        await expect(button).toBeDisabled()
        await expect(page.getByText('Add missing needs specific prints. For missing equivalent requirements, choose the prints you want and add them directly to your wishlist. Changing deck artwork does not choose which prints to buy.', { exact: true })).toBeVisible()
        await expect(button).toHaveAttribute('aria-describedby', 'deck-wishlist-requirements')
        expect(writes).toEqual([])
      } else {
        await expect(button).toBeEnabled()
        await button.click()
        await expect.poll(() => writes.length).toBe(1)
        await expect(page.locator('#deck-wishlist-requirements')).toHaveCount(0)
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      expectNoCardPageErrors(page)
    })
  }
}
