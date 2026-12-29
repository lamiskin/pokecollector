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
//                 (`includeOwned`, the review switch) or allows an extra copy
//                 of one card (`extraOwnedIds`, its "Allow extra copy" action).
//   needsReview   recognised, with candidates, not agreed
//   processing    still being recognised
//   failed        recognition failed, or found no candidates
//   done          already reviewed
import { ownedQuantityForItem } from './ownedCue.js'
import {
  DEFAULT_DUPLICATE_LEVEL,
  duplicateCaptureReason,
  duplicateLevelAccepts,
  duplicateLevelBetween,
  setAsideReasons,
} from './setAside.js'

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

// The card a scan stands for: what it was filed as, else its first candidate. A
// dismissed scan stands for none, so another copy takes its place.
const cardIdOf = item => {
  if (!item.resolved) return isAddableScanItem(item) ? item.matches[0]?.id ?? null : null
  if (item.reviewOutcome?.result === 'dismissed') return null
  return item.reviewOutcome?.cardId ?? item.confirmedCardId ?? null
}

/** The card an item stands for (its top match, or the card it was filed as). */
export const scanItemCardId = item => cardIdOf(item)

const cardDescription = (cardId, facts) => ({
  id: cardId,
  playable_fingerprint: facts && typeof facts === 'object' ? facts.playable_fingerprint ?? null : null,
  dex_ids: facts && Array.isArray(facts.dex_ids) ? facts.dex_ids : [],
})

/**
 * The unreviewed scans that repeat a card of the same scan job: one already
 * added, or one captured earlier, as a Map of item id -> matched level
 * ('exact', 'reprint' or 'species'). The tightest level between two cards that
 * the chosen setting accepts; without facts for a card only exact matching
 * applies to it. The camera flags most of these itself, but only when it had a
 * sure name before the shutter. The earliest capture by position keeps its
 * normal group, an already-added copy makes the others repeats, and a
 * dismissed one does not.
 */
export function repeatedScanItemIds(items = [], {
  duplicateLevel = DEFAULT_DUPLICATE_LEVEL,
  factsById = {},
} = {}) {
  const list = (Array.isArray(items) ? items : []).filter(Boolean)
  const seen = new Map()
  for (const item of list) {
    const cardId = item.resolved ? cardIdOf(item) : null
    if (cardId != null) {
      const key = String(cardId)
      if (!seen.has(key)) seen.set(key, cardDescription(cardId, factsById?.[key]))
    }
  }
  const repeated = new Map()
  const open = list
    .map((item, index) => ({ item, order: Number.isFinite(item.position) ? item.position : index }))
    .filter(({ item }) => !item.resolved)
    .sort((a, b) => a.order - b.order)
  const rank = { exact: 3, reprint: 2, species: 1 }
  for (const { item } of open) {
    const cardId = cardIdOf(item)
    if (cardId == null) continue
    const card = cardDescription(cardId, factsById?.[String(cardId)])
    let best = null
    let bestRank = 0
    for (const other of seen.values()) {
      const level = duplicateLevelBetween(card, other)
      if (!duplicateLevelAccepts(duplicateLevel, level)) continue
      if (rank[level] > bestRank) {
        bestRank = rank[level]
        best = level
      }
    }
    if (best) repeated.set(item.id, best)
    if (!seen.has(String(cardId))) seen.set(String(cardId), card)
  }
  return repeated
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
 *      `captureDefaults.duplicateOf`) and a repeat of a card in this same scan
 *      (`repeatedScanItemIds`), whatever the rules.
 *   2. Already own beats Auto-approved: "Add all" never adds a card the
 *      collector already has — unless the collector lets owned cards through
 *      for this batch: the review switch (`includeOwned`) or a single card
 *      added as an extra copy (`extraOwnedIds`). Those judged like any other
 *      card below (Auto-approved when agreed, otherwise Needs review); Set
 *      aside still wins over them.
 *   3. Auto-approved beats Needs review.
 * With the rules off (the default), only duplicates are set aside.
 */
export function groupScanItems(items = [], collectionDefaults = {}, {
  excluded = new Set(),
  factsById = {},
  setAside = null,
  priceSettings = {},
  includeOwned = false,
  extraOwnedIds = new Set(),
  duplicateLevel = DEFAULT_DUPLICATE_LEVEL,
} = {}) {
  const groups = { autoApproved: [], setAside: [], owned: [], needsReview: [], processing: [], failed: [], done: [] }
  const itemGroups = new Map()
  const extras = extraOwnedIds instanceof Set ? extraOwnedIds : new Set(extraOwnedIds || [])
  const repeated = repeatedScanItemIds(items, { duplicateLevel, factsById })
  const add = (group, item, entry = item) => {
    groups[group].push(entry)
    itemGroups.set(item.id, group)
  }
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue
    if (item.resolved) {
      add('done', item)
      continue
    }
    if (ACTIVE.has(item.status)) {
      add('processing', item)
      continue
    }
    if (!isAddableScanItem(item)) {
      add('failed', item)
      continue
    }
    const top = item.matches[0]
    const reasons = top?.id != null
      ? setAsideReasons(factsById?.[String(top.id)], setAside, priceSettings)
      : []
    const cameraDuplicate = duplicateCaptureReason(item)
    const duplicate = (cameraDuplicate && duplicateLevelAccepts(duplicateLevel, cameraDuplicate.level) ? cameraDuplicate : null)
      ?? (repeated.has(item.id) ? { kind: 'duplicate', where: 'scan', level: repeated.get(item.id) } : null)
    if (duplicate) reasons.push(duplicate)
    if (reasons.length) {
      add('setAside', item, { item, reasons })
      continue
    }
    const quantity = ownedQuantityForItem(item, collectionDefaults)
    if (quantity > 0 && !(includeOwned || extras.has(item.id))) {
      add('owned', item, { item, quantity })
      continue
    }
    if (isAutoApproved(item) && !excluded.has(item.id)) {
      add('autoApproved', item)
      continue
    }
    add('needsReview', item)
  }
  groups.itemGroups = itemGroups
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
