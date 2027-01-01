import { describe, expect, it } from 'vitest'

import {
  binderOrderIndexFor,
  locationOrderKey,
  questionItemIds,
  sortByIdReverseScan,
  sortCheckItems,
  sortItemsReverseScan,
  sortQuestionsReverseScan,
  sortVerdictsReverseScan,
} from './sortOrder.js'

function item(id, position) {
  return { id, position }
}

describe('reverse scan order', () => {
  it('puts the last scanned card first and uses the id as a stable tie-breaker', () => {
    const items = [item(1, 0), item(2, 1), item(3, 2)]
    expect(sortItemsReverseScan(items).map(entry => entry.id)).toEqual([3, 2, 1])
    expect(sortItemsReverseScan([...items].reverse()).map(entry => entry.id)).toEqual([3, 2, 1])

    const tiedA = [{ id: 'b', position: 1 }, { id: 'a', position: 1 }]
    const tiedB = [{ id: 'a', position: 1 }, { id: 'b', position: 1 }]
    expect(sortItemsReverseScan(tiedA).map(entry => entry.id)).toEqual(['a', 'b'])
    expect(sortItemsReverseScan(tiedB).map(entry => entry.id)).toEqual(['a', 'b'])
  })

  it('keeps unpositioned entries after positioned ones', () => {
    const items = [{ id: 'none' }, item(1, 0), item(2, 2)]
    expect(sortItemsReverseScan(items).map(entry => entry.id)).toEqual([2, 1, 'none'])
  })

  it('orders questions by the topmost card in the pile', () => {
    const itemsById = new Map([[10, item(10, 0)], [11, item(11, 4)], [12, item(12, 2)]])
    const questions = [
      { id: 'q10', item_id: 10 },
      { id: 'q11', item_ids: [11, 10] },
      { id: 'qRows', rows: [{ item_id: 12 }, { item_id: 10 }] },
    ]
    expect(questionItemIds(questions[1])).toEqual([11, 10])
    expect(sortQuestionsReverseScan(questions, itemsById).map(entry => entry.id))
      .toEqual(['q11', 'qRows', 'q10'])
  })

  it('orders verdict records by their item position', () => {
    const itemsById = new Map([[1, item(1, 0)], [2, item(2, 1)], [3, item(3, 2)]])
    const records = [
      { item_id: 1, name: 'First' },
      { item_id: 3, name: 'Third' },
      { item_id: 2, name: 'Second' },
    ]
    expect(sortVerdictsReverseScan(records, itemsById).map(entry => entry.item_id))
      .toEqual([3, 2, 1])
  })

  it('orders id-bearing entries such as holo or question rows', () => {
    const itemsById = new Map([[1, item(1, 0)], [2, item(2, 3)]])
    const rows = [{ item_id: 1 }, { item_id: 2 }]
    expect(sortByIdReverseScan(rows, itemsById).map(entry => entry.item_id))
      .toEqual([2, 1])
  })
})

describe('physical origin order for check lists', () => {
  const binders = [{ id: 3 }, { id: 4 }, { id: 5 }]
  const binderOrderIndex = binderOrderIndexFor(binders)

  it('orders pockets by binder, page and pocket ascending', () => {
    const left = locationOrderKey({ kind: 'pocket', binder_id: 4, page: 2, slot: 8 }, binderOrderIndex)
    const right = locationOrderKey({ kind: 'pocket', binder_id: 4, page: 2, slot: 1 }, binderOrderIndex)
    expect(right < left).toBe(true)
    expect(locationOrderKey({ kind: 'pocket', binder_id: 3, page: 9, slot: 9 }, binderOrderIndex))
      .not.toEqual(locationOrderKey({ kind: 'pocket', binder_id: 4, page: 1, slot: 1 }, binderOrderIndex))
  })

  it('sorts scan-grown check cards in reverse scan order before non-scan origin order', () => {
    const entries = [
      { id: 'box-old', scan: null, origin: { kind: 'pocket', binder_id: 4, page: 2, slot: 1 } },
      { id: 'scan-1', scan: 0, origin: null },
      { id: 'hold-old', scan: null, origin: { kind: 'not_placed', binder_id: 3 } },
      { id: 'scan-3', scan: 2, origin: null },
      { id: 'scan-2', scan: 1, origin: null },
      { id: 'box-first', scan: null, origin: { kind: 'pocket', binder_id: 3, page: 1, slot: 4 } },
    ]
    const sorted = sortCheckItems(entries, {
      getScanPosition: entry => entry.scan,
      getOrigin: entry => entry.origin,
      getId: entry => entry.id,
      binderOrderIndex,
    })
    expect(sorted.map(entry => entry.id)).toEqual([
      'scan-3', 'scan-2', 'scan-1',
      'box-first', 'hold-old', 'box-old',
    ])
  })

  it('sorts check cards with no scan data deterministically by origin', () => {
    const entries = [
      { id: 'c', origin: { kind: 'pocket', binder_id: 4, page: 3, slot: 2 } },
      { id: 'a', origin: { kind: 'pocket', binder_id: 4, page: 1, slot: 9 } },
      { id: 'b', origin: { kind: 'pocket', binder_id: 4, page: 1, slot: 2 } },
      { id: 'd', origin: { kind: 'box', binder_id: 5 } },
    ]
    const sorted = sortCheckItems(entries, {
      getOrigin: entry => entry.origin,
      getId: entry => entry.id,
      binderOrderIndex,
    })
    expect(sorted.map(entry => entry.id)).toEqual(['b', 'a', 'c', 'd'])
  })
})
