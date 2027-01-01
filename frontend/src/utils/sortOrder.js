// Explicit, stable ordering for the sorting screens. All functions return
// new arrays and never rely on object key or Set iteration order.

export function compareSortText(left, right) {
  return String(left ?? '').localeCompare(
    String(right ?? ''),
    undefined,
    { numeric: true, sensitivity: 'base' },
  )
}

export function scanPositionOf(item) {
  if (item == null || item.position == null || item.position === '') return null
  const position = Number(item.position)
  return Number.isFinite(position) ? position : null
}

export function scanPositionForId(itemsById, id) {
  if (id == null) return null
  if (itemsById instanceof Map) {
    return scanPositionOf(itemsById.get(id) ?? itemsById.get(String(id)))
  }
  if (itemsById && typeof itemsById === 'object') {
    return scanPositionOf(itemsById[id] ?? itemsById[String(id)])
  }
  return null
}

// Last scanned is on top of the pile, so higher scan positions come first.
// Cards without a position stay at the end, ordered by their stable id.
export function compareReverseScan(left, right, getPosition, getId) {
  const leftPosition = getPosition(left)
  const rightPosition = getPosition(right)
  if (leftPosition != null || rightPosition != null) {
    if (leftPosition == null) return 1
    if (rightPosition == null) return -1
    if (leftPosition !== rightPosition) return rightPosition - leftPosition
  }
  return compareSortText(getId(left), getId(right))
}

export function sortReverseScan(list, getPosition, getId = value => value?.id ?? value?.item_id) {
  return [...(Array.isArray(list) ? list : [])]
    .sort((left, right) => compareReverseScan(left, right, getPosition, getId))
}

export function sortItemsReverseScan(items = []) {
  return sortReverseScan(items, scanPositionOf, item => item?.id)
}

export function maxScanPositionForIds(itemsById, ids = []) {
  let best = null
  for (const id of ids) {
    const position = scanPositionForId(itemsById, id)
    if (position == null) continue
    if (best == null || position > best) best = position
  }
  return best
}

export function questionItemIds(question) {
  const ids = []
  if (question?.item_id != null) ids.push(question.item_id)
  if (Array.isArray(question?.item_ids)) ids.push(...question.item_ids)
  if (Array.isArray(question?.rows)) {
    for (const row of question.rows) if (row?.item_id != null) ids.push(row.item_id)
  }
  if (Array.isArray(question?.options)) {
    for (const option of question.options) if (option?.item_id != null) ids.push(option.item_id)
  }
  return ids
}

export function sortQuestionsReverseScan(questions, itemsById) {
  return sortReverseScan(
    questions,
    question => maxScanPositionForIds(itemsById, questionItemIds(question)),
    question => question?.id || `${question?.type || ''}:${question?.item_id ?? ''}`,
  )
}

export function sortVerdictsReverseScan(records, itemsById) {
  return sortReverseScan(
    records,
    record => scanPositionForId(itemsById, record?.item_id),
    record => record?.item_id,
  )
}

export function sortByIdReverseScan(entries, itemsById, getId = entry => entry?.item_id) {
  return sortReverseScan(
    entries,
    entry => scanPositionForId(itemsById, getId(entry)),
    getId,
  )
}

export function binderOrderRank(binderOrderIndex, binderId) {
  const numeric = binderId == null ? null : Number(binderId)
  const valid = numeric != null && Number.isFinite(numeric) ? numeric : null
  if (binderOrderIndex instanceof Map && valid != null && binderOrderIndex.has(valid)) {
    return binderOrderIndex.get(valid)
  }
  return valid == null ? Number.MAX_SAFE_INTEGER : valid
}

// Where a physical card currently is: binder order, page ascending and pocket
// ascending. Non-pocket locations (box, not placed, none) follow paged pockets
// within the same binder.
export function locationOrderKey(location, binderOrderIndex = new Map()) {
  const place = location && typeof location === 'object' ? location : {}
  const binder = binderOrderRank(binderOrderIndex, place.binder_id)
  const numericBinder = place.binder_id == null ? Number.MAX_SAFE_INTEGER : Number(place.binder_id)
  const kindRank = place.kind === 'pocket'
    ? 0
    : place.kind === 'box'
      ? 1
      : place.kind === 'not_placed'
        ? 2
        : 3
  const page = Number(place.page)
  const slot = Number(place.slot)
  return [
    binder,
    numericBinder,
    kindRank,
    Number.isFinite(page) ? page : Number.MAX_SAFE_INTEGER,
    Number.isFinite(slot) ? slot : Number.MAX_SAFE_INTEGER,
    compareSortText(place.binder_name, ''),
  ]
}

function compareKeys(left, right) {
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    if (left[index] === right[index]) continue
    return left[index] < right[index] ? -1 : 1
  }
  return left.length - right.length
}

/**
 * Final check lists: cards that came from a scan are in reverse scan order
 * (top of the pile first), followed by everything else in physical origin
 * order (binder, page, pocket). Ties use the stable id.
 */
export function sortCheckItems(entries, {
  getScanPosition = () => null,
  getOrigin = () => null,
  getId = entry => entry?.id,
  binderOrderIndex = new Map(),
} = {}) {
  const list = Array.isArray(entries) ? entries : []
  return [...list].sort((left, right) => {
    const leftPosition = getScanPosition(left)
    const rightPosition = getScanPosition(right)
    if (leftPosition != null || rightPosition != null) {
      if (leftPosition == null) return 1
      if (rightPosition == null) return -1
      if (leftPosition !== rightPosition) return rightPosition - leftPosition
      return compareSortText(getId(left), getId(right))
    }
    const originCompare = compareKeys(
      locationOrderKey(getOrigin(left), binderOrderIndex),
      locationOrderKey(getOrigin(right), binderOrderIndex),
    )
    if (originCompare !== 0) return originCompare
    return compareSortText(getId(left), getId(right))
  })
}

export function binderOrderIndexFor(binders = []) {
  const index = new Map()
  ;(Array.isArray(binders) ? binders : []).forEach((binder, position) => {
    if (binder?.id == null) return
    const id = Number(binder.id)
    if (Number.isFinite(id) && !index.has(id)) index.set(id, position)
  })
  return index
}
