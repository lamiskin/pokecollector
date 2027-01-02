import { describe, expect, it } from 'vitest'

import {
  answerNeedsLook,
  formatSortAnswerErrorInfo,
  groupSortAnswers,
  sortAnswerControlForTypes,
  sortAnswerControlModel,
  sortAnswerErrorInfo,
  sortAnswerStageForTypes,
} from './sortAnswers.js'

function answer(itemId, position, extra = {}) {
  return {
    item_id: itemId,
    position,
    status: 'done',
    name: `Card ${itemId}`,
    verdict: 'new',
    editable: true,
    locked: false,
    ticked: false,
    ...extra,
  }
}

describe('groupSortAnswers', () => {
  it('puts needs-a-look answers first and the rest in scan order', () => {
    const answers = [
      answer(30, 2),
      answer(10, 0, { verdict: 'ask', question: 'compare' }),
      answer(20, 1),
      answer(40, 3, { status: 'failed' }),
      answer(50, 4, { verdict: 'missing', reason: 'missing_card' }),
    ]
    const grouped = groupSortAnswers(answers)
    expect(grouped.groups.map(group => group.key)).toEqual(['look', 'rest'])
    expect(grouped.groups[0].entries.map(entry => entry.item_id)).toEqual([10, 40, 50])
    expect(grouped.groups[1].entries.map(entry => entry.item_id)).toEqual([20, 30])
    expect(grouped.counts).toEqual({ all: 5, look: 3, locked: 0 })
  })

  it('breaks position ties by item id deterministically and filters subsets', () => {
    const answers = [
      answer(9, 1),
      answer(3, 1),
      answer(7, 0, { verdict: 'ask', editable: false, locked: true }),
    ]
    expect(groupSortAnswers(answers, 'all').groups[1].entries.map(entry => entry.item_id))
      .toEqual([3, 9])
    expect(groupSortAnswers(answers, 'look').groups).toHaveLength(1)
    expect(groupSortAnswers(answers, 'look').groups[0].entries.map(entry => entry.item_id))
      .toEqual([7])
    expect(groupSortAnswers(answers, 'locked').groups[0].entries.map(entry => entry.item_id))
      .toEqual([7])
    expect(groupSortAnswers([], 'look')).toEqual({
      groups: [],
      counts: { all: 0, look: 0, locked: 0 },
    })
  })

  it('recognises open questions, failed scans and missing cards as needing a look', () => {
    expect(answerNeedsLook(answer(1, 0, { question: 'holo' }))).toBe(true)
    expect(answerNeedsLook(answer(2, 1, { status: 'failed' }))).toBe(true)
    expect(answerNeedsLook(answer(3, 2, { reason: 'missing_card' }))).toBe(true)
    expect(answerNeedsLook(answer(4, 3, { verdict: 'ask' }))).toBe(true)
    expect(answerNeedsLook(answer(5, 4))).toBe(false)
  })
})

describe('sortAnswerErrorInfo and formatting', () => {
  const t = key => ({
    'sortCards.guide.newCard': 'New card',
    'sortCards.answers.errors.ticked': 'Ticked refusal for {name}',
    'sortCards.answers.errors.blocked': 'Blocked refusal for {name}',
    'sortCards.answers.errors.needsQuestion': '{name}: needs {questions} first',
    'sortCards.answers.errors.filed': 'Filed refusal for {name}',
    'sortCards.answers.errors.staleRev': 'Stale reload',
    'sortCards.answers.errors.closed': 'Closed refusal',
    'sortCards.answers.errors.generic': 'Generic refusal',
    'sortCards.answers.questions.holo': 'whether the holo is special',
    'sortCards.answers.questions.finish': 'the finish',
    'sortCards.answers.questions.another': 'the new question',
  }[key] || key)

  const error = status => detail => ({ response: { status, data: { detail } } })

  it('maps every answer refusal code to plain words', () => {
    expect(formatSortAnswerErrorInfo(
      sortAnswerErrorInfo(error(409)({ code: 'sort_answer_ticked', message: 'raw' }), { itemName: 'Pup' }),
      t,
    )).toBe('Ticked refusal for Pup')
    expect(formatSortAnswerErrorInfo(
      sortAnswerErrorInfo(error(409)({ code: 'sort_answer_blocked', message: 'raw' }), { itemName: 'Pup' }),
      t,
    )).toBe('Blocked refusal for Pup')
    expect(formatSortAnswerErrorInfo(
      sortAnswerErrorInfo(error(409)({ code: 'stale_rev', message: 'raw' })),
      t,
    )).toBe('Stale reload')
    expect(formatSortAnswerErrorInfo(
      sortAnswerErrorInfo(error(409)({ code: 'sort_answer_filed', message: 'Product is linked.' }), { itemName: 'Pup' }),
      t,
    )).toBe('Product is linked.')
    expect(formatSortAnswerErrorInfo(
      sortAnswerErrorInfo(error(500)('Server broke')),
      t,
    )).toBe('Server broke')
  })

  it('carries the new question details and names the missing question', () => {
    const info = sortAnswerErrorInfo(error(409)({
      code: 'sort_answer_needs_question',
      message: 'needs an answer',
      item_id: 42,
      question_ids: ['holo:42'],
      question_types: ['holo', 'finish'],
    }), { itemName: 'Pup' })
    expect(info).toMatchObject({
      code: 'sort_answer_needs_question',
      itemId: 42,
      questionIds: ['holo:42'],
      questionTypes: ['holo', 'finish'],
    })
    expect(formatSortAnswerErrorInfo(info, t)).toBe('Pup: needs whether the holo is special, the finish first')
    expect(sortAnswerStageForTypes(info.questionTypes)).toBe('finish')
    expect(sortAnswerControlForTypes(info.questionTypes)).toBe('special')
  })
})

describe('sortAnswerControlModel', () => {
  const copy = (id, extra = {}) => ({
    copy_id: id,
    card_id: `card-${id}`,
    name: `Copy ${id}`,
    variant: 'Normal',
    condition: 'NM',
    movable: true,
    location: { kind: 'pocket', binder_id: 4, page: 1, slot: Number(id) },
    ...extra,
  })

  it('offers decisions and which copy for a swap choice', () => {
    const model = sortAnswerControlModel(answer(11, 0, {
      verdict: 'swap',
      decision: 'swap',
      copy_id: 'copy:2',
    }), {
      record: { copies: [copy('copy:1'), copy('copy:2')] },
      questions: [{
        id: 'choose_copy:11', type: 'choose_copy', item_id: 11,
        options: [copy('copy:1'), copy('copy:2')],
      }],
    })
    expect(model.decision).toMatchObject({
      show: true,
      value: 'swap',
      kind: 'choose_copy',
      options: ['keep_both', 'keep'],
    })
    expect(model.copies).toMatchObject({ show: true, chosen: 'copy:2' })
    expect(model.copies.options.map(option => option.copy_id)).toEqual(['copy:1', 'copy:2'])
  })

  it('uses the finish question options, section choices and ordered availability', () => {
    const model = sortAnswerControlModel(answer(12, 1, {
      verdict: 'ask',
      ordered: { dex: 4, label: 'Kanto', binder_id: 4, page: 1, action: null },
      ordered_after_available: false,
    }), {
      questions: [
        {
          id: 'finish:12', type: 'finish', item_id: 12,
          options: [{ variant: 'Normal' }, { variant: 'Holo' }],
        },
        {
          id: 'colour:unit', type: 'colour', item_id: 12, item_ids: [12],
          sections: ['fire', 'water'],
        },
        {
          id: 'ordered_slot', type: 'ordered_slot', item_id: 12,
          rows: [{ item_id: 12, chosen: null, after: null }],
        },
      ],
      sections: ['grass', 'fire', 'water'],
    })
    expect(model.variant.options).toEqual(['Normal', 'Holo'])
    expect(model.section.options).toEqual(['fire', 'water'])
    expect(model.ordered).toMatchObject({ show: true, value: null, afterAvailable: false })
  })

  it('exposes spare, holo and duplicate winner controls', () => {
    const model = sortAnswerControlModel(answer(13, 2, {
      verdict: 'ask',
      accept_spare: false,
      unit_key: 'unit:13',
    }), {
      places: { 'unit:13': { full: true, spare: { binder_id: 4, page: 3 } } },
      holos: [{ item_id: 13, special: null }],
      choices: { 13: { duplicate_winner: 14 } },
      questions: [{
        id: 'duplicate:11', type: 'duplicate', item_id: 13, item_ids: [13, 14],
        options: [{ item_id: 13, variant: 'Normal' }, { item_id: 14, variant: 'Reverse Holo' }],
      }],
    })
    expect(model.spare).toMatchObject({
      show: true,
      value: false,
      spare: { binder_id: 4, page: 3 },
    })
    expect(model.special).toMatchObject({ show: true, value: null })
    expect(model.duplicate).toMatchObject({ show: true, winner: 14 })
    expect(model.duplicate.options.map(option => option.item_id)).toEqual([13, 14])
  })

  it('maps question types to the step and control that answers them', () => {
    expect(sortAnswerStageForTypes(['spare'])).toBe('place')
    expect(sortAnswerStageForTypes(['duplicate'])).toBe('choose')
    expect(sortAnswerStageForTypes(['missing_card'])).toBe('which_card')
    expect(sortAnswerControlForTypes(['colour'])).toBe('section')
    expect(sortAnswerControlForTypes(['ordered_slot'])).toBe('ordered')
    expect(sortAnswerControlForTypes(['duplicate'])).toBe('duplicate')
  })
})
