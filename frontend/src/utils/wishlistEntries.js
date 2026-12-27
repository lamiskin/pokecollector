import { isOpenWish } from './binderLayout'
import { eurPriceInRange } from './currencyFormatting'
import { getEffectiveCardPrice } from './prices'
import { normalizeSearchText, textIncludes } from './textSearch'

const list = value => Array.isArray(value) ? value : []

/**
 * One list of everything wanted: wishlist cards, binder slots, and wishes that
 * several cards satisfy. A slot waiting for exactly a wishlist card joins that
 * card's entry, so nothing is listed twice.
 */
export function wishlistEntries(items, slotWishes, openWishes) {
  const cards = list(items).map(item => ({ key: `card-${item.id}`, kind: 'card', item, slots: [], added: item.created_at || null }))
  const byCard = new Map(cards.map(entry => [entry.item.card_id, entry]))
  const slots = []
  for (const wish of list(slotWishes)) {
    const listed = isOpenWish(wish) ? null : byCard.get(wish.card_id)
    if (listed) listed.slots.push(wish)
    else slots.push({ key: `slot-${wish.id}`, kind: 'slot', wish, slots: [wish], added: null })
  }
  const open = list(openWishes).map(wish => ({ key: `open-${wish.id}`, kind: 'open', wish, slots: [], added: wish.created_at || null }))
  return [...cards, ...open, ...slots]
}

/** Set, rarity, price and alert filters need one exact card, so wider wishes drop out. */
export function filterWishlist(entries, { where, search, set, rarity, minPrice, maxPrice, hasAlert, priceField, titleOf, convertDisplayToEur = Number }) {
  const query = normalizeSearchText(search || '')
  const needsCard = Boolean(set || rarity || minPrice || maxPrice || hasAlert)
  return entries.filter(entry => {
    if (where && (where === 'binder') !== entry.slots.length > 0) return false
    const card = entry.item?.card
    if (query) {
      const shown = card || entry.wish || {}
      const names = [titleOf(entry), shown.name, shown.set_ref?.name || shown.set_name, ...list(entry.wish?.alternates).map(other => other.name)]
      if (!names.some(name => name && textIncludes(name, query))) return false
    }
    if (!needsCard) return true
    if (!entry.item) return false
    const price = getEffectiveCardPrice(card, null, priceField)
    return !(set && card?.set_ref?.id !== set
      || rarity && card?.rarity !== rarity
      || (minPrice || maxPrice) && (price == null || !eurPriceInRange(price, minPrice, maxPrice, convertDisplayToEur))
      || hasAlert && !entry.item.price_alert_above && !entry.item.price_alert_below)
  })
}

/** Entries without a date or price come last either way, in their own order. */
export function sortWishlist(entries, { by, order, priceField, titleOf }) {
  const value = {
    price: entry => getEffectiveCardPrice(entry.item?.card, null, priceField) || null,
    name: entry => (entry.item?.card?.name || entry.wish?.name || titleOf(entry) || '').toLowerCase(),
    created_at: entry => entry.added,
  }[by]
  const direction = order === 'asc' ? 1 : -1
  return entries.map(entry => [value(entry), entry]).sort(([a], [b]) => {
    if (a == null || b == null) return (a == null) - (b == null)
    return a < b ? -direction : a > b ? direction : 0
  }).map(([, entry]) => entry)
}
