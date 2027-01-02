import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

for (const width of [1100, 390]) {
  test(`nested deck picker restores focus before the next animation frame at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const deck = { id: 1, name: 'Focus planning', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [], composition_counts: {}, missing_copy_count: 0, current_card_count: 0 }
    await collectionFixture(page, { cardCount: 2, routePath: '/decks/1', readySelector: 'h1', extraResponses: () => ({ '/api/decks/1': deck }) })
    const trigger = page.getByRole('button', { name: 'Add cards', exact: true })
    await trigger.click()
    const picker = page.getByRole('dialog', { name: 'Add cards', exact: true })
    await picker.getByTestId('card-list-picker-grid').locator('[data-window-item]').first().click()
    const add = picker.getByRole('button', { name: 'Add (1)', exact: true }).filter({ visible: true })
    await add.click()
    const quantity = page.getByRole('dialog', { name: 'Add · Quantity', exact: true })
    await expect(quantity).toBeFocused()
    // Hold only the closing frame. Keyboard events must not depend on a future
    // paint restoring focus after the dialog's focused element was removed.
    await page.evaluate(() => {
      window.savedRequestFrame = window.requestAnimationFrame
      window.closingFrames = []
      window.requestAnimationFrame = callback => { window.closingFrames.push(callback); return 0 }
    })
    try {
      await quantity.getByRole('button', { name: 'Cancel', exact: true }).evaluate(button => button.click())
      await page.evaluate(() => { window.requestAnimationFrame = window.savedRequestFrame })
      await expect(quantity).toHaveCount(0)
      await expect(add).toBeFocused()
      await page.keyboard.press('Escape')
      await expect(picker).toHaveCount(0)
      await expect(trigger).toBeFocused()
      expectNoCardPageErrors(page)
    } finally {
      await page.evaluate(() => {
        window.requestAnimationFrame = window.savedRequestFrame
        window.closingFrames.forEach(callback => callback(performance.now()))
      })
    }
  })
}
