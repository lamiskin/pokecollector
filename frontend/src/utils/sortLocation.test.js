import { describe, expect, it } from 'vitest'

import {
  formatSortLocation,
  formatSortPage,
  formatSortPocket,
  formatSortPockets,
  formatSortPocketUnknown,
  sortBinderName,
} from './sortLocation.js'

const t = key => ({
  'sortCards.location.pocket': '{binder} · Page {page}, pocket {slot}',
  'sortCards.location.slots': '{binder} · Page {page}, pockets {slots}',
  'sortCards.location.pocketUnknown': '{binder} · Page {page}, pocket unknown',
  'sortCards.location.page': '{binder} · Page {page}',
  'sortCards.location.ordered': '{binder} · Page {page}, pocket {slot} · Ordered',
  'sortCards.location.protected': '{binder} · Page {page}, pocket {slot} · Protected',
  'sortCards.location.realDeck': '{binder} · Page {page}, pocket {slot} · Real Deck',
  'sortCards.location.protectedBinder': '{binder} · Protected',
  'sortCards.location.realDeckBinder': '{binder} · Real Deck',
  'sortCards.location.notPlaced': '{binder} · Not placed',
  'sortCards.location.noBinder': 'No binder',
}[key] || key)

const binders = new Map([[4, { id: 4, name: 'Black Binder' }]])

describe('shared sort location formatter', () => {
  it('always names the binder, page and pocket for a pocket copy', () => {
    expect(formatSortLocation(t, {
      kind: 'pocket', binder_id: 4, page: 27, slot: 1,
    }, { bindersById: binders })).toBe('Black Binder · Page 27, pocket 1')
    expect(formatSortPocket(t, 'Black Binder', 27, 1))
      .toBe('Black Binder · Page 27, pocket 1')
    expect(formatSortPockets(t, 'Black Binder', 28, '2, 6'))
      .toBe('Black Binder · Page 28, pockets 2, 6')
    expect(formatSortPocketUnknown(t, 'Black Binder', 28))
      .toBe('Black Binder · Page 28, pocket unknown')
    expect(formatSortPage(t, 'Black Binder', 27)).toBe('Black Binder · Page 27')
  })

  it('adds ordered, protected and Real Deck markers to a pocket', () => {
    expect(formatSortLocation(t, {
      kind: 'pocket', binder_id: 4, page: 27, slot: 1, reason: 'ordered',
    }, { bindersById: binders }))
      .toBe('Black Binder · Page 27, pocket 1 · Ordered')
    expect(formatSortLocation(t, {
      kind: 'protected', binder_id: 4, page: 27, slot: 2,
    }, { bindersById: binders }))
      .toBe('Black Binder · Page 27, pocket 2 · Protected')
    expect(formatSortLocation(t, {
      kind: 'real_deck', binder_id: 4, page: 27, slot: 3,
    }, { bindersById: binders }))
      .toBe('Black Binder · Page 27, pocket 3 · Real Deck')
  })

  it('names the binder for not placed, protected, Real Deck and box places', () => {
    expect(formatSortLocation(t, {
      kind: 'not_placed', binder_id: 4,
    }, { bindersById: binders })).toBe('Black Binder · Not placed')
    expect(formatSortLocation(t, {
      kind: 'protected', binder_id: 4,
    }, { bindersById: binders })).toBe('Black Binder · Protected')
    expect(formatSortLocation(t, {
      kind: 'real_deck', binder_id: 4,
    }, { bindersById: binders })).toBe('Black Binder · Real Deck')
    expect(formatSortLocation(t, {
      kind: 'box', binder_id: 6, binder_name: 'Singles Box',
    }, { bindersById: binders })).toBe('Singles Box')
  })

  it('uses binder names from payloads or fallbacks and handles no binder', () => {
    expect(sortBinderName(binders, '4')).toBe('Black Binder')
    expect(sortBinderName({ 6: 'Singles Box' }, 6)).toBe('Singles Box')
    expect(sortBinderName(null, 9, 'Fallback')).toBe('Fallback')
    expect(formatSortLocation(t, {
      kind: 'pocket', binder_id: 9, binder_name: 'Loose Binder', page: 2, slot: 4,
    })).toBe('Loose Binder · Page 2, pocket 4')
    expect(formatSortLocation(t, {
      kind: 'not_placed', binder_id: 9,
    }, { fallbackBinder: 'Starting Binder' })).toBe('Starting Binder · Not placed')
    expect(formatSortLocation(t, {
      kind: 'none',
    }, { noneText: 'Loose' })).toBe('Loose')
    expect(formatSortLocation(t, null)).toBe('No binder')
    // Control: a supplied fallback still applies when no binder ID is present.
    expect(formatSortLocation(t, { kind: 'not_placed' }, { fallbackBinder: 'Starting Binder' }))
      .toBe('Starting Binder · Not placed')
  })
})
