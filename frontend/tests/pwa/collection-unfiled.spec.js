import { test, expect } from '@playwright/test'
import { collectionFixture, expectNoCardPageErrors } from './helpers/windowed-cards'

test.afterEach(({ page }) => expectNoCardPageErrors(page))

const shortcut = page => page.getByRole('link', { name: 'Not in a list — Loose copies not in a binder or Real Deck', exact: true })

test('unfiled shortcut is available before creating the first list', async ({ page }) => {
  await collectionFixture(page, {
    routePath: '/binders', readySelector: 'h1',
    extraResponses: () => ({ '/api/collection/unfiled-summary': { items: 2, copies: 5 } }),
  })
  await expect(shortcut(page)).toBeVisible()
  await expect(shortcut(page)).toContainText('5 cards')
  await shortcut(page).click()
  await expect(page).toHaveURL(/\/collection\?list_membership=has_unfiled$/)
  await expect(page.getByRole('button', { name: 'Remove filter: Some copies still unassigned', exact: true })).toBeVisible()
})

test('deleting a list refreshes the count without a reload or stale-time wait', async ({ page }) => {
  let deleted = false

  await collectionFixture(page, {
    routePath: '/binders', readySelector: 'h1',
    extraResponses: () => {

      return {
        '/api/binders/': deleted ? [] : [{ id: 7, name: 'Physical binder', binder_type: 'collection', color: '#EF1515', card_count: 5 }],
        '/api/collection/unfiled-summary': deleted ? { items: 2, copies: 5 } : { items: 0, copies: 0 },
      }
    },
  })
  let summaryRequests = 0
  page.on('request', request => { if (new URL(request.url()).pathname === '/api/collection/unfiled-summary') summaryRequests += 1 })
  await page.route('**/api/binders/7', route => {
    expect(route.request().method()).toBe('DELETE')
    deleted = true
    return route.fulfill({ json: { ok: true } })
  })
  // The tile's actions ignore the pointer until the tile is hovered.
  const tile = page.locator('.card').filter({ has: page.getByRole('heading', { name: 'Physical binder', exact: true }) })
  await tile.hover()
  await tile.getByRole('button', { name: 'Delete: Physical binder', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete', exact: true }).click()
  await expect.poll(() => summaryRequests).toBeGreaterThan(0)
  await expect(shortcut(page)).toBeVisible()
  await expect(shortcut(page)).toContainText('5 cards')

})

function looseItem(base, { id, name, quantity, allocated = 0 }) {
  const cardId = `loose-${id}_en`
  return {
    ...base,
    id,
    card_id: cardId,
    quantity,
    allocated_quantity: allocated,
    available_quantity: Math.max(quantity - allocated, 0),
    variant: id === 1 ? 'Normal' : 'Reverse Holo',
    condition: 'NM',
    lang: 'en',
    added_at: `2026-01-0${3 - id}T00:00:00`,
    card: {
      ...base.card,
      id: cardId,
      tcg_card_id: `loose-${id}`,
      name,
      number: String(id),
      images_small: 'https://example.invalid/small.webp',
      images_large: 'https://example.invalid/large.webp',
    },
  }
}

function looseRows(base, membership) {
  return [
    looseItem(base[0], { id: 1, name: 'Fully loose card', quantity: 2, allocated: 0 }),
    looseItem(base[1], {
      id: 2, name: 'Partly filed card', quantity: 3,
      allocated: membership === 'has_unfiled' ? 1 : 0,
    }),
  ]
}

for (const width of [390, 1440]) {
  test(`not-in-a-list tile counts loose copies and links to has_unfiled at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await collectionFixture(page, {
      routePath: '/binders', readySelector: 'h1',
      extraResponses: () => ({ '/api/collection/unfiled-summary': { items: 3, copies: 5 } }),
    })
    const tile = shortcut(page)
    await expect(tile).toBeVisible()
    await expect(tile).toHaveAttribute('href', '/collection?list_membership=has_unfiled')
    await expect(tile).toContainText('Loose copies not in a binder or Real Deck')
    await expect(tile).toContainText('5 cards')
  })
}

for (const membership of ['unfiled', 'has_unfiled']) {
  for (const width of [390, 1440]) {
    test(`${membership} view labels deletion from the collection at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      let rows = null
      await collectionFixture(page, {
        routePath: `/collection?list_membership=${membership}`,
        extraResponses: base => {
          if (!rows) rows = looseRows(base, membership)
          return { '/api/collection/': rows }
        },
      })
      if (membership === 'has_unfiled') {
        const captions = page.locator('.unified-card-caption')
        await expect(captions).toContainText(['2 of 2 loose', '2 of 3 loose'])
      }
      await page.getByRole('button', { name: 'Select cards', exact: true }).click()
      const looseDelete = page.getByRole('button', { name: 'Delete from collection', exact: true })
      await expect(looseDelete).toBeVisible()
      await page.getByRole('button', { name: 'Select visible', exact: true }).click()
      await expect(page.getByText(membership === 'unfiled' ? '2 entries · 5 loose copies selected' : '2 entries · 4 loose copies selected', { exact: true })).toBeVisible()
      await looseDelete.click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toContainText('Delete from collection?')
      // One row per count, with rows that would say 0 left out.
      await expect(dialog.locator('dl > div')).toHaveText(membership === 'unfiled'
        ? ['Loose copies to delete5', 'Entries deleted entirely2']
        : ['Loose copies to delete4', 'Entries deleted entirely1', 'Entries losing only loose copies1'])
      await expect(dialog.getByRole('listitem')).toHaveText(['Copies in binders and decks stay.', 'This cannot be undone.'])
      await expect(dialog.getByRole('button', { name: 'Delete from collection', exact: true })).toBeVisible()
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    })
  }
}

for (const width of [390, 1440]) {
  test(`mixed loose selection sends loose_only with expected counts and removes the view rows at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    let rows = null
    const requests = []
    await collectionFixture(page, {
      routePath: '/collection?list_membership=has_unfiled',
      extraResponses: base => {
        if (!rows) rows = looseRows(base, 'has_unfiled')
        return {
          '/api/collection/': rows,
          '/api/collection/unfiled-summary': {
            items: rows.filter(row => row.available_quantity > 0).length,
            copies: rows.reduce((sum, row) => sum + row.available_quantity, 0),
          },
        }
      },
    })
    await page.route('**/api/collection/bulk-delete', route => {
      const body = route.request().postDataJSON()
      requests.push(body)
      rows = rows.filter(row => row.id !== 1).map(row => row.id === 2
        ? { ...row, quantity: 1, available_quantity: 0 }
        : row)
      return route.fulfill({ json: { removed_ids: [1], removed_entries: 1, removed_copies: 4, reduced_ids: [2] } })
    })
    await page.getByRole('button', { name: 'Select cards', exact: true }).click()
    await page.getByRole('button', { name: 'Select visible', exact: true }).click()
    await page.getByRole('button', { name: 'Delete from collection', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Delete from collection', exact: true }).click()
    await expect.poll(() => requests.length).toBe(1)
    expect(requests[0]).toEqual({
      item_ids: [1, 2], loose_only: true,
      expected_loose_copies: { '1': 2, '2': 2 },
    })
    await expect(page.locator('.unified-card-caption')).toHaveCount(0)
  })

  test(`single-card delete on a partly filed entry deletes only loose copies at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    let rows = null
    const requests = []
    await collectionFixture(page, {
      routePath: '/collection?list_membership=has_unfiled',
      extraResponses: base => {
        if (!rows) rows = [looseItem(base[1], { id: 2, name: 'Partly filed card', quantity: 3, allocated: 1 })]
        return { '/api/collection/': rows }
      },
    })
    await page.route('**/api/collection/bulk-delete', route => {
      requests.push({ method: route.request().method(), path: '/api/collection/bulk-delete', body: route.request().postDataJSON() })
      rows = rows.map(row => ({ ...row, quantity: 1, available_quantity: 0 }))
      return route.fulfill({ json: { removed_ids: [], removed_entries: 0, removed_copies: 2, reduced_ids: [2] } })
    })
    await page.route('**/api/collection/2', route => {
      requests.push({ method: route.request().method(), path: '/api/collection/2' })
      return route.fulfill({ json: { message: 'Removed from collection' } })
    })
    await page.locator('button.unified-card-primary-action').first().click()
    await page.getByRole('button', { name: 'Delete from collection', exact: true }).click()
    const dialog = page.getByRole('dialog').last()
    await expect(dialog.locator('dl > div')).toHaveText(['Loose copies to delete2', 'Copies that stay1'])
    await expect(dialog.getByRole('listitem')).toHaveText(['Copies in binders and decks stay.', 'This cannot be undone.'])
    await dialog.getByRole('button', { name: 'Delete from collection', exact: true }).click()
    await expect.poll(() => requests.length).toBe(1)
    expect(requests[0]).toEqual({
      method: 'POST', path: '/api/collection/bulk-delete',
      body: { item_ids: [2], loose_only: true, expected_loose_copies: { '2': 2 } },
    })
    await expect(page.locator('.unified-card-caption')).toHaveCount(0)
  })

  test(`card window reports loose copies only for the owner at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    let rows = null
    await collectionFixture(page, {
      routePath: '/collection?list_membership=has_unfiled',
      extraResponses: base => {
        if (!rows) rows = looseRows(base, 'has_unfiled')
        return {
          '/api/collection/': rows,
          '/api/cards/loose-1_en/locations': { locations: [], loose_copies: 1 },
          '/api/cards/loose-2_en/locations': {
            locations: [{ binder_id: 7, binder_card_id: 99, card_id: 'loose-2_en', binder_name: 'Physical binder', placement_id: null, page: null, slot: null, quantity: 1 }],
            loose_copies: 2,
          },
        }
      },
    })
    const cards = page.locator('button.unified-card-primary-action')
    await cards.nth(0).click()
    await expect(page.getByText('1 copy is not in a binder or deck', { exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.getByText('1 copy is not in a binder or deck', { exact: true })).toHaveCount(0)
    await cards.nth(1).click()
    await expect(page.getByText('2 copies are not in a binder or deck', { exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: /Physical binder/ })).toBeVisible()
  })
}

for (const width of [390, 1440]) {
  test(`membership filters and URL reset distinguish partial allocations at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 })
    await collectionFixture(page, {
      routePath: '/collection?list_membership=unfiled',
      extraResponses: items => ({ '/api/collection/': [
        { ...items[0], quantity: 3, allocated_quantity: 0, available_quantity: 3 },
        { ...items[1], quantity: 3, allocated_quantity: 1, available_quantity: 2 },
        { ...items[2], quantity: 2, allocated_quantity: 2, available_quantity: 0 },
      ] }),
    })
    await page.getByRole('button', { name: 'Filters', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Filters', exact: true })
    const filter = panel.getByLabel('Binder or Real Deck', { exact: true })
    const captions = page.locator('.unified-card-caption')
    await expect(filter).toBeVisible()
    await expect(captions).toHaveCount(1)
    await expect(captions.first()).toContainText('Window card 0000')
    await filter.selectOption('has_unfiled')
    await panel.getByRole('button', { name: 'Apply filters', exact: true }).click()
    await expect(page).toHaveURL(/list_membership=has_unfiled/)
    await expect(captions).toHaveCount(2)
    await expect(captions.nth(1)).toContainText('Window card 0001')
    // Filter edits intentionally replace history; a reload must restore the URL.
    await page.reload()
    await page.getByRole('button', { name: 'Filters', exact: true }).click()
    await expect(filter).toHaveValue('has_unfiled')
    await expect(captions).toHaveCount(2)
    await filter.selectOption('')
    await panel.getByRole('button', { name: 'Apply filters', exact: true }).click()
    await expect(page).not.toHaveURL(/list_membership/)
    await expect(captions).toHaveCount(3)
  })
}
