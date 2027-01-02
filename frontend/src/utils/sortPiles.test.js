import { describe, expect, it } from 'vitest'

import { buildSortPiles, checkedPileIds, pileEntryCounts } from './sortPiles.js'

const binders = new Map([
  [5, { id: 5, name: 'Hold Binder' }],
  [7, { id: 7, name: 'Black Binder' }],
  [3, { id: 3, name: 'Singles Box' }],
])

const items = new Map([
  [101, { id: 101, position: 0, has_image: true }],
  [102, { id: 102, position: 1, has_image: true }],
  [103, { id: 103, position: 2, has_image: true }],
  [104, { id: 104, position: 3, has_image: true }],
  [105, { id: 105, position: 4, has_image: true }],
])

describe('sort pile checklists', () => {
  it('groups scanned cards by destination in stack order including staying cards', () => {
    const tasks = [
      { id: 'put:101', item_id: 101, kind: 'put', card: { card_id: 'c101', name: 'First' }, to: { kind: 'pocket', binder_id: 7, page: 1, slot: 1 } },
      { id: 'move:900', item_id: null, kind: 'move', to: { kind: 'pocket', binder_id: 7, page: 1, slot: 2 } },
      { id: 'put:103', item_id: 103, kind: 'put', card: { card_id: 'c103', name: 'Third' }, to: { kind: 'pocket', binder_id: 7, page: 2, slot: 1 } },
      { id: 'box:102', item_id: 102, kind: 'box', card: { card_id: 'c102', name: 'Second' }, to: { kind: 'box', binder_id: 3 } },
      { id: 'put:104', item_id: 104, kind: 'put', card: { card_id: 'c104', name: 'Fourth' }, to: { kind: 'pocket', binder_id: 7, page: 2, slot: 2 } },
    ]
    const verdicts = [
      { item_id: 105, name: 'Fifth', verdict: 'same', reason: 'duplicate_owned' },
      { item_id: 101, name: 'Duplicate entry ignored', verdict: 'new' },
    ]
    const groups = buildSortPiles({
      tasks, verdicts, itemsById: items, bindersById: binders,
      holdId: 5, holdName: 'Hold Binder', boxId: 3, boxName: 'Singles Box',
    })
    expect(groups.map(group => [group.name, group.kind])).toEqual([
      ['Hold Binder', 'hold'],
      ['Black Binder', 'binder'],
      ['Singles Box', 'box'],
    ])
    // Top card = last scanned first inside each destination.
    expect(groups[0].entries.map(entry => entry.itemId)).toEqual([105])
    expect(groups[0].entries[0].staying).toBe(true)
    expect(groups[1].entries.map(entry => entry.itemId)).toEqual([104, 103, 101])
    expect(groups[2].entries.map(entry => entry.itemId)).toEqual([102])
    expect(pileEntryCounts(groups)).toEqual({ groups: 3, cards: 5 })
    expect([...checkedPileIds(['101', '999', 103], groups)].sort()).toEqual(['101', '103'])
    expect(buildSortPiles({})).toEqual([])
  })
})
