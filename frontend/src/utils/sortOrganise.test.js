import { describe, expect, it } from 'vitest'

import {
  changedReason,
  colourAnswerKey,
  firstAfterBlocker,
  groupOrganiseTasks,
  groupProgress,
  holoCopyId,
  movesOthersList,
  orderedOfferChoice,
  orderedOfferKey,
  orderedOfferOptions,
  orderedOfferRecommendedCopyId,
  orderedOfferSelectedCopyId,
  orderedOffersList,
  orderedSwapPayload,
  organiseProgress,
  previewTaskCount,
  taskAfterIds,
  taskMap,
  tickSet,
} from './sortOrganise'

function task(id, from, extra = {}) {
  return { id, card: { name: id }, copy: { name: id }, from, to: {}, ...extra }
}

describe('sortOrganise helpers', () => {
  it('normalises ticks from arrays, Sets and objects', () => {
    expect([...tickSet(['a', 'b'])]).toEqual(['a', 'b'])
    expect([...tickSet(new Set([1, 2]))]).toEqual(['1', '2'])
    expect([...tickSet({ x: true, y: 'reason' })]).toEqual(['x', 'y'])
    expect([...tickSet(null)]).toEqual([])
  })

  it('groups by current binder and page, with Not placed last', () => {
    const binders = [
      { id: 3, name: 'Red Binder' },
      { id: 4, name: 'Blue Binder' },
    ]
    const tasks = [
      task('t-not', { kind: 'not_placed', binder_id: 3 }),
      task('t-blue', { kind: 'pocket', binder_id: 4, page: 1, slot: 1 }),
      task('t-red-4', { kind: 'pocket', binder_id: 3, page: 4, slot: 1 }),
      task('t-red-2', { kind: 'pocket', binder_id: 3, page: 2, slot: 2 }),
    ]
    const groups = groupOrganiseTasks(tasks, { binders })
    expect(groups.map(group => group.key)).toEqual([
      'pocket:3:2',
      'pocket:3:4',
      'pocket:4:1',
      'not_placed:3',
    ])
    expect(groups[0].tasks.map(item => item.id)).toEqual(['t-red-2'])
    expect(groups[3]).toMatchObject({
      binderName: 'Red Binder', page: null, notPlaced: true,
    })
  })

  it('uses the location binder name when the binder list is not loaded', () => {
    const groups = groupOrganiseTasks([
      task('t-one', { kind: 'pocket', binder_id: 9, binder_name: 'Green Binder', page: 1 }),
    ])
    expect(groups[0].binderName).toBe('Green Binder')
    expect(groups[0].page).toBe(1)
  })

  it('counts progress and group completion', () => {
    const tasks = [task('a', {}), task('b', {}), task('c', {})]
    expect(organiseProgress(tasks, ['a', 'c'])).toEqual({ done: 2, total: 3 })
    const group = { tasks: tasks.slice(0, 2) }
    expect(groupProgress(group, new Set(['a']))).toEqual({ done: 1, total: 2, complete: false })
    expect(groupProgress(group, ['a', 'b'])).toEqual({ done: 2, total: 2, complete: true })
    // Control: an empty group is never "complete".
    expect(groupProgress({ tasks: [] }, [])).toEqual({ done: 0, total: 0, complete: false })
  })

  it('finds the first unticked after blocker and ignores ticked or unknown ids', () => {
    const blockers = [task('first', {}), task('second', {})]
    const byId = taskMap(blockers)
    const dependent = task('later', {}, { after: ['missing', 'first', 'second'] })
    expect(taskAfterIds(dependent)).toEqual(['missing', 'first', 'second'])
    expect(firstAfterBlocker(dependent, byId, new Set())?.id).toBe('first')
    expect(firstAfterBlocker(dependent, byId, new Set(['first']))?.id).toBe('second')
    expect(firstAfterBlocker(dependent, byId, new Set(['first', 'second']))).toBeNull()
    expect(firstAfterBlocker(dependent, byId, new Set(['missing']))?.id).toBe('first')
    // Control: a task without `after` is never blocked.
    expect(firstAfterBlocker(task('free', {}), byId, new Set())).toBeNull()
  })

  it('reads changed reasons from the tick answer map', () => {
    expect(changedReason('t1', { t1: 'pocket_changed' })).toBe('pocket_changed')
    expect(changedReason('t1', { t1: true })).toBe(true)
    expect(changedReason('t1', { t1: false })).toBeNull()
    expect(changedReason('t2', { t1: 'pocket_changed' })).toBeNull()
    // Control: false and an empty map report no change.
    expect(changedReason('t1', {})).toBeNull()
  })

  it('derives preview helpers', () => {
    expect(holoCopyId({ copy_id: 'copy:1' })).toBe('copy:1')
    expect(holoCopyId({ id: 7 })).toBe('7')
    expect(holoCopyId(null)).toBe('')
    expect(colourAnswerKey({ key: 'line-1', lang: 'en' })).toBe('line-1:en')
    expect(colourAnswerKey({ line_id: 'line-2', lang: 'ja' })).toBe('line-2:ja')
    expect(previewTaskCount({ place: 3, box: 1, hold: 2, left: 9 })).toBe(6)
    expect(previewTaskCount(null)).toBe(0)
    expect(movesOthersList([{ name: 'A' }])).toHaveLength(1)
    expect(movesOthersList({ cards: [{ name: 'B' }] })).toHaveLength(1)
    expect(movesOthersList(null)).toEqual([])
  })

  it('reads ordered swap offers and derives their answers', () => {
    const offers = orderedOffersList({
      ordered_offers: [
        { copy_id: 'copy:a', choice: 'swap' },
        null,
        { id: 7, choice: null },
      ],
    })
    expect(offers).toHaveLength(2)
    expect(orderedOffersList(null)).toEqual([])
    expect(orderedOffersList({ ordered_offers: 'bad' })).toEqual([])
    expect(orderedOffersList({})).toEqual([])
    expect(orderedOfferKey(offers[0])).toBe('copy:a')
    expect(orderedOfferKey(offers[1])).toBe('7')
    expect(orderedOfferKey(null)).toBe('')

    // Local answers win over the server echo; unanswered remains null.
    expect(orderedOfferChoice(offers[0], {})).toBe('swap')
    expect(orderedOfferChoice(offers[0], { 'copy:a': 'keep' })).toBe('keep')
    expect(orderedOfferChoice(offers[1], { '7': 'swap' })).toBe('swap')
    expect(orderedOfferChoice(offers[1], {})).toBeNull()
    // Control: invalid values are ignored.
    expect(orderedOfferChoice({ copy_id: 'x', choice: 'maybe' }, { x: 'nope' })).toBeNull()
    expect(orderedOfferChoice(null, null)).toBeNull()
  })

  it('sends only answered ordered swaps in the request payload', () => {
    expect(orderedSwapPayload({ a: 'swap', b: 'keep', c: null, d: 'maybe' }))
      .toEqual({ a: 'swap', b: 'keep' })
    expect(orderedSwapPayload(null)).toEqual({})
    expect(orderedSwapPayload(['swap'])).toEqual({})
    expect(orderedSwapPayload({ a: null })).toEqual({})
  })

  it('lists distinguishable offer options and derives the selected copy', () => {
    const offer = {
      copy_id: 'copy:a',
      options: [
        { copy_id: 'copy:a', condition: 'NM' },
        { copy_id: 'copy:b', condition: 'Mint' },
      ],
      recommended_copy_id: 'copy:b',
    }
    expect(orderedOfferOptions(offer).map(option => option.copy_id)).toEqual(['copy:a', 'copy:b'])
    expect(orderedOfferRecommendedCopyId(offer)).toBe('copy:b')
    expect(orderedOfferSelectedCopyId(offer, {}, {})).toBe('copy:b')
    expect(orderedOfferSelectedCopyId(offer, {}, { 'copy:a': 'copy:a' })).toBe('copy:a')
    expect(orderedOfferSelectedCopyId(offer, { 'copy:a': 'swap' }, {})).toBe('copy:a')
    expect(orderedOfferSelectedCopyId(offer, { 'copy:a': 'keep' }, {})).toBe('copy:b')
    expect(orderedOfferChoice(offer, { 'copy:a': 'swap' })).toBe('swap')
    expect(orderedOfferChoice(offer, { 'copy:a': 'keep' })).toBe('keep')
    // Equal-rank options have no default selection until the user picks one.
    const equal = { ...offer, recommended_copy_id: null }
    expect(orderedOfferSelectedCopyId(equal, {}, {})).toBeNull()
    expect(orderedOfferSelectedCopyId(equal, {}, { 'copy:a': 'copy:a' })).toBe('copy:a')
    // Single-option offers keep their existing shape.
    const single = { copy_id: 'only', card: { name: 'Demo' }, from: { page: 1 } }
    expect(orderedOfferOptions(single).map(option => option.copy_id)).toEqual(['only'])
    expect(orderedOfferSelectedCopyId(single, {}, {})).toBe('only')
    expect(orderedOfferOptions(null)).toEqual([])
  })
})
