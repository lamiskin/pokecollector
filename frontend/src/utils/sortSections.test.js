import { describe, expect, it } from 'vitest'
import { SORT_SECTION_COLORS, SORT_SECTIONS, pageSectionMap, sortSectionLabel } from './sortSections'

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

  it('adds colours for special and character while keeping the 16-section fallback', () => {
    expect(SORT_SECTION_COLORS.special).toBe('#facc15')
    expect(SORT_SECTION_COLORS.character).toBe('#f472b6')
    expect(SORT_SECTIONS).toHaveLength(16)
    expect(SORT_SECTIONS).not.toContain('special')
    expect(SORT_SECTIONS).not.toContain('character')
  })

  it('defines a label key and colour for every section', () => {
    for (const key of SORT_SECTIONS) {
      expect(SORT_SECTION_COLORS[key]).toBeTruthy()
      expect(sortSectionLabel(key => `label:${key}`, key)).toBe(`label:sortCards.sections.${key}`)
    }
    expect(sortSectionLabel(key => key, '')).toBe('')
  })
})
