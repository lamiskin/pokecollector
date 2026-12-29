// Checks the review groups and quick selections (src/utils/scanGroups.js).
// Run with: node scripts/check-scan-groups.mjs
import { readFileSync } from 'node:fs'
import { ownedQuantityForItem } from '../src/utils/ownedCue.js'
import {
  DESTINATION_JOB,
  DESTINATION_NONE,
  applyScanDestinations,
  destinationPayload,
  displayOrder,
  groupScanItems,
  isAutoApproved,
  repeatedScanItemIds,
  scanGroupingReadiness,
  scanSetOptions,
  selectScanItemsBySet,
  selectScanRange,
} from '../src/utils/scanGroups.js'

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

const card = (id, set = 'Obsidian Flames', lang = 'en') => ({ id, set, lang, name: id, number: '1' })
const agreed = (id, cardId = 'a_en', extra = {}) => ({
  id, status: 'done', resolved: false, matches: [card(cardId)],
  recognized: { _agreement: { agrees: true, cardId } }, ...extra,
})
const open = (id, extra = {}) => ({ id, status: 'done', resolved: false, matches: [card(`c${id}_en`)], recognized: {}, ...extra })

{
  check('agreed on the first candidate is auto-approved', isAutoApproved(agreed(1)))
  check('... not when the agreed card is no longer first', !isAutoApproved({ ...agreed(1), matches: [card('other_en'), card('a_en')] }))
  check('... not when it disagrees', !isAutoApproved({ ...agreed(1), recognized: { _agreement: { agrees: false, cardId: 'a_en' } } }))
  check('... not once reviewed', !isAutoApproved({ ...agreed(1), resolved: true }))
  check('... not without a verdict', !isAutoApproved(open(1)))
}

{
  const items = [
    agreed(1), open(2), { id: 3, status: 'processing', resolved: false },
    { id: 4, status: 'failed', resolved: false }, { id: 5, status: 'done', resolved: false, matches: [] },
    { ...open(6), resolved: true }, agreed(7, 'owned_en'), agreed(8, 'b_en'),
  ]
  const groups = groupScanItems(items, { owned_en: { quantityOwned: 2 } }, { excluded: new Set([8]) })
  equal('auto-approved', groups.autoApproved.map(i => i.id), [1])
  equal('an owned card is never auto-approved', groups.owned.map(e => [e.item.id, e.quantity]), [[7, 2]])
  equal('needs review, including one taken out of auto-approved', groups.needsReview.map(i => i.id), [2, 8])
  equal('processing', groups.processing.map(i => i.id), [3])
  equal('failed and no candidates', groups.failed.map(i => i.id), [4, 5])
  equal('done', groups.done.map(i => i.id), [6])
  equal('display order follows the groups', displayOrder(groups).map(i => i.id), [1, 7, 2, 8, 3, 4, 5, 6])
  equal('each item reports its group', [1, 2, 3, 4, 5, 6, 7, 8].map(id => groups.itemGroups.get(id)),
    ['autoApproved', 'needsReview', 'processing', 'failed', 'failed', 'done', 'owned', 'needsReview'])
}

{
  const items = [open(1), open(2, { matches: [card('x', 'Base Set')] }), open(3), { ...open(4), resolved: true }]
  equal('sets, most common first', scanSetOptions(items).map(o => [o.label, o.count]), [['Obsidian Flames', 2], ['Base Set', 1]])
  equal('select one set (unreviewed only)', [...selectScanItemsBySet(items, 'Obsidian Flames|en')], [1, 3])
  const ordered = [open(1), { ...open(2), resolved: true }, open(3), open(4)]
  equal('a shift-click range skips reviewed items', [...selectScanRange(new Set([1]), ordered, 1, 4)].sort(), [1, 3, 4])
  equal('... backwards too, and can clear', [...selectScanRange(new Set([1, 3, 4]), ordered, 4, 3, false)], [1])
  equal('... without an anchor it is one toggle', [...selectScanRange(new Set(), ordered, 99, 3)], [3])
}

{
  let destinations = applyScanDestinations({}, [1, 2], '12')
  equal('move to a list', destinations, { 1: 12, 2: 12 })
  destinations = applyScanDestinations(destinations, [2], DESTINATION_NONE)
  equal('collection only is null', destinations, { 1: 12, 2: null })
  equal('the add sends the override', [destinationPayload(destinations, 1), destinationPayload(destinations, 2)], [{ binder_id: 12 }, { binder_id: null }])
  destinations = applyScanDestinations(destinations, [1, 2], DESTINATION_JOB)
  equal('back to the job\'s list sends nothing', destinationPayload(destinations, 1), {})
}

// ── set aside (utils/setAside.js rules, precedence in scanGroups.js) ─────
{
  const EUR = { pricePrimary: 'trend', currency: 'EUR', exchangeRate: 1 }
  const RULES = { minValue: 20, artists: ['Mitsuhiro Arita'] }
  const facts = (id, artist, price) => ({ id, lang: 'en', artist, price_trend: price })
  const factsById = {
    a_en: facts('a_en', 'Mitsuhiro Arita', 5),
    b_en: facts('b_en', 'Ken Sugimori', 30),
    c_en: facts('c_en', 'Ken Sugimori', 3),
    d_en: facts('d_en', 'Ken Sugimori', 30),
    h_en: facts('h_en', 'Ken Sugimori', 30),
    i_en: facts('i_en', 'Mitsuhiro Arita', 5),
  }
  const items = [
    agreed(1, 'b_en'),                       // agreed, worth over: set aside
    agreed(2, 'a_en'),                       // agreed, by the artist: set aside
    agreed(8, 'f_en'),                       // agreed, no rule matches: auto-approved
    open(3, { matches: [card('h_en')] }),    // worth over: set aside
    open(4, { matches: [card('e_en')] }),    // no facts: needs review
    open(5, { matches: [card('c_en')] }),    // owned, nothing to set aside: owned
    agreed(6, 'i_en'),            // taken out of auto-approved, by the artist: set aside
    open(7, { matches: [card('d_en')] }),    // owned and worth over: set aside, not owned
  ]
  const owned = { c_en: { quantityOwned: 1 }, d_en: { quantityOwned: 1 } }
  const options = { excluded: new Set([6]), factsById, setAside: RULES, priceSettings: EUR }
  const groups = groupScanItems(items, owned, options)
  equal('an agreed card a rule matches leaves auto-approved', groups.autoApproved.map(i => i.id), [8])
  equal('set aside: worth over or by an artist, in display order, agreed, owned or not',
    groups.setAside.map(entry => [entry.item.id, entry.reasons.map(reason => reason.kind)]),
    [[1, ['value']], [2, ['artist']], [3, ['value']], [6, ['artist']], [7, ['value']]])
  equal('set aside wins over already own', groups.owned.map(entry => [entry.item.id, entry.quantity]), [[5, 1]])
  equal('an unmatched card still needs review', groups.needsReview.map(i => i.id), [4])
  equal('the set-aside group is in the display order', displayOrder(groups).map(i => i.id), [8, 1, 2, 3, 6, 7, 5, 4])

  const off = groupScanItems(items, owned, { excluded: new Set([6]), factsById, priceSettings: EUR })
  equal('rules off: nothing moves', [off.setAside, off.owned.map(e => e.item.id), off.needsReview.map(i => i.id)], [[], [5, 7], [3, 4, 6]])
  const noFacts = groupScanItems(items, owned, { setAside: RULES, priceSettings: EUR })
  equal('no facts yet: nothing is set aside', noFacts.setAside, [])

  // A Live scan capture of a card already in the tray or the scan queue.
  const dupes = [
    agreed(11, 'f_en', { captureDefaults: { duplicateOf: 'queue' } }),        // agreed duplicate: set aside, not auto
    open(12, { matches: [card('c_en')], captureDefaults: { duplicateOf: 'tray' } }), // owned duplicate: set aside
    open(13, { matches: [card('b_en')], captureDefaults: { duplicateOf: 'tray' } }), // worth over and a duplicate
    agreed(14, 'g_en', { captureDefaults: { duplicateOf: 'recent' } }),       // not a duplicate flag
    { ...open(15, { matches: [card('f_en')], captureDefaults: { duplicateOf: 'tray' } }), resolved: true },
  ]
  const dupeOff = groupScanItems(dupes, owned, { factsById, priceSettings: EUR })
  equal('rules off: flagged duplicates are still set aside',
    dupeOff.setAside.map(entry => [entry.item.id, entry.reasons.map(reason => reason.kind)]),
    [[11, ['duplicate']], [12, ['duplicate']], [13, ['duplicate']]])
  equal('a duplicate is never auto-approved or owned', [dupeOff.autoApproved.map(i => i.id), dupeOff.owned], [[14], []])
  equal('a resolved duplicate is done', dupeOff.done.map(i => i.id), [15])
  const dupeOn = groupScanItems(dupes, owned, { factsById, setAside: RULES, priceSettings: EUR })
  equal('a rule and the duplicate flag both show',
    dupeOn.setAside.find(entry => entry.item.id === 13).reasons.map(reason => reason.kind), ['value', 'duplicate'])
}

// ── cards the collector already owns, let through ────────────────────────
{
  const owned = { a_en: { quantityOwned: 2 }, b_en: { quantityOwned: 1 }, c_en: { quantityOwned: 1 } }
  const items = [
    agreed(1, 'a_en'),                                                   // owned, agreed
    open(2, { matches: [card('b_en')] }),                                // owned, not agreed
    agreed(3, 'z_en'),                                                   // new, agreed
    agreed(4, 'c_en', { captureDefaults: { duplicateOf: 'queue' } }),    // owned duplicate: set aside
  ]
  const base = groupScanItems(items, owned)
  equal('by default owned cards are held', [base.owned.map(e => e.item.id), base.autoApproved.map(i => i.id), base.setAside.map(e => e.item.id)], [[1, 2], [3], [4]])
  const all = groupScanItems(items, owned, { includeOwned: true })
  equal('the switch lets agreed owned cards into Auto-approved in capture order', all.autoApproved.map(i => i.id), [1, 3])
  equal('... leaves non-agreed owned cards in Needs review', [all.owned.map(e => e.item.id), all.needsReview.map(i => i.id)], [[], [2]])
  equal('... set aside still beats the switch', all.setAside.map(e => e.item.id), [4])
  const one = groupScanItems(items, owned, { extraOwnedIds: new Set([2]) })
  equal('one card allowed as an extra moves alone', [one.owned.map(e => e.item.id), one.needsReview.map(i => i.id), one.autoApproved.map(i => i.id)], [[1], [2], [3]])
  const extraAgreed = groupScanItems(items, owned, { extraOwnedIds: new Set([1]) })
  equal('an agreed extra joins Auto-approved in capture order', [extraAgreed.autoApproved.map(i => i.id), extraAgreed.owned.map(e => e.item.id)], [[1, 3], [2]])
  const excluded = groupScanItems(items, owned, { includeOwned: true, excluded: new Set([1]) })
  equal('"Not this one" still removes one from Auto-approved', excluded.needsReview.map(i => i.id), [1, 2])
  const excludedExtra = groupScanItems(items, owned, { extraOwnedIds: new Set([1]), excluded: new Set([1]) })
  equal('"Not this one" still wins over an allowed extra',
    [excludedExtra.needsReview.map(i => i.id), excludedExtra.owned.map(e => e.item.id)], [[1], [2]])
  equal('an allowed owned card is in the display order as auto-approved', displayOrder(all).map(i => i.id).slice(0, 3), [1, 3, 4])
}

// ── capture order and best-match ownership ────────────────────────────────
{
  const items = [
    agreed(1, 'z_en'),
    agreed(2, 'a_en'),
    open(3, { matches: [card('b_en'), card('z_en')] }),
    agreed(4, 'y_en'),
  ]
  const owned = { a_en: { quantityOwned: 1 }, b_en: { quantityOwned: 1 } }
  const groups = groupScanItems(items, owned, { includeOwned: true })
  equal('owned cards let through keep capture order within a group',
    groups.autoApproved.map(i => i.id), [1, 2, 4])
  equal('a non-agreed owned card let through stays in Needs review',
    groups.needsReview.map(i => i.id), [3])
  equal('owned quantity comes from the best match only',
    ownedQuantityForItem(open(5, { matches: [card('new_en'), card('a_en')] }), owned), 0)
  equal('... and matches the best match when it is owned',
    ownedQuantityForItem(agreed(6, 'a_en'), owned), 1)
  const secondCandidateOwned = groupScanItems(
    [open(7, { matches: [card('new_en'), card('a_en')] })],
    owned,
  )
  equal('an owned second candidate does not move a card to Already own',
    [secondCandidateOwned.owned.length, secondCandidateOwned.needsReview.map(i => i.id)], [0, [7]])
}

// ── repeats of a card within one scan ─────────────────────────────────────
{
  const ids = items => [...repeatedScanItemIds(items).keys()]
  const at = (position, item) => ({ ...item, position })
  const pair = [at(5, agreed(1, 'a_en')), at(2, agreed(2, 'a_en')), at(3, agreed(3, 'b_en'))]
  equal('the later capture is the repeat, whatever the list order', ids(pair), [1])
  const groups = groupScanItems(pair, { a_en: { quantityOwned: 1 } }, { includeOwned: true })
  equal('an unflagged repeat is set aside, not auto-approved',
    [groups.autoApproved.map(i => i.id), groups.setAside.map(e => [e.item.id, e.reasons])],
    [[2, 3], [[1, [{ kind: 'duplicate', where: 'scan', level: 'exact' }]]]])
  const added = { ...agreed(1, 'x_en'), resolved: true, confirmedCardId: 'a_en', reviewOutcome: { result: 'added', cardId: 'a_en' } }
  equal('a copy stays a repeat once the other is added, also when captured first', ids([agreed(2, 'a_en'), added]), [2])
  equal('... and an added scan counts as the card it was filed as', ids([added, agreed(2, 'x_en')]), [])
  equal('a dismissed copy does not make the other one a repeat',
    ids([{ ...agreed(1, 'a_en'), resolved: true, reviewOutcome: { result: 'dismissed', cardId: 'a_en' } }, agreed(2, 'a_en')]), [])
  equal('another printing or language is no repeat', ids([agreed(1, 'a_en'), agreed(2, 'a_ja'), agreed(3, 'b_en')]), [])
  const flagged = groupScanItems([agreed(1, 'a_en'), agreed(2, 'a_en', { captureDefaults: { duplicateOf: 'queue' } })])
  equal('a flagged repeat has one duplicate reason', flagged.setAside[0].reasons, [{ kind: 'duplicate', where: 'queue', level: 'exact' }])
}

// ── duplicate levels (exact, reprint, species, off) ───────────────────────
{
  const facts = {
    e1: { id: 'e1', playable_fingerprint: 'fp-e1', dex_ids: [25] },
    r1: { id: 'r1', playable_fingerprint: 'fp-e1', dex_ids: [25] },
    s1: { id: 's1', playable_fingerprint: 'fp-s1', dex_ids: [25] },
    x1: { id: 'x1', playable_fingerprint: 'fp-x1', dex_ids: [99] },
  }
  const at = (position, item) => ({ ...item, position })
  const items = [
    at(4, agreed(4, 'x1')),
    at(2, agreed(2, 'r1')),
    at(1, agreed(1, 'e1')),
    at(3, agreed(3, 's1')),
  ]
  const repeated = level => [...repeatedScanItemIds(items, { duplicateLevel: level, factsById: facts })]
  equal('exact setting: different printings are not repeats', repeated('exact'), [])
  equal('reprint setting: same playable text repeats at reprint', repeated('reprint'), [[2, 'reprint']])
  equal('species setting: same Pokemon repeats at each tightest level',
    repeated('species'), [[2, 'reprint'], [3, 'species']])
  equal('off setting: nothing repeats', repeated('off'), [])
  equal('a repeat is found out of list order, earliest by position keeps its group',
    [...repeatedScanItemIds([at(5, agreed(5, 'r1')), at(1, agreed(1, 'e1'))], {
      duplicateLevel: 'reprint', factsById: facts,
    })],
    [[5, 'reprint']])
  const reprintGroups = groupScanItems(items, {}, { factsById: facts, duplicateLevel: 'reprint' })
  equal('reprint grouping: the later printing is set aside, earlier ones stay auto-approved',
    [reprintGroups.autoApproved.map(i => i.id), reprintGroups.setAside.map(e => [e.item.id, e.reasons])],
    [[4, 1, 3], [[2, [{ kind: 'duplicate', where: 'scan', level: 'reprint' }]]]])
  const speciesGroups = groupScanItems(items, {}, { factsById: facts, duplicateLevel: 'species' })
  equal('species grouping: both loose matches are set aside with their levels',
    speciesGroups.setAside.map(e => [e.item.id, e.reasons]),
    [
      [2, [{ kind: 'duplicate', where: 'scan', level: 'reprint' }]],
      [3, [{ kind: 'duplicate', where: 'scan', level: 'species' }]],
    ])
  equal('off grouping: no set-aside group for repeats',
    groupScanItems(items, {}, { factsById: facts, duplicateLevel: 'off' }).setAside, [])
  equal('without facts only exact matching applies to a card',
    [
      [...repeatedScanItemIds(items, { duplicateLevel: 'species', factsById: {} })],
      [...repeatedScanItemIds([at(1, agreed(1, 'e1')), at(2, agreed(2, 'e1'))], {
        duplicateLevel: 'species', factsById: {},
      })],
    ],
    [[], [[2, 'exact']]])
  const partialFacts = { r1: facts.r1 }
  equal('a missing side never produces a loose match',
    [...repeatedScanItemIds(items, { duplicateLevel: 'species', factsById: partialFacts })], [])
  const addedReprint = {
    ...agreed(10, 'r1'), position: 0, resolved: true, confirmedCardId: 'r1',
    reviewOutcome: { result: 'added', cardId: 'r1' },
  }
  equal('a resolved added copy makes the open card a repeat at the loose level',
    [...repeatedScanItemIds([at(1, addedReprint), at(2, agreed(11, 'e1'))], {
      duplicateLevel: 'reprint', factsById: facts,
    })],
    [[11, 'reprint']])
  equal('... and a dismissed copy does not',
    [...repeatedScanItemIds([{ ...addedReprint, reviewOutcome: { result: 'dismissed', cardId: 'r1' } }, at(2, agreed(11, 'e1'))], {
      duplicateLevel: 'reprint', factsById: facts,
    })], [])

  // Camera flags: honoured only when their level is allowed by the setting.
  const flagged = level => groupScanItems([
    agreed(20, 'fl1', { captureDefaults: { duplicateOf: 'queue', duplicateLevel: 'reprint' } }),
    agreed(21, 'fl2', { captureDefaults: { duplicateOf: 'tray', duplicateLevel: 'species' } }),
    agreed(22, 'fl3', { captureDefaults: { duplicateOf: 'queue' } }),
  ], {}, { factsById: facts, duplicateLevel: level })
  equal('camera flags: exact setting ignores loose flags but keeps an exact one',
    flagged('exact').setAside.map(e => [e.item.id, e.reasons]),
    [[22, [{ kind: 'duplicate', where: 'queue', level: 'exact' }]]])
  equal('camera flags: reprint accepts reprint and exact, ignores species',
    flagged('reprint').setAside.map(e => [e.item.id, e.reasons]),
    [
      [20, [{ kind: 'duplicate', where: 'queue', level: 'reprint' }]],
      [22, [{ kind: 'duplicate', where: 'queue', level: 'exact' }]],
    ])
  equal('camera flags: species accepts all', flagged('species').setAside.map(e => e.item.id), [20, 21, 22])
  equal('camera flags: off ignores every flag', flagged('off').setAside, [])
}

// ── wiring for levels, loose facts and pre-shutter checks ─────────────────
{
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const queue = read('../src/pages/ScanQueue.jsx')
  const capture = read('../src/pages/LiveScanCapture.jsx')
  const cardIdentity = read('../src/utils/cardIdentity.js')
  const live = read('../src/pages/LiveScan.jsx')
  check('review passes the remembered duplicate level into grouping',
    queue.includes('normalizeDuplicateLevel((rememberedSetup.setup || readLiveScanSetup()).duplicates)') && queue.includes('duplicateLevel,'))
  check('review requests facts for loose levels and includes resolved added cards',
    queue.includes('const factsNeeded = setAsideOn || looseDuplicates')
      && queue.includes('} else if (looseDuplicates) {') && queue.includes('const cardId = scanItemCardId(item)'))
  check('review falls back to exact when Live scan is not offered',
    queue.includes("? normalizeDuplicateLevel((rememberedSetup.setup || readLiveScanSetup()).duplicates)\n      : 'exact'") )
  check('review badges and hints use the matched level',
    queue.includes('level => t(duplicateReasonKey(level))')
      && queue.includes('scanner.setAsideGroupRepeatLooseHint')
      && queue.includes("reason.level === 'exact'"))
  check('the capture asks for mapped cards only for loose levels',
    capture.includes('cards: duplicateLevelIsLoose(liveSessionRef.current?.duplicates),'))
  check('the pre-shutter check passes the mapped card and other cards to the shared decision',
    cardIdentity.includes('findDuplicateMatch(card, otherCards, duplicateLevel)')
      && capture.includes('card: cardDuplicateInfo(status.lastConfident?.card),')
      && capture.includes('otherCards: otherCardFacts(),'))
  check('the camera never compares a capture with itself',
    (capture.match(/otherCardFacts\(\{ exceptId: itemId \}\)/g) || []).length >= 2
      && capture.includes('if (item.id === exceptId || !item.cardFacts) continue'))
  check('the live session carries the duplicate level to the capture',
    live.includes('duplicates: session.duplicates,'))
}


// ── combined grouping readiness ───────────────────────────────────────────
{
  const ready = scanGroupingReadiness()
  equal('complete data is ready', [ready.ready, ready.loading, ready.failed], [true, false, false])
  const loading = scanGroupingReadiness({ ownershipLoading: true })
  equal('ownership still loading is not ready', [loading.ready, loading.loading, loading.failed], [false, true, false])
  const failed = scanGroupingReadiness({ ownershipFailed: true })
  equal('failed ownership is not ready and reports failure', [failed.ready, failed.loading, failed.failed], [false, false, true])
  const facts = scanGroupingReadiness({ setAsideFailed: true })
  equal('failed card facts is not ready', [facts.ready, facts.failed], [false, true])
  const rateLoading = scanGroupingReadiness({ exchangeRateMissing: true, exchangeRateLoading: true })
  equal('a missing needed rate while loading is not ready but not a failure', [rateLoading.ready, rateLoading.loading, rateLoading.failed], [false, true, false])
  const rateMissing = scanGroupingReadiness({ exchangeRateMissing: true, exchangeRateLoading: false })
  equal('an unavailable needed rate is not ready and reports failure', [rateMissing.ready, rateMissing.loading, rateMissing.failed], [false, false, true])
  equal('no missing rate requirement leaves ready', scanGroupingReadiness({ exchangeRateMissing: false }).ready, true)
}

// ── wiring ───────────────────────────────────────────────────────────────
{
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const queue = read('../src/pages/ScanQueue.jsx')
  const panel = read('../src/components/ScanReview.jsx')
  check('the page groups with this module', queue.includes('groupScanItems(items, collectionDefaults, {'))
  check('set aside reads the remembered rules and asks for facts only when Live scan is offered',
    queue.includes('(rememberedSetup.setup || readLiveScanSetup()).setAside')
    && queue.includes('enabled: setAsideCardIds.length > 0 && liveScan.available')
    && queue.includes('queryFn: () => fetchSetAsideFacts(setAsideCardIds)'))
  check('card facts are fetched in chunks and a 404 is no facts, not an error',
    queue.includes('cardFactsChunks(cardIds)')
    && queue.includes("error?.response?.status === 404) return {}")
    && !queue.includes('.slice(0, 200)'))
  check('the set-aside group names a duplicate and says why', queue.includes('level => t(duplicateReasonKey(level))')
    && queue.includes("t('scanner.setAsideGroupDuplicateHint')") && queue.includes("t('scanner.setAsideGroupRepeatHint')"))
  check('the set-aside group has its heading, hint and no bulk add', queue.includes("t('scanner.setAsideGroup')") && queue.includes("t('scanner.setAsideGroupHint')"))
  check('Add all adds exactly the auto-approved group, on one tap', queue.includes('onClick={() => { void addItems(groups.autoApproved) }}'))
  check('Add all waits for combined grouping readiness', queue.includes('disabled={Boolean(adding) || actionBusy || !grouping.ready}'))
  check('a failed grouping check explains itself and can be retried',
    queue.includes('scanner.groupingChecksFailed') && queue.includes('onClick={retryGrouping}'))
  check('Skip all waits for the same readiness', queue.includes('disabled={skippingOwned || actionBusy || !grouping.ready}'))
  check('previous grouping data is kept only for the same scan',
    queue.split('previousQuery?.queryKey?.[1] === jobId ? previousData : undefined').length - 1 === 2)
  check('a scan change clears any pending confirmation',
    queue.includes('setOwnedExtras(new Set())\n    setConfirmation(null)'))
  check('every add path sends the scan\'s list override: the shared add and the add form',
    (queue.match(/\.\.\.destinationPayload\(itemDestinations, /g) || []).length === 2
      && (queue.match(/await addScanAs\(item, card, /g) || []).length === 2
      && queue.includes('const result = await addScanAs(item, card, { catalogueId: reviewCatalogue.id'))
  check('adding selected cards is one tap and undoable', queue.includes('void addItems(targets)') && queue.includes('showAddUndo(addedEntries)'))
  check('the panel shows the agreement badge', panel.includes("t('scanner.agreesBadge')"))
  check('a shift-click reaches the page', panel.includes('onToggleSelect?.(item, { range: Boolean(event.nativeEvent?.shiftKey) })'))
  check('the review switch and per-card extra reach the grouping',
    queue.includes('includeOwned,') && queue.includes('extraOwnedIds: ownedExtras')
    && queue.includes("t('scanner.includeOwnedToggle')") && queue.includes("t('scanner.ownedAllowExtra')")
    && queue.includes("t('scanner.ownedHoldBackExtra')"))
  check('an owned card let into Auto-approved keeps its Owned badge', queue.includes("t('scanner.ownedCount')"))
}

if (failures) {
  console.error(`${failures} scan group check(s) failed`)
  process.exit(1)
}
console.log(`scan group sanity check passed (${checks} checks)`)
