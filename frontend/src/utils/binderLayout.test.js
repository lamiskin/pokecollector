import { describe, expect, it } from 'vitest'
import { binderLocationHref, binderMessage, fittedPageWidth, nextEmptySlot, nextTrayEntry, withPrintDetails, resolveBinderTarget, visibleBinderPages } from './binderLayout'

const snapshot = {
  entries: [{ binder_card_id: 7, card_id: 'sample-1_en', unplaced_quantity: 1 }],
  placements: [
    { id: 'copy-a', binder_card_id: 7, card_id: 'sample-1_en', page: 1, slot: 2 },
    { id: 'copy-b', binder_card_id: 7, card_id: 'sample-1_en', page: 2, slot: 7 },
  ],
}

describe('physical binder navigation', () => {
  it('pairs numbered sides without manufacturing a final page', () => {
    expect(visibleBinderPages(2, 5, true)).toEqual([1, 2])
    expect(visibleBinderPages(4, 5, true)).toEqual([3, 4])
    expect(visibleBinderPages(5, 5, true)).toEqual([5])
    expect(visibleBinderPages(20, 5, false)).toEqual([5])
    expect(visibleBinderPages(0, 5, false)).toEqual([1])
    expect(visibleBinderPages('2.9', 5, false)).toEqual([2])
    expect(visibleBinderPages('not-a-page', 5, false)).toEqual([1])
  })
  it('can open like a book: page 1 alone, then even pages pair with the next odd one', () => {
    expect(visibleBinderPages(1, 6, true, true)).toEqual([1])
    expect(visibleBinderPages(2, 6, true, true)).toEqual([2, 3])
    expect(visibleBinderPages(3, 6, true, true)).toEqual([2, 3])
    expect(visibleBinderPages(4, 6, true, true)).toEqual([4, 5])
    expect(visibleBinderPages(5, 6, true, true)).toEqual([4, 5])
    expect(visibleBinderPages(6, 6, true, true)).toEqual([6])
    expect(visibleBinderPages(2, 5, true, true)).toEqual([2, 3])
    expect(visibleBinderPages(5, 5, true, true)).toEqual([4, 5])
    // The default keeps the odd|even pairing exactly as before.
    expect(visibleBinderPages(1, 6, true)).toEqual([1, 2])
    expect(visibleBinderPages(3, 6, true)).toEqual([3, 4])
  })
  it('builds private/public identity-aware links including unplaced quantities', () => {
    const location = { binder_id: 9, binder_card_id: 7, card_id: 'sample-1_en', placement_id: 'copy-b', page: 2, slot: 7 }
    expect(binderLocationHref(location)).toContain('/binders/9?view=pages&card=sample-1_en&member=7&placement=copy-b&page=2&slot=7')
    expect(binderLocationHref({ ...location, placement_id: null, page: null, slot: null }, 'example')).toContain('/u/example/binder/9?view=pages&card=sample-1_en&member=7&tray=1')
  })
  it('resolves both placed copies and the reserved tray group', () => {
    for (const p of snapshot.placements) expect(resolveBinderTarget(snapshot, new URLSearchParams({ card: p.card_id, member: '7', placement: p.id })).placement).toBe(p)
    expect(resolveBinderTarget(snapshot, new URLSearchParams({ card: 'sample-1_en', member: '7', tray: '1' })).kind).toBe('tray')
  })
  it('finds a moved placement by identity, not the old coordinates', () => {
    const target = resolveBinderTarget(snapshot, new URLSearchParams({ card: 'sample-1_en', member: '7', placement: 'copy-b', page: '1', slot: '2' }))
    expect(target.placement.id).toBe('copy-b')
    expect(target.moved).toBe(true)
  })
  it('never highlights a different occupant when the linked card is gone', () => {
    expect(resolveBinderTarget(snapshot, new URLSearchParams({ card: 'different', member: '8', placement: 'copy-b', page: '2', slot: '7' }))).toEqual({ kind: 'missing' })
  })
  it('offers remaining duplicates rather than inventing copy identity', () => {
    const noTray = { ...snapshot, entries: [{ ...snapshot.entries[0], unplaced_quantity: 0 }] }
    expect(resolveBinderTarget(noTray, new URLSearchParams({ card: 'sample-1_en', member: '7', placement: 'removed' })).kind).toBe('choices')
  })
  it('explains a placement returned to the tray', () => {
    expect(resolveBinderTarget(snapshot, new URLSearchParams({ card: 'sample-1_en', member: '7', placement: 'removed' }))).toMatchObject({ kind: 'tray', moved: true })
  })
  it('prefers the tray over claiming a different remaining copy is the deleted placement', () => {
    const oneRemaining = { ...snapshot, placements: [snapshot.placements[0]] }
    expect(resolveBinderTarget(oneRemaining, new URLSearchParams({ card: 'sample-1_en', member: '7', placement: 'removed' }))).toMatchObject({ kind: 'tray', moved: true })
  })
  it('can recover by card identity when an old membership has been merged', () => {
    expect(resolveBinderTarget(snapshot, new URLSearchParams({ card: 'sample-1_en', member: 'old-member', placement: 'removed' }))).toMatchObject({ kind: 'tray', moved: true })
  })
  it('sizes a page by height, with a floor that keeps cards recognisable', () => {
    expect(fittedPageWidth(1000, { rows: 3, columns: 3 })).toBeGreaterThan(fittedPageWidth(700, { rows: 3, columns: 3 }))
    expect(fittedPageWidth(700, { rows: 3, columns: 4 })).toBeGreaterThan(fittedPageWidth(700, { rows: 3, columns: 3 }))
    expect(fittedPageWidth(50, { rows: 3, columns: 3 })).toBe(3 * 80 + 2 * 8 + 34)
  })
  it('finds the next empty pocket, wrapping past the last page, and null when full', () => {
    const layout = { page_count: 2, rows: 1, columns: 2 }
    const at = (page, slot) => ({ page, slot })
    expect(nextEmptySlot(layout, [at(1, 1)], 1)).toEqual({ page: 1, slot: 2 })
    expect(nextEmptySlot(layout, [at(2, 1), at(2, 2)], 2)).toEqual({ page: 1, slot: 1 })
    expect(nextEmptySlot(layout, [at(1, 1), at(1, 2), at(2, 1), at(2, 2)], 1)).toBeNull()
  })
  it('stays on a card while copies remain, then moves on and skips unlinked entries', () => {
    const tray = (id, unplaced_quantity, unresolved = false) => ({ binder_card_id: id, unplaced_quantity, unresolved })
    expect(nextTrayEntry([tray(1, 1), tray(2, 1)], 1).binder_card_id).toBe(1)
    expect(nextTrayEntry([tray(1, 0), tray(2, 1, true), tray(3, 1)], 1).binder_card_id).toBe(3)
    expect(nextTrayEntry([tray(1, 1), tray(2, 0)], 2).binder_card_id).toBe(1)
    expect(nextTrayEntry([tray(1, 0)], 1)).toBeNull()
  })
  it('adds set and number from the card list without touching other fields', () => {
    const snapshot = { revision: 'r1', entries: [{ binder_card_id: 7, card_id: 'a_en', name: 'A' }, { binder_card_id: 8, card_id: 'b_en', name: 'B' }] }
    const result = withPrintDetails(snapshot, [{ id: 'a_en', set_name: 'Set', number: '4', price_market: 9 }], 'card_id')
    expect(result.entries).toEqual([{ binder_card_id: 7, card_id: 'a_en', name: 'A', set_name: 'Set', number: '4' }, snapshot.entries[1]])
    expect(result.revision).toBe('r1')
  })
  it('interpolates repeated placeholders without altering translated text', () => {
    expect(binderMessage(() => '{count} / {count}', 'test', { count: 3 })).toBe('3 / 3')
  })
})
