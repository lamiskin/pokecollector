// Guards Live scan's "set aside" rules and matching (src/utils/setAside.js).
// Run with: node scripts/check-set-aside.mjs
import {
  CARD_FACTS_CHUNK_SIZE,
  DEFAULT_DUPLICATE_LEVEL,
  DUPLICATE_LEVELS,
  SET_ASIDE_TEAL,
  cardDuplicateInfo,
  cardFactsChunks,
  cardValue,
  duplicateCaptureReason,
  duplicateLevelAccepts,
  duplicateLevelBetween,
  duplicateLevelIsLoose,
  duplicateReasonKey,
  findDuplicateMatch,
  normalizeDuplicateLevel,
  normalizeSetAside,
  setAsideCueText,
  setAsideEnabled,
  setAsideMissingExchangeRate,
  setAsideNeedsConversion,
  setAsideReasons,
} from '../src/utils/setAside.js'
import { groupScanItems } from '../src/utils/scanGroups.js'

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

const OFF = { minValue: null, artists: [] }
const EUR = { pricePrimary: 'trend', currency: 'EUR', exchangeRate: 1 }
const USD = { pricePrimary: 'trend', currency: 'USD', exchangeRate: 1.1 }

// ── normalisation ────────────────────────────────────────────────────────
{
  equal('nothing remembered is off', normalizeSetAside(null), OFF)
  equal('junk is off', normalizeSetAside('nope'), OFF)
  equal('trimmed, de-duplicated case-insensitively, first spelling kept',
    normalizeSetAside({ minValue: '12.5', artists: ['  Ken Sugimori  ', 'ken SUGIMORI', 'Mitsuhiro Arita', ''] }),
    { minValue: 12.5, artists: ['Ken Sugimori', 'Mitsuhiro Arita'] })
  equal('accents and inner spacing count as the same artist',
    normalizeSetAside({ artists: ['Ryo Ueda', 'Ryō  Ueda'] }).artists, ['Ryo Ueda'])
  equal('capped at 20 artists',
    normalizeSetAside({ artists: Array.from({ length: 25 }, (_, i) => `Artist ${i}`) }).artists.length, 20)
  equal('a name over 100 characters is dropped, one at 100 is kept',
    normalizeSetAside({ artists: ['x'.repeat(101), 'y'.repeat(100)] }).artists, ['y'.repeat(100)])
  equal('bad minValue is null', ['abc', -5, 0, true, [5], null, ''].map(v => normalizeSetAside({ minValue: v }).minValue), [null, null, null, null, null, null, null])
  equal('artists that are not a list are dropped', normalizeSetAside({ minValue: 3, artists: 'Arita' }), { minValue: 3, artists: [] })
}

// ── enabled / off ────────────────────────────────────────────────────────
{
  check('off by default', !setAsideEnabled(undefined) && !setAsideEnabled(OFF))
  check('a value rule turns it on', setAsideEnabled({ minValue: 5, artists: [] }))
  check('an artist rule turns it on', setAsideEnabled({ minValue: null, artists: ['Arita'] }))
  check('a bad value alone leaves it off', !setAsideEnabled({ minValue: 'lots', artists: [] }))
}

// ── card value ───────────────────────────────────────────────────────────
{
  const plain = { id: 'p', lang: 'en', artist: 'Ken Sugimori', price_trend: 10, price_trend_holo: 25 }
  equal('the highest finish counts (reverse 25 beats normal 10)', cardValue(plain, EUR), { amount: 25, currency: 'EUR' })
  equal('converted to the display currency', cardValue(plain, USD), { amount: 27.5, currency: 'USD' })
  equal('no price means no value', cardValue({ id: 'n', lang: 'en', artist: 'X' }, EUR), null)
  equal('zero and junk prices are no value', cardValue({ lang: 'en', price_trend: 0, price_trend_holo: 'abc' }, EUR), null)
  equal('no facts means no value', cardValue(null, EUR), null)
  equal('no rate known (null) means no value, not a guess', cardValue(plain, { ...EUR, exchangeRate: null }), null)
  equal('a wrong currency code means no value', cardValue(plain, { ...EUR, currency: 'euro' }), null)
  equal('the chosen price setting is used', cardValue({ lang: 'en', price_trend: 10, price_avg30: 40 }, { ...EUR, pricePrimary: 'avg30' }), { amount: 40, currency: 'EUR' })
  equal('a tcgplayer price is converted from USD to EUR first',
    cardValue({ lang: 'en', price_tcg_normal_market: 10, price_tcg_usd_to_eur: 0.5 }, EUR), { amount: 5, currency: 'EUR' })
  equal('a yen-only card with no euro figure is ignored',
    cardValue({ lang: 'ja', price_jpy_normal: 5000 }, EUR), null)
  equal('a yen card with its euro equivalent counts it',
    cardValue({ lang: 'ja', price_jpy_eur_equivalent: 30 }, EUR), { amount: 30, currency: 'EUR' })
}

// ── value threshold ──────────────────────────────────────────────────────
{
  const card = (price) => ({ lang: 'en', artist: 'Ken Sugimori', price_trend: price })
  const rule = { minValue: 10, artists: [] }
  equal('under the threshold: no reason', setAsideReasons(card(9.99), rule, EUR), [])
  equal('exactly the threshold counts (>=)', setAsideReasons(card(10), rule, EUR), [{ kind: 'value', amount: 10, currency: 'EUR', value: 10 }])
  equal('over the threshold counts', setAsideReasons(card(10.01), rule, EUR), [{ kind: 'value', amount: 10, currency: 'EUR', value: 10.01 }])
  equal('the threshold is in the display currency: 10 EUR is 11 USD',
    setAsideReasons(card(10), { minValue: 11, artists: [] }, USD), [{ kind: 'value', amount: 11, currency: 'USD', value: 11 }])
  equal('a reverse-only price over the threshold still counts',
    setAsideReasons({ lang: 'en', artist: 'Ken', price_trend: 4, price_trend_holo: 25 }, { minValue: 20, artists: [] }, EUR).length, 1)
  equal('a missing price gives no value reason', setAsideReasons({ lang: 'en', artist: 'Ken' }, rule, EUR), [])
  equal('no rate gives no value reason', setAsideReasons(card(50), rule, { ...EUR, exchangeRate: null }), [])
}

// ── artists ──────────────────────────────────────────────────────────────
{
  const facts = (artist) => ({ lang: 'en', artist, price_trend: 1 })
  const by = (artist, names) => setAsideReasons(facts(artist), { minValue: null, artists: names }, EUR)
  equal('a whole credit matches its chosen spelling',
    by('Ken Sugimori & Mitsuhiro Arita', ['Ken Sugimori & Mitsuhiro Arita']), [{ kind: 'artist', name: 'Ken Sugimori & Mitsuhiro Arita' }])
  equal('one of several artists matches (ampersand)', by('Ken Sugimori & Mitsuhiro Arita', ['Mitsuhiro Arita']), [{ kind: 'artist', name: 'Mitsuhiro Arita' }])
  equal('comma-separated credit', by('5ban Graphics, Kagemaru Himeno', ['Kagemaru Himeno']), [{ kind: 'artist', name: 'Kagemaru Himeno' }])
  equal('the company name matches too', by('5ban Graphics, Kagemaru Himeno', ['5ban graphics']), [{ kind: 'artist', name: '5ban graphics' }])
  equal('slash, Japanese comma and "and" split too', by('A / B', ['B']).length + by('Kagemaru、Himeno', ['himeno']).length + by('Ken Sugimori and Mitsuhiro Arita', ['Ken Sugimori']).length, 3)
  equal('accents are ignored', by('Mitsuhiro Árita', ['mitsuhiro arita']), [{ kind: 'artist', name: 'mitsuhiro arita' }])
  equal('case is ignored', by('MITSUHIRO ARITA', ['Mitsuhiro Arita']).length, 1)
  equal('a surname alone does not match a full name', by('Mitsuhiro Arita', ['Arita']), [])
  equal('a first name alone does not match', by('Ken Sugimori & Mitsuhiro Arita', ['Ken']), [])
  equal('an unrelated artist does not match', by('Ken Sugimori', ['Mitsuhiro Arita']), [])
  equal('no artist on the card means no artist reason', by(undefined, ['Arita']), [])
  equal('a value and an artist reason both come back, value first',
    setAsideReasons({ lang: 'en', artist: 'Mitsuhiro Arita', price_trend: 30 }, { minValue: 20, artists: ['Mitsuhiro Arita'] }, EUR),
    [{ kind: 'value', amount: 20, currency: 'EUR', value: 30 }, { kind: 'artist', name: 'Mitsuhiro Arita' }])
}

// ── missing facts and off rules ──────────────────────────────────────────
{
  equal('missing facts give no reasons', setAsideReasons(null, { minValue: 1, artists: ['Arita'] }, EUR), [])
  equal('rules off give no reasons', setAsideReasons({ lang: 'en', artist: 'Arita', price_trend: 99 }, OFF, EUR), [])
}

// ── the cue text ─────────────────────────────────────────────────────────
{
  const money = (amount, currency) => (currency === 'USD' ? `$${amount}` : `${amount} ${currency}`)
  equal('value and artist, joined', setAsideCueText([
    { kind: 'value', amount: 20, currency: 'USD', value: 25 },
    { kind: 'artist', name: 'Mitsuhiro Arita' },
  ], money), 'Over $20 · Mitsuhiro Arita')
  equal('an English default for the value reason', setAsideCueText([{ kind: 'value', amount: 5, currency: 'EUR', value: 6 }], money), 'Over 5 EUR')
  equal('a translated value reason is passed in', setAsideCueText([{ kind: 'value', amount: 5, currency: 'EUR', value: 6 }], money, text => `Mehr als ${text}`), 'Mehr als 5 EUR')
  equal('no reasons, no text', setAsideCueText([], money), '')
  equal('a duplicate has an English default', setAsideCueText([{ kind: 'duplicate', where: 'tray' }], money), 'Duplicate')
  equal('the loose duplicate levels have their own labels',
    [
      setAsideCueText([{ kind: 'duplicate', where: 'tray', level: 'reprint' }], money),
      setAsideCueText([{ kind: 'duplicate', where: 'scan', level: 'species' }], money),
    ],
    ['Another printing', 'Same Pokémon'])
  equal('a translated duplicate reason is passed the level, after a rule',
    setAsideCueText(
      [{ kind: 'artist', name: 'Ken Sugimori' }, { kind: 'duplicate', where: 'queue', level: 'reprint' }],
      money, undefined, level => `Doublon:${level}`),
    'Ken Sugimori · Doublon:reprint')
  check('the teal colour is set', SET_ASIDE_TEAL === '#14b8a6')
}

// ── the review page's group ──────────────────────────────────────────────
{
  const factsById = {
    c1: { id: 'c1', lang: 'en', artist: 'Mitsuhiro Arita', price_trend: 1 },
    c2: { id: 'c2', lang: 'en', artist: 'Ken Sugimori', price_trend: 1 },
    c3: { id: 'c3', lang: 'en', artist: 'Someone Else', price_trend: 5 },
    c4: { id: 'c4', lang: 'en', artist: 'Mitsuhiro Arita', price_trend: 1 },
  }
  const card = id => ({ id, name: id, set: 'Set', number: '1', lang: 'en' })
  const scan = (id, cardId, extra = {}) => ({
    id, status: 'done', resolved: false, matches: cardId ? [card(cardId)] : [], recognized: {}, ...extra,
  })
  const items = [
    scan(1, 'c1'),
    scan(2, 'c2'),
    { ...scan(3, 'c1'), resolved: true },
    scan(4, null),
    scan(5, 'c4'),
    scan(6, 'c3', { matches: [card('c3'), card('c1')] }),
    scan(7, 'missing'),
  ]
  const groups = groupScanItems(items, {}, { factsById, setAside: { minValue: 20, artists: ['Mitsuhiro Arita'] }, priceSettings: EUR })
  equal('set-aside items keep their order, by the top match only',
    groups.setAside.map(entry => entry.item.id), [1, 5])
  equal('each carries its reasons', groups.setAside[0].reasons, [{ kind: 'artist', name: 'Mitsuhiro Arita' }])
  equal('unmatched items keep their order in Needs review',
    groups.needsReview.map(item => item.id), [2, 6, 7])
  equal('resolved and empty scans keep their own groups',
    [groups.done.map(item => item.id), groups.failed.map(item => item.id)], [[3], [4]])
  const off = groupScanItems(items, {}, { factsById, setAside: OFF, priceSettings: EUR })
  equal('rules off: nothing set aside', off.setAside, [])
  equal('rules off: every addable item still has a group', off.needsReview.length, 5)

  equal('a duplicate captures its reason only for tray or queue, with its level',
    [duplicateCaptureReason({ captureDefaults: { duplicateOf: 'tray' } }),
      duplicateCaptureReason({ captureDefaults: { duplicateOf: 'queue', duplicateLevel: 'species' } }),
      duplicateCaptureReason({ captureDefaults: { duplicateOf: 'elsewhere' } }),
      duplicateCaptureReason({})],
    [
      { kind: 'duplicate', where: 'tray', level: 'exact' },
      { kind: 'duplicate', where: 'queue', level: 'species' },
      null,
      null,
    ])
  const dupes = [
    scan(21, 'c2', { captureDefaults: { duplicateOf: 'tray' } }),
    scan(22, null, { captureDefaults: { duplicateOf: 'queue' } }),
    scan(23, 'c2', { resolved: true, captureDefaults: { duplicateOf: 'tray' } }),
    scan(24, 'c9', { captureDefaults: { duplicateOf: 'elsewhere' } }),
    scan(25, 'c1', { captureDefaults: { duplicateOf: 'queue' } }),
  ]
  const flagged = groupScanItems(dupes, {}, { factsById, setAside: OFF, priceSettings: EUR })
  equal('rules off: an unresolved duplicate capture is set aside, matched or not',
    flagged.setAside.map(entry => [entry.item.id, entry.reasons]),
    [
      [21, [{ kind: 'duplicate', where: 'tray', level: 'exact' }]],
      [25, [{ kind: 'duplicate', where: 'queue', level: 'exact' }]],
    ])
  equal('resolved or unknown flags keep their own groups',
    [flagged.done.map(item => item.id), flagged.needsReview.map(item => item.id), flagged.failed.map(item => item.id)],
    [[23], [24], [22]])
  equal('rules on: the rule reason comes first',
    groupScanItems(dupes, {}, { factsById, setAside: { minValue: null, artists: ['Mitsuhiro Arita'] }, priceSettings: EUR })
      .setAside.find(entry => entry.item.id === 25).reasons,
    [
      { kind: 'artist', name: 'Mitsuhiro Arita' },
      { kind: 'duplicate', where: 'queue', level: 'exact' },
    ])
}

// ── chunking and exchange-rate readiness ─────────────────────────────────
{
  equal('no ids makes no chunks', cardFactsChunks([]), [])
  const ids200 = Array.from({ length: 200 }, (_, i) => `c${i}`)
  equal('exactly the chunk size is one request', cardFactsChunks(ids200).length, 1)
  const ids205 = Array.from({ length: 205 }, (_, i) => `c${i}`)
  const chunks = cardFactsChunks(ids205)
  equal('more than 200 ids splits into bounded chunks',
    [CARD_FACTS_CHUNK_SIZE, chunks.length, chunks.map(chunk => chunk.length)], [200, 2, [200, 5]])
  equal('every id appears exactly once across chunks',
    [new Set(chunks.flat()).size, chunks.flat().length], [205, 205])

  const valueRule = { minValue: 20, artists: [] }
  const artistRule = { minValue: null, artists: ['Mitsuhiro Arita'] }
  check('a value rule needs conversion only outside EUR',
    !setAsideNeedsConversion(valueRule, EUR) && setAsideNeedsConversion(valueRule, USD))
  check('artist-only or off rules never need conversion',
    !setAsideNeedsConversion(artistRule, USD) && !setAsideNeedsConversion(OFF, USD))
  check('a missing exchange rate blocks only a value rule that needs conversion',
    setAsideMissingExchangeRate(valueRule, { currency: 'USD', exchangeRate: null })
    && !setAsideMissingExchangeRate(valueRule, EUR)
    && !setAsideMissingExchangeRate(artistRule, { currency: 'USD', exchangeRate: null })
    && !setAsideMissingExchangeRate(valueRule, USD))
}

// ── duplicate levels and matching ────────────────────────────────────────
{
  equal('the four levels are known, exact is the default',
    [DUPLICATE_LEVELS, DEFAULT_DUPLICATE_LEVEL, normalizeDuplicateLevel('junk'), normalizeDuplicateLevel('species')],
    [['off', 'exact', 'reprint', 'species'], 'exact', 'exact', 'species'])
  equal('only reprint and species are loose',
    ['off', 'exact', 'reprint', 'species', undefined].map(duplicateLevelIsLoose),
    [false, false, true, true, false])
  equal('labels match the levels',
    ['exact', 'reprint', 'species', 'junk'].map(duplicateReasonKey),
    ['liveScan.setAsideReasonDuplicate', 'liveScan.setAsideReasonReprint', 'liveScan.setAsideReasonSpecies', 'liveScan.setAsideReasonDuplicate'])
  const inkay = { id: 'sv03-137_en', playable_fingerprint: 'fp-inkay', dex_ids: [686] }
  const reprint = { id: 'sv04-90_en', playable_fingerprint: 'fp-inkay', dex_ids: [686] }
  const species = { id: 'sv04-91_en', playable_fingerprint: 'fp-other', dex_ids: [686] }
  const other = { id: 'swsh7-26_en', playable_fingerprint: 'fp-tentacool', dex_ids: [72] }
  equal('the tightest level between two cards',
    [
      duplicateLevelBetween(inkay, { ...inkay }),
      duplicateLevelBetween(inkay, reprint),
      duplicateLevelBetween(inkay, species),
      duplicateLevelBetween(inkay, other),
      duplicateLevelBetween(inkay, null),
    ],
    ['exact', 'reprint', 'species', null, null])
  equal('an empty fingerprint or dex list never matches',
    [
      duplicateLevelBetween({ id: 'a', playable_fingerprint: '' }, { id: 'b', playable_fingerprint: '' }),
      duplicateLevelBetween({ id: 'a', dex_ids: [] }, { id: 'b', dex_ids: [] }),
    ],
    [null, null])
  equal('levels nest: species accepts all, reprint accepts exact, exact only exact, off none',
    ['off', 'exact', 'reprint', 'species'].map(setting => (
      ['exact', 'reprint', 'species'].map(level => duplicateLevelAccepts(setting, level))
    )),
    [[false, false, false], [true, false, false], [true, true, false], [true, true, true]])
  equal('the tightest allowed match among others reports where it is',
    findDuplicateMatch(inkay, [
      { ...species, where: 'tray' },
      { ...reprint, where: 'queue' },
      { ...other, where: 'tray' },
    ], 'species'),
    { level: 'reprint', where: 'queue' })
  equal('... and a tighter match in another place beats a looser one',
    findDuplicateMatch(inkay, [
      { ...reprint, where: 'tray' },
      { ...inkay, where: 'queue' },
    ], 'species'),
    { level: 'exact', where: 'queue' })
  equal('... a setting ignores looser matches and off ignores all',
    [
      findDuplicateMatch(inkay, [{ ...species, where: 'tray' }], 'reprint'),
      findDuplicateMatch(inkay, [{ ...inkay, where: 'tray' }], 'off'),
    ],
    [null, null])
  equal('card facts are copied to only the matching fields',
    cardDuplicateInfo({ id: 'c1', name: 'Inkay', price_trend: 2, playable_fingerprint: 'fp', dex_ids: [686], extra: true }),
    { id: 'c1', playable_fingerprint: 'fp', dex_ids: [686] })
  equal('a card with nothing to match on gives no facts',
    [cardDuplicateInfo(null), cardDuplicateInfo({}), cardDuplicateInfo({ name: 'Inkay' })],
    [null, null, null])
}

if (failures) {
  console.error(`${failures} set-aside check(s) failed`)
  process.exit(1)
}
console.log(`set-aside sanity check passed (${checks} checks)`)
