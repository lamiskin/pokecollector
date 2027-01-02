import { describe, expect, it } from 'vitest'

import {
  BOX_STEP,
  adaptGuideTasks,
  adaptOrganiseTasks,
  binderSpreadPageGroups,
  buildSortSpreads,
  classifyNonSpreadTask,
  firstIncompleteStep,
  leavingSlots,
  neighbourSpreadPages,
  nextIncompleteStep,
  planSpreadTicks,
  runSpreadFill,
  sourceRuns,
  spreadUntickTaskIds,
  spreadPagesForPage,
} from './sortSpreads.js'

const binders = new Map([
  [7, { id: 7, name: 'Black Binder', color: '#111111', layout: { page_count: 6, rows: 3, columns: 4 } }],
  [8, { id: 8, name: 'Blue Binder', color: '#3333ff', layout: { page_count: 4, rows: 2, columns: 2 } }],
  [9, { id: 9, name: 'Singles Box', layout: null }],
])

function task(id, to, extra = {}) {
  return {
    id,
    name: `Card ${id}`,
    card: { card_id: `card-${id}`, name: `Card ${id}` },
    from: { kind: 'not_placed', binder_id: 8, binder_name: 'Blue Binder' },
    to,
    after: [],
    ...extra,
  }
}

describe('spread pairing', () => {
  it('lists every physical spread and finds same-binder neighbours', () => {
    const layout = { page_count: 6, rows: 3, columns: 4 }
    expect(binderSpreadPageGroups(layout)).toEqual([[1, 2], [3, 4], [5, 6]])
    expect(neighbourSpreadPages([3, 4], layout)).toEqual({
      previous: [1, 2], next: [5, 6], index: 1, total: 3,
    })
    expect(neighbourSpreadPages([1, 2], layout)).toMatchObject({
      previous: null, next: [3, 4],
    })
    expect(neighbourSpreadPages([5, 6], layout)).toMatchObject({
      previous: [3, 4], next: null,
    })
    const singleFirst = { page_count: 5, rows: 3, columns: 4, first_page_single: true }
    expect(binderSpreadPageGroups(singleFirst)).toEqual([[1], [2, 3], [4, 5]])
    expect(neighbourSpreadPages([1], singleFirst).next).toEqual([2, 3])
    expect(neighbourSpreadPages([4, 5], singleFirst).previous).toEqual([2, 3])
    expect(neighbourSpreadPages([1, 2], null)).toEqual({
      previous: null, next: null, index: -1, total: 0,
    })
  })

  it('honours first_page_single and stacked/side-by-side page pairs', () => {
    expect(spreadPagesForPage(1, { page_count: 6, rows: 3, columns: 4 })).toEqual([1, 2])
    expect(spreadPagesForPage(3, { page_count: 6, rows: 3, columns: 4 })).toEqual([3, 4])
    expect(spreadPagesForPage(1, { page_count: 6, rows: 3, columns: 4, first_page_single: true })).toEqual([1])
    expect(spreadPagesForPage(2, { page_count: 6, rows: 3, columns: 4, first_page_single: true })).toEqual([2, 3])
    expect(spreadPagesForPage(4, { page_count: 6, rows: 3, columns: 4, first_page_single: true })).toEqual([4, 5])
    expect(spreadPagesForPage(6, { page_count: 6, rows: 3, columns: 4, first_page_single: true })).toEqual([6])
  })
})

describe('buildSortSpreads', () => {
  it('groups pocket destinations by spread and keeps every non-pocket task', () => {
    const tasks = [
      task('a', { kind: 'pocket', binder_id: 7, page: 1, slot: 1 }),
      task('b', { kind: 'pocket', binder_id: 7, page: 2, slot: 4 }),
      task('c', { kind: 'pocket', binder_id: 7, page: 3, slot: 2 }),
      task('d', { kind: 'box', binder_id: 9 }),
      task('e', { kind: 'hold', binder_id: 8 }),
      task('f', { kind: 'pocket', binder_id: 8, page: 1, slot: 2 }),
      task('g', { kind: 'pocket', binder_id: 7, page: 1, slot: 99 }),
      task('h', { kind: 'pocket', binder_id: 9, page: 1, slot: 1 }),
    ]
    const board = buildSortSpreads(tasks, {
      bindersById: binders,
      layoutsById: new Map([[7, { ...binders.get(7).layout }], [8, { ...binders.get(8).layout }]]),
      binderOrder: [7, 8],
    })
    expect(board.spreads.map(spread => spread.key)).toEqual([
      'spread:7:1',
      'spread:7:3',
      'spread:8:1',
    ])
    expect(board.spreads[0].pages).toEqual([1, 2])
    expect(board.spreads[0].tasks.map(item => item.id)).toEqual(['a', 'b'])
    expect(board.spreads[1].pages).toEqual([3, 4])
    expect(board.nonSpread.map(item => item.id)).toEqual(['d', 'e', 'g', 'h'])
    expect(board.spreadByTaskId.get('b')).toBe('spread:7:1')
  })

  it('uses first_page_single from the layout when grouping', () => {
    const layout = { page_count: 6, rows: 3, columns: 4, first_page_single: true }
    const board = buildSortSpreads([
      task('first', { kind: 'pocket', binder_id: 7, page: 1, slot: 1 }),
      task('second', { kind: 'pocket', binder_id: 7, page: 2, slot: 1 }),
      task('third', { kind: 'pocket', binder_id: 7, page: 3, slot: 1 }),
    ], {
      bindersById: binders,
      layoutsById: new Map([[7, layout]]),
    })
    expect(board.spreads.map(spread => spread.key)).toEqual([
      'spread:7:1',
      'spread:7:2',
    ])
    expect(board.spreads[0].pages).toEqual([1])
    expect(board.spreads[1].pages).toEqual([2, 3])
    expect(board.spreads[1].tasks.map(item => item.id)).toEqual(['second', 'third'])
  })

  it('orders spreads by destination binder then page, and pockets by page then slot', () => {
    const tasks = [
      task('c', { kind: 'pocket', binder_id: 8, page: 2, slot: 1 }),
      task('b', { kind: 'pocket', binder_id: 7, page: 3, slot: 4 }),
      task('a2', { kind: 'pocket', binder_id: 7, page: 1, slot: 3 }),
      task('a1', { kind: 'pocket', binder_id: 7, page: 1, slot: 1 }),
      task('a3', { kind: 'pocket', binder_id: 7, page: 2, slot: 1 }),
    ]
    const board = buildSortSpreads(tasks, {
      bindersById: binders,
      layoutsById: new Map([[7, { ...binders.get(7).layout }], [8, { ...binders.get(8).layout }]]),
      binderOrder: [7, 8],
    })
    expect(board.spreads.map(spread => spread.key)).toEqual([
      'spread:7:1',
      'spread:7:3',
      'spread:8:1',
    ])
    expect(board.spreads[0].tasks.map(item => item.id)).toEqual(['a1', 'a2', 'a3'])
  })

  it('reorders spreads within one binder when an after blocker would force a revisit', () => {
    const tasks = [
      task('dependent', { kind: 'pocket', binder_id: 7, page: 1, slot: 1 }, { after: ['blocker'] }),
      task('blocker', { kind: 'pocket', binder_id: 7, page: 3, slot: 1 }),
    ]
    const board = buildSortSpreads(tasks, {
      bindersById: binders,
      layoutsById: new Map([[7, { ...binders.get(7).layout }]]),
      binderOrder: [7],
    })
    expect(board.spreads.map(spread => spread.key)).toEqual(['spread:7:3', 'spread:7:1'])
    expect(board.crossBinderDependencies).toEqual([])
    expect(board.laterStepDependencies).toEqual([])
  })

  it('keeps binders contiguous and reports cross-binder and later-step blockers', () => {
    const tasks = [
      task('dependent', { kind: 'pocket', binder_id: 7, page: 1, slot: 1 }, { after: ['otherBinder', 'boxBlocker'] }),
      task('lastBinder', { kind: 'pocket', binder_id: 7, page: 3, slot: 2 }),
      task('otherBinder', { kind: 'pocket', binder_id: 8, page: 1, slot: 1 }),
      task('boxBlocker', { kind: 'box', binder_id: 9 }),
    ]
    const board = buildSortSpreads(tasks, {
      bindersById: binders,
      layoutsById: new Map([
        [7, { ...binders.get(7).layout }],
        [8, { ...binders.get(8).layout }],
      ]),
      binderOrder: [7, 8],
    })
    expect(board.spreads.map(spread => spread.key)).toEqual([
      'spread:7:1',
      'spread:7:3',
      'spread:8:1',
    ])
    expect(board.nonSpread.map(item => item.id)).toEqual(['boxBlocker'])
    expect(board.crossBinderDependencies).toEqual([{
      taskId: 'dependent',
      afterId: 'otherBinder',
      spreadKey: 'spread:7:1',
      blockerSpreadKey: 'spread:8:1',
    }])
    expect(board.laterStepDependencies).toEqual([{
      taskId: 'dependent',
      afterId: 'boxBlocker',
      spreadKey: 'spread:7:1',
    }])
  })

  it('classifies non-spread destinations without dropping them', () => {
    expect(classifyNonSpreadTask(task('a', { kind: 'box', binder_id: 9 }))).toBe('box')
    expect(classifyNonSpreadTask(task('b', { kind: 'hold', binder_id: 8 }))).toBe('holding')
    expect(classifyNonSpreadTask(task('c', { kind: 'not_placed', binder_id: 8 }))).toBe('other')
  })
})

describe('leavingSlots', () => {
  it('marks pockets whose card moves elsewhere and swap old copies', () => {
    const leaving = leavingSlots([
      task('move', { kind: 'pocket', binder_id: 7, page: 1, slot: 1 }, {
        from: { kind: 'pocket', binder_id: 8, page: 2, slot: 3 },
      }),
      task('swap', { kind: 'pocket', binder_id: 7, page: 1, slot: 4 }, {
        from: { kind: 'pocket', binder_id: 7, page: 2, slot: 2 },
        oldCopy: {
          name: 'Old Copy',
          card: { card_id: 'old', name: 'Old Copy' },
          from: { kind: 'pocket', binder_id: 7, page: 2, slot: 2 },
          to: { kind: 'hold', binder_id: 8 },
        },
      }),
    ])
    expect(leaving.get('8:2:3')).toMatchObject({ name: 'Card move', isSwap: false })
    expect(leaving.get('7:2:2')).toMatchObject({ name: 'Old Copy', isSwap: true })
    expect(leaving.has('7:1:4')).toBe(false)
  })
})

describe('step navigation', () => {
  const spreads = [
    { key: 'spread:7:1', tasks: [{ id: 'a' }, { id: 'b' }] },
    { key: 'spread:7:3', tasks: [{ id: 'c' }] },
  ]

  it('opens at the first incomplete spread and falls through to box check', () => {
    expect(firstIncompleteStep(spreads, new Set())).toBe('spread:7:1')
    expect(firstIncompleteStep(spreads, new Set(['a', 'b']))).toBe('spread:7:3')
    expect(firstIncompleteStep(spreads, new Set(['a', 'b', 'c']))).toBe(BOX_STEP)
    expect(firstIncompleteStep([], new Set())).toBe(BOX_STEP)
  })

  it('moves to the next spread with moves, wrapping earlier when needed', () => {
    const ticks = new Set(['a', 'b'])
    expect(nextIncompleteStep(spreads, ticks, 'spread:7:1')).toBe('spread:7:3')
    expect(nextIncompleteStep(spreads, new Set(['a', 'b', 'c']), 'spread:7:3')).toBe(BOX_STEP)
    expect(nextIncompleteStep(spreads, new Set(['c']), 'spread:7:3')).toBe('spread:7:1')
  })
})

describe('spread tick ordering and sequential fill', () => {
  const items = [
    { id: 'a', to: { kind: 'pocket', binder_id: 7, page: 1, slot: 1 }, after: [] },
    { id: 'b', to: { kind: 'pocket', binder_id: 7, page: 1, slot: 2 }, after: ['a'] },
    { id: 'c', to: { kind: 'pocket', binder_id: 7, page: 1, slot: 3 }, after: [] },
  ]
  const byId = new Map(items.map(item => [item.id, item]))
  const spread = { key: 'spread:7:1', tasks: items }

  it('orders blockers first within the spread', () => {
    const plan = planSpreadTicks(spread, new Set(), byId)
    expect(plan.ordered.map(item => item.id)).toEqual(['a', 'b', 'c'])
    expect(plan.blocked).toEqual([])
  })

  it('reports blockers that are outside the spread', () => {
    const external = { id: 'x', to: { kind: 'pocket', binder_id: 7, page: 2, slot: 1 }, after: [] }
    const onlyB = { key: 'spread:7:1', tasks: [items[1]] }
    const plan = planSpreadTicks(onlyB, new Set(), new Map([...byId, ['x', external]]))
    expect(plan.ordered).toEqual([])
    expect(plan.blocked[0].task.id).toBe('b')
  })

  it('orders bulk untick latest-tick first and reversed plan order on ties', () => {
    expect(spreadUntickTaskIds(spread, { a: { at: '2026-12-30T08:00:00' } })).toEqual(['a'])
    expect(spreadUntickTaskIds(spread, {
      a: { at: '2026-12-30T08:00:01' },
      b: { at: '2026-12-30T08:00:03' },
      c: { at: '2026-12-30T08:00:02' },
    })).toEqual(['b', 'c', 'a'])
    expect(spreadUntickTaskIds(spread, {
      a: { at: '2026-12-30T08:00:00' },
      b: { at: '2026-12-30T08:00:00' },
    })).toEqual(['b', 'a'])
  })

  it('ticks sequentially using each returned rev and stops on first failure', async () => {
    const calls = []
    const result = await runSpreadFill({
      spread,
      ticks: new Set(),
      tasksById: byId,
      rev: 3,
      sendTick: async (task, rev) => {
        calls.push([task.id, rev])
        if (task.id === 'b') throw new Error('blocked')
        return { rev: rev + 1, ticks: new Set(calls.map(([id]) => id)) }
      },
    })
    expect(calls).toEqual([['a', 3], ['b', 4]])
    expect(result.ok).toBe(false)
    expect(result.failed.id).toBe('b')
    expect(Array.from(result.ticks)).toEqual(['a'])
    expect(result.rev).toBe(4)
  })

  it('returns all ticks when the sequence succeeds', async () => {
    const ticks = new Set(['c'])
    const result = await runSpreadFill({
      spread,
      ticks,
      tasksById: byId,
      rev: 1,
      sendTick: async (task, rev) => {
        ticks.add(task.id)
        return { rev: rev + 1, ticks: new Set(ticks) }
      },
    })
    expect(result.ok).toBe(true)
    expect(Array.from(result.ticks).sort()).toEqual(['a', 'b', 'c'])
  })
})

describe('task adapters', () => {
  it('keeps the real pocket-to-pocket origin for organise moves', () => {
    const [adapted] = adaptOrganiseTasks([{
      id: 'organise:copy-1',
      kind: 'move',
      card: { card_id: 'card-a', name: 'Card A' },
      from: { kind: 'pocket', binder_id: 8, page: 2, slot: 3 },
      to: { kind: 'pocket', binder_id: 7, page: 1, slot: 1 },
      after: ['organise:copy-0'],
      changed: true,
    }])
    expect(adapted.id).toBe('organise:copy-1')
    expect(adapted.from).toMatchObject({ kind: 'pocket', binder_id: 8, page: 2, slot: 3 })
    expect(adapted.after).toEqual(['organise:copy-0'])
    expect(adapted.changedReason).toBeNull()
  })

  it('adapts an organise ordered swap with its incoming source and old ordered copy', () => {
    const [orderedSwap] = adaptOrganiseTasks([{
      id: 'organise:placement:new',
      kind: 'swap',
      card_id: 'card-1',
      card: {
        copy_id: 'placement:new', item_id: 11, card_id: 'card-1', name: 'Demo Card',
        location: { kind: 'pocket', binder_id: 3, page: 1, slot: 2 },
      },
      copy: {
        copy_id: 'placement:old', item_id: 22, card_id: 'card-1', name: 'Demo Card',
        location: { kind: 'pocket', binder_id: 7, page: 1, slot: 10, reason: 'ordered' },
      },
      from: { kind: 'pocket', binder_id: 7, page: 1, slot: 10 },
      to: { kind: 'pocket', binder_id: 7, page: 1, slot: 10 },
      old_to: { kind: 'hold', binder_id: 5 },
      ordered: { dex: 10, label: 'Run', upgrade: true },
    }])
    expect(orderedSwap.kind).toBe('swap')
    expect(orderedSwap.name).toBe('Demo Card')
    expect(orderedSwap.from).toEqual({ kind: 'pocket', binder_id: 3, page: 1, slot: 2 })
    expect(orderedSwap.to).toEqual({ kind: 'pocket', binder_id: 7, page: 1, slot: 10 })
    expect(orderedSwap.oldCopy.name).toBe('Demo Card')
    expect(orderedSwap.oldCopy.from).toEqual({ kind: 'pocket', binder_id: 7, page: 1, slot: 10 })
    expect(orderedSwap.oldCopy.to).toEqual({ kind: 'hold', binder_id: 5 })
    expect(orderedSwap.oldCopy.card.item_id).toBe(22)
    expect(orderedSwap.card.item_id).toBe(11)
  })

  it('uses the starting binder as a guide card origin and records swap old copies', () => {
    const items = new Map([[101, { id: 101, has_image: true }]])
    const adapted = adaptGuideTasks([
      {
        id: 'put:101',
        kind: 'put',
        item_id: 101,
        card: { card_id: 'card-a', name: 'Card A' },
        to: { kind: 'pocket', binder_id: 7, page: 2, slot: 1 },
      },
      {
        id: 'swap:102',
        kind: 'swap',
        item_id: 102,
        card: { card_id: 'card-b', name: 'Card B' },
        copy: { card_id: 'old', name: 'Old Card', location: { kind: 'pocket', binder_id: 7, page: 2, slot: 3 } },
        from: { kind: 'pocket', binder_id: 7, page: 2, slot: 3 },
        old_to: { kind: 'hold', binder_id: 8 },
        to: { kind: 'pocket', binder_id: 7, page: 2, slot: 3 },
      },
    ], { itemsById: items, jobId: 42, holdId: 8, holdName: 'Hold Binder' })
    expect(adapted[0].from).toMatchObject({ kind: 'not_placed', binder_id: 8 })
    expect(adapted[0].artKind).toBe('scan')
    expect(adapted[0].scanItem.id).toBe(101)
    expect(adapted[1].from).toMatchObject({ kind: 'not_placed', binder_id: 8 })
    expect(adapted[1].oldCopy).toMatchObject({
      name: 'Old Card',
      from: { kind: 'pocket', binder_id: 7, page: 2, slot: 3 },
      to: { kind: 'hold', binder_id: 8 },
    })
  })
})

describe('sourceRuns', () => {
  it('keeps numbering order and repeats a source heading', () => {
    const tasks = [{ id: 1, from: 'Hold' }, { id: 2, from: 'Blue' }, { id: 3, from: 'Hold' }]
    const runs = sourceRuns(tasks, task => task.from)
    expect(runs.map(run => run.binder)).toEqual(['Hold', 'Blue', 'Hold'])
    expect(runs.flatMap(run => run.tasks.map(task => task.id))).toEqual([1, 2, 3])
  })
})
