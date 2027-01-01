export const SORT_SECTIONS = [
  'grass', 'fire', 'water', 'lightning', 'psychic', 'fighting',
  'darkness', 'metal', 'dragon', 'colorless', 'ex', 'supporters',
  'items', 'tools', 'stadiums', 'energy',
]

export const ORDERED_SECTION = 'ordered'
export const ORDERED_DEX_MIN = 1
export const ORDERED_DEX_MAX = 1025
export const ORDERED_LABEL_MAX = 40

export const SORT_SECTION_COLORS = {
  grass: '#66bb6a', fire: '#ff6b35', water: '#4fc3f7', lightning: '#fdd835',
  psychic: '#ce93d8', fighting: '#ff7043', darkness: '#78909c',
  metal: '#b0bec5', dragon: '#9575cd', colorless: '#9e9e9e',
  ex: '#ff6b9d', supporters: '#14b8a6', items: '#5b8def',
  tools: '#38bdf8', stadiums: '#8fae3c', energy: '#b0b4c0',
  special: '#facc15', character: '#f472b6', regional: '#d946ef',
  ordered: '#2dd4bf',
}

export function sortSectionLabel(t, key) {
  return key ? t(`sortCards.sections.${key}`) : ''
}

export function pageSectionMap(binder) {
  const map = new Map()
  if (!binder || !Array.isArray(binder.pages)) return map
  for (const page of binder.pages) {
    if (page?.section) map.set(Number(page.page), page.section)
  }
  return map
}

export function normalizeOrderedRange(from, to) {
  const low = Number(from)
  const high = Number(to)
  if (!Number.isInteger(low) || !Number.isInteger(high)) return null
  if (low < ORDERED_DEX_MIN || high > ORDERED_DEX_MAX || low > high) return null
  return [low, high]
}

export function normalizeOrderedPayload(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const dex = Array.isArray(raw.dex) && raw.dex.length === 2
    ? normalizeOrderedRange(raw.dex[0], raw.dex[1])
    : null
  if (!dex) return null
  const label = typeof raw.label === 'string'
    ? raw.label.trim().slice(0, ORDERED_LABEL_MAX)
    : ''
  return { dex, label }
}

export function orderedPages(binder) {
  const pages = Array.isArray(binder?.pages) ? binder.pages : []
  return pages
    .filter(page => page?.section === ORDERED_SECTION)
    .map(page => Number(page.page))
    .filter(Number.isInteger)
    .sort((a, b) => a - b)
}

export function orderedSection(binder) {
  const pages = orderedPages(binder)
  if (!pages.length) return null
  const payload = normalizeOrderedPayload(binder?.ordered)
  if (!payload) return null
  return { pages, dex: payload.dex, label: payload.label }
}

export function orderedRangeLabel(section) {
  if (!section) return ''
  if (section.label) return section.label
  return `${section.dex[0]}–${section.dex[1]}`
}
