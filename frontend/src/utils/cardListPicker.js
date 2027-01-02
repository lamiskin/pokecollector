import { cardNumberMatches } from './cardNumbers'
import { normalizeSearchText, textIncludes } from './textSearch'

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

// Preference only changes discovery order. Selection always keeps the chosen print ID.
export function preferOwnedEquivalentPrints(cards = [], collection = []) {
  const groupKey = card => !card.is_custom && card.playable_fingerprint && card.lang
    ? `${card.lang}:${card.playable_fingerprint}` : `print:${card.id}`
  const groups = new Map()
  cards.forEach(card => {
    const key = groupKey(card)
    if (!groups.has(key)) groups.set(key, new Map())
    groups.get(key).set(card.id, card)
  })
  const owned = new Map()
  collection.forEach(item => {
    if (!item.card?.id || !(item.quantity > 0)) return
    const value = owned.get(item.card.id) || { card: item.card, owned: 0, available: 0 }
    value.owned += Number(item.quantity)
    // Unknown availability must not be presented as a free copy.
    value.available += Math.max(Number(item.available_quantity) || 0, 0)
    owned.set(item.card.id, value)
  })
  owned.forEach(({ card }) => {
    const group = groups.get(groupKey(card))
    if (group && !group.has(card.id)) group.set(card.id, card)
  })
  const rank = card => owned.get(card.id)?.available > 0 ? 2 : owned.has(card.id) ? 1 : 0
  return [...groups.values()].flatMap(group => [...group.values()]
    .sort((a, b) => rank(b) - rank(a))
    .map(card => owned.has(card.id) ? {
      ...card, collection_summary: { ...card.collection_summary,
        owned_quantity: owned.get(card.id).owned, available_quantity: owned.get(card.id).available },
    } : card))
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
