import { describe, expect, it } from 'vitest'
import {
  buildSortLiveSession,
  checkBlockers,
  chooseSortQuestions,
  groupPlanTasks,
  holoSortQuestions,
  initialSortStage,
  isStayingSortRecord,
  orderedHoldSortRecord,
  noSuggestionSortItems,
  normalizeSortSetup,
  nextSortStage,
  previousSortStage,
  sortCheckCardCount,
  sortRecognizedSummary,
  sortScanCheckRows,
  placeSortQuestions,
  sortFilingPayload,
  sortItemsToFile,
  sortSetupPayload,
  sortSetupReady,
  stageBlocked,
  unsureSortItems,
  SORT_STAGES,
} from './sortCards'

const setup = {
  holdBinderId: 3,
  boxBinderId: 5,
  variant: 'Reverse Holo',
  condition: 'NM',
  room: 8,
}

describe('sort new cards helpers', () => {
  it('summarises scanner context from whatever fields exist', () => {
    expect(sortRecognizedSummary({
      recognized: { name: 'Primeape', set_code: 'ME05', number: '043', rarity: 'Common' },
    })).toEqual({ name: 'Primeape', meta: 'ME05 · #043 · Common' })
    expect(sortRecognizedSummary({
      recognized: { name_en: 'Seen', number_local: '12' },
    })).toEqual({ name: 'Seen', meta: '#12' })
    expect(sortRecognizedSummary({
      recognized: { text: 'blurry text' },
    })).toEqual({ name: 'blurry text', meta: '' })
    expect(sortRecognizedSummary({
      recognized: {},
      matches: [{ name: 'Fallback' }],
    })).toEqual({ name: 'Fallback', meta: '' })
    expect(sortRecognizedSummary(null)).toEqual({ name: '', meta: '' })
  })

  it('builds scan-check rows in first-scanned-first order with detected cards and gaps', () => {
    const items = [
      {
        id: 3, position: 2, status: 'done', resolved: false, matches: [],
        captureDefaults: { variant: 'Normal', condition: 'NM' },
        recognized: { name: 'Seen Third', set_code: 'SV1', number: '7' },
      },
      {
        id: 1, position: 0, status: 'done', resolved: false,
        matches: [{ id: 'card-a' }], captureDefaults: { variant: 'Holo', condition: 'LP' },
        recognized: {},
      },
      {
        id: 2, position: 1, status: 'failed', resolved: true,
        reviewOutcome: { result: 'dismissed' }, matches: [],
        captureDefaults: { variant: 'Normal', condition: 'NM' },
        recognized: {},
      },
    ]
    const verdicts = {
      1: {
        card_id: 'card-a', name: 'First Found', set_id: 'ME05', number: '043',
        variant: 'Holo', condition: 'LP', verdict: 'new',
      },
    }
    const rows = sortScanCheckRows(items, verdicts)
    expect(rows.map(row => row.item.id)).toEqual([1, 2, 3])
    expect(rows.map(row => row.photoNumber)).toEqual([1, 2, 3])
    expect(rows[0]).toMatchObject({
      detected: true, name: 'First Found', meta: 'ME05 · #043',
      variant: 'Holo', condition: 'LP',
    })
    expect(rows[1]).toMatchObject({
      detected: false, dismissed: true, name: '', meta: '',
    })
    expect(rows[2]).toMatchObject({
      detected: false, name: '', meta: '', contextName: 'Seen Third',
    })
    expect(rows.filter(row => row.detected)).toHaveLength(1)
    expect(rows.filter(row => !row.detected)).toHaveLength(2)
  })

  it('finds unanswered photos with no card suggestions', () => {
    const items = [
      { id: 1, status: 'done', resolved: false, matches: [], position: 0 },
      { id: 2, status: 'failed', resolved: false, matches: [], position: 1 },
      { id: 3, status: 'done', resolved: false, matches: [{ id: 'card' }], position: 2 },
      { id: 4, status: 'done', resolved: true, matches: [], position: 3 },
      { id: 5, status: 'done', resolved: false, matches: [], position: 4 },
      { id: 6, status: 'pending', resolved: false, matches: [], position: 5 },
    ]
    expect(noSuggestionSortItems(items, { 5: { card_id: 'chosen' } }).map(item => item.id))
      .toEqual([1, 2])
    expect(noSuggestionSortItems(items, {})).toHaveLength(3)
    expect(noSuggestionSortItems(null, null)).toEqual([])
  })

  it('keeps non-blocking recommended duplicate questions out of the blocked count', () => {
    const view = {
      items: [{ id: 1, status: 'done', resolved: true, recognized: {} }],
      questions: [
        {
          id: 'duplicate:1', type: 'duplicate', item_id: 1, item_ids: [1, 2],
          blocking: false, recommended_item_id: 1, options: [{ item_id: 1 }, { item_id: 2 }],
        },
        {
          id: 'duplicate:3', type: 'duplicate', item_id: 3, item_ids: [3, 4],
          blocking: true, recommended_item_id: null, options: [{ item_id: 3 }, { item_id: 4 }],
        },
      ],
    }
    expect(chooseSortQuestions(view).map(question => question.id)).toEqual(['duplicate:3'])
    expect(stageBlocked(view, 'choose')).toBe(true)
    const answered = {
      ...view,
      questions: [{ ...view.questions[1], blocking: false }],
    }
    expect(chooseSortQuestions(answered)).toEqual([])
    expect(stageBlocked(answered, 'choose')).toBe(false)
  })

  it('keeps option keys out of the sort setup payload', () => {
    const payload = sortSetupPayload({
      ...setup,
      special: { enabled: true, ex: true, rare: true, art: true, ace: true, pikachu: true, holo: true },
      character: true,
      regional: true,
    })
    expect(payload).toEqual({
      holdBinderId: 3, boxBinderId: 5, variant: 'Reverse Holo', condition: 'NM', room: 8,
    })
    expect(Object.keys(payload)).not.toContain('special')
    expect(Object.keys(payload)).not.toContain('character')
    expect(Object.keys(payload)).not.toContain('regional')
  })

  it('normalises the setup and builds a sort-mode Live scan session without touching Live scan setup', () => {
    expect(normalizeSortSetup({})).toEqual({
      holdBinderId: null, boxBinderId: null, variant: '', condition: 'NM', room: 4,
    })
    expect(normalizeSortSetup({
      holdBinderId: '3', boxBinderId: 5, variant: 'Holo', condition: 'LP', room: '12', extra: 'x',
    })).toEqual({ holdBinderId: 3, boxBinderId: 5, variant: 'Holo', condition: 'LP', room: 12 })
    expect(sortSetupPayload(setup)).toEqual({
      holdBinderId: 3, boxBinderId: 5, variant: 'Reverse Holo', condition: 'NM', room: 8,
    })
    expect(sortSetupReady(setup)).toBe(true)
    expect(sortSetupReady({ ...setup, boxBinderId: 3 })).toBe(false)
    expect(buildSortLiveSession(setup, { lang: 'ja' })).toEqual({
      binderId: '3',
      lang: 'ja',
      variant: 'Reverse Holo',
      condition: 'NM',
      owned: { levels: [], scope: 'collection', binderIds: [] },
      setAside: { minValue: null, artists: [] },
      duplicates: 'off',
      setHint: null,
      setHintName: null,
    })
  })

  it('unsure items exclude agreed scans, resolutions and chosen candidates', () => {
    const agreed = {
      id: 1, position: 0, status: 'done', resolved: false,
      matches: [{ id: 'a' }],
      recognized: { _agreement: { agrees: true, cardId: 'a' } },
    }
    const unsure = { id: 2, position: 1, status: 'done', resolved: false, matches: [{ id: 'b' }] }
    const failed = { id: 3, position: 2, status: 'failed', resolved: false, matches: [] }
    const skipped = { id: 4, position: 3, status: 'done', resolved: true, matches: [{ id: 'c' }] }
    const chosen = { id: 5, position: 4, status: 'done', resolved: false, matches: [{ id: 'd' }] }
    const items = [agreed, unsure, failed, skipped, chosen]
    expect(unsureSortItems(items, {}).map(item => item.id)).toEqual([2, 3, 5])
    expect(unsureSortItems(items, { 5: { card_id: 'd' } }).map(item => item.id)).toEqual([2, 3])
  })

  it('resumes at the first unanswered stage and blocks progression on unanswered questions', () => {
    const base = {
      items: [],
      choices: {},
      verdicts: {},
      questions: [],
    }
    expect(initialSortStage({ ...base, questions: [{ type: 'finish', item_id: 1 }] })).toBe('finish')
    expect(initialSortStage({
      ...base,
      questions: [{ type: 'compare', item_id: 1 }],
      choices: { _stage: 'choose' },
    })).toBe('choose')
    expect(initialSortStage({ ...base, verdicts: { 1: { verdict: 'new', copies: [] } } })).toBe('place')
    expect(initialSortStage({
      ...base,
      verdicts: { 1: { verdict: 'swap', copies: [{ copy_id: 'c' }] } },
    })).toBe('choose')
    expect(initialSortStage({ ...base, choices: { _stage: 'place' } })).toBe('place')
    expect(initialSortStage(base, 'check')).toBe('check')
    expect(initialSortStage({
      ...base,
      items: [{ id: 1, status: 'processing' }],
      questions: [{ type: 'finish', item_id: 1 }],
    })).toBe('which_card')
    expect(stageBlocked({ ...base, questions: [{ type: 'compare', item_id: 1 }] }, 'choose')).toBe(true)
    expect(stageBlocked({ ...base, questions: [{ type: 'compare', item_id: 1 }] }, 'check')).toBe(true)
    expect(stageBlocked(base, 'check')).toBe(false)
    const planned = { ...base, plan: { tasks: [{ id: 'put:1' }] } }
    expect(initialSortStage(planned)).toBe('list')
    // A frozen plan resumes at the list by default, or the saved piles/check stage.
    expect(initialSortStage({
      ...planned, questions: [{ type: 'finish', item_id: 1 }],
    })).toBe('list')
    expect(initialSortStage({
      ...planned, choices: { _stage: 'piles' },
    })).toBe('piles')
    expect(initialSortStage(planned, 'piles')).toBe('piles')
    expect(initialSortStage({
      ...planned, choices: { _stage: 'piles' },
    }, 'finish')).toBe('piles')
    expect(initialSortStage({
      ...planned, questions: [{ type: 'finish', item_id: 1 }],
    }, 'finish')).toBe('list')
    expect(nextSortStage('check')).toBe('piles')
    expect(nextSortStage('piles')).toBe('list')
    expect(stageBlocked(planned, 'piles')).toBe(false)
    expect(stageBlocked(planned, 'list')).toBe(false)
    expect(stageBlocked(base, 'list')).toBe(true)
    expect(initialSortStage({ ...base, questions: [{ type: 'missing_card', item_id: 2 }] })).toBe('which_card')
    expect(stageBlocked({ ...base, questions: [{ type: 'missing_card', item_id: 2 }] }, 'which_card')).toBe(true)
  })

  it('places the scan check between finish and choose without blocking and keeps saved stages', () => {
    const base = { items: [], choices: {}, verdicts: {}, questions: [] }
    const withItems = {
      ...base,
      items: [{
        id: 1, position: 0, status: 'done', resolved: false,
        matches: [{ id: 'card-a' }],
        recognized: { _agreement: { agrees: true, cardId: 'card-a' } },
      }],
    }
    expect(SORT_STAGES.indexOf('scan_check')).toBe(2)
    expect(nextSortStage('finish')).toBe('scan_check')
    expect(nextSortStage('scan_check')).toBe('choose')
    expect(previousSortStage('scan_check')).toBe('finish')
    expect(stageBlocked(withItems, 'scan_check')).toBe(false)
    expect(stageBlocked({
      ...withItems,
      questions: [{ type: 'compare', item_id: 1 }],
    }, 'scan_check')).toBe(false)
    // A fresh sort after identification lands on the scan check.
    expect(initialSortStage(withItems)).toBe('scan_check')
    // Saved sorts at an existing stage keep opening there.
    expect(initialSortStage({ ...withItems, choices: { _stage: 'choose' } })).toBe('choose')
    expect(initialSortStage({ ...withItems, choices: { _stage: 'finish' } })).toBe('finish')
  })

  it('orders finish, then holo, then choose questions and treats an open holo question like finish', () => {
    const base = { items: [], choices: {}, verdicts: {}, questions: [] }
    const finish = { type: 'finish', item_id: 1 }
    const holo = { id: 'holo', type: 'holo', item_id: 1, item_ids: [1, 2] }
    const compare = { type: 'compare', item_id: 1 }
    const all = { ...base, questions: [finish, holo, compare] }
    expect(holoSortQuestions(all)).toEqual([holo])
    expect(initialSortStage({ ...all, questions: [finish, holo, compare] })).toBe('finish')
    expect(initialSortStage({ ...base, questions: [holo, compare] })).toBe('finish')
    expect(initialSortStage({ ...base, questions: [compare] })).toBe('choose')
    expect(stageBlocked({ ...base, questions: [holo] }, 'finish')).toBe(true)
    expect(stageBlocked({ ...base, questions: [holo] }, 'check')).toBe(true)
    // Answered holos leave no open question, so the stage is no longer blocked.
    expect(stageBlocked({ ...base, questions: [] }, 'finish')).toBe(false)
    expect(stageBlocked({ ...base, questions: [] }, 'check')).toBe(false)
    // Control: without holos the stages behave exactly as before.
    expect(stageBlocked({ ...base, questions: [compare] }, 'finish')).toBe(false)
    expect(initialSortStage({ ...base, questions: [] }, 'check')).toBe('check')
  })

  it('blocks place on an unanswered colour question and not on an answered one', () => {
    const base = { items: [], choices: {}, verdicts: {}, questions: [] }
    const colour = {
      id: 'colour:7', type: 'colour', item_id: 7, item_ids: [7, 8],
      unit_key: 'unit:7', name: 'Mystery Mon', sections: ['fire', 'water'],
    }
    const view = { ...base, questions: [colour] }
    expect(placeSortQuestions(view)).toEqual([colour])
    expect(initialSortStage(view)).toBe('place')
    expect(stageBlocked(view, 'place')).toBe(true)
    expect(stageBlocked({ ...base, questions: [] }, 'place')).toBe(false)
  })

  it('filing helpers add only unresolved scans once with the chosen binder, finish and condition', () => {
    const view = {
      items: [
        { id: 1, position: 0, status: 'done', resolved: false, matches: [{ id: 'card-a_en', tcg_card_id: 'card-a' }] },
        { id: 2, position: 1, status: 'processing', resolved: false },
        { id: 3, position: 2, status: 'done', resolved: true },
        { id: 4, position: 3, status: 'done', resolved: false, matches: [{ id: 'card-b_en', tcg_card_id: 'card-b' }] },
      ],
      verdicts: {
        1: { item_id: 1, card_id: 'card-a_en', tcg_card_id: 'card-a', name: 'A', lang: 'ja', variant: 'Holo', condition: 'LP' },
        4: { item_id: 4, card_id: 'card-b_en', tcg_card_id: null, name: 'B', lang: 'en', variant: 'Normal', condition: 'NM' },
      },
    }
    const toFile = sortItemsToFile(view)
    expect(toFile.map(entry => entry.item.id)).toEqual([1, 4])
    expect(sortFilingPayload(toFile[0].record, toFile[0].item, setup)).toEqual({
      card_id: 'card-a_en',
      confirmed_card_id: 'card-a',
      quantity: 1,
      condition: 'LP',
      variant: 'Holo',
      printing_details: [],
      lang: 'ja',
      binder_id: 3,
      review_group: 'needsReview',
    })
    expect(sortFilingPayload(toFile[1].record, toFile[1].item, setup).confirmed_card_id).toBe('card-b')
    const auto = {
      id: 9, status: 'done', resolved: false, matches: [{ id: 'card-c_en', tcg_card_id: 'card-c' }],
      recognized: { _agreement: { agrees: true, cardId: 'card-c_en' } },
    }
    expect(sortFilingPayload({ card_id: 'card-c_en', tcg_card_id: 'card-c' }, auto, setup).review_group).toBe('autoApproved')
  })

  it('treats an ordered-section hold as staying and counts only cards with verdicts', () => {
    const held = { item_id: 1, verdict: 'new', ordered: { action: 'hold' }, place: null }
    expect(orderedHoldSortRecord(held)).toBe(true)
    expect(isStayingSortRecord(held)).toBe(true)
    expect(isStayingSortRecord({ verdict: 'new', ordered: { action: 'after' } })).toBe(false)
    expect(isStayingSortRecord({ verdict: 'keep' })).toBe(true)
    expect(isStayingSortRecord(null)).toBe(false)
    expect(sortCheckCardCount({
      items: [
        { id: 1, resolved: true, reviewOutcome: { result: 'dismissed' } },
        { id: 2, resolved: false },
      ],
      verdicts: { 2: { item_id: 2, verdict: 'new' } },
    })).toBe(1)
    expect(sortCheckCardCount({ items: [{ id: 1 }], verdicts: { 1: { item_id: 1 }, 2: { item_id: 2 } } })).toBe(2)
  })

  it('explains every check blocker with the stage that answers it', () => {
    const base = { items: [], choices: {}, verdicts: {}, questions: [] }
    expect(checkBlockers(base)).toEqual([])
    expect(checkBlockers({ ...base, questions: [{ type: 'finish', item_id: 1 }] })).toEqual([
      { stage: 'finish', reason: 'finish', count: 1 },
    ])
    expect(checkBlockers({ ...base, questions: [{ type: 'holo', item_id: 1 }] })).toEqual([
      { stage: 'finish', reason: 'finish', count: 1 },
    ])
    const chooseView = {
      ...base,
      questions: [{ type: 'duplicate', item_id: 1, blocking: true }],
    }
    expect(checkBlockers(chooseView)).toEqual([
      { stage: 'choose', reason: 'choose', count: 1 },
    ])
    expect(stageBlocked(chooseView, 'check')).toBe(true)
    expect(checkBlockers({ ...base, questions: [{ type: 'colour', item_id: 2 }] })).toEqual([
      { stage: 'place', reason: 'place', count: 1 },
    ])
    expect(checkBlockers({
      ...base,
      items: [{ id: 3, status: 'done', resolved: false, matches: [{ id: 'card' }] }],
    })).toEqual([{ stage: 'which_card', reason: 'which_card', count: 1 }])
    expect(checkBlockers({
      ...base,
      items: [{ id: 4, status: 'processing', resolved: false }],
    })).toEqual([{ stage: 'which_card', reason: 'processing', count: 1 }])
    expect(stageBlocked({ ...base, questions: [] }, 'check')).toBe(false)
  })

  it('groups frozen plan tasks by target binder and page', () => {
    const view = {
      plan: {
        tasks: [
          { id: 'put:1', to: { kind: 'pocket', binder_id: 4, page: 1, slot: 2 } },
          { id: 'move:2', to: { kind: 'pocket', binder_id: 4, page: 1, slot: 1 } },
          { id: 'put:3', to: { kind: 'pocket', binder_id: 4, page: 2, slot: 1 } },
          { id: 'box:4', to: { kind: 'box', binder_id: 5 } },
        ],
      },
    }
    const groups = groupPlanTasks(view, [{ id: 4, name: 'Red Binder' }, { id: 5, name: 'Singles Box' }])
    expect(groups.map(group => [group.binderName, group.page, group.tasks.map(task => task.id)])).toEqual([
      ['Red Binder', 1, ['put:1', 'move:2']],
      ['Red Binder', 2, ['put:3']],
      ['Singles Box', null, ['box:4']],
    ])
  })
})
