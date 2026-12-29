// Review groups and quick selections for one scan job (docs/FORK_LIVE_CAPTURE_PLAN.md,
// phases 3-4). Pure: scripts/check-scan-groups.mjs drives it.
//
// Groups, in the order the page shows them:
//   autoApproved  the scanner and CollectorVision name the same printing
//                 (recognized._agreement, set by the server when recognition
//                 completed), and no set-aside rule matches it. Added with one
//                 "Add all" tap, never silently.
//   setAside      matches the collector's set-aside rules (utils/setAside.js):
//                 worth over an amount, or by a chosen artist, agreed or not.
//                 Only when the rules are on; the facts come from the page's
//                 card-facts request.
//   owned         already in the collection (utils/ownedCue.js), agreed or not:
//                 "Add all" never adds a card the collector already has —
//                 unless the collector lets owned cards through for this batch
//                 (`includeOwned`, the review switch) or marks one card as an
//                 extra (`extraOwnedIds`, its "Add as extra" action).
//   needsReview   recognised, with candidates, not agreed
//   processing    still being recognised
//   failed        recognition failed, or found no candidates
//   done          already reviewed
import { splitOwnedScanItems } from './ownedCue.js'
import { splitSetAsideScanItems } from './setAside.js'

const ACTIVE = new Set(['pending', 'processing', 'retrying'])

/** Recognised, unreviewed and with a candidate to add. */
export const isAddableScanItem = item => Boolean(item)
  && !item.resolved
  && item.status === 'done'
  && Array.isArray(item.matches)
  && item.matches.length > 0

/** Both recognisers agree, on the candidate still in first place. */
export function isAutoApproved(item) {
  if (!isAddableScanItem(item)) return false
  const agreement = item.recognized?._agreement
  return agreement?.agrees === true
    && agreement.cardId != null
    && String(item.matches[0]?.id) === String(agreement.cardId)
}

/**
 * `excluded`: items the collector took out of Auto-approved ("Not this one"),
 * which then wait in Needs review like any other.
 *
 * Set aside (`factsById`, `setAside`, `priceSettings`, see utils/setAside.js):
 * precedence, most important first:
 *   1. Set aside beats everything. A card worth over the amount, or by a chosen
 *      artist, is the one the collector asked to stop for: "Add all" never adds
 *      it, even when the scanner and the camera agree (2026-12-06), and an owned
 *      one is not reachable by Already own's "Skip all". So is a Live scan
 *      capture of a card already in the tray or the scan queue (a duplicate,
 *      `captureDefaults.duplicateOf`), whatever the rules.
 *   2. Already own beats Auto-approved: "Add all" never adds a card the
 *      collector already has — unless the collector lets owned cards through
 *      for this batch: the review switch (`includeOwned`) or a single card
 *      added as an extra copy (`extraOwnedIds`). Those judged like any other
 *      card below (Auto-approved when agreed, otherwise Needs review); Set
 *      aside still wins over them.
 *   3. Auto-approved beats Needs review.
 * With the rules off (the default), only flagged duplicates are set aside.
 */
export function groupScanItems(items = [], collectionDefaults = {}, {
  excluded = new Set(),
  factsById = {},
  setAside = null,
  priceSettings = {},
  includeOwned = false,
  extraOwnedIds = new Set(),
} = {}) {
  const groups = { autoApproved: [], setAside: [], owned: [], needsReview: [], processing: [], failed: [], done: [] }
  const open = []
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue
    if (item.resolved) groups.done.push(item)
    else if (ACTIVE.has(item.status)) groups.processing.push(item)
    else if (!isAddableScanItem(item)) groups.failed.push(item)
    else open.push(item)
  }
  const { owned, rest } = splitOwnedScanItems(open, collectionDefaults)
  const { setAside: matched } = splitSetAsideScanItems(open, factsById, setAside, priceSettings)
  const setAsideItems = new Set(matched.map(entry => entry.item))
  const extras = extraOwnedIds instanceof Set ? extraOwnedIds : new Set(extraOwnedIds || [])
  const allowed = entry => includeOwned || extras.has(entry.item.id)
  const held = owned.filter(entry => !allowed(entry))
  const pool = rest.concat(owned.filter(allowed).map(entry => entry.item))
  const autoItems = new Set(pool.filter(item => isAutoApproved(item) && !excluded.has(item.id) && !setAsideItems.has(item)))

  groups.setAside = matched
  groups.owned = held.filter(entry => !setAsideItems.has(entry.item))
  for (const item of pool) {
    if (setAsideItems.has(item)) continue
    if (autoItems.has(item)) groups.autoApproved.push(item)
    else groups.needsReview.push(item)
  }
  return groups
}

/**
 * Combined readiness for actions that depend on complete grouping data
 * (ownership, set-aside facts and a needed exchange rate). Loading, a failed
 * request or an unavailable required rate all keep the grouping incomplete.
 */
export function scanGroupingReadiness({
  ownershipLoading = false,
  ownershipFailed = false,
  setAsideLoading = false,
  setAsideFailed = false,
  exchangeRateMissing = false,
  exchangeRateLoading = false,
} = {}) {
  const exchangeRateWaiting = Boolean(exchangeRateMissing && exchangeRateLoading)
  const exchangeRateFailed = Boolean(exchangeRateMissing && !exchangeRateLoading)
  const loading = Boolean(ownershipLoading || setAsideLoading || exchangeRateWaiting)
  const failed = Boolean(ownershipFailed || setAsideFailed || exchangeRateFailed)
  return { ready: !loading && !failed, loading, failed }
}

/** Every item in the order the page shows them, for range selection. */
export const displayOrder = groups => [
  ...groups.autoApproved,
  ...(groups.setAside || []).map(entry => entry.item),
  ...groups.owned.map(entry => entry.item),
  ...groups.needsReview,
  ...groups.processing,
  ...groups.failed,
  ...groups.done,
]

const setKeyOf = item => {
  const top = item?.matches?.[0]
  return top?.set ? `${top.set}|${top.lang || top._lang || ''}` : null
}

/** The sets the unreviewed items' first candidates come from, most common first. */
export function scanSetOptions(items = []) {
  const counts = new Map()
  for (const item of items) {
    if (!isAddableScanItem(item)) continue
    const key = setKeyOf(item)
    if (!key) continue
    const entry = counts.get(key) || { key, label: item.matches[0].set, count: 0 }
    entry.count += 1
    counts.set(key, entry)
  }
  return [...counts.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
}

/** Select the unreviewed items whose first candidate is from one set. */
export function selectScanItemsBySet(items = [], key) {
  return new Set(items.filter(item => isAddableScanItem(item) && setKeyOf(item) === key).map(item => item.id))
}

/**
 * Shift-click: every unreviewed item between the last one toggled (`anchorId`)
 * and this one, in display order, takes this one's new state.
 */
export function selectScanRange(selectedIds, ordered = [], anchorId, targetId, selected = true) {
  const next = new Set(selectedIds)
  const from = ordered.findIndex(item => item.id === anchorId)
  const to = ordered.findIndex(item => item.id === targetId)
  if (from < 0 || to < 0) {
    if (selected) next.add(targetId)
    else next.delete(targetId)
    return next
  }
  const [low, high] = from <= to ? [from, to] : [to, from]
  for (const item of ordered.slice(low, high + 1)) {
    if (item.resolved) continue
    if (selected) next.add(item.id)
    else next.delete(item.id)
  }
  return next
}

// "Move to list": a per-scan destination that overrides the job's. `null` is
// collection only; an absent entry keeps the job's list.
export const DESTINATION_JOB = 'job'
export const DESTINATION_NONE = 'none'

export function applyScanDestinations(destinations = {}, ids = [], choice = DESTINATION_JOB) {
  const next = { ...destinations }
  for (const id of ids) {
    if (choice === DESTINATION_JOB) delete next[id]
    else next[id] = choice === DESTINATION_NONE ? null : Number(choice)
  }
  return next
}

/** The extra resolve-and-add field for one scan: nothing, or `binder_id`. */
export function destinationPayload(destinations = {}, itemId) {
  return Object.hasOwn(destinations, itemId) ? { binder_id: destinations[itemId] } : {}
}
