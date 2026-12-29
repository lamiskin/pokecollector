// Guards Live scan's "already own it" cue (src/utils/ownedCue.js) and where the
// page, overlay, tray, sound and review use it.
// Run with: node scripts/check-owned-cue.mjs
import { readFileSync } from 'node:fs'
import {
  OWNED_CUE_WINDOW_MS,
  OWNED_VIOLET,
  ownedCue,
  ownedAskMode,
  ownedCueEnabled,
  ownedCueText,
  ownedQuantityForItem,
  ownedRequestBody,
} from '../src/utils/ownedCue.js'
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

// ── on or off ────────────────────────────────────────────────────────────
check('off with no level chosen', !ownedCueEnabled({ levels: [], scope: 'collection', binderIds: [] }))
check('off when missing', !ownedCueEnabled(null))
check('on for the collection with a level', ownedCueEnabled({ levels: ['exact'], scope: 'collection', binderIds: [] }))
check('off for lists with none picked', !ownedCueEnabled({ levels: ['exact'], scope: 'lists', binderIds: [] }))
check('on for lists with one picked', ownedCueEnabled({ levels: ['exact'], scope: 'lists', binderIds: ['3'] }))

// ── the request ──────────────────────────────────────────────────────────
{
  const owned = { levels: ['exact', 'species'], scope: 'lists', binderIds: ['3', '7'] }
  const match = { key: 'inkay|137', id: '512', name: 'Inkay', set: 'SV03: Obsidian Flames', number: '137/197', lang: 'en', score: 0.9 }
  equal('the captured match, the levels and the lists',
    ownedRequestBody(match, owned),
    { match: { id: '512', name: 'Inkay', set: 'SV03: Obsidian Flames', number: '137/197', lang: 'en' }, levels: ['exact', 'species'], scope: 'lists', binder_ids: [3, 7] })
  equal('the collection scope sends no lists',
    ownedRequestBody(match, { ...owned, scope: 'collection' }).binder_ids, [])
  equal('a match without a language is English', ownedRequestBody({ ...match, lang: null }, owned).match.lang, 'en')
  equal('a Japanese match stays Japanese', ownedRequestBody({ ...match, lang: 'ja' }, owned).match.lang, 'ja')
  equal('a language the server does not map is not asked', ownedRequestBody({ ...match, lang: 'de' }, owned), null)
  equal('no number, no request', ownedRequestBody({ ...match, number: null }, owned), null)
  equal('cue off, no request', ownedRequestBody(match, { levels: [] }), null)
  equal('cue off, facts wanted: facts only, no levels or lists',
    ownedRequestBody(match, { levels: [], scope: 'lists', binderIds: ['3'] }, { facts: true }),
    { match: { id: '512', name: 'Inkay', set: 'SV03: Obsidian Flames', number: '137/197', lang: 'en' }, levels: [], scope: 'collection', binder_ids: [], facts: true })
  equal('set-aside alone (no owned settings) still asks for facts',
    ownedRequestBody(match, null, { facts: true }).facts, true)
  equal('both cues: levels, lists and facts',
    ownedRequestBody(match, { levels: ['exact'], scope: 'lists', binderIds: ['3'] }, { facts: true }),
    { match: { id: '512', name: 'Inkay', set: 'SV03: Obsidian Flames', number: '137/197', lang: 'en' }, levels: ['exact'], scope: 'lists', binder_ids: [3], facts: true })
  equal('own-it only has no facts key', 'facts' in ownedRequestBody(match, { levels: ['exact'], scope: 'collection', binderIds: [] }), false)
  equal('facts wanted without a number, no request', ownedRequestBody({ ...match, number: null }, null, { facts: true }), null)
  equal('no match, no request', ownedRequestBody(null, owned), null)
}

// ── once per capture (and card), loud only soon after it ─────────────────
{
  const asked = new Map([['a1', 'live-1']])
  equal('a fresh capture is cued', ownedAskMode({ attemptId: 'a2', capturedAt: 1000, now: 1800, asked }), 'cue')
  equal('named at the edge of the window is still cued', ownedAskMode({ attemptId: 'a2', capturedAt: 1000, now: 1000 + OWNED_CUE_WINDOW_MS, asked }), 'cue')
  equal('named later is asked quietly (tray badge only)', ownedAskMode({ attemptId: 'a2', capturedAt: 1000, now: 1001 + OWNED_CUE_WINDOW_MS, asked }), 'quiet')
  equal('a capture is asked about once per card', ownedAskMode({ attemptId: 'a1', capturedAt: 1000, now: 1100, asked }), null)
  equal('the scanner naming the same card asks nothing', ownedAskMode({ attemptId: 'a1', capturedAt: 1000, now: 9000, asked, cardId: 'live-1' }), null)
  equal('the scanner naming another card asks again, quietly', ownedAskMode({ attemptId: 'a1', capturedAt: 1000, now: 1100, asked, cardId: 'sv03.5-020_en' }), 'quiet')
  equal('the scanner answering a never-named capture asks quietly', ownedAskMode({ attemptId: 'a3', capturedAt: undefined, now: 9000, asked, cardId: 'x' }), 'quiet')
  equal('an unknown capture time with no card is not asked', ownedAskMode({ attemptId: 'a3', capturedAt: undefined, now: 1100, asked }), null)
  equal('the scanner card goes by id', ownedRequestBody({ id: 'sv03.5-020_en', name: 'Raticate', set: '151', number: '020', lang: 'en' }, null, { facts: true, cardId: 'sv03.5-020_en' }).card_id, 'sv03.5-020_en')
}

// ── what the cue says ────────────────────────────────────────────────────
{
  const card = { id: 'sv03-137_en' }
  equal('the exact printing is the strong cue',
    ownedCue({ card, level: 'exact', exact: { count: 2, lists: [] } }),
    { level: 'exact', strong: true, title: 'Already own ×2', detail: null })
  equal('in chosen lists it names the list',
    ownedCue({ card, level: 'exact', exact: { count: 1, lists: ['Trade binder', 'Main'] } }).title, 'In Trade binder +1 ×1')
  equal('another printing is soft and says where',
    ownedCue({ card, level: 'reprint', reprint: { count: 1, set: 'Paradox Rift', number: '90' } }),
    { level: 'reprint', strong: false, title: 'Own another printing', detail: 'Paradox Rift 90' })
  equal('the same Pokémon counts the cards',
    ownedCue({ card, level: 'species', species: { count: 1 } }).title, 'Own 1 card of this Pokémon')
  equal('nothing owned, no cue', ownedCue({ card, level: null }), null)
  equal('an unmapped card, no cue (silence beats a wrong pile)', ownedCue({ card: null, level: 'exact' }), null)
  equal('one line for the tray and screen reader',
    ownedCueText({ title: 'Own another printing', detail: 'Paradox Rift 90' }), 'Own another printing · Paradox Rift 90')
  check('violet, not green or gold', OWNED_VIOLET === '#8b5cf6')
}

// ── review's Already own group ───────────────────────────────────────────
{
  const items = [
    { id: 1, status: 'done', resolved: false, matches: [{ id: 'a' }, { id: 'b' }], recognized: {} },
    { id: 2, status: 'done', resolved: false, matches: [{ id: 'c' }, { id: 'a' }], recognized: {} },
    { id: 3, status: 'done', resolved: true, matches: [{ id: 'a' }], recognized: {} },
    { id: 4, status: 'done', resolved: false, matches: [], recognized: {} },
  ]
  const defaults = { a: { quantityOwned: 2 }, c: { quantityOwned: 0 } }
  equal('the owned quantity comes from the best match only',
    items.map(item => ownedQuantityForItem(item, defaults)), [2, 0, 0, 0])
  const grouped = groupScanItems(items, defaults)
  equal('only an unreviewed scan whose best match is owned joins Already own',
    grouped.owned.map(entry => [entry.item.id, entry.quantity]), [[1, 2]])
  equal('everything else keeps its group', [grouped.failed.map(i => i.id), grouped.done.map(i => i.id), grouped.needsReview.map(i => i.id)], [[4], [3], [2]])
}

// ── wiring ───────────────────────────────────────────────────────────────
{
  const read = path => readFileSync(new URL(path, import.meta.url), 'utf8')
  const page = read('../src/pages/LiveScanCapture.jsx')
  const overlay = read('../src/components/CaptureOverlay.jsx')
  const dock = read('../src/components/CaptureDock.jsx')
  const sound = read('../src/utils/captureSound.js')
  const queue = read('../src/pages/ScanQueue.jsx')
  const live = read('../src/pages/LiveScan.jsx')
  const sheet = read('../src/components/LiveScanSetup.jsx')
  check('the capture asks once it is named', page.includes('maybeCheckOwned(record.attemptId)'))
  check('... or when the name arrives later', page.includes('if (label?.attemptId) {\n      noteCapturedCard(label.attemptId)\n      maybeCheckOwned(label.attemptId)'))
  check('a hit plays the owned cue and buzzes', page.includes('playOwnedCue(cue.level)') && page.includes('navigator.vibrate?.([...OWNED_VIBRATION_PATTERN])'))
  check('a hit marks the tray item', page.includes("patch.owned = { level: cue.level, text: ownedCueText(cue), card: matchedCard, source }"))
  check('every answer is recorded', page.includes("recordDiagEvent('already-owned'"))
  check('the overlay gets the cue', page.includes('owned={ownedNotice}'))
  check('the overlay glows violet around the preview', overlay.includes('ref={ownedGlowRef}') && overlay.includes('capture-owned-pill'))
  check('reduced motion gets a steady glow', overlay.includes("node.style.opacity = '0.8'"))
  check('the cue is announced', overlay.includes('aria-live="assertive"'))
  check('the tray thumbnail gets a badge', dock.includes('capture-owned-badge'))
  check('the exact printing rings both bells, the looser levels one', sound.includes('export function playOwnedCue') && sound.includes('strong ? OWNED_BELLS : OWNED_BELLS.slice(1)'))
  check('alerts are bells, not the capture blip', sound.includes('function playBell(') && !/playTone\(ctx, \{\s*at: (?:start \+ )?0\.05/.test(sound) && (sound.match(/\bplayBell\(ctx, \{\n/g) || []).length === 2)
  check('the sheet offers three levels and two scopes', sheet.includes("['exact', 'liveScan.ownedExact']") && sheet.includes("'liveScan.ownedLists'"))
  check('the cue follows the session only when on', live.includes('owned: ownedCueEnabled(session.owned) ? session.owned : null'))
  check('review groups the owned scans', queue.includes('groupScanItems(items, collectionDefaults'))
  check('skip all is instant and undoable', queue.includes('onClick={() => { void skipOwned(groups.owned.map(entry => entry.item)) }}')
    && queue.includes('showDismissUndo(skippedItems)'))
  // Set aside rides the same question: facts on, own-it cue optional.
  const live2 = read('../src/pages/LiveScan.jsx')
  check('set aside asks with facts, own-it cue or not', page.includes('ownedRequestBody(match, owned, {\n      facts: Boolean(setAside) || needsDuplicateFacts,')
    && page.includes('const setAside = session?.setAside ?? null'))
  check('set aside gets its own cue, chime and tray badge', page.includes('showSetAsideNotice({') && page.includes('if (setAsideText) playSetAsideCue({ after: cue ? SET_ASIDE_AFTER_OWNED : 0 })')
    && page.includes('patch.setAside = { text: itemSetAsideText, card: matchedCard, source }') && overlay.includes('capture-set-aside-pill')
    && dock.includes('capture-set-aside-badge'))
  const sheetSrc = read('../src/components/TrayItemSheet.jsx')
  check('the tray sheet says why it was alerted, and for which card', sheetSrc.includes('<TrayItemAlerts item={item} labels={alertLabels} />')
    && page.includes("matchedAs: t('liveScan.alertMatchedAs')"))
  check('the scanner answer re-asks quietly', page.includes('maybeCheckOwned(record.attemptId, { scannerMatch: scannerTop })') && page.includes("if (quiet) return"))
  check('the corpus gets the late name and the alerts with the capture', page.includes(').map(withLateCaptureFacts))')
    && page.includes('...(facts.named ? { named: facts.named } : {})') && page.includes('...(facts.alerts ? { alerts: facts.alerts } : {})')
    && page.includes('ageMs: Number.isFinite(confident.at)'))
  check('set aside is diagnosed', page.includes("recordDiagEvent('set-aside'"))
  check('a duplicate capture gets the set-aside cue through the shared reason helpers',
    page.includes("duplicateOf ? { duplicateOf } : {}") && page.includes("recordDiagEvent('duplicate-flagged'")
    && page.includes('announceDuplicateCapture(created[0], record)')
    && page.includes('const duplicate = duplicateCaptureReason(item)')
    && page.includes('const duplicate = duplicateCaptureReason(currentItem)')
    && page.includes('setAsideCueText(itemReasons, formatAmount, valueReason, duplicateReason)'))
  check('the session carries set aside to the capture', live2.includes('setAside: setAsideEnabled(session.setAside) ? session.setAside : null'))
  check('the sheet remembers set aside', live2.includes('setAside: values.setAside') && sheet.includes('setSetAside'))
  check('the set-aside chip sits with the own-it chip', live2.includes("t('liveScan.setAsideChip')"))
}

if (failures) {
  console.error(`${failures} owned cue check(s) failed`)
  process.exit(1)
}
console.log(`owned cue sanity check passed (${checks} checks)`)
