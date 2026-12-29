import { describe, expect, it } from 'vitest'
import { buildScanSummary, duplicateScanCards, scanSummaryEntry } from './scanSummary'

const capture = (id, cardId, overrides = {}) => ({
  id,
  position: id,
  resolved: true,
  confirmedCardId: cardId,
  matches: [{ id: cardId, name: 'Hydreigon', set: '30th Celebration', number: '099' }],
  reviewOutcome: {
    result: 'added',
    group: 'owned',
    cardId,
    name: 'Hydreigon',
    set: '30th Celebration',
    number: '099',
    quantity: 1,
    condition: 'NM',
    variant: 'Holo',
    ...overrides,
  },
})

describe('buildScanSummary', () => {
  it('counts the batch and keeps the frozen reason, not the current collection', () => {
    const summary = buildScanSummary([
      capture(1, '30th-099_en'),
      capture(2, 'me06-052_en', { group: 'autoApproved', name: 'Steelix' }),
      { id: 3, resolved: false, matches: [] },
    ])
    expect(summary.total).toBe(3)
    expect(summary.counts.added).toBe(2)
    expect(summary.counts.pending).toBe(1)
    expect(summary.counts.autoApproved).toBe(1)
    expect(summary.counts.owned).toBe(1)
    // An added second copy is both added and already owned.
    expect(summary.groups.owned[0].id).toBe(1)
    expect(summary.groups.added.map(entry => entry.id)).toEqual([1, 2])
  })

  it('lists duplicates by card, including copies that were not added', () => {
    const summary = buildScanSummary([
      capture(1, '30th-099_en'),
      capture(2, '30th-099_en', { group: 'setAside', result: 'dismissed', duplicateOf: 'queue', quantity: 0 }),
      capture(3, 'me06-052_en', { name: 'Steelix' }),
    ])
    expect(summary.duplicates).toHaveLength(1)
    const [hydreigon] = summary.duplicates
    expect(hydreigon.copies).toHaveLength(2)
    expect(hydreigon.extra).toBe(1)
    expect(hydreigon).not.toHaveProperty('flagged')
    expect(summary.counts).not.toHaveProperty('addedCopies')
    expect(summary.counts.duplicateExtra).toBe(1)
    expect(summary.counts.dismissed).toBe(1)
    expect(summary.counts.setAside).toBe(1)
    // Each copy carries its own number, total and filed state.
    expect(hydreigon.copies.map(copy => copy.copyNumber)).toEqual([1, 2])
    expect(hydreigon.copies.map(copy => copy.copyCount)).toEqual([2, 2])
    expect(hydreigon.copies.map(copy => copy.filed)).toEqual([true, false])
    // The entries themselves know their copy position for the detail rows.
    expect(summary.entries.map(entry => [entry.id, entry.copyNumber, entry.copyCount])).toEqual([
      [1, 1, 2],
      [2, 2, 2],
      [3, undefined, undefined],
    ])
  })

  it('does not call an unresolved capture added or dismissed', () => {
    const summary = buildScanSummary([{ id: 1, resolved: false, status: 'done', matches: [{ id: 'x', name: 'X' }] }])
    expect(summary.counts.added).toBe(0)
    expect(summary.counts.dismissed).toBe(0)
    expect(summary.counts.pending).toBe(1)
    expect(summary.entries[0].possibleMatch).toBe(true)
  })

  it('marks the scanner candidate as a possible match until a card is confirmed', () => {
    const confirmed = capture(1, '30th-099_en')
    confirmed.confirmedCardId = '30th-099_en'
    const pending = { id: 2, resolved: false, matches: [{ id: 'x', name: 'X' }] }
    const dismissed = { id: 3, resolved: true, matches: [{ id: 'y', name: 'Y' }], reviewOutcome: { result: 'dismissed', name: 'Y' } }
    const summary = buildScanSummary([confirmed, pending, dismissed])
    expect(summary.entries.map(entry => entry.possibleMatch)).toEqual([false, true, true])
  })

  it('does not call a scan without any candidate a possible match', () => {
    const summary = buildScanSummary([
      { id: 1, resolved: false, status: 'failed', matches: [] },
      { id: 2, resolved: true, matches: null, reviewOutcome: { result: 'dismissed' } },
    ])
    expect(summary.entries.map(entry => entry.possibleMatch)).toEqual([false, false])
  })

  it('marks scans reviewed before summaries existed instead of inventing a reason', () => {
    const summary = buildScanSummary([{ id: 1, resolved: true, confirmedCardId: 'a', matches: [{ id: 'a', name: 'A' }] }])
    expect(summary.entries[0].group).toBe('reviewed')
    expect(summary.counts.reviewed).toBe(1)
    expect(summary.counts.added).toBe(1)
  })

  it('numbers captures from their scan position, falling back to their order', () => {
    const summary = buildScanSummary([
      { ...capture(1, 'a'), position: 0 },
      { ...capture(2, 'b'), position: 4 },
      { ...capture(3, 'c'), position: undefined },
    ])
    expect(summary.entries.map(entry => entry.sequence)).toEqual([1, 5, 3])
  })

  it('keeps every reason count at zero when a group is empty', () => {
    const summary = buildScanSummary([])
    expect(summary.total).toBe(0)
    expect(summary.duplicates).toEqual([])
    for (const key of ['added', 'dismissed', 'pending', 'autoApproved', 'owned', 'setAside', 'needsReview', 'failed', 'reviewed', 'duplicateCards', 'duplicateExtra']) {
      expect(summary.counts[key]).toBe(0)
    }
  })
})

describe('scanSummaryEntry image', () => {
  const art = id => `https://artwork.example.test/${id}.webp`

  it('uses the artwork of the match for the confirmed card id', () => {
    const entry = scanSummaryEntry({
      id: 1,
      resolved: true,
      reviewOutcome: { result: 'added', cardId: 'b_en' },
      matches: [
        { id: 'a_en', name: 'A', image: art('a') },
        { id: 'b_en', name: 'B', image: art('b') },
      ],
    })
    expect(entry.image).toBe(art('b'))
  })

  it('prefers the frozen outcome card id over the item card id', () => {
    const entry = scanSummaryEntry({
      id: 1,
      resolved: true,
      confirmedCardId: 'a_en',
      reviewOutcome: { result: 'added', cardId: 'b_en' },
      matches: [
        { id: 'a_en', name: 'A', image: art('a') },
        { id: 'b_en', name: 'B', image: art('b') },
      ],
    })
    expect(entry.image).toBe(art('b'))
  })

  it('falls back to the first match when the confirmed card is not among the matches', () => {
    const entry = scanSummaryEntry({
      id: 1,
      resolved: true,
      confirmedCardId: 'missing_en',
      matches: [
        { id: 'a_en', name: 'A', image: art('a') },
        { id: 'b_en', name: 'B', image: art('b') },
      ],
    })
    expect(entry.image).toBe(art('a'))
  })

  it('has no image when no match carries artwork', () => {
    expect(scanSummaryEntry({ id: 1, matches: [{ id: 'a_en', name: 'A' }] }).image).toBeNull()
    expect(scanSummaryEntry({ id: 2, resolved: true, matches: [] }).image).toBeNull()
  })

  it('keeps the server\'s reopen flag without inventing one', () => {
    expect(scanSummaryEntry({ id: 1, resolved: true, can_reopen: true }).canReopen).toBe(true)
    expect(scanSummaryEntry({ id: 2, resolved: true }).canReopen).toBe(false)
  })
})

describe('duplicateScanCards', () => {
  it('groups three captures of one card and ignores single captures', () => {
    const entries = [
      capture(1, 'a'), capture(2, 'a'), capture(3, 'a'), capture(4, 'b'),
    ].map(scanSummaryEntry)
    const duplicates = duplicateScanCards(entries)
    expect(duplicates).toHaveLength(1)
    expect(duplicates[0].copies.map(entry => entry.id)).toEqual([1, 2, 3])
    expect(duplicates[0].copies.map(entry => entry.copyNumber)).toEqual([1, 2, 3])
    expect(duplicates[0].copies.map(entry => entry.copyCount)).toEqual([3, 3, 3])
    expect(duplicates[0].extra).toBe(2)
  })
})
