// Tiny sanity check for the local corner tracker's SSE search and validation.
// Run with: node scripts/check-corner-tracker.mjs

import assert from 'node:assert/strict'

import {
  CAPTURE_MODEL_MAX_AGE_MS,
  CAPTURE_QUAD_MAX_AGE_MS,
  cornerAgreement,
  createTracker,
  derivePhase,
  evaluateTentative,
  framingPresence,
  isCorroborated,
  isContainableQuad,
  quadAspect,
  isPatchMatchAcceptable,
  shouldAcceptCapture,
  shouldKeepTracking,
  trackerFallbackEligible,
  TRACKER_FALLBACK_HITS,
  TRACK_LOST_AFTER,
} from '../src/utils/cornerTracker.js'
import { autoHoldDecision, AUTO_STEP_DT_MAX_MS, AUTO_STEP_SPEED, AUTO_TOTAL_MOVE } from '../src/utils/autoHold.js'

const width = 160
const height = 160
// Smooth, non-periodic over the search reach: unique patches without the
// nine-sample aliasing a random texture produces.
const pattern = (x, y) => (
  128
  + 55 * Math.sin(0.13 * x + 0.31 * y + 1)
  + 45 * Math.cos(0.27 * x - 0.04 * y + 2)
  + 35 * Math.sin(0.06 * (x + y))
)
const corners = [[32, 32], [128, 32], [128, 128], [32, 128]]
const normalized = corners.map(([x, y]) => [x / width, y / height])
const base = new Float32Array(width * height)
for (let y = 0; y < height; y += 1) {
  for (let x = 0; x < width; x += 1) {
    base[y * width + x] = pattern(x, y)
  }
}

function shiftedFrame(shiftX, shiftY) {
  const data = new Float32Array(width * height)
  for (let y = shiftY; y < height; y += 1) {
    for (let x = shiftX; x < width; x += 1) {
      data[y * width + x] = pattern(x - shiftX, y - shiftY)
    }
  }
  return data
}

function assertCorners(tracked, shiftX, shiftY) {
  assert.ok(tracked, 'tracker should follow the shift')
  for (let i = 0; i < 4; i += 1) {
    assert.ok(
      Math.abs(tracked[i][0] * width - (corners[i][0] + shiftX)) < 0.51,
      `corner ${i} x should move by ${shiftX}`,
    )
    assert.ok(
      Math.abs(tracked[i][1] * height - (corners[i][1] + shiftY)) < 0.51,
      `corner ${i} y should move by ${shiftY}`,
    )
  }
}

// Small per-frame drift, then standing still after the patch refresh.
{
  const tracker = createTracker()
  tracker.setReference(base, width, height, normalized)
  assertCorners(tracker.track(shiftedFrame(2, 1), width, height), 2, 1)
  assertCorners(tracker.track(shiftedFrame(2, 1), width, height), 2, 1)
  assert.equal(tracker.getLastReason(), 'ok')

  // A featureless frame must be rejected.
  assert.equal(tracker.track(new Float32Array(width * height), width, height), null)
}

// A 12 px jump between the reference frame and the first live frame: this is
// the stale-lock gap, and the wider first-track search must bridge it. The
// normal per-frame radius of 16 px could not reach past a stalled frame.
{
  const tracker = createTracker()
  tracker.setReference(base, width, height, normalized)
  assertCorners(tracker.track(shiftedFrame(12, 5), width, height), 12, 5)
  assert.equal(tracker.getLastReason(), 'ok')
}

// The full first-track reach: 40 px on a 250 px frame is ~8 % of the width,
// bridging a hand movement during one ~300 ms inference.
{
  const size = 250
  const bigCorners = [[60, 60], [190, 60], [190, 190], [60, 190]]
  const bigNormalized = bigCorners.map(([x, y]) => [x / size, y / size])
  const bigBase = new Float32Array(size * size)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) bigBase[y * size + x] = pattern(x, y)
  }
  const shiftX = 40
  const shiftY = 4
  const bigShifted = new Float32Array(size * size)
  for (let y = shiftY; y < size; y += 1) {
    for (let x = shiftX; x < size; x += 1) {
      bigShifted[y * size + x] = pattern(x - shiftX, y - shiftY)
    }
  }
  const tracker = createTracker()
  tracker.setReference(bigBase, size, size, bigNormalized)
  const tracked = tracker.track(bigShifted, size, size)
  assert.ok(tracked, 'a 40 px first-track jump should be bridged')
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(tracked[i][0] * size - (bigCorners[i][0] + shiftX)) < 0.51)
    assert.ok(Math.abs(tracked[i][1] * size - (bigCorners[i][1] + shiftY)) < 0.51)
  }
}

// The model-result decision: an agreeing tracker is kept (no setReference),
// disagreement re-anchors, and a stale or absent tracker resets.
{
  const trackedCorners = [[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]]
  const agreeing = trackedCorners.map(([x, y]) => [x + 0.02, y + 0.01])
  const disagreeing = trackedCorners.map(([x, y]) => [x + 0.09, y])
  assert.equal(
    shouldKeepTracking({ trackedCorners, modelCorners: agreeing, ageMs: 200 }),
    'keep',
  )
  assert.equal(
    shouldKeepTracking({ trackedCorners, modelCorners: disagreeing, ageMs: 200 }),
    'reanchor',
  )
  assert.equal(
    shouldKeepTracking({ trackedCorners, modelCorners: agreeing, ageMs: 900 }),
    'reset',
  )
  assert.equal(
    shouldKeepTracking({ trackedCorners: null, modelCorners: agreeing, ageMs: 100 }),
    'reset',
  )
}

// Score gating is relative to the patch's own variance. A mean squared error of
// 676 (e.g. a +26 exposure shift on an exact geometric match) exceeds the old
// absolute 625 gate, so that gate rejected it everywhere. It is accepted when
// the patch carries real signal, and still rejected on a nearly flat patch.
assert.equal(isPatchMatchAcceptable(676, 5000), true)
assert.equal(isPatchMatchAcceptable(676, 300), false)

// A tentative re-anchor that keeps failing must be dropped, leaving the live
// tracker exactly as it was.
{
  const live = createTracker()
  live.setReference(base, width, height, normalized)
  assert.ok(live.track(shiftedFrame(2, 1), width, height))

  const disagreeing = corners.map(([x, y]) => [x / width + 0.09, y / height])
  assert.equal(
    shouldKeepTracking({
      trackedCorners: live.track(shiftedFrame(2, 1), width, height),
      modelCorners: disagreeing,
      ageMs: 120,
    }),
    'reanchor',
  )

  const tentative = createTracker()
  tentative.setReference(base, width, height, normalized)
  const blank = new Float32Array(width * height)
  assert.equal(tentative.track(blank, width, height), null)
  assert.equal(tentative.track(blank, width, height), null)
  assert.equal(evaluateTentative({ hits: 0, misses: 2 }), 'discard')

  // The live tracker was never touched, so it still follows the card.
  assert.ok(live.track(shiftedFrame(2, 1), width, height))
}

// A tentative re-anchor that proves itself with two clean tracks is adopted.
{
  const tentative = createTracker()
  tentative.setReference(base, width, height, normalized)
  assert.ok(tentative.track(shiftedFrame(2, 1), width, height))
  assert.ok(tentative.track(shiftedFrame(2, 1), width, height))
  assert.equal(evaluateTentative({ hits: 2, misses: 0 }), 'adopt')
  assert.equal(evaluateTentative({ hits: 1, misses: 0 }), 'pending')
}

// Phase and reason come from one function. A fresh tracked quad must draw as
// tracking even when the model result is unusable, and a single miss must not
// flip the phase to lost.
{
  assert.deepEqual(
    derivePhase({ trackedFresh: true, modelUsable: false }),
    { phase: 'tracking', reason: 'tracking' },
  )
  assert.deepEqual(
    derivePhase({ trackedFresh: true, trackMisses: 1 }),
    { phase: 'tracking', reason: 'tracking' },
  )
  assert.deepEqual(
    derivePhase({ trackedFresh: true, trackMisses: TRACK_LOST_AFTER }),
    { phase: 'lost', reason: 'lost' },
  )
  assert.deepEqual(
    derivePhase({ trackedFresh: true, trackMisses: TRACK_LOST_AFTER, trackedTooSmall: true }),
    { phase: 'tooSmall', reason: 'too-small' },
  )
  // Confirmation pulse: solid while active, then back to dashed tracking.
  assert.deepEqual(
    derivePhase({ trackedFresh: true, confirmedPulse: true }),
    { phase: 'locked', reason: 'confirmed' },
  )
  assert.deepEqual(
    derivePhase({ trackedFresh: true, confirmedPulse: false }),
    { phase: 'tracking', reason: 'tracking' },
  )
  assert.deepEqual(
    derivePhase({ trackedFresh: true, confirmedPulse: true, trackedTooSmall: true }),
    { phase: 'tooSmall', reason: 'too-small' },
  )
  assert.deepEqual(
    derivePhase({ trackedFresh: true, confirmedPulse: true, trackMisses: TRACK_LOST_AFTER }),
    { phase: 'lost', reason: 'lost' },
  )
  assert.deepEqual(derivePhase({ modelUsable: true }), { phase: 'locked', reason: 'tracking' })
  assert.deepEqual(derivePhase({ hasModel: false }), { phase: 'none', reason: 'no-quad' })
  assert.deepEqual(
    derivePhase({ hasModel: true, modelUsable: false, modelUnusableReason: 'soft' }),
    { phase: 'none', reason: 'too-soft' },
  )
  assert.deepEqual(
    derivePhase({ hasModel: true, modelUsable: false, modelUnusableReason: 'no-quad' }),
    { phase: 'none', reason: 'no-quad' },
  )
}

// Auto-capture hold: positional drift is bounded (6 % of the frame since the
// mid-hold-slide defect), and only speed (motion blur) and a pan past that bound
// reset the window.
{
  const quadAt = dx => [
    [0.2 + dx, 0.2], [0.8 + dx, 0.2], [0.8 + dx, 0.8], [0.2 + dx, 0.8],
  ]
  const base = quadAt(0)
  const run = (observations, stepMs = 33, { ignorePan = false } = {}) => {
    let t = 0
    let anchor = base
    let last = base
    let lastSource = 'tracked'
    let strikes = 0
    let decision = null
    const restarts = []
    for (const observation of observations) {
      t += stepMs
      const corners = quadAt(observation.dx)
      const source = observation.source || 'tracked'
      decision = autoHoldDecision({
        anchorCorners: anchor,
        lastCorners: last,
        corners,
        now: t,
        lastQualifyingTs: t - stepMs,
        source,
        lastSource,
        stepStrikes: strikes,
        ...(ignorePan ? { panBaseline: { tracked: corners, model: null } } : {}),
      })
      strikes = decision.strikes || 0
      if (decision.action === 'restart') {
        restarts.push(decision)
        anchor = corners
      }
      last = corners
      lastSource = source
    }
    return { decision, restarts }
  }

  // 0.7 %/frame of hand tremor for 800 ms is a wobble, not a slide: it must
  // keep. Tremor alternates direction; the same 0.7 %/frame carried one way is
  // 16.8 % of the frame and the anchor bound now cancels it.
  const creep = Array.from({ length: 24 }, (_, i) => ({ dx: i % 2 === 0 ? 0.007 : 0 }))
  assert.equal(run(creep).decision.action, 'keep')
  const slide = Array.from({ length: 24 }, (_, i) => ({ dx: 0.007 * (i + 1) }))
  assert.equal(run(slide).restarts[0].reason, 'total')

  // 3 % in two consecutive tracked steps at 33 ms is fast movement and cancels
  // on the second strike. One such step alone is tracker jitter; check-auto-hold
  // owns that rule. 2.8 % keeps the 5.6 % total inside the anchor bound, so the
  // strike rule is what is being measured here.
  const fast = [
    ...Array.from({ length: 5 }, () => ({ dx: 0 })),
    { dx: 0.028 },
    { dx: 0.056 },
  ]
  assert.equal(run(fast).restarts[0].reason, 'step')

  // The same movement over 122 ms is a slow creep, not blur: it must keep. A
  // large move over the slower interval is still fast and must cancel — the
  // threshold is a speed, not a per-observation distance. That case holds the
  // pan baseline at the current quad: a 22 % move is also a pan, and the anchor
  // bound would otherwise fire before the speed rule is reached.
  assert.equal(run(fast.slice(0, 6), 122).decision.action, 'keep')
  const slowCadenceFast = [
    ...Array.from({ length: 5 }, () => ({ dx: 0 })),
    { dx: 0.11 },
    { dx: 0.22 },
  ]
  assert.equal(run(slowCadenceFast, 122, { ignorePan: true }).restarts[0].reason, 'step')

  // A 26 % pan built from 2 % steps cancels on the cumulative guard, not speed.
  const pan = Array.from({ length: 13 }, (_, i) => ({ dx: 0.02 * (i + 1) }))
  assert.equal(run(pan).restarts[0].reason, 'total')

  // A model result neither enters the step comparison nor restarts the window,
  // even when its quad is far from the tracked one.
  const modelJump = [
    { dx: 0, source: 'tracked' },
    { dx: 0.2, source: 'model' },
    { dx: 0.2, source: 'tracked' },
  ]
  assert.equal(run(modelJump).decision.action, 'keep')

  // No window yet, and a stalled loop, both restart the clock.
  assert.equal(
    autoHoldDecision({
      anchorCorners: null,
      lastCorners: null,
      corners: base,
      now: 0,
      lastQualifyingTs: null,
    }).action,
    'start',
  )
  assert.equal(
    autoHoldDecision({
      anchorCorners: base,
      lastCorners: base,
      corners: base,
      now: 2000,
      lastQualifyingTs: 0,
    }).reason,
    'gap',
  )

  // The constants themselves are the reported contract. 6 % is the corrected
  // anchor bound: 25 % never enforced "hold still" (see autoHold.js).
  assert.equal(AUTO_STEP_SPEED, 0.75)
  assert.equal(AUTO_STEP_DT_MAX_MS, 250)
  assert.equal(AUTO_TOTAL_MOVE, 0.06)
}

// Capture geometry may not outlive the frame it is applied to. A stale tracked
// quad falls through to a fresh model quad; it only refuses when neither is
// usable.
{
  assert.deepEqual(
    shouldAcceptCapture({ hasTracked: true, trackedAgeMs: 50, modelAgeMs: 900 }),
    { ok: true, reason: 'ok', source: 'tracked' },
  )
  assert.deepEqual(
    shouldAcceptCapture({
      hasTracked: true,
      trackedAgeMs: CAPTURE_QUAD_MAX_AGE_MS + 1,
      modelAgeMs: 50,
    }),
    { ok: true, reason: 'ok', source: 'model' },
  )
  assert.deepEqual(
    shouldAcceptCapture({ hasTracked: true, trackedAgeMs: null, modelAgeMs: 50 }),
    { ok: true, reason: 'ok', source: 'model' },
  )
  assert.deepEqual(
    shouldAcceptCapture({
      hasTracked: true,
      trackedAgeMs: CAPTURE_QUAD_MAX_AGE_MS + 1,
      modelAgeMs: CAPTURE_MODEL_MAX_AGE_MS + 1,
    }),
    { ok: false, reason: 'stale-tracked', source: 'model' },
  )
  assert.deepEqual(
    shouldAcceptCapture({
      hasTracked: true,
      trackedAgeMs: CAPTURE_QUAD_MAX_AGE_MS + 1,
      modelAgeMs: 10,
      modelUsable: false,
    }),
    { ok: false, reason: 'stale-tracked', source: 'model' },
  )
  assert.deepEqual(
    shouldAcceptCapture({
      hasTracked: false,
      modelAgeMs: CAPTURE_MODEL_MAX_AGE_MS - 1,
    }),
    { ok: true, reason: 'ok', source: 'model' },
  )
  assert.deepEqual(
    shouldAcceptCapture({
      hasTracked: false,
      modelAgeMs: CAPTURE_MODEL_MAX_AGE_MS + 1,
    }),
    { ok: false, reason: 'stale-model', source: 'model' },
  )
  assert.deepEqual(
    shouldAcceptCapture({ hasTracked: false, modelAgeMs: null }),
    { ok: false, reason: 'stale-model', source: 'model' },
  )
  assert.deepEqual(
    shouldAcceptCapture({ hasTracked: false, modelAgeMs: 10, modelUsable: false }),
    { ok: false, reason: 'model-unusable', source: 'model' },
  )
}

// Tracker fallback needs continuity plus recent agreement and no recent dispute.
{
  const eligible = {
    source: 'tracked', hits: 12, failures: 0, quadAgeMs: 50,
    sinceDisagreementMs: null, sinceAgreementMs: 100,
  }
  assert.equal(trackerFallbackEligible(eligible), true)
  assert.equal(trackerFallbackEligible({ ...eligible, sinceDisagreementMs: 100 }), false)
  assert.equal(trackerFallbackEligible({ ...eligible, sinceAgreementMs: 4000 }), false)
  assert.equal(trackerFallbackEligible({ ...eligible, quadAgeMs: 400 }), false)
}

// Framing presence: a recent detector quad or a sustained tracker, nothing else.
{
  assert.equal(TRACKER_FALLBACK_HITS, 12)
  assert.deepEqual(framingPresence({ modelAgeMs: 200 }), { ok: true, source: 'model' })
  assert.deepEqual(
    framingPresence({ hasTrackedQuad: true, trackerHits: 12 }),
    { ok: true, source: 'tracked' },
  )
  // A tracker needs a live quad and the same consecutive-frame count.
  assert.deepEqual(
    framingPresence({ hasTrackedQuad: false, trackerHits: 12 }),
    { ok: false, source: 'none' },
  )
  assert.deepEqual(
    framingPresence({ hasTrackedQuad: true, trackerHits: 11 }),
    { ok: false, source: 'none' },
  )
  // Stale detector plus no tracker is a stationary background, not presence.
  assert.deepEqual(framingPresence({ modelAgeMs: 2000 }), { ok: false, source: 'none' })
  // A proven tracker wins over a detector quad.
  assert.deepEqual(
    framingPresence({ hasTrackedQuad: true, trackerHits: 12, modelAgeMs: 200 }),
    { ok: true, source: 'tracked' },
  )
}

// Candidate containment and card aspect.
//
// A card has no required up direction: the collector may hold it portrait or
// landscape. The gate compares min(r, 1/r), so 63:88 and 88:63 are the same
// card while a 2:1 or 3:1 region is still refused.
{
  const portrait = [[0.3, 0.3], [0.57, 0.3], [0.57, 0.7], [0.3, 0.7]]
  assert.equal(isContainableQuad(portrait).ok, true)
  const touching = [[0.3, 0.3], [0.6, 0.3], [0.6, 1], [0.3, 1]]
  assert.equal(isContainableQuad(touching).ok, false)
  // A 2:1 region is not a card in either orientation.
  const flat = [[0.2, 0.3], [0.8, 0.3], [0.8, 0.6], [0.2, 0.6]]
  const flatResult = isContainableQuad(flat)
  assert.equal(flatResult.ok, false)
  assert.equal(flatResult.check, 'aspect')
  assert.ok(Math.abs(flatResult.orientationRatio - 0.5) < 1e-9)

  // The same normalised geometry means different real aspects per frame; a
  // 63:88 card must pass on both a portrait phone and a landscape webcam.
  const cardOn = (frameWidth, frameHeight, left, top, width, height) => [
    [left / frameWidth, top / frameHeight],
    [(left + width) / frameWidth, top / frameHeight],
    [(left + width) / frameWidth, (top + height) / frameHeight],
    [left / frameWidth, (top + height) / frameHeight],
  ]
  const portraitCard = cardOn(1080, 1920, 100, 200, 300, 419)
  const landscapeFrameCard = cardOn(1920, 1080, 500, 100, 300, 419)
  assert.equal(isContainableQuad(portraitCard, { frame: { width: 1080, height: 1920 } }).ok, true)
  assert.equal(isContainableQuad(landscapeFrameCard, { frame: { width: 1920, height: 1080 } }).ok, true)
  assert.ok(Math.abs(quadAspect(portraitCard) - 1.273) < 0.001)

  // Landing on the confusing pairs from the capture session rather than on
  // round numbers: a quarter-turned card measures ~1.4 and must pass, because
  // the gate normalises the orientation before comparing the band.
  const sidewaysCard = cardOn(1920, 1080, 500, 200, 419, 300)
  const sideways = isContainableQuad(sidewaysCard, { frame: { width: 1920, height: 1080 } })
  assert.equal(sideways.ok, true)
  assert.ok(Math.abs(sideways.quadAspect - (419 / 300)) < 0.01)
  assert.ok(Math.abs(sideways.orientationRatio - (300 / 419)) < 0.01)
  assert.equal(sideways.check, null)

  // 2:1 still fails on a real frame, in either orientation.
  const flatOnFrame = cardOn(1080, 1920, 100, 600, 600, 300)
  const flatFrameResult = isContainableQuad(flatOnFrame, { frame: { width: 1080, height: 1920 } })
  assert.equal(flatFrameResult.ok, false)
  assert.equal(flatFrameResult.check, 'aspect')
  assert.ok(Math.abs(flatFrameResult.orientationRatio - 0.5) < 1e-9)
  const wideRegion = cardOn(1080, 1920, 100, 500, 864, 768)
  assert.equal(isContainableQuad(wideRegion, { frame: { width: 1080, height: 1920 } }).ok, false)

  // Normalised-only judgement is not a substitute for the frame: the same card
  // that passes on its landscape frame falls outside the band without it.
  assert.equal(
    isContainableQuad(landscapeFrameCard, { frame: { width: 1920, height: 1080 } }).ok,
    true,
  )
  assert.equal(isContainableQuad(landscapeFrameCard).ok, false)
}

// Automatic capture requires recent detector corroboration of the geometry.
{
  assert.equal(
    isCorroborated({ lastConfirmTs: 1000, now: 1500, quadAgreement: 0.02 }),
    true,
  )
  assert.equal(
    isCorroborated({ lastConfirmTs: 1000, now: 4000, quadAgreement: 0.02 }),
    false,
  )
  assert.equal(
    isCorroborated({ lastConfirmTs: null, now: 1000, quadAgreement: 0 }),
    false,
  )
  assert.equal(
    isCorroborated({ lastConfirmTs: 1000, now: 1200, quadAgreement: 0.15 }),
    true,
  )
  assert.equal(
    isCorroborated({ lastConfirmTs: 1000, now: 1200, quadAgreement: 0.35 }),
    false,
  )
  assert.equal(
    isCorroborated({ lastConfirmTs: 1000, now: 1200, quadAgreement: null }),
    false,
  )
}

// A card whose corners sit within a patch radius of the frame edge still seeds
// and tracks: the patch is matched just inside the frame and the corner rides
// along at its offset (2026-12-02 webcam: a detected corner 3 px from the
// bottom of a 480x253 frame never seeded the tracker, so the card was never
// captured).
{
  // Near the left and bottom edges, like the webcam card (bottom-left corner
  // 2 px from the bottom).
  const edge = [[3, 40], [120, 36], [128, 156], [1, 158]]
  const edgeNormalized = edge.map(([x, y]) => [x / width, y / height])
  const tracker = createTracker()
  tracker.setReference(base, width, height, edgeNormalized)
  const still = tracker.track(base, width, height)
  assert.ok(still, 'corners at the frame edge seed the tracker')
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(still[i][0] * width - edge[i][0]) < 0.51 && Math.abs(still[i][1] * height - edge[i][1]) < 0.51,
      `edge corner ${i} stays put on a still frame`)
  }
  // The card slides along the bottom edge: the corners follow by the same shift.
  const moved = tracker.track(shiftedFrame(2, 0), width, height)
  assert.ok(moved, 'edge corners follow a small shift')
  for (let i = 0; i < 4; i += 1) {
    assert.ok(Math.abs(moved[i][0] * width - (edge[i][0] + 2)) < 0.51 && Math.abs(moved[i][1] * height - edge[i][1]) < 0.51,
      `edge corner ${i} moves with the scene`)
  }
}

console.log('corner tracker sanity check passed')
