// Live scan's "already own it" cue (docs/FORK_LIVE_CAPTURE_PLAN.md).
//
// When a captured card is named, the page asks the server whether the
// collector already owns it (POST /api/live-scan/owned, services/owned_cards.py)
// at the levels chosen on the setup sheet, and in the chosen scope. A hit
// becomes a violet cue: never green (captured) or gold (already got this one),
// strong for the exact printing and softer for the looser levels. The capture
// itself always happens; the cue only says which pile the card belongs on.
//
// Pure and DOM-free: scripts/check-owned-cue.mjs drives it.

// How long after a capture its naming may still raise the cue. Later than this
// the card has usually left the hand, and a cue would describe the next one.
export const OWNED_CUE_WINDOW_MS = 2500
// How long the cue stays up.
export const OWNED_CUE_SHOW_MS = 2600
export const OWNED_VIOLET = '#8b5cf6'

/** Is the cue on at all? Only with a level chosen, and for lists, a list. */
export function ownedCueEnabled(owned) {
  if (!owned || !Array.isArray(owned.levels) || owned.levels.length === 0) return false
  return owned.scope !== 'lists' || (Array.isArray(owned.binderIds) && owned.binderIds.length > 0)
}

/**
 * The request for one captured match, or null when it cannot be asked (no cue
 * and no facts wanted, no match, a language the server does not map). `facts`
 * also asks for the card's facts for the set-aside rules; with the own-it cue
 * off the request then has no levels, so the answer carries the facts only.
 */
export function ownedRequestBody(match, owned, { facts = false, cardId = null } = {}) {
  const cueOn = ownedCueEnabled(owned)
  if ((!cueOn && !facts) || !match) return null
  const lang = match.lang === 'ja' ? 'ja' : (match.lang == null || match.lang === 'en' ? 'en' : null)
  if (!lang || (!match.number && !cardId)) return null
  const text = (value, max) => (value == null ? null : String(value).slice(0, max))
  const listScope = cueOn && owned.scope === 'lists'
  return {
    match: {
      id: text(match.id, 64),
      name: text(match.name, 200),
      set: text(match.set, 200),
      number: text(match.number, 40),
      lang,
    },
    levels: cueOn ? [...owned.levels] : [],
    scope: listScope ? 'lists' : 'collection',
    binder_ids: listScope
      ? owned.binderIds.map(Number).filter(id => Number.isInteger(id) && id > 0)
      : [],
    // The set-aside rules read the card's price and artist (services/card_facts.py).
    ...(facts ? { facts: true } : {}),
    // An app card already known (the scanner's answer): the server takes it
    // instead of mapping the match.
    ...(cardId ? { card_id: String(cardId).slice(0, 64) } : {}),
  }
}

/**
 * How to ask about a capture's card, or null when it was already asked about
 * that card. `asked` maps each capture to the card id it was asked about.
 *
 * - 'cue': named within the window of the capture: the full cue (pill, chime,
 *   buzz) and the tray badge.
 * - 'quiet': named later, or a different card than first asked about (the
 *   scanner's answer, `cardId`): the tray badge only. The card has usually left
 *   the hand, and a chime now would describe the next one; but an alert that
 *   never shows at all is worse (2026-12-04: a Raticate named late, or named
 *   as the card before it, raised no set-aside cue for its artist).
 */
export function ownedAskMode({ attemptId, capturedAt, now, asked, cardId = null }) {
  if (!attemptId || !Number.isFinite(now)) return null
  const before = asked instanceof Map && asked.has(attemptId) ? asked.get(attemptId) : undefined
  if (before !== undefined && (cardId == null || before === cardId)) return null
  if (before !== undefined) return 'quiet'
  if (!Number.isFinite(capturedAt)) return cardId == null ? null : 'quiet'
  return now - capturedAt <= OWNED_CUE_WINDOW_MS ? 'cue' : 'quiet'
}

/**
 * The cue for a server answer: `{ level, strong, title, detail }`, or null when
 * nothing is owned at a chosen level (or the card did not map).
 */
export function ownedCue(result) {
  if (!result || !result.card || !result.level) return null
  if (result.level === 'exact') {
    const count = Number(result.exact?.count) || 0
    const lists = Array.isArray(result.exact?.lists) ? result.exact.lists : []
    const where = lists.length
      ? `In ${lists[0]}${lists.length > 1 ? ` +${lists.length - 1}` : ''}`
      : 'Already own'
    return { level: 'exact', strong: true, title: `${where} ×${count}`, detail: null }
  }
  if (result.level === 'reprint') {
    const place = [result.reprint?.set, result.reprint?.number].filter(Boolean).join(' ')
    return { level: 'reprint', strong: false, title: 'Own another printing', detail: place || null }
  }
  if (result.level === 'species') {
    const count = Number(result.species?.count) || 0
    return {
      level: 'species',
      strong: false,
      title: `Own ${count} ${count === 1 ? 'card' : 'cards'} of this Pokémon`,
      detail: null,
    }
  }
  return null
}

/** A short line for the tray badge's label and the screen reader. */
export function ownedCueText(cue) {
  if (!cue) return ''
  return cue.detail ? `${cue.title} · ${cue.detail}` : cue.title
}

/**
 * The review page's "Already own" group: unreviewed scans whose best match is a
 * printing the collector already owns (`quantityOwned` from the collection
 * defaults the page already loads). Order is kept within each group. The
 * looser levels are live-only for now: review knows ownership per printing.
 */
export function splitOwnedScanItems(items = [], collectionDefaults = {}) {
  const owned = []
  const rest = []
  for (const item of Array.isArray(items) ? items : []) {
    const top = !item?.resolved && Array.isArray(item?.matches) ? item.matches[0] : null
    const quantity = top?.id != null ? Number(collectionDefaults?.[String(top.id)]?.quantityOwned) || 0 : 0
    if (quantity > 0) owned.push({ item, quantity })
    else rest.push(item)
  }
  return { owned, rest }
}
