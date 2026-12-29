// Guards live card identity (src/utils/cardIdentity.js): the card key, the crop
// sent to the server, when a crop is sent, and the shadow that turns answers
// into "a different card from the one just captured".
//
// The replay half feeds real answers, in scripts/fixtures/identity-sequences.json:
// CollectorVision's top match for every 400 ms of two held-out phone videos and
// two lab clips (the 2026-12-02 offline evaluation: 480 px frames, except the
// webcam clip at its recorded 640x338), and every answer of the first two live
// sessions (a phone and the webcam, 2026-12-02), which also carry the lead over
// the runner-up that the one-answer rule reads.
// Run with: node scripts/check-card-identity.mjs
import { readFileSync } from 'node:fs'
import {
  IDENTITY_CONFIRM,
  IDENTITY_CROP_LONG_EDGE,
  IDENTITY_FAST_MARGIN,
  IDENTITY_FAST_SCORE,
  IDENTITY_LATE_NAME_MS,
  IDENTITY_MODEL_MAX_AGE_MS,
  RECENT_CAPTURE_MEMORY,
  alreadyCapturedDecision,
  namedCaptureDuplicate,
  cardDisplayLabel,
  cardKey,
  createIdentityShadow,
  identityCorners,
  identityCropRect,
  nextIdentifyDelay,
  shouldSendIdentify,
} from '../src/utils/cardIdentity.js'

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

// ── card key ─────────────────────────────────────────────────────────────
equal('finish and stamp variants are one card',
  [cardKey({ name: 'Serperior', number: '006/088' }), cardKey({ name: 'Serperior - 006/088 (Non-Holo)', number: '006/088' })],
  ['serperior|6', 'serperior|6'])
equal('a stamped promo is the same card', cardKey({ name: 'Zubat - 049/086 (Pokeween 2026)', number: '049/086' }), 'zubat|49')
check('the same name with another number is another card',
  cardKey({ name: 'Spewpa', number: '008/088' }) !== cardKey({ name: 'Spewpa', number: '089/088' }))
equal('promo numbers keep their prefix', cardKey({ name: 'Altaria - XY46 (Prerelease)', number: 'XY46' }), 'altaria|xy46')
equal('a name with apostrophes is kept readable', cardKey({ name: "Team Rocket's Crobat ex - 122/182", number: '122/182' }), 'team rocket s crobat ex|122')
equal('no key without a name or number', [cardKey({ name: 'Pikachu' }), cardKey({ number: '25' }), cardKey(null)], [null, null, null])

// ── what the collector is shown ──────────────────────────────────────────
equal('the name loses the TCGplayer number tail and variants',
  [cardDisplayLabel({ name: 'Capsakid - 028/198', number: '028/198' }), cardDisplayLabel({ name: 'Miraidon - 028/084 (Non-Holo)', number: '028/084' })],
  [{ title: 'Capsakid', number: '028/198' }, { title: 'Miraidon', number: '028/084' }])
equal('a plain name is kept', cardDisplayLabel({ name: "Team Rocket's Crobat ex", number: '122/182' }), { title: "Team Rocket's Crobat ex", number: '122/182' })
equal('no label without a name', [cardDisplayLabel(null), cardDisplayLabel({ number: '1' }), cardDisplayLabel({ name: ' ' })], [null, null, null])

// ── crop rectangle ───────────────────────────────────────────────────────
{
  const quad = [[0.3, 0.3], [0.7, 0.3], [0.7, 0.7], [0.3, 0.7]]
  const rect = identityCropRect(quad, 3000, 4000)
  check('the crop is padded around the card', rect.sx < 900 && rect.sy < 1200 && rect.sx + rect.sw > 2100 && rect.sy + rect.sh > 2800, JSON.stringify(rect))
  check('the crop is downscaled to the long-edge cap', Math.max(rect.dw, rect.dh) === IDENTITY_CROP_LONG_EDGE, JSON.stringify(rect))
  check('aspect is kept', Math.abs(rect.dw / rect.dh - rect.sw / rect.sh) < 0.01)
  const edge = identityCropRect([[0, 0], [0.5, 0], [0.5, 0.5], [0, 0.5]], 1000, 1000)
  check('padding is clamped to the frame', edge.sx === 0 && edge.sy === 0)
  const small = identityCropRect(quad, 400, 300)
  check('a small frame is never upscaled', small.dw === small.sw && small.dh === small.sh)
  check('no crop without a usable quad',
    identityCropRect(null, 100, 100) === null
    && identityCropRect([[0, 0], [0, 0], [0, 0], [0, 0]], 100, 100) === null
    && identityCropRect([[0, 0], [NaN, 0], [1, 1], [0, 1]], 100, 100) === null
    && identityCropRect(quad, 0, 100) === null)
}

// ── when to send ─────────────────────────────────────────────────────────
{
  const base = { on: true, live: true, usable: true, inFlight: false, now: 1000, lastSentAt: null, unavailable: false }
  check('sends when a card is in view and nothing is in flight', shouldSendIdentify(base))
  check('one request at a time', !shouldSendIdentify({ ...base, inFlight: true }))
  check('no request without a card', !shouldSendIdentify({ ...base, usable: false }))
  check('no request when off or not live', !shouldSendIdentify({ ...base, on: false }) && !shouldSendIdentify({ ...base, live: false }))
  check('stops when the server has no matcher', !shouldSendIdentify({ ...base, unavailable: true }))
  check('waits out the interval', !shouldSendIdentify({ ...base, lastSentAt: 800 }) && shouldSendIdentify({ ...base, lastSentAt: 600 }))
  equal('after an answer the clock waits only for what is left of the interval',
    [nextIdentifyDelay({ now: 1000, lastSentAt: 700 }), nextIdentifyDelay({ now: 1000, lastSentAt: 400 }), nextIdentifyDelay({ now: 1000, lastSentAt: null })],
    [100, 0, 0])
}

// ── where to crop ────────────────────────────────────────────────────────
{
  const tracked = [[0.1, 0.1], [0.4, 0.1], [0.4, 0.5], [0.1, 0.5]]
  const model = { usable: true, corners: [[0.2, 0.2], [0.5, 0.2], [0.5, 0.6], [0.2, 0.6]] }
  check('the tracked quad is used while the tracker follows the card, whatever the detector last said',
    identityCorners({ tracked, trackerLost: false, model: { usable: false }, modelAgeMs: 5000 })?.source === 'tracked')
  equal('a lost tracker falls back to a recent detector result',
    identityCorners({ tracked, trackerLost: true, model, modelAgeMs: 300 }), { corners: model.corners, source: 'model' })
  check('a stale or unusable detector result places no crop',
    identityCorners({ tracked: null, model, modelAgeMs: IDENTITY_MODEL_MAX_AGE_MS + 1 }) === null
    && identityCorners({ tracked: null, model: { ...model, usable: false }, modelAgeMs: 100 }) === null
    && identityCorners({ tracked: null, model, modelAgeMs: null }) === null)
}

// ── shadow rules ─────────────────────────────────────────────────────────
const ok = (name, number, score) => ({ status: 'ok', matches: [{ name, number, set: 'Set', score }] })
{
  const events = []
  const shadow = createIdentityShadow({ onEvent: (type, payload) => events.push({ type, ...payload }) })
  shadow.observe(ok('Aipom', '078/094', 0.8), 0)
  check('one confident answer is not yet an identity', shadow.status.accepted === null)
  shadow.observe(ok('Aipom', '078/094', 0.4), 400)
  shadow.observe({ status: 'no-card', matches: [] }, 800)
  shadow.observe(ok('Aipom', '078/094', 0.82), 1200)
  check(`${IDENTITY_CONFIRM} confident answers make an identity; low and empty answers do not break it`,
    shadow.status.accepted?.key === 'aipom|78')
  shadow.noteCapture('a1', 1300)
  shadow.observe(ok('Aipom', '078/094', 0.8), 1600)
  check('the captured card staying in view never advances', !events.some(e => e.type === 'identity-would-rearm'))
  shadow.observe(ok('Buneary', '083/094', 0.65), 2000)
  shadow.observe(ok('Buneary', '083/094', 0.65), 2400)
  check('answers at 0.65 (where the photo eval\'s wrong answers sat) never change the identity', shadow.status.accepted.key === 'aipom|78')
  shadow.observe(ok('Buneary', '083/094', 0.75), 2800)
  shadow.observe(ok('Buneary', '083/094', 0.78), 3200)
  const rearms = events.filter(e => e.type === 'identity-would-rearm')
  equal('a different card after the capture would advance, once', rearms.map(e => [e.attemptId, e.from, e.to]), [['a1', 'aipom|78', 'buneary|83']])
  shadow.observe(ok('Yungoos', '176/197', 0.8), 3600)
  shadow.observe(ok('Yungoos', '176/197', 0.8), 4000)
  check('a third card does not advance the same capture again', events.filter(e => e.type === 'identity-would-rearm').length === 1)
}
{
  // The capture fires while the new card is still being confirmed: the accepted
  // identity is the previous card, but the latest confident answer is the new one.
  const events = []
  const shadow = createIdentityShadow({ onEvent: type => events.push(type) })
  shadow.observe(ok('Lopunny', '117/149', 0.8), 0)
  shadow.observe(ok('Lopunny', '117/149', 0.8), 400)
  shadow.observe(ok('Buneary', '083/094', 0.8), 800)
  shadow.noteCapture('a2', 900)
  shadow.observe(ok('Buneary', '083/094', 0.8), 1200)
  check('a capture during confirmation is the new card, not the previous one', !events.includes('identity-would-rearm'), events.join(','))
}
{
  // Nothing was named while the captured card was in view.
  const events = []
  const shadow = createIdentityShadow({ onEvent: type => events.push(type) })
  shadow.noteCapture('a3', 0)
  shadow.observe(ok('Gumshoos', '177/197', 0.8), 400)
  shadow.observe(ok('Gumshoos', '177/197', 0.8), 800)
  check('an unnamed capture takes the next identity as itself', shadow.status.captured.key === 'gumshoos|177' && !events.includes('identity-would-rearm'))
  shadow.observe(ok('Ambipom - 079/094', '079/094', 0.8), 1200)
  shadow.observe(ok('Ambipom - 079/094', '079/094', 0.8), 1600)
  check('and advances when that one is replaced', events.includes('identity-would-rearm'))
}

// ── one clear answer ─────────────────────────────────────────────────────
const two = (name, number, score, margin) => ({
  status: 'ok',
  matches: [{ name, number, set: 'Set', score }, { name: 'Runner-up', number: '1/1', set: 'Set', score: score - margin }],
})
{
  const events = []
  const shadow = createIdentityShadow({ onEvent: (type, payload) => events.push({ type, ...payload }) })
  shadow.observe(two('Tauros', '112/167', IDENTITY_FAST_SCORE + 0.01, 0.26), 0)
  check('a high answer well ahead of the runner-up is accepted at once',
    shadow.status.accepted?.key === 'tauros|112' && events.at(-1)?.by === 'clear', JSON.stringify(events))
  shadow.observe(two('Porygon', '142/165', IDENTITY_FAST_SCORE - 0.01, 0.3), 400)
  check('just under the clear score still needs a second answer', shadow.status.accepted.key === 'tauros|112')
  shadow.observe(two('Charmander', '9/108', 0.8, 0.2), 600)
  check('an answer at 0.80, however far ahead, still needs a second one', shadow.status.accepted.key === 'tauros|112')
  shadow.observe(two('Potion', '139/165', 0.904, 0.001), 800)
  shadow.observe(two('Potion', '177/182', 0.893, IDENTITY_FAST_MARGIN - 0.01), 1200)
  check('a reprint with the same art (no lead over the other printing) is not accepted on one answer',
    shadow.status.accepted.key === 'tauros|112')
  shadow.observe(ok('Garbodor', '057/162', 0.95), 1600)
  check('without a runner-up the lead is unknown, so one answer is not enough', shadow.status.accepted.key === 'tauros|112')
}

{
  // A new card is captured before identity has named it: the freshest answer
  // still names the previous capture's card. Taking that as this capture's card
  // would make the real answer that follows look like a new card, and identity
  // now releases the latch on that, onto the card just captured.
  const events = []
  const shadow = createIdentityShadow({ onEvent: (type, payload) => events.push({ type, ...payload }) })
  shadow.observe(ok('Mareep', '027/094', 0.8), 0)
  shadow.observe(ok('Mareep', '027/094', 0.8), 400)
  shadow.noteCapture('m1', 500)
  shadow.observe(ok('Mareep', '027/094', 0.8), 900)
  shadow.noteCapture('s1', 1200) // Shinx captured; the last answer (0.3 s ago) was still Mareep
  check('a capture whose freshest name is the previous capture\'s card is unnamed', shadow.status.captured.key === null,
    JSON.stringify(shadow.status.captured))
  shadow.observe(ok('Shinx', '026/094', 0.8), 1500)
  shadow.observe(ok('Shinx', '026/094', 0.8), 1900)
  check('... so the real name that follows is taken as it, not as a new card',
    shadow.status.captured.key === 'shinx|26'
      && !events.some(e => e.type === 'identity-would-rearm' && e.attemptId === 's1'), JSON.stringify(events.filter(e => e.type === 'identity-would-rearm')))
  shadow.observe(ok('Tauros', '069/094', 0.8), 2300)
  shadow.observe(ok('Tauros', '069/094', 0.8), 2700)
  check('... and the next card after it still advances',
    events.some(e => e.type === 'identity-would-rearm' && e.attemptId === 's1' && e.to === 'tauros|69'))
}

{
  // 2026-12-02 webcam: Drapion is accepted, captured 1.6 s after its last
  // answer (so the capture is unnamed), re-confirmed, then Sliggoo replaces it.
  const events = []
  const shadow = createIdentityShadow({ onEvent: (type, payload) => events.push({ type, ...payload }) })
  shadow.observe(two('Drapion', '052/088', 0.91, 0.2), 23254)
  shadow.noteCapture('d1', 24862)
  check('a capture with no recent answer starts unnamed', shadow.status.captured.key === null)
  shadow.observe(two('Drapion', '052/088', 0.92, 0.21), 25696)
  check('... and the next answer re-confirming the accepted card names it', shadow.status.captured.key === 'drapion|52')
  shadow.observe(two('Sliggoo', '067/088', 0.9, 0.24), 31935)
  check('... so the next card advances', events.some(e => e.type === 'identity-would-rearm' && e.attemptId === 'd1' && e.to === 'sliggoo|67'),
    JSON.stringify(events.map(e => e.type)))
  const before = createIdentityShadow()
  before.observe(two('Drapion', '052/088', 0.91, 0.2), 23254)
  before.noteCapture('d2', 24862)
  before.observe(two('Drapion', '052/088', 0.92, 0.21), 24000)
  check('an answer sent before the capture does not name it', before.status.captured.key === null)
}

// ── replay on real answers ───────────────────────────────────────────────
const sequences = JSON.parse(readFileSync(new URL('./fixtures/identity-sequences.json', import.meta.url), 'utf8'))
const answer = ([, cardName, number, score, margin]) => (
  !cardName ? { status: 'no-card', matches: [] }
    : Number.isFinite(margin) ? two(cardName, number, score, margin) : ok(cardName, number, score))
const replay = (name, captureTimes = [], options = {}) => {
  const changes = []
  const changeTimes = []
  const rearms = []
  let changeAt = 0
  const shadow = createIdentityShadow({
    ...options,
    onEvent: (type, payload) => {
      if (type === 'identity-change') {
        changes.push(payload.to.split('|')[0])
        changeTimes.push(changeAt)
      }
      if (type === 'identity-would-rearm') rearms.push(payload)
    },
  })
  const pendingCaptures = [...captureTimes]
  for (const row of sequences[name]) {
    const t = row[0]
    while (pendingCaptures.length && pendingCaptures[0] <= t) shadow.noteCapture(`cap@${pendingCaptures[0]}`, pendingCaptures.shift() * 1000)
    changeAt = t
    shadow.observe(answer(row), t * 1000)
  }
  return { changes, changeTimes, rearms }
}
const replayKeys = name => {
  const keys = []
  const shadow = createIdentityShadow({ onEvent: (type, payload) => { if (type === 'identity-change') keys.push(payload.to) } })
  for (const row of sequences[name]) shadow.observe(answer(row), row[0] * 1000)
  return keys
}
{
  // Windows from the held-out labels (rawvid/labels.json); a capture 1.2 s into each.
  const windows = [[0.0, 2.8], [3.4, 6.8], [7.4, 9.8], [10.4, 13.2], [14.4, 16.8], [17.9, 20.8], [21.4, 24.1]]
  const { changes, rearms } = replay('binder-video', windows.map(([a]) => a + 1.2))
  equal('binder video: the accepted cards are the labelled cards in order', changes,
    ['stufful', 'buneary', 'yungoos', 'aipom', 'lopunny', 'gumshoos', 'ambipom'])
  equal('binder video: every capture but the last would advance, to the next card', rearms.map(r => r.to.split('|')[0]),
    ['buneary', 'yungoos', 'aipom', 'lopunny', 'gumshoos', 'ambipom'])
  const early = rearms.filter(r => {
    const capturedAt = Number(r.attemptId.slice(4))
    const next = windows.find(([a]) => a > capturedAt)
    return !next || r.at / 1000 < next[0] - 0.3
  })
  check('binder video: no advance before the next card has arrived', early.length === 0, JSON.stringify(early))
}
{
  const { changes } = replay('mat-video')
  equal('mat video: the accepted cards are the labelled cards in order', changes,
    ['annihilape', 'fossil quarry', 'shuppet', 'luxio', 'aromatisse'])
}
{
  const { changes } = replay('webcam-swap-clip')
  check('webcam clip: the slide-in swap changes identity (Miraidon to Serperior)',
    changes.indexOf('serperior') > changes.indexOf('miraidon') && changes.indexOf('miraidon') >= 0, changes.join(','))
  check('webcam clip: no card appears that was not on the table',
    changes.every(name => ['miraidon', 'serperior', 'zubat', 'golbat'].includes(name)), changes.join(','))
}
{
  const { changes, changeTimes } = replay('tracking-session-clip')
  check('tracking clip: only binder cards are named',
    changes.every(name => ['lopunny', 'buneary', 'yungoos', 'aipom'].includes(name)), changes.join(','))
  const flicker = changes.findIndex((name, i) => i >= 2 && changes[i - 2] === name && changeTimes[i] - changeTimes[i - 2] < 2)
  check('tracking clip: no identity flickers away and back within 2 s', flicker < 0, `${changes.join(',')} @ ${changeTimes.join(',')}`)
}

{
  // The first live sessions, replayed with the one-answer rule and without it.
  const slow = { fastScore: Infinity }
  const phone = replay('live-phone-session')
  const expectedPhone = ['charmander', 'charmeleon', 'caterpie', 'metapod', 'team rocket s nidoran m', 'nidoran f', 'sandslash', 'pikachu']
  equal('live phone session: the same cards in the same order', phone.changes.slice(0, expectedPhone.length), expectedPhone)
  equal('live phone session: the one-answer rule changes which cards, never', phone.changes, replay('live-phone-session', [], slow).changes)
  const webcam = replay('live-webcam-session')
  equal('live webcam session: the same cards in the same order', webcam.changes, replay('live-webcam-session', [], slow).changes)
  check('live webcam session: the Potion reprints read once (139, 61) are never accepted',
    webcam.changes.includes('potion') && !replayKeys('live-webcam-session').some(key => key === 'potion|139' || key === 'potion|61'))
  let earlier = 0
  let total = 0
  for (const session of ['live-phone-session', 'live-webcam-session']) {
    const fast = replay(session)
    const before = replay(session, [], slow)
    fast.changeTimes.forEach((t, i) => {
      total += before.changeTimes[i] - t
      if (t < before.changeTimes[i]) earlier += 1
    })
    check(`${session}: no identity is accepted later than before`, fast.changeTimes.every((t, i) => t <= before.changeTimes[i]))
  }
  // Measured: 5 of the webcam's 8 cards came 0.5-2.5 s sooner. The phone's first
  // confident answers were below the clear score (the card still settling), so
  // its cards came no sooner; there the gain is the send clock, not this rule.
  check('the one-answer rule accepts several live cards sooner', earlier >= 5, `${earlier} earlier, ${total.toFixed(2)} s saved`)
}

// ── "Already got this one" (2026-12-03) ──────────────────────────────────
{
  const clear = (name, number) => ({
    status: 'ok',
    matches: [{ name, number, set: 'Set', score: 0.92 }, { name: 'Runner-up', number: '1/1', set: 'Set', score: 0.6 }],
  })
  const shadow = createIdentityShadow()
  const decide = (armedAt, override = false) => {
    const status = shadow.status
    return alreadyCapturedDecision({ accepted: status.accepted, lastConfident: status.lastConfident, latestKey: status.last?.key ?? null, recentKeys: status.recentCaptured, armedAt, override })
  }
  // A, then B, then panning back over A.
  shadow.observe(clear('Spritzee', '035/088'), 100)
  shadow.noteCapture('att-a', 300)
  shadow.observe(clear('Fennekin', '011/086'), 1000)
  equal('a new card named after arming fires as before', decide(900), { hold: false, reason: 'new-card' })
  shadow.noteCapture('att-b', 1300)
  equal('the last captures are remembered', shadow.status.recentCaptured, ['spritzee|35', 'fennekin|11'])
  equal('an answer from before arming never holds a capture back (it is the card just captured)',
    decide(1400).reason, 'no-answer-since-armed')
  shadow.observe(clear('Spritzee', '035/088'), 1600)
  const held = decide(1400)
  check('panning back over a card already captured holds the capture back', held.hold === true && held.key === 'spritzee|35', JSON.stringify(held))
  equal('... with its name for the notice', [held.name, held.number], ['Spritzee', '035/088'])
  equal('Next card takes it anyway', decide(1400, true), { hold: false, reason: 'override' })
  // The card just captured, shown again after it had gone.
  shadow.observe(clear('Fennekin', '011/086'), 2200)
  check('the card just captured, shown again, is held back too', decide(2000).hold === true)
  // One stray answer is not enough: it must be the accepted identity.
  const stray = createIdentityShadow()
  stray.observe(clear('Spritzee', '035/088'), 100)
  stray.noteCapture('att-1', 200)
  stray.observe({ status: 'ok', matches: [{ name: 'Fennekin', number: '011/086', set: 'Set', score: 0.75 }] }, 500)
  stray.noteCapture('att-2', 600)
  stray.observe({ status: 'ok', matches: [{ name: 'Spritzee', number: '035/088', set: 'Set', score: 0.75 }] }, 900)
  const strayStatus = stray.status
  equal('a single unconfirmed answer naming a recent card does not hold a capture back',
    alreadyCapturedDecision({ accepted: strayStatus.accepted, lastConfident: strayStatus.lastConfident, recentKeys: strayStatus.recentCaptured, armedAt: 700 }).hold, false)
  // Memory is short: an old capture is not a duplicate any more.
  const long = createIdentityShadow()
  ;['A|1', 'B|2', 'C|3', 'D|4'].forEach((card, i) => {
    const [name, number] = card.split('|')
    long.observe(clear(`Card${name}`, number), i * 1000)
    long.noteCapture(`att-${i}`, i * 1000 + 100)
  })
  equal(`only the last ${RECENT_CAPTURE_MEMORY} captures are remembered`, long.status.recentCaptured, ['carda|1', 'cardb|2', 'cardc|3', 'cardd|4'].slice(-RECENT_CAPTURE_MEMORY))
  // The 2026-12-03 phone loop of three cards (Tentacool, Inkay, Skarmory): a
  // card captured twice takes one slot, so the other two stay remembered.
  const loop = createIdentityShadow()
  ;[['Tentacool', '026/203'], ['Inkay', '137/197'], ["Steven's Skarmory", '142/182'], ['Inkay', '137/197']].forEach(([name, number], i) => {
    loop.observe(clear(name, number), i * 1000)
    loop.noteCapture(`loop-${i}`, i * 1000 + 100)
  })
  equal('the memory is of different cards: a repeat moves to the newest slot',
    loop.status.recentCaptured, ['tentacool|26', "steven s skarmory|142", 'inkay|137'])
  // Undo last / Retake of a sent capture: the card may be shot again.
  const undone = createIdentityShadow()
  undone.observe(clear('Spritzee', '035/088'), 100)
  undone.noteCapture('att-s', 300)
  undone.observe(clear('Raticate', '040/101'), 1000)
  undone.noteCapture('att-r', 1300)
  undone.forgetCapture({ attemptId: 'att-r', key: 'raticate|40' })
  equal('an undone capture is forgotten, the others stay', undone.status.recentCaptured, ['spritzee|35'])
  equal('... and no longer counts as the card just captured', undone.status.captured, null)
  undone.observe(clear('Raticate', '040/101'), 1600)
  const undoneDecision = alreadyCapturedDecision({
    accepted: undone.status.accepted, lastConfident: undone.status.lastConfident,
    latestKey: undone.status.last?.key ?? null, recentKeys: undone.status.recentCaptured, armedAt: 1400,
  })
  equal('the undone card, shown again, is not held back', undoneDecision, { hold: false, reason: 'new-card' })
  long.reset()
  equal('a reset forgets them', long.status.recentCaptured, [])
  // A capture named only after it was taken is remembered once named.
  const late = createIdentityShadow()
  late.noteCapture('att-x', 100)
  equal('an unnamed capture is not remembered yet', late.status.recentCaptured, [])
  late.observe(clear('Tauros', '069/086'), 300)
  equal('... and is once identity names it', late.status.recentCaptured, ['tauros|69'])

  // 2026-12-28 webcam: Trevenant was captured before it was named, and Minior,
  // the next card, was named 3.6 s later. Minior must not be held back, whether
  // the latch was released before that answer or after it.
  for (const releasedAt of [2000, 3700]) {
    const run = createIdentityShadow()
    run.noteCapture('trevenant', 0)
    if (releasedAt < 3000) run.noteRelease(releasedAt)
    run.observe(clear('Minior', '124/128'), 3000)
    if (releasedAt > 3000) run.noteRelease(releasedAt)
    run.observe(clear('Minior', '124/128'), 4000)
    const status = run.status
    const when = `released at ${releasedAt}`
    equal(`the next card's name is not remembered as the captured one (${when})`, status.recentCaptured, [])
    check(`... nor shown as it (${when})`, !status.captured.key || status.captured.doubtful)
    equal(`... so the next card is captured (${when})`, alreadyCapturedDecision({
      accepted: status.accepted, lastConfident: status.lastConfident, latestKey: status.last?.key ?? null,
      recentKeys: status.recentCaptured, armedAt: releasedAt,
    }), { hold: false, reason: 'new-card' })
    run.noteCapture('minior', 4100)
    equal(`... under its own name (${when})`, [run.status.captured.key, run.status.recentCaptured], ['minior|124', ['minior|124']])
  }
  {
    // Released at once: even a prompt answer is for the next card, but one for a
    // crop sent before the release still names the capture.
    const run = createIdentityShadow()
    run.noteCapture('a', 0)
    run.noteRelease(500)
    run.observe(clear('Minior', '124/128'), 600)
    equal('an answer sent after the release never names the capture', run.status.captured.key, null)
    const before = createIdentityShadow()
    before.noteCapture('a', 0)
    before.noteRelease(500)
    before.observe(clear('Trevenant', '039/086'), 400)
    equal('... one sent before it does', before.status.recentCaptured, ['trevenant|39'])
    // Still latched on a card named late: a different card must still advance.
    const events = []
    const latched = createIdentityShadow({ onEvent: (type, payload) => events.push({ type, ...payload }) })
    latched.noteCapture('a', 0)
    latched.observe(clear('Trevenant', '039/086'), IDENTITY_LATE_NAME_MS + 1)
    latched.observe(clear('Minior', '124/128'), 5000)
    check('a latched capture named too late still advances on the next card',
      events.some(e => e.type === 'identity-would-rearm' && e.to === 'minior|124'))
  }

  // The 2026-12-03 phone run, answer by answer after the capture was armed at
  // 20322 ms (send times; scores and leads as recorded). Inkay was captured
  // second, Skarmory third.
  {
    const run = createIdentityShadow()
    const answer = (name, number, score, runnerUp, at) => run.observe({
      status: 'ok',
      matches: [{ name, number, set: 'Set', score }, { name: 'Runner-up', number: '9/9', set: 'Set', score: runnerUp }],
    }, at)
    answer('Tentacool', '026/203', 0.95, 0.5, 1000); run.noteCapture('t', 1100)
    answer('Inkay', '137/197', 0.95, 0.5, 5000); run.noteCapture('i', 5100)
    answer("Steven's Skarmory", '142/182', 0.95, 0.5, 15000); run.noteCapture('s', 15100)
    const armedAt = 20322
    const now = () => {
      const status = run.status
      return alreadyCapturedDecision({ accepted: status.accepted, lastConfident: status.lastConfident, latestKey: status.last?.key ?? null, recentKeys: status.recentCaptured, armedAt })
    }
    answer('Tentacool', '026/203', 0.782, 0.619, 20328) // a crop of the card leaving
    answer('Inkay', '137/197', 0.5564, 0.4654, 20831)
    answer('Inkay', '137/197', 0.5918, 0.4488, 21231)
    equal('a clear answer already contradicted by later (low) answers holds nothing back', now().hold, false)
    answer('Inkay', '137/197', 0.8402, 0.5882, 21672)
    check('Inkay not yet accepted (0.84 is under the clear score)', run.status.accepted?.key !== 'inkay|137')
    const inkay = now()
    check('... yet its clear answer holds the duplicate back', inkay.hold === true && inkay.key === 'inkay|137' && inkay.by === 'clear-answer', JSON.stringify(inkay))
    answer('Tentacool', '026/203', 0.91, 0.62, 22000)
    equal('a new clear answer for another card replaces it at once', now().key, 'tentacool|26')
    answer('Gloom', '3/9', 0.91, 0.5, 22400)
    equal('... and a card not captured fires', now(), { hold: false, reason: 'new-card' })
  }

  // Beyond the last few captures (2026-12-03): the unsent tray and the scan queue.
  {
    const run = createIdentityShadow()
    run.observe(clear('Inkay', '137/197'), 1000)
    const decide = otherKeys => {
      const status = run.status
      return alreadyCapturedDecision({ accepted: status.accepted, lastConfident: status.lastConfident, latestKey: status.last?.key ?? null, recentKeys: status.recentCaptured, otherKeys, armedAt: 500 })
    }
    equal('a card nowhere yet fires', decide(new Map()), { hold: false, reason: 'new-card' })
    const queued = decide(new Map([['inkay|137', 'queue']]))
    check('a card waiting in the scan queue is captured, flagged as a duplicate, and says where',
      queued.hold === false && queued.duplicate === true && queued.reason === 'duplicate' && queued.where === 'queue', JSON.stringify(queued))
    const trayed = decide({ 'inkay|137': 'tray' })
    check('... an older card in the tray too', trayed.hold === false && trayed.duplicate === true && trayed.where === 'tray', JSON.stringify(trayed))
    run.noteCapture('att-i', 1100)
    run.observe(clear('Inkay', '137/197'), 1300)
    const recent = decide(new Map([['inkay|137', 'queue']]))
    check('the last few captures still come first, and still hold back', recent.hold === true && recent.where === 'recent', JSON.stringify(recent))
    equal('Next card still overrides it', alreadyCapturedDecision({ ...run.status, lastConfident: run.status.lastConfident, otherKeys: { 'inkay|137': 'queue' }, armedAt: 500, override: true }).reason, 'override')
  }

  {
    // 2026-12-29: a second Spiritomb scored 0.81 with a 0.002 lead; its name was
    // accepted only as the photo was taken.
    const run = createIdentityShadow()
    const close = [{ name: 'Spiritomb', number: '035/084', score: 0.806 }, { name: 'Spiritomb', number: '087/132', score: 0.8037 }]
    run.observe({ status: 'ok', matches: close }, 600)
    const otherKeys = new Map([['spiritomb|35', 'queue']])
    const before = alreadyCapturedDecision({ ...run.status, latestKey: run.status.last?.key, otherKeys, armedAt: 500 })
    equal('a close call is not flagged before the shutter', [before.hold, before.duplicate ?? false], [false, false])
    run.observe({ status: 'ok', matches: close }, 1000)
    run.noteCapture('att-s', 1100)
    const named = { key: run.status.captured.key, otherKeys, auto: true }
    equal('... but is once the capture is named', namedCaptureDuplicate(named), 'queue')
    equal('... not when asked for, manual, already sent or already flagged',
      [{ override: true }, { auto: false }, { sent: true }, { flagged: true }].map(extra => namedCaptureDuplicate({ ...named, ...extra })), [null, null, null, null])
    equal('... nor for a new card', namedCaptureDuplicate({ ...named, otherKeys: new Map() }), null)
  }

  {
    // Loose duplicate levels (reprint/species) before the shutter: mapped
    // card facts compare with the other cards, flag but never hold.
    const run = createIdentityShadow()
    const namedMatch = {
      id: 'sv04-90_en', name: 'Inkay', number: '090/182', set: 'Paradox Rift', score: 0.91,
      card: { id: 'sv04-90_en', playable_fingerprint: 'fp-inkay', dex_ids: [686] },
    }
    run.observe({ status: 'ok', matches: [namedMatch] }, 1000)
    run.observe({ status: 'ok', matches: [namedMatch] }, 1400)
    const status = run.status
    equal('the mapped card is carried on the accepted identity', status.accepted?.card, namedMatch.card)
    equal('... and on the last confident answer', status.lastConfident?.card, namedMatch.card)
    const reprintCard = { id: 'sv03-137_en', playable_fingerprint: 'fp-inkay', dex_ids: [686] }
    const speciesCard = { id: 'sv04-91_en', playable_fingerprint: 'fp-other', dex_ids: [686] }
    const otherCard = { id: 'swsh7-26_en', playable_fingerprint: 'fp-tentacool', dex_ids: [72] }
    const decide = (others, duplicateLevel, extra = {}) => alreadyCapturedDecision({
      accepted: status.accepted,
      lastConfident: status.lastConfident,
      latestKey: status.last?.key ?? null,
      recentKeys: [],
      otherKeys: new Map(),
      card: status.lastConfident?.card,
      otherCards: others,
      duplicateLevel,
      armedAt: 500,
      ...extra,
    })
    const reprint = decide([{ ...reprintCard, where: 'queue' }], 'reprint')
    check('a reprint match before the shutter is flagged as a duplicate, not held',
      reprint.hold === false && reprint.duplicate === true && reprint.reason === 'duplicate'
        && reprint.level === 'reprint' && reprint.where === 'queue', JSON.stringify(reprint))
    const species = decide([{ ...speciesCard, where: 'tray' }], 'species')
    check('a same-Pokemon match is flagged at species',
      species.duplicate === true && species.level === 'species' && species.where === 'tray', JSON.stringify(species))
    equal('the tighter match wins when both are present',
      decide([{ ...speciesCard, where: 'tray' }, { ...reprintCard, where: 'queue' }], 'species').level, 'reprint')
    equal('exact setting ignores a reprint match', decide([{ ...reprintCard, where: 'queue' }], 'exact').reason, 'new-card')
    equal('off setting ignores every loose match', decide([{ ...reprintCard, where: 'queue' }], 'off').reason, 'new-card')
    equal('a negative control: an unrelated card is not flagged',
      decide([{ ...otherCard, where: 'queue' }], 'species').reason, 'new-card')
    equal('Next card override still skips the loose flag',
      decide([{ ...reprintCard, where: 'queue' }], 'reprint', { override: true }).reason, 'override')
    equal('a close, unaccepted answer is still not flagged',
      alreadyCapturedDecision({
        accepted: null,
        lastConfident: { ...status.lastConfident, score: 0.8, margin: 0.001 },
        latestKey: status.last?.key ?? null,
        recentKeys: [],
        card: namedMatch.card,
        otherCards: [{ ...reprintCard, where: 'queue' }],
        duplicateLevel: 'reprint',
        armedAt: 500,
      }), { hold: false, reason: 'not-accepted' })
    equal('a recent same-name card still holds, loose card facts or not',
      alreadyCapturedDecision({
        accepted: status.accepted,
        lastConfident: status.lastConfident,
        latestKey: status.last?.key ?? null,
        recentKeys: ['inkay|90'],
        card: namedMatch.card,
        otherCards: [{ ...reprintCard, where: 'queue' }],
        duplicateLevel: 'reprint',
        armedAt: 500,
      }).hold, true)
    equal('a loose duplicate is reported with its where and level',
      namedCaptureDuplicate({ duplicate: { level: 'reprint', where: 'tray' }, auto: true }),
      { level: 'reprint', where: 'tray' })
    equal('a loose duplicate is skipped when already flagged (no double cue)',
      namedCaptureDuplicate({ duplicate: { level: 'reprint', where: 'tray' }, auto: true, flagged: true }), null)
  }

  const page = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
  check('a named capture is checked again, against every card but itself',
    page.includes('otherKeys: takenCardKeys({ exceptId: itemId })') && page.includes('announceDuplicateCapture({ ...item, ...patch }, record)'))
  check('re-arming for the next card ends the naming of the last capture',
    page.includes('identityShadowRef.current?.noteRelease(armedAtRef.current)'))
  check('a doubtful name is never shown or saved', page.includes('!captured.key || captured.doubtful) return null'))
  check('the page asks before an automatic capture fires', page.includes('const duplicate = alreadyCapturedDecision({'))
  check('... with the latest answer of any score', page.includes('latestKey: status.last?.key ?? null'))
  check('... and the unsent tray and scan queue', page.includes('otherKeys: takenCardKeys(),'))
  check('each capture remembers its card, saved with the tray', page.includes('const patch = { cardKey: key, ...(matchCard ? { cardFacts: matchCard } : {}) }')
    && page.includes("cardKey: typeof record.cardKey === 'string' ? record.cardKey : null,"))
  check('the pre-shutter check compares the mapped card at the loose levels',
    page.includes('card: cardDuplicateInfo(status.lastConfident?.card),')
      && page.includes('otherCards: otherCardFacts(),')
      && page.includes('duplicateLevel: normalizeDuplicateLevel(liveSessionRef.current?.duplicates),'))
  check('the loose flag is set only when the level allows it and is not off',
    page.includes('const namedDuplicate = duplicateLevel !== \'off\' && duplicate.duplicate'))
  check('the queue is re-read while the camera runs', page.includes('window.setInterval(refreshQueueKeys, QUEUE_KEYS_REFRESH_MS)'))
  check('a refused attempt re-arms as a retry, keeping Next card\'s override',
    (page.match(/rearmAutoCapture\(\{ retry: true \}\)/g) || []).length >= 10
      && page.includes('if (!retry) {\n      armedAtRef.current = performance.now()\n      duplicateOverrideRef.current = false'))
  check('Next card overrides it once', page.includes('duplicateOverrideRef.current = true'))
  check('arming records when, so older answers are not counted', page.includes('armedAtRef.current = performance.now()'))
  check('the charge-up does not build while it holds back', page.includes('(overlayHolding && !duplicateNotice)'))
  const overlay = readFileSync(new URL('../src/components/CaptureOverlay.jsx', import.meta.url), 'utf8')
  check('the ring shakes its head on the translate property', overlay.includes("{ translate: '-7px 0', offset: 0.15 }"))
  check('the notice says so', overlay.includes('Already got this one'))
  check('the capture flies into the tray count', overlay.includes('ref={flyRef}') && overlay.includes('ref={badgeRef}'))
  check('identity answers update only the status line, not the whole page',
    page.includes('useSyncExternalStore(store.subscribe, store.get)') && !page.includes('setIdentityStatus('))
}

if (failures) {
  console.error(`${failures} card identity check(s) failed`)
  process.exit(1)
}
console.log(`card identity sanity check passed (${checks} checks)`)
