import { describe, expect, it } from 'vitest'
import {
  aggregateCollectionItems,
  cardListPickerOptions,
  dropUnavailablePickerItems,
  filterCollectionCards,
  orderPickerEntries,
  pickerCandidates,
  pickerSelectionSummary,
  selectAllPickerItems,
} from './cardListPicker'

const collection = [
  { quantity: 2, lang: 'en', card: { id: 'pika', name: 'Pikachu', number: '025', supertype: 'Pokemon', lang: 'en', set_ref: { id: 'sv1', name: 'Scarlet & Violet' } } },
  { quantity: 1, lang: 'en', card: { id: 'pika', name: 'Pikachu', number: '025', supertype: 'Pokemon', lang: 'en', set_ref: { id: 'sv1', name: 'Scarlet & Violet' } } },
  { quantity: 1, lang: 'de', card: { id: 'ball', name: 'Ultra Ball', number: '196', supertype: 'Trainer', lang: 'de', set_ref: { id: 'sv2', name: 'Paldea Evolved' } } },
  { quantity: 1, lang: 'en', card: { id: 'energy', name: 'Fire Energy', number: '2', supertype: 'Energy', lang: 'en', set_ref: { id: 'sv1', name: 'Scarlet & Violet' } } },
]

describe('card list picker utilities', () => {
  it('aggregates localized collection rows by card identity', () => {
    expect(aggregateCollectionItems(collection).find(item => item.card.id === 'pika').quantity).toBe(3)
  })

  it('aggregates the quantity available to physical Card Lists separately from total ownership', () => {
    const items = collection.map((item, index) => ({ ...item, available_quantity: index === 0 ? 0 : item.quantity }))
    expect(aggregateCollectionItems(items, 'available_quantity').find(item => item.card.id === 'pika')).toMatchObject({
      quantity: 3,
      maxQuantity: 1,
    })
  })

  it('filters by text, normalized card number, supertype, set, and language', () => {
    const items = aggregateCollectionItems(collection)
    expect(filterCollectionCards(items, { search: 'pika' }).map(item => item.card.id)).toEqual(['pika'])
    expect(filterCollectionCards(items, { search: '25' }).map(item => item.card.id)).toEqual(['pika'])
    expect(filterCollectionCards(items, { type: 'Trainer' }).map(item => item.card.id)).toEqual(['ball'])
    expect(filterCollectionCards(items, { set: 'sv1', language: 'en' }).map(item => item.card.id)).toEqual(['pika', 'energy'])
  })

  it('finds digit-first and mixed set codes in the owned-card picker', () => {
    const items = [
      { quantity: 1, card: { id: '30th-001_de', name: 'Owei', number: '001', lang: 'de', set_id: '30th', set_ref: { id: '30th_de', tcg_set_id: '30th', abbreviation: '30C', name: 'Anniversary' } } },
      { quantity: 1, card: { id: 'M2a-228_ja', name: 'Lucario', number: '228', lang: 'ja', set_id: 'M2a', set_ref: { abbreviation: 'M2A' } } },
    ]
    for (const query of ['30C 001', '30c 1', ' 30C   0001 ', '30th 1']) {
      expect(filterCollectionCards(items, { search: query }).map(item => item.card.id)).toEqual(['30th-001_de'])
    }
    expect(filterCollectionCards(items, { search: 'M2a 228' }).map(item => item.card.id)).toEqual(['M2a-228_ja'])
    expect(filterCollectionCards(items, { search: '30C 2' })).toEqual([])
    expect(filterCollectionCards(items, { search: '30C 1', language: 'ja' })).toEqual([])
  })

  it('exposes deduplicated set and language filter options', () => {
    expect(cardListPickerOptions(aggregateCollectionItems(collection))).toEqual({
      sets: [{ id: 'sv2', name: 'Paldea Evolved' }, { id: 'sv1', name: 'Scarlet & Violet' }],
      languages: ['de', 'en'],
    })
  })

  it('hides blocked picker entries unless they are requested, then places them last', () => {
    const entries = [
      { id: 'a', blocked: false },
      { id: 'b', blocked: true },
      { id: 'c', blocked: false },
    ]

    expect(orderPickerEntries(entries).map(entry => entry.id)).toEqual(['a', 'c'])
    expect(orderPickerEntries(entries, true).map(entry => entry.id)).toEqual(['a', 'c', 'b'])
  })

  it('collects selectable candidates while skipping blocked and duplicate entries', () => {
    const entries = [
      { normalized: { id: 'a' }, blocked: false },
      { normalized: { id: 'b' }, blocked: true },
      { normalized: { id: 'a' }, blocked: false },
      { normalized: { id: 'c' }, blocked: false },
    ]

    expect(pickerCandidates(entries).map(candidate => candidate.id)).toEqual(['a', 'c'])
  })

  it('selects every shown candidate without dropping existing picks', () => {
    const selected = { previous: { id: 'previous' } }
    const candidates = [
      { id: 'previous' },
      { id: 'a' },
      { id: 'b' },
    ]
    const result = selectAllPickerItems(selected, candidates)

    expect(Object.keys(result.selectedItems)).toEqual(['previous', 'a', 'b'])
    expect(result.selectedItems.previous).toBe(selected.previous)
    expect(result.added).toBe(2)
    expect(result.limitExceeded).toBe(false)
  })

  it('selects nothing extra and reports the limit when select-all would exceed 500', () => {
    const selected = Object.fromEntries(Array.from({ length: 450 }, (_, index) => [`selected-${index}`, { id: `selected-${index}` }]))
    const candidates = Array.from({ length: 51 }, (_, index) => ({ id: `new-${index}` }))
    const result = selectAllPickerItems(selected, candidates, 500)

    expect(result.selectedItems).toBe(selected)
    expect(result.added).toBe(0)
    expect(result.limitExceeded).toBe(true)

    const exact = selectAllPickerItems(selected, candidates.slice(0, 50), 500)
    expect(exact.limitExceeded).toBe(false)
    expect(Object.keys(exact.selectedItems)).toHaveLength(500)
  })

  it('reports selected picks that are hidden by the current filter', () => {
    const summary = pickerSelectionSummary(
      { a: { id: 'a' }, b: { id: 'b' }, c: { id: 'c' } },
      [{ normalized: { id: 'a' } }, { card: { id: 'b' } }],
    )
    expect(summary).toEqual({ count: 3, notShown: 1 })
  })

  it('drops picks that are no longer available and keeps the rest', () => {
    const selected = { a: { id: 'a' }, b: { id: 'b' }, c: { id: 'c' } }
    const result = dropUnavailablePickerItems(selected, id => id !== 'b')

    expect(Object.keys(result.selectedItems)).toEqual(['a', 'c'])
    expect(result.dropped).toEqual([{ id: 'b', item: selected.b }])
  })
})
