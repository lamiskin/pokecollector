import { describe, expect, it } from 'vitest'
import {
  ORDERED_SECTION, SORT_SECTION_COLORS, SORT_SECTIONS, normalizeOrderedPayload,
  normalizeOrderedRange, orderedPages, orderedRangeLabel, orderedSection,
  pageSectionMap, sortSectionLabel,
} from './sortSections'

describe('sortSections', () => {
  it('maps only marked pages by page number', () => {
    const map = pageSectionMap({
      pages: [
        { page: 1, section: 'fire' },
        { page: 2, section: null },
        { page: 3, section: 'water' },
        { page: 4, section: undefined },
      ],
    })
    expect(Array.from(map.entries())).toEqual([[1, 'fire'], [3, 'water']])
    expect(map.has(2)).toBe(false)
  })

  it('returns an empty map for a missing binder or missing pages', () => {
    expect(pageSectionMap(null).size).toBe(0)
    expect(pageSectionMap(undefined).size).toBe(0)
    expect(pageSectionMap({}).size).toBe(0)
  })

  it('adds colours for special, character and regional while keeping the 16-section fallback', () => {
    expect(SORT_SECTION_COLORS.special).toBe('#facc15')
    expect(SORT_SECTION_COLORS.character).toBe('#f472b6')
    expect(SORT_SECTION_COLORS.regional).toBe('#d946ef')
    expect(SORT_SECTIONS).toHaveLength(16)
    expect(SORT_SECTIONS).not.toContain('special')
    expect(SORT_SECTIONS).not.toContain('character')
    expect(SORT_SECTIONS).not.toContain('regional')
  })

  it('defines a label key and colour for every section', () => {
    for (const key of SORT_SECTIONS) {
      expect(SORT_SECTION_COLORS[key]).toBeTruthy()
      expect(sortSectionLabel(key => `label:${key}`, key)).toBe(`label:sortCards.sections.${key}`)
    }
    expect(sortSectionLabel(key => key, '')).toBe('')
  })

  it('defines the ordered mark colour and label separately from the 16 sections', () => {
    expect(ORDERED_SECTION).toBe('ordered')
    expect(SORT_SECTION_COLORS.ordered).toBeTruthy()
    expect(SORT_SECTIONS).not.toContain('ordered')
    expect(sortSectionLabel(key => `label:${key}`, 'ordered')).toBe('label:sortCards.sections.ordered')
  })

  it('normalizes the ordered dex range and payload', () => {
    expect(normalizeOrderedRange(1, 151)).toEqual([1, 151])
    expect(normalizeOrderedRange('1', '151')).toEqual([1, 151])
    expect(normalizeOrderedRange(151, 1)).toBeNull()
    expect(normalizeOrderedRange(0, 151)).toBeNull()
    expect(normalizeOrderedRange(1, 1026)).toBeNull()
    expect(normalizeOrderedRange('', '')).toBeNull()
    expect(normalizeOrderedRange('x', 5)).toBeNull()
    expect(normalizeOrderedPayload({ dex: [1, 151], label: 'Kanto 1–151' }))
      .toEqual({ dex: [1, 151], label: 'Kanto 1–151' })
    expect(normalizeOrderedPayload({ dex: [1, 151], label: '  Run  ' }))
      .toEqual({ dex: [1, 151], label: 'Run' })
    expect(normalizeOrderedPayload({ dex: [1, 151], label: 'x'.repeat(60) }).label)
      .toHaveLength(40)
    expect(normalizeOrderedPayload(null)).toBeNull()
    expect(normalizeOrderedPayload('junk')).toBeNull()
    expect(normalizeOrderedPayload({ dex: [5, 3], label: 'x' })).toBeNull()
    expect(normalizeOrderedPayload({ dex: [1], label: 'x' })).toBeNull()
  })

  it('reads ordered pages from flat marks and the range from binder.ordered', () => {
    const binder = {
      pages: [
        { page: 1, section: 'ordered' },
        { page: 2, section: 'fire' },
        { page: 3, section: 'ordered' },
      ],
      ordered: { pages: [1, 3], dex: [1, 151], label: 'Kanto' },
    }
    expect(orderedPages(binder)).toEqual([1, 3])
    expect(orderedSection(binder)).toEqual({
      pages: [1, 3], dex: [1, 151], label: 'Kanto',
    })
    expect(orderedRangeLabel(orderedSection(binder))).toBe('Kanto')
    expect(orderedRangeLabel({ dex: [1, 151], label: '' })).toBe('1–151')
    expect(orderedSection({ ...binder, ordered: null })).toBeNull()
    expect(orderedSection({
      ...binder, pages: [{ page: 1, section: 'fire' }],
    })).toBeNull()
  })
})
