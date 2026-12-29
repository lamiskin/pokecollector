import { describe, expect, it } from 'vitest'
import { collectionItemLooseCopies, collectionPrintingQuantities } from './collectionLoose'

describe('collection loose copies', () => {
  it('reads available_quantity and falls back to quantity minus allocations', () => {
    expect(collectionItemLooseCopies({ quantity: 3, allocated_quantity: 1, available_quantity: 2 })).toBe(2)
    expect(collectionItemLooseCopies({ quantity: 3, allocated_quantity: 1 })).toBe(2)
    expect(collectionItemLooseCopies({ quantity: 3, allocated_quantity: 3 })).toBe(0)
    expect(collectionItemLooseCopies({ quantity: 2, allocated_quantity: 5 })).toBe(0)
  })

  it('sums copies per printing across split rows', () => {
    const totals = collectionPrintingQuantities([
      { card_id: 'a_en', quantity: 1, variant: 'Normal' },
      { card_id: 'a_en', quantity: 1, variant: 'Reverse Holo' },
      { card_id: 'b_en', quantity: 2 },
    ])
    expect(totals.get('a_en')).toBe(2)
    expect(totals.get('b_en')).toBe(2)
  })
})
