import { describe, expect, it } from 'vitest'

import {
  buildSortPiles,
  checkedPileIds,
  checkedPileKeys,
  pileEntryCheckKey,
  pileEntryCounts,
} from './sortPiles.js'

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
    expect(groups[0].entries[0].duplicate).toBe(true)
    expect(groups[1].entries.every(entry => entry.duplicate === false)).toBe(true)
    expect(pileEntryCounts(groups)).toEqual({ groups: 3, cards: 5 })
    expect([...checkedPileIds(['101', '999', 103], groups)].sort()).toEqual(['101', '103'])
    expect(buildSortPiles({})).toEqual([])
  })

  it('tags duplicate stays with set and number and leaves other stays untagged', () => {
    const pileItems = new Map([
      [201, { id: 201, position: 3, has_image: true }],
      [202, { id: 202, position: 2, has_image: true }],
      [203, { id: 203, position: 1, has_image: true }],
      [204, { id: 204, position: 0, has_image: true }],
      [205, { id: 205, position: 4, has_image: true }],
    ])
    const verdicts = [
      { item_id: 201, name: 'Pikachu', verdict: 'same', reason: 'duplicate_owned', set_id: 'ME05', number: '001' },
      { item_id: 202, name: 'Pikachu', verdict: 'stay', reason: 'duplicate', set_id: 'ME05', number: '002' },
      { item_id: 203, name: 'Pikachu', verdict: 'stay', reason: 'duplicate_other', set_id: 'SV10', number: '042' },
      { item_id: 204, name: 'Kept Card', verdict: 'keep', reason: null, set_id: 'SV10', number: '099' },
    ]
    const groups = buildSortPiles({
      tasks: [{
        id: 'put:205', item_id: 205, kind: 'put',
        card: { card_id: 'c205', name: 'Placed', images_small: '/img' },
        to: { kind: 'pocket', binder_id: 7, page: 1, slot: 1 },
      }],
      verdicts,
      itemsById: pileItems,
      bindersById: binders,
      holdId: 5,
      holdName: 'Hold Binder',
      boxId: 3,
      boxName: 'Singles Box',
    })
    const staying = groups.find(group => group.name === 'Hold Binder').entries
    const byId = new Map(staying.map(entry => [entry.itemId, entry]))
    for (const [id, meta] of [[201, 'ME05 · 001'], [202, 'ME05 · 002'], [203, 'SV10 · 042']]) {
      expect(byId.get(id).duplicate).toBe(true)
      expect(byId.get(id).cardMeta).toBe(meta)
      expect(byId.get(id).staying).toBe(true)
    }
    // Negative control: a card staying for another reason is not a duplicate.
    expect(byId.get(204).duplicate).toBe(false)
    expect(byId.get(204).staying).toBe(true)
    expect(byId.get(204).cardMeta).toBe('SV10 · 099')
    const placed = groups.find(group => group.name === 'Black Binder').entries[0]
    expect(placed.itemId).toBe(205)
    expect(placed.duplicate).toBe(false)
  })

  it('lists an ordered-section hold in the starting binder pile and staying entries', () => {
    const holdItems = new Map([[301, { id: 301, position: 0, has_image: true }]])
    const groups = buildSortPiles({
      tasks: [],
      verdicts: [{
        item_id: 301, name: 'Held Card', verdict: 'new', ordered_action: 'hold',
        ordered: { dex: 4, label: 'Kanto', binder_id: 7, page: 1, slot: 4, action: 'hold' },
      }],
      itemsById: holdItems,
      bindersById: binders,
      holdId: 5, holdName: 'Hold Binder', boxId: 3, boxName: 'Singles Box',
    })
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ name: 'Hold Binder', kind: 'hold' })
    expect(groups[0].entries.map(entry => entry.itemId)).toEqual([301])
    expect(groups[0].entries[0].staying).toBe(true)
  })

  it('names the other binder for a swap whose old copy is not placed there', () => {
    const groups = buildSortPiles({
      tasks: [{
        id: 'swap:1', item_id: 1, kind: 'swap',
        card: { card_id: 'card-1', name: 'Loose Mon' },
        from: { kind: 'not_placed', binder_id: 7, binder_name: 'Black Binder' },
        old_to: { kind: 'hold', binder_id: 5 },
        to: { kind: 'not_placed', binder_id: 7, binder_name: 'Black Binder' },
      }],
      verdicts: [],
      bindersById: binders,
      holdId: 5, holdName: 'Hold Binder', boxId: 3, boxName: 'Singles Box',
    })
    expect(groups).toHaveLength(1)
    expect(groups[0]).toMatchObject({ name: 'Black Binder', kind: 'binder', binderId: 7 })
    expect(groups[0].entries[0].itemId).toBe(1)
  })

  it('uses a destination-specific pile check key so moving a card clears its tick', () => {
    const task = to => ({
      id: 'put:102', item_id: 102, kind: 'put',
      card: { card_id: 'c102', name: 'Second' },
      to,
    })
    const before = buildSortPiles({
      tasks: [task({ kind: 'pocket', binder_id: 7, page: 1, slot: 1 })],
      verdicts: [], bindersById: binders,
      holdId: 5, holdName: 'Hold Binder', boxId: 3, boxName: 'Singles Box',
    })
    const after = buildSortPiles({
      tasks: [task({ kind: 'pocket', binder_id: 7, page: 1, slot: 2 })],
      verdicts: [], bindersById: binders,
      holdId: 5, holdName: 'Hold Binder', boxId: 3, boxName: 'Singles Box',
    })
    const beforeKey = pileEntryCheckKey(before[0], before[0].entries[0])
    const afterKey = pileEntryCheckKey(after[0], after[0].entries[0])
    expect(beforeKey).toBe(afterKey)
    expect(checkedPileKeys([beforeKey], after).has(afterKey)).toBe(true)

    const moved = buildSortPiles({
      tasks: [task({ kind: 'pocket', binder_id: 3, page: 1, slot: 1 })],
      verdicts: [], bindersById: binders,
      holdId: 5, holdName: 'Hold Binder', boxId: 3, boxName: 'Singles Box',
    })
    const movedKey = pileEntryCheckKey(moved[0], moved[0].entries[0])
    expect(beforeKey).not.toBe(movedKey)
    expect(checkedPileKeys([beforeKey], moved).has(movedKey)).toBe(false)
    expect([...checkedPileKeys([beforeKey, 'unknown'], moved)]).toEqual([])
  })
})
