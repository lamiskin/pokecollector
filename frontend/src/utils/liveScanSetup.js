// Live scan's start-of-session answers (phase 1 of docs/FORK_LIVE_CAPTURE_PLAN.md).
//
// The sheet asks where the cards go, their common finish and condition, and
// their language. Finish and condition *are* the review page's scan defaults
// (utils/scanDefaults.js): the sheet reads them as its starting values and
// writes them back on Start, so the review page files every card of the session
// with them and shows them as "session" values it can still change. A blank
// answer means "mixed": the field is left to the review page as before.
//
// Destination, language, the owned cue and the set-aside rules are remembered
// per user on the server (GET/PUT /api/live-scan/setup), so a session started on
// the phone is reviewed with the same rules on the desktop, and cached in this
// browser (`syncLiveScanSetup`). The destination goes on the
// scan batch (`binder_id`); the language decides whether CollectorVision may
// name cards: its catalogue is English only (TCGplayer category 3, 2026-12-03),
// so a Japanese session runs without identity rather than with wrong names.
//
// Pure and DOM-free: scripts/check-live-scan-setup.mjs drives it.
import { SCAN_CONDITIONS } from './scanDefaults.js'
import { CARD_VARIANTS } from './cardVariants.js'
import {
  DEFAULT_DUPLICATE_LEVEL,
  DUPLICATE_LEVELS,
  normalizeDuplicateLevel,
  normalizeSetAside,
} from './setAside.js'

export { DEFAULT_DUPLICATE_LEVEL, DUPLICATE_LEVELS, duplicateLevelIsLoose, normalizeDuplicateLevel } from './setAside.js'

export const LIVE_SCAN_SETUP_KEY = 'live-scan-setup-v1'
export const LIVE_SCAN_LANGUAGES = Object.freeze(['en', 'ja', 'mixed'])
export const DEFAULT_LIVE_SCAN_LANGUAGE = 'en'
// "Tell me if I already own it": which levels, and where to look. All levels
// off means the cue is off (the default).
export const OWNED_LEVELS = Object.freeze(['exact', 'reprint', 'species'])
export const OWNED_SCOPES = Object.freeze(['collection', 'lists'])

const defaultStorage = () => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

const listId = id => ((typeof id === 'string' && /^\d+$/.test(id.trim()))
  ? id.trim()
  : (Number.isInteger(id) && id > 0 ? String(id) : ''))

/** The owned-cue settings: known levels in order, a scope, list ids as strings. */
export function normalizeOwnedSetup(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const levels = new Set(Array.isArray(source.levels) ? source.levels : [])
  return {
    levels: OWNED_LEVELS.filter(level => levels.has(level)),
    scope: OWNED_SCOPES.includes(source.scope) ? source.scope : 'collection',
    binderIds: [...new Set((Array.isArray(source.binderIds) ? source.binderIds : []).map(listId).filter(Boolean))],
  }
}

/**
 * Only known values: a destination id as a string ('' for none), a language and
 * the owned-cue settings.
 */
export function normalizeLiveScanSetup(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const binderId = listId(source.binderId)
  const lang = LIVE_SCAN_LANGUAGES.includes(source.lang) ? source.lang : DEFAULT_LIVE_SCAN_LANGUAGE
  return {
    binderId,
    lang,
    owned: normalizeOwnedSetup(source.owned),
    setAside: normalizeSetAside(source.setAside),
    duplicates: normalizeDuplicateLevel(source.duplicates),
  }
}

export function readLiveScanSetup(storage = defaultStorage()) {
  try {
    return normalizeLiveScanSetup(JSON.parse(storage?.getItem?.(LIVE_SCAN_SETUP_KEY) || '{}'))
  } catch {
    return normalizeLiveScanSetup({})
  }
}

/** The untouched default: nothing worth keeping on the server. */
export function isDefaultLiveScanSetup(setup) {
  return JSON.stringify(normalizeLiveScanSetup(setup)) === JSON.stringify(normalizeLiveScanSetup({}))
}

/**
 * The collector's remembered setup. The server's copy wins and is cached here;
 * when the server has none, this browser's own answers (saved before the server
 * kept them) are uploaded once. Without the server (offline, or Live scan not
 * offered) this browser's copy. Never throws.
 */
export async function syncLiveScanSetup({ fetchSetup, saveSetup, storage = defaultStorage() } = {}) {
  const local = readLiveScanSetup(storage)
  let server
  try {
    server = (await fetchSetup())?.setup ?? null
  } catch {
    return local
  }
  if (server && typeof server === 'object') return writeLiveScanSetup(server, storage)
  if (!isDefaultLiveScanSetup(local)) {
    try {
      await saveSetup(local)
    } catch {
      // Uploaded on the next visit instead.
    }
  }
  return local
}

export function writeLiveScanSetup(setup, storage = defaultStorage()) {
  const normalized = normalizeLiveScanSetup(setup)
  try {
    storage?.setItem?.(LIVE_SCAN_SETUP_KEY, JSON.stringify(normalized))
  } catch {
    // Private mode or a full quota: the answers still apply to this session.
  }
  return normalized
}

/**
 * The sheet's starting values: the remembered destination and language, and the
 * review page's current finish and condition defaults. A remembered destination
 * that no longer exists starts as "none" rather than pointing nowhere.
 */
export function initialSheetValues({ setup, scanDefaults = {}, binderIds = null } = {}) {
  const remembered = normalizeLiveScanSetup(setup)
  const ids = Array.isArray(binderIds) ? binderIds.map(String) : null
  const known = !ids || ids.includes(remembered.binderId)
  return {
    binderId: known ? remembered.binderId : '',
    lang: remembered.lang,
    // Lists that no longer exist are dropped from the owned-cue scope.
    owned: { ...remembered.owned, binderIds: ids ? remembered.owned.binderIds.filter(id => ids.includes(id)) : remembered.owned.binderIds },
    // "Tell me to set it aside": worth over an amount, or by these artists. Off by default.
    setAside: remembered.setAside,
    duplicates: remembered.duplicates,
    condition: SCAN_CONDITIONS.includes(scanDefaults.condition) ? scanDefaults.condition : '',
    variant: CARD_VARIANTS.includes(scanDefaults.variant) ? scanDefaults.variant : '',
  }
}

/**
 * The scan defaults to write on Start. Finish and condition are set, or removed
 * when "mixed"; the language default follows a single-language session and is
 * removed for a mixed one. Printing details and anything else stored is kept.
 */
export function scanDefaultsForSession(current = {}, { condition = '', variant = '', lang = DEFAULT_LIVE_SCAN_LANGUAGE } = {}) {
  const next = { ...current }
  delete next.revision
  if (SCAN_CONDITIONS.includes(condition)) next.condition = condition
  else delete next.condition
  if (CARD_VARIANTS.includes(variant)) next.variant = variant
  else delete next.variant
  if (lang === 'en' || lang === 'ja') next.lang = lang
  else delete next.lang
  return next
}

/**
 * May CollectorVision name cards in this session? Only in a language it has a
 * catalogue for here (`identityLanguages`, from /api/live-scan/status): an
 * English answer must never stand in for a Japanese printing. A mixed session
 * is named when any catalogue is available.
 */
export function identityAllowedFor(lang, identityLanguages = []) {
  const languages = Array.isArray(identityLanguages) ? identityLanguages : []
  if (lang === 'mixed') return languages.length > 0
  return languages.includes(lang)
}
