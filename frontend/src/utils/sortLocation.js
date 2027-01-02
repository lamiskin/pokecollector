// One shared wording for where a card is or goes across Sort new cards and
// Organise: binder name first, then the page and pocket.

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

export function sortBinderName(bindersById, binderId, fallback = '') {
  if (binderId !== null && binderId !== undefined && binderId !== '') {
    const lookup = bindersById instanceof Map
      ? bindersById.get(Number(binderId)) ?? bindersById.get(String(binderId))
      : bindersById?.[Number(binderId)] ?? bindersById?.[binderId]
    if (typeof lookup === 'string' && lookup) return lookup
    if (lookup && typeof lookup === 'object' && lookup.name) return lookup.name
  }
  return typeof fallback === 'string' ? fallback : ''
}

export function formatSortPocket(t, binder, page, slot) {
  return fill(t('sortCards.location.pocket'), { binder: binder || '', page, slot })
}

export function formatSortPockets(t, binder, page, slots) {
  return fill(t('sortCards.location.slots'), { binder: binder || '', page, slots })
}

export function formatSortPocketUnknown(t, binder, page) {
  return fill(t('sortCards.location.pocketUnknown'), { binder: binder || '', page })
}

export function formatSortPage(t, binder, page) {
  return fill(t('sortCards.location.page'), { binder: binder || '', page })
}

/**
 * Format a card location or destination. A pocket always names the binder,
 * page and pocket; ordered/protected/Real Deck markers follow the location.
 * For a missing binder use `fallbackBinder` (for example the starting binder
 * or Singles box name) before falling back to "No binder".
 */
export function formatSortLocation(t, location, options = {}) {
  const { bindersById = null, fallbackBinder = '', noneText = null } = options
  const place = location && typeof location === 'object' ? location : {}
  const kind = place.kind
  if (!kind || kind === 'none') {
    return noneText || t('sortCards.location.noBinder')
  }
  const name = sortBinderName(
    bindersById, place.binder_id, place.binder_name || fallbackBinder,
  )
  const binder = name || t('sortCards.location.noBinder')
  const page = place.page
  const slot = place.slot
  const hasPocket = page !== null && page !== undefined && slot !== null && slot !== undefined
  if (hasPocket) {
    if (place.reason === 'ordered') {
      return fill(t('sortCards.location.ordered'), { binder, page, slot })
    }
    if (kind === 'protected') {
      return fill(t('sortCards.location.protected'), { binder, page, slot })
    }
    if (kind === 'real_deck') {
      return fill(t('sortCards.location.realDeck'), { binder, page, slot })
    }
    return formatSortPocket(t, binder, page, slot)
  }
  if (kind === 'not_placed') {
    return fill(t('sortCards.location.notPlaced'), { binder })
  }
  if (kind === 'protected') {
    return fill(t('sortCards.location.protectedBinder'), { binder })
  }
  if (kind === 'real_deck') {
    return fill(t('sortCards.location.realDeckBinder'), { binder })
  }
  if (kind === 'pocket' && page !== null && page !== undefined) {
    return formatSortPage(t, binder, page)
  }
  return binder
}
