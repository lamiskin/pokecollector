export function binderMessage(t, key, values = {}) {
  return Object.entries(values).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), t(`binderLayout.${key}`))
}

export function visibleBinderPages(page, pageCount, spread, firstPageSingle = false) {
  const bounded = Math.max(1, Math.min(pageCount, Math.trunc(Number(page)) || 1))
  if (!spread) return [bounded]
  // A binder can open like a book: page 1 stands alone as the cover, then every
  // spread starts on an even page (2|3, 4|5…). Without that, spreads pair an odd
  // page with the next even one (1|2, 3|4…). Neither rule manufactures a page.
  if (firstPageSingle && bounded === 1) return [1]
  const start = firstPageSingle
    ? 2 + Math.floor((bounded - 2) / 2) * 2
    : (bounded % 2 ? bounded : bounded - 1)
  return start < pageCount ? [start, start + 1] : [start]
}

export function binderLocationHref(location, handle) {
  const query = new URLSearchParams({ view: 'pages', card: location.card_id, member: String(location.binder_card_id) })
  if (location.placement_id) query.set('placement', location.placement_id)
  else query.set('tray', '1')
  if (location.page) query.set('page', String(location.page))
  if (location.slot) query.set('slot', String(location.slot))
  return `${handle ? `/u/${encodeURIComponent(handle)}/binder` : '/binders'}/${location.binder_id}?${query}`
}

// Coordinates are hints, never identity: a stale link must not select a new occupant.
export function resolveBinderTarget(snapshot, params) {
  const card = params.get('card')
  const member = params.get('member')
  const id = params.get('placement')
  if (!card && !member && !id) return null
  const exactMatches = entry => (!card || entry.card_id === card) && (!member || String(entry.binder_card_id) === member)
  const memberExists = (snapshot.entries || []).some(exactMatches)
  const matches = entry => (!card || entry.card_id === card) && (!member || !memberExists || String(entry.binder_card_id) === member)
  const entry = (snapshot.entries || []).find(matches)
  if (!entry) return { kind: 'missing' }
  const exact = (snapshot.placements || []).find(p => p.id === id && exactMatches(p))
  if (exact) return { kind: 'slot', placement: exact, moved: Boolean(params.get('page') && (Number(params.get('page')) !== exact.page || Number(params.get('slot')) !== exact.slot)) }
  if (entry.unplaced_quantity > 0) return { kind: 'tray', entry, moved: Boolean(id || !memberExists) }
  const fallback = (snapshot.placements || []).filter(matches)
  // Identical copies are interchangeable, but don't pretend to identify a removed copy.
  if (fallback.length === 1) return { kind: 'slot', placement: fallback[0], moved: true }
  return { kind: fallback.length ? 'choices' : 'missing', entry, placements: fallback }
}

// Everything in a page that is not a pocket: borders, padding, heading and meter.
const PAGE_CHROME = { width: 34, height: 70 }
const POCKET_GAP = 8
const MIN_POCKET_WIDTH = 80

// The widest page whose full height still fits, so a taller window shows larger
// cards and a short one never shrinks them past recognition.
export function fittedPageWidth(height, { rows, columns }) {
  const pocketHeight = (height - PAGE_CHROME.height - (rows - 1) * POCKET_GAP) / rows
  const pocketWidth = Math.max(MIN_POCKET_WIDTH, pocketHeight * 63 / 91)
  return Math.floor(columns * pocketWidth + (columns - 1) * POCKET_GAP + PAGE_CHROME.width)
}

// Every card a wish names, the shown one first; empty for a species.
export const acceptedCards = wish => wish.dex_id ? [] : [wish, ...(wish.alternates || [])]

export const wishNamesCard = (wish, cardId) => acceptedCards(wish).some(card => card.card_id === cardId)

// More than the one card shown would do.
export const isOpenWish = wish => Boolean(wish.dex_id || wish.rule || wish.alternates?.length)

const SPECIES_TITLES = { normal: 'wishAnyNormal', special: 'wishAnySpecial' }

// "Any Charizard" or "Any normal Charizard" for a species, the card's own name
// otherwise. A choice of cards says how many would do, a rule what it covers.
export const wishTitle = (t, wish) => {
  if (wish.dex_id) return binderMessage(t, SPECIES_TITLES[wish.rule] || 'wishAny', { name: wish.name })
  if (wish.rule === 'name') return binderMessage(t, 'wishAnyNamed', { name: wish.name })
  if (wish.rule === 'set') return binderMessage(t, 'wishAnyInSet', { name: wish.species_name || wish.name, set: wish.set_name || '' })
  const cards = acceptedCards(wish)
  if (cards.length === 1) return wish.name
  return cards.every(card => card.name === wish.name)
    ? binderMessage(t, 'wishAnyOf', { name: wish.name, count: cards.length })
    : binderMessage(t, 'wishOrOthers', { name: wish.name, count: cards.length - 1 })
}

export const wishCondition = (t, wish) => !wish.condition ? t('binderLayout.wishAnyCondition')
  : wish.condition === 'Mint' ? 'Mint' : binderMessage(t, 'wishOrBetter', { condition: wish.condition })

// The finish and lowest condition a wish accepts, in words.
export const wishDetails = (t, wish) => [
  !isOpenWish(wish) && wish.number && `#${wish.number}`,
  wish.variant || t('binderLayout.wishAnyFinish'),
  wishCondition(t, wish),
].filter(Boolean).join(' · ')

// The first empty pocket at or after a page, wrapping to the start; null when
// full. Pass placements plus wishes to leave the wanted slots alone.
export function nextEmptySlot(layout, placements, fromPage = 1) {
  const count = layout.rows * layout.columns
  const taken = new Set(placements.map(p => `${p.page}:${p.slot}`))
  for (let offset = 0; offset < layout.page_count; offset++) {
    const page = (fromPage - 1 + offset) % layout.page_count + 1
    for (let slot = 1; slot <= count; slot++) if (!taken.has(`${page}:${slot}`)) return { page, slot }
  }
  return null
}

// The copy to place after one from the tray: the same card while copies are
// left, then the next one in tray order, wrapping. Unlinked entries can't move.
export function nextTrayEntry(entries, currentId, matches = () => true) {
  const at = Math.max(0, entries.findIndex(e => e.binder_card_id === currentId))
  return [...entries.slice(at), ...entries.slice(0, at)].find(e => e.unplaced_quantity > 0 && !e.unresolved && matches(e)) || null
}

// The layout snapshot has no set or number; the card list beside it does.
export function withPrintDetails(snapshot, cards, key) {
  if (!snapshot || !cards?.length) return snapshot
  const byId = new Map(cards.map(card => [key === 'card_id' ? card.id : card[key], card]))
  return { ...snapshot, entries: (snapshot.entries || []).map(entry => {
    const card = byId.get(entry[key])
    return card ? { ...entry, set_name: card.set_name, number: card.number } : entry
  }) }
}
