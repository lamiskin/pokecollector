// Checks for the review-list selection and per-field bulk-apply rules.
//
// The invariants that matter: a resolved item can never be selected or changed
// by a later bulk apply; undo restores both values and provenance for exactly
// the fields the apply changed; and a later individual edit is never
// overwritten by that undo.
import {
  applyScanBulkValues,
  hasExplicitScanValues,
  isSelectableScanItem,
  pruneScanSelection,
  selectAllScanItems,
  selectNoScanItems,
  selectUnresolvedScanItems,
  toggleScanSelection,
  undoScanBulkValues,
} from '../src/utils/scanSelection.js'

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
const ids = set => [...set].map(String).sort()

const items = [
  { id: 1, resolved: false },
  { id: 2, resolved: false },
  { id: 3, resolved: true },
  { id: 4, resolved: false },
]

// ─── Selectability ─────────────────────────────────────────────────────────
{
  check('an unresolved item is selectable', isSelectableScanItem(items[0]))
  check('a resolved item is not selectable', !isSelectableScanItem(items[2]))
  check('a missing item is not selectable', !isSelectableScanItem(null))
  check('per-field decisions count as explicit',
    hasExplicitScanValues({ condition: { value: 'NM', source: 'individual' } })
    && hasExplicitScanValues({ printingDetails: { value: [], source: 'bulk' } }))
  check('no field decisions is not a decision',
    !hasExplicitScanValues({}) && !hasExplicitScanValues(null))
}

// ─── Selection invariants under polling ────────────────────────────────────
{
  check('a fresh selection can contain several unresolved items',
    same(ids(pruneScanSelection([1, 2, 4], items)), ['1', '2', '4']))
  check('an id that resolved since the last render is pruned',
    same(ids(pruneScanSelection([1, 2, 3, 99], items)), ['1', '2']))

  let selected = new Set([1])
  selected = toggleScanSelection(selected, items[1], items)
  check('toggling an item selects it', same(ids(selected), ['1', '2']))
  selected = toggleScanSelection(selected, items[1], items)
  check('toggling the same item deselects it', same(ids(selected), ['1']))

  const withResolved = toggleScanSelection(new Set([1]), items[2], items)
  check('toggling a resolved item does nothing', same(ids(withResolved), ['1']))

  check('select all takes every selectable item only',
    same(ids(selectAllScanItems(items)), ['1', '2', '4']))
  check('select none empties the selection', selectNoScanItems().size === 0)

  const decisions = {
    1: { condition: { value: 'NM', source: 'individual' } },
    4: { variant: { value: 'Holo', source: 'bulk' } },
  }
  check('select unresolved only takes items without field decisions',
    same(ids(selectUnresolvedScanItems(items, decisions)), ['2']))
  check('a stale array is pruned the same way as a set',
    same(ids(pruneScanSelection([3, '3', 1], items)), ['1']))
}

// ─── Bulk apply: per-field values and provenance ──────────────────────────
{
  const decisions = {
    1: {
      condition: { value: 'MP', source: 'individual' },
      lang: { value: 'fr', source: 'individual' },
    },
    3: { condition: { value: 'LP', source: 'individual' } },
  }
  const result = applyScanBulkValues({
    selectedIds: new Set([1, 2, 3]),
    items,
    decisions,
    patch: { condition: 'NM', variant: 'Holo' },
  })
  check('only selected, unresolved items are changed', result.applied === 2)
  check('the patched fields get bulk provenance',
    same(result.decisions[2].condition, { value: 'NM', source: 'bulk' })
    && same(result.decisions[2].variant, { value: 'Holo', source: 'bulk' }))
  check('an edited field is replaced by the bulk action',
    same(result.decisions[1].condition, { value: 'NM', source: 'bulk' }))
  check('fields outside the patch keep their provenance',
    same(result.decisions[1].lang, { value: 'fr', source: 'individual' }))
  check('a resolved item is never changed',
    same(result.decisions[3], decisions[3]))

  const conditionEntry = result.undo.entries.find(entry => entry.itemId === 1 && entry.field === 'condition')
  const variantEntry = result.undo.entries.find(entry => entry.itemId === 1 && entry.field === 'variant')
  check('the undo record keeps the previous value and provenance',
    same(conditionEntry.before, { value: 'MP', source: 'individual' }))
  check('the undo record marks a field that had no previous decision',
    variantEntry.before === null)
  check('the undo record records what the apply set',
    same(conditionEntry.after, { value: 'NM', source: 'bulk' }))

  check('an empty selection changes nothing',
    applyScanBulkValues({ selectedIds: [], items, decisions: {}, patch: { condition: 'NM' } }).applied === 0)
  check('a patch with no fields changes nothing',
    applyScanBulkValues({ selectedIds: [1], items, decisions: {}, patch: {} }).applied === 0)

  const cleared = applyScanBulkValues({
    selectedIds: [1], items, decisions: {}, patch: { printingDetails: [] },
  })
  check('an empty array is a set (clear) value, not a no-op',
    same(cleared.decisions[1].printingDetails, { value: [], source: 'bulk' }))
}

// ─── Undo restores values and provenance, but not later edits ─────────────
{
  const before = {
    1: { condition: { value: 'MP', source: 'individual' }, variant: { value: 'Normal', source: 'session' } },
  }
  const applied = applyScanBulkValues({
    selectedIds: [1, 2], items, decisions: before, patch: { condition: 'LP' },
  })
  const undone = undoScanBulkValues({ decisions: applied.decisions, undo: applied.undo })
  check('undo restores the previous value and provenance for a changed field',
    same(undone[1].condition, { value: 'MP', source: 'individual' }))
  check('undo keeps a field the bulk apply did not touch',
    same(undone[1].variant, { value: 'Normal', source: 'session' }))
  check('undo removes a field that had no previous decision',
    undone[2] === undefined)

  // A later individual edit to the patched field must survive the undo.
  const later = {
    ...applied.decisions,
    1: { ...applied.decisions[1], condition: { value: 'HP', source: 'individual' } },
  }
  const afterLaterEdit = undoScanBulkValues({ decisions: later, undo: applied.undo })
  check('undo does not overwrite a later individual edit',
    same(afterLaterEdit[1].condition, { value: 'HP', source: 'individual' }))
  check('undo still keeps fields outside the bulk apply',
    same(afterLaterEdit[1].variant, { value: 'Normal', source: 'session' }))

  const intoEmpty = applyScanBulkValues({
    selectedIds: [2], items, decisions: {}, patch: { condition: 'HP' },
  })
  check('undo deletes an item that had no values before the apply',
    undoScanBulkValues({ decisions: intoEmpty.decisions, undo: intoEmpty.undo })[2] === undefined)

  check('undo without a record is a no-op returning the same values',
    same(undoScanBulkValues({ decisions: before, undo: null }), before))
}

// ─── A resolved item is never in the effective selection ───────────────────
{
  let selected = selectAllScanItems(items)
  const polled = [
    { id: 1, resolved: true },
    { id: 2, resolved: true },
    { id: 3, resolved: true },
    { id: 4, resolved: false },
  ]
  selected = pruneScanSelection(selected, polled)
  check('polling removes newly resolved items from the selection',
    same(ids(selected), ['4']))
  const result = applyScanBulkValues({
    selectedIds: selected, items: polled, decisions: {}, patch: { condition: 'NM' },
  })
  check('a bulk apply after polling touches only the still-pending item',
    result.applied === 1 && Object.keys(result.decisions).join(',') === '4')
}

if (failures) {
  console.error(`${failures} of ${checks} scan-selection checks failed`)
  process.exit(1)
}
console.log(`All ${checks} scan-selection checks passed`)
