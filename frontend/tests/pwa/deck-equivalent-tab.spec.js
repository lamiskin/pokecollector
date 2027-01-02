import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

for (const width of [1100, 390]) {
  for (const mode of ['exact', 'equivalent']) {
    test(`equivalent-print review explains ${mode} changes at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      const writes = []
      let card
      await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
        card = { ...items[0].card, name: 'Nest Ball' }
        return { '/api/decks/1': { id: 1, name: 'Print review', binder_type: 'deck', target_size: 60, format: 'Casual', composition_counts: {}, entries: [mode, mode === 'exact' ? 'equivalent' : 'exact'].map((requirement_mode, index) => ({ id: 11 + index, card_id: card.id, card, variant: 'Normal', requirement_mode, required_quantity: 2, owned_quantity: 0, shortage: 2 })), current_card_count: 4 } }
      } })
      await page.route(/\/api\/binders\/1\/entries\/11\/equivalent-prints/, route => route.fulfill({ json: { equivalents: [
        { ...card, is_current: true, set_name: 'Current set', owned_quantity: 0 },
        { ...card, id: 'alternate_en', is_current: false, set_name: 'Alternative set', number: '42', owned_quantity: 3 },
      ] } }))
      await page.route(/\/api\/binders\/1\/entries\/11\/card$/, route => { writes.push(route.request().postDataJSON()); return route.fulfill({ json: {} }) })
      await page.getByTestId('card-list-gallery').locator('[data-window-item]').first().click()
      const dialog = page.getByRole('dialog')
      await dialog.getByRole('tab', { name: 'Equivalent prints' }).click()
      const requirements = dialog.getByRole('group', { name: 'Requirement to change', exact: true })
      await expect(dialog.getByRole('combobox')).toHaveCount(0)
      const first = requirements.getByRole('button', { name: new RegExp(mode === 'exact' ? '^This exact print' : '^Any equivalent print') })
      const second = requirements.getByRole('button', { name: new RegExp(mode === 'exact' ? '^Any equivalent print' : '^This exact print') })
      await expect(first).toHaveAttribute('aria-pressed', 'true')
      await second.click()
      await expect(second).toHaveAttribute('aria-pressed', 'true')
      await expect(dialog.getByRole('heading', { name: mode === 'exact' ? 'Change representative artwork' : 'Replace the required print', exact: true })).toBeVisible()
      expect(writes).toEqual([])
      await first.click()
      await expect(first).toHaveAttribute('aria-pressed', 'true')
      await expect(dialog.getByRole('heading', { name: mode === 'exact' ? 'Replace the required print' : 'Change representative artwork', exact: true })).toBeVisible()
      const choose = dialog.getByRole('button', { name: mode === 'exact' ? 'Choose this print' : 'Use this artwork', exact: true })
      await choose.scrollIntoViewIfNeeded()
      expect((await choose.boundingBox()).height).toBeGreaterThanOrEqual(40)
      await choose.click()
      await expect(dialog.getByRole('heading', { name: 'Review print change' })).toBeVisible()
      await expect(dialog.getByText('2 × Normal', { exact: true })).toBeVisible()
      expect(writes).toEqual([])
      await dialog.getByRole('button', { name: 'Back', exact: true }).click()
      expect(writes).toEqual([])
      await choose.click()
      await dialog.getByRole('button', { name: 'Apply change', exact: true }).click()
      await expect.poll(() => writes.length).toBe(1)
      expect(writes[0]).toEqual({ card_id: 'alternate_en', collection_item_id: null })
      expectNoCardPageErrors(page)
    })
  }
}
