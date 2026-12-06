import {
  CAPTURE_CORROBORATE_MAX_AGREE,
  CAPTURE_QUAD_MAX_AGE_MS,
  cornerAgreement,
} from './cornerTracker.js'

// Auto-capture hold stability.
//
// Positional drift is not a problem for this capture path: capture binds the
// geometry to the frame it describes (the retained detector frame for a model
// fire, or a live frame at most one camera interval newer for a tracker fire),
// so a card that has crept a few percent is still the card, shifted, and the
// crop follows it. What does harm the image is motion blur, which is a function
// of speed, not cumulative distance. So judge a single tracked step: only
// genuinely fast movement (and a huge pan) resets the hold. A model result
// deliberately moves the quad to the detector's frame, so it keeps the clock
// and never counts as movement — but the pan guard is judged before that
// exemption, against the last quad of the same source, so a source handoff
// re-baselines the distance instead of charging the detector/tracker offset to
// the user.

// Fast tracked movement between two observations, as a speed (frame widths per
// second). A per-observation threshold means nothing when observations arrive
// 122 ms apart instead of 33 ms, so normalise by the tracked interval.
export const AUTO_STEP_SPEED = 0.75
// Cap the interval used for that comparison so a stalled loop cannot turn one
// small correction into an instant restart.
export const AUTO_STEP_DT_MAX_MS = 250
// Never ask for less than this in one step: below it we are measuring tracker
// noise, not movement, and a 144 Hz display would ask for exactly that.
export const AUTO_STEP_FLOOR = 0.012
// One over-limit step is not movement. The limit sits just above the tracker's
// own noise, so a handful of ordinary handheld frames cross it: measured on a
// real phone, single 1.3–1.8 % steps at ~20 ms against a 1.5 % limit restarted
// a 400 ms hold far more often than a hand actually moved. Genuine movement
// persists across consecutive observations and single-frame noise does not, so
// a strike only counts when the next observation strikes again. A strike that
// is not confirmed must leave the clock alone.
export const AUTO_STEP_STRIKES = 2
// Cumulative anchor displacement allowed during one hold, as a frame fraction.
//
// This was 0.25 (a quarter of the frame), which never enforced "hold still" in
// absolute terms: a card slid slowly by 20 % of the frame during a 400 ms hold
// stayed under the per-step speed limit and under the anchor bound, and was
// staged mid-movement. A webcam run captured exactly that.
//
// 0.06 is 6 % of the frame — about 250 px on a 4096 px-wide capture, roughly a
// tenth of the card's own width — so a hold only completes while the card is
// where the hold started. It is a bounded correction to an observed defect, not
// a calibrated optimum: no run has yet separated real tremor from a deliberate
// slide at this value.
//
// Erring tight is cheap: a restart only opens a new hold (400 ms by default), it
// is never a refusal and never costs the presentation. If a real phone shows
// frequent `total` restarts while the collector holds still, that is a
// measurement to report and judge on its own — not a reason to loosen this
// value silently.
export const AUTO_TOTAL_MOVE = 0.06
// How the hold measures that movement (2026-12-03). Two phone clips, measured
// frame against frame, showed the tracker reporting 6-8 % `total` movement for
// cards that had moved 0.6-2.7 %: every clearly measured restart but one was the
// tracker's own corner jitter, not the collector's hand. The worst-corner
// distance picks the noisiest of four independently tracked corners, so the hold
// now measures the *average* corner movement of a lightly smoothed tracked quad.
// A real slide, turn or tilt moves the corners together and still reads at its
// full size (a pure slide reads exactly as before); wobble of single corners
// averages out. The 6 % bound itself is unchanged.
//
// AUTO_HOLD_SMOOTHING is the weight of each new tracked observation in that
// running quad (an exponential average). 0.35 settles to a still card within a
// few observations (~100-150 ms on the phone) while a slide keeps accumulating,
// so it delays refusing real movement by about that much and never hides it.
// The per-step speed check (motion blur) stays on the raw quads, averaged over
// corners but not smoothed: smoothing would hide exactly the speed it judges.
export const AUTO_HOLD_SMOOTHING = 0.35
// Qualifying observations further apart than this restart the window, so a
// stalled detection loop cannot accumulate credit across a pause.
export const AUTO_STABLE_GAP_MS = 1500

// There is deliberately no model-age TTL here.
//
// Presence used to be leased from the last usable result with an 800 ms expiry,
// and that lease was unsatisfiable on the target phone: a usable detection
// arrived only every ~1198 ms (p90 1364), so holds died at 315-478 ms with
// `model-confirm-expired` and nothing ever staged. A usable detection now only
// *admits* a candidate region; presence is decided by verifying the frozen
// acquisition frame at hold completion (src/utils/captureVerify.js). The hold
// itself measures stability, so a soft result must not reset it merely because
// an older confirmation aged out.

/**
 * Why a soft (unusable) model result may or may not preserve the hold.
 *
 * The hold is tracking stability only. A soft result is a failure to confirm
 * what the tracker is still following, not evidence that the card left, and it
 * must not reset the hold because an older confirmation aged out: that is the
 * unsatisfiable lease this design removes. `confirm` is still passed so the
 * event can report the admission frame's age, but its age never gates.
 *
 * `trackingValid` says a tracked quad is still being produced for this card.
 * Only losing the tracker ends the hold here; presence is established later by
 * verifying the frozen frame at hold completion.
 *
 * Returns `{ keep, reason, confirmAgeMs }` with reasons `soft-model-tracking-valid`
 * and `lost-tracking`. `confirmAgeMs` is null when no source-frame time exists.
 */
export function softModelHoldDecision({
  confirm = null,
  now = 0,
  trackingValid = false,
} = {}) {
  const frameAt = confirm?.frameAt
  const confirmAgeMs = frameAt == null || !Number.isFinite(frameAt)
    ? null
    : Math.max(0, now - frameAt)
  if (!trackingValid) {
    return { keep: false, reason: 'lost-tracking', confirmAgeMs }
  }
  return { keep: true, reason: 'soft-model-tracking-valid', confirmAgeMs }
}

// Fire-time evidence. A hold only says an observation stopped moving; it does
// not say the geometry still describes the card now, and the two sources are
// not equivalent:
//
//   - A tracked quad is sampled from distinct camera exposures tens of times a
//     second, so freshness there really does mean "now" — as long as the age is
//     the age of the *exposure* (see the exposure clock below), never of a
//     callback that re-read the same frozen frame.
//   - A model result is a snapshot of a frame captured before inference ran. It
//     admits a candidate region, but it never fires by itself: the clock owns
//     hold completion, so a slow detector can neither kill nor stage a hold.
//     Presence is decided by verifying the frozen frame (captureVerify.js).
//
// So the clock may only fire on a fresh tracked quad. With no tracked quad at
// all, the admitted region is the candidate and verification decides.
//
// Agreement is measured against the quad the hold's clock started from. The
// tolerance is the existing "same region, drifted a little" one used for
// capture corroboration, not TRACK_AGREE_MAX: that 0.06 keep-threshold is
// documented as refusing legitimate detector/tracker handoffs, which routinely
// disagree by ~7 % of the frame.
export const AUTO_FIRE_AGREE_MAX = CAPTURE_CORROBORATE_MAX_AGREE

/** Clock-driven fire: only a fresh tracked quad may fire. */
export function trackerFireDecision({
  anchorCorners = null,
  trackedCorners = null,
  trackedAgeMs = null,
  stepStrikes = 0,
} = {}) {
  if (!trackedCorners) return { fire: false, reason: 'no-quad' }
  if (trackedAgeMs == null || trackedAgeMs > CAPTURE_QUAD_MAX_AGE_MS) {
    return { fire: false, reason: 'stale-tracked' }
  }
  const agreement = cornerAgreement({ trackedCorners: anchorCorners, modelCorners: trackedCorners })
  if (agreement == null) return { fire: false, reason: 'no-anchor' }
  if (agreement > AUTO_FIRE_AGREE_MAX) {
    return { fire: false, reason: 'anchor-disagreement', agreement }
  }
  // A strike is unresolved movement. A hold keeps its clock through one struck
  // step on purpose, so the clock can reach AUTO_STABLE_MS while the movement
  // that caused the strike has not yet been contradicted. Firing here would
  // capture the very step the hold was still judging: refuse until a quiet
  // tracked observation (a new camera exposure, see autoHoldDecision) clears it.
  if (Number(stepStrikes) > 0) return { fire: false, reason: 'unresolved-strike' }
  return { fire: true, reason: 'ok', agreement }
}

/**
 * The clock-driven automatic-capture gate: may the completed hold begin
 * frozen-frame verification now?
 *
 * A hold only says the observation stopped moving. Under frozen-frame
 * verification that is all it claims: the hold completing does not stage a
 * capture, it freezes the acquisition frame and asks the detector about those
 * exact pixels (see captureVerify.js). So this decision has no presence TTL and
 * no model-age gate — a hold that completed on stable tracking is a stable
 * candidate, and verification is what decides whether a card is really there.
 *
 * Order matters:
 *   1. no guard, no window: nothing to fire;
 *   2. the clock itself;
 *   3. a full tray defers the fire without invalidating it: the presentation is
 *      still owed a capture and fires when there is room;
 *   4. an unresolved strike is movement the hold is still judging;
 *   5. the target region: a fresh tracked quad that agrees with the anchor, or
 *      the hold's admitted region when there is no tracked quad at all. A
 *      stale or disagreeing tracker is still a refusal. Either way the region
 *      is only a candidate; verification on the frozen frame is the evidence.
 *
 * Returns `{ fire, reason, invalidate, heldMs, agreement, targetCorners, source,
 * admissionFrameAgeMs }`. `invalidate` is kept in the shape for the page but is
 * always false: there is no lease left to expire.
 */
export function autoFireDecision({
  disarmed = false,
  anchorTs = null,
  anchorCorners = null,
  now = 0,
  stableMs = 0,
  trayFull = false,
  trackedCorners = null,
  trackedAgeMs = null,
  stepStrikes = 0,
  admissionFrameAgeMs = null,
  // The hold's running (smoothed) tracked quad, when the page has one: movement
  // is judged on it, while the capture still targets the live tracked quad.
  holdCorners = null,
} = {}) {
  if (disarmed) {
    return { fire: false, reason: 'disarmed', invalidate: false, heldMs: null, total: null }
  }
  if (anchorTs == null) {
    return { fire: false, reason: 'no-hold', invalidate: false, heldMs: null, total: null }
  }
  // How far the region has moved since the hold started, as a frame fraction.
  // Recorded on every fire decision so a recording shows how much movement a
  // *passing* hold actually carried; the hold rule already refuses anything over
  // AUTO_TOTAL_MOVE, so this is the measurement behind that refusal. With no
  // tracked quad the admitted region is the anchor itself, so the distance is 0.
  const judged = holdCorners ?? trackedCorners ?? anchorCorners
  const total = anchorCorners ? meanCornerMovement(anchorCorners, judged) : null
  const heldMs = now - anchorTs
  if (heldMs < stableMs) {
    return { fire: false, reason: 'hold-incomplete', invalidate: false, heldMs, total }
  }
  if (trayFull) {
    return { fire: false, reason: 'tray-full', invalidate: false, heldMs, total }
  }
  if (Number(stepStrikes) > 0) {
    return { fire: false, reason: 'unresolved-strike', invalidate: false, heldMs, total }
  }
  // The anchor bound has to be enforced here as well as during observations.
  // Observations stop when the clock completes, and a detector adoption inside
  // the hold re-seeds the observation baseline, so a card that travelled during
  // the hold could otherwise reach this gate with a passing clock: one recorded
  // capture fired at 13.7 % of the frame against a 6 % bound.
  if (total != null && total > AUTO_TOTAL_MOVE) {
    return { fire: false, reason: 'total', invalidate: false, heldMs, total }
  }
  const tracked = trackerFireDecision({
    anchorCorners,
    trackedCorners,
    trackedAgeMs,
    stepStrikes,
  })
  if (tracked.fire) {
    return {
      fire: true,
      reason: 'ok',
      invalidate: false,
      heldMs,
      total,
      agreement: tracked.agreement,
      targetCorners: trackedCorners,
      source: 'tracked',
      admissionFrameAgeMs,
    }
  }
  // A fresh tracker that disagrees, is stale, or still has an unresolved strike
  // is a real refusal: the hold cannot describe the region any more. With no
  // tracked quad at all, the admitted region remains the candidate; verification
  // decides whether the card is still there. (A model result is never the
  // trigger: the clock owns hold completion, so a slow detector cannot fire.)
  if (trackedCorners) {
    return {
      fire: false,
      reason: tracked.reason,
      invalidate: false,
      heldMs,
      total,
      agreement: tracked.agreement,
      admissionFrameAgeMs,
    }
  }
  if (!anchorCorners) {
    return { fire: false, reason: 'no-quad', invalidate: false, heldMs, total: null }
  }
  return {
    fire: true,
    reason: 'ok',
    invalidate: false,
    heldMs,
    total,
    agreement: null,
    targetCorners: anchorCorners,
    source: 'model',
    admissionFrameAgeMs,
  }
}


// ── Camera exposures ─────────────────────────────────────────────────────
//
// The tracker loop runs on animation frames, which is not the camera's clock.
// A stalled sensor keeps delivering the *same* decoded frame, so every callback
// still succeeds against identical pixels: a frozen exposure must not keep
// refreshing how fresh the tracker looks. Freshness therefore follows distinct
// exposures, and the wall-clock of the last distinct exposure is the only
// honest age. `frameTime` is the video's `currentTime`, the identity the capture
// path already uses to bind geometry to pixels.
//
// A delivery without a frame time cannot be identified, so it is treated as new.
// That is a stated limitation, not a guarantee: browsers expose `currentTime`
// for a playing video, and without it a frozen feed cannot be detected here.

export function createExposureClock() {
  return { frameTime: null, at: null }
}

/**
 * Record one tracked delivery against the exposure clock.
 *
 * The clock is untouched by a repeated exposure. Returns `isNew` and the frame
 * time this exposure replaced, which the caller needs for its frame-interval
 * estimate.
 */
export function noteExposure(clock, { frameTime = null, now = 0 } = {}) {
  const previousFrameTime = clock.frameTime ?? null
  if (frameTime != null && frameTime === previousFrameTime) {
    return { isNew: false, previousFrameTime, clock }
  }
  clock.frameTime = frameTime
  clock.at = now
  return { isNew: true, previousFrameTime, clock }
}

/** Age of the last distinct camera exposure, or null when none was seen. */
export function exposureAgeMs(clock, now = 0) {
  if (!clock || clock.at == null) return null
  return now - clock.at
}

// ── Binding geometry to the pixels it describes ───────────────────────────
//
// Freshness alone is not enough. A model result describes the frame that was
// posted before inference ran, so applying its corners to the *current* video
// crops whatever occupies that region now — often an empty table after the card
// was lifted. The frame the model saw is therefore retained with the result's
// sequence number and a model-driven fire may only crop that retained frame.
//
// A tracked quad is camera-rate geometry, but it is still sampled before the
// capture runs. Its pixels may be at most one camera frame newer than the quad;
// an older frame would apply new corners to old pixels, and a frame further
// ahead would apply old corners to new pixels. Both are refused.

export const TRACKER_FRAME_INTERVAL_FALLBACK_MS = 1000 / 60

/**
 * May a model result crop the retained frame?
 *
 * `retainedSeq` is the sequence number of the frame currently retained and
 * `resultSeq` the sequence of the result whose corners are being applied. They
 * must match: a newer detection request releases the previous frame, and
 * cropping a frame the model never saw is exactly the bug this guards.
 */
export function retainedFrameDecision({ retainedSeq = null, resultSeq = null } = {}) {
  if (retainedSeq == null || resultSeq == null) {
    return { ok: false, reason: 'retained-frame-gone' }
  }
  if (retainedSeq !== resultSeq) {
    return { ok: false, reason: 'retained-frame-gone' }
  }
  return { ok: true, reason: 'ok' }
}

/**
 * May tracked corners be applied to the frame just drawn from the video?
 *
 * `geometryFrameTime` and `frameTime` are the video's `currentTime` values (in
 * seconds) for the tracker observation and the capture frame. `frameIntervalMs`
 * is the measured camera frame interval; the fallback assumes one display
 * frame. A frame older than the corners, or more than one interval newer, is
 * refused with a named reason. `ageMs` is the frame-to-geometry age.
 */
export function trackerFrameDecision({
  geometryFrameTime = null,
  frameTime = null,
  frameIntervalMs = null,
} = {}) {
  if (geometryFrameTime == null || frameTime == null) {
    return { ok: false, reason: 'frame-time-unknown', ageMs: null }
  }
  const ageMs = (frameTime - geometryFrameTime) * 1000
  const interval = Number.isFinite(frameIntervalMs) && frameIntervalMs > 0
    ? frameIntervalMs
    : TRACKER_FRAME_INTERVAL_FALLBACK_MS
  // Half a millisecond of tolerance absorbs the float seconds-to-ms round trip.
  if (ageMs < -0.5) {
    return { ok: false, reason: 'frame-older-than-geometry', ageMs, frameIntervalMs: interval }
  }
  if (ageMs > interval + 0.5) {
    return { ok: false, reason: 'frame-ahead-of-geometry', ageMs, frameIntervalMs: interval }
  }
  return { ok: true, reason: 'ok', ageMs, frameIntervalMs: interval }
}

// `captureWithFreshGeometry` returns this instead of a refusal when another
// capture already owns the camera. A manual tap must treat it as "not mine",
// never as a failed attempt: staging the full-frame fallback while an automatic
// capture is still encoding would add a second item for the same presentation.
export const CAPTURE_BUSY = 'busy'

/** What a manual tap should do after `captureWithFreshGeometry` resolves. */
export function manualCaptureDisposition(result) {
  if (result === CAPTURE_BUSY) return 'ignore'
  return result === true ? 'staged' : 'fallback'
}

/**
 * The hold's anchor, carried across a tracker handoff (2026-12-03).
 *
 * When the detector re-anchors the tracker mid-hold, the adopted quad sits in
 * the detector's frame, ~8-16 % from where the old tracker had drifted to. The
 * observation rule above already exempts that handoff, but the hold's anchor
 * stayed in the old tracker's frame, so the fire gate measured the correction
 * itself as `total` movement and threw away a completed hold: 6 of 17 `total`
 * restarts in a 43 s phone session, each a full 400 ms hold lost. Shift the
 * anchor by the same per-corner correction, so `total` keeps measuring only what
 * the card did. With either quad missing the anchor is returned unchanged.
 */
export function rebaseHoldAnchor(anchorCorners, fromCorners, toCorners) {
  const quad = value => Array.isArray(value) && value.length === 4
  if (!quad(anchorCorners) || !quad(fromCorners) || !quad(toCorners)) return anchorCorners
  return anchorCorners.map(([x, y], i) => [x + toCorners[i][0] - fromCorners[i][0], y + toCorners[i][1] - fromCorners[i][1]])
}

/** Average per-corner displacement between two quads, in frame fractions. */
export function meanCornerMovement(a, b) {
  let sum = 0
  for (let i = 0; i < 4; i += 1) sum += Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1])
  return sum / 4
}

/** One step of the hold's running quad: `weight` of the new observation. */
export function smoothHoldQuad(previous, corners, weight = AUTO_HOLD_SMOOTHING) {
  if (!Array.isArray(previous) || previous.length !== 4) return corners
  return previous.map(([x, y], i) => [x + weight * (corners[i][0] - x), y + weight * (corners[i][1] - y)])
}

// Largest per-corner displacement between two quads, in frame fractions.
export function maxCornerMovement(a, b) {
  let movement = 0
  for (let i = 0; i < 4; i += 1) {
    movement = Math.max(movement, Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]))
  }
  return movement
}

/**
 * Decide what one observation means for the current hold window.
 *
 * `anchorCorners` is the quad the window's clock started from, `lastCorners`
 * the previous observation and `corners` this one. `source` is `tracked` or
 * `model`, as is `lastSource`. `stepStrikes` is how many counted strikes the
 * run already holds; the caller carries it from one call to the next, together
 * with `strikeFrameKey`, the camera exposure that produced the last counted
 * strike. `frameKey` identifies this observation's camera exposure (the video
 * frame time, not the animation callback) and `lastFrameKey` the previous one.
 * Coordinates are frame fractions. Returns:
 *   { action: 'start' }                            no window open yet
 *   { action: 'restart', reason, step, total }     fast motion or a large pan
 *   { action: 'repeat' }                           the same exposure, again
 *   { action: 'keep', step, total, strikes }       the window survives
 *
 * `strikes` and `strikeFrameKey` must be persisted by the caller and passed
 * back. A first over-limit step keeps the window (and its clock) and only
 * raises the count; the second *distinct-exposure* one restarts it.
 *
 * Three rules keep that count meaningful:
 *
 *   - A strike is counted only when the camera delivered a different exposure
 *     than the one that produced the previous counted strike. The tracker loop
 *     runs on animation frames, which are faster than the camera, so the same
 *     pixels are re-read several times per exposure; re-reading them cannot
 *     confirm anything, however many callbacks it costs.
 *   - Only a quiet tracked observation on a new exposure clears the run. A
 *     model result and the tracked quad adopted after a detector handoff are
 *     movement-exempt by design, and exempt movement neither confirms nor
 *     clears movement that was already seen.
 *   - The same exposure arriving again is `repeat`: it is not an observation,
 *     so the caller must not advance its clock or the strike run.
 *
 * The cumulative-pan guard is the one rule that is judged before those
 * exemptions: a model result or an adopted handoff quad can genuinely be far
 * from where the card was, and the comment above each exemption says so only
 * about the *step*. `panBaseline` carries one quad per source —
 * `{ tracked, model }` — and the caller persists the returned one. Distance is
 * measured only inside a source's own coordinate frame, because that is the
 * only comparison a detector/tracker handoff cannot corrupt: the systematic
 * offset between the two (~5-7 %, up to the capture path's 20 % "same region"
 * tolerance) is not movement the user made. A source's first observation seeds
 * its baseline; observations of the same source stay anchored to it, so a slow
 * pan accumulates even across model results and quiet frames. A handoff that
 * arrives at the extreme end of the tolerance can consume most of the pan
 * allowance in that one measurement; that errs towards restarting the hold,
 * which costs a new hold and never a wrongly cropped capture.
 *
 * Restart reasons: `gap` (stalled loop), `step` (confirmed fast tracked
 * movement), `total` (cumulative pan).
 */
export function autoHoldDecision({
  anchorCorners,
  lastCorners,
  corners,
  now,
  lastQualifyingTs,
  source = 'tracked',
  lastSource = 'tracked',
  stepStrikes = 0,
  frameKey = null,
  lastFrameKey = null,
  strikeFrameKey = null,
  panBaseline = null,
  smoothedCorners = null,
}) {
  const counted = Math.max(0, Number(stepStrikes) || 0)
  // The running tracked quad for a fresh window or source; a model observation
  // carries none (the next tracked one adopts its frame and starts afresh).
  const seededSmoothed = source === 'tracked' ? corners : null
  const seededBaseline = {
    tracked: source === 'tracked' ? corners : null,
    model: source === 'model' ? corners : null,
  }
  if (!anchorCorners) {
    return {
      action: 'start',
      strikes: 0,
      frameKey,
      strikeFrameKey: null,
      panBaseline: seededBaseline,
      smoothedCorners: seededSmoothed,
    }
  }

  // The camera has not produced a new frame since the last observation, so this
  // is the same picture again: no new evidence about speed, and nothing to add
  // to the clock. Only a tracked exposure carries an identity here; a model
  // result's geometry comes from the frame it describes, not from this one.
  if (
    source === 'tracked'
    && frameKey != null
    && lastFrameKey != null
    && frameKey === lastFrameKey
  ) {
    return {
      action: 'repeat',
      step: 0,
      total: 0,
      strikes: counted,
      strikeFrameKey,
      frameKey,
      panBaseline: panBaseline ?? seededBaseline,
      smoothedCorners,
    }
  }

  const gap = lastQualifyingTs == null ? Infinity : now - lastQualifyingTs
  if (gap > AUTO_STABLE_GAP_MS) {
    return {
      action: 'restart',
      reason: 'gap',
      strikes: 0,
      frameKey,
      strikeFrameKey: null,
      panBaseline: seededBaseline,
      smoothedCorners: seededSmoothed,
    }
  }

  // Cumulative displacement, judged before the exemptions below. It is measured
  // only against the last quad of the *same* source: the detector and the
  // tracker disagree by a systematic offset, so a cross-source distance is not
  // movement the user made. The detector's frame is stable for the whole
  // session, so its baseline survives tracker runs; a tracked observation after
  // a model result is the tracker adopting the detector's frame (see the
  // exemption below), so the tracked frame re-seeds there rather than charging
  // the offset. A source's first observation seeds its baseline, and later ones
  // stay anchored to it, so a slow pan accumulates.
  const sourceKey = source === 'model' ? 'model' : 'tracked'
  // A caller that carries no baseline at all (a pure decision, or the first
  // observation of a window) measures tracked distance from the window's
  // anchor, which is that same tracked quad.
  const baselines = panBaseline && typeof panBaseline === 'object'
    ? { tracked: panBaseline.tracked ?? null, model: panBaseline.model ?? null }
    : { tracked: anchorCorners, model: null }
  const adopting = sourceKey === 'tracked' && lastSource === 'model'
  const panFrom = adopting ? null : (baselines[sourceKey] ?? null)
  // Tracked movement is judged on the running quad (see AUTO_HOLD_SMOOTHING); a
  // model result is judged as it is, in the detector's own frame.
  const nextSmoothed = sourceKey === 'tracked'
    ? (adopting || !smoothedCorners ? corners : smoothHoldQuad(smoothedCorners, corners))
    : null
  const judged = nextSmoothed ?? corners
  const total = panFrom ? meanCornerMovement(panFrom, judged) : 0
  // The old worst-corner measure on the raw quad, recorded beside it so a
  // recording shows what the smoothing removed.
  const rawTotal = panFrom ? maxCornerMovement(panFrom, corners) : 0
  const nextPanBaseline = panFrom
    ? { ...baselines, [sourceKey]: panFrom }
    : { ...baselines, [sourceKey]: corners }
  const step = lastCorners ? meanCornerMovement(lastCorners, corners) : 0
  if (total > AUTO_TOTAL_MOVE) {
    return {
      action: 'restart',
      reason: 'total',
      step,
      total,
      rawTotal,
      strikes: counted,
      frameKey,
      strikeFrameKey: null,
      panBaseline: seededBaseline,
      smoothedCorners: seededSmoothed,
    }
  }

  // A model result re-anchors the coordinate frame on purpose. Keep the hold
  // clock and do not judge its step as user movement. Its own step is exempt,
  // so it can neither add a strike nor clear one: a detector frame arriving in
  // the middle of a movement does not disprove the movement. Its pan was judged
  // above, in the detector's own frame.
  if (source === 'model') {
    return {
      action: 'keep',
      step: 0,
      total,
      rawTotal,
      strikes: counted,
      strikeFrameKey,
      frameKey,
      panBaseline: nextPanBaseline,
      smoothedCorners: null,
    }
  }

  // The first tracked quad after a model re-anchor differs from that anchor by
  // the systematic detector-versus-tracker disagreement (~5-7 %), which is not
  // movement. Adopt it as the new baseline instead of charging it to the user.
  // That step is not measured, so it is not a quiet observation either: it
  // leaves the strike run exactly as it found it, but a later measured step on
  // a new exposure may still confirm it.
  if (lastSource === 'model') {
    return {
      action: 'keep',
      step: 0,
      total,
      rawTotal,
      strikes: counted,
      strikeFrameKey,
      frameKey,
      panBaseline: nextPanBaseline,
      smoothedCorners: nextSmoothed,
    }
  }

  const dtMs = Math.min(
    AUTO_STEP_DT_MAX_MS,
    Math.max(0, lastQualifyingTs == null ? 0 : now - lastQualifyingTs),
  )
  // A pure speed limit breaks on a fast display: at 144 Hz it asks for 0.5 % per
  // frame, below the tracker's own noise, and every jitter becomes a restart. The
  // floor keeps the limit above the noise while speed still governs slow frames.
  const stepLimit = Math.max(AUTO_STEP_FLOOR, AUTO_STEP_SPEED * (dtMs / 1000))
  const overLimit = dtMs > 0 && step > stepLimit
  // The same exposure cannot confirm a strike it already produced. An exposure
  // that cannot be identified (no frame time) is counted, which is the old
  // behaviour: refusing a fire is the safe direction, trusting it is not.
  const sameExposure = overLimit
    && strikeFrameKey != null
    && frameKey != null
    && frameKey === strikeFrameKey
  const strikes = !overLimit ? 0 : (sameExposure ? counted : counted + 1)
  const nextStrikeFrameKey = !overLimit
    ? null
    : (sameExposure ? strikeFrameKey : frameKey)
  if (strikes >= AUTO_STEP_STRIKES) {
    return {
      action: 'restart',
      reason: 'step',
      step,
      total,
      rawTotal,
      strikes,
      frameKey,
      strikeFrameKey: null,
      panBaseline: seededBaseline,
      smoothedCorners: seededSmoothed,
    }
  }
  // Not confirmed yet: the clock and the anchor stay exactly where they are.
  return {
    action: 'keep',
    step,
    total,
    rawTotal,
    strikes,
    strikeFrameKey: nextStrikeFrameKey,
    frameKey,
    panBaseline: nextPanBaseline,
    smoothedCorners: nextSmoothed,
  }
}

// ── The hold ──────────────────────────────────────────────────────────────
//
// The stability hold is 400 ms. A 700 ms trial arm ("Hands clear — hold
// still") was selectable until 2026-12-02 and was used in 3 of 32 sessions; the
// recordings still name the arm, so `holdArm` stays.
export const DEFAULT_HOLD_DURATION_MS = 400

/** The arm a duration belongs to, as the recordings name it. */
export function holdArm(value) {
  return Number(value) === DEFAULT_HOLD_DURATION_MS ? 'current-400' : `other-${Number(value)}`
}

// ── After a capture ───────────────────────────────────────────────────────
//
// Auto-capture stages one capture per physical presentation, then latches. Since
// 2026-12-02 one path releases the latch, whichever comes first: Next card, card
// motion (cardMotion.js: the captured card has left, or a different card is
// detected elsewhere) or live identity naming a new card (cardIdentity.js). See
// motionAdvanceDecision and identityAdvanceDecision in captureHandoff.js.
//
// Gone with the advance modes: the fixed-camera absence rule and its
// camera-motion pause, the stricter sustained non-detection measurement, and
// appearance-based re-arm (a padded-box signature cannot tell a slid card from a
// replaced one, so it was never enabled).
export const TRACKING_ADVANCE_NOTICE_COPY = 'Move on to the next card.'
