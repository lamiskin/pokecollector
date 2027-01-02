import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

for (const width of [1100, 390]) {
  test(`partial deck additions retain the rejected selection at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const deck = { id: 1, name: 'Partial additions', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [], composition_counts: {}, missing_copy_count: 0 }
    let cards
    await collectionFixture(page, { cardCount: 2, routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
      cards = items.slice(0, 2).map(item => item.card)
      return { '/api/decks/1': deck }
    } })
    const writes = []
    await page.route('**/api/decks/1/entries', route => {
      const payload = route.request().postDataJSON()
      writes.push(payload)
      if (payload.card_id === cards[1].id) return route.fulfill({ status: 422, json: { detail: 'A deck requirement cannot exceed 99 copies. No copies were added.' } })
      deck.entries = [{ id: 11, card: cards[0], card_id: cards[0].id, required_quantity: payload.required_quantity, requirement_mode: 'exact' }]
      return route.fulfill({ json: deck })
    })
    await page.getByRole('button', { name: 'Add cards', exact: true }).click()
    const grid = page.getByTestId('card-list-picker-grid')
    await grid.locator('[data-window-item]').nth(0).click()
    await grid.locator('[data-window-item]').nth(1).click()
    await page.getByRole('button', { name: 'Add (2)', exact: true }).filter({ visible: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Add', exact: true }).click()
    await expect.poll(() => writes.length).toBe(2)
    // Only the rejected card remains selected and can be retried; success is not added twice.
    await expect(page.getByRole('button', { name: 'Add (1)', exact: true }).filter({ visible: true })).toBeVisible()
    await expect(page.getByTestId('card-list-gallery').locator('[data-window-item]')).toHaveCount(1)
    await page.getByRole('button', { name: 'Add (1)', exact: true }).filter({ visible: true }).click()
    await page.getByRole('dialog').getByRole('button', { name: 'Add', exact: true }).click()
    await expect.poll(() => writes.length).toBe(3)
    expect(writes[2].card_id).toBe(cards[1].id)
    expect(writes.filter(row => row.card_id === cards[0].id)).toHaveLength(1)
    expectNoCardPageErrors(page)
  })

  test(`deck picker overlays without moving the editor at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const deck = { id: 1, name: 'Popup planning', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [], composition_counts: {}, missing_copy_count: 0, current_card_count: 0 }
    await collectionFixture(page, { cardCount: 2, routePath: '/decks/1', readySelector: 'h1', extraResponses: () => ({ '/api/decks/1': deck }) })
    const anchor = page.getByText('No cards in this deck yet.', { exact: true })
    const editor = page.getByRole('tab', { name: 'Editor', exact: true })
    const position = () => editor.evaluate(el => el.getBoundingClientRect().top + window.scrollY)
    const before = await position()
    const trigger = page.getByRole('button', { name: 'Add cards', exact: true })
    await trigger.click()
    const picker = page.getByRole('dialog', { name: 'Add cards', exact: true })
    await expect(picker).toBeVisible()
    expect(await position()).toBeCloseTo(before, 0)
    await picker.getByTestId('card-list-picker-grid').locator('[data-window-item]').first().click()
    const add = picker.getByRole('button', { name: 'Add (1)', exact: true }).filter({ visible: true })
    await expect(add).toHaveCount(1)
    await add.scrollIntoViewIfNeeded()
    const addBounds = await add.boundingBox()
    const gridBounds = await picker.getByTestId('card-list-picker-grid').boundingBox()
    expect(addBounds.y).toBeGreaterThan(gridBounds.y)
    await add.click()
    await expect(page.getByRole('dialog').getByRole('spinbutton')).toBeVisible()
    await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect(picker).toBeVisible()
    await expect(picker.getByRole('button', { name: 'Add (1)', exact: true }).filter({ visible: true }).first()).toBeEnabled()
    await page.keyboard.press('Escape')
    await expect(picker).toHaveCount(0)
    await expect(trigger).toBeFocused()
    await trigger.click()
    await expect(picker).toBeVisible()
    await picker.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(picker).toHaveCount(0)
    expect(await position()).toBeCloseTo(before, 0)
    expectNoCardPageErrors(page)
  })
}
