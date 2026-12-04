// Checks the review groups and quick selections (src/utils/scanGroups.js).
// Run with: node scripts/check-scan-groups.mjs
import { readFileSync } from 'node:fs'
import {
  DESTINATION_JOB,
  DESTINATION_NONE,
  applyScanDestinations,
  destinationPayload,
  displayOrder,
  groupScanItems,
  isAutoApproved,
  scanSetOptions,
  selectScanItemsBySet,
  selectScanRange,
} from '../src/utils/scanGroups.js'

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const equal = (name, actual, expected) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, `${a} !== ${e}`)
}

const card = (id, set = 'Obsidian Flames', lang = 'en') => ({ id, set, lang, name: id, number: '1' })
const agreed = (id, cardId = 'a_en', extra = {}) => ({
  id, status: 'done', resolved: false, matches: [card(cardId)],
  recognized: { _agreement: { agrees: true, cardId } }, ...extra,
})
const open = (id, extra = {}) => ({ id, status: 'done', resolved: false, matches: [card(`c${id}_en`)], recognized: {}, ...extra })

{
  check('agreed on the first candidate is auto-approved', isAutoApproved(agreed(1)))
  check('... not when the agreed card is no longer first', !isAutoApproved({ ...agreed(1), matches: [card('other_en'), card('a_en')] }))
  check('... not when it disagrees', !isAutoApproved({ ...agreed(1), recognized: { _agreement: { agrees: false, cardId: 'a_en' } } }))
  check('... not once reviewed', !isAutoApproved({ ...agreed(1), resolved: true }))
  check('... not without a verdict', !isAutoApproved(open(1)))
}

{
  const items = [
    agreed(1), open(2), { id: 3, status: 'processing', resolved: false },
    { id: 4, status: 'failed', resolved: false }, { id: 5, status: 'done', resolved: false, matches: [] },
    { ...open(6), resolved: true }, agreed(7, 'owned_en'), agreed(8, 'b_en'),
  ]
  const groups = groupScanItems(items, { owned_en: { quantityOwned: 2 } }, { excluded: new Set([8]) })
  equal('auto-approved', groups.autoApproved.map(i => i.id), [1])
  equal('an owned card is never auto-approved', groups.owned.map(e => [e.item.id, e.quantity]), [[7, 2]])
  equal('needs review, including one taken out of auto-approved', groups.needsReview.map(i => i.id), [2, 8])
  equal('processing', groups.processing.map(i => i.id), [3])
  equal('failed and no candidates', groups.failed.map(i => i.id), [4, 5])
  equal('done', groups.done.map(i => i.id), [6])
  equal('display order follows the groups', displayOrder(groups).map(i => i.id), [1, 7, 2, 8, 3, 4, 5, 6])
}

{
  const items = [open(1), open(2, { matches: [card('x', 'Base Set')] }), open(3), { ...open(4), resolved: true }]
  equal('sets, most common first', scanSetOptions(items).map(o => [o.label, o.count]), [['Obsidian Flames', 2], ['Base Set', 1]])
  equal('select one set (unreviewed only)', [...selectScanItemsBySet(items, 'Obsidian Flames|en')], [1, 3])
  const ordered = [open(1), { ...open(2), resolved: true }, open(3), open(4)]
  equal('a shift-click range skips reviewed items', [...selectScanRange(new Set([1]), ordered, 1, 4)].sort(), [1, 3, 4])
  equal('... backwards too, and can clear', [...selectScanRange(new Set([1, 3, 4]), ordered, 4, 3, false)], [1])
  equal('... without an anchor it is one toggle', [...selectScanRange(new Set(), ordered, 99, 3)], [3])
}

{
  let destinations = applyScanDestinations({}, [1, 2], '12')
  equal('move to a list', destinations, { 1: 12, 2: 12 })
  destinations = applyScanDestinations(destinations, [2], DESTINATION_NONE)
  equal('collection only is null', destinations, { 1: 12, 2: null })
  equal('the add sends the override', [destinationPayload(destinations, 1), destinationPayload(destinations, 2)], [{ binder_id: 12 }, { binder_id: null }])
  destinations = applyScanDestinations(destinations, [1, 2], DESTINATION_JOB)
  equal('back to the job\'s list sends nothing', destinationPayload(destinations, 1), {})
}

// ── wiring ───────────────────────────────────────────────────────────────
{
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const queue = read('../src/pages/ScanQueue.jsx')
  const panel = read('../src/components/ScanReview.jsx')
  check('the page groups with this module', queue.includes('groupScanItems(items, collectionDefaults, { excluded: autoExcluded })'))
  check('Add all adds exactly the auto-approved group, on one tap', queue.includes('onClick={() => addItems(groups.autoApproved'))
  check('every add path sends the scan\'s list override: the shared add and the add form',
    (queue.match(/\.\.\.destinationPayload\(itemDestinations, /g) || []).length === 2
      && (queue.match(/await addScanAs\(item, card, /g) || []).length === 2
      && queue.includes('const result = await addScanAs(item, card, { catalogueId: reviewCatalogue.id'))
  check('adding selected cards asks first', queue.includes("type: 'bulkAdd'"))
  check('the panel shows the agreement badge', panel.includes("t('scanner.agreesBadge')"))
  check('a shift-click reaches the page', panel.includes('onToggleSelect?.(item, { range: Boolean(event.nativeEvent?.shiftKey) })'))
}

if (failures) {
  console.error(`${failures} scan group check(s) failed`)
  process.exit(1)
}
console.log(`scan group sanity check passed (${checks} checks)`)
