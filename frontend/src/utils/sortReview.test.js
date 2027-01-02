import { describe, expect, it } from 'vitest'
import {
  answerChoices,
  continueAnywayPlan,
  hasReviewSuggestions,
  initialReviewStep,
  questionSuggestion,
  questionUnanswered,
  reviewDestinationSummary,
  reviewLiveCount,
  reviewQuestionStats,
  reviewQuestions,
  reviewRows,
  skippedQuestionChoices,
  unansweredReviewQuestions,
} from './sortReview'

function item(id, position, overrides = {}) {
  return {
    id,
    position,
    status: 'done',
    resolved: false,
    matches: [],
    recognized: {},
    reviewOutcome: null,
    captureDefaults: { variant: 'Normal', condition: 'NM' },
    has_image: true,
    ...overrides,
  }
}

function record(itemId, position, overrides = {}) {
  return {
    item_id: itemId,
    position,
    card_id: `card-${itemId}_en`,
    name: `Card ${itemId}`,
    lang: 'en',
    rarity: 'Rare',
    variant: 'Normal',
    condition: 'NM',
    section: 'fire',
    verdict: 'new',
    question: null,
    question_id: null,
    reason: null,
    unit_key: `unit:${itemId}`,
    copies: [],
    place: null,
    ...overrides,
  }
}

describe('sort review model', () => {
  it('builds questions in reverse scan order, top of the stack first', () => {
    const items = [
      item(1, 0, { matches: [{ id: 'a_en', name: 'First' }, { id: 'b_en', name: 'Second' }], recognized: {} }),
      item(2, 1, { matches: [{ id: 'c_en', name: 'Middle' }], recognized: { _agreement: { agrees: true, cardId: 'c_en' } } }),
      item(3, 2, { matches: [{ id: 'd_en', name: 'Top' }], recognized: { _agreement: { agrees: true, cardId: 'd_en' } } }),
    ]
    const view = {
      items,
      choices: {},
      verdicts: {
        2: record(2, 1),
        3: record(3, 2, { verdict: 'ask', question: 'finish' }),
      },
      questions: [{
        id: 'finish:3', type: 'finish', item_id: 3,
        options: [{ variant: 'Normal', verdict: 'same' }, { variant: 'Reverse Holo', verdict: 'swap' }],
      }],
      holos: [],
      places: {},
    }
    const questions = reviewQuestions(view)
    expect(questions.map(entry => `${entry.type}:${entry.itemId}`)).toEqual([
      'finish:3',
      'which_card:1',
    ])
    expect(questions[0].options.length).toBe(2)
    expect(questions[1].matches.map(match => match.id)).toEqual(['a_en', 'b_en'])
    expect(questionUnanswered(questions[0])).toBe(true)
    expect(questionUnanswered(questions[1])).toBe(true)
    const stats = reviewQuestionStats(view)
    expect(stats).toEqual({ total: 2, answered: 0, skipped: 0, unanswered: 2 })
  })

  it('covers every question type the backend can raise', () => {
    const items = [
      item(10, 0, { matches: [{ id: 'empty_en' }] }),
      item(11, 1, { matches: [{ id: 'cand_en', name: 'Candidate' }] }),
      item(12, 2, { status: 'failed', matches: [] }),
      item(13, 3, { status: 'failed', matches: [], resolved: true }),
      item(14, 4, { matches: [{ id: 'm_en' }], recognized: { _agreement: { agrees: true, cardId: 'm_en' } } }),
      item(15, 5, { matches: [{ id: 'n_en' }], recognized: { _agreement: { agrees: true, cardId: 'n_en' } } }),
      item(16, 6, { matches: [{ id: 'o_en' }], recognized: { _agreement: { agrees: true, cardId: 'o_en' } } }),
      item(17, 7, { matches: [{ id: 'p_en' }], recognized: { _agreement: { agrees: true, cardId: 'p_en' } } }),
      item(18, 8, { matches: [{ id: 'q_en' }], recognized: { _agreement: { agrees: true, cardId: 'q_en' } } }),
    ]
    const copy = { copy_id: 'copy:1', name: 'Card 14', movable: true, variant: 'Normal', condition: 'NM', location: { kind: 'pocket', binder_id: 4, page: 1, slot: 1 } }
    const view = {
      items,
      choices: {},
      sections: ['fire', 'water'],
      verdicts: {
        12: record(12, 2, { card_id: null, name: 'Missing', verdict: 'missing', question: 'missing_card', reason: 'missing_card' }),
        14: record(14, 4, { verdict: 'ask', question: 'compare', copies: [copy] }),
        15: record(15, 5, { verdict: 'ask', question: 'holo' }),
        16: record(16, 6, { verdict: 'ask', question: 'duplicate', reason: 'duplicate' }),
        17: record(17, 7, { verdict: 'new', question: 'trainer_kind', section: null }),
        18: record(18, 8, { verdict: 'new', question: 'colour', section: null }),
      },
      questions: [
        { id: 'missing_card:12', type: 'missing_card', item_id: 12, name: 'Missing' },
        { id: 'finish:14', type: 'finish', item_id: 14, options: [{ variant: 'Normal', verdict: 'same' }, { variant: 'Holo', verdict: 'swap' }] },
        { id: 'holo', type: 'holo', item_id: 15, item_ids: [15] },
        { id: 'duplicate:16', type: 'duplicate', item_id: 16, item_ids: [16, 19], options: [{ item_id: 16, variant: 'Normal', condition: 'NM' }, { item_id: 19, variant: 'Holo', condition: 'LP' }], recommended_item_id: null },
        { id: 'compare:14', type: 'compare', item_id: 14, copy_id: copy.copy_id },
        { id: 'keep_both:15', type: 'keep_both', item_id: 15 },
        { id: 'choose_copy:17', type: 'choose_copy', item_id: 17, options: [copy] },
        { id: 'section:17', type: 'trainer_kind', item_id: 17, name: 'Card 17' },
        { id: 'colour:unit:18', type: 'colour', item_id: 18, item_ids: [18], unit_key: 'unit:18', name: 'Card 18', sections: ['fire', 'water'] },
        { id: 'ordered_slot', type: 'ordered_slot', item_id: 18, item_ids: [18], rows: [{ item_id: 18, name: 'Card 18', label: 'Kanto', page: 1, slot: 2, chosen: null, after: { binder_id: 4, page: 1, slot: 3 } }] },
        { id: 'spare:unit:18', type: 'spare', item_id: 18, item_ids: [18], section: 'fire', spare: { binder_id: 4, page: 2 } },
      ],
      holos: [{ item_id: 15, special: null }],
      places: {},
    }
    const types = new Set(reviewQuestions(view).map(entry => entry.type))
    for (const type of [
      'missing_card', 'finish', 'holo', 'duplicate', 'compare', 'keep_both',
      'choose_copy', 'ordered_slot', 'spare', 'trainer_kind', 'colour', 'empty', 'which_card',
    ]) {
      expect(types.has(type), type).toBe(true)
    }
    const finished = reviewQuestions(view).find(entry => entry.type === 'finish')
    expect(questionSuggestion(finished)).toBe('Holo')
    expect(hasReviewSuggestions(view)).toBe(true)
    const duplicate = reviewQuestions(view).find(entry => entry.type === 'duplicate')
    expect(duplicate.question.options.length).toBe(2)
  })

  it('reads explicit skip state from the saved job choices across reloads', () => {
    const view = {
      items: [item(1, 0), item(2, 1), item(3, 2)],
      choices: {
        1: { skipped: true, skipped_question: 'finish' },
        2: { skipped: true, skipped_question: 'compare' },
        3: { skipped: true, skipped_question: 'which_card', card_id: 'card-3_en' },
      },
      verdicts: {
        1: record(1, 0, { verdict: 'stay', reason: 'skipped', skipped: true, skipped_question: 'finish' }),
        2: record(2, 1, { verdict: 'stay', reason: 'skipped', skipped: true, skipped_question: 'compare', copies: [] }),
        3: record(3, 2, { verdict: 'stay', reason: 'skipped', skipped: true, skipped_question: 'which_card' }),
      },
      questions: [],
      holos: [],
      places: {},
    }
    const questions = reviewQuestions(view)
    expect(questions.every(entry => entry.skipped === true)).toBe(true)
    expect(questions.map(entry => entry.type).sort()).toEqual(['compare', 'finish', 'which_card'])
    expect(reviewQuestionStats(view)).toEqual({ total: 3, answered: 0, skipped: 3, unanswered: 0 })
    expect(unansweredReviewQuestions(view)).toEqual([])
  })

  it('warns about unanswered questions separately from explicit skips', () => {
    const view = {
      items: [
        item(1, 0, { matches: [{ id: 'card-1_en' }] }),
        item(2, 1, { matches: [] }),
        item(3, 2, { matches: [{ id: 'card-3_en' }, { id: 'card-9_en' }] }),
        item(4, 3, { matches: [{ id: 'card-4_en' }] }),
      ],
      choices: {
        2: { skipped: true, skipped_question: 'empty' },
        4: { skipped: true, skipped_question: 'which_card', card_id: 'card-4_en' },
      },
      verdicts: {
        4: record(4, 3, { verdict: 'stay', reason: 'skipped', skipped: true, skipped_question: 'which_card' }),
      },
      questions: [],
      holos: [],
      places: {},
    }
    const stats = reviewQuestionStats(view)
    expect(stats.skipped).toBe(2)
    expect(stats.unanswered).toBe(2)
    const open = unansweredReviewQuestions(view)
    expect(open.map(entry => `${entry.type}:${entry.itemId}`).sort()).toEqual(['which_card:1', 'which_card:3'])
    const plan = continueAnywayPlan(view)
    expect(plan.count).toBe(2)
    expect(plan.choices['1'].skipped).toBe(true)
    expect(plan.choices['1'].skipped_question).toBe('which_card')
    expect(plan.choices['3'].skipped).toBe(true)
    expect(plan.choices['2']).toBeUndefined()
    expect(plan.choices['4']).toBeUndefined()
    // Empty scans skipped through the warning are left out.
    expect(plan.dismiss).toEqual([])
  })

  it('dismisses skipped empty and missing scans so they are left out', () => {
    const view = {
      items: [
        item(5, 0, { matches: [] }),
        item(6, 1, { matches: [], resolved: true }),
      ],
      choices: {},
      verdicts: {
        6: record(6, 1, { card_id: null, verdict: 'missing', question: 'missing_card', reason: 'missing_card' }),
      },
      questions: [{ id: 'missing_card:6', type: 'missing_card', item_id: 6, name: 'Gone' }],
      holos: [],
      places: {},
    }
    const plan = continueAnywayPlan(view)
    expect(plan.dismiss.sort()).toEqual([5, 6])
    expect(plan.choices['5']).toEqual({ skipped: true, skipped_question: 'empty' })
    expect(plan.choices['6']).toEqual({ skipped: true, skipped_question: 'missing_card' })
  })

  it('answers clear a previous skip and build the expected choice patches', () => {
    const base = { skipped: true, skipped_question: 'finish' }
    expect(answerChoices({ type: 'finish', itemId: 7 }, 'Holo')).toEqual({
      7: { variant: 'Holo', skipped: null, skipped_question: null },
    })
    expect(answerChoices({ type: 'holo', itemId: 7 }, false)).toEqual({
      7: { special: false, skipped: null, skipped_question: null },
    })
    expect(answerChoices({ type: 'which_card', itemId: 7 }, 'card-x')).toEqual({
      7: { card_id: 'card-x', skipped: null, skipped_question: null },
    })
    expect(answerChoices({
      type: 'duplicate', itemId: 7, itemIds: [7, 8],
    }, 8)).toEqual({
      7: { duplicate_winner: 8, skipped: null, skipped_question: null },
      8: { skipped: null, skipped_question: null },
    })
    expect(answerChoices({ type: 'compare', itemId: 7 }, 'keep')).toEqual({
      7: { decision: 'keep', copy_id: null, skipped: null, skipped_question: null },
    })
    expect(answerChoices({ type: 'colour', itemId: 7, itemIds: [7, 8] }, 'water')).toEqual({
      7: { section: 'water', skipped: null, skipped_question: null },
    })
    expect(answerChoices({ type: 'ordered_slot', itemId: 7 }, 'after')).toEqual({
      7: { ordered_action: 'after', skipped: null, skipped_question: null },
    })
    expect(skippedQuestionChoices({ type: 'duplicate', itemId: 7, itemIds: [7, 8] })).toEqual({
      7: { skipped: true, skipped_question: 'duplicate' },
      8: { skipped: true, skipped_question: 'duplicate' },
    })
    expect(base.skipped).toBe(true)
  })

  it('groups rows in stack order with live count, destination and wanted flags', () => {
    const rowsView = {
      items: [
        item(1, 0, { matches: [{ id: 'card-1_en' }] }),
        item(2, 1, { matches: [{ id: 'card-2_en' }] }),
        item(3, 2, { matches: [{ id: 'card-3_en' }], resolved: true, reviewOutcome: { result: 'dismissed' } }),
        item(4, 3, { matches: [{ id: 'card-4_en' }] }),
      ],
      choices: {},
      verdicts: {
        1: record(1, 0, { wanted: true, place: { binder_id: 4, page: 1, slots: [1] } }),
        2: record(2, 1, { wishlisted: true, verdict: 'keep' }),
        4: record(4, 3, { reason: 'skipped', skipped: true, verdict: 'stay' }),
      },
      questions: [],
      holos: [],
      places: {},
    }
    const rows = reviewRows(rowsView)
    expect(rows.map(row => row.id)).toEqual([4, 3, 2, 1])
    expect(rows.find(row => row.id === 4).live).toBe(true)
    expect(rows.find(row => row.id === 3).live).toBe(false)
    expect(rows.find(row => row.id === 3).dismissed).toBe(true)
    expect(reviewLiveCount(rowsView)).toBe(3)
    expect(rows.find(row => row.id === 1).wanted).toBe(true)
    expect(rows.find(row => row.id === 2).wishlisted).toBe(true)
    const binders = new Map([[4, { id: 4, name: 'Red Binder' }]])
    const summary = reviewDestinationSummary(rows, {
      bindersById: binders, holdId: 3, holdName: 'Starting Binder', boxId: 5, boxName: 'Singles Box',
    })
    expect(summary.find(group => group.key === 'binder:4').count).toBe(1)
    expect(summary.find(group => group.key === 'hold:3').count).toBe(2)
  })

  it('keeps explicit section and spare answers changeable after their question is gone', () => {
    const view = {
      items: [item(1, 0, { resolved: true }), item(2, 1, { resolved: true })],
      choices: {
        1: { section: 'water' },
        2: { accept_spare: true },
      },
      verdicts: {
        1: record(1, 0, { verdict: 'new', place: { binder_id: 4, page: 1, slots: [1] } }),
        2: record(2, 1, { verdict: 'new', place: { binder_id: 4, page: 2, slots: [1] } }),
      },
      questions: [],
      sections: ['fire', 'water'],
      holos: [],
      places: {},
    }
    const questions = reviewQuestions(view)
    expect(questions.map(entry => entry.key).sort()).toEqual(['section:1', 'spare:2'])
    expect(questions.every(entry => entry.answered)).toBe(true)
    expect(questions.find(entry => entry.key === 'section:1').answerValue).toBe('water')
    expect(questions.find(entry => entry.key === 'spare:2').answerValue).toBe(true)
    expect(reviewQuestionStats(view)).toEqual({ total: 2, answered: 2, skipped: 0, unanswered: 0 })
  })

  it('opens old saved stages and frozen plans sensibly', () => {
    const base = { items: [item(1, 0)], choices: {}, verdicts: {}, questions: [] }
    expect(initialReviewStep({ ...base, items: [{ id: 1, status: 'processing' }] })).toBe('scan')
    expect(initialReviewStep({ ...base, choices: { _stage: 'scan_check' } })).toBe('review')
    expect(initialReviewStep({ ...base, choices: { _stage: 'choose' } })).toBe('review')
    expect(initialReviewStep({ ...base, choices: { _stage: 'check' } })).toBe('review')
    const planned = { ...base, plan: { tasks: [{ id: 'put:1' }] } }
    expect(initialReviewStep(planned)).toBe('put_away')
    expect(initialReviewStep(planned, { finishRequested: true })).toBe('put_away')
    expect(initialReviewStep({ ...planned, choices: { _stage: 'piles' } })).toBe('piles')
    expect(initialReviewStep({ ...planned, choices: { _stage: 'check' } })).toBe('piles')
    expect(initialReviewStep({ ...planned, choices: { _stage: 'list' } })).toBe('put_away')
    expect(initialReviewStep({ ...planned, choices: { _stage: 'choose' } })).toBe('put_away')
  })
})
