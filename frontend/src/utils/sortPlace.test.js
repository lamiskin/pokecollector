import { describe, expect, it } from 'vitest'

import { formatPlaceText, placeSlotFor } from './sortPlace.js'

const t = key => ({
  'sortCards.location.pocket': '{binder} · Page {page}, pocket {slot}',
  'sortCards.location.slots': '{binder} · Page {page}, pockets {slots}',
  'sortCards.location.pocketUnknown': '{binder} · Page {page}, pocket unknown',
  'sortCards.guide.placeNoBinder': 'No binder',
}[key] || key)

describe('placeSlotFor', () => {
  it('picks only the record member pocket from a family place', () => {
    const place = {
      binder_id: 4,
      page: 28,
      slots: [2, 6, 10],
      member_slots: { '4': 2, '5': 6, '6': 10 },
    }
    expect(placeSlotFor({ member_key: '4', card_id: 'hydreigon_en' }, place)).toBe(2)
    expect(placeSlotFor({ member_key: '5', card_id: 'deino_en' }, place)).toBe(6)
    expect(formatPlaceText(t, 'Black Binder', { member_key: '5' }, place))
      .toBe('Black Binder · Page 28, pocket 6')
  })

  it('uses card_id when a non-family record has no member_key', () => {
    const place = {
      binder_id: 7,
      page: 1,
      slots: [1],
      member_slots: { 'card-new_en': 1 },
    }
    expect(placeSlotFor({ member_key: null, card_id: 'card-new_en' }, place)).toBe(1)
  })

  it('reports an unknown pocket rather than listing every family pocket', () => {
    const place = {
      binder_id: 4,
      page: 28,
      slots: [2, 6, 10],
      member_slots: { '4': 2, '5': 6, '6': 10 },
    }
    expect(placeSlotFor({ member_key: '99' }, place)).toBeNull()
    expect(formatPlaceText(t, 'Black Binder', { member_key: '99' }, place))
      .toBe('Black Binder · Page 28, pocket unknown')
  })

  it('keeps ordered single-slot places working', () => {
    const place = { binder_id: 4, page: 2, slot: 7, slots: [7] }
    expect(formatPlaceText(t, 'Red Binder', { member_key: '4' }, place))
      .toBe('Red Binder · Page 2, pocket 7')
  })
})
