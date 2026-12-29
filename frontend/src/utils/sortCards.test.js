import { describe, expect, it } from 'vitest'
import {
  buildSortLiveSession,
  initialSortStage,
  normalizeSortSetup,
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
  })
})
