import { describe, expect, it } from 'vitest'
import { filterWishlist, sortWishlist, wishlistEntries } from './wishlistEntries'

const item = (id, name, extra = {}) => ({ id, card_id: `c-${id}`, created_at: `2026-01-0${id}`, card: { id: `c-${id}`, name, rarity: 'Rare', set_ref: { id: 'one', name: 'Set One' }, price_trend: id }, ...extra })
const exactSlot = { id: 's1', card_id: 'c-1', dex_id: null, name: 'Snorlax', page: 1, slot: 1, binder_id: 1 }
const wideSlot = { ...exactSlot, id: 's2', rule: 'name' }
const open = { id: 'o1', dex_id: 6, name: 'Charizard', rule: 'normal', created_at: '2026-01-05' }
const titleOf = entry => entry.item?.card.name || entry.wish.name
const keys = entries => entries.map(entry => entry.key)
const filter = options => keys(filterWishlist(wishlistEntries([item(1, 'Snorlax'), item(2, 'Pikachu')], [exactSlot, wideSlot], [open]), { priceField: 'price_trend', titleOf, ...options }))

describe('wishlistEntries', () => {
  it('lists a card once when a slot waits for exactly that card', () => {
    const entries = wishlistEntries([item(1, 'Snorlax')], [exactSlot, wideSlot], [open])
    expect(keys(entries)).toEqual(['card-1', 'open-o1', 'slot-s2'])
    expect(entries[0].slots).toEqual([exactSlot])
  })

  it('keeps an exact slot whose card is not on the wishlist', () => {
    expect(keys(wishlistEntries([], [exactSlot], undefined))).toEqual(['slot-s1'])
  })

  it('filters by place, text and exact-card details', () => {
    expect(filter({ where: 'binder' })).toEqual(['card-1', 'slot-s2'])
    expect(filter({ where: 'other' })).toEqual(['card-2', 'open-o1'])
    expect(filter({ search: 'char' })).toEqual(['open-o1'])
    expect(filter({ search: 'set one' })).toEqual(['card-1', 'card-2'])
    expect(filter({ rarity: 'Rare' })).toEqual(['card-1', 'card-2'])
    expect(filter({ minPrice: '2' })).toEqual(['card-2'])
    // Prices are stored in EUR; the range is typed in the shown currency.
    const convertDisplayToEur = amount => Number(amount) / 10
    expect(filter({ minPrice: '15', convertDisplayToEur })).toEqual(['card-2'])
    expect(filter({ maxPrice: '15', convertDisplayToEur })).toEqual(['card-1'])
  })

  it('sorts entries without a date or price last in both directions', () => {
    const entries = wishlistEntries([item(1, 'Snorlax'), item(2, 'Pikachu')], [wideSlot], [open])
    const sort = (by, order) => keys(sortWishlist(entries, { by, order, priceField: 'price_trend', titleOf }))
    expect(sort('created_at', 'desc')).toEqual(['open-o1', 'card-2', 'card-1', 'slot-s2'])
    expect(sort('created_at', 'asc')).toEqual(['card-1', 'card-2', 'open-o1', 'slot-s2'])
    expect(sort('price', 'desc').slice(0, 2)).toEqual(['card-2', 'card-1'])
    expect(sort('name', 'asc')[0]).toBe('open-o1')
  })
})
