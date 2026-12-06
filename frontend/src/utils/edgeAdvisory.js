// The edge advisory: a card that is inside the frame but close to the border.
//
// `CAPTURE_EDGE_MIN` (0.015, in LiveScanCapture.jsx) is the hard gate: below it the
// card's border is already at or past the frame edge, so the capture is refused.
// Between that gate and `CAPTURE_EDGE_ADVISORY` (0.08) the capture is allowed
// and the crop is at real risk of cutting the border — and the page used to say
// nothing at all. In the 2026-12-01 fixed-camera session the collector staged
// ten cards with margins 0.0914, 0.1279, 0.1201, 0.2427, 0.1227, 0.0914, 0.0679,
// 0.1986, 0.2245, 0.201 and reported exactly one card "too close to the frame
// edge" with no warning. The lowest margin they were happy with was 0.0914; the
// card they meant is the 0.0679 one. 0.08 sits between those two observations,
// so it flags the card they noticed and leaves every card they accepted alone.
//
// Nothing here refuses, disarms, delays or otherwise changes a capture. This
// module owns the band, the copy and the recording throttle; the page decides
// when to look, and the overlay's existing pill says what it sees.
//
// Pure and DOM-free: scripts/check-edge-advisory.mjs drives it without a camera.

// The pill while a card is being held in the band. It is an instruction, not a
// refusal: the capture still proceeds, and the pill is the same one the refusal
// causes use.
export const EDGE_ADVISORY_COPY = 'Card is close to the edge — move it in'

// The one note a staged capture in the band leaves behind. It names the risk
// (a cut border) and the remedy (a retake), and it is set once per capture.
export const EDGE_ADVISORY_CAPTURED_COPY = 'Captured close to the frame edge — retake if the border is cut.'

// How often the live `edge-advisory` event may be recorded. Detection runs at
// roughly 1 fps here, so a card held in the band for ten seconds reports a
// handful of samples instead of one per frame. The captured sample is never
// throttled: one staged capture is one fact, not a repeated observation.
export const EDGE_ADVISORY_EVENT_MS = 4000

// Where a margin sits relative to the two thresholds. `below-min` is the
// existing refusal path and `inside` is the ordinary case; only `advisory` is
// new. `unknown` is a margin that could not be measured (no quad, no frame) and
// never raises the advisory.
export const EDGE_ADVISORY_BAND = Object.freeze({
  BELOW_MIN: 'below-min',
  ADVISORY: 'advisory',
  INSIDE: 'inside',
  UNKNOWN: 'unknown',
})

/**
 * Classify a frame-edge margin against the refusal gate and the advisory.
 *
 * Both thresholds are passed in rather than defaulted here: the page owns
 * `CAPTURE_EDGE_MIN` and `CAPTURE_EDGE_ADVISORY` in one block, and a second
 * literal in this module could drift from the gate it is describing. A missing
 * or non-finite threshold answers `unknown`, which is fail-closed: the advisory
 * is only ever raised by a margin that is known to be in the band.
 *
 * Boundaries are half-open on the advisory (`minEdge <= margin < advisory`), so
 * a margin exactly at the gate is advised and one exactly at the advisory is
 * not — the same `>=` comparison the gate itself uses.
 */
export function edgeAdvisoryBand({ margin, minEdge, advisory } = {}) {
  if (!Number.isFinite(margin) || !Number.isFinite(minEdge) || !Number.isFinite(advisory)) {
    return EDGE_ADVISORY_BAND.UNKNOWN
  }
  if (margin < minEdge) return EDGE_ADVISORY_BAND.BELOW_MIN
  if (margin < advisory) return EDGE_ADVISORY_BAND.ADVISORY
  return EDGE_ADVISORY_BAND.INSIDE
}

/**
 * The `edge-advisory` recording: `{ margin, stage }` when it should be written,
 * null when it should not.
 *
 * `stage` is `live` while the card is being held and `captured` once a staged
 * attempt's margin is known, so a recording shows both how often the collector
 * was warned and which captures went out near the edge. Only the band is
 * reported: a margin below the gate belongs to the refusal path that already
 * records `not-containable`, and one inside the frame is not news.
 *
 * The live sample is throttled to `intervalMs` of the page's monotonic clock;
 * the captured sample always passes, because it describes one distinct capture.
 */
export function createEdgeAdvisoryLog({
  minEdge,
  advisory,
  intervalMs = EDGE_ADVISORY_EVENT_MS,
} = {}) {
  let lastLiveAt = null
  return {
    observe({ margin, stage = 'live', now = 0 } = {}) {
      if (stage !== 'live' && stage !== 'captured') return null
      if (edgeAdvisoryBand({ margin, minEdge, advisory }) !== EDGE_ADVISORY_BAND.ADVISORY) {
        return null
      }
      if (stage === 'captured') return { margin: Number(margin.toFixed(4)), stage }
      if (lastLiveAt != null && now - lastLiveAt < intervalMs) return null
      lastLiveAt = now
      return { margin: Number(margin.toFixed(4)), stage }
    },
  }
}

/**
 * A refused verification that the edge explains (2026-12-03 desktop run). The
 * frozen frame's detector disagreed with the held card 43 times, 41 of them with
 * the card within the advisory band of the frame edge, where part of the card's
 * border is easily lost. Only that combination is named as the edge; any other
 * disagreement keeps its usual (silent) retry.
 */
export function verifyRefusalNamesEdge({ reason, edgeMargin, advisory } = {}) {
  if (reason !== 'target-disagreement') return false
  return Number.isFinite(edgeMargin) && Number.isFinite(advisory) && edgeMargin < advisory
}

/**
 * Which refusal the pill shows, given the live margin. A card already past the
 * gate (`below-min`) is named at once, before a hold is spent on it: a hold
 * there can only be refused. An 'edge' refusal ends as soon as the card is
 * clearly inside (`inside`), instead of lingering until the next attempt.
 * Any other refusal passes through unchanged.
 */
export function edgeRefusalCue({ refusal = null, margin, minEdge, advisory } = {}) {
  const band = edgeAdvisoryBand({ margin, minEdge, advisory })
  if (refusal === 'edge' && band === EDGE_ADVISORY_BAND.INSIDE) return null
  if (refusal) return refusal
  return band === EDGE_ADVISORY_BAND.BELOW_MIN ? 'edge' : null
}
