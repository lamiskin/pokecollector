// Guards Live scan's "already own it" cue (src/utils/ownedCue.js) and where the
// page, overlay, tray, sound and review use it.
// Run with: node scripts/check-owned-cue.mjs
import { readFileSync } from 'node:fs'
import {
  OWNED_CUE_WINDOW_MS,
  OWNED_VIOLET,
  ownedCue,
  ownedCueDue,
  ownedCueEnabled,
  ownedCueText,
  ownedRequestBody,
  splitOwnedScanItems,
} from '../src/utils/ownedCue.js'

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

// ── once per capture, soon after it ──────────────────────────────────────
{
  const asked = new Set(['a1'])
  check('a fresh capture is due', ownedCueDue({ attemptId: 'a2', capturedAt: 1000, now: 1800, asked }))
  check('named at the edge of the window is still due', ownedCueDue({ attemptId: 'a2', capturedAt: 1000, now: 1000 + OWNED_CUE_WINDOW_MS, asked }))
  check('named later is not (the card has left the hand)', !ownedCueDue({ attemptId: 'a2', capturedAt: 1000, now: 1001 + OWNED_CUE_WINDOW_MS, asked }))
  check('a capture is asked about once', !ownedCueDue({ attemptId: 'a1', capturedAt: 1000, now: 1100, asked }))
  check('an unknown capture time is not due', !ownedCueDue({ attemptId: 'a3', capturedAt: undefined, now: 1100, asked }))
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
    { id: 1, resolved: false, matches: [{ id: 'a' }, { id: 'b' }] },
    { id: 2, resolved: false, matches: [{ id: 'c' }, { id: 'a' }] },
    { id: 3, resolved: true, matches: [{ id: 'a' }] },
    { id: 4, resolved: false, matches: [] },
  ]
  const defaults = { a: { quantityOwned: 2 }, c: { quantityOwned: 0 } }
  const { owned, rest } = splitOwnedScanItems(items, defaults)
  equal('only an unreviewed scan whose best match is owned', owned.map(entry => [entry.item.id, entry.quantity]), [[1, 2]])
  equal('everything else keeps its order', rest.map(item => item.id), [2, 3, 4])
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
  check('a hit marks the tray item', page.includes("updatePending(itemId, { owned: { level: cue.level, text: ownedCueText(cue) } })"))
  check('every answer is recorded', page.includes("recordDiagEvent('already-owned'"))
  check('the overlay gets the cue', page.includes('owned={ownedNotice}'))
  check('the overlay glows violet around the preview', overlay.includes('ref={ownedGlowRef}') && overlay.includes('capture-owned-pill'))
  check('reduced motion gets a steady glow', overlay.includes("node.style.opacity = '0.8'"))
  check('the cue is announced', overlay.includes('aria-live="assertive"'))
  check('the tray thumbnail gets a badge', dock.includes('capture-owned-badge'))
  check('the exact printing has its own brighter chime', sound.includes('export function playOwnedCue') && sound.includes('[440, 554.37, 659.25]'))
  check('the sheet offers three levels and two scopes', sheet.includes("['exact', 'liveScan.ownedExact']") && sheet.includes("'liveScan.ownedLists'"))
  check('the cue follows the session only when on', live.includes('owned: ownedCueEnabled(session.owned) ? session.owned : null'))
  check('review groups the owned scans', queue.includes('groupScanItems(items, collectionDefaults')
    && read('../src/utils/scanGroups.js').includes('splitOwnedScanItems(open, collectionDefaults)'))
  check('skip all asks first', queue.includes("setConfirmation({ type: 'skipOwned'"))
  // Set aside rides the same question: facts on, own-it cue optional.
  const live2 = read('../src/pages/LiveScan.jsx')
  check('set aside asks with facts, own-it cue or not', page.includes('ownedRequestBody(match, owned, { facts: Boolean(setAside) })')
    && page.includes('const setAside = session?.setAside ?? null'))
  check('set aside gets its own cue, chime and tray badge', page.includes('showSetAsideNotice({') && page.includes('playSetAsideCue({ after: cue ? 0.45 : 0 })')
    && page.includes('updatePending(itemId, { setAside: { text } })') && overlay.includes('capture-set-aside-pill')
    && dock.includes('capture-set-aside-badge'))
  check('set aside is diagnosed', page.includes("recordDiagEvent('set-aside'"))
  check('the session carries set aside to the capture', live2.includes('setAside: setAsideEnabled(session.setAside) ? session.setAside : null'))
  check('the sheet remembers set aside', live2.includes('setAside: values.setAside') && sheet.includes('setSetAside'))
  check('the set-aside chip sits with the own-it chip', live2.includes("t('liveScan.setAsideChip')"))
}

if (failures) {
  console.error(`${failures} owned cue check(s) failed`)
  process.exit(1)
}
console.log(`owned cue sanity check passed (${checks} checks)`)
