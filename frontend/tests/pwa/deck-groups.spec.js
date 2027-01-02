import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

for (const width of [1100, 390]) {
  test(`explicit equivalent requirement survives add and opens available prints at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const writes = []
    let source, alternate
    const deck = { id: 1, name: 'Group planning', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [], composition_counts: {}, missing_copy_count: 0, current_card_count: 0 }
    await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
      source = { ...items[0].card, id: 'source', name: 'Nest Ball', number: '255', playable_fingerprint: 'game', variants_normal: true }
      alternate = { ...source, id: 'alternate', number: '181' }
      return { '/api/decks/1': deck, '/api/collection/': [{ ...items[0], card: alternate, quantity: 3, available_quantity: 3 }] }
    } })
    await page.route(url => url.pathname === '/api/decks/1/entries', async route => {
      const payload = route.request().postDataJSON(); writes.push(payload)
      deck.entries = [{ id: 1, card_id: 'alternate', card: alternate, ...payload, requirement_mode: 'equivalent', available_quantity: 3, owned_quantity: 3, shortage: 1,
        available_prints: [{ collection_item_id: 7, card_id: 'alternate', card: alternate, quantity: 3, variant: 'Normal', condition: 'NM', lang: 'en' }] }]
      deck.current_card_count = 4; deck.missing_copy_count = 1; deck.shared_missing_copy_count = 1
      return route.fulfill({ json: deck })
    })
    await page.getByRole('button', { name: 'Add cards', exact: true }).click()
    await page.getByTestId('card-list-picker-grid').locator('[data-window-item]').first().click()
    await page.getByRole('button', { name: 'Add (1)', exact: true }).filter({ visible: true }).first().click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('radio', { name: 'This exact print' })).toBeChecked()
    await dialog.getByRole('radio', { name: 'Any equivalent print' }).check()
    await dialog.getByRole('spinbutton', { name: 'Quantity: Nest Ball', exact: true }).fill('4')
    await dialog.getByRole('button', { name: 'Add', exact: true }).click()
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0].requirement_mode).toBe('equivalent')
    expect(writes[0].variant).toBe(null)
    const gallery = page.getByTestId('card-list-gallery')
    await expect(gallery.getByText('Any equivalent print', { exact: true })).toBeVisible()
    await gallery.locator('[data-window-item]').first().click()
    await expect(page.getByRole('dialog').getByText('Available, not assigned or reserved.', { exact: true })).toBeVisible()
    await expect(page.getByRole('dialog').getByText('3×', { exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expectNoCardPageErrors(page)
  })

  test(`conversion reviews exact copies without assigning until confirmation at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    const writes = []
    let card
    const deck = { id: 1, name: 'Group conversion', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [], composition_counts: {}, missing_copy_count: 0, shared_missing_copy_count: 0, current_card_count: 4 }
    await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
      card = { ...items[0].card, name: 'Nest Ball', playable_fingerprint: 'game', variants_normal: true }
      deck.entries = [{ id: 11, card_id: card.id, card, requirement_mode: 'equivalent', required_quantity: 4, available_quantity: 4, owned_quantity: 4, shortage: 0 }]
      return { '/api/decks/1': deck }
    } })
    await page.route('**/api/decks/1/conversion-options', route => route.fulfill({ json: { entries: [{ entry_id: 11, card_id: card.id, required_quantity: 4, requirement_mode: 'equivalent', suggested: [{ collection_item_id: 7, quantity: 4 }], prints: [{ collection_item_id: 7, card_id: card.id, card, available_quantity: 4, variant: 'Normal', condition: 'NM', lang: 'en' }] }] } }))
    let stale = true
    await page.route('**/api/decks/1/convert-to-real', route => {
      writes.push(route.request().postDataJSON())
      if (stale) { stale = false; return route.fulfill({ status: 409, json: { detail: 'Stock changed' } }) }
      deck.binder_type = 'physical_deck'
      return route.fulfill({ json: deck })
    })
    const open = () => page.getByRole('button', { name: 'Make Real Deck', exact: true }).click()
    await open()
    let dialog = page.getByRole('dialog')
    await expect(dialog.getByText('Review your Real Deck', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('spinbutton')).toHaveCount(0)
    await expect(dialog.getByText('4 × Normal', { exact: true })).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Fill from available copies', exact: true })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(writes).toEqual([])
    await open()
    dialog = page.getByRole('dialog')
    const confirm = dialog.getByRole('button', { name: 'Make Real Deck', exact: true })
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expect(dialog.getByRole('alert')).toBeVisible()
    await expect(dialog.getByText('4 × Normal', { exact: true })).toBeVisible()
    await expect(confirm).toBeEnabled()
    await confirm.click()
    await expect(dialog).toHaveCount(0)
    expect(writes).toEqual(Array(2).fill({ entries: [{ entry_id: 11, prints: [{ collection_item_id: 7, quantity: 4 }] }] }))
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expectNoCardPageErrors(page)
  })
}
