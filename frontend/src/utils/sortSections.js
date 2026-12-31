export const SORT_SECTIONS = [
  'grass', 'fire', 'water', 'lightning', 'psychic', 'fighting',
  'darkness', 'metal', 'dragon', 'colorless', 'ex', 'supporters',
  'items', 'tools', 'stadiums', 'energy',
]

export const SORT_SECTION_COLORS = {
  grass: '#66bb6a', fire: '#ff6b35', water: '#4fc3f7', lightning: '#fdd835',
  psychic: '#ce93d8', fighting: '#ff7043', darkness: '#78909c',
  metal: '#b0bec5', dragon: '#9575cd', colorless: '#9e9e9e',
  ex: '#ff6b9d', supporters: '#14b8a6', items: '#5b8def',
  tools: '#38bdf8', stadiums: '#8fae3c', energy: '#b0b4c0',
  special: '#facc15', character: '#f472b6',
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
