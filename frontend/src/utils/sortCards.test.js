import { describe, expect, it } from 'vitest'
import {
  buildSortLiveSession,
  chooseSortQuestions,
  groupPlanTasks,
  holoSortQuestions,
  initialSortStage,
  normalizeSortSetup,
  placeSortQuestions,
  sortFilingPayload,
  sortItemsToFile,
  sortSetupPayload,
  sortSetupReady,
  stageBlocked,
  unsureSortItems,
} from './sortCards'

const setup = {
  holdBinderId: 3,
  boxBinderId: 5,
  variant: 'Reverse Holo',
  condition: 'NM',
  room: 8,
}

describe('sort new cards helpers', () => {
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
    // A frozen plan resumes at the list even if a finish question reappears.
    expect(initialSortStage({
      ...planned, questions: [{ type: 'finish', item_id: 1 }],
    })).toBe('list')
    expect(initialSortStage({
      ...planned, questions: [{ type: 'finish', item_id: 1 }],
    }, 'finish')).toBe('list')
    expect(stageBlocked(planned, 'list')).toBe(false)
    expect(stageBlocked(base, 'list')).toBe(true)
    expect(initialSortStage({ ...base, questions: [{ type: 'missing_card', item_id: 2 }] })).toBe('which_card')
    expect(stageBlocked({ ...base, questions: [{ type: 'missing_card', item_id: 2 }] }, 'which_card')).toBe(true)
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
