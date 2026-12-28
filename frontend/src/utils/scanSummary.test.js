import { describe, expect, it } from 'vitest'
import { buildScanSummary, duplicateScanCards, scanSummaryCardLabel, scanSummaryEntry } from './scanSummary'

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
    expect(hydreigon.flagged).toBe(1)
    expect(summary.counts.duplicateExtra).toBe(1)
    expect(summary.counts.dismissed).toBe(1)
    expect(summary.counts.setAside).toBe(1)
  })

  it('does not call an unresolved capture added or dismissed', () => {
    const summary = buildScanSummary([{ id: 1, resolved: false, status: 'done', matches: [{ id: 'x', name: 'X' }] }])
    expect(summary.counts.added).toBe(0)
    expect(summary.counts.dismissed).toBe(0)
    expect(summary.counts.pending).toBe(1)
  })

  it('marks scans reviewed before summaries existed instead of inventing a reason', () => {
    const summary = buildScanSummary([{ id: 1, resolved: true, confirmedCardId: 'a', matches: [{ id: 'a', name: 'A' }] }])
    expect(summary.entries[0].group).toBe('reviewed')
    expect(summary.counts.reviewed).toBe(1)
    expect(summary.counts.added).toBe(1)
  })

  it('handles an empty batch', () => {
    const summary = buildScanSummary([])
    expect(summary.total).toBe(0)
    expect(summary.duplicates).toEqual([])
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
    expect(duplicates[0].extra).toBe(2)
  })
})

describe('scanSummaryCardLabel', () => {
  it('names the card with its number and set', () => {
    expect(scanSummaryCardLabel(scanSummaryEntry(capture(1, 'a')))).toBe('Hydreigon · #099 · 30th Celebration')
  })

  it('omits missing parts instead of leaving separators', () => {
    expect(scanSummaryCardLabel({ name: 'Palafin' })).toBe('Palafin')
  })
})
