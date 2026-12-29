// Live scan's "set aside" alert (contract: side-session-notes set-aside-contract.md).
//
// The collector can ask Live scan to put a captured card on a set-aside pile when
// it matches any of their rules: worth over an amount in their display currency,
// or by one of the artists they chose. Rules are OR'd. The capture itself always
// happens; this only says which pile the card belongs on, like ownedCue.js does
// for "already own it".
//
// Pure and DOM-free: scripts/check-set-aside.mjs drives it.
import { getPrimaryCardPrice } from './prices.js'

export const SET_ASIDE_TEAL = '#14b8a6'
export const SET_ASIDE_MAX_ARTISTS = 20
export const SET_ASIDE_MAX_ARTIST_LENGTH = 100
export const CARD_FACTS_CHUNK_SIZE = 200

// "Set aside duplicates": how closely a repeat must match a card already in the
// tray, the scan queue or the scan. Levels nest: a looser setting accepts the
// tighter matches too.
export const DUPLICATE_LEVELS = Object.freeze(['off', 'exact', 'reprint', 'species'])
export const DEFAULT_DUPLICATE_LEVEL = 'exact'
const DUPLICATE_SETTING_RANK = { off: 0, exact: 1, reprint: 2, species: 3 }
const DUPLICATE_MATCH_RANK = { exact: 1, reprint: 2, species: 3 }
const DUPLICATE_TIGHTNESS = { exact: 3, reprint: 2, species: 1 }

export function normalizeDuplicateLevel(value) {
  return DUPLICATE_LEVELS.includes(value) ? value : DEFAULT_DUPLICATE_LEVEL
}

export function duplicateLevelIsLoose(value) {
  const level = normalizeDuplicateLevel(value)
  return level === 'reprint' || level === 'species'
}

/**
 * The tightest way two card descriptions repeat each other: 'exact' for the
 * same card id, 'reprint' for the same non-empty playable_fingerprint, 'species'
 * for intersecting dex_ids, else null. Same definitions as
 * backend/services/owned_cards.py.
 */
export function duplicateLevelBetween(a, b) {
  if (!a || typeof a !== 'object' || !b || typeof b !== 'object') return null
  const idA = a.id != null ? String(a.id) : ''
  const idB = b.id != null ? String(b.id) : ''
  if (idA && idB && idA === idB) return 'exact'
  const fpA = typeof a.playable_fingerprint === 'string' ? a.playable_fingerprint : ''
  const fpB = typeof b.playable_fingerprint === 'string' ? b.playable_fingerprint : ''
  if (fpA && fpB && fpA === fpB) return 'reprint'
  const dexA = new Set((Array.isArray(a.dex_ids) ? a.dex_ids : []).filter(value => Number.isInteger(value)))
  if (dexA.size) {
    for (const value of Array.isArray(b.dex_ids) ? b.dex_ids : []) {
      if (Number.isInteger(value) && dexA.has(value)) return 'species'
    }
  }
  return null
}

/** Does a setting accept a match at this level? Levels nest; off accepts none. */
export function duplicateLevelAccepts(setting, level) {
  const accepted = setting === 'off' ? 0 : (DUPLICATE_SETTING_RANK[setting] ?? 1)
  const rank = DUPLICATE_MATCH_RANK[level] ?? 0
  return rank > 0 && rank <= accepted
}

/**
 * The tightest allowed duplicate of `card` among `others` (each carrying a
 * `where`), as `{ level, where }`, or null.
 */
export function findDuplicateMatch(card, others, setting = DEFAULT_DUPLICATE_LEVEL) {
  let best = null
  let bestRank = 0
  for (const other of Array.isArray(others) ? others : []) {
    const level = duplicateLevelBetween(card, other)
    if (!duplicateLevelAccepts(setting, level)) continue
    const rank = DUPLICATE_TIGHTNESS[level]
    if (rank > bestRank) {
      bestRank = rank
      best = { level, where: other?.where ?? null }
    }
  }
  return best
}

/**
 * Only the duplicate-matching fields of a card from /identify, /owned facts
 * or the card-facts endpoint, copied so it outlives a response.
 */
export function cardDuplicateInfo(card) {
  if (!card || typeof card !== 'object') return null
  const id = card.id != null ? card.id : null
  const playable_fingerprint = typeof card.playable_fingerprint === 'string' && card.playable_fingerprint
    ? card.playable_fingerprint
    : null
  const dex_ids = Array.isArray(card.dex_ids) ? card.dex_ids.filter(value => Number.isInteger(value)) : []
  if (id == null && !playable_fingerprint && dex_ids.length === 0) return null
  return { id, playable_fingerprint, dex_ids }
}

export const DUPLICATE_REASON_KEYS = Object.freeze({
  exact: 'liveScan.setAsideReasonDuplicate',
  reprint: 'liveScan.setAsideReasonReprint',
  species: 'liveScan.setAsideReasonSpecies',
})

export function duplicateReasonKey(level) {
  return DUPLICATE_REASON_KEYS[level] || DUPLICATE_REASON_KEYS.exact
}

// The finishes a card's value is taken from. First Edition has no price path of
// its own in prices.js, so it would only repeat Normal.
const VALUE_FINISHES = Object.freeze(['Normal', 'Holo', 'Reverse Holo'])

// Lowercase, accents removed, spaces collapsed: the key both names are compared by.
function normalizeName(value) {
  if (value == null) return ''
  return String(value)
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

// A card's artist credit split into its people: "A & B", "A, B", "A / B", "A and B", "A、B".
function artistParts(artist) {
  return normalizeName(artist)
    .split(/\s*(?:&|,|\/|、)\s*|\s+and\s+/)
    .map(part => part.trim())
    .filter(Boolean)
}

/**
 * The remembered rules: `{ minValue, artists }`. `minValue` is a positive number
 * in the display currency, or null. `artists` are trimmed, de-duplicated
 * case-insensitively (first spelling kept), dropped when longer than the length
 * cap rather than cut short, and capped in number. Anything else is dropped.
 */
export function normalizeSetAside(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const number = typeof source.minValue === 'number' || typeof source.minValue === 'string'
    ? Number(source.minValue)
    : NaN
  const minValue = Number.isFinite(number) && number > 0 ? number : null

  const seen = new Set()
  const artists = []
  for (const entry of Array.isArray(source.artists) ? source.artists : []) {
    if (typeof entry !== 'string') continue
    const name = entry.trim()
    if (!name || name.length > SET_ASIDE_MAX_ARTIST_LENGTH) continue
    const key = normalizeName(name)
    if (!key || seen.has(key)) continue
    seen.add(key)
    artists.push(name)
    if (artists.length >= SET_ASIDE_MAX_ARTISTS) break
  }
  return { minValue, artists }
}

/** Is any rule on? Off is the default: no value and no artists. */
export function setAsideEnabled(setAside) {
  const rules = normalizeSetAside(setAside)
  return rules.minValue != null || rules.artists.length > 0
}

/**
 * Does an enabled value rule need a currency conversion to be evaluated?
 * Prices are in EUR, so only a non-EUR display currency needs a rate.
 */
export function setAsideNeedsConversion(setAside, priceSettings) {
  const rules = normalizeSetAside(setAside)
  if (rules.minValue == null) return false
  const currency = String(priceSettings?.currency || '').trim().toUpperCase()
  return currency !== 'EUR'
}

/** An enabled value rule that needs conversion but has no usable rate yet. */
export function setAsideMissingExchangeRate(setAside, priceSettings) {
  if (!setAsideNeedsConversion(setAside, priceSettings)) return false
  const rate = Number(priceSettings?.exchangeRate)
  return !Number.isFinite(rate) || rate <= 0
}

/** Card-fact request batches, keeping every request within the server cap. */
export function cardFactsChunks(cardIds = [], chunkSize = CARD_FACTS_CHUNK_SIZE) {
  const size = Math.max(1, Math.floor(Number(chunkSize)) || CARD_FACTS_CHUNK_SIZE)
  const ids = Array.isArray(cardIds) ? cardIds : []
  const chunks = []
  for (let index = 0; index < ids.length; index += size) {
    chunks.push(ids.slice(index, index + size))
  }
  return chunks
}

/**
 * The card's value in the display currency: the highest price across its normal,
 * holo and reverse finishes, taken with the same helper the card tiles use
 * (prices.js getPrimaryCardPrice, which returns EUR), then converted.
 *
 * `priceSettings` is what the app's SettingsContext provides:
 *   - `pricePrimary`: the price setting, e.g. 'trend' (settings.price_primary)
 *   - `currency`: the display currency code, e.g. 'EUR' (settings.currency)
 *   - `exchangeRate`: EUR to the display currency (SettingsContext `exchangeRate`,
 *     1 for EUR, null while the rate is unknown)
 *
 * Returns `{ amount, currency }` rounded to cents, or null when the card has no
 * positive price or the rate is not known (no value is guessed). Yen-only prices
 * are ignored: prices.js only reads them through price_jpy_eur_equivalent, which
 * is already EUR. A price exactly on the threshold counts.
 */
export function cardValue(facts, priceSettings) {
  if (!facts || typeof facts !== 'object') return null
  const currency = String(priceSettings?.currency || '').trim().toUpperCase()
  const rate = Number(priceSettings?.exchangeRate)
  if (!/^[A-Z]{3}$/.test(currency) || !Number.isFinite(rate) || rate <= 0) return null

  let highest = 0
  for (const variant of VALUE_FINISHES) {
    const eur = Number(getPrimaryCardPrice(facts, variant, priceSettings?.pricePrimary))
    if (Number.isFinite(eur) && eur > highest) highest = eur
  }
  if (highest <= 0) return null
  return { amount: Math.round(highest * rate * 100) / 100, currency }
}

/**
 * Why a card goes on the set-aside pile: `[]` when nothing matches or the facts
 * are missing. Value reasons use the rule's threshold as `amount` (what the cue
 * says, "Over 20"), and carry the card's own converted value as `value`. Artist
 * reasons carry the collector's chosen spelling as `name`.
 *
 * An artist matches when the chosen name equals the card's whole artist credit,
 * or one of its people exactly. "Arita" does not match "Mitsuhiro Arita".
 */
export function setAsideReasons(facts, setAside, priceSettings) {
  if (!facts || typeof facts !== 'object' || !setAsideEnabled(setAside)) return []
  const rules = normalizeSetAside(setAside)
  const reasons = []

  if (rules.minValue != null) {
    const value = cardValue(facts, priceSettings)
    if (value && value.amount >= rules.minValue) {
      reasons.push({ kind: 'value', amount: rules.minValue, currency: value.currency, value: value.amount })
    }
  }

  const credit = normalizeName(facts.artist)
  if (credit && rules.artists.length) {
    const parts = artistParts(facts.artist)
    for (const name of rules.artists) {
      const key = normalizeName(name)
      if (key === credit || parts.includes(key)) reasons.push({ kind: 'artist', name })
    }
  }
  return reasons
}

/**
 * The cue's short line, reasons joined with " · ", e.g. "Over $20 · Mitsuhiro Arita".
 * `formatAmount(amount, currency)` formats a money figure. `formatValueReason(text)`
 * wraps it; the default is English, and the UI should pass the translated
 * `liveScan.setAsideReasonValue`. `formatDuplicateReason(where)` names a
 * duplicate capture; the UI passes `liveScan.setAsideReasonDuplicate`.
 */
export function setAsideCueText(
  reasons,
  formatAmount,
  formatValueReason = text => `Over ${text}`,
  formatDuplicateReason = level => (level === 'reprint' ? 'Another printing' : level === 'species' ? 'Same Pokémon' : 'Duplicate'),
) {
  if (!Array.isArray(reasons) || reasons.length === 0) return ''
  return reasons
    .map(reason => {
      if (reason?.kind === 'duplicate') return formatDuplicateReason(reason.level ?? 'exact', reason.where)
      if (reason?.kind === 'value') {
        const text = typeof formatAmount === 'function'
          ? formatAmount(reason.amount, reason.currency)
          : `${reason.amount} ${reason.currency}`
        return formatValueReason(text)
      }
      return reason?.name ?? ''
    })
    .filter(Boolean)
    .join(' · ')
}

// Where Live scan already had a card it captured again (capture defaults'
// `duplicateOf`): "tray" or "queue". Anything else is not a duplicate flag.
const DUPLICATE_SOURCES = new Set(['tray', 'queue'])

/** The duplicate reason a Live scan capture carries, or null. */
export function duplicateCaptureReason(item) {
  const defaults = item?.captureDefaults
  const where = defaults?.duplicateOf
  if (!DUPLICATE_SOURCES.has(where)) return null
  const level = defaults?.duplicateLevel
  return {
    kind: 'duplicate',
    where,
    level: level === 'reprint' || level === 'species' ? level : 'exact',
  }
}
