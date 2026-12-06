// Selection and bulk-apply state for the scan review list.
//
// Item decisions are per field: `{ [field]: { value, source } }`, where source
// is one of individual | bulk | suggestion. The staged session snapshot is
// separate and never mutated by a bulk apply except through the explicit
// "Apply to selected pending items" action. Resolved items can never be
// selected, and undo only restores fields the bulk apply actually changed.
// Pure, so scripts/check-scan-selection.mjs can exercise it without a browser.

export const SCAN_SELECTION_FIELDS = ['condition', 'variant', 'printingDetails', 'lang']

// Only an item still waiting for a decision can be selected. A resolved item
// has already been filed; offering it a checkbox would let a later bulk apply
// pretend to change something that no longer exists.
export const isSelectableScanItem = item => Boolean(item) && !item.resolved

// Any field decision is an explicit action by the collector, whether it came
// from an individual edit, a bulk apply, or adopting a suggestion.
export const hasExplicitScanValues = decisions => Boolean(decisions)
  && SCAN_SELECTION_FIELDS.some(field => Boolean(decisions[field]))

const asSet = value => (value instanceof Set ? new Set(value) : new Set(value || []))

// Drop ids that are no longer selectable. Called on every render, so a poll
// that resolves an item cannot leave it selected.
export function pruneScanSelection(selectedIds, items = []) {
  const selectable = new Set(items.filter(isSelectableScanItem).map(item => item.id))
  return new Set([...asSet(selectedIds)].filter(id => selectable.has(id)))
}

export function toggleScanSelection(selectedIds, item, items = []) {
  const next = pruneScanSelection(selectedIds, items)
  if (!isSelectableScanItem(item)) return next
  if (next.has(item.id)) next.delete(item.id)
  else next.add(item.id)
  return next
}

export function selectAllScanItems(items = []) {
  return new Set(items.filter(isSelectableScanItem).map(item => item.id))
}

export function selectNoScanItems() {
  return new Set()
}

// "Unresolved" here means no field has been decided for the item yet; every
// selectable item is already unresolved in the collection sense.
export function selectUnresolvedScanItems(items = [], decisionsByItem = {}) {
  return new Set(items
    .filter(item => isSelectableScanItem(item) && !hasExplicitScanValues(decisionsByItem[item.id]))
    .map(item => item.id))
}

const cloneValue = value => (Array.isArray(value) ? [...value] : value)

const cloneDecision = decision => (decision
  ? { value: cloneValue(decision.value), source: decision.source }
  : null)

const sameDecision = (left, right) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null)

// Set only the fields in `patch` on every selected item. The returned undo
// record is per item and per field, so a later individual edit to one field is
// not overwritten when the undo is used.
export function applyScanBulkValues({ selectedIds, items = [], decisions = {}, patch = {} } = {}) {
  const fields = SCAN_SELECTION_FIELDS.filter(field => patch[field] !== undefined)
  if (!fields.length) return { decisions: { ...decisions }, applied: 0, undo: null }

  const selected = pruneScanSelection(selectedIds, items)
  const next = { ...decisions }
  const entries = []
  const changedItems = new Set()

  for (const item of items) {
    if (!selected.has(item.id) || !isSelectableScanItem(item)) continue
    const previous = decisions[item.id] || {}
    const updated = { ...previous }
    let changed = false
    for (const field of fields) {
      const before = previous[field] ? cloneDecision(previous[field]) : null
      const after = { value: cloneValue(patch[field]), source: 'bulk' }
      if (sameDecision(before, after)) continue
      updated[field] = after
      entries.push({ itemId: item.id, field, before, after: cloneDecision(after) })
      changed = true
    }
    if (changed) {
      next[item.id] = updated
      changedItems.add(item.id)
    }
  }

  return {
    decisions: next,
    applied: changedItems.size,
    undo: entries.length ? { entries } : null,
  }
}

// Restore the values and provenance recorded by the last bulk apply, but only
// where the current decision is still exactly what that apply set. A field the
// collector edited afterwards with an individual action is left alone.
export function undoScanBulkValues({ decisions = {}, undo } = {}) {
  if (!undo?.entries?.length) return { ...decisions }
  const next = { ...decisions }
  for (const { itemId, field, before, after } of undo.entries) {
    const currentItem = next[itemId]
    if (!currentItem || !sameDecision(currentItem[field], after)) continue
    const updated = { ...currentItem }
    if (before) updated[field] = cloneDecision(before)
    else delete updated[field]
    if (Object.keys(updated).length) next[itemId] = updated
    else delete next[itemId]
  }
  return next
}
