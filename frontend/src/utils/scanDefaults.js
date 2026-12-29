// Scanner field defaults, their persisted shape, staged snapshots, and the
// per-field provenance used when an item is filed.
//
// Every rule above the network helper at the bottom is pure so it can be
// checked without a browser or a backend (scripts/check-scan-defaults.mjs).
//
// Field values have three states:
//   absent      inherit from the next scope
//   null        explicitly cleared (language)
//   [] / value  explicitly set (printing details may be set to no tags)
// `undefined` is never stored as a value; it means "no statement".
import { CARD_VARIANTS } from './cardVariants.js'
import { printingDetailNames } from './printingDetails.js'

export const SCAN_DEFAULTS_STORAGE_KEY = 'scan-defaults'

// The conditions the collection add form offers; the defaults must not invent a
// sixth value the rest of the app would not round-trip.
export const SCAN_CONDITIONS = ['Mint', 'NM', 'LP', 'MP', 'HP']
export const DEFAULT_SCAN_CONDITION = 'NM'

export const SCAN_DEFAULT_FIELDS = ['condition', 'variant', 'printingDetails', 'lang']

// The provenance vocabulary shown in the review rows. "Individual" and "bulk"
// are actions the collector took; "session" is a captured default; "suggestion"
// is a value they explicitly adopted from their collection; "api" is the only
// value nobody chose.
export const SCAN_FIELD_SOURCES = ['individual', 'bulk', 'session', 'suggestion', 'api']

// The backend rejects batches above this size, so the client chunks.
export const COLLECTION_DEFAULTS_CHUNK_SIZE = 50
export const COLLECTION_DEFAULTS_BATCH_PATH = '/api/cards/collection-defaults'

const CONDITION_BY_LOWER = new Map(SCAN_CONDITIONS.map(condition => [condition.toLowerCase(), condition]))
const VARIANT_BY_LOWER = new Map(CARD_VARIANTS.map(variant => [variant.toLowerCase(), variant]))

const normaliseCondition = value => (
  typeof value === 'string' ? CONDITION_BY_LOWER.get(value.trim().toLowerCase()) : undefined
)

const normaliseVariant = value => {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  // Canonical spelling is required: the API compares exact variant names.
  return CARD_VARIANTS.includes(trimmed)
    ? trimmed
    : VARIANT_BY_LOWER.get(trimmed.toLowerCase())
}

const normalisePrintingDetails = value => {
  if (value === null) return null
  if (!Array.isArray(value)) return undefined
  // An empty array is a statement ("no tags"), not an absence.
  return printingDetailNames(value)
}

const normaliseLang = value => {
  if (value === null) return null
  if (typeof value !== 'string') return undefined
  const lang = value.trim().toLowerCase()
  if (!lang) return null
  return /^[a-z]{2}(?:-[a-z0-9]{2,8})?$/.test(lang) ? lang : undefined
}

const NORMALISERS = {
  condition: normaliseCondition,
  variant: normaliseVariant,
  printingDetails: normalisePrintingDetails,
  lang: normaliseLang,
}

const normaliseField = (field, value) => NORMALISERS[field]?.(value)

const revisionOf = raw => {
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0
}

// A persisted defaults object. Unknown or malformed values are dropped rather
// than stored; explicit clears and empty tag lists survive.
export function normalizeScanDefaults(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const next = { revision: revisionOf(source.revision) }
  for (const field of SCAN_DEFAULT_FIELDS) {
    if (!Object.hasOwn(source, field)) continue
    const value = normaliseField(field, source[field])
    if (value !== undefined) next[field] = value
  }
  const binder = source.binderTarget
  if (typeof binder === 'string' && binder.trim()) next.binderTarget = binder.trim()
  else if (typeof binder === 'number' && Number.isFinite(binder)) next.binderTarget = binder
  return next
}

// Only the value fields, including explicit clears, for snapshots.
export function scanDefaultsValues(defaults) {
  const normalized = normalizeScanDefaults(defaults)
  const values = {}
  for (const field of SCAN_DEFAULT_FIELDS) {
    if (Object.hasOwn(normalized, field)) values[field] = normalized[field]
  }
  return values
}

const defaultStorage = () => {
  try {
    return typeof localStorage !== 'undefined' ? localStorage : null
  } catch {
    return null
  }
}

export function readScanDefaults(storage = defaultStorage()) {
  if (!storage?.getItem) return { revision: 0 }
  try {
    return normalizeScanDefaults(JSON.parse(storage.getItem(SCAN_DEFAULTS_STORAGE_KEY) || '{}'))
  } catch {
    // Corrupt or hand-edited JSON is treated as "no defaults", never as an
    // error that would stop the review page from opening.
    return { revision: 0 }
  }
}

// Every write advances the revision, so items staged afterwards can be told
// apart from items staged before the change.
export function writeScanDefaults(defaults, storage = defaultStorage(), { bumpRevision = true } = {}) {
  const normalized = normalizeScanDefaults(defaults)
  if (bumpRevision) {
    const current = readScanDefaults(storage)
    normalized.revision = revisionOf(current.revision) + 1
  }
  try {
    storage?.setItem?.(SCAN_DEFAULTS_STORAGE_KEY, JSON.stringify(normalized))
  } catch {
    // Private mode or a full quota: keep working with the in-memory copy.
  }
  return normalized
}

// ─── Staged snapshots ──────────────────────────────────────────────────────
// The defaults an item was staged with, frozen at first observation. Changing
// the session defaults later must not rewrite an existing snapshot; only the
// explicit "Apply to selected pending items" action replaces it.
// The defaults a scan is staged with: the review defaults, except that a Live
// scan capture carries the finish and condition in force when it was taken
// (`captureDefaults`, possibly changed mid-sitting); one it leaves out was
// "mixed" and stays unset. Other fields (language, printing details) still
// come from the review defaults.
export function defaultsForScanItem(defaults = {}, captureDefaults = null) {
  if (!captureDefaults || typeof captureDefaults !== 'object' || Array.isArray(captureDefaults)) return defaults
  const next = { ...defaults }
  delete next.condition
  delete next.variant
  if (captureDefaults.condition) next.condition = captureDefaults.condition
  if (captureDefaults.variant) next.variant = captureDefaults.variant
  return next
}

export function recordItemSnapshot(snapshots = {}, itemId, defaults = {}) {
  if (itemId === undefined || itemId === null) return snapshots
  const key = String(itemId)
  if (Object.hasOwn(snapshots, key)) return snapshots
  const normalized = normalizeScanDefaults(defaults)
  return {
    ...snapshots,
    [key]: { values: scanDefaultsValues(normalized), revision: normalized.revision },
  }
}

export function applyDefaultsToStagedItems(snapshots = {}, itemIds = [], defaults = {}) {
  const normalized = normalizeScanDefaults(defaults)
  const values = scanDefaultsValues(normalized)
  const next = { ...snapshots }
  for (const id of itemIds) {
    if (id === undefined || id === null) continue
    next[String(id)] = { values: { ...values }, revision: normalized.revision }
  }
  return next
}

// ─── Per-field resolution ──────────────────────────────────────────────────
// Precedence per field: an explicit item decision (individual, bulk or adopted
// suggestion) > the staged session snapshot > the API default. A collection
// suggestion is never inherited automatically.
export function resolveScanItemDefaults({
  overrides = {}, snapshot = {}, apiDefault = {},
} = {}) {
  const values = {}
  const sources = {}
  const snapshotValues = snapshot?.values || {}

  for (const field of SCAN_DEFAULT_FIELDS) {
    const override = overrides?.[field]
    if (override && typeof override === 'object' && Object.hasOwn(override, 'value')) {
      const value = normaliseField(field, override.value)
      if (value !== undefined) {
        values[field] = value
        sources[field] = SCAN_FIELD_SOURCES.includes(override.source) ? override.source : 'individual'
        continue
      }
    }

    if (Object.hasOwn(snapshotValues, field)) {
      const value = normaliseField(field, snapshotValues[field])
      if (value !== undefined) {
        values[field] = value
        sources[field] = 'session'
        continue
      }
    }

    values[field] = normaliseField(field, apiDefault[field])
    sources[field] = 'api'
  }

  return { values, sources }
}

// The values the express add paths (quick add, Add all, Add selected) file:
// the per-field resolver above, with the server's own defaults as the fallback.
// The catalogue's default finish is the caller's `catalogueVariant`; when it is
// not known yet (review summaries before fetching the catalogue), pass null so
// the finish resolves as "no value" rather than being guessed.
export function resolveScanItemAddValues({
  overrides = {}, snapshot = {}, catalogueVariant = null, lang = null,
} = {}) {
  return resolveScanItemDefaults({
    overrides,
    snapshot,
    apiDefault: {
      condition: DEFAULT_SCAN_CONDITION,
      variant: catalogueVariant,
      printingDetails: [],
      lang,
    },
  })
}

// One display token per field, never an aggregate. "none" is an explicit
// clear, not an absence.
export function scanFieldSummary(field, value) {
  if (value === undefined) return ''
  if (value === null) return 'none'
  if (field === 'printingDetails') return value.length ? value.join(', ') : 'none'
  return String(value)
}

export function scanFieldProvenance(resolution = {}) {
  const values = resolution.values || {}
  const sources = resolution.sources || {}
  return SCAN_DEFAULT_FIELDS
    .map(field => {
      const label = scanFieldSummary(field, values[field])
      if (!label) return null
      return { field, label, source: SCAN_FIELD_SOURCES.includes(sources[field]) ? sources[field] : 'api' }
    })
    .filter(Boolean)
}

// A suggestion arrives with `printing_details` (snake case) and a quantity.
// Keep the owned count even when the variant is unknown; it is evidence of
// ownership, never evidence of a variant.
export function normalizeCollectionSuggestion(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const normalized = normalizeScanDefaults({
    ...raw,
    printingDetails: raw.printingDetails ?? raw.printing_details,
  })
  const values = scanDefaultsValues(normalized)
  const quantity = Number(raw.quantity_owned ?? raw.quantityOwned)
  const quantityOwned = Number.isFinite(quantity) && quantity > 0 ? quantity : 0
  if (!Object.keys(values).length && !quantityOwned) return null
  return {
    ...values,
    quantityOwned,
    source: typeof raw.source === 'string' && raw.source.trim() ? raw.source.trim() : 'collection',
    lastAddedAt: raw.last_added_at ?? raw.lastAddedAt ?? null,
  }
}

// The batch contract is `{ results: { card_id: ... }, missing: [...] }`.
// Older `suggestions`/`defaults` wrappers are accepted as a fallback.
export function normalizeCollectionDefaultsMap(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {}
  const wrapped = payload.results ?? payload.suggestions ?? payload.defaults ?? payload
  const source = wrapped && typeof wrapped === 'object' && !Array.isArray(wrapped) ? wrapped : {}
  const result = {}
  for (const [cardId, entry] of Object.entries(source)) {
    const raw = entry && typeof entry === 'object' && 'suggestion' in entry ? entry.suggestion : entry
    const suggestion = normalizeCollectionSuggestion(raw)
    if (suggestion) result[String(cardId)] = suggestion
  }
  return result
}

export function scanSuggestionDiffers(suggestion, values = {}) {
  if (!suggestion) return false
  return SCAN_DEFAULT_FIELDS.some(field => {
    const suggestedValue = normaliseField(field, suggestion[field])
    if (suggestedValue === undefined) return false
    const current = field === 'printingDetails' ? (values[field] ?? []) : values[field]
    return JSON.stringify(suggestedValue) !== JSON.stringify(current ?? null)
  })
}

// Human summary for a suggestion block: "NM · Holo · Shadowless".
export function scanDefaultSummary(values = {}) {
  return [
    values.condition,
    values.variant,
    Array.isArray(values.printingDetails) && values.printingDetails.length
      ? values.printingDetails.join(', ')
      : null,
  ].filter(Boolean).join(' · ')
}

// ─── Network helper (not part of the pure model) ────────────────────────────
// The collection-defaults endpoint ships alongside this work. A 404 means the
// endpoint is not offered: a normal "no suggestion" answer. Any other failure
// rejects so callers can wait rather than treat incomplete ownership as new.
const authHeaders = () => {
  try {
    const token = typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null
    return token ? { Authorization: `Bearer ${token}` } : {}
  } catch {
    return {}
  }
}

export async function fetchCollectionDefaults(cardIds, {
  fetchImpl = typeof fetch === 'function' ? fetch : null,
  signal,
} = {}) {
  const ids = [...new Set((cardIds || []).map(id => String(id)).filter(Boolean))]
  if (!ids.length || !fetchImpl) return {}

  const chunks = []
  for (let index = 0; index < ids.length; index += COLLECTION_DEFAULTS_CHUNK_SIZE) {
    chunks.push(ids.slice(index, index + COLLECTION_DEFAULTS_CHUNK_SIZE))
  }

  const maps = await Promise.all(chunks.map(async chunk => {
    const response = await fetchImpl(COLLECTION_DEFAULTS_BATCH_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: JSON.stringify({ card_ids: chunk }),
      signal,
    })
    if (response.status === 404) return {}
    if (!response.ok) {
      throw new Error(`Collection defaults failed (${response.status})`)
    }
    return normalizeCollectionDefaultsMap(await response.json())
  }))

  return maps.reduce((merged, map) => ({ ...merged, ...map }), {})
}
