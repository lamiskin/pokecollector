// Reviewed scan summary (docs/FORK_FEATURE_REGISTRY.md): what a batch became
// once it has been processed — how many cards, which were duplicates of which,
// and why each one was flagged.
//
// Resolved items carry `reviewOutcome`, frozen by the server when the reviewer
// acted (api/scan_jobs.py `_review_outcome`). That matters: adding a card makes
// it owned, and the next batch changes the queue, so recomputing the flags from
// the collection later would describe a different scan than the one reviewed.
// Items reviewed before this existed fall back to "reviewed" rather than a
// guessed reason.

/** One row of the summary: a capture, its card and what became of it. */
export function scanSummaryEntry(item, index = null) {
  const outcome = item?.reviewOutcome || null
  const matches = Array.isArray(item?.matches) ? item.matches : []
  const match = matches[0] || {}
  // The confirmed card's artwork: the match the reviewer settled on when it is
  // still among the candidates, else the first candidate's artwork.
  const confirmedCardId = outcome?.cardId || item?.confirmedCardId || null
  const confirmedMatch = confirmedCardId != null
    ? matches.find(candidate => candidate?.id != null && String(candidate.id) === String(confirmedCardId))
    : null
  const image = confirmedMatch?.image || match.image || null
  const resolved = Boolean(item?.resolved)
  const result = outcome?.result || (resolved ? (item?.confirmedCardId ? 'added' : 'dismissed') : 'pending')
  // A pending scan, or one dismissed before a card was confirmed, still shows
  // the scanner's first candidate; it is a possible match, not an identity. A
  // scan with no candidate at all has nothing to call a match.
  const possibleMatch = Boolean(outcome?.name || match.name || match.id)
    && !item?.confirmedCardId && outcome?.result !== 'added'
  const position = item?.position != null && Number.isFinite(Number(item.position))
    ? Number(item.position)
    : null
  return {
    id: item?.id,
    position: item?.position,
    // 1-based capture number: the capture's own position when known, else its
    // place in the batch.
    sequence: position != null
      ? position + 1
      : (index != null && Number.isFinite(index) ? index + 1 : null),
    resolved,
    result,
    possibleMatch,
    // A filed capture has a finish/condition in the collection; a dismissed or
    // pending one was not filed.
    filed: result === 'added',
    // No stored outcome means the scan predates summaries: say so, don't invent.
    group: outcome?.group || (resolved ? 'reviewed' : 'pending'),
    cardId: outcome?.cardId || item?.confirmedCardId || match.id || null,
    image,
    name: outcome?.name || match.name || null,
    set: outcome?.set || match.set || null,
    number: outcome?.number || match.number || null,
    quantity: Number(outcome?.quantity) || 0,
    condition: outcome?.condition || null,
    variant: outcome?.variant || null,
    duplicateOf: outcome?.duplicateOf || item?.captureDefaults?.duplicateOf || null,
    ownedBefore: outcome?.ownedBefore ?? null,
    canReopen: Boolean(item?.can_reopen),
  }
}

export const scanSummaryCardKey = entry => entry.cardId
  || [entry.name, entry.set, entry.number].map(part => part || '').join('|')

/** Every capture of the same card, in the order they were taken. */
export function duplicateScanCards(entries = []) {
  const byCard = new Map()
  for (const entry of entries) {
    if (!entry.cardId && !entry.name) continue
    const key = scanSummaryCardKey(entry)
    if (!byCard.has(key)) byCard.set(key, [])
    byCard.get(key).push(entry)
  }
  return [...byCard.values()]
    .filter(copies => copies.length > 1)
    .map(copies => ({
      key: scanSummaryCardKey(copies[0]),
      name: copies[0].name,
      set: copies[0].set,
      number: copies[0].number,
      // Copy 1..n in capture order, each keeping its own filed state.
      copies: copies.map((entry, index) => ({
        ...entry,
        copyNumber: index + 1,
        copyCount: copies.length,
      })),
      // Extra captures beyond the first one of this card.
      extra: copies.length - 1,
    }))
    .sort((a, b) => b.copies.length - a.copies.length || String(a.name).localeCompare(String(b.name)))
}

export const SCAN_SUMMARY_GROUPS = ['added', 'autoApproved', 'owned', 'setAside', 'needsReview', 'failed', 'dismissed', 'pending', 'reviewed']

/**
 * The whole summary for one job.
 *
 * `groups.added` is every capture filed into the collection, whatever review
 * group it came from; the other groups say why a capture was flagged. A capture
 * appears in `groups.added` *and* in its flag group, because "added" and
 * "already owned" are both true of a second copy.
 */
export function buildScanSummary(items = []) {
  const baseEntries = (Array.isArray(items) ? items : []).map((item, index) => scanSummaryEntry(item, index))
  const duplicates = duplicateScanCards(baseEntries)
  const duplicateTotals = new Map(duplicates.map(group => [group.key, group.copies.length]))
  const seenCopies = new Map()
  const entries = baseEntries.map(entry => {
    const key = scanSummaryCardKey(entry)
    if (!duplicateTotals.has(key)) return entry
    const copyNumber = (seenCopies.get(key) || 0) + 1
    seenCopies.set(key, copyNumber)
    return { ...entry, copyNumber, copyCount: duplicateTotals.get(key) }
  })
  const groups = Object.fromEntries(SCAN_SUMMARY_GROUPS.map(key => [key, []]))
  for (const entry of entries) {
    if (entry.result === 'added') groups.added.push(entry)
    if (entry.result === 'dismissed') groups.dismissed.push(entry)
    if (entry.result === 'pending') groups.pending.push(entry)
    else if (groups[entry.group] && entry.group !== 'added') groups[entry.group].push(entry)
  }
  return {
    entries,
    groups,
    duplicates,
    total: entries.length,
    // Every count is present, including zeroes: the summary shows an empty
    // reason group rather than hiding it.
    counts: {
      total: entries.length,
      added: groups.added.length,
      dismissed: groups.dismissed.length,
      pending: groups.pending.length,
      autoApproved: groups.autoApproved.length,
      owned: groups.owned.length,
      setAside: groups.setAside.length,
      needsReview: groups.needsReview.length,
      failed: groups.failed.length,
      reviewed: groups.reviewed.length,
      duplicateCards: duplicates.length,
      duplicateExtra: duplicates.reduce((sum, card) => sum + card.extra, 0),
    },
  }
}
