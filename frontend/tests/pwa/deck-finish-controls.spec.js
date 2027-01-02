import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

for (const firstFinish of ['Normal', 'Reverse Holo']) {
  test(`quantity replies cannot undo another finish when ${firstFinish} arrives last`, async ({ page }) => {
    const deck = { id: 1, name: 'Concurrent finishes', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [], composition_counts: {}, missing_copy_count: 0, current_card_count: 2 }
    await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
      const card = { ...items[0].card, name: 'Nest Ball' }
      if (!deck.entries.length) deck.entries = ['Normal', 'Reverse Holo'].map((variant, index) => ({ id: index + 11, variant, requirement_mode: 'exact', required_quantity: 1, card_id: card.id, card, owned_quantity: 0, available_quantity: 0, shortage: 1 }))
      return { '/api/decks/1': deck }
    } })
    await page.route('**/api/decks/1', route => route.fulfill({ json: deck }))
    let releaseFirst
    const held = new Promise(resolve => { releaseFirst = resolve })
    const writes = []
    await page.route(/\/api\/decks\/1\/entries\/\d+$/, async route => {
      const id = Number(route.request().url().split('/').pop())
      deck.entries.find(row => row.id === id).required_quantity = route.request().postDataJSON().required_quantity
      const snapshot = JSON.parse(JSON.stringify(deck))
      writes.push(id)
      if (writes.length === 1) await held
      await route.fulfill({ json: snapshot })
    })
    try {
      await page.getByTestId('card-list-gallery').locator('[data-window-item]').first().click()
      const dialog = page.getByRole('dialog')
      const row = finish => dialog.getByRole('group', { name: `This exact print · ${finish}`, exact: true })
      const other = firstFinish === 'Normal' ? 'Reverse Holo' : 'Normal'
      await row(firstFinish).getByRole('button', { name: /Increase/ }).click()
      await expect.poll(() => writes.length).toBe(1)
      await row(other).getByRole('button', { name: /Increase/ }).click()
      await expect.poll(() => writes.length).toBe(2)
      releaseFirst()
      // Waiting for both row deletes to be enabled also waits for pending PATCH settlement.
      await expect(row(firstFinish).getByRole('button', { name: /Remove/ })).toBeEnabled()
      await expect(row(other).locator('[aria-live="polite"]')).toHaveText('2')
      await row(other).getByRole('button', { name: /Increase/ }).click()
      await expect.poll(() => deck.entries.find(entry => entry.variant === other).required_quantity).toBe(3)
      await expect(row(other).locator('[aria-live="polite"]')).toHaveText('3')
      await expect(row(firstFinish).locator('[aria-live="polite"]')).toHaveText('2')
    } finally { releaseFirst() }
  })
}

for (const width of [1100, 390]) {
  test(`finish quantities are editable directly and independently at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const writes = []
    const deck = { id: 1, name: 'Visible finish controls', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [], composition_counts: {}, missing_copy_count: 0, current_card_count: 4 }
    await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
      const card = { ...items[0].card, name: 'Nest Ball', variants_normal: true, variants_reverse: true }
      if (!deck.entries.length) deck.entries = [
        { id: 11, variant: 'Normal', requirement_mode: 'exact', required_quantity: 1 },
        { id: 12, variant: 'Reverse Holo', requirement_mode: 'exact', required_quantity: 2 },
        { id: 13, variant: 'Normal', requirement_mode: 'equivalent', required_quantity: 1 },
      ].map(row => ({ ...row, card_id: card.id, card, owned_quantity: 0, available_quantity: 0, shortage: row.required_quantity }))
      return { '/api/decks/1': deck }
    } })
    await page.route(/\/api\/decks\/1\/entries\/\d+$/, route => {
      const id = Number(route.request().url().split('/').pop())
      const data = route.request().postDataJSON()
      writes.push({ id, ...data })
      deck.entries.find(row => row.id === id).required_quantity = data.required_quantity
      return route.fulfill({ json: deck })
    })
    await page.getByTestId('card-list-gallery').locator('[data-window-item]').first().click()
    const dialog = page.getByRole('dialog')
    const normal = dialog.getByRole('group', { name: 'This exact print · Normal', exact: true })
    const reverse = dialog.getByRole('group', { name: 'This exact print · Reverse Holo', exact: true })
    const equivalent = dialog.getByRole('group', { name: 'Any equivalent print · Normal', exact: true })
    await expect(normal.getByRole('button', { name: /Increase/ })).toBeVisible()
    await expect(normal.getByRole('button', { name: /^View/ })).toHaveCount(0)
    await expect(reverse.getByRole('button', { name: /^View/ })).toHaveCount(0)
    await expect(dialog.locator('p').filter({ hasText: /^Required$/ })).toHaveCount(0)
    await expect(equivalent.getByRole('button', { name: 'View details', exact: true })).toBeVisible()
    await equivalent.getByRole('button', { name: 'View details', exact: true }).click()
    await expect(dialog.getByText('Available, not assigned or reserved.', { exact: true })).toBeVisible()
    await expect(reverse.getByRole('button', { name: /Increase/ })).toBeVisible()
    await reverse.getByRole('button', { name: /Increase/ }).click()
    await expect.poll(() => writes).toEqual([{ id: 12, required_quantity: 3 }])
    await equivalent.getByRole('button', { name: /Increase/ }).click()
    await expect.poll(() => writes.length).toBe(2)
    expect(writes[1]).toEqual({ id: 13, required_quantity: 2 })
    await expect(normal.getByRole('button', { name: /Decrease/ })).toBeDisabled()
    await normal.getByRole('button', { name: /Increase/ }).click()
    await expect.poll(() => writes.length).toBe(3)
    expect(writes[2]).toEqual({ id: 11, required_quantity: 2 })
    expect(deck.entries.map(row => row.required_quantity)).toEqual([2, 3, 2])
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expectNoCardPageErrors(page)
  })
}
