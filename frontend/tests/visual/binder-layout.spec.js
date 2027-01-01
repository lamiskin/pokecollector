import { expect, test } from '@playwright/test'

const initial = () => ({
  binder_id: 11, layout: { page_count: 2, rows: 3, columns: 3, first_page_single: false }, revision: 'r1', can_undo: false,
  entries: [
    { binder_card_id: 71, card_id: 'sample-1_en', name: 'Sample Pikachu', quantity: 3, unplaced_quantity: 1, owned_quantity: 3, collection_item_id: 21, variant: 'Holo', lang: 'en', unresolved: false, has_scan_photo: false },
    { binder_card_id: 72, card_id: 'sample-2_en', name: 'Sample Eevee', quantity: 1, unplaced_quantity: 0, owned_quantity: 1, collection_item_id: 22, variant: 'Normal', lang: 'en', unresolved: false, has_scan_photo: false },
  ],
  placements: [
    { id: '11111111-1111-4111-8111-111111111111', binder_card_id: 71, card_id: 'sample-1_en', page: 1, slot: 2 },
    { id: '22222222-2222-4222-8222-222222222222', binder_card_id: 71, card_id: 'sample-1_en', page: 2, slot: 7 },
    { id: '33333333-3333-4333-8333-333333333333', binder_card_id: 72, card_id: 'sample-2_en', page: 1, slot: 5 },
  ], placed_count: 3, unplaced_count: 1,
})
const binder = { id: 11, name: 'Sample physical binder', color: '#3b82f6', binder_type: 'collection', card_count: 4, unique_card_count: 2, is_public: true }

async function install(page, { unresolved = false, failMove = false, withoutLayout = false, scanPhoto = false, firstPageSingle = false, pageCount = 0, columns = 0, free = 0, freeCount = 0, wishes = [] } = {}) {
  // `free` adds an owned card with that many copies outside every binder;
  // `freeCount` adds that many separate one-copy owned cards instead.
  const spare = { id: 'sample-3_en', card_id: 'sample-3_en', name: 'Sample Snorlax', number: '143', set_name: 'Sample set', lang: 'en' }
  const extras = Array.from({ length: freeCount }, (_, index) => ({
    id: 100 + index,
    card: { id: `extra-${index + 1}_en`, card_id: `extra-${index + 1}_en`, name: `Extra ${index + 1}`, number: String(100 + index), set_name: 'Sample set', lang: 'en' },
  }))
  let spareFree = free
  const refuse = (json, placements) => json({ detail: { code: 'placed_copies', message: 'Confirm first', release_token: `token-${placements.length}`, count: placements.length, locations: placements.map(({ page, slot }) => ({ binder_name: binder.name, page, slot })) } }, 409)
  let state = { ...initial(), wishes: structuredClone(wishes) }
  let history = null
  let serial = 1
  const writes = []
  const previews = []
  const refresh = () => {
    state.placed_count = state.placements.length
    state.entries.forEach(e => { e.unplaced_quantity = e.quantity - state.placements.filter(p => p.binder_card_id === e.binder_card_id).length })
    state.unplaced_count = state.entries.reduce((sum, e) => sum + e.unplaced_quantity, 0)
    state.revision = `r${++serial}`
    state.can_undo = true
  }
  if (unresolved) { state.entries.push({ binder_card_id: 73, card_id: 'legacy-1_en', name: 'Unlinked legacy card', quantity: 1, unplaced_quantity: 1, unresolved: true }); state.unplaced_count++ }
  if (scanPhoto) state.entries[0].has_scan_photo = true
  if (firstPageSingle && state.layout) state.layout.first_page_single = true
  if (pageCount && state.layout) state.layout.page_count = pageCount
  if (columns && state.layout) state.layout.columns = columns
  if (withoutLayout) { state.layout = null; state.placements = []; state.placed_count = 0; state.unplaced_count = 4; state.entries.forEach(e => { e.unplaced_quantity = e.quantity }) }
  await page.addInitScript(() => {
    localStorage.setItem('token', 'synthetic-test-token')
    localStorage.setItem('app_language', 'en')
  })
  await page.route('**/api/**', async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    const json = (body, status = 200) => route.fulfill({ status, json: body })
    if (path.startsWith('/api/images/') || path.startsWith('/api/pokedex/images/')) return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="126" height="176"><rect width="126" height="176" fill="#17294d"/><rect x="8" y="8" width="110" height="160" rx="5" fill="#dfbd49"/><circle cx="63" cy="65" r="30" fill="#566faf"/></svg>' })
    if (path.endsWith('/layout/preview')) {
      const body = request.postDataJSON()
      previews.push(body)
      // Changing how pages pair is presentation only: it never moves a copy.
      const affected = state.placements.filter(p => !body.page_count || body.columns !== state.layout.columns || p.page > body.page_count).map(p => ({ ...p, name: state.entries.find(e => e.binder_card_id === p.binder_card_id).name }))
      const affected_wishes = state.wishes.filter(w => !body.page_count || body.columns !== state.layout.columns || w.page > body.page_count)
      return json({ revision: state.revision, layout: body.page_count ? body : null, affected, affected_wishes })
    }
    if (path === '/api/binders/11/layout' && request.method() === 'PUT') {
      const body = request.postDataJSON(); writes.push(body)
      history = structuredClone(state)
      state.layout = body.page_count ? { page_count: body.page_count, rows: body.rows, columns: body.columns, first_page_single: Boolean(body.first_page_single) } : null
      state.wishes = state.wishes.filter(w => !body.confirmed_wish_ids.includes(w.id))
      state.placements = state.placements.filter(p => !body.confirmed_unplace_ids.includes(p.id)); refresh()
      return json(state)
    }
    if (path.endsWith('/layout/undo')) {
      writes.push(request.postDataJSON())
      const previous = history; history = null; state = previous; refresh(); state.can_undo = false
      return json(state)
    }
    if (path === '/api/binders/11/placements') {
      const body = request.postDataJSON(); writes.push(body)
      if (failMove) { state.revision = 'r2'; return json({ detail: 'The binder changed. Refresh and choose the destination again.' }, 409) }
      history = structuredClone(state)
      const source = state.placements.find(p => p.id === body.placement_id)
      const occupant = state.placements.find(p => p.page === body.page && p.slot === body.slot)
      if (occupant && !body.confirm_occupied) return json({ detail: 'Confirmation required' }, 409)
      if (occupant) {
        if (source) { occupant.page = source.page; occupant.slot = source.slot }
        else state.placements = state.placements.filter(p => p.id !== occupant.id)
      }
      if (source) { if (body.page) { source.page = body.page; source.slot = body.slot } else state.placements = state.placements.filter(p => p.id !== source.id) }
      else state.placements.push({ id: '44444444-4444-4444-8444-444444444444', binder_card_id: body.binder_card_id, card_id: state.entries.find(e => e.binder_card_id === body.binder_card_id).card_id, page: body.page, slot: body.slot })
      refresh(); return json(state)
    }
    if (path === '/api/binders/11/copies/remove') {
      const body = request.postDataJSON(); writes.push(body)
      history = structuredClone(state)
      const entry = state.entries.find(e => e.binder_card_id === body.binder_card_id)
      if (entry.quantity <= 1) state.entries = state.entries.filter(e => e !== entry)
      else entry.quantity -= 1
      if (body.placement_id) state.placements = state.placements.filter(p => p.id !== body.placement_id)
      if (body.remove_owned_copy) entry.owned_quantity -= 1
      refresh()
      // Leaving the binder can be undone; deleting the owned copy cannot.
      if (body.remove_owned_copy) { history = null; state.can_undo = false }
      return json(state)
    }
    if (path === '/api/binders/11/wishes' || path === '/api/binders/11/wishes/clear') {
      const body = request.postDataJSON(); writes.push(body)
      history = structuredClone(state)
      state.wishes = state.wishes.filter(w => w.page !== body.page || w.slot !== body.slot)
      if (!path.endsWith('/clear')) state.wishes.push({ id: `wish-${serial}`, page: body.page, slot: body.slot, card_id: body.card_id, dex_id: body.dex_id, variant: body.variant, condition: body.condition, name: body.dex_id === 25 ? 'Pikachu' : body.dex_id ? 'Charizard' : 'Sample Pikachu', ...(body.rule ? { rule: body.rule, set_name: 'Sample set', species_name: 'Pikachu', dex_ids: [25] } : {}), ...(body.alternate_card_ids ? { alternates: body.alternate_card_ids.map(card_id => ({ card_id, name: 'Sample Pikachu', number: card_id.match(/\d+/)[0], set_name: 'Sample set', lang: 'en' })) } : {}), matches: [] })
      refresh(); return json(state)
    }
    if (path === '/api/binders/11/placements/fill') {
      const body = request.postDataJSON(); writes.push(body)
      history = structuredClone(state)
      state.wishes = state.wishes.filter(w => w.page !== body.page || w.slot !== body.slot)
      spareFree -= 1
      const entry = state.entries.find(e => e.collection_item_id === body.collection_item_id)
      if (entry) entry.quantity += 1
      else state.entries.push({ binder_card_id: 74, card_id: spare.id, name: spare.name, quantity: 1, owned_quantity: free, collection_item_id: body.collection_item_id, variant: 'Normal', lang: 'en', unresolved: false, has_scan_photo: false })
      state.placements.push({ id: '55555555-5555-4555-8555-555555555555', binder_card_id: 74, card_id: spare.id, page: body.page, slot: body.slot })
      refresh(); return json(state)
    }
    if (path === '/api/binders/11/entries/71' && request.method() === 'PUT') {
      const { required_quantity: next } = request.postDataJSON()
      const token = url.searchParams.get('release_placed')
      writes.push({ required_quantity: next, token })
      const placed = state.placements.filter(p => p.binder_card_id === 71)
      const extra = placed.slice(next)
      if (extra.length && token !== `token-${extra.length}`) return refuse(json, extra)
      state.placements = state.placements.filter(p => !extra.includes(p))
      state.entries[0].quantity = next; refresh()
      return json({ required_quantity: next })
    }
    if (path === '/api/binders/11/layout') return json(state)
    if (path === '/api/public/profiles/example/binders/11/layout') {
      // Mirrors the public serializer: no collection ids, conditions, variants or
      // scan-photo flags, and no private image URLs.
      return json({ ...state, revision: undefined, can_undo: undefined, entries: state.entries.map(({ collection_item_id, condition, variant, has_scan_photo, ...entry }) => entry), wishes: state.wishes.map(({ id, matches, ...wish }) => wish) })
    }
    if (path.endsWith('/photo')) return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="126" height="176"><rect width="126" height="176" fill="#3a2a1a"/><rect x="20" y="30" width="86" height="116" rx="6" fill="#b07a3c"/></svg>' })
    if (path.endsWith('/locations')) return json({ locations: state.placements.filter(p => p.card_id === 'sample-1_en').map(p => ({ ...p, placement_id: p.id, binder_id: 11, binder_name: binder.name, quantity: 1 })).concat([{ binder_id: 11, binder_name: binder.name, binder_card_id: 71, card_id: 'sample-1_en', placement_id: null, page: null, slot: null, quantity: 1 }]) })
    const cards = state.entries.map(e => ({ ...e, id: e.card_id, number: '001', set_name: 'Sample set', quantity: e.quantity, required_quantity: e.quantity, owned_quantity: e.owned_quantity ?? e.quantity, collection_quantity: e.quantity, max_assignable_quantity: e.quantity }))
    const fixtures = {
      '/api/auth/mode': { multi_user: true },
      '/api/auth/me': { id: 1, username: 'Test Trainer', role: 'admin', is_active: true, must_change_password: false },
      '/api/settings/': { language: 'en', price_primary: 'trend', currency: 'EUR', holo_effects_enabled: 'false' },
      '/api/profile/': { feature_enabled: false },
      '/api/binders/11/cards': { binder, cards, total_count: 4, unique_count: 2, owned_count: 4, available_collection_item_quantities: { ...(free ? { 23: spareFree } : {}), ...Object.fromEntries(extras.map(extra => [extra.id, 1])) } },
      '/api/collection/': cards.filter(c => c.collection_item_id !== 23).map(c => ({ id: c.collection_item_id, card_id: c.card_id, quantity: c.quantity, card: c })).concat(free ? [{ id: 23, card_id: spare.id, quantity: free, variant: 'Normal', condition: 'NM', card: spare }] : []).concat(extras.map(extra => ({ id: extra.id, card_id: extra.card.id, quantity: 1, variant: 'Normal', condition: 'NM', card: extra.card }))),
      '/api/cards/search': { data: [{ ...cards[0], owned: true, owned_quantity: 3, owned_items: [{ id: 21, quantity: 3, variant: 'Holo' }] }], total_count: 1, page: 1, page_size: 20 },
      '/api/binders/': [binder],
      '/api/pokedex/species': [{ dex_id: 6, name_en: 'Charizard', name_de: 'Glurak' }, { dex_id: 25, name_en: 'Pikachu', name_de: 'Pikachu' }],
      '/api/wishlist/binder-wishes': state.wishes.map(w => ({ ...w, match_count: w.matches.length, binder_id: 11, binder_name: binder.name })),
      '/api/settings/tcgdex-filter-languages': ['en'],
      '/api/public/profiles/example': { handle: 'example', trainer_name: 'Sample Trainer', binders: [binder] },
      '/api/public/profiles/example/binders/11': { ...binder, cards, unique_card_count: 2 },
    }
    return json(fixtures[path] ?? (path.includes('equivalent-prints') ? { equivalents: [] } : []))
  })
  return { writes, previews, state: () => state }
}
test('duplicate copies remain on two pages with a separate tray; filtering preserves gaps', async ({ page, isMobile }, testInfo) => {
  await install(page)
  await page.goto('/binders/11')
  await expect(page.getByText('3 placed · 1 not placed · 18 slots')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('binder-layout.png'), fullPage: true })
  await expect(page.locator('[data-page="1"][data-slot="2"]')).toHaveAttribute('data-placement', initial().placements[0].id)
  await page.getByLabel('Find a card in these pages').fill('Pikachu')
  // Filtering highlights matches without collapsing empty pockets into gaps.
  await expect(page.locator('section[aria-label="Page 1"] li.binder-pocket')).toHaveCount(9)
  await expect(page.locator('[data-page="1"][data-slot="5"]')).toHaveAttribute('aria-label', /Sample Eevee/)
  await page.getByLabel('Go to page', { exact: true }).selectOption('2')
  await expect(page.locator('[data-page="2"][data-slot="7"]')).toHaveAttribute('data-placement', initial().placements[1].id)
  if (isMobile) await page.getByRole('button', { name: 'Not placed', exact: false }).click()
  await expect(page.locator('[data-tray-member="71"]')).toContainText('×1')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('keyboard chooser moves one copy, confirms a swap and supports Undo', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  const source = page.locator('[data-page="1"][data-slot="2"]')
  await source.focus(); await page.keyboard.press('Enter')
  await page.getByRole('button', { name: 'Move to…', exact: true }).click()
  const chooser = page.getByRole('dialog', { name: 'Move to…' })
  const grid = chooser.getByRole('group', { name: 'Destination slot' })
  await expect(grid.getByRole('button', { name: /Slot 5/ })).toBeVisible()
  await grid.getByRole('button', { name: /Slot 5/ }).click()
  await expect(grid.getByRole('button', { name: /Slot 5/ })).toHaveAttribute('aria-pressed', 'true')
  await expect(chooser.getByRole('button', { name: 'Move card', exact: true })).toBeEnabled()
  await chooser.getByRole('button', { name: 'Move card', exact: true }).click()
  const confirmation = page.getByRole('dialog', { name: 'Swap these two cards?' })
  await expect(confirmation).toContainText('Sample Eevee')
  expect(fixture.writes).toHaveLength(0)
  await confirmation.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(fixture.writes).toHaveLength(0)
  await page.locator('[data-page="1"][data-slot="5"]').click()
  await confirmation.getByRole('button', { name: 'Swap cards', exact: true }).click()
  await expect(page.locator('[data-page="1"][data-slot="5"]')).toHaveAttribute('data-placement', initial().placements[0].id)
  expect(fixture.writes[0].confirm_occupied).toBe(true)
  await page.getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.locator('[data-page="1"][data-slot="2"]')).toHaveAttribute('data-placement', initial().placements[0].id)
  await expect(page.getByText('3 placed · 1 not placed · 18 slots')).toBeVisible()
})

test('tray placement replaces exactly one occupant and leaves other copies alone', async ({ page, isMobile }) => {
  await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  if (isMobile) await page.getByRole('button', { name: /^Not placed/ }).click()
  await page.locator('[data-tray-member="71"]').click()
  await page.locator('[data-page="1"][data-slot="5"]').click()
  const confirmation = page.getByRole('dialog', { name: 'This slot is occupied' })
  await expect(confirmation).toContainText('Sample Eevee will return to Not placed')
  await confirmation.getByRole('button', { name: 'Place and return other card' }).click()
  await expect(page.locator('[data-page="1"][data-slot="5"]')).toHaveAttribute('aria-label', /Sample Pikachu/)
  await expect(page.locator('[data-page="1"][data-slot="2"]')).toHaveAttribute('data-placement', initial().placements[0].id)
  await expect(page.getByText('3 placed · 1 not placed · 18 slots')).toBeVisible()
})

test('a stale move refreshes without moving the original card', async ({ page }) => {
  const fixture = await install(page, { failMove: true })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await page.locator('[data-page="1"][data-slot="1"]').click()
  await expect(page.getByRole('alert')).toContainText('The binder changed')
  await expect(page.locator('[data-page="1"][data-slot="2"]')).toHaveAttribute('data-placement', initial().placements[0].id)
  expect(fixture.state().placements).toHaveLength(3)
  await page.locator('[data-page="1"][data-slot="1"]').click()
  await expect.poll(() => fixture.writes.length).toBe(2)
  // The refreshed snapshot is r2, but retrying the old selection must remain r1
  // until the owner cancels/reselects. Never silently bypass the stale-write gate.
  expect(fixture.writes.map(write => write.expected_revision)).toEqual(['r1', 'r1'])
})

test('shrinking pages previews exact locations before returning affected copies to tray', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Layout settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Layout settings' })
  await settings.getByLabel('Number of pages').fill('1')
  await settings.getByRole('button', { name: 'Preview changes' }).click()
  await expect(settings).toContainText('Sample Pikachu · Page 2 · Slot 7')
  await expect(settings).toContainText('Preview only — nothing has changed yet.')
  await expect(settings.getByRole('button', { name: 'Update preview' })).toBeVisible()
  expect(fixture.writes).toHaveLength(0)
  await settings.getByRole('button', { name: 'Return cards to Not placed and save (1)' }).click()
  await expect(page.getByText('2 placed · 2 not placed · 9 slots')).toBeVisible()
  expect(fixture.writes[0].confirmed_unplace_ids).toEqual([initial().placements[1].id])
})

test('stale deep links resolve identity, focus the current slot and respect reduced motion', async ({ page }) => {
  await install(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto(`/binders/11?view=pages&card=sample-1_en&member=71&placement=${initial().placements[1].id}&page=1&slot=5`)
  await expect(page.getByText('This card’s location has changed. Showing its current location instead.')).toBeVisible()
  const destination = page.locator('[data-page="2"][data-slot="7"]')
  await expect(destination).toBeFocused()
  expect(await page.locator('.binder-page-reveal').first().evaluate(e => getComputedStyle(e).animationName)).toBe('none')
})

test('a missing deep-link target never highlights its replacement', async ({ page }) => {
  await install(page)
  await page.goto('/binders/11?view=pages&card=removed_en&member=99&placement=gone&page=1&slot=5')
  await expect(page.getByText('This card is no longer available at the linked location. No other card has been selected.')).toBeVisible()
  await expect(page.locator('.binder-pocket-highlight')).toHaveCount(0)
})

test('public physical layout is read-only and never makes mutation requests', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/u/example/binder/11')
  await expect(page.getByText('3 placed · 1 not placed · 18 slots')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Arrange', exact: true })).toHaveCount(0)
  await expect(page.locator('[draggable="true"]')).toHaveCount(0)
  // Empty pockets are not dead controls on the public page.
  await expect(page.locator('.binder-pocket-empty [data-slot]')).toHaveCount(0)
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await expect(page.getByRole('dialog')).toContainText('Binder locations')
  expect(fixture.writes).toHaveLength(0)
})

test('legacy entries show an explicit resolution path instead of invented inventory', async ({ page, isMobile }) => {
  await install(page, { unresolved: true })
  await page.goto('/binders/11')
  if (isMobile) await page.getByRole('button', { name: /^Not placed/ }).click()
  await expect(page.getByText(/This older entry is not linked to owned inventory/)).toBeVisible()
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await expect(page.locator('[data-tray-member="73"]')).toBeDisabled()
})

test('geometry changes preview all placements and render twelve stable pockets', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Layout settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Layout settings' })
  await settings.getByLabel('Slots per page').selectOption('4')
  await settings.getByRole('button', { name: 'Preview changes' }).click()
  await expect(settings).toContainText('Cards returning to Not placed: 3')
  expect(fixture.writes).toHaveLength(0)
  await settings.getByRole('button', { name: 'Return cards to Not placed and save (3)' }).click()
  await expect(page.locator('section[aria-label="Page 1"] li.binder-pocket')).toHaveCount(12)
  await expect(page.getByText('No cards are placed yet. Select an empty slot to fill it, or choose Arrange to work through Not placed.')).toBeVisible()
  await expect(page.getByText('0 placed · 4 not placed · 24 slots')).toBeVisible()
})

test('collection details list every copy and navigate to the matching slot', async ({ page }) => {
  await install(page)
  await page.goto('/collection?itemId=21')
  const locations = page.getByRole('region', { name: 'Binder locations' })
  await expect(locations.getByRole('link')).toHaveCount(3)
  await locations.getByRole('link', { name: /Page 2 · Slot 7/ }).click()
  await expect(page.locator('[data-page="2"][data-slot="7"]')).toBeFocused()
})

test('owned catalogue results expose both placed copies and Not placed', async ({ page }) => {
  await install(page)
  await page.goto('/search?q=Pikachu')
  await page.getByRole('button', { name: 'Sample Pikachu', exact: true }).focus()
  await page.keyboard.press('Enter')
  await page.getByRole('tab', { name: 'Owned copies', exact: true }).click()
  const locations = page.getByRole('region', { name: 'Binder locations' })
  await expect(locations.getByRole('link')).toHaveCount(3)
  await locations.getByRole('link', { name: /Not placed ×1/ }).click()
  await expect(page.locator('[data-tray-member="71"]')).toBeFocused()
})

test('drag dwell changes page without saving, and an off-target drop does not commit', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Native desktop drag enhancement; tap and keyboard equivalents run on both viewports.')
  const fixture = await install(page)
  await page.setViewportSize({ width: 750, height: 1000 })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  const grip = page.getByRole('button', { name: 'Drag one copy of Sample Pikachu', exact: true }).first()
  const transfer = await page.evaluateHandle(() => new DataTransfer())
  await grip.dispatchEvent('dragstart', { dataTransfer: transfer })
  await page.getByRole('button', { name: 'Next page', exact: true }).dispatchEvent('dragover', { dataTransfer: transfer })
  await expect(page.locator('[data-page="2"][data-slot="7"]')).toBeVisible()
  expect(fixture.writes).toHaveLength(0)
  await page.getByRole('button', { name: 'Next page', exact: true }).dispatchEvent('drop', { dataTransfer: transfer })
  expect(fixture.writes).toHaveLength(0)
  await page.locator('[data-page="2"][data-slot="1"]').dispatchEvent('drop', { dataTransfer: transfer })
  await expect(page.locator('[data-page="2"][data-slot="1"]')).toHaveAttribute('data-placement', initial().placements[0].id)
  expect(fixture.writes).toHaveLength(1)
})

test('a finger drag from the pocket grip moves the copy', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Mouse uses native HTML5 drag; this covers the touch pointer path.')
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  // Slots and their grips sit in the same row, so one scroll keeps both on screen.
  await page.locator('[data-page="1"][data-slot="1"]').scrollIntoViewIfNeeded()
  const grip = page.getByRole('button', { name: 'Drag one copy of Sample Pikachu', exact: true }).first()
  const origin = await grip.boundingBox()
  const middle = { x: origin.x + origin.width / 2, y: origin.y + origin.height / 2 }
  const pointer = { pointerId: 41, pointerType: 'touch', isPrimary: true }
  await grip.dispatchEvent('pointerdown', { ...pointer, buttons: 1, clientX: middle.x, clientY: middle.y })
  // The selection bar appears on pointerdown, so measure the pocket afterwards.
  const target = await page.locator('[data-page="1"][data-slot="1"]').boundingBox()
  const drop = { x: target.x + target.width / 2, y: target.y + target.height / 2 }
  const viewport = page.viewportSize()
  expect(drop.y).toBeGreaterThan(0)
  expect(drop.y).toBeLessThan(viewport.height)
  expect(middle.y).toBeLessThan(viewport.height)
  const move = (x, y) => page.evaluate(({ pointer, x, y }) => window.dispatchEvent(
    new PointerEvent('pointermove', { ...pointer, bubbles: true, clientX: x, clientY: y })), { pointer, x, y })
  await move(middle.x, middle.y - 2)
  await move(drop.x, drop.y)
  const dropTarget = page.locator('li.binder-pocket', { has: page.locator('[data-page="1"][data-slot="1"]') })
  await expect(dropTarget).toHaveClass(/binder-pocket-highlight/)
  await page.evaluate(({ pointer, x, y }) => window.dispatchEvent(
    new PointerEvent('pointerup', { ...pointer, bubbles: true, clientX: x, clientY: y })), { pointer, x: drop.x, y: drop.y })
  await expect(page.locator('[data-page="1"][data-slot="1"]')).toHaveAttribute('data-placement', initial().placements[0].id)
  expect(fixture.writes).toHaveLength(1)
  expect(fixture.writes[0]).toMatchObject({ placement_id: initial().placements[0].id, page: 1, slot: 1 })
})

test('ordinary binder location links explain Cards view and open the associated entry', async ({ page }) => {
  await install(page, { withoutLayout: true })
  await page.goto('/binders/11?view=pages&card=sample-1_en&member=71&tray=1')
  await expect(page.getByText(/This binder uses Cards view rather than physical pages/)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Cards', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Open associated card' }).click()
  await expect(page.getByRole('dialog', { name: 'Sample Pikachu', exact: true })).toBeVisible()
})

test('return to Not placed preserves the allocated copies', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await page.getByRole('button', { name: 'Return to Not placed', exact: true }).click()
  await expect(page.getByText('2 placed · 2 not placed · 18 slots')).toBeVisible()
  expect(fixture.state().entries[0].quantity).toBe(3)
  expect(fixture.writes[0]).toMatchObject({ page: null, slot: null, placement_id: initial().placements[0].id })
})

test('a tray copy fills an empty slot when clicked', async ({ page, isMobile }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  if (isMobile) await page.getByRole('button', { name: /^Not placed/ }).click()
  await page.locator('[data-tray-member="71"]').click()
  await page.locator('[data-page="1"][data-slot="1"]').click()
  // A tray source has no placement id, so an empty slot must not be mistaken
  // for "the copy is already there". It has to reach the server.
  await expect(page.locator('[data-page="1"][data-slot="1"]')).toHaveAttribute('aria-label', /Sample Pikachu/)
  expect(fixture.writes).toHaveLength(1)
  expect(fixture.writes[0]).toMatchObject({ binder_card_id: 71, placement_id: null, page: 1, slot: 1 })
  await expect(page.getByText('4 placed · 0 not placed · 18 slots')).toBeVisible()
})

test('Move to… places a tray copy in an empty slot', async ({ page, isMobile }) => {  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  if (isMobile) await page.getByRole('button', { name: /^Not placed/ }).click()
  await page.locator('[data-tray-member="71"]').click()
  await page.getByRole('button', { name: 'Move to…', exact: true }).click()
  const chooser = page.getByRole('dialog', { name: 'Move to…' })
  await chooser.getByRole('group', { name: 'Destination slot' }).getByRole('button', { name: /Slot 3/ }).click()
  await chooser.getByRole('button', { name: 'Move card', exact: true }).click()
  await expect(page.locator('[data-page="1"][data-slot="3"]')).toHaveAttribute('aria-label', /Sample Pikachu/)
  expect(fixture.writes).toHaveLength(1)
  expect(fixture.writes[0]).toMatchObject({ binder_card_id: 71, placement_id: null, page: 1, slot: 3 })
})

test('arrange mode names its gestures and gives the grips a touch-sized target', async ({ page, isMobile }) => {
  await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  // Phones drop the visible hints for space; the full instructions remain below.
  for (const hint of ['Select a card, then a slot', 'Drag a card onto a slot', 'Hold a page arrow to turn']) await expect(page.getByText(hint)).toBeVisible({ visible: !isMobile })
  await expect(page.getByText('Select one card, then select a destination slot. Or use Move to…')).toHaveCount(1, { timeout: 1000 })
  await page.locator('[data-page="1"][data-slot="2"]').scrollIntoViewIfNeeded()
  const grip = page.getByRole('button', { name: 'Drag one copy of Sample Pikachu', exact: true }).first()
  const target = await grip.boundingBox()
  expect(target.width).toBeGreaterThanOrEqual(44)
  expect(target.height).toBeGreaterThanOrEqual(44)
  await page.locator('[data-page="1"][data-slot="2"]').click()
  const bar = page.getByRole('region', { name: 'Selected card actions' })
  if (isMobile) await expect(bar).toBeInViewport()
  else await expect(bar).toBeVisible()
})

test('the chooser marks the current slot, needs a destination and keeps arrow-key focus', async ({ page }) => {
  await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await page.getByRole('button', { name: 'Move to…', exact: true }).click()
  const chooser = page.getByRole('dialog', { name: 'Move to…' })
  const grid = chooser.getByRole('group', { name: 'Destination slot' })
  await expect(grid).toBeVisible()
  await expect(chooser.getByRole('button', { name: 'Move card', exact: true })).toBeDisabled()
  await expect(chooser).toContainText('Choose a destination slot')
  // The copy's own pocket cannot be a destination, so it says so instead of
  // silently swallowing the request.
  await expect(grid.getByRole('button', { name: /Slot 2 .* Current slot/ })).toHaveAttribute('aria-disabled', 'true')
  await grid.getByRole('button', { name: /Slot 6/ }).focus()
  await page.keyboard.press('ArrowRight')
  await expect(grid.getByRole('button', { name: /Slot 7/ })).toBeFocused()
  await page.keyboard.press('Space')
  await expect(chooser.getByRole('button', { name: 'Move card', exact: true })).toBeEnabled()
  await expect(chooser).toContainText('Page 1 · Slot 7')
  await page.keyboard.press('Escape')
  await expect(chooser).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Selected card actions' })).toBeVisible()
})

test('the selection bar stays on screen and clear of the tray on a short desktop viewport', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Short desktop viewport regression; the fixed mobile bar is covered above.')
  await install(page)
  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.locator('[data-page="1"][data-slot="2"]').click()
  const bar = page.getByRole('region', { name: 'Selected card actions' })
  const viewport = page.viewportSize()
  const box = await bar.boundingBox()
  expect(box).not.toBeNull()
  expect(box.y).toBeGreaterThanOrEqual(0)
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height)
  expect(box.x).toBeGreaterThanOrEqual(0)
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width)
  // The bar is narrowed away from the tray, so its grip is neither covered nor
  // intercepted: a click must reach the tray button itself.
  const grip = page.getByRole('region', { name: 'Not placed' }).getByRole('button', { name: 'Drag one copy of Sample Pikachu', exact: true })
  await grip.scrollIntoViewIfNeeded()
  const gripBox = await grip.boundingBox()
  const overlaps = gripBox.x < box.x + box.width && gripBox.x + gripBox.width > box.x && gripBox.y < box.y + box.height && gripBox.y + gripBox.height > box.y
  expect(overlaps).toBe(false)
  await grip.click()
  await expect(grip).toBeFocused()
})

test('pocket artwork names the printing and shows the owner photo only in private view', async ({ page }) => {
  await install(page, { scanPhoto: true })
  await page.goto('/binders/11')
  const pocket = page.locator('[data-page="1"][data-slot="2"]')
  const tile = page.locator('li.binder-pocket', { has: pocket })
  await expect(tile.getByTitle('Holo')).toHaveAttribute('aria-label', 'Holo')
  await expect(tile.getByTitle('Your own photo of this card')).toBeVisible()
  // One pocket is one copy, so the artwork never claims a quantity; the tray groups them.
  await expect(tile.locator('[title*="×"]')).toHaveCount(0)
  await expect(page.locator('section[aria-label="Page 1"] .card-variant-effect')).toHaveCount(1)

  // The public snapshot carries no variant and no scan-photo flag, so neither
  // marker may appear, and no private photo may be requested.
  const publicPhotos = []
  // Match the endpoint path, not a substring: the module that shrinks uploads is
  // served as /src/utils/photoCompression.js and is not a photo request.
  page.on('request', request => {
    if (new URL(request.url()).pathname.endsWith('/photo')) publicPhotos.push(request.url())
  })
  await page.goto('/u/example/binder/11')
  const publicTile = page.locator('li.binder-pocket', { has: page.locator('[data-page="1"][data-slot="2"]') })
  await expect(publicTile).toBeVisible()
  await expect(publicTile.locator('.card-variant-effect')).toHaveCount(0)
  await expect(publicTile.getByTitle('Your own photo of this card')).toHaveCount(0)
  expect(publicPhotos).toHaveLength(0)
})

test('enabling the first-page setting starts page 1 alone and then pairs 2|3', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Spread pairing needs a wide viewport.')
  const fixture = await install(page, { pageCount: 4, firstPageSingle: true })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/binders/11')
  await expect(page.locator('section.binder-page')).toHaveCount(1)
  await expect(page.locator('section[aria-label="Page 1"]')).toBeVisible()
  await expect(page.getByText('3 placed · 1 not placed · 36 slots')).toBeVisible()
  await page.getByLabel('Go to page', { exact: true }).selectOption('2')
  await expect(page.locator('section.binder-page')).toHaveCount(2)
  await expect(page.locator('section[aria-label="Page 2"]')).toBeVisible()
  await expect(page.locator('section[aria-label="Page 3"]')).toBeVisible()
  await page.getByLabel('Go to page', { exact: true }).selectOption('4')
  await expect(page.locator('section.binder-page')).toHaveCount(1)
  await expect(page.locator('section[aria-label="Page 4"]')).toBeVisible()
  expect(fixture.writes).toHaveLength(0)
})

test('the first-page option reaches preview and save without returning any copy to Not placed', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Spread pairing needs a wide viewport.')
  const fixture = await install(page, { pageCount: 4 })
  await page.setViewportSize({ width: 1440, height: 1000 })
  await page.goto('/binders/11')
  await expect(page.locator('section.binder-page')).toHaveCount(2)
  await expect(page.locator('section[aria-label="Page 2"]')).toBeVisible()

  await page.getByRole('button', { name: 'Layout settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Layout settings' })
  const toggle = settings.getByRole('button', { name: 'Start page 1 on its own' })
  await expect(toggle).toHaveAttribute('aria-pressed', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-pressed', 'true')
  await settings.getByRole('button', { name: 'Preview changes' }).click()
  await expect(settings).toContainText('All existing card locations will be preserved.')
  expect(fixture.previews.at(-1)).toMatchObject({ page_count: 4, first_page_single: true })
  await settings.getByRole('button', { name: 'Save layout' }).click()
  await expect(page.locator('section.binder-page')).toHaveCount(1)
  expect(fixture.writes.at(-1)).toMatchObject({ page_count: 4, first_page_single: true, confirmed_unplace_ids: [] })

  await page.getByRole('button', { name: 'Layout settings' }).click()
  await expect(settings.getByRole('button', { name: 'Start page 1 on its own' })).toHaveAttribute('aria-pressed', 'true')
  await settings.getByRole('button', { name: 'Start page 1 on its own' }).click()
  await settings.getByRole('button', { name: 'Preview changes' }).click()
  await expect(settings).toContainText('All existing card locations will be preserved.')
  expect(fixture.previews.at(-1)).toMatchObject({ first_page_single: false })
  await settings.getByRole('button', { name: 'Save layout' }).click()
  await expect(page.locator('section.binder-page')).toHaveCount(2)
  await expect(page.locator('section[aria-label="Page 2"]')).toBeVisible()
  expect(fixture.writes.at(-1)).toMatchObject({ first_page_single: false })
})

test('turning physical pages off hides page settings and turning it back on keeps their values', async ({ page }) => {
  await install(page, { pageCount: 6, columns: 4, firstPageSingle: true })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Layout settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Layout settings' })
  const enabled = settings.getByRole('button', { name: 'Use physical pages and slots' })
  await expect(enabled).toHaveAttribute('aria-pressed', 'true')
  await expect(settings.getByLabel('Number of pages')).toHaveValue('6')
  await expect(settings.getByLabel('Slots per page')).toHaveValue('4')
  await expect(settings.getByRole('button', { name: 'Start page 1 on its own' })).toHaveAttribute('aria-pressed', 'true')

  await enabled.click()
  await expect(enabled).toHaveAttribute('aria-pressed', 'false')
  await expect(settings.getByLabel('Number of pages')).toHaveCount(0)
  await expect(settings.getByLabel('Slots per page')).toHaveCount(0)
  await expect(settings.getByRole('button', { name: 'Start page 1 on its own' })).toHaveCount(0)
  await expect(settings.getByText('Each numbered page is one visible side, not a double-sided sheet. Slots run left to right, top to bottom on every page.')).toHaveCount(0)

  await enabled.click()
  await expect(enabled).toHaveAttribute('aria-pressed', 'true')
  await expect(settings.getByLabel('Number of pages')).toHaveValue('6')
  await expect(settings.getByLabel('Slots per page')).toHaveValue('4')
  await expect(settings.getByRole('button', { name: 'Start page 1 on its own' })).toHaveAttribute('aria-pressed', 'true')
})

test('turning physical pages off still previews the cards that return to Not placed', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Layout settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Layout settings' })
  await settings.getByRole('button', { name: 'Use physical pages and slots' }).click()
  await settings.getByRole('button', { name: 'Preview changes' }).click()
  await expect(settings).toContainText('Cards returning to Not placed: 3')
  await expect(settings).toContainText('Sample Pikachu · Page 2 · Slot 7')
  await expect(settings).toContainText('Sample Eevee · Page 1 · Slot 5')
  await expect(settings.getByText('Pages and slots turn off; every placed card returns to Not placed.')).toBeVisible()
  await expect(settings.getByRole('button', { name: 'Return cards to Not placed and save (3)' })).toBeVisible()
  expect(fixture.previews.at(-1)).toMatchObject({ page_count: null, first_page_single: false })
  expect(fixture.writes).toHaveLength(0)
})

test('a lone page is centred at one page width with no decorative neighbour', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Spread geometry needs a wide viewport.')
  for (const columns of [3, 4]) {
    await page.unroute('**/api/**')
    await install(page, { firstPageSingle: true, columns })
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.goto('/binders/11')
    await expect(page.locator('section.binder-page')).toHaveCount(1)
    // No facing panel, no inside-cover icon, no faded stand-in page.
    await expect(page.locator('.binder-page.opacity-30')).toHaveCount(0)
    await expect(page.locator('.binder-page svg.lucide-book-open')).toHaveCount(0)
    // The reveal animation translates the page for 180ms; measure once it rests.
    await expect.poll(async () => {
      const box = await page.locator('section.binder-page').boundingBox()
      const outer = await page.locator('.binder-spread').boundingBox()
      return Math.abs(box.x + box.width / 2 - (outer.x + outer.width / 2))
    }).toBeLessThan(2)
    const container = await page.locator('.binder-spread').boundingBox()
    const lone = await page.locator('section.binder-page').boundingBox()
    const onePage = (container.width - 12) / 2
    expect(lone.width).toBeGreaterThan(onePage - 2)
    expect(lone.width).toBeLessThan(onePage + 2)
    expect(Math.abs(lone.x + lone.width / 2 - (container.x + container.width / 2))).toBeLessThan(3)
    await expect(page.locator('section.binder-page ol').first()).toHaveAttribute('style', new RegExp(`repeat\\(${columns}`))
  }
})

test('dropping a placed copy on Not placed returns it, while a tray copy dropped there is a no-op', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  const tray = page.getByRole('region', { name: 'Not placed' })
  const source = page.locator('[data-page="1"][data-slot="2"]')
  const transfer = await page.evaluateHandle(() => new DataTransfer())
  await source.dispatchEvent('dragstart', { dataTransfer: transfer })
  await expect(page.locator('.binder-drag-ghost')).toBeVisible()
  await tray.dispatchEvent('dragover', { dataTransfer: transfer, bubbles: true })
  await expect(tray).toHaveClass(/binder-tray-drop/)
  await expect(tray).toContainText('Drop to return this copy to Not placed')
  await tray.dispatchEvent('drop', { dataTransfer: transfer })
  await expect(page.getByText('2 placed · 2 not placed · 18 slots')).toBeVisible()
  expect(fixture.writes.at(-1)).toMatchObject({ page: null, slot: null, placement_id: initial().placements[0].id })
  expect(fixture.writes).toHaveLength(1)
  await expect(page.locator('.binder-drag-ghost')).toHaveCount(0)
  await expect(tray).not.toHaveClass(/binder-tray-drop/)

  // The returned copy now lives in the tray; dragging it back is a no-op.
  const row = page.locator('[data-tray-row="71"]')
  await expect(row).toHaveAttribute('draggable', 'true')
  const transfer2 = await page.evaluateHandle(() => new DataTransfer())
  await row.dispatchEvent('dragstart', { dataTransfer: transfer2 })
  await tray.dispatchEvent('dragover', { dataTransfer: transfer2, bubbles: true })
  await tray.dispatchEvent('drop', { dataTransfer: transfer2 })
  expect(fixture.writes).toHaveLength(1)
  await expect(page.locator('.binder-drag-ghost')).toHaveCount(0)
})

test('the tray filter never receives the dragged card text', async ({ page, isMobile }) => {
  await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  if (isMobile) await page.getByRole('button', { name: /^Not placed/ }).click()
  const filter = page.getByLabel('Filter Not placed')
  await filter.fill('Pika')
  await page.evaluate(() => {
    window.__dropPrevented = null
    document.addEventListener('drop', event => { window.__dropPrevented = event.defaultPrevented }, { once: true })
  })
  const transfer = await page.evaluateHandle(() => new DataTransfer())
  await page.locator('[data-page="1"][data-slot="2"]').dispatchEvent('dragstart', { dataTransfer: transfer })
  await filter.dispatchEvent('dragover', { dataTransfer: transfer, bubbles: true })
  await filter.dispatchEvent('drop', { dataTransfer: transfer })
  await expect.poll(() => page.evaluate(() => window.__dropPrevented)).toBe(true)
  await expect(filter).toHaveValue('Pika')
  await expect(page.locator('.binder-tray-drop')).toHaveCount(0)
})

test('the held copy follows the drag with a tilt, dims its source and marks the drop target', async ({ page }) => {
  await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  const source = page.locator('[data-page="1"][data-slot="2"]')
  await source.dispatchEvent('dragstart', { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) })
  const ghost = page.locator('.binder-drag-ghost')
  await expect(ghost).toBeVisible()
  await expect(ghost).toHaveCSS('pointer-events', 'none')
  await expect(page.locator('li.binder-pocket-dragging')).toHaveCount(1)
  // Dragging to the right of the source leans the held copy the other way.
  const target = page.locator('[data-page="1"][data-slot="3"]')
  const targetBox = await target.boundingBox()
  const transfer = await page.evaluateHandle(() => new DataTransfer())
  await target.dispatchEvent('dragover', { dataTransfer: transfer, clientX: targetBox.x + targetBox.width / 2, clientY: targetBox.y + targetBox.height / 2, bubbles: true })
  await expect(target.locator('..')).toHaveClass(/binder-pocket-highlight/)
  const transform = await ghost.evaluate(element => getComputedStyle(element).transform)
  const matrix = transform.match(/matrix\(([^)]*)\)/)?.[1].split(',').map(Number) ?? []
  expect(matrix[1]).toBeGreaterThan(0.001)
  await expect(ghost).not.toHaveCSS('left', '0px')
})

test('the held copy keeps a static lift under reduced motion', async ({ page }) => {
  await install(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  const source = page.locator('[data-page="1"][data-slot="2"]')
  const transfer = await page.evaluateHandle(() => new DataTransfer())
  await source.dispatchEvent('dragstart', { dataTransfer: transfer })
  const target = page.locator('[data-page="1"][data-slot="3"]')
  const targetBox = await target.boundingBox()
  await target.dispatchEvent('dragover', { dataTransfer: transfer, clientX: targetBox.x + targetBox.width / 2, clientY: targetBox.y + targetBox.height / 2, bubbles: true })
  const ghost = page.locator('.binder-drag-ghost')
  await expect(ghost).toBeVisible()
  const style = await ghost.evaluate(element => ({ transform: getComputedStyle(element).transform, animationName: getComputedStyle(element).animationName }))
  const matrix = style.transform.match(/matrix\(([^)]*)\)/)?.[1].split(',').map(Number) ?? []
  expect(Math.abs(matrix[1])).toBeLessThan(0.001)
  expect(Math.abs(matrix[2])).toBeLessThan(0.001)
  expect(matrix[0]).toBeGreaterThan(1.01)
  expect(style.animationName).toBe('none')
})

test('an arranged copy is grabbed by the whole card, and a plain click still selects', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  const source = page.locator('[data-page="1"][data-slot="2"]')
  const target = page.locator('[data-page="1"][data-slot="1"]')
  await expect(source).toHaveAttribute('draggable', 'true')
  await expect(source).toHaveCSS('cursor', 'grab')
  const transfer = await page.evaluateHandle(() => new DataTransfer())
  await source.dispatchEvent('dragstart', { dataTransfer: transfer })
  await target.dispatchEvent('dragover', { dataTransfer: transfer, bubbles: true })
  await target.dispatchEvent('drop', { dataTransfer: transfer })
  await expect(target).toHaveAttribute('data-placement', initial().placements[0].id)
  expect(fixture.writes).toHaveLength(1)

  // A click without movement is still a selection, not a drag.
  await page.locator('[data-page="1"][data-slot="5"]').click()
  await expect(page.getByRole('region', { name: 'Selected card actions' })).toBeVisible()

  // Browse mode offers no drag affordance at all.
  await page.getByRole('button', { name: 'Done arranging', exact: true }).click()
  await expect(page.locator('[data-page="1"][data-slot="5"]')).not.toHaveAttribute('draggable', 'true')
})

test('the selection bar removes exactly one copy from the binder', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await page.getByRole('button', { name: 'Remove…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Remove Sample Pikachu' })
  // The dialog names the copy and both counts before anything is removed.
  await expect(dialog).toContainText('3 in this binder')
  await expect(dialog).toContainText('3 in your collection')
  await dialog.getByRole('button', { name: /Remove from this binder/ }).click()
  await expect(page.getByText('Copy removed from this binder. It is still in your collection.')).toBeVisible()
  expect(fixture.writes).toHaveLength(1)
  expect(fixture.writes[0]).toMatchObject({
    binder_card_id: 71, placement_id: initial().placements[0].id, remove_owned_copy: false,
  })
  expect(fixture.state().entries[0]).toMatchObject({ quantity: 2, owned_quantity: 3 })
  // One copy and its pocket go; the tray count is unchanged.
  await expect(page.getByText('2 placed · 1 not placed · 18 slots')).toBeVisible()
  await expect(page.getByRole('region', { name: 'Selected card actions' })).toHaveCount(0)
})

test('removing the owned copy needs the confirm step and keeps Back safe', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await page.getByRole('button', { name: 'Remove…', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Remove Sample Pikachu' })
  await dialog.getByRole('button', { name: /Remove from collection/ }).click()
  // Choosing the destructive action never deletes: a second, focused step does.
  expect(fixture.writes).toHaveLength(0)
  await expect(dialog).toContainText('Delete this copy from your collection?')
  await expect(dialog.getByRole('button', { name: 'Back', exact: true })).toBeFocused()
  await dialog.getByRole('button', { name: 'Back', exact: true }).click()
  expect(fixture.writes).toHaveLength(0)
  await dialog.getByRole('button', { name: /Remove from collection/ }).click()
  await dialog.getByRole('button', { name: 'Delete from collection', exact: true }).click()
  await expect(page.getByText('Copy deleted from your collection and released from this binder.')).toBeVisible()
  expect(fixture.writes).toHaveLength(1)
  expect(fixture.writes[0]).toMatchObject({ binder_card_id: 71, remove_owned_copy: true })
  expect(fixture.state().entries[0]).toMatchObject({ quantity: 2, owned_quantity: 2 })
})

test('tray images enlarge on click and can fill the column', async ({ page, isMobile }, testInfo) => {
  await install(page)
  await page.goto('/binders/11')
  if (isMobile) await page.getByRole('button', { name: 'Not placed', exact: false }).click()
  const thumbnail = page.locator('[data-tray-zoom="71"]')
  const small = (await thumbnail.boundingBox()).width
  await page.getByRole('button', { name: 'Large images', exact: true }).click()
  await expect.poll(async () => (await thumbnail.boundingBox()).width).toBeGreaterThan(small * 3)
  await page.screenshot({ path: testInfo.outputPath('tray-large.png') })
  await thumbnail.click()
  const dialog = page.getByRole('dialog', { name: /Zoom image/ })
  await expect(dialog.getByRole('img', { name: 'Sample Pikachu' })).toHaveAttribute('src', /\/large$/)
  await page.screenshot({ path: testInfo.outputPath('tray-zoom.png') })
  await dialog.getByRole('button', { name: 'Close' }).click()
  await page.reload()
  if (isMobile) await page.getByRole('button', { name: 'Not placed', exact: false }).click()
  await expect(page.getByRole('button', { name: 'Large images', exact: true })).toHaveAttribute('aria-pressed', 'true')
})

test('tray images still enlarge while arranging and can be dragged', async ({ page, isMobile }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  if (isMobile) await page.getByRole('button', { name: 'Not placed', exact: false }).click()
  const thumbnail = page.locator('[data-tray-zoom="71"]')
  await thumbnail.click()
  const dialog = page.getByRole('dialog', { name: /Zoom image/ })
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toBeHidden()
  expect(fixture.writes).toHaveLength(0)
  if (isMobile) return
  await thumbnail.dragTo(page.locator('[data-page="1"][data-slot="1"]'))
  await expect.poll(() => fixture.writes.length).toBe(1)
  expect(fixture.writes[0]).toMatchObject({ binder_card_id: 71, page: 1, slot: 1 })
})

test('Fit page keeps the whole spread on screen and Fit width is remembered', async ({ page, isMobile }) => {
  test.skip(isMobile, 'Phones always use the full width.')
  for (const columns of [3, 4]) {
    await page.unroute('**/api/**')
    await install(page, { columns })
    for (const viewport of [{ width: 1366, height: 768 }, { width: 1920, height: 1080 }, { width: 2560, height: 1440 }]) {
      await page.setViewportSize(viewport)
      await page.goto('/binders/11')
      await expect(page.locator('section.binder-page')).toHaveCount(2)
      const bottom = async selector => { const box = await page.locator(selector).last().boundingBox(); return box.y + box.height }
      await expect.poll(() => bottom('section.binder-page')).toBeLessThanOrEqual(viewport.height)
      await expect.poll(() => bottom('.binder-tray')).toBeLessThanOrEqual(viewport.height)
    }
  }
  const fitted = (await page.locator('section.binder-page').first().boundingBox()).width
  await page.getByRole('button', { name: 'Fit width', exact: true }).click()
  await expect.poll(async () => (await page.locator('section.binder-page').first().boundingBox()).width).toBeGreaterThan(fitted)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Fit width', exact: true })).toHaveAttribute('aria-pressed', 'true')
})

test('fitted pages leave nothing to scroll and keep their size while arranging', async ({ page, isMobile }, testInfo) => {
  test.skip(isMobile, 'Phones always use the full width.')
  await install(page)
  for (const viewport of [{ width: 1366, height: 768 }, { width: 1950, height: 980 }, { width: 2560, height: 1440 }]) {
    await page.setViewportSize(viewport)
    await page.goto('/binders/11')
    await expect(page.locator('section.binder-page')).toHaveCount(2)
    const first = page.locator('section.binder-page').first()
    const overflow = () => page.evaluate(() => document.documentElement.scrollHeight - innerHeight)
    await expect(first).toBeVisible()
    await expect.poll(overflow).toBeLessThanOrEqual(0)
    // The page slides in for 180ms, so compare settled boxes.
    await page.waitForTimeout(400)
    const before = await first.boundingBox()
    await page.screenshot({ path: testInfo.outputPath(`fit-${viewport.width}.png`) })
    await page.getByRole('button', { name: 'Arrange', exact: true }).click()
    await page.waitForTimeout(300)
    expect(await first.boundingBox()).toEqual(before)
    await page.locator('[data-page="1"][data-slot="2"]').click()
    const bar = page.getByRole('region', { name: 'Selected card actions' })
    await expect(bar).toBeInViewport()
    await page.waitForTimeout(300)
    await page.screenshot({ path: testInfo.outputPath(`arrange-${viewport.width}.png`) })
    expect(await first.boundingBox()).toEqual(before)
    expect(await overflow()).toBeLessThanOrEqual(0)
    // The bar never covers a slot, including the bottom row.
    const box = await bar.boundingBox()
    expect(box.y + box.height).toBeLessThanOrEqual(before.y)
    // A copy from Not placed has the longest set of actions.
    await page.getByRole('button', { name: 'Cancel', exact: true }).click()
    await page.locator('[data-tray-member="71"]').click()
    await expect(bar.getByRole('button', { name: 'Place in next empty slot' })).toBeVisible()
    await page.waitForTimeout(300)
    expect(await first.boundingBox()).toEqual(before)
  }
})

test('Fit width keeps Not placed readable, and the controls sit beside Layout settings', async ({ page, isMobile }, testInfo) => {
  test.skip(isMobile, 'Phones keep these controls beside the search.')
  await install(page)
  await page.setViewportSize({ width: 1950, height: 980 })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Fit width', exact: true }).click()
  await expect.poll(async () => (await page.locator('.binder-tray').boundingBox()).width).toBeGreaterThan(400)
  await expect(page.locator('section.binder-page')).toHaveCount(2)
  // Let the button colours finish changing.
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('fit-width.png') })
  // NaN while a control is briefly detached mid-transition: the poll retries instead of erroring.
  const middle = async name => { const box = await page.getByRole('button', { name, exact: true }).boundingBox(); return box ? box.y + box.height / 2 : NaN }
  const row = await middle('Layout settings')
  for (const name of ['Fit page', 'Fit width', 'Arrange', 'Undo']) expect(Math.abs(await middle(name) - row)).toBeLessThan(2)
  // Below the wide layout they return to the toolbar.
  await page.setViewportSize({ width: 900, height: 980 })
  await expect.poll(async () => await middle('Arrange') - await middle('Layout settings')).toBeGreaterThan(20)
})

test('the layout preview draws the pages before and after saving', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Layout settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Layout settings' })
  await settings.getByLabel('Slots per page').selectOption('4')
  await settings.getByRole('button', { name: 'Preview changes' }).click()
  const now = settings.getByRole('group', { name: 'Now', exact: true })
  const after = settings.getByRole('group', { name: 'After saving', exact: true })
  await expect(now.locator('[data-mini-slot]')).toHaveCount(18)
  await expect(now.locator('.binder-mini-slot-leaving')).toHaveCount(3)
  await expect(now).toBeInViewport()
  await expect(after.locator('[data-mini-slot]')).toHaveCount(24)
  await expect(after.locator('[data-mini-slot="card"]')).toHaveCount(0)
  await expect(after).toContainText('Not placed: 4')
  // Removing page 2 says so beside page 1, which keeps its two cards.
  await settings.getByLabel('Slots per page').selectOption('3')
  await settings.getByLabel('Number of pages').fill('1')
  await settings.getByRole('button', { name: 'Preview changes' }).click()
  await expect(after).toContainText('Page 2 is removed')
  await expect(after.locator('[data-mini-slot="card"]')).toHaveCount(2)
  expect(fixture.writes).toHaveLength(0)
})

test('the full warning needs every slot filled, not one page of them', async ({ page, isMobile }) => {
  const fixture = await install(page)
  const { placements } = fixture.state()
  for (let slot = 1; slot <= 9; slot++) if (!placements.some(p => p.page === 1 && p.slot === slot)) placements.push({ id: `fill-${slot}`, binder_card_id: 72, card_id: 'sample-2_en', page: 1, slot })
  fixture.state().placed_count = placements.length
  await page.goto('/binders/11')
  if (isMobile) await page.getByRole('button', { name: /^Not placed/ }).click()
  await expect(page.getByLabel('Filter Not placed')).toBeVisible()
  await expect(page.getByText(/All slots are occupied/)).toHaveCount(0)
  for (let slot = 1; slot <= 9; slot++) if (!placements.some(p => p.page === 2 && p.slot === slot)) placements.push({ id: `more-${slot}`, binder_card_id: 72, card_id: 'sample-2_en', page: 2, slot })
  fixture.state().placed_count = placements.length
  await page.reload()
  if (isMobile) await page.getByRole('button', { name: /^Not placed/ }).click()
  await expect(page.getByText(/All slots are occupied/)).toBeVisible()
})

test('the saved message can undo the move', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await page.locator('[data-page="1"][data-slot="1"]').click()
  await page.getByRole('button', { name: 'Undo move', exact: true }).click()
  await expect(page.getByText('Last change undone.')).toBeVisible()
  await expect(page.locator('[data-page="1"][data-slot="2"]')).toHaveAttribute('data-placement', initial().placements[0].id)
  expect(fixture.writes).toHaveLength(2)
})

test('the card dialog removes copies by location only when the binder has pages', async ({ page }) => {
  await install(page)
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="2"]').click()
  const dialog = page.getByRole('dialog', { name: 'Sample Pikachu', exact: true })
  await expect(dialog.getByRole('button', { name: /^Remove one copy from/ }).first()).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0)
  await page.unroute('**/api/**')
  await install(page, { withoutLayout: true })
  await page.goto('/binders/11?view=pages&card=sample-1_en&member=71&tray=1')
  await page.getByRole('button', { name: 'Open associated card' }).click()
  await expect(dialog.getByRole('button', { name: 'Remove', exact: true })).toBeVisible()
})

test('a public location link closes the dialog and shows the slot', async ({ page }) => {
  await install(page)
  await page.goto('/u/example/binder/11')
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await page.getByRole('dialog').getByRole('link', { name: /Page 2 · Slot 7/ }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('[data-page="2"][data-slot="7"]')).toBeFocused()
})

test('placing from the tray keeps going until it is empty', async ({ page, isMobile }) => {
  const fixture = await install(page)
  // Two more copies wait in the tray: one Pikachu, one Eevee.
  fixture.state().entries.forEach(e => { e.quantity += 1; e.unplaced_quantity += 1 })
  fixture.state().unplaced_count = 3
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  if (isMobile) await page.getByRole('button', { name: /^Not placed/ }).click()
  await page.locator('[data-tray-member="71"]').click()
  const bar = page.getByRole('region', { name: 'Selected card actions' })
  const next = bar.getByRole('button', { name: 'Place in next empty slot', exact: true })
  await next.click()
  await expect(page.locator('[data-page="1"][data-slot="1"]')).toHaveAttribute('aria-label', /Sample Pikachu/)
  await expect(next).toBeFocused()
  await expect(bar).toContainText('Sample Pikachu')
  // Tapping a pocket carries on in the same way.
  await page.locator('[data-page="1"][data-slot="3"]').click()
  await expect(bar).toContainText('Sample Eevee')
  await next.click()
  await expect(page.locator('[data-page="1"][data-slot="4"]')).toHaveAttribute('aria-label', /Sample Eevee/)
  await expect(bar).toHaveCount(0)
  expect(fixture.writes.map(w => [w.binder_card_id, w.page, w.slot])).toEqual([[71, 1, 1], [71, 1, 3], [72, 1, 4]])
  // Each write must carry the revision returned by the one before it.
  expect(new Set(fixture.writes.map(w => w.expected_revision)).size).toBe(3)
})

test('the tray names the printing, filters by set and opens the editor', async ({ page, isMobile }) => {
  await install(page)
  await page.goto('/binders/11')
  if (isMobile) await page.getByRole('button', { name: /^Not placed/ }).click()
  const row = page.locator('[data-tray-row="71"]')
  await expect(row).toContainText('Sample set · #001')
  await page.getByLabel('Filter Not placed').fill('nothing like this')
  await expect(row).toHaveCount(0)
  await page.getByLabel('Filter Not placed').fill('sample set')
  await row.getByRole('button', { name: 'Edit card: Sample Pikachu' }).click()
  await expect(page.getByRole('dialog')).toContainText('Sample Pikachu')
})

test('the selection bar opens the editor for a placed card', async ({ page }) => {
  await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.locator('[data-page="1"][data-slot="5"]').click()
  await page.getByRole('region', { name: 'Selected card actions' }).getByRole('button', { name: 'Edit card', exact: true }).click()
  await expect(page.getByRole('dialog')).toContainText('Sample Eevee')
})

test('empty slots are findable from a full page', async ({ page }) => {
  const fixture = await install(page)
  const { placements } = fixture.state()
  for (let slot = 1; slot <= 9; slot++) if (!placements.some(p => p.page === 1 && p.slot === slot)) placements.push({ id: `fill-${slot}`, binder_card_id: 72, card_id: 'sample-2_en', page: 1, slot })
  await page.setViewportSize({ width: 600, height: 1000 })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await page.getByRole('button', { name: 'Move to…', exact: true }).click()
  const chooser = page.getByRole('dialog', { name: 'Move to…' })
  await expect(chooser.getByLabel('Go to page')).toHaveValue('2')
  await expect(chooser.getByRole('option', { name: 'Page 1 · 0 free' })).toHaveCount(1)
  await chooser.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByRole('button', { name: 'Next empty slot', exact: true }).click()
  await expect(page.locator('[data-page="2"][data-slot="1"]')).toBeFocused()
})

test('the page overview draws the cards on each page', async ({ page }) => {
  await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Page overview' }).click()
  const first = page.getByRole('dialog', { name: 'Page overview' }).getByRole('button', { name: /Page 1/ })
  await expect(first.locator('[data-mini-slot]')).toHaveCount(9)
  await expect(first.locator('[data-mini-slot="card"]')).toHaveCount(2)
})

test('a finger can hold a page arrow to turn, then drop on another card', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Touch pointer path.')
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  const grip = page.getByRole('button', { name: 'Drag one copy of Sample Eevee', exact: true })
  const centre = async locator => { const b = await locator.boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } }
  const start = await centre(grip)
  const pointer = { pointerId: 42, pointerType: 'touch', isPrimary: true }
  const fire = (type, at) => page.evaluate(({ type, pointer, at }) => window.dispatchEvent(new PointerEvent(type, { ...pointer, bubbles: true, cancelable: true, clientX: at.x, clientY: at.y })), { type, pointer, at })
  await grip.dispatchEvent('pointerdown', { ...pointer, buttons: 1, clientX: start.x, clientY: start.y })
  await fire('pointermove', { x: start.x, y: start.y - 20 })
  await expect(page.locator('.binder-drag-ghost')).toBeVisible()
  await fire('pointermove', await centre(page.getByRole('button', { name: 'Next page', exact: true })))
  await expect(page.locator('[data-page="2"][data-slot="7"]')).toBeAttached()
  expect(fixture.writes).toHaveLength(0)
  const occupied = page.getByRole('button', { name: 'Drag one copy of Sample Pikachu', exact: true })
  await occupied.evaluate(e => e.scrollIntoView({ block: 'center' }))
  const drop = await centre(occupied)
  await fire('pointermove', drop)
  await fire('pointerup', drop)
  await expect(page.getByRole('dialog', { name: 'Swap these two cards?' })).toBeVisible()
})

test('phones reach the cards quickly and keep occasional actions in a menu', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'Wider screens show every action as a button.')
  await install(page)
  for (const width of [360, 390]) {
    await page.setViewportSize({ width, height: 844 })
    await page.goto('/binders/11')
    const top = async () => (await page.locator('section.binder-page').first().boundingBox()).y
    await expect.poll(top).toBeLessThan(380)
    await page.getByRole('button', { name: 'Arrange', exact: true }).click()
    await expect(page.getByRole('button', { name: 'Next empty slot', exact: true })).toBeVisible()
    await expect(page.getByLabel('Find a card in these pages')).toBeHidden()
    await expect.poll(top).toBeLessThan(380)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width)
  }
  await expect(page.getByRole('button', { name: 'Import CSV' })).toHaveCount(0)
  const more = page.getByRole('button', { name: 'More actions', exact: true })
  await more.click()
  const menu = page.getByRole('dialog', { name: 'More actions' })
  for (const name of ['Convert to planned binder', 'Optimize prints', 'Import CSV', 'Export CSV']) await expect(menu.getByRole('button', { name, exact: true })).toBeVisible()
  await menu.getByRole('button', { name: 'Convert to planned binder', exact: true }).click()
  await expect(menu).toHaveCount(0)
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(more).toBeFocused()
  await page.getByRole('button', { name: 'Cards', exact: true }).click()
  await more.click()
  await expect(menu.getByRole('button').first()).toBeVisible()
  await expect(menu.getByRole('button')).toHaveCount(6)
})

test('an empty slot is filled straight from the collection, and undone', async ({ page }) => {
  const fixture = await install(page, { free: 2 })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Page 1 · Slot 1 · Empty slot · Add a card', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Fill page 1, slot 1' })
  await dialog.getByRole('button', { name: /^From collection/ }).click()
  // Only cards with a free copy are offered.
  await expect(dialog.locator('[data-fill-option]')).toHaveCount(1)
  await dialog.locator('[data-fill-option]').click()
  await expect(page.getByText('Card added to this slot.')).toBeVisible()
  await expect(dialog).toHaveCount(0)
  expect(fixture.writes).toEqual([{ collection_item_id: 23, page: 1, slot: 1, expected_revision: 'r1' }])
  await expect(page.locator('[data-page="1"][data-slot="1"]')).toHaveAttribute('aria-label', /Sample Snorlax/)
  await page.getByRole('status').getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.locator('[data-page="1"][data-slot="1"]')).toHaveAttribute('aria-label', /Empty slot/)
})

test('an empty slot takes a waiting copy without entering Arrange', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="4"]').click()
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Cards you own', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.waitForTimeout(400)
  await page.screenshot({ path: test.info().outputPath('wish-owned.png') })
  await page.getByRole('dialog').locator('[data-fill-option]').filter({ hasText: 'Sample Pikachu' }).click()
  await expect(page.locator('[data-page="1"][data-slot="4"]')).toHaveAttribute('aria-label', /Sample Pikachu/)
  expect(fixture.writes[0]).toMatchObject({ binder_card_id: 71, placement_id: null, page: 1, slot: 4 })
  await expect(page.getByRole('region', { name: 'Selected card actions' })).toHaveCount(0)
})

test('the card dialog marks and moves the copy it was opened from', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11?view=pages&page=2')
  await page.locator('[data-page="2"][data-slot="7"]').click()
  const dialog = page.getByRole('dialog', { name: 'Sample Pikachu', exact: true })
  await expect(dialog.locator('a[aria-current="true"]')).toContainText('This copy · Page 2 · Slot 7')
  await dialog.getByRole('button', { name: 'Move to…', exact: true }).click()
  const chooser = page.getByRole('dialog', { name: 'Move to…' })
  await chooser.locator('[data-slot-target="1"]').click()
  await chooser.getByRole('button', { name: 'Move card', exact: true }).click()
  await expect(page.locator('[data-page="2"][data-slot="1"]')).toHaveAttribute('data-placement', initial().placements[1].id)
  expect(fixture.writes[0]).toMatchObject({ placement_id: initial().placements[1].id, page: 2, slot: 1 })
  // Cancelling leaves no hidden selection behind.
  await page.locator('[data-page="2"][data-slot="1"]').click()
  await dialog.getByRole('button', { name: 'Move to…', exact: true }).click()
  await chooser.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.locator('[data-page="2"][data-slot="1"]').click()
  await expect(dialog).toBeVisible()
  expect(fixture.writes).toHaveLength(1)
})

test('lowering the count asks once about the slot it frees', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="2"]').click()
  const dialog = page.getByRole('dialog', { name: 'Sample Pikachu', exact: true })
  const minus = dialog.getByText('Copies in this binder', { exact: true }).locator('..').getByRole('button').first()
  await minus.click()
  await expect.poll(() => fixture.state().entries[0].quantity).toBe(2)
  await expect(dialog.getByText('2', { exact: true })).toBeVisible()
  await minus.click()
  const confirm = page.getByRole('dialog', { name: 'Take cards out of their slots?' })
  await expect(confirm).toContainText('Sample physical binderPage 2 · Slot 7')
  await confirm.getByRole('button', { name: 'Cancel', exact: true }).click()
  expect(fixture.state().placements).toHaveLength(3)
  await minus.click()
  await confirm.getByRole('button', { name: 'Free slots and continue', exact: true }).click()
  await expect.poll(() => fixture.state().entries[0].quantity).toBe(1)
  expect(fixture.writes.at(-1)).toEqual({ required_quantity: 1, token: 'token-1' })
  await expect(confirm).toHaveCount(0)
})

test('removing a copy from the card dialog can be undone', async ({ page }) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="2"]').click()
  await page.getByRole('button', { name: /^Remove one copy from/ }).first().click()
  await page.getByRole('button', { name: 'Remove copy', exact: true }).click()
  await expect.poll(() => fixture.state().placements.length).toBe(2)
  await page.getByRole('status').getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(page.getByText('Last change undone.')).toBeVisible()
  expect(fixture.state().placements).toHaveLength(3)
})

test('adding single copies skips the quantity step and hides used cards', async ({ page }) => {
  await install(page, { free: 1 })
  const added = []
  await page.route('**/api/binders/11/entries/bulk-add', route => {
    added.push(route.request().postDataJSON())
    return route.fulfill({ json: { added: 1, updated: 0, failed: [] } })
  })
  await page.goto('/binders/11')
  const toggle = page.getByRole('button', { name: /^Add cards?$/i })
  await toggle.click()
  const grid = page.getByTestId('card-list-picker-grid')
  await expect(grid.getByRole('button')).toHaveCount(1)
  // A long list: the Add control must not scroll away with the panel.
  await grid.evaluate(element => { element.parentElement.style.minHeight = '1500px' })
  await grid.getByRole('button').click()
  const add = page.getByRole('button', { name: 'Add (1)', exact: true })
  await expect(add).toBeInViewport()
  await add.click()
  await expect.poll(() => added).toEqual([{ items: [{ collection_item_id: 23, quantity: 1 }] }])
  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(grid).toHaveCount(0)
})

test('adding more than 60 copies posts the whole selection once', async ({ page }) => {
  await install(page, { freeCount: 61 })
  const requests = []
  await page.route('**/api/binders/11/entries/bulk-add', route => {
    const body = route.request().postDataJSON()
    requests.push(body)
    return route.fulfill({ json: { added: body.items.length, updated: 0, failed: [] } })
  })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: /^Add cards?$/i }).click()
  const grid = page.getByTestId('card-list-picker-grid')
  await expect(grid.locator('[data-window-item]').first()).toHaveAttribute('aria-setsize', '61')
  await page.getByRole('button', { name: 'Select all 61 shown', exact: true }).click()
  await page.getByRole('button', { name: 'Add (61)', exact: true }).click()
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0].items).toHaveLength(61)
  expect(new Set(requests[0].items.map(item => item.collection_item_id)).size).toBe(61)
  await expect(page.getByText('Added 61 cards to Sample physical binder')).toBeVisible()
})

test('a partially failed add keeps only the failed cards selected', async ({ page }) => {
  await install(page, { freeCount: 2 })
  const requests = []
  await page.route('**/api/binders/11/entries/bulk-add', route => {
    const body = route.request().postDataJSON()
    requests.push(body)
    return route.fulfill({ json: { added: 1, updated: 0, failed: [{ index: 1, detail: 'Not enough copies' }] } })
  })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: /^Add cards?$/i }).click()
  const grid = page.getByTestId('card-list-picker-grid')
  const cards = grid.getByRole('button')
  await expect(cards).toHaveCount(2)
  await cards.nth(0).click()
  await cards.nth(1).click()
  await page.getByRole('button', { name: 'Add (2)', exact: true }).click()
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0].items).toHaveLength(2)
  await expect(page.getByText('Added 1. 1 could not be added: Not enough copies')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add (1)', exact: true })).toBeVisible()
  await expect(grid).toHaveCount(1)
})

test('a failed copy that is no longer available is dropped and mentioned', async ({ page }) => {
  await install(page, { freeCount: 2 })
  let binderCardsCalls = 0
  await page.route(url => url.pathname === '/api/binders/11/cards', route => {
    binderCardsCalls += 1
    const free = binderCardsCalls === 1 ? { 100: 1, 101: 1 } : { 100: 0, 101: 0 }
    return route.fulfill({ json: { binder, cards: [], total_count: 2, unique_count: 2, owned_count: 2, available_collection_item_quantities: free } })
  })
  await page.route('**/api/binders/11/entries/bulk-add', route =>
    route.fulfill({ json: { added: 1, updated: 0, failed: [{ index: 1, detail: 'Not enough copies' }] } }))
  await page.goto('/binders/11')
  await page.getByRole('button', { name: /^Add cards?$/i }).click()
  const grid = page.getByTestId('card-list-picker-grid')
  const cards = grid.getByRole('button')
  await expect(cards).toHaveCount(2)
  await cards.nth(0).click()
  await cards.nth(1).click()
  await page.getByRole('button', { name: 'Add (2)', exact: true }).click()
  await expect(page.getByText(/Added 1\. 1 could not be added: Not enough copies\. 1 no longer available and removed from the selection\./)).toBeVisible()
  await expect(page.getByRole('button', { name: 'Add (0)', exact: true })).toBeVisible()
})

for (const view of ['pages', 'cards']) test(`add mode hides the ${view} view and Close restores it`, async ({ page, isMobile }) => {
  await install(page, { free: 1 })
  await page.goto(`/binders/11?view=${view}`)
  if (view === 'pages') await expect(page.locator('[data-page="1"]').first()).toBeVisible({ timeout: 15000 })
  else await expect(page.getByTestId('card-list-gallery')).toBeVisible({ timeout: 15000 })

  await page.getByRole('button', { name: 'Add cards', exact: true }).click()
  await expect(page.getByText('Adding cards', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Close', exact: true })).toBeVisible()
  await expect(page.getByTestId('card-list-picker-grid')).toBeVisible()
  await expect(page.getByTestId('binder-stats')).toHaveCount(0)
  await expect(page.locator('[data-page="1"]')).toHaveCount(0)
  await expect(page.getByTestId('card-list-gallery')).toHaveCount(0)
  await expect(page.getByRole('group', { name: 'Binder view' })).toHaveCount(0)
  await expect(page.getByPlaceholder('Filter binder cards...')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Select cards', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'More actions', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /CSV/ })).toHaveCount(0)

  await page.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(page.getByTestId('card-list-picker-grid')).toHaveCount(0)
  await expect(page.getByText('Adding cards', { exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Add cards', exact: true })).toBeVisible()
  if (view === 'pages') {
    await expect(page.locator('[data-page="1"]').first()).toBeVisible()
    await expect(page.getByRole('group', { name: 'Binder view' })).toBeVisible()
  } else {
    await expect(page.getByTestId('card-list-gallery')).toBeVisible()
    await expect(page.getByTestId('binder-stats')).toBeVisible()
    await expect(page.getByPlaceholder('Filter binder cards...')).toBeVisible()
  }
})

test('add mode keeps one phone bottom bar and the last card reachable at 390px', async ({ page }) => {
  await install(page, { freeCount: 40 })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/binders/11?view=cards')
  await page.getByRole('button', { name: 'Add cards', exact: true }).click()
  const bar = page.getByTestId('card-list-picker-bar')
  await expect(bar).toBeVisible()
  await expect(page.getByTestId('card-list-picker-bar')).toHaveCount(1)
  await expect(bar.getByRole('button', { name: 'Clear', exact: true })).toBeVisible()
  await expect(bar.getByRole('button', { name: 'Select all 40 shown', exact: true })).toBeVisible()
  await expect(bar.getByRole('button', { name: 'Add (0)', exact: true })).toBeVisible()
  const grid = page.getByTestId('card-list-picker-grid')
  await grid.evaluate(element => { element.parentElement.scrollTop = element.parentElement.scrollHeight })
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  const last = grid.getByRole('button').last()
  await expect(last).toBeVisible()
  const lastBox = await last.boundingBox()
  const barBox = await bar.boundingBox()
  expect(lastBox.y + lastBox.height).toBeLessThanOrEqual(barBox.y + 1)
  await last.click()
  await expect(bar.getByRole('button', { name: 'Add (1)', exact: true })).toBeVisible()
})

const speciesWish = { id: 'wish-a', page: 1, slot: 4, card_id: null, dex_id: 6, variant: null, condition: null, name: 'Charizard', matches: [] }
const cardWish = { id: 'wish-b', page: 1, slot: 1, card_id: 'sample-3_en', dex_id: null, variant: 'Normal', condition: 'LP', name: 'Sample Snorlax', number: '143', matches: [{ binder_card_id: null, collection_item_id: 23 }] }

test('an empty slot can want any card of a Pokémon, and undo', async ({ page }, testInfo) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="4"]').click()
  const dialog = page.getByRole('dialog', { name: 'Fill page 1, slot 4' })
  await dialog.getByRole('button', { name: 'Add a wish', exact: true }).click()
  await expect(dialog.getByText('This searches every Pokémon card, not your collection.')).toBeVisible()
  await expect(dialog.getByRole('button', { name: /^From collection/ })).toHaveCount(0)
  await dialog.getByRole('searchbox').fill('charizard')
  await expect(dialog.locator('[data-wish-option]').first()).toContainText('Any Charizard')
  await expect(dialog.locator('[data-wish-option]')).toHaveCount(2)
  await page.screenshot({ path: testInfo.outputPath('wish-search.png') })
  await dialog.locator('[data-wish-option]').first().click()
  await dialog.getByRole('button', { name: 'Add as wanted', exact: true }).click()
  await expect(page.getByText('Wanted card saved.')).toBeVisible()
  expect(fixture.writes).toEqual([{ page: 1, slot: 4, card_id: null, dex_id: 6, variant: null, condition: null, expected_revision: 'r1' }])
  const slot = page.locator('[data-page="1"][data-slot="4"]')
  await expect(slot).toHaveAttribute('aria-label', 'Page 1 · Slot 4 · Wanted: Any Charizard · Any finish · Any condition')
  await expect(page.getByText('3 placed · 1 not placed · 18 slots · 1 wanted')).toBeVisible()
  await page.getByRole('status').getByRole('button', { name: 'Undo', exact: true }).click()
  await expect(slot).toHaveAttribute('aria-label', /Empty slot/)
})

test('a wanted card can name its finish and lowest condition', async ({ page }, testInfo) => {
  const fixture = await install(page)
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="4"]').click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Add a wish', exact: true }).click()
  await dialog.getByRole('searchbox').fill('pikachu')
  await dialog.locator('[data-wish-option]').filter({ hasText: 'Sample Pikachu' }).click()
  await dialog.getByText('Any finish · Any condition').click()
  await dialog.getByLabel('Finish').selectOption('Holo')
  await dialog.getByLabel('Condition').selectOption({ label: 'NM or better' })
  await page.screenshot({ path: testInfo.outputPath('wish-form.png') })
  await dialog.getByRole('button', { name: 'Add as wanted', exact: true }).click()
  await expect.poll(() => fixture.writes.length).toBe(1)
  expect(fixture.writes[0]).toMatchObject({ card_id: 'sample-1_en', dex_id: null, variant: 'Holo', condition: 'NM' })
})

const choices = ['4', '5', '6'].map(n => ({ card_id: `sample-${n}_en`, name: 'Sample Snorlax', number: n, set_name: 'Sample set', lang: 'en' }))
const groupWish = { ...cardWish, variant: null, condition: null, set_name: 'Sample set', lang: 'en', alternates: choices }

/** Four Pikachu printings and one card whose name only contains Pikachu. */
async function manyPrintings(page, extra = {}) {
  const cards = [1, 11, 12, 13].map(n => ({ id: `sample-${n}_en`, name: 'Sample Pikachu', number: String(n), set_ref: { name: 'Sample set' }, dex_ids: [25], lang: 'en', ...extra }))
  const longer = { ...cards[0], id: 'sample-14_en', name: 'Sample Pikachu VMAX', number: '14' }
  const data = [...cards, longer]
  await page.route(url => url.pathname === '/api/cards/search', route => route.fulfill({ json: { data, total_count: data.length } }))
}

/** Opens an empty slot's wish form on the card with this number. */
async function wishForCard(page, slot, number = '#11') {
  await page.locator(`[data-page="1"][data-slot="${slot}"]`).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Add a wish', exact: true }).click()
  await dialog.getByRole('searchbox').fill('sample pikachu')
  await dialog.locator('[data-wish-option]').filter({ hasText: number }).click()
  return dialog
}

test('any card of a Pokémon can leave out the special kinds', async ({ page }, testInfo) => {
  const fixture = await install(page, { wishes: [speciesWish] })
  await page.goto('/binders/11')
  const slot = page.locator('[data-page="1"][data-slot="4"]')
  await slot.click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: 'Change', exact: true }).click()
  await expect(dialog.getByRole('radio')).toHaveCount(2)
  await expect(dialog.getByRole('radio', { name: /^Any Charizard/ })).toBeChecked()
  await dialog.getByRole('radio', { name: /^Any normal Charizard/ }).check()
  await expect(dialog.locator('[data-wish-title]')).toHaveText('Any normal Charizard')
  await page.waitForTimeout(500)
  await page.screenshot({ path: testInfo.outputPath('group-normal.png') })
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => fixture.writes.length).toBe(1)
  expect(fixture.writes[0]).toMatchObject({ dex_id: 6, rule: 'normal' })
  await expect(slot).toHaveAttribute('aria-label', /Wanted: Any normal Charizard/)
})

test('a slot can wait for any of several cards', async ({ page }, testInfo) => {
  const fixture = await install(page)
  await manyPrintings(page)
  await page.goto('/binders/11')
  const dialog = await wishForCard(page, 4)
  await dialog.getByRole('radio', { name: /^Let me choose/ }).click()
  await expect(dialog.locator('[data-wish-option][aria-pressed="true"]')).toHaveCount(1)
  for (const text of ['VMAX', '#12', '#13']) await dialog.locator('[data-wish-option]').filter({ hasText: text }).click()
  await page.screenshot({ path: testInfo.outputPath('group-pick.png') })
  await dialog.getByRole('button', { name: 'Done (4 chosen)' }).click()
  await dialog.getByRole('button', { name: /Leave out Sample Pikachu · #13/ }).click()
  await page.screenshot({ path: testInfo.outputPath('group-form.png') })
  await expect(dialog.locator('[data-wish-title]')).toHaveText('Sample Pikachu (or 2 more)')
  await expect(dialog.getByText(/shows as one entry on your wishlist/)).toBeVisible()
  // Looking at another preset does not lose the list.
  await dialog.getByRole('radio', { name: /^Only this card/ }).check()
  await expect(dialog.locator('[data-wish-choice]')).toHaveCount(0)
  await dialog.getByRole('radio', { name: /^Let me choose/ }).check()
  await expect(dialog.locator('[data-wish-choice]')).toHaveCount(3)
  await dialog.getByRole('button', { name: 'Add as wanted', exact: true }).click()
  await expect.poll(() => fixture.writes.length).toBe(1)
  expect(fixture.writes[0]).toEqual({ page: 1, slot: 4, card_id: 'sample-11_en', dex_id: null, alternate_card_ids: ['sample-14_en', 'sample-12_en'], variant: null, condition: null, expected_revision: 'r1' })
  await expect(page.locator('[data-page="1"][data-slot="4"]')).toHaveAttribute('aria-label', /any of 3/)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('presets widen a card to its name, its set or its Pokémon', async ({ page }, testInfo) => {
  const fixture = await install(page)
  await manyPrintings(page)
  await page.goto('/binders/11')
  const cases = [
    [3, /^Any card named Sample Pikachu/, { card_id: 'sample-11_en', dex_id: null, rule: 'name' }, 'Sample Pikachu (any printing)'],
    [4, /^Any Pikachu from Sample set/, { card_id: 'sample-11_en', dex_id: null, rule: 'set' }, 'Any Pikachu from Sample set'],
    [6, /^Any special Pikachu/, { card_id: null, dex_id: 25, rule: 'special' }, 'Any special Pikachu'],
    [7, /^Any Pikachu Includes/, { card_id: null, dex_id: 25 }, 'Any Pikachu'],
  ]
  for (const [slot, name, saved, title] of cases) {
    const dialog = await wishForCard(page, slot)
    if (slot === 3) {
      await expect(dialog.getByRole('radio', { name: /^Only this card/ })).toBeChecked()
      await expect(dialog.getByRole('radio')).toHaveCount(5)
      // Saving never needs a scroll past the presets.
      await expect(dialog.getByRole('button', { name: 'Add as wanted', exact: true })).toBeInViewport({ ratio: 1 })
      await page.waitForTimeout(500)
      await page.screenshot({ path: testInfo.outputPath('group-offer.png') })
    }
    const more = dialog.getByRole('button', { name: 'More options', exact: true })
    if (await more.count()) await more.click()
    await dialog.getByRole('radio', { name }).check()
    if (slot === 4) await page.screenshot({ path: testInfo.outputPath('group-more.png') })
    await expect(dialog.locator('[data-wish-title]')).toHaveText(title)
    await dialog.getByRole('button', { name: 'Add as wanted', exact: true }).click()
    await expect(dialog).toBeHidden()
    const { expected_revision, variant, condition, ...body } = fixture.writes.at(-1)
    expect(body).toEqual({ page: 1, slot, ...saved })
  }
  await page.waitForTimeout(500)
  await page.screenshot({ path: testInfo.outputPath('group-rules.png') })
  // Reopening a saved rule shows that rule, not the last one used.
  await page.locator('[data-page="1"][data-slot="4"]').click()
  await page.getByRole('dialog').getByRole('button', { name: 'Change', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('radio', { name: /^Any Pikachu from/ })).toBeChecked()
})

test('the next slot starts on the last preset, unless the card cannot use it', async ({ page }) => {
  const fixture = await install(page)
  await manyPrintings(page)
  await page.goto('/binders/11')
  let dialog = await wishForCard(page, 3)
  await dialog.getByRole('radio', { name: /^Any normal Pikachu/ }).check()
  await dialog.getByRole('button', { name: 'Add as wanted', exact: true }).click()
  await expect(dialog).toBeHidden()
  dialog = await wishForCard(page, 4)
  await expect(dialog.getByRole('radio', { name: /^Any normal Pikachu/ })).toBeChecked()
  await dialog.getByRole('button', { name: 'Close' }).click()
  // A Trainer has no Pokémon, so only its own card and name are offered.
  await manyPrintings(page, { dex_ids: [], supertype: 'Trainer' })
  await page.reload()
  dialog = await wishForCard(page, 4)
  await expect(dialog.getByRole('radio', { name: /^Only this card/ })).toBeChecked()
  await expect(dialog.getByRole('radio')).toHaveCount(3)
  await expect(dialog.getByRole('button', { name: 'More options' })).toHaveCount(0)
  expect(fixture.writes).toHaveLength(1)
})

test('a slot waiting for several cards shows them and can go back to one', async ({ page }, testInfo) => {
  const fixture = await install(page, { free: 1, wishes: [groupWish] })
  await page.goto('/binders/11')
  const slot = page.locator('[data-page="1"][data-slot="1"]')
  await expect(slot).toHaveAttribute('aria-label', /Wanted: Sample Snorlax \(any of 4\) · Any finish · Any condition · Owned/)
  await expect(page.locator('.binder-wish-count')).toHaveText('4')
  await page.waitForTimeout(500)
  await page.screenshot({ path: testInfo.outputPath('group-page.png') })
  await slot.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.locator('[data-wish-choice]')).toHaveCount(4)
  await expect(dialog.locator('[data-fill-option]')).toHaveCount(1)
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('group-match.png') })
  await dialog.getByRole('button', { name: 'Change', exact: true }).click()
  for (let left = 3; left > 0; left--) await dialog.getByRole('button', { name: /^Leave out/ }).first().click()
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => fixture.writes.length).toBe(1)
  expect(fixture.writes[0]).toMatchObject({ card_id: 'sample-6_en' })
  expect(fixture.writes[0]).not.toHaveProperty('alternate_card_ids')
})

test('the wishlist page shows a choice of cards once', async ({ page }, testInfo) => {
  await install(page, { wishes: [groupWish] })
  await page.goto('/wishlist')
  const section = page.getByRole('list', { name: 'Wishlist' })
  await expect(section.getByRole('listitem')).toHaveCount(1)
  await expect(section).toContainText('Sample Snorlax (any of 4)')
  await page.screenshot({ path: testInfo.outputPath('group-list.png') })
})

test('getting any card of a choice clears the version that was listed', async ({ page }) => {
  const fixture = await install(page, { free: 1, wishes: [groupWish] })
  const removed = await listOnWishlist(page, 'sample-5_en', 'Sample Snorlax')
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="1"]').click()
  await page.getByRole('dialog').locator('[data-fill-option]').click()
  await page.getByRole('button', { name: 'Take it off my wishlist', exact: true }).click()
  await expect.poll(() => removed).toEqual(['/api/wishlist/91'])
  expect(fixture.writes[0]).toMatchObject({ collection_item_id: 23 })
})

test('a wanted slot offers the owned copy that fits', async ({ page }, testInfo) => {
  const fixture = await install(page, { free: 1, wishes: [speciesWish, cardWish] })
  await page.goto('/binders/11')
  const slot = page.locator('[data-page="1"][data-slot="1"]')
  await expect(slot).toHaveAttribute('aria-label', /Wanted: Sample Snorlax · #143 · Normal · LP or better · Owned/)
  await page.screenshot({ path: testInfo.outputPath('wish-page.png') })
  await slot.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('You already own cards that fit')).toBeVisible()
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('wish-match.png') })
  await dialog.locator('[data-fill-option]').click()
  await expect(slot).toHaveAttribute('aria-label', /Slot 1 · Sample Snorlax/)
  expect(fixture.writes[0]).toMatchObject({ collection_item_id: 23, page: 1, slot: 1 })
  // The slot still waiting is not offered as free space.
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  await page.getByRole('button', { name: 'Next empty slot', exact: true }).filter({ visible: true }).click()
  await expect(page.locator('[data-page="1"][data-slot="3"]')).toBeFocused()
})

test('a wanted card shows its details and opens full size', async ({ page }, testInfo) => {
  const wish = { ...cardWish, matches: [], set_name: 'Sample set', rarity: 'Rare', release_date: '2014-05-23', price_trend: 3.5, images_small: '/sample.png' }
  await install(page, { wishes: [wish, speciesWish] })
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="1"]').click()
  const details = page.locator('[data-wanted-card]')
  for (const text of ['Sample set · #143', 'Rare', '2014-05-23', '3.50', 'Normal', 'LP or better']) await expect(details).toContainText(text)
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('wanted-card.png') })
  const enlarge = details.getByRole('button', { name: 'Zoom image — Sample Snorlax' })
  await enlarge.click()
  await expect(page.getByTestId('image-zoom-surface')).toBeVisible()
  // Escape closes only the picture, not the dialog behind it.
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('image-zoom-surface')).toHaveCount(0)
  await expect(details).toBeVisible()
  await page.keyboard.press('Escape')
  await page.locator('[data-page="1"][data-slot="4"]').click()
  await expect(details).toContainText('Any Charizard')
  await expect(details).not.toContainText('Rarity')
  await expect(details.getByRole('button', { name: /Zoom image/ })).toHaveCount(0)
})

test('Escape right after the enlarged picture closes still closes the dialog behind it', async ({ page }) => {
  await install(page, { wishes: [{ ...cardWish, matches: [], images_small: '/sample.png' }] })
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="1"]').click()
  const details = page.locator('[data-wanted-card]')
  await details.getByRole('button', { name: 'Zoom image — Sample Snorlax' }).click()
  await expect(page.getByRole('dialog', { name: 'Zoom image — Sample Snorlax' })).toBeFocused()
  // Press again the moment the picture leaves the page, before another frame.
  await page.evaluate(() => {
    const escape = () => document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    new MutationObserver((_, observer) => {
      if (document.querySelector('[data-testid="image-zoom-surface"]')) return
      observer.disconnect()
      escape()
    }).observe(document.body, { childList: true, subtree: true })
    escape()
  })
  await expect(details).toHaveCount(0)
  await expect(page.locator('[data-page="1"][data-slot="1"]')).toBeFocused()
})

test('a wanted slot can be changed or cleared', async ({ page }) => {
  const fixture = await install(page, { wishes: [speciesWish] })
  await page.goto('/binders/11')
  await page.locator('[data-page="1"][data-slot="4"]').click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('You have no free copy that fits yet.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Change', exact: true }).click()
  await dialog.getByText('Any finish · Any condition').click()
  await dialog.getByLabel('Condition').selectOption('NM')
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => fixture.writes.length).toBe(1)
  expect(fixture.writes[0]).toMatchObject({ dex_id: 6, condition: 'NM' })
  await page.locator('[data-page="1"][data-slot="4"]').click()
  await dialog.getByRole('button', { name: 'Stop wanting', exact: true }).click()
  await expect(page.locator('[data-page="1"][data-slot="4"]')).toHaveAttribute('aria-label', /Empty slot/)
})

test('a layout change names the wanted cards it clears', async ({ page }, testInfo) => {
  const fixture = await install(page, { wishes: [{ ...speciesWish, page: 2 }] })
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Layout settings' }).click()
  const settings = page.getByRole('dialog', { name: 'Layout settings' })
  await settings.getByLabel('Number of pages').fill('1')
  await settings.getByRole('button', { name: 'Preview changes' }).click()
  await expect(settings).toContainText('Wanted cards that will be cleared: 1')
  await expect(settings).toContainText('Any Charizard · Page 2 · Slot 4')
  await settings.locator('form').evaluate(e => e.requestSubmit())
  await expect.poll(() => fixture.writes.length).toBe(1)
  expect(fixture.writes[0].confirmed_wish_ids).toEqual(['wish-a'])
})

test('visitors see wanted slots without any owned detail', async ({ page }) => {
  await install(page, { free: 1, wishes: [cardWish] })
  await page.goto('/u/example/binder/11')
  await expect(page.locator('.binder-pocket-wanted')).toHaveCount(1)
  await expect(page.getByText('Page 1 · Slot 1 · Wanted: Sample Snorlax · #143 · Normal · LP or better')).toBeAttached()
  await expect(page.locator('.binder-wish-badge-owned')).toHaveCount(0)
  await expect(page.locator('.binder-pocket-wanted button')).toHaveCount(0)
})

test('the wishlist page links to each wanted slot', async ({ page }, testInfo) => {
  await install(page, { free: 1, wishes: [speciesWish, cardWish] })
  await page.goto('/wishlist')
  const section = page.getByRole('list', { name: 'Wishlist' })
  await expect(section.getByRole('link', { name: /Sample Snorlax/ })).toContainText('1 owned that fit')
  await page.screenshot({ path: testInfo.outputPath('wish-list.png') })
  await section.getByRole('link', { name: /Any Charizard/ }).click()
  await expect(page.locator('.binder-pocket-highlight.binder-pocket-wanted')).toHaveCount(1)
})

async function installWishlist(page, wishes = [], open = []) {
  const fixture = await install(page, { free: 1, wishes })
  // After the general mock, which would otherwise answer for these routes.
  const saved = await openWishes(page, open)
  const calls = []
  let items = [{ id: 91, card_id: 'sample-9_en', quantity: 1, price_alert_above: null, price_alert_below: null, created_at: '2026-09-14T12:00:00', card: { id: 'sample-9_en', name: 'Strange Sample Timepiece', number: '128', lang: 'en', rarity: 'Uncommon', supertype: 'Trainer' } }]
  await page.route(url => url.pathname.startsWith('/api/wishlist/') && !/(binder-wishes|open)/.test(url.pathname), route => {
    const request = route.request()
    if (request.method() === 'POST') {
      const body = request.postDataJSON(); calls.push(['wish', body.card_id, body.quantity])
      items = [...items, { ...items[0], id: 92, card_id: body.card_id, card: { ...items[0].card, id: body.card_id, name: 'Sample Pikachu' } }]
    }
    if (request.method() === 'DELETE') { calls.push(['remove', new URL(request.url()).pathname]); items = items.filter(i => i.id !== 91) }
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(request.method() === 'GET' ? items : {}) })
  })
  await page.route(url => url.pathname === '/api/collection/', route => {
    if (route.request().method() !== 'POST') return route.fallback()
    const { card_id, variant } = route.request().postDataJSON()
    calls.push(['own', card_id, variant])
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 23, card_id, variant }) })
  })
  await page.goto('/wishlist')
  calls.writes = fixture.writes
  calls.saved = saved
  return calls
}

/** Serves wishes that are not tied to a slot, and records what is saved. */
async function openWishes(page, wishes = []) {
  const writes = []
  let rows = structuredClone(wishes)
  await page.route(url => url.pathname.startsWith('/api/wishlist/open'), route => {
    const request = route.request()
    const id = new URL(request.url()).pathname.split('/')[4]
    if (request.method() === 'GET') return route.fulfill({ json: rows })
    const body = request.method() === 'DELETE' ? null : request.postDataJSON()
    writes.push([request.method(), id || null, body])
    if (request.method() !== 'POST') rows = rows.filter(row => row.id !== id)
    if (body) rows.push({ ...body, id: id || 'open-new', name: body.dex_id === 6 ? 'Charizard' : 'Pikachu', matches: [], match_count: 0, created_at: '2026-10-01T00:00:00' })
    return route.fulfill({ json: { id: id || 'open-new' } })
  })
  return writes
}
const anyCharizard = { id: 'open-1', card_id: null, dex_id: 6, rule: 'normal', variant: null, condition: null, name: 'Charizard', created_at: '2026-09-20T00:00:00', match_count: 1, matches: [{ collection_item_id: 23 }] }

test('the wishlist adds exact cards and wider wishes with the same presets', async ({ page }, testInfo) => {
  const calls = await installWishlist(page)
  const { saved } = calls
  const add = async option => {
    await page.getByRole('button', { name: 'Add a wish', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: 'Add a wish' })
    await dialog.getByRole('searchbox').fill('pikachu')
    await dialog.locator('[data-wish-option]').filter({ hasText: option }).click()
    return dialog
  }
  let dialog = await add('Any Pikachu')
  await dialog.getByRole('radio', { name: /^Any normal Pikachu/ }).check()
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('wish-add.png') })
  await dialog.getByRole('button', { name: 'Add to wishlist', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(saved).toEqual([['POST', null, { card_id: null, dex_id: 25, variant: null, condition: null, rule: 'normal' }]])
  await expect(page.locator('[data-wishlist-entry="open"]')).toContainText('Any normal Pikachu')

  dialog = await add('Sample Pikachu')
  await dialog.getByRole('radio', { name: /^Only this card/ }).check()
  // An exact wishlist card has no finish or condition to set.
  await expect(dialog.getByText('Any finish · Any condition')).toHaveCount(0)
  await dialog.getByRole('button', { name: 'Add to wishlist', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect([...calls]).toEqual([['wish', 'sample-1_en', 1]])
  // Already listed: the same card cannot be added twice, a wider wish still can.
  dialog = await add('Sample Pikachu')
  await expect(dialog.getByText('On your wishlist').last()).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Add to wishlist', exact: true })).toBeDisabled()
  await dialog.getByRole('radio', { name: /^Any card named/ }).check()
  await expect(dialog.getByRole('button', { name: 'Add to wishlist', exact: true })).toBeEnabled()
})

test('the wishlist is one list with filters and a remembered layout', async ({ page }, testInfo) => {
  await installWishlist(page, [timepieceWish, { ...cardWish, page: 2 }, { ...speciesWish, page: 1, slot: 6 }], [anyCharizard])
  const entries = page.locator('[data-wishlist-entry]')
  await expect(entries).toHaveCount(4)
  await expect(page.getByRole('button', { name: 'Pictures' })).toHaveAttribute('aria-pressed', 'true')
  await page.waitForTimeout(300)
  await page.screenshot({ path: testInfo.outputPath('list-pictures.png'), fullPage: true })
  await page.getByRole('button', { name: 'In binders 3' }).click()
  await expect(entries).toHaveCount(3)
  await page.getByRole('button', { name: 'Not in a binder 1' }).click()
  await expect(entries).toHaveCount(1)
  await page.getByRole('button', { name: 'All 4' }).click()
  await page.getByLabel('Find in your wishlist').fill('snorlax')
  await expect(entries).toHaveCount(1)
  await page.getByLabel('Find in your wishlist').fill('')
  await page.getByRole('button', { name: 'Rows' }).click()
  await page.waitForTimeout(300)
  await page.screenshot({ path: testInfo.outputPath('list-rows.png'), fullPage: true })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Rows' })).toHaveAttribute('aria-pressed', 'true')
  await expect(entries).toHaveCount(4)
})

test('a wider wish can be changed, removed and settled by a new card', async ({ page }, testInfo) => {
  const calls = await installWishlist(page, [], [anyCharizard])
  const { saved } = calls
  const entry = page.locator('[data-wishlist-entry="open"]')
  await entry.getByRole('button', { name: /Any normal Charizard/ }).click()
  let dialog = page.getByRole('dialog', { name: 'Wanted card' })
  await dialog.getByRole('radio', { name: /^Any Charizard/ }).check()
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(entry).toContainText('Any Charizard')
  expect(saved).toEqual([['PUT', 'open-1', { card_id: null, dex_id: 6, variant: null, condition: null }]])

  await page.route('**/api/wishlist/open', route => route.fulfill({ json: [anyCharizard] }))
  await entry.getByRole('button', { name: 'Got it', exact: true }).click()
  dialog = page.getByRole('dialog', { name: /Got it: Any/ })
  await expect(dialog.getByRole('searchbox')).toHaveValue('Charizard')
  await dialog.locator('[data-wish-option]').first().click()
  await page.getByRole('dialog').getByRole('button', { name: 'Add to Collection', exact: true }).click()
  dialog = page.getByRole('dialog', { name: 'Take it off your wishlist?' })
  await expect(dialog.getByRole('checkbox')).toBeChecked()
  await expect(dialog).toContainText('Any normal Charizard')
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('open-got.png') })
  await dialog.getByRole('button', { name: 'Save', exact: true }).click()
  await expect.poll(() => saved.at(-1)).toEqual(['DELETE', 'open-1', null])
  expect(calls[0][0]).toBe('own')
})

test('removing a slot entry from the wishlist frees that slot', async ({ page }) => {
  const fixture = await install(page, { wishes: [speciesWish] })
  await page.goto('/wishlist')
  await page.locator('[data-wishlist-entry="slot"]').getByRole('button', { name: 'Remove', exact: true }).click()
  const ask = page.getByRole('dialog', { name: 'Remove from wishlist?' })
  await expect(ask).toContainText('The binder slot stops waiting for this card.')
  await ask.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(page.locator('[data-wishlist-entry]')).toHaveCount(0)
  expect(fixture.writes).toEqual([{ page: 1, slot: 4, expected_revision: 'r1' }])
})

const got = async page => {
  await page.getByRole('button', { name: 'Got it', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Add to Collection', exact: true }).click()
}

test('Got it without a binder slot offers to clear the wish', async ({ page }, testInfo) => {
  const calls = await installWishlist(page)
  await expect(page.getByRole('button', { name: 'Got it', exact: true })).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('wish-gotit.png') })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await got(page)
  const ask = page.getByRole('dialog', { name: 'Take it off your wishlist?' })
  await expect(ask).toContainText('Strange Sample Timepiece is now in your collection.')
  await expect(ask.getByRole('radio')).toHaveCount(0)
  await ask.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(ask).toHaveCount(0)
  expect([...calls]).toEqual([['own', 'sample-9_en', 'Normal'], ['remove', '/api/wishlist/91']])
})

const timepieceWish = { id: 'wish-t', page: 1, slot: 4, card_id: 'sample-9_en', dex_id: null, variant: 'Reverse Holo', condition: null, name: 'Strange Sample Timepiece', matches: [{ binder_card_id: null, collection_item_id: 23 }] }

test('Got it puts the card in the slot that wants it', async ({ page }, testInfo) => {
  const calls = await installWishlist(page, [timepieceWish])
  // The card and the slot waiting for it are one entry.
  await expect(page.locator('[data-wishlist-entry]')).toHaveCount(1)
  await expect(page.getByRole('link', { name: /Page 1 · Slot 4/ })).toBeVisible()
  await got(page)
  const ask = page.getByRole('dialog', { name: 'Put it in your binder?' })
  await expect(ask.getByRole('radio', { name: /Page 1 · Slot 4/ })).toBeChecked()
  await expect(ask.getByRole('checkbox', { name: 'Take it off my wishlist' })).toBeChecked()
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('wish-place.png') })
  await ask.getByRole('button', { name: 'Put in binder', exact: true }).click()
  await expect(ask).toHaveCount(0)
  // The finish the slot asked for is chosen for the new copy.
  expect([...calls]).toEqual([['own', 'sample-9_en', 'Reverse Holo'], ['remove', '/api/wishlist/91']])
  expect(calls.writes).toEqual([{ collection_item_id: 23, page: 1, slot: 4, expected_revision: 'r1' }])
  await expect(page.locator('[data-wishlist-entry]')).toHaveCount(0)
})

test('a different version is offered to the slot but not chosen, and Not now changes nothing', async ({ page }, testInfo) => {
  const calls = await installWishlist(page, [{ ...timepieceWish, matches: [] }])
  await got(page)
  const ask = page.getByRole('dialog', { name: 'Put it in your binder?' })
  await expect(ask).toContainText('Different version. This slot wants: Reverse Holo · Any condition')
  await expect(ask.getByRole('radio', { name: 'Don’t put it in a binder' })).toBeChecked()
  await expect(ask.getByRole('checkbox')).not.toBeChecked()
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('wish-other.png') })
  await ask.getByRole('button', { name: 'Not now', exact: true }).click()
  await expect(ask).toHaveCount(0)
  expect(calls).toHaveLength(1)
  expect(calls.writes).toEqual([])
})

test('a slot filled meanwhile is refused and the wish is kept', async ({ page }) => {
  const calls = await installWishlist(page, [timepieceWish])
  await got(page)
  const ask = page.getByRole('dialog', { name: 'Put it in your binder?' })
  await expect(ask).toBeVisible()
  await page.route('**/api/binders/11/layout', route => route.fulfill({ json: { revision: 'r9', wishes: [] } }))
  await ask.getByRole('button', { name: 'Put in binder', exact: true }).click()
  await expect(ask.getByRole('alert')).toContainText('That slot has changed.')
  expect(calls).toHaveLength(1)
  expect(calls.writes).toEqual([])
})

const wishFor = (id, slot, extra = {}) => ({ id, page: 1, slot, card_id: 'spare-1_en', dex_id: null, variant: null, condition: null, name: 'Spare', matches: [], ...extra })

/** Overrides the wishlist with one card and records its removal. */
async function listOnWishlist(page, card_id, name, quantity = 1) {
  const removed = []
  await page.route(url => url.pathname.startsWith('/api/wishlist/') && !/(binder-wishes|open)/.test(url.pathname), route => {
    if (route.request().method() === 'DELETE') { removed.push(new URL(route.request().url()).pathname); return route.fulfill({ json: {} }) }
    return route.fulfill({ json: removed.length ? [] : [{ id: 91, card_id, quantity, card: { id: card_id, name, lang: 'en' } }] })
  })
  return removed
}

test('removing a card from the wishlist can also free the slot waiting for it', async ({ page }, testInfo) => {
  const calls = await installWishlist(page, [timepieceWish])
  // The card and the slot waiting for it are one entry.
  await expect(page.locator('[data-wishlist-entry]')).toHaveCount(1)
  await expect(page.getByRole('link', { name: /Page 1 · Slot 4/ })).toBeVisible()
  await page.getByRole('button', { name: 'Remove', exact: true }).click()
  const ask = page.getByRole('dialog', { name: 'Remove from wishlist?' })
  await expect(ask.getByRole('checkbox', { name: /Also stop wanting it in Sample physical binder \(Page 1 · Slot 4\)/ })).toBeChecked()
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('flow-remove.png') })
  await ask.getByRole('button', { name: 'Remove', exact: true }).click()
  await expect.poll(() => [...calls]).toEqual([['remove', '/api/wishlist/91']])
  expect(calls.writes).toEqual([{ page: 1, slot: 4, expected_revision: 'r1' }])
  await expect(page.locator('[data-wishlist-entry]')).toHaveCount(0)
})

/** Three cards, the first also wanted by a slot, and a slot-only wish. */
async function installSelectable(page, failing = []) {
  const { writes } = await install(page, { wishes: [{ ...timepieceWish, slot: 1 }, speciesWish] })
  const removed = []
  const items = [[91, 'sample-9_en', 'Strange Sample Timepiece'], [92, 'spare-1_en', 'Spare'], [93, 'spare-2_en', 'Another']]
  await page.route(url => url.pathname.startsWith('/api/wishlist/') && !/(binder-wishes|open)/.test(url.pathname), route => {
    if (route.request().method() !== 'DELETE') return route.fulfill({ json: items.filter(([id]) => !removed.includes(id)).map(([id, card_id, name]) => ({ id, card_id, quantity: 1, card: { id: card_id, name, lang: 'en' } })) })
    const id = Number(new URL(route.request().url()).pathname.split('/').pop())
    if (failing.includes(id)) return route.fulfill({ status: 500, json: { detail: 'No' } })
    removed.push(id)
    return route.fulfill({ json: {} })
  })
  await page.goto('/wishlist')
  await expect(page.locator('[data-wishlist-entry]')).toHaveCount(4)
  await page.getByRole('button', { name: 'Select cards', exact: true }).click()
  return { removed, writes }
}

for (const clear of [false, true]) test(`selected wishlist entries are removed together and binders ${clear ? 'can be cleared too' : 'are left alone'}`, async ({ page }, testInfo) => {
  const { removed, writes } = await installSelectable(page)
  const entries = page.locator('[data-wishlist-entry]')
  const remove = page.getByRole('button', { name: 'Remove selected', exact: true })
  await expect(remove).toBeDisabled()
  await page.getByRole('button', { name: 'Select visible', exact: true }).click()
  await expect(entries.locator('[aria-pressed="true"]')).toHaveCount(4)
  await entries.filter({ hasText: 'Another' }).getByRole('button').click()
  await expect(page.getByText('3 selected')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('wishlist-select.png') })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await remove.click()
  const ask = page.getByRole('dialog', { name: 'Remove from wishlist?' })
  await expect(ask).toContainText('Wanted in a binder2')
  const option = ask.getByRole('checkbox', { name: 'Also stop wanting them in binders' })
  await expect(option).not.toBeChecked()
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('wishlist-select-confirm.png') })
  if (clear) await option.check()
  await ask.getByRole('button', { name: 'Remove selected', exact: true }).click()
  // Kept slots still list what they wait for.
  await expect(entries).toHaveCount(clear ? 1 : 3)
  expect([...removed].sort()).toEqual([91, 92])
  expect(writes.map(write => write.slot).sort()).toEqual(clear ? [1, 4] : [])
  await expect(page.getByRole('button', { name: 'Select cards', exact: true })).toBeVisible()
})

test('entries hidden by a filter are not removed, and a failed one stays selected', async ({ page }) => {
  const { removed } = await installSelectable(page, [93])
  await page.getByRole('button', { name: 'Select visible', exact: true }).click()
  await page.getByRole('group', { name: 'Which entries to show' }).getByRole('button', { name: /Not in a binder/ }).click()
  await expect(page.getByText('2 selected')).toBeVisible()
  await page.getByRole('button', { name: 'Remove selected', exact: true }).click()
  const ask = page.getByRole('dialog', { name: 'Remove from wishlist?' })
  await expect(ask.getByRole('checkbox')).toHaveCount(0)
  await ask.getByRole('button', { name: 'Remove selected', exact: true }).click()
  await expect(page.getByText('1 of 2 entries could not be removed. Try again.')).toBeVisible()
  expect(removed).toEqual([92])
  await expect(page.getByText('1 selected')).toBeVisible()
})

for (const both of [true, false]) test(`Stop wanting ${both ? 'clears' : 'can keep'} the wishlist entry`, async ({ page }, testInfo) => {
  const { writes } = await install(page, { wishes: [wishFor('wish-s', 4)] })
  const removed = await listOnWishlist(page, 'spare-1_en', 'Spare')
  await page.goto('/binders/11?view=pages&page=1')
  await page.getByRole('button', { name: /Page 1 · Slot 4 · Wanted/ }).click()
  await page.getByRole('button', { name: 'Stop wanting', exact: true }).click()
  const ask = page.getByRole('dialog', { name: 'Stop wanting this card?' })
  await expect(ask).toBeVisible()
  await page.waitForTimeout(400)
  if (both) await page.screenshot({ path: testInfo.outputPath('flow-stop.png') })
  if (!both) await ask.getByRole('checkbox').uncheck()
  await ask.getByRole('button', { name: 'Stop wanting', exact: true }).click()
  await expect(page.getByText(both ? 'No longer wanted, and off your wishlist.' : 'This slot no longer wants a card.')).toBeVisible()
  expect(writes).toHaveLength(1)
  expect(removed).toEqual(both ? ['/api/wishlist/91'] : [])
})

test('filling a wanted slot offers to clear the wishlist entry', async ({ page }, testInfo) => {
  const fixture = await install(page, { wishes: [wishFor('wish-s', 4)] })
  const entry = fixture.state().entries.find(e => e.unplaced_quantity > 0)
  const removed = await listOnWishlist(page, entry.card_id, entry.name)
  await page.goto('/binders/11?view=pages&page=1')
  await page.getByRole('button', { name: /Page 1 · Slot 4 · Wanted/ }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByRole('button', { name: /Cards you own/ }).click()
  await dialog.getByRole('button', { name: new RegExp(entry.name) }).first().click()
  const clear = page.getByRole('button', { name: 'Take it off my wishlist', exact: true })
  await expect(clear).toBeVisible()
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('flow-filled.png') })
  await clear.click()
  await expect(page.getByText('Removed from wishlist')).toBeVisible()
  expect(removed).toEqual(['/api/wishlist/91'])
})

/** The trades page with one owned card, which is in a binder slot. */
async function installTrades(page, wishes, received) {
  const fixture = await install(page, { wishes })
  const saves = []
  await page.route(url => url.pathname === '/api/trades/', route => {
    if (route.request().method() !== 'POST') return route.fulfill({ json: [] })
    const token = new URL(route.request().url()).searchParams.get('release_binder_copies')
    saves.push(token)
    if (token !== 'tok') return route.fulfill({ status: 409, json: { detail: { code: 'trade_binder_copies', message: 'In binders', release_token: 'tok', count: 1, locations: [{ name: 'Sample Pikachu', binder_name: 'Sample physical binder', page: 1, slot: 1 }] } } })
    return route.fulfill({ json: { id: 5, items: received } })
  })
  await page.goto('/trades')
  await page.getByRole('button', { name: 'Add', exact: true }).first().click()
  return { ...fixture, saves }
}
const saveTrade = async page => { await page.locator('#trade-finalize').getByRole('button', { name: /Save/ }).click() }

test('a trade names the binder slot and asks before taking the card out', async ({ page }, testInfo) => {
  const { saves } = await installTrades(page, [], [])
  await saveTrade(page)
  const ask = page.getByRole('dialog', { name: 'Take cards out of your binders?' })
  await expect(ask).toContainText('Sample Pikachu · Sample physical binderPage 1 · Slot 1')
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('flow-trade.png') })
  await ask.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(ask).toHaveCount(0)
  // Declining keeps the draft and saves nothing.
  expect(saves).toEqual([null])
  await saveTrade(page)
  await ask.getByRole('button', { name: 'Take out and save trade', exact: true }).click()
  await expect.poll(() => saves).toEqual([null, null, 'tok'])
  await expect(page.getByRole('dialog')).toHaveCount(0)
})

test('several received cards give one summary of the slots that want them', async ({ page }, testInfo) => {
  const match = (...ids) => ({ matches: ids.map(collection_item_id => ({ binder_card_id: null, collection_item_id })) })
  const wishes = [
    wishFor('wish-any', 3, { card_id: null, dex_id: 6, name: 'Charizard', ...match(31, 32) }),
    wishFor('wish-exact', 4, { card_id: 'got-1_en', name: 'Charizard VMAX', ...match(31) }),
    wishFor('wish-more', 5, { card_id: null, dex_id: 6, name: 'Charizard', ...match(31, 32) }),
  ]
  const received = [31, 32].map((id, index) => ({ id: 100 + id, direction: 'incoming', created_collection_item_id: id, card_id: `got-${index + 1}_en`, card_name: index ? 'Dark Charizard' : 'Charizard VMAX', quantity: 1 }))
  const { saves, writes } = await installTrades(page, wishes, received)
  const removed = await listOnWishlist(page, 'got-1_en', 'Charizard VMAX')
  await saveTrade(page)
  await page.getByRole('dialog').getByRole('button', { name: 'Take out and save trade', exact: true }).click()
  await expect.poll(() => saves).toHaveLength(2)
  const ask = page.getByRole('dialog', { name: 'You got cards you wanted' })
  await expect(ask).toContainText('2 of your new cards are wanted.')
  await expect(ask.getByRole('checkbox', { name: /Charizard VMAX.*Slot 4/ })).toBeChecked()
  await expect(ask.getByRole('checkbox', { name: /Dark Charizard.*Slot 3.*Any Charizard/ })).toBeChecked()
  // Two copies cannot fill three slots.
  await expect(ask.getByRole('checkbox', { name: /Slot 5.*no copy left/ })).toBeDisabled()
  await page.waitForTimeout(400)
  await page.screenshot({ path: testInfo.outputPath('flow-many.png') })
  await ask.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(ask).toHaveCount(0)
  expect(writes.map(w => [w.collection_item_id, w.slot, w.expected_revision])).toEqual([[31, 4, 'r1'], [32, 3, 'r2']])
  expect(removed).toEqual(['/api/wishlist/91'])
})

test('a held holo copy never intercepts the drop under the pointer', async ({ page, isMobile }) => {
  test.skip(isMobile, 'touch drags by the grip, not HTML5 drag and drop')
  await install(page)
  // The holo frame opts back into pointer events, which used to leak into the ghost.
  await page.goto('/binders/11')
  await page.getByRole('button', { name: 'Arrange', exact: true }).click()
  const source = page.locator('[data-page="1"][data-slot="2"]')
  await source.dispatchEvent('dragstart', { dataTransfer: await page.evaluateHandle(() => new DataTransfer()) })
  const ghost = page.locator('.binder-drag-ghost')
  await expect(ghost).toBeVisible()
  // Stand in for the effect layer's rule, which only loads with a holo profile.
  await ghost.evaluate(node => {
    node.querySelector('.unified-card-frame').style.pointerEvents = 'auto'
  })
  const hit = await ghost.evaluate(node => {
    const box = node.getBoundingClientRect()
    return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
  })
  expect(hit).toBe(false)
})
