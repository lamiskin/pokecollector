import { cardNumberMatches } from './cardNumbers'
import { normalizeSearchText, textIncludes } from './textSearch'

export const PICKER_SELECTION_LIMIT = 500

export function aggregateCollectionItems(items = [], maximumQuantityField) {
  return Object.values(items.reduce((cards, item) => {
    const card = item.card || item
    if (!card?.id) return cards
    const quantity = Number(item.quantity || 0)
    const maximum = maximumQuantityField ? Number(item[maximumQuantityField] || 0) : undefined
    cards[card.id] = cards[card.id]
      ? {
          ...cards[card.id],
          quantity: cards[card.id].quantity + quantity,
          ...(maximumQuantityField ? { maxQuantity: cards[card.id].maxQuantity + maximum } : {}),
        }
      : {
          ...item,
          card,
          quantity,
          ...(maximumQuantityField ? { maxQuantity: maximum } : {}),
        }
    return cards
  }, {})).filter(item => item.quantity > 0)
}

export function filterCollectionCards(items = [], { search = '', type = '', set = '', language = '' } = {}) {
  return items.filter(item => {
    const card = item.card || item
    const setId = card.set_ref?.id || card.set_id || ''
    const cardLanguage = card.lang || item.lang || ''
    if (type && normalizeSearchText(card.supertype) !== normalizeSearchText(type)) return false
    if (set && setId !== set) return false
    if (language && cardLanguage !== language) return false
    if (!search) return true
    const shortcode = /^([A-Za-z0-9]+)\s+(\d+)$/.exec(normalizeSearchText(search))
    const shortcodeMatches = shortcode && [card.set_ref?.abbreviation, card.set_id, card.set_ref?.tcg_set_id]
      .some(value => normalizeSearchText(value) === shortcode[1])
      && cardNumberMatches(card.number, shortcode[2])
    return textIncludes(card.name, search)
      || textIncludes(card.set_ref?.name || card.set_name || card.set?.name, search)
      || cardNumberMatches(card.number, search)
      || Boolean(shortcodeMatches)
  })
}

export function orderPickerEntries(entries = [], showBlocked = false) {
  const available = entries.filter(entry => !entry.blocked)
  const blocked = entries.filter(entry => entry.blocked)
  return showBlocked ? [...available, ...blocked] : available
}

export function pickerEntryId(entry) {
  return String(entry?.normalized?.id ?? entry?.card?.id ?? entry?.id ?? '')
}

export function pickerCandidates(entries = [], candidateFor = entry => entry?.normalized ?? entry?.card) {
  const candidates = []
  const seen = new Set()
  for (const entry of entries) {
    if (!entry || entry.blocked) continue
    const candidate = candidateFor(entry)
    if (!candidate) continue
    const id = String(candidate.id)
    if (seen.has(id)) continue
    seen.add(id)
    candidates.push(candidate)
  }
  return candidates
}

export function selectAllPickerItems(selectedItems = {}, candidates = [], limit = PICKER_SELECTION_LIMIT) {
  const next = { ...selectedItems }
  const additions = new Map()
  for (const candidate of candidates) {
    if (!candidate) continue
    const id = String(candidate.id)
    if (next[id] || additions.has(id)) continue
    additions.set(id, candidate)
  }
  if (Object.keys(next).length + additions.size > limit) {
    return { selectedItems, added: 0, limitExceeded: true }
  }
  for (const [id, candidate] of additions) next[id] = candidate
  return { selectedItems: next, added: additions.size, limitExceeded: false }
}

export function pickerSelectionSummary(selectedItems = {}, shownEntries = []) {
  const shown = new Set(shownEntries.map(pickerEntryId))
  const ids = Object.keys(selectedItems)
  return {
    count: ids.length,
    notShown: ids.filter(id => !shown.has(id)).length,
  }
}

export function dropUnavailablePickerItems(selectedItems = {}, isAvailable = () => true) {
  const kept = {}
  const dropped = []
  for (const [id, item] of Object.entries(selectedItems)) {
    if (isAvailable(id, item)) kept[id] = item
    else dropped.push({ id, item })
  }
  return { selectedItems: kept, dropped }
}

export function cardListPickerOptions(items = []) {
  const sets = new Map()
  const languages = new Set()
  items.forEach(item => {
    const card = item.card || item
    const id = card.set_ref?.id || card.set_id
    if (id) sets.set(id, card.set_ref?.name || card.set_name || id)
    if (card.lang || item.lang) languages.add(card.lang || item.lang)
  })
  return {
    sets: [...sets].map(([id, name]) => ({ id, name })).sort((left, right) => left.name.localeCompare(right.name)),
    languages: [...languages].sort(),
  }
}
