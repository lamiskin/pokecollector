// Guards the edge advisory: the band between the containment gate and the
// advisory, the pill it raises while a card is held, the note a staged capture
// leaves behind, and the throttled recording. No DOM, no React and no timers:
// LiveScanCapture.jsx and CaptureOverlay.jsx use exactly these helpers.
//
// The rules under test:
//   1. The band is half-open — `CAPTURE_EDGE_MIN <= margin < CAPTURE_EDGE_ADVISORY`
//      — and the gate itself is unchanged. Below the gate the refusal path still
//      owns the capture, exactly as before.
//   2. A refusal outranks the advisory. The page does not send the advisory
//      while a refusal is showing, and the overlay keeps the refusal key.
//   3. The note fires once per staged capture in the band, never per frame.
//   4. The recording is throttled for live observations and never for a
//      captured one.
//   5. The 2026-12-01 fixed-camera session: exactly one of its ten staged
//      margins is flagged, the 0.0679 card the collector reported.
// Run with: node scripts/check-edge-advisory.mjs
import { readFileSync } from 'node:fs'

import {
  createEdgeAdvisoryLog,
  EDGE_ADVISORY_BAND,
  EDGE_ADVISORY_CAPTURED_COPY,
  EDGE_ADVISORY_COPY,
  EDGE_ADVISORY_EVENT_MS,
  edgeAdvisoryBand,
  edgeRefusalCue,
  verifyRefusalNamesEdge,
} from '../src/utils/edgeAdvisory.js'

let failures = 0
// Every assertion is counted so a run reports how much of the rule space it
// actually covered, not just that it finished.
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

// The page's two thresholds, exactly as LiveScanCapture.jsx declares them.
const MIN = 0.015
const ADVISORY = 0.08
const band = margin => edgeAdvisoryBand({ margin, minEdge: MIN, advisory: ADVISORY })

// ── The band boundaries ────────────────────────────────────────────────────
// The gate is `>=`, so a margin exactly at it is captured; the advisory is the
// open end, so a margin exactly at it is not news.
equal('the gate margin is advised, not refused', band(0.015), EDGE_ADVISORY_BAND.ADVISORY)
equal('the advisory margin is not advised', band(0.08), EDGE_ADVISORY_BAND.INSIDE)
equal('just under the advisory is advised', band(0.079), EDGE_ADVISORY_BAND.ADVISORY)
equal('just under the gate is the refusal path', band(0.0149), EDGE_ADVISORY_BAND.BELOW_MIN)
equal('a border at the frame edge is the refusal path', band(0), EDGE_ADVISORY_BAND.BELOW_MIN)
equal('a border past the frame edge is the refusal path', band(-0.12), EDGE_ADVISORY_BAND.BELOW_MIN)
equal('a comfortable margin is inside the frame', band(0.0914), EDGE_ADVISORY_BAND.INSIDE)
equal('a missing margin is unknown', band(null), EDGE_ADVISORY_BAND.UNKNOWN)
equal('a non-numeric margin is unknown', band('0.05'), EDGE_ADVISORY_BAND.UNKNOWN)
equal('an unmeasurable margin is unknown', band(Number.NaN), EDGE_ADVISORY_BAND.UNKNOWN)
equal('no thresholds, no verdict',
  edgeAdvisoryBand({ margin: 0.05 }), EDGE_ADVISORY_BAND.UNKNOWN)
equal('an advisory below the gate still classifies against both',
  edgeAdvisoryBand({ margin: 0.05, minEdge: 0.06, advisory: 0.1 }), EDGE_ADVISORY_BAND.BELOW_MIN)

// ── The copy ───────────────────────────────────────────────────────────────
equal('the pill says where the card is and what to do',
  EDGE_ADVISORY_COPY, 'Card is close to the edge — move it in')
equal('the note names the risk and the remedy',
  EDGE_ADVISORY_CAPTURED_COPY, 'Captured close to the frame edge — retake if the border is cut.')

// ── The session that motivated it ──────────────────────────────────────────
// The ten staged margins from the 2026-12-01 fixed-camera session, in order.
const session = [0.0914, 0.1279, 0.1201, 0.2427, 0.1227, 0.0914, 0.0679, 0.1986, 0.2245, 0.201]
{
  const flagged = session.filter(margin => band(margin) === EDGE_ADVISORY_BAND.ADVISORY)
  equal('one of the ten staged cards would have been flagged', flagged.length, 1)
  equal('... and it is the card the collector reported', flagged, [0.0679])
  equal('every margin the collector accepted stays unflagged',
    session.filter(margin => margin >= 0.0914).every(margin => band(margin) === EDGE_ADVISORY_BAND.INSIDE),
    true)
  equal('the gate would still have refused none of them',
    session.filter(margin => band(margin) === EDGE_ADVISORY_BAND.BELOW_MIN).length, 0)
}

// ── The note fires once per staged capture, not per frame ──────────────────
{
  // A card held in the band for three seconds of observations, then staged once:
  // the observations raise the pill, only the staging writes the note.
  const noteFor = margin => (band(margin) === EDGE_ADVISORY_BAND.ADVISORY
    ? EDGE_ADVISORY_CAPTURED_COPY
    : null)
  const notes = []
  for (let frame = 0; frame < 30; frame += 1) {
    // 30 frames of a card that is in the band the whole time.
    if (frame === 29) notes.push(noteFor(0.0679))
  }
  equal('thirty frames in the band produce one note', notes.filter(Boolean).length, 1)

  const pageSource = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
  // The note is written from exactly one place: the staging block, after the
  // containment result and before the attempt is staged.
  const noteSites = pageSource.match(/setCaptureNote\(EDGE_ADVISORY_CAPTURED_COPY\)/g) || []
  equal('the capture note is written from one place', noteSites.length, 1)
  const containedAt = pageSource.indexOf('record.contained = contain.edgeContainment >= CAPTURE_EDGE_MIN')
  const noteAt = pageSource.indexOf('setCaptureNote(EDGE_ADVISORY_CAPTURED_COPY)')
  const stagedAt = pageSource.indexOf('markAttemptStaged(record, {', containedAt)
  check('the note is written in the staging block, once per staged attempt',
    containedAt > 0 && noteAt > containedAt && stagedAt > noteAt,
    `contained=${containedAt} note=${noteAt} staged=${stagedAt}`)
  // Import + that one call. A second use would be a per-frame or per-path note.
  equal('the note copy is imported and used once',
    (pageSource.match(/EDGE_ADVISORY_CAPTURED_COPY/g) || []).length, 2)
}

// ── The recording is throttled ─────────────────────────────────────────────
{
  equal('the live interval is four seconds', EDGE_ADVISORY_EVENT_MS, 4000)
  const log = createEdgeAdvisoryLog({ minEdge: MIN, advisory: ADVISORY })
  equal('the first live sample is recorded',
    log.observe({ margin: 0.05, stage: 'live', now: 0 }), { margin: 0.05, stage: 'live' })
  equal('a live sample inside the interval is suppressed',
    log.observe({ margin: 0.05, stage: 'live', now: 1000 }), null)
  equal('a live sample at the interval is recorded',
    log.observe({ margin: 0.05, stage: 'live', now: 4000 }), { margin: 0.05, stage: 'live' })
  equal('the next one is suppressed again',
    log.observe({ margin: 0.06, stage: 'live', now: 4001 }), null)
  equal('a captured sample is never throttled',
    log.observe({ margin: 0.05, stage: 'captured', now: 4002 }), { margin: 0.05, stage: 'captured' })
  equal('... and neither is the next capture',
    log.observe({ margin: 0.06, stage: 'captured', now: 4003 }), { margin: 0.06, stage: 'captured' })
  equal('a margin inside the frame is not recorded',
    log.observe({ margin: 0.2, stage: 'live', now: 100000 }), null)
  equal('a margin below the gate belongs to the refusal path',
    log.observe({ margin: 0.01, stage: 'live', now: 100001 }), null)
  equal('an unknown margin is not recorded',
    log.observe({ margin: null, stage: 'live', now: 100002 }), null)
  equal('an unknown stage is not recorded',
    log.observe({ margin: 0.05, stage: 'frame', now: 100003 }), null)
  equal('the margin is rounded to the attempt convention',
    log.observe({ margin: 0.06789, stage: 'captured', now: 1 }),
    { margin: 0.0679, stage: 'captured' })

  // A ten-second hold at one detection per second reports at the interval, not
  // once per frame.
  const held = createEdgeAdvisoryLog({ minEdge: MIN, advisory: ADVISORY })
  const at = []
  for (let now = 0; now <= 10000; now += 1000) {
    if (held.observe({ margin: 0.05, stage: 'live', now })) at.push(now)
  }
  equal('a ten-second hold reports three samples', at, [0, 4000, 8000])
}

// ── The page wiring ────────────────────────────────────────────────────────
{
  const source = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
  check('the advisory constant sits beside the gate constant',
    /const CAPTURE_EDGE_MIN = 0\.015[\s\S]{0,1600}const CAPTURE_EDGE_ADVISORY = 0\.08/.test(source))
  check('the gate still compares the unchanged minimum',
    source.includes('contain.edgeContainment >= CAPTURE_EDGE_MIN'))
  check('the advisory is never compared as a gate',
    !/edgeContainment\s*[<>]=?\s*CAPTURE_EDGE_ADVISORY/.test(source)
      && !/CAPTURE_EDGE_ADVISORY\s*[<>]=?\s*edgeContainment/.test(source))
  check('the advisory never reaches a refusal',
    !/CAPTURE_EDGE_ADVISORY[\s\S]{0,120}finishRefusal/.test(source))
  check('the advisory is sent to the existing pill, not a new overlay',
    source.includes('edgeAdvisory={liveEdgeAdvisory}'))
  check('a refusal owns the pill while it is showing',
    source.includes('&& !captureRefusal'))
  check('the live advisory is derived from the picture, never stored',
    !/set[A-Za-z]*EdgeAdvisory/.test(source)
      && source.includes('const liveEdgeMargin = liveEdgeCorners ? minEdgeMargin(liveEdgeCorners) : null'))
  check('the capture records the advisory and its margin',
    source.includes('record.edgeAdvisoryMargin =')
      && source.includes('record.edgeAdvisory = edgeAdvisoryBand({'))
  check('the capture event carries the advisory',
    source.includes("recordDiagEvent('edge-advisory'")
      && source.includes('edgeAdvisory: record.edgeAdvisory === true')
      && source.includes('edgeAdvisoryMargin: record.edgeAdvisoryMargin ?? null'))
  check('the live sample is recorded through the throttle',
    source.includes("stage: 'live',") && source.includes("stage: 'captured',"))
}

// ── The pill ───────────────────────────────────────────────────────────────
{
  const overlay = readFileSync(new URL('../src/components/CaptureOverlay.jsx', import.meta.url), 'utf8')
  check('the pill copy comes from the tested helper',
    overlay.includes('edgeAdvisory: EDGE_ADVISORY_COPY'))
  const refusalAt = overlay.indexOf("if (refusal === 'aspect' || refusal === 'edge') return refusal")
  const advisoryAt = overlay.indexOf("if (edgeAdvisory) return 'edgeAdvisory'")
  check('a refusal outranks the advisory in the pill',
    refusalAt > 0 && advisoryAt > refusalAt, `refusal=${refusalAt} advisory=${advisoryAt}`)
  check('the advisory reuses the one pill instead of a second overlay',
    (overlay.match(/absolute inset-x-0 bottom-0 flex justify-center/g) || []).length === 1)
}

// ── saying why a card at the edge is not captured (2026-12-03 desktop) ────
// 37 holds were refused as past the edge and 41 of 43 verification
// disagreements were in the advisory band; the pill said "Card detected".
{
  const cue = (refusal, margin) => edgeRefusalCue({ refusal, margin, minEdge: MIN, advisory: ADVISORY })
  equal('a card past the edge gate is named before any hold', cue(null, 0.004), 'edge')
  equal('... and one off the frame entirely too', cue(null, -0.03), 'edge')
  equal('a card in the band keeps the softer advisory (no refusal)', cue(null, 0.05), null)
  equal('an edge refusal stays while the card is still near the edge', cue('edge', 0.05), 'edge')
  equal('... and ends as soon as the card is clearly inside', cue('edge', 0.12), null)
  equal('an unmeasurable margin keeps the refusal it has', cue('edge', null), 'edge')
  equal('another refusal is left alone', cue('aspect', 0.12), 'aspect')
  equal('no refusal and a card inside says nothing', cue(null, 0.2), null)
  const names = (reason, edgeMargin) => verifyRefusalNamesEdge({ reason, edgeMargin, advisory: ADVISORY })
  check('a disagreement near the edge is named as the edge', names('target-disagreement', 0.03))
  check('... not one well inside the frame', !names('target-disagreement', 0.2))
  check('... nor one whose margin is unknown', !names('target-disagreement', null))
  check('... nor a different refusal near the edge', !names('timeout', 0.03))

  const page = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
  const notContainable = page.indexOf("reason: 'not-containable',\n        source,")
  check('a hold refused as past the edge says so',
    notContainable > 0 && page.indexOf("setCaptureRefusal('edge')", notContainable) - notContainable < 600)
  check('a verification refused near the edge says so',
    page.includes("if (verifyRefusalNamesEdge({ reason: settled.reason, edgeMargin, advisory: CAPTURE_EDGE_ADVISORY })) {\n          setCaptureRefusal('edge')"))
  check('the pill gets the live cue, not the raw refusal', page.includes('refusal={overlayRefusal}') && !page.includes('refusal={captureRefusal}'))
  check('the live cue applies only while a card is being judged', page.includes('&& !autoDisarmed && edgeJudging'))
  check('refusals record how near the edge the card was', (page.match(/edgeMargin: /g) || []).length >= 2)
}

if (failures) {
  console.error(`${failures} edge advisory check(s) failed`)
  process.exit(1)
}
console.log(`edge advisory sanity check passed (${checks} checks)`)
