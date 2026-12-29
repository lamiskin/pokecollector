// Checks for the scan-defaults model: validation, clear-vs-inherit,
// persistence revisions, staged snapshots, per-field resolution and bounded
// batch fetching.
//
// These rules decide what an accepted scan is filed as and what the row claims
// about each field, so a regression is either a wrong collection row or a
// provenance label that overstates what the collector chose.
import {
  COLLECTION_DEFAULTS_CHUNK_SIZE,
  DEFAULT_SCAN_CONDITION,
  SCAN_CONDITIONS,
  SCAN_DEFAULTS_STORAGE_KEY,
  applyDefaultsToStagedItems,
  defaultsForScanItem,
  fetchCollectionDefaults,
  normalizeCollectionDefaultsMap,
  normalizeCollectionSuggestion,
  normalizeScanDefaults,
  readScanDefaults,
  recordItemSnapshot,
  resolveScanItemDefaults,
  scanDefaultSummary,
  scanDefaultsValues,
  scanFieldProvenance,
  scanFieldSummary,
  scanSuggestionDiffers,
  writeScanDefaults,
} from '../src/utils/scanDefaults.js'
import { CARD_VARIANTS } from '../src/utils/cardVariants.js'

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

const memoryStorage = (initial = null) => {
  let value = initial
  return {
    getItem: key => (key === SCAN_DEFAULTS_STORAGE_KEY ? value : null),
    setItem: (key, next) => { if (key === SCAN_DEFAULTS_STORAGE_KEY) value = next },
    value: () => value,
  }
}

// ─── Validation and normalisation ──────────────────────────────────────────
{
  const full = normalizeScanDefaults({
    condition: 'lp', variant: 'Reverse Holo', printingDetails: ['Shadowless', 'shadowless'],
    lang: 'EN', binderTarget: '  binder-7  ', revision: 4,
  })
  check('a valid default keeps every field', same(full, {
    revision: 4,
    condition: 'LP',
    variant: 'Reverse Holo',
    printingDetails: ['Shadowless'],
    lang: 'en',
    binderTarget: 'binder-7',
  }), JSON.stringify(full))
  check('condition is canonicalised from its documented spelling',
    SCAN_CONDITIONS.includes(full.condition))
  check('variant is canonicalised from a lowercase spelling',
    CARD_VARIANTS.includes(full.variant))

  check('an unknown condition is normalised away',
    normalizeScanDefaults({ condition: 'Near Mint' }).condition === undefined)
  check('an unknown variant is normalised away',
    normalizeScanDefaults({ variant: 'Glossy' }).variant === undefined)
  check('an empty printing-details list is a value, not an absence',
    same(normalizeScanDefaults({ printingDetails: [] }).printingDetails, []))
  check('a null printing-details value is an explicit clear',
    normalizeScanDefaults({ printingDetails: null }).printingDetails === null)
  check('an empty language is an explicit clear',
    normalizeScanDefaults({ lang: '' }).lang === null)
  check('a malformed printing-details value is normalised away',
    normalizeScanDefaults({ printingDetails: 'Shadowless' }).printingDetails === undefined)
  check('an invalid language is normalised away',
    normalizeScanDefaults({ lang: 'not a language' }).lang === undefined)
  check('non-object input becomes no defaults',
    same(normalizeScanDefaults(null), { revision: 0 }) && same(normalizeScanDefaults('NM'), { revision: 0 }))
  check('the four valid conditions survive',
    SCAN_CONDITIONS.every(condition => normalizeScanDefaults({ condition }).condition === condition))
  check('every canonical variant survives',
    CARD_VARIANTS.every(variant => normalizeScanDefaults({ variant }).variant === variant))
  check('scanDefaultsValues omits revision and keeps clears',
    same(scanDefaultsValues({ revision: 9, condition: 'NM', printingDetails: [] }), {
      condition: 'NM', printingDetails: [],
    }))
}

// ─── Persistence and revision ──────────────────────────────────────────────
{
  const storage = memoryStorage()
  const first = writeScanDefaults({ condition: 'MP', variant: 'Holo', lang: 'DE' }, storage)
  check('the first write advances the revision to 1', first.revision === 1, JSON.stringify(first))
  check('writing persists under the documented key',
    storage.value() !== null && JSON.parse(storage.value()).condition === 'MP',
    storage.value())
  check('reading restores the persisted defaults',
    same(readScanDefaults(storage), {
      revision: 1, condition: 'MP', variant: 'Holo', lang: 'de',
    }))

  const second = writeScanDefaults({ ...readScanDefaults(storage), printingDetails: [] }, storage)
  check('a later write advances the revision again', second.revision === 2, JSON.stringify(second))
  check('a later write keeps the explicit empty tag list',
    same(readScanDefaults(storage).printingDetails, []))

  check('corrupt storage reads as revision 0',
    same(readScanDefaults(memoryStorage('{not json')), { revision: 0 }))

  const hostile = memoryStorage(JSON.stringify({ condition: 'mint', variant: 'Nope', lang: 5 }))
  check('stored unknown values are not applied on read',
    same(readScanDefaults(hostile), { revision: 0, condition: 'Mint' }), JSON.stringify(readScanDefaults(hostile)))

  const throwing = { getItem: () => { throw new Error('blocked') }, setItem: () => { throw new Error('blocked') } }
  check('a blocked storage reads as revision 0', same(readScanDefaults(throwing), { revision: 0 }))
  check('a blocked storage still returns in-memory defaults with a revision',
    same(writeScanDefaults({ condition: 'HP' }, throwing), { revision: 1, condition: 'HP' }))
}

// ─── Staged snapshots are immutable ────────────────────────────────────────
{
  const defaults = { revision: 3, condition: 'NM', variant: 'Holo', printingDetails: [], lang: null }
  const first = recordItemSnapshot({}, 7, defaults)
  check('a staged snapshot records values and revision',
    same(first, {
      '7': { values: { condition: 'NM', variant: 'Holo', printingDetails: [], lang: null }, revision: 3 },
    }), JSON.stringify(first))
  const later = recordItemSnapshot(first, 7, { revision: 4, condition: 'LP' })
  check('re-staging the same item never rewrites its snapshot', later === first)
  check('the first snapshot keeps its values after a defaults change',
    later['7'].values.condition === 'NM' && later['7'].revision === 3)

  const two = recordItemSnapshot(first, 8, { revision: 4, condition: 'MP' })
  const changed = applyDefaultsToStagedItems(two, [7], { revision: 5, condition: 'LP', variant: 'Normal' })
  check('apply-to-selected replaces only the chosen snapshot',
    changed['7'].values.condition === 'LP' && changed['7'].revision === 5)
  check('apply-to-selected leaves an unselected item alone',
    changed['8'].values.condition === 'MP' && changed['8'].revision === 4)
}

// ─── Per-field resolution matrix ───────────────────────────────────────────
{
  const resolution = resolveScanItemDefaults({
    overrides: {
      condition: { value: 'Mint', source: 'individual' },
      variant: { value: 'First Edition', source: 'bulk' },
    },
    snapshot: {
      values: { condition: 'LP', variant: 'Holo', lang: 'fr', printingDetails: ['Shadowless'] },
      revision: 2,
    },
    apiDefault: { condition: 'NM', variant: 'Normal', lang: 'en', printingDetails: [] },
  })
  check('individual beats the snapshot for its field',
    resolution.values.condition === 'Mint' && resolution.sources.condition === 'individual')
  check('bulk provenance survives for its field',
    resolution.values.variant === 'First Edition' && resolution.sources.variant === 'bulk')
  check('a field absent from overrides comes from the staged snapshot',
    resolution.values.lang === 'fr' && resolution.sources.lang === 'session')
  check('the snapshot supplies printing details too',
    same(resolution.values.printingDetails, ['Shadowless'])
    && resolution.sources.printingDetails === 'session')
  check('the matrix names every field separately', same(Object.keys(resolution.sources), [
    'condition', 'variant', 'printingDetails', 'lang',
  ]))

  const inherited = resolveScanItemDefaults({
    overrides: {},
    snapshot: {},
    apiDefault: { condition: DEFAULT_SCAN_CONDITION, variant: 'Normal', lang: 'en', printingDetails: [] },
  })
  check('the API default is named as api provenance',
    inherited.sources.condition === 'api' && inherited.values.condition === 'NM')
  check('a suggestion passed by mistake is never inherited',
    resolveScanItemDefaults({
      overrides: {},
      snapshot: {},
      suggestion: { condition: 'LP', variant: 'Holo' },
      apiDefault: { condition: 'NM', variant: 'Normal' },
    }).values.condition === 'NM')
}

// ─── Empty vs inherit ──────────────────────────────────────────────────────
{
  const clearedPrinting = resolveScanItemDefaults({
    snapshot: { values: { printingDetails: [] } },
    apiDefault: { printingDetails: ['Shadowless'] },
  })
  check('an explicit empty tag list blocks the inherited tags',
    same(clearedPrinting.values.printingDetails, [])
    && clearedPrinting.sources.printingDetails === 'session')
  const inheritedPrinting = resolveScanItemDefaults({
    snapshot: { values: {} },
    apiDefault: { printingDetails: ['Shadowless'] },
  })
  check('an absent tag list inherits',
    same(inheritedPrinting.values.printingDetails, ['Shadowless'])
    && inheritedPrinting.sources.printingDetails === 'api')

  const clearedLang = resolveScanItemDefaults({
    overrides: { lang: { value: null, source: 'individual' } },
    apiDefault: { lang: 'en' },
  })
  check('an explicit null language clears instead of inheriting',
    clearedLang.values.lang === null && clearedLang.sources.lang === 'individual')
  const emptyOverrideArray = resolveScanItemDefaults({
    overrides: { printingDetails: { value: [], source: 'individual' } },
    apiDefault: { printingDetails: ['Shadowless'] },
  })
  check('an empty override array is a set (clear) value',
    same(emptyOverrideArray.values.printingDetails, [])
    && emptyOverrideArray.sources.printingDetails === 'individual')
  check('an invalid override falls through to the next scope',
    resolveScanItemDefaults({
      overrides: { variant: { value: 'Glossy', source: 'individual' } },
      snapshot: { values: { variant: 'Normal' } },
    }).sources.variant === 'session')
}

// ─── Per-field provenance display ──────────────────────────────────────────
{
  const provenance = scanFieldProvenance({
    values: { condition: 'NM', variant: 'Holo', printingDetails: [], lang: null },
    sources: { condition: 'individual', variant: 'session', printingDetails: 'bulk', lang: 'individual' },
  })
  check('the display is one entry per field, never an aggregate', provenance.length === 4,
    JSON.stringify(provenance))
  check('each entry carries its own source',
    provenance.find(entry => entry.field === 'condition').source === 'individual'
    && provenance.find(entry => entry.field === 'variant').source === 'session'
    && provenance.find(entry => entry.field === 'printingDetails').source === 'bulk')
  check('an explicit clear is displayed as a value, not hidden',
    provenance.find(entry => entry.field === 'lang').label === 'none')
  check('a cleared tag list is displayed as none',
    scanFieldSummary('printingDetails', []) === 'none')
  check('an absent field has no display entry',
    scanFieldProvenance({ values: { condition: 'NM' }, sources: { condition: 'individual' } }).length === 1)
  check('revision is never shown as provenance',
    provenance.every(entry => entry.field !== 'revision'))
}

// ─── Suggestions ───────────────────────────────────────────────────────────
{
  const suggestion = normalizeCollectionSuggestion({
    condition: 'LP', variant: 'Holo', printing_details: ['Shadowless'], lang: 'EN',
    source: 'collection', quantity_owned: '2', last_added_at: '2026-11-01T10:00:00Z',
  })
  check('snake-case printing_details and a numeric quantity are normalised',
    same(suggestion.printingDetails, ['Shadowless'])
    && suggestion.quantityOwned === 2
    && suggestion.condition === 'LP'
    && suggestion.lang === 'en',
    JSON.stringify(suggestion))
  check('a suggestion with only ownership still survives',
    normalizeCollectionSuggestion({ quantity_owned: 1 })?.quantityOwned === 1)
  check('a zero-quantity empty suggestion is dropped',
    normalizeCollectionSuggestion({ quantity_owned: 0 }) === null)
  check('a non-object suggestion is dropped',
    normalizeCollectionSuggestion(null) === null && normalizeCollectionSuggestion('NM') === null)

  const results = normalizeCollectionDefaultsMap({
    results: {
      'sv1-1': { card_id: 'sv1-1', suggestion: { condition: 'NM', variant: 'Holo', quantity_owned: 1 } },
      'sv1-2': { condition: 'LP' },
      'sv1-3': null,
    },
    missing: ['sv2-1'],
  })
  check('a results-shaped batch map is parsed', Object.keys(results).length === 2, JSON.stringify(results))
  check('a nested suggestion entry is unwrapped',
    results['sv1-1']?.variant === 'Holo' && results['sv1-1']?.quantityOwned === 1)
  check('the older suggestions wrapper still parses as a fallback',
    normalizeCollectionDefaultsMap({ suggestions: { 'sv1-1': { condition: 'NM' } } })['sv1-1']?.condition === 'NM')

  check('a suggestion that matches the resolved values does not offer adoption',
    !scanSuggestionDiffers({ condition: 'NM', variant: 'Holo' }, { condition: 'NM', variant: 'Holo' }))
  check('a differing collection variant offers adoption',
    scanSuggestionDiffers({ condition: 'NM', variant: 'Holo' }, { condition: 'NM', variant: 'Normal' }))
  check('an ownership-only suggestion does not claim a value change',
    !scanSuggestionDiffers({ quantityOwned: 2 }, { condition: 'NM' }))
}

// ─── Summary ──────────────────────────────────────────────────────────────
{
  check('the suggestion summary joins condition, variant and annotations',
    scanDefaultSummary({ condition: 'NM', variant: 'Holo', printingDetails: ['Shadowless'] })
    === 'NM · Holo · Shadowless')
  check('the summary omits unset fields',
    scanDefaultSummary({ condition: 'NM', printingDetails: [] }) === 'NM')
}

// ─── Batch chunking and feature detection ─────────────────────────────────
{
  const ids = Array.from({ length: 120 }, (_, index) => `card-${index}`)
  const bodies = []
  let calls = 0
  const fakeFetch = async (url, options) => {
    calls += 1
    const body = JSON.parse(options.body)
    bodies.push(body.card_ids)
    check('a chunk never exceeds the backend limit',
      body.card_ids.length <= COLLECTION_DEFAULTS_CHUNK_SIZE, String(body.card_ids.length))
    check('the batch POST targets the collection-defaults path',
      url === '/api/cards/collection-defaults', url)
    const results = {}
    for (const id of body.card_ids) results[id] = { suggestion: { condition: 'NM', quantity_owned: 1 } }
    return { ok: true, status: 200, json: async () => ({ results }) }
  }
  const map = await fetchCollectionDefaults(ids, { fetchImpl: fakeFetch })
  check('more than 50 ids are split into bounded requests', calls === 3, `calls ${calls}`)
  check('every id is present across the chunks',
    bodies.flat().length === 120 && new Set(bodies.flat()).size === 120)
  check('the chunked results are merged',
    Object.keys(map).length === 120 && map['card-119']?.quantityOwned === 1)

  let notFoundCalls = 0
  const notFound = async () => { notFoundCalls += 1; return { ok: false, status: 404, json: async () => ({}) } }
  check('a missing endpoint falls back to no suggestion',
    same(await fetchCollectionDefaults(['a', 'b'], { fetchImpl: notFound }), {}))
  check('the fallback still makes one request per chunk', notFoundCalls === 1)
  check('an empty id list makes no request',
    same(await fetchCollectionDefaults([], { fetchImpl: notFound }), {}) && notFoundCalls === 1)

  let failedStatus = null
  const serverError = async () => ({ ok: false, status: 500, json: async () => ({}) })
  try {
    await fetchCollectionDefaults(['a'], { fetchImpl: serverError })
  } catch (error) {
    failedStatus = error.message
  }
  check('a non-404 failure rejects instead of returning no ownership',
    typeof failedStatus === 'string' && failedStatus.includes('500'), String(failedStatus))

  let partialError = null
  let mixedCalls = 0
  const oneChunkFails = async (url, options) => {
    mixedCalls += 1
    const body = JSON.parse(options.body)
    if (body.card_ids.includes('card-0')) return { ok: false, status: 503, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => ({ results: {} }) }
  }
  const splitIds = Array.from({ length: 60 }, (_, index) => `card-${index}`)
  try {
    await fetchCollectionDefaults(splitIds, { fetchImpl: oneChunkFails })
  } catch (error) {
    partialError = error.message
  }
  check('one failed chunk rejects the whole batch',
    mixedCalls === 2 && typeof partialError === 'string' && partialError.includes('503'), String(partialError))
}

// ── a Live scan capture's own finish and condition ──────────────────────
{
  const review = { revision: 3, condition: 'NM', variant: 'Normal', lang: 'en', printingDetails: ['1st'] }
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const ok = (name, cond) => { if (typeof check === 'function') check(name, cond); else if (!cond) { console.error('FAIL ' + name); process.exitCode = 1 } }
  ok('a scan without capture defaults uses the review defaults', defaultsForScanItem(review, null) === review)
  ok('a capture taken as LP Reverse Holo is staged so', same(defaultsForScanItem(review, { condition: 'LP', variant: 'Reverse Holo' }),
    { revision: 3, lang: 'en', printingDetails: ['1st'], condition: 'LP', variant: 'Reverse Holo' }))
  ok('a capture taken with both mixed leaves them unset, not the review default', same(defaultsForScanItem(review, {}),
    { revision: 3, lang: 'en', printingDetails: ['1st'] }))
}

if (failures) {
  console.error(`${failures} of ${checks} scan-defaults checks failed`)
  process.exit(1)
}
console.log(`All ${checks} scan-defaults checks passed`)
