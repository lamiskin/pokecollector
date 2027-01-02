import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

for (const width of [1100, 390]) {
  test(`recommendations require review and explicit acceptance at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    const writes = []
    let source, alternate
    const deck = { id: 1, name: 'Recommendations deck', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [], composition_counts: {}, missing_copy_count: 3, shared_missing_copy_count: 3, current_card_count: 4 }
    let accepted = false
    const rec = { entry_id: 1, card_id: 'source', variant: 'Normal', required_quantity: 4, missing_quantity: 3, replacements: [{ card_id: 'alternate', variant: 'Normal', quantity: 2 }] }
    await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
      if (!source) {
        source = { ...items[0].card, id: 'source', name: 'Example card', number: '1', playable_fingerprint: 'game', variants_normal: true }
        alternate = { ...source, id: 'alternate', number: '2' }
        deck.entries = [{ id: 1, card_id: source.id, card: source, variant: 'Normal', required_quantity: 4, owned_quantity: 1, available_quantity: 1, shortage: 3 }]
      }
      return { '/api/decks/1': deck,
        '/api/decks/1/recommendations': { recommendations: [rec], cards: { alternate } },
        '/api/collection/': [{ ...items[0], card: alternate, quantity: 2, available_quantity: 2 }] }
    } })
    await page.route(url => url.pathname === '/api/decks/1/recommendations', route => {
      if (route.request().method() === 'POST') {
        writes.push(route.request().postDataJSON()); accepted = true
        deck.entries = [{ ...deck.entries[0], required_quantity: 2, shortage: 1 }, { id: 2, card_id: alternate.id, card: alternate, variant: 'Normal', required_quantity: 2, owned_quantity: 2, available_quantity: 2, shortage: 0 }]
        deck.missing_copy_count = 1; deck.shared_missing_copy_count = 1
        return route.fulfill({ json: deck })
      }
      return route.fulfill({ json: { recommendations: accepted ? [] : [rec], cards: { alternate } } })
    })
    await expect(page.getByText('Owned alternatives available', { exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Optimize prints', exact: true }).click()
    await page.getByRole('button', { name: 'Review owned alternatives', exact: true }).click()
    let dialog = page.getByRole('dialog')
    await expect(dialog.getByText('Normal ×2', { exact: true })).toBeVisible()
    await expect(dialog.getByText('Copies kept on the original print: 2.', { exact: true })).toBeVisible()
    expect(writes).toEqual([])
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(writes).toEqual([])
    await page.getByRole('button', { name: 'Optimize prints', exact: true }).click()
    await page.getByRole('button', { name: 'Review owned alternatives', exact: true }).click()
    dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Use these owned prints', exact: true }).click()
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0]).toEqual(rec)
    await expect(dialog).toHaveCount(0)
    await expect(page.getByTestId('card-list-gallery').locator('[data-window-item]')).toHaveCount(2)
    await expect(page.getByRole('button', { name: 'Review owned alternatives', exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Optimize prints', exact: true }).click()
    await expect(page.getByText('No owned alternatives are available for the missing copies.', { exact: true })).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expectNoCardPageErrors(page)
  })

  test(`owned preference leaves the exact chosen artwork unchanged at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    const writes = []
    let source, alternate
    const deck = { id: 1, name: 'Search deck', binder_type: 'deck', target_size: 60, format: 'Casual', entries: [], composition_counts: {}, missing_copy_count: 0, current_card_count: 0 }
    await collectionFixture(page, { routePath: '/decks/1', readySelector: 'h1', extraResponses: items => {
      source = { ...items[0].card, id: 'source', name: 'Example card', playable_fingerprint: 'game', variants_normal: true }
      alternate = { ...source, id: 'alternate' }
      return { '/api/decks/1': deck, '/api/decks/1/recommendations': { recommendations: [], cards: {} },
        '/api/collection/': [{ ...items[0], card: alternate, quantity: 2, available_quantity: 1 }],
        '/api/cards': { data: [source], total_count: 1 } }
    } })
    await page.route(url => url.pathname === '/api/cards/search', route => route.fulfill({ json: { data: [source], total_count: 1 } }))
    await page.route(url => url.pathname === '/api/decks/1/entries', route => {
      writes.push(route.request().postDataJSON()); return route.fulfill({ json: deck })
    })
    await page.getByRole('button', { name: 'Add cards', exact: true }).click()
    await page.getByRole('tab', { name: 'All cards', exact: true }).click()
    await page.getByPlaceholder('Search the full card catalog').fill('Example')
    const grid = page.getByTestId('card-list-picker-grid')
    await expect(grid.locator('[data-window-item]')).toHaveCount(1)
    const preference = page.getByRole('button', { name: 'Prefer owned prints', exact: true })
    await expect(preference).toHaveAttribute('aria-pressed', 'false')
    await preference.click()
    await expect(preference).toHaveAttribute('aria-pressed', 'true')
    await expect(grid.locator('[data-window-item]')).toHaveCount(2)
    await expect(grid.getByText('Owned: 2 · Free: 1', { exact: true })).toBeVisible()
    // Select the original, unowned print, not the recommended owned artwork.
    await grid.locator('[data-window-item]').nth(1).click()
    await preference.click()
    await expect(preference).toHaveAttribute('aria-pressed', 'false')
    await page.getByRole('button', { name: 'Add (1)', exact: true }).filter({ visible: true }).first().click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Add', exact: true }).click()
    await expect.poll(() => writes.length).toBe(1)
    expect(writes[0].card_id).toBe('source')
    expectNoCardPageErrors(page)
  })
}
