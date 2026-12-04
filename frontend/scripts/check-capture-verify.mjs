// Guards the frozen-frame verification protocol that replaced the presence
// lease. No DOM, no React, no timers: the whole state machine is replayed on a
// virtual clock against the pure decisions in src/utils/captureVerify.js and
// the hold/strike rules in src/utils/autoHold.js.
//
// The recorded phone schedule this must survive:
//   - one usable detection every 1198 ms (p90 1364), source frame ~496 ms old
//     when it is admitted;
//   - a 400 ms hold fed by distinct stable tracker exposures;
//   - verification of the frozen frame completing after inference.
// The old rule expired presence at 800 ms and staged nothing. Here the hold
// completes, the frame is frozen, and exactly one stage happens.
//
// Scenarios (from the defect report):
//   1. the recorded schedule stages exactly once;
//   2. card removed before freeze -> no stage, reason recorded;
//   3. card removed after freeze -> stage allowed (frozen pixels are evidence);
//   4. tracker latched on background, verification finds no card -> no stage;
//   5. neighbour card verified but not the intended region -> refuse;
//   6. verification timeout -> no stage, next presentation unaffected;
//   7. late result from an old generation -> discarded, cannot stage;
//   8. hold completes twice for one presentation -> one stage;
//   9. the intended quad is only part of the verified card -> refuse.
// Run with: node scripts/check-capture-verify.mjs
import { readFileSync } from 'node:fs'

import {
  VERIFY_PAD_FRACTION,
  VERIFY_PARTIAL_AREA_RATIO,
  VERIFY_TARGET_IOU_MIN,
  VERIFY_TIMEOUT_MS,
  alreadyStaged,
  createStageLedger,
  generationDecision,
  markStaged,
  paddedRegionQuad,
  partialTargetDecision,
  quadArea,
  quadIou,
  settleVerification,
  stageAcceptance,
  targetAgreementDecision,
  verificationTimeoutDecision,
} from '../src/utils/captureVerify.js'
import {
  autoFireDecision,
  autoHoldDecision,
  DEFAULT_HOLD_DURATION_MS,
} from '../src/utils/autoHold.js'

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
const close = (name, actual, expected, tolerance = 1e-6) => {
  check(name, Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${actual} !~ ${expected}`)
}

// A card-sized quad and a neighbour that touches its padded box.
const card = [[0.20, 0.22], [0.50, 0.22], [0.50, 0.62], [0.20, 0.62]]
const neighbour = card.map(([x, y]) => [x + 0.30, y])
const intendedRegion = paddedRegionQuad(card)

// ── Geometry ──────────────────────────────────────────────────────────────
{
  close('a quad is identical to itself', quadIou(card, card), 1)
  equal('a disjoint neighbour shares no area', quadIou(card, neighbour), 0)
  const half = [[0.20, 0.22], [0.50, 0.22], [0.50, 0.42], [0.20, 0.42]]
  close('half the card overlaps by half the union', quadIou(card, half), 0.5, 1e-9)
  equal('a malformed quad has no IoU', quadIou(card, [[0, 0]]), null)

  const padded = paddedRegionQuad(card)
  close('the padded region uses the crop padding', padded[0][0], 0.20 - 0.30 * VERIFY_PAD_FRACTION, 1e-9)
  close('the padded region is wider than the card', padded[1][0], 0.50 + 0.30 * VERIFY_PAD_FRACTION, 1e-9)
  equal('the padding fraction matches the crop constant', VERIFY_PAD_FRACTION, 0.12)
  equal('a padded region is not a card', quadIou(padded, card) < 1, true)
}

// ── Target agreement ──────────────────────────────────────────────────────
{
  const intended = targetAgreementDecision({ verifiedQuads: [card], intendedCorners: card })
  equal('the intended card agrees', intended.agree, true)
  equal('agreement is ok', intended.reason, 'ok')
  check('the IoU is recorded', Number.isFinite(intended.iou) && intended.iou >= VERIFY_TARGET_IOU_MIN,
    String(intended.iou))

  const neighbourDecision = targetAgreementDecision({
    verifiedQuads: [neighbour],
    intendedCorners: card,
  })
  equal('a neighbour card does not agree', neighbourDecision.agree, false)
  equal('the neighbour refusal names the disagreement', neighbourDecision.reason, 'target-disagreement')
  check('the neighbour IoU is recorded and low', neighbourDecision.iou < VERIFY_TARGET_IOU_MIN,
    String(neighbourDecision.iou))

  const none = targetAgreementDecision({ verifiedQuads: [], intendedCorners: card })
  equal('no verified card is not agreement', none.agree, false)
  equal('... and names the missing target', none.reason, 'no-verified-target')

  // Two distinct detections that both cover the intended region are ambiguous:
  // the frozen frame cannot say which one the user meant.
  const wide = [[0, 0], [1, 0], [1, 1], [0, 1]]
  const left = [[0, 0], [0.7, 0], [0.7, 0.7], [0, 0.7]]
  const right = [[0.3, 0.3], [1, 0.3], [1, 1], [0.3, 1]]
  const ambiguous = targetAgreementDecision({
    verifiedQuads: [left, right],
    intendedRegion: wide,
    minIou: 0.4,
  })
  equal('two plausible targets are ambiguous', ambiguous.agree, false)
  equal('... and refuse as ambiguous', ambiguous.reason, 'ambiguous-target')

  // The same target reported twice is not two cards.
  const duplicate = targetAgreementDecision({
    verifiedQuads: [card, card.map(([x, y]) => [x + 0.002, y])],
    intendedCorners: card,
  })
  equal('the same target twice is not ambiguous', duplicate.agree, true)

  const noRegion = targetAgreementDecision({ verifiedQuads: [card], intendedCorners: null })
  equal('no intended region refuses', noRegion.reason, 'no-intended-region')
}

// ── The acceptance rule ───────────────────────────────────────────────────
{
  const base = {
    stableCandidate: true,
    usableCardOnFrozenFrame: true,
    targetRegionAgrees: true,
    verificationFrameId: 'snap-7',
    acquisitionFrameId: 'snap-7',
    generationStillValid: true,
    alreadyStaged: false,
    iou: 0.62,
  }
  const ok = stageAcceptance(base)
  equal('every clause true stages', ok.stage, true)
  equal('... and the rule reports ok', ok.reason, 'ok')
  equal('the acceptance records the IoU', ok.iou, 0.62)

  const clauses = [
    ['stableCandidate', 'hold-incomplete'],
    ['usableCardOnFrozenFrame', 'no-usable-card'],
    ['targetRegionAgrees', 'target-disagreement'],
    ['generationStillValid', 'generation-invalid'],
  ]
  for (const [clause, reason] of clauses) {
    const decision = stageAcceptance({ ...base, [clause]: false })
    equal(`a false ${clause} refuses`, decision.stage, false)
    equal(`... with reason ${reason}`, decision.reason, reason)
  }
  const already = stageAcceptance({ ...base, alreadyStaged: true })
  equal('an already-staged presentation refuses', already.stage, false)
  equal('... with reason already-staged', already.reason, 'already-staged')
  const mismatch = stageAcceptance({ ...base, verificationFrameId: 'snap-8' })
  equal('a different frame cannot stage', mismatch.stage, false)
  equal('... and names the frame mismatch', mismatch.reason, 'frame-mismatch')
  equal('a missing frame id cannot stage', stageAcceptance({ ...base, acquisitionFrameId: null }).reason,
    'frame-mismatch')

  // There is deliberately no model-age clause: an old admission frame cannot
  // refuse a valid frozen verification.
  const aged = stageAcceptance({ ...base, admissionFrameAgeMs: 5000 })
  equal('admission age is not an acceptance clause', aged.stage, true)
}

// ── Timeout and generation ────────────────────────────────────────────────
{
  equal('a timeout is 3 s', VERIFY_TIMEOUT_MS, 3000)
  equal('just before the timeout is waiting',
    verificationTimeoutDecision({ startedAt: 0, now: 2999 }).expired, false)
  equal('the timeout expires exactly at 3 s',
    verificationTimeoutDecision({ startedAt: 0, now: 3000 }).expired, true)
  equal('... and names the timeout',
    verificationTimeoutDecision({ startedAt: 0, now: 3001 }).reason, 'timeout')

  equal('the current generation is valid',
    generationDecision({ runGeneration: 2, currentGeneration: 2 }).valid, true)
  equal('a changed presentation is invalid',
    generationDecision({ runGeneration: 1, currentGeneration: 2 }).reason, 'presentation-changed')
  equal('a changed session is invalid',
    generationDecision({ runGeneration: 2, currentGeneration: 2, runSession: 'a', currentSession: 'b' }).reason,
    'session-changed')
}

// ── A virtual-clock replay of the hold ────────────────────────────────────
const STEP_MS = 33
const drift = (t, index, base = card) => base.map(([x, y]) => [x + 0.0015 * Math.sin((t + index) / 90), y])

function startHold(corners, now, admissionFrameAgeMs) {
  return {
    anchorCorners: corners,
    anchorTs: now,
    lastCorners: corners,
    lastQualifyingTs: now,
    lastSource: 'tracked',
    stepStrikes: 0,
    panBaseline: { tracked: corners, model: null },
    lastFrameKey: now,
    strikeFrameKey: null,
    admissionFrameAgeMs,
  }
}

function observe(state, corners, now, frameKey) {
  const decision = autoHoldDecision({
    anchorCorners: state.anchorCorners,
    lastCorners: state.lastCorners,
    corners,
    now,
    lastQualifyingTs: state.lastQualifyingTs,
    source: 'tracked',
    lastSource: state.lastSource || 'tracked',
    stepStrikes: state.stepStrikes || 0,
    frameKey,
    lastFrameKey: state.lastFrameKey,
    strikeFrameKey: state.strikeFrameKey,
    panBaseline: state.panBaseline,
  })
  if (decision.action === 'repeat') return state
  if (decision.action === 'start' || decision.action === 'restart') {
    return {
      ...state,
      anchorCorners: corners,
      anchorTs: now,
      lastCorners: corners,
      lastQualifyingTs: now,
      lastSource: 'tracked',
      stepStrikes: 0,
      panBaseline: decision.panBaseline,
      lastFrameKey: decision.frameKey,
      strikeFrameKey: null,
    }
  }
  return {
    ...state,
    stepStrikes: decision.strikes || 0,
    panBaseline: decision.panBaseline,
    strikeFrameKey: decision.strikeFrameKey,
    lastFrameKey: decision.frameKey,
    lastCorners: corners,
    lastQualifyingTs: now,
    lastSource: 'tracked',
  }
}

const makeRun = ({ generation, session = 's1', startedAt, frameId, corners = card, stableCandidate = true }) => ({
  generation,
  session,
  frameId,
  acquisitionFrameId: frameId,
  startedAt,
  stableCandidate,
  intendedCorners: corners,
  intendedRegion: paddedRegionQuad(corners),
})

// ── 1. The recorded schedule stages exactly once ──────────────────────────
{
  // Admission: a usable result whose source frame is already 496 ms old. Under
  // the old lease this was 896 ms old by the time a 400 ms hold completed.
  const admissionAgeMs = 496
  let state = startHold(card, 0, admissionAgeMs)
  for (let t = STEP_MS; t <= 396; t += STEP_MS) {
    state = observe(state, drift(t, 0), t, t)
  }
  const fire = autoFireDecision({
    anchorTs: state.anchorTs,
    anchorCorners: state.anchorCorners,
    now: DEFAULT_HOLD_DURATION_MS,
    stableMs: DEFAULT_HOLD_DURATION_MS,
    trackedCorners: state.lastCorners,
    trackedAgeMs: DEFAULT_HOLD_DURATION_MS - state.lastQualifyingTs,
    stepStrikes: state.stepStrikes,
    admissionFrameAgeMs: admissionAgeMs,
  })
  equal('the recorded schedule completes the hold', fire.fire, true)
  equal('... from a fresh tracked exposure', fire.source, 'tracked')
  equal('... and carries the admission age only as a record',
    fire.admissionFrameAgeMs, admissionAgeMs)

  // Freeze at hold completion, then verification lands after inference.
  const run = makeRun({ generation: 1, startedAt: DEFAULT_HOLD_DURATION_MS, frameId: 'snap-1' })
  const ledger = createStageLedger()
  let stages = 0
  const settled = settleVerification({
    run,
    result: { usable: true, corners: card },
    now: DEFAULT_HOLD_DURATION_MS + 350,
    currentGeneration: 1,
    currentSession: 's1',
    alreadyStagedForGeneration: alreadyStaged(ledger, 1),
  })
  if (settled.stage) {
    stages += 1
    markStaged(ledger, 1)
  }
  equal('the frozen verification stages', settled.stage, true)
  equal('... exactly once', stages, 1)

  // A second hold completion for the same presentation cannot stage again.
  const duplicate = settleVerification({
    run,
    result: { usable: true, corners: card },
    now: DEFAULT_HOLD_DURATION_MS + 400,
    currentGeneration: 1,
    currentSession: 's1',
    alreadyStagedForGeneration: alreadyStaged(ledger, 1),
  })
  equal('a duplicate completion is already staged', duplicate.stage, false)
  equal('... and says so', duplicate.reason, 'already-staged')
  equal('the stage count is still one', stages, 1)

  // The next model result (1198 ms) is a new presentation only after disarm;
  // it cannot revive the staged one.
  const disarmed = autoFireDecision({
    disarmed: true,
    anchorTs: DEFAULT_HOLD_DURATION_MS,
    anchorCorners: card,
    now: 1198,
    stableMs: DEFAULT_HOLD_DURATION_MS,
    trackedCorners: card,
    trackedAgeMs: 0,
  })
  equal('a disarmed presentation cannot fire again', disarmed.fire, false)
}

// ── 2. Card removed before freeze -> no stage, reason recorded ────────────
{
  const run = makeRun({ generation: 1, startedAt: 400, frameId: 'snap-2' })
  const settled = settleVerification({
    run,
    result: { usable: false, corners: null, unusableReason: 'no-quad' },
    now: 750,
    currentGeneration: 1,
    currentSession: 's1',
  })
  equal('an empty frozen frame does not stage', settled.stage, false)
  equal('... and records the reason', settled.reason, 'no-usable-card')
}

// ── 3. Card removed after freeze -> stage allowed ─────────────────────────
{
  // The frozen frame was taken while the card was there; the live scene being
  // empty afterwards cannot change the evidence the freeze captured.
  const run = makeRun({ generation: 1, startedAt: 400, frameId: 'snap-3' })
  const settled = settleVerification({
    run,
    result: { usable: true, corners: card },
    now: 750,
    currentGeneration: 1,
    currentSession: 's1',
  })
  equal('a genuine frozen frame still stages after the card leaves', settled.stage, true)
}

// ── 4. Tracker latched on background, verification finds no card ──────────
{
  // The hold completed on a stable (but wrong) tracked region. Verification is
  // what refuses it, because the tracker alone is not presence.
  const background = [[0.05, 0.05], [0.35, 0.05], [0.35, 0.45], [0.05, 0.45]]
  let state = startHold(background, 0, 1200)
  for (let t = STEP_MS; t <= 396; t += STEP_MS) {
    state = observe(state, drift(t, 1, background), t, t)
  }
  const fire = autoFireDecision({
    anchorTs: state.anchorTs,
    anchorCorners: state.anchorCorners,
    now: 400,
    stableMs: 400,
    trackedCorners: state.lastCorners,
    trackedAgeMs: 400 - state.lastQualifyingTs,
  })
  equal('a stable background region completes the hold', fire.fire, true)
  const run = makeRun({
    generation: 1,
    startedAt: 400,
    frameId: 'snap-4',
    corners: background,
  })
  const settled = settleVerification({
    run,
    result: { usable: false, corners: null },
    now: 800,
    currentGeneration: 1,
    currentSession: 's1',
  })
  equal('the background hold does not stage', settled.stage, false)
  equal('... because the frozen frame has no card', settled.reason, 'no-usable-card')
}

// ── 5. Neighbour card verified but not the intended region -> refuse ──────
{
  const run = makeRun({ generation: 1, startedAt: 400, frameId: 'snap-5' })
  const settled = settleVerification({
    run,
    result: { usable: true, corners: neighbour },
    now: 750,
    currentGeneration: 1,
    currentSession: 's1',
  })
  equal('a neighbour card does not stage', settled.stage, false)
  equal('... and the refusal is the region disagreement', settled.reason, 'target-disagreement')
  check('... with the measured IoU recorded', Number.isFinite(settled.iou) && settled.iou < VERIFY_TARGET_IOU_MIN,
    String(settled.iou))
}

// ── 6. Timeout -> no stage, next presentation unaffected ──────────────────
{
  const run = makeRun({ generation: 1, startedAt: 0, frameId: 'snap-6' })
  const waiting = settleVerification({ run, result: null, now: 2999, currentGeneration: 1, currentSession: 's1' })
  equal('before the timeout the run is only waiting', waiting.stage, false)
  equal('... and is not a stage', waiting.reason, 'waiting')

  const timedOut = settleVerification({ run, result: null, now: 3000, currentGeneration: 1, currentSession: 's1' })
  equal('a timeout abandons verification', timedOut.stage, false)
  equal('... and is recorded as a timeout', timedOut.reason, 'timeout')

  // The deadline is enforced when a RESULT arrives, not only when the timer
  // fires: the page clears its timer before settling, so a late answer must
  // still be refused.
  const atEdge = settleVerification({
    run,
    result: { usable: true, corners: card },
    now: 2999,
    currentGeneration: 1,
    currentSession: 's1',
  })
  check('a result just inside the deadline is still evaluated', atEdge.reason !== 'timeout', atEdge.reason)

  const atDeadline = settleVerification({
    run,
    result: { usable: true, corners: card },
    now: 3000,
    currentGeneration: 1,
    currentSession: 's1',
  })
  equal('a usable result exactly at the deadline does not stage', atDeadline.stage, false)
  equal('... and is refused as a timeout', atDeadline.reason, 'timeout')

  const overdue = settleVerification({
    run,
    result: { usable: true, corners: card },
    now: 3100,
    currentGeneration: 1,
    currentSession: 's1',
  })
  equal('a usable result arriving after the deadline does not stage', overdue.stage, false)
  equal('... and is refused as a timeout', overdue.reason, 'timeout')
  equal('... even though the result itself was usable', overdue.iou, null)

  // The next presentation is its own run and is not affected by the abandonment.
  const nextRun = makeRun({ generation: 2, session: 's1', startedAt: 3500, frameId: 'snap-6b' })
  const next = settleVerification({
    run: nextRun,
    result: { usable: true, corners: card },
    now: 3900,
    currentGeneration: 2,
    currentSession: 's1',
  })
  equal('the next presentation stages normally', next.stage, true)
}

// ── 7. Late result from an old generation -> discarded ────────────────────
{
  const oldRun = makeRun({ generation: 1, startedAt: 400, frameId: 'snap-7' })
  // The presentation changed while verification was in flight.
  const late = settleVerification({
    run: oldRun,
    result: { usable: true, corners: card },
    now: 900,
    currentGeneration: 2,
    currentSession: 's1',
  })
  equal('a late result from an old generation cannot stage', late.stage, false)
  equal('... and names the invalid generation', late.reason, 'generation-invalid')
  check('... while still recording the measured IoU', Number.isFinite(late.iou), String(late.iou))

  const newRun = makeRun({ generation: 2, startedAt: 1000, frameId: 'snap-7b' })
  const current = settleVerification({
    run: newRun,
    result: { usable: true, corners: card },
    now: 1300,
    currentGeneration: 2,
    currentSession: 's1',
  })
  equal('the new generation stages its own run', current.stage, true)

  const lateSession = settleVerification({
    run: newRun,
    result: { usable: true, corners: card },
    now: 1300,
    currentGeneration: 2,
    currentSession: 's2',
  })
  equal('a late result from an old session is discarded too', lateSession.stage, false)
  equal('... naming the session change', lateSession.reason, 'generation-invalid')
}

// ── 8. Hold completes twice for one presentation -> one stage ─────────────
{
  const ledger = createStageLedger()
  const runA = makeRun({ generation: 1, startedAt: 400, frameId: 'snap-8a' })
  const runB = makeRun({ generation: 1, startedAt: 500, frameId: 'snap-8b' })
  let stages = 0
  const first = settleVerification({
    run: runA,
    result: { usable: true, corners: card },
    now: 700,
    currentGeneration: 1,
    currentSession: 's1',
    alreadyStagedForGeneration: alreadyStaged(ledger, 1),
  })
  if (first.stage) {
    stages += 1
    markStaged(ledger, 1)
  }
  const second = settleVerification({
    run: runB,
    result: { usable: true, corners: card },
    now: 760,
    currentGeneration: 1,
    currentSession: 's1',
    alreadyStagedForGeneration: alreadyStaged(ledger, 1),
  })
  if (second.stage) {
    stages += 1
    markStaged(ledger, 1)
  }
  equal('the first completion stages', first.stage, true)
  equal('the second completion cannot stage', second.stage, false)
  equal('... and names the duplicate', second.reason, 'already-staged')
  equal('one presentation stages once', stages, 1)
}

// ── The page wires the protocol rather than re-implementing it ────────────
{
  const source = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
  check('the page imports the pure settlement',
    source.includes("from '../utils/captureVerify'")
      && source.includes('settleVerification('))
  check('the page freezes before verifying',
    source.includes('beginFrozenVerification(')
      && source.includes("pixelsSource: 'frozen'"))
  check('the page shows the verification copy', source.includes('Checking captured frame'))
  for (const event of ['hold-complete', 'verify-start', 'verify-result', 'verify-timeout', 'verify-refused']) {
    check(`the page emits ${event}`, source.includes(`recordDiagEvent('${event}'`))
  }
  check('stage-complete carries the frozen frame and verification ids',
    source.includes("recordDiagEvent('stage-complete'")
      && source.includes('verifyId: record.verifyId'))
  check('the stage decision no longer consults a model-age TTL',
    !source.includes('presenceEvidenceDecision')
      && !source.includes('MODEL_CONFIRM_TTL_MS'))
  check('the page uses the pure acceptance rule',
    source.includes('stageAcceptance(') || source.includes('settleVerification('))
  check('camera restart and presentation changes invalidate the run',
    source.includes('invalidateFrozenVerification('))
}

// ── 9. Part of a card ─────────────────────────────────────────────────────
{
  // The 2026-12-02 Tyrantrum: the live quad (the staged corners) covered the
  // left of the card; the frozen frame's detection was the whole card, still
  // agreeing with the padded region by IoU.
  const half = [[0.0601, 0.1201], [0.4909, 0.1175], [0.5013, 0.7154], [0.0522, 0.705]]
  const whole = [[0.03, 0.07], [0.74, 0.07], [0.74, 0.76], [0.03, 0.76]]
  const ratio = quadArea(whole) / quadArea(half)
  check('the fixture is the recorded shape: the whole card about 1.8-1.9x the half', ratio > 1.7 && ratio < 2, String(ratio))
  check('... and still agrees with the padded region by IoU',
    targetAgreementDecision({ verifiedQuads: [whole], intendedCorners: half }).agree)
  const run = makeRun({ generation: 3, startedAt: 0, frameId: 'snap-9', corners: half })
  const settled = settleVerification({
    run, result: { usable: true, corners: whole }, now: 400, currentGeneration: 3, currentSession: 's1',
  })
  equal('a half-card quad is refused', [settled.stage, settled.reason], [false, 'partial-card'])
  check('... with the area ratio recorded', Math.abs(settled.areaRatio - ratio) < 1e-9)
  const same = settleVerification({
    run, result: { usable: true, corners: half }, now: 400, currentGeneration: 3, currentSession: 's1',
  })
  equal('the same card verified at the same size stages', [same.stage, same.reason], [true, 'ok'])
  // Every non-partial verified capture so far measured at most 1.32 (one 1.62).
  check('a verified card 1.32x larger (perspective, a looser quad) is not partial',
    !partialTargetDecision({ intendedCorners: [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => [x * 0.4, y * 0.5]),
      verifiedTarget: [[0, 0], [1, 0], [1, 1], [0, 1]].map(([x, y]) => [x * 0.4 * 1.32, y * 0.5]) }).partial)
  check('the partial-card threshold is 1.5', VERIFY_PARTIAL_AREA_RATIO === 1.5)
  equal('a partial target is its own clause, after agreement',
    stageAcceptance({ stableCandidate: true, usableCardOnFrozenFrame: true, targetRegionAgrees: true, partialTarget: true,
      verificationFrameId: 'a', acquisitionFrameId: 'a', generationStillValid: true }).reason, 'partial-card')
}

if (failures) {
  console.error(`${failures} capture-verify check(s) failed`)
  process.exit(1)
}
console.log(`capture-verify sanity check passed (${checks} checks)`)
