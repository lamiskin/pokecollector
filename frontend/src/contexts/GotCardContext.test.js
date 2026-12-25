import { describe, expect, it } from 'vitest'
import { assignCopies } from './GotCardContext'

const slot = (id, ...items) => ({ id, matches: items.map(collection_item_id => ({ collection_item_id })) })
const item = (id, quantity = 1) => ({ id, quantity })
const given = (slots, items) => Object.fromEntries(assignCopies(slots, items))

describe('assignCopies', () => {
  it('never gives one copy to two slots', () => {
    expect(given([slot('a', 1), slot('b', 1)], [item(1)])).toEqual({ a: 1 })
    expect(given([slot('a', 1), slot('b', 1)], [item(1, 2)])).toEqual({ a: 1, b: 1 })
  })
  it('moves a flexible slot to another copy so a strict one can be filled', () => {
    expect(given([slot('any', 1, 2), slot('exact', 1)], [item(1), item(2)])).toEqual({ any: 2, exact: 1 })
  })
  it('ignores copies no slot accepts', () => {
    expect(given([slot('a', 9)], [item(1)])).toEqual({})
  })
})
