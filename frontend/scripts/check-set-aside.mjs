// Guards Live scan's "set aside" rules and matching (src/utils/setAside.js).
// Run with: node scripts/check-set-aside.mjs
import {
  CARD_FACTS_CHUNK_SIZE,
  SET_ASIDE_TEAL,
  cardFactsChunks,
  cardValue,
  normalizeSetAside,
  setAsideCueText,
  setAsideEnabled,
  setAsideMissingExchangeRate,
  setAsideNeedsConversion,
  setAsideReasons,
  splitSetAsideScanItems,
} from '../src/utils/setAside.js'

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
  equal('a translated duplicate reason is passed in, after a rule',
    setAsideCueText([{ kind: 'artist', name: 'Ken Sugimori' }, { kind: 'duplicate', where: 'queue' }], money, undefined, () => 'Doublon'),
    'Ken Sugimori · Doublon')
  check('the teal colour is set', SET_ASIDE_TEAL === '#14b8a6')
}

// ── the review page's group ──────────────────────────────────────────────
{
  const factsById = {
    c1: { id: 'c1', lang: 'en', artist: 'Mitsuhiro Arita', price_trend: 1 },
    c2: { id: 'c2', lang: 'en', artist: 'Ken Sugimori', price_trend: 1 },
    c3: { id: 'c3', lang: 'en', artist: 'Someone Else', price_trend: 5 },
  }
  const items = [
    { id: 1, matches: [{ id: 'c1' }] },
    { id: 2, matches: [{ id: 'c2' }] },
    { id: 3, resolved: true, matches: [{ id: 'c1' }] },
    { id: 4, matches: [] },
    { id: 5, matches: [{ id: 'c1' }] },
    { id: 6, matches: [{ id: 'c3' }, { id: 'c1' }] },
    { id: 7, matches: [{ id: 'missing' }] },
  ]
  const split = splitSetAsideScanItems(items, factsById, { minValue: 20, artists: ['Mitsuhiro Arita'] }, EUR)
  equal('set-aside items keep their order, by the top match only',
    split.setAside.map(entry => entry.item.id), [1, 5])
  equal('each carries its reasons', split.setAside[0].reasons, [{ kind: 'artist', name: 'Mitsuhiro Arita' }])
  equal('the rest keep their order; resolved, unmatched and empty ones stay there',
    split.rest.map(item => item.id), [2, 3, 4, 6, 7])
  const off = splitSetAsideScanItems(items, factsById, OFF, EUR)
  equal('rules off: everything is rest', off.setAside.length + off.rest.length, items.length)
  equal('rules off: nothing set aside', off.setAside, [])
  equal('no items is fine', splitSetAsideScanItems(undefined, undefined, OFF, EUR), { setAside: [], rest: [] })
  const dupes = [
    { id: 21, matches: [{ id: 'c2' }], captureDefaults: { duplicateOf: 'tray' } },
    { id: 22, matches: [], captureDefaults: { duplicateOf: 'queue' } },
    { id: 23, resolved: true, matches: [{ id: 'c2' }], captureDefaults: { duplicateOf: 'tray' } },
    { id: 24, matches: [{ id: 'c2' }], captureDefaults: { duplicateOf: 'elsewhere' } },
    { id: 25, matches: [{ id: 'c1' }], captureDefaults: { duplicateOf: 'queue' } },
  ]
  const flagged = splitSetAsideScanItems(dupes, factsById, OFF, EUR)
  equal('rules off: an unresolved duplicate capture is set aside, matched or not',
    flagged.setAside.map(entry => [entry.item.id, entry.reasons]),
    [[21, [{ kind: 'duplicate', where: 'tray' }]], [22, [{ kind: 'duplicate', where: 'queue' }]], [25, [{ kind: 'duplicate', where: 'queue' }]]])
  equal('resolved or unknown flags stay in the rest', flagged.rest.map(item => item.id), [23, 24])
  equal('rules on: the rule reason comes first',
    splitSetAsideScanItems(dupes, factsById, { minValue: null, artists: ['Mitsuhiro Arita'] }, EUR).setAside.find(entry => entry.item.id === 25).reasons,
    [{ kind: 'artist', name: 'Mitsuhiro Arita' }, { kind: 'duplicate', where: 'queue' }])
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

if (failures) {
  console.error(`${failures} set-aside check(s) failed`)
  process.exit(1)
}
console.log(`set-aside sanity check passed (${checks} checks)`)
