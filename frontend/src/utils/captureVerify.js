// Frozen-frame verification for automatic capture.
//
// The presence lease this replaces was unsatisfiable on the target phone: a
// model confirmation had to stay under 800 ms while the detector produced a
// usable result only every ~1198 ms (p90 1364). Holds died at 315-478 ms with
// `model-confirm-expired` and nothing ever staged. The rule, not the collector,
// was wrong.
//
// So presence is no longer leased from the last model result. A usable
// detection *admits* a candidate region (SEARCH -> HOLD) and promises nothing
// about the future. The hold measures stability only. When it completes, the
// acquisition frame is frozen and the detector is asked about *that exact
// frame* (VERIFY). Only a usable card that agrees with the intended region may
// stage (STAGE), and it stages from the frozen pixels.
//
// This module is pure on purpose: every decision takes an explicit `now`, frame
// id and generation, so the whole protocol can be replayed against a virtual
// clock. LiveScanCapture.jsx owns the camera, the worker and the timers; it calls
// these functions and never re-implements the rule.
//
//   SEARCH -> HOLD -> VERIFY FROZEN FRAME -> STAGE
//                                    \-> REFUSE / retry
//
// There is deliberately no model-age TTL anywhere below. A verification
// timeout abandons the run; it is never permission to stage.

// How long one frozen-frame verification may run before it is abandoned. The
// worker serialises inference, so this covers a queued live detection plus the
// verification itself; a result that arrives after it is not evidence.
export const VERIFY_TIMEOUT_MS = 3000

// How much of the intended *padded* region the verified card must cover.
//
// The intended region is the same 12 % padded box the crop uses, so a correct
// card covers roughly 1 / (1.24^2) ~= 0.65 of it when axis-aligned and less
// under perspective. A neighbour card touching that box overlaps only its pad
// (~0.05). 0.40 sits well clear of both: it refuses a different region while
// tolerating ordinary hand-held perspective.
export const VERIFY_TARGET_IOU_MIN = 0.4

// Two detections whose quads overlap at least this much are the same target
// reported twice (the detector's own duplicate box), not two cards.
export const VERIFY_SAME_TARGET_IOU = 0.8

// The intended quad covers only part of a card when the detector on the frozen
// frame finds a card at least this much larger that still agrees with the
// region. On 2026-12-02 a live detection put its corners around the left half
// of a Tyrantrum (aspect 0.56, a whole card is about 0.72); the frozen frame's
// detection was 1.79x its area, the IoU against the padded region still 0.53,
// and the half card was staged. Of 73 verified captures, the three that were
// partial or malformed measured 1.79, 2.39 and 2.78; all others but one (1.62)
// were at most 1.32.
export const VERIFY_PARTIAL_AREA_RATIO = 1.5

// The padded region uses the same fraction as CAPTURE_BOX_PAD_FRACTION in
// LiveScanCapture.jsx. It is repeated here so this module has no UI import; the
// agreement is asserted by scripts/check-capture-verify.mjs.
export const VERIFY_PAD_FRACTION = 0.12

function validQuad(quad) {
  return Array.isArray(quad)
    && quad.length === 4
    && quad.every(point => Array.isArray(point)
      && Number.isFinite(point[0])
      && Number.isFinite(point[1]))
}

function signedArea(polygon) {
  let sum = 0
  for (let i = 0; i < polygon.length; i += 1) {
    const [x1, y1] = polygon[i]
    const [x2, y2] = polygon[(i + 1) % polygon.length]
    sum += x1 * y2 - x2 * y1
  }
  return sum / 2
}

function ensureCounterClockwise(polygon) {
  return signedArea(polygon) < 0 ? [...polygon].reverse() : polygon
}

// Sutherland-Hodgman clip of a convex subject against a convex CCW clip edge.
// Both inputs here are quads, so this is exact for the IoU we need.
function clipPolygon(subject, clip) {
  let output = subject
  for (let i = 0; i < clip.length; i += 1) {
    const a = clip[i]
    const b = clip[(i + 1) % clip.length]
    const input = output
    output = []
    if (input.length === 0) break
    const side = point => (b[0] - a[0]) * (point[1] - a[1])
      - (b[1] - a[1]) * (point[0] - a[0])
    const intersect = (p, q) => {
      const a1 = b[1] - a[1]
      const b1 = a[0] - b[0]
      const c1 = a1 * a[0] + b1 * a[1]
      const a2 = q[1] - p[1]
      const b2 = p[0] - q[0]
      const c2 = a2 * p[0] + b2 * p[1]
      const det = a1 * b2 - a2 * b1
      if (Math.abs(det) < 1e-12) return p
      return [(b2 * c1 - b1 * c2) / det, (a1 * c2 - a2 * c1) / det]
    }
    for (let j = 0; j < input.length; j += 1) {
      const current = input[j]
      const previous = input[(j + input.length - 1) % input.length]
      const currentInside = side(current) >= 0
      const previousInside = side(previous) >= 0
      if (currentInside) {
        if (!previousInside) output.push(intersect(previous, current))
        output.push(current)
      } else if (previousInside) {
        output.push(intersect(previous, current))
      }
    }
  }
  return output
}

/**
 * Intersection over union of two convex quads, in frame fractions.
 * Returns null when either quad is malformed or the union is degenerate.
 */
export function quadIou(a, b) {
  if (!validQuad(a) || !validQuad(b)) return null
  const subject = ensureCounterClockwise(a)
  const clip = ensureCounterClockwise(b)
  const intersection = clipPolygon(subject, clip)
  const rawIntersection = intersection.length >= 3
    ? Math.abs(signedArea(intersection))
    : 0
  // Clamp floating-point dust so a disjoint quad reports exactly zero.
  const intersectionArea = rawIntersection < 1e-12 ? 0 : rawIntersection
  const union = Math.abs(signedArea(subject)) + Math.abs(signedArea(clip)) - intersectionArea
  if (!(union > 0)) return null
  return intersectionArea / union
}

/** Area of a convex quad, in frame fractions; null when malformed. */
export function quadArea(quad) {
  if (!validQuad(quad)) return null
  return Math.abs(signedArea(quad))
}

/**
 * Is the intended quad only part of the card the frozen frame shows? True when
 * the agreeing verified card is at least `ratio` times its area.
 */
export function partialTargetDecision({
  intendedCorners = null,
  verifiedTarget = null,
  ratio = VERIFY_PARTIAL_AREA_RATIO,
} = {}) {
  const intended = quadArea(intendedCorners)
  const verified = quadArea(verifiedTarget)
  if (!(intended > 0) || verified == null) return { partial: false, areaRatio: null }
  const areaRatio = verified / intended
  return { partial: areaRatio >= ratio, areaRatio }
}

/**
 * The intended region the user framed, as the padded box the crop is drawn
 * from, in frame fractions. Clamped to the frame exactly like planCaptureCrop.
 */
export function paddedRegionQuad(corners, padFraction = VERIFY_PAD_FRACTION) {
  if (!validQuad(corners)) return null
  const xs = corners.map(point => point[0])
  const ys = corners.map(point => point[1])
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const padX = (maxX - minX) * padFraction
  const padY = (maxY - minY) * padFraction
  const x0 = Math.max(0, minX - padX)
  const x1 = Math.min(1, maxX + padX)
  const y0 = Math.max(0, minY - padY)
  const y1 = Math.min(1, maxY + padY)
  return [[x0, y0], [x1, y0], [x1, y1], [x0, y1]]
}

/**
 * Does the verified card describe the intended region?
 *
 * `verifiedQuads` is every usable detection on the frozen frame (the current
 * worker returns one; the contract is an array so a future multi-box result is
 * judged honestly). `intendedCorners` is the region the hold was for, or
 * `intendedRegion` its already-padded quad.
 *
 * Agreement is an IoU threshold, not a "some card is present" check: a
 * neighbour card must not satisfy the intended card's capture. Two distinct
 * detections that both pass the threshold are ambiguous and refuse, because
 * the frozen frame cannot say which one the user meant.
 *
 * Returns `{ agree, reason, iou, competingIou, target }` with reasons `ok`,
 * `no-intended-region`, `no-verified-target`, `target-disagreement` and
 * `ambiguous-target`. `iou` is the best measured overlap, always recorded.
 */
export function targetAgreementDecision({
  verifiedQuads = [],
  intendedCorners = null,
  intendedRegion = null,
  minIou = VERIFY_TARGET_IOU_MIN,
  sameTargetIou = VERIFY_SAME_TARGET_IOU,
} = {}) {
  const region = validQuad(intendedRegion)
    ? intendedRegion
    : (validQuad(intendedCorners) ? paddedRegionQuad(intendedCorners) : null)
  if (!region) return { agree: false, reason: 'no-intended-region', iou: null }

  const quads = (Array.isArray(verifiedQuads) ? verifiedQuads : []).filter(validQuad)
  if (quads.length === 0) return { agree: false, reason: 'no-verified-target', iou: null }

  const scored = quads
    .map(quad => ({ quad, iou: quadIou(quad, region) }))
    .filter(entry => entry.iou != null)
    .sort((left, right) => right.iou - left.iou)
  if (scored.length === 0) return { agree: false, reason: 'no-verified-target', iou: null }

  const best = scored[0]
  if (best.iou < minIou) {
    return {
      agree: false,
      reason: 'target-disagreement',
      iou: best.iou,
      competingIou: null,
      target: null,
    }
  }

  // Deduplicate the same target reported twice before looking for a rival.
  const rivals = scored
    .slice(1)
    .filter(entry => quadIou(entry.quad, best.quad) < sameTargetIou)
  const plausibleRival = rivals.find(entry => entry.iou >= minIou)
  if (plausibleRival) {
    return {
      agree: false,
      reason: 'ambiguous-target',
      iou: best.iou,
      competingIou: plausibleRival.iou,
      target: null,
    }
  }

  return { agree: true, reason: 'ok', iou: best.iou, competingIou: null, target: best.quad }
}

/**
 * The only place that decides whether a frozen verification may stage.
 *
 *   stage = stableCandidate
 *        && usableCardOnFrozenFrame
 *        && targetRegionAgrees
 *        && !partialTarget
 *        && verificationFrameId == acquisitionFrameId
 *        && generationStillValid
 *        && !alreadyStaged
 *
 * Each clause is a different layer's fact:
 *   stableCandidate          the hold completed on stable tracking;
 *   usableCardOnFrozenFrame  the detector found a usable card on the frozen
 *                            pixels (never on a newer live frame);
 *   targetRegionAgrees       that card is the intended region (IoU), not a
 *                            neighbour and not an ambiguous pair;
 *   !partialTarget           the intended quad is not just part of that card
 *                            (it would crop half a card);
 *   frame ids equal          the result describes the frame that was frozen;
 *   generationStillValid     no camera restart, Next card, cancel, session or
 *                            presentation change happened since the freeze;
 *   !alreadyStaged           this presentation has not staged already.
 *
 * There is no model-age TTL in this function, and none may be added: presence
 * is the frozen frame's own evidence. A timeout abandons verification; it never
 * becomes permission. `reason` names the first failing clause, in rule order,
 * so the event stream explains the refusal.
 */
export function stageAcceptance({
  stableCandidate = false,
  usableCardOnFrozenFrame = false,
  targetRegionAgrees = false,
  partialTarget = false,
  verificationFrameId = null,
  acquisitionFrameId = null,
  generationStillValid = false,
  alreadyStaged = false,
  iou = null,
} = {}) {
  if (!stableCandidate) return { stage: false, reason: 'hold-incomplete', iou }
  if (!usableCardOnFrozenFrame) return { stage: false, reason: 'no-usable-card', iou }
  if (!targetRegionAgrees) return { stage: false, reason: 'target-disagreement', iou }
  if (partialTarget) return { stage: false, reason: 'partial-card', iou }
  if (verificationFrameId == null
    || acquisitionFrameId == null
    || verificationFrameId !== acquisitionFrameId) {
    return { stage: false, reason: 'frame-mismatch', iou }
  }
  if (!generationStillValid) return { stage: false, reason: 'generation-invalid', iou }
  if (alreadyStaged) return { stage: false, reason: 'already-staged', iou }
  return { stage: true, reason: 'ok', iou }
}

/**
 * Has one verification run outlived its timeout?
 *
 * A timeout is an abandonment, never a result: callers must not stage on it.
 * Returns `{ expired, reason, waitedMs }`.
 */
export function verificationTimeoutDecision({
  startedAt = null,
  now = 0,
  timeoutMs = VERIFY_TIMEOUT_MS,
} = {}) {
  if (startedAt == null || !Number.isFinite(startedAt)) {
    return { expired: false, reason: 'no-start', waitedMs: null }
  }
  const waitedMs = Math.max(0, now - startedAt)
  if (waitedMs >= timeoutMs) {
    return { expired: true, reason: 'timeout', waitedMs }
  }
  return { expired: false, reason: 'waiting', waitedMs }
}

/**
 * Is a pending run still allowed to touch the current presentation?
 *
 * The page keeps the generation (presentation token) and the session token
 * separate: a camera restart or a detector stop/start is a new session, while
 * a capture/re-arm/Next card is a new presentation. Both invalidate a pending
 * run. A run from an old generation must be discarded, never staged.
 */
export function generationDecision({
  runGeneration = null,
  currentGeneration = null,
  runSession = null,
  currentSession = null,
} = {}) {
  if (runGeneration == null || currentGeneration == null) {
    return { valid: false, reason: 'no-generation' }
  }
  if (runGeneration !== currentGeneration) {
    return { valid: false, reason: 'presentation-changed' }
  }
  if (runSession != null && currentSession != null && runSession !== currentSession) {
    return { valid: false, reason: 'session-changed' }
  }
  return { valid: true, reason: 'ok' }
}

/**
 * A tiny pure ledger for "one stage per presentation". The page's presentation
 * token already changes on disarm, so this is a second, explicit guard: a hold
 * that completes twice cannot stage twice even before the disarm lands.
 */
export function createStageLedger() {
  return { staged: new Set() }
}

export function alreadyStaged(ledger, generation) {
  return Boolean(ledger && generation != null && ledger.staged.has(generation))
}

export function markStaged(ledger, generation) {
  if (ledger && generation != null) ledger.staged.add(generation)
  return ledger
}

/**
 * Reduce one verification run's outcome to the stage decision and the event
 * payload the page records. This keeps the async page and the virtual-clock
 * test on exactly the same rule.
 *
 * `run` is the frozen run: `{ generation, session, frameId, acquisitionFrameId,
 * intendedCorners, startedAt, stableCandidate }`. `result` is the detector's
 * answer (or null for a timeout). `alreadyStagedForGeneration` comes from the
 * caller's ledger. Returns `{ stage, reason, iou, agreement, acceptance,
 * generation }`.
 */
export function settleVerification({
  run,
  result = null,
  now = 0,
  currentGeneration = null,
  currentSession = null,
  alreadyStagedForGeneration = false,
  timeoutMs = VERIFY_TIMEOUT_MS,
} = {}) {
  if (!run) return { stage: false, reason: 'no-run', iou: null, agreement: null }

  if (result != null) {
    // The deadline must be enforced when the RESULT arrives, not only when the
    // timer fires: the page clears its timer before settling a result, so a
    // late answer could otherwise be accepted even though the run was overdue.
    const overdue = verificationTimeoutDecision({
      startedAt: run.startedAt,
      now,
      timeoutMs,
    })
    if (overdue.expired) {
      return {
        stage: false,
        reason: 'timeout',
        iou: null,
        agreement: null,
        generation: run.generation ?? null,
      }
    }
  }

  if (result == null) {
    const timeout = verificationTimeoutDecision({
      startedAt: run.startedAt,
      now,
      timeoutMs,
    })
    return {
      stage: false,
      reason: timeout.expired ? 'timeout' : 'waiting',
      iou: null,
      agreement: null,
    }
  }

  const usable = Boolean(result.usable)
  const agreement = targetAgreementDecision({
    verifiedQuads: usable ? (result.verifiedQuads || [result.corners]) : [],
    intendedCorners: run.intendedCorners,
    intendedRegion: run.intendedRegion,
  })
  const generation = generationDecision({
    runGeneration: run.generation,
    currentGeneration,
    runSession: run.session,
    currentSession,
  })
  const partial = agreement.agree
    ? partialTargetDecision({ intendedCorners: run.intendedCorners, verifiedTarget: agreement.target })
    : { partial: false, areaRatio: null }
  const acceptance = stageAcceptance({
    stableCandidate: run.stableCandidate !== false,
    usableCardOnFrozenFrame: usable,
    targetRegionAgrees: agreement.agree,
    partialTarget: partial.partial,
    verificationFrameId: run.frameId,
    acquisitionFrameId: run.acquisitionFrameId,
    generationStillValid: generation.valid,
    alreadyStaged: alreadyStagedForGeneration,
    iou: agreement.iou,
  })
  return {
    stage: acceptance.stage,
    reason: acceptance.reason,
    iou: agreement.iou,
    areaRatio: partial.areaRatio,
    agreement,
    acceptance,
    generation,
  }
}
