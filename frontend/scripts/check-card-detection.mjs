// Guards the shared card-detection gate that stops the empty-table capture.
//
// Defect (2027-01-02 session): Live scan captured an empty striped cloth mat
// (beside a blue edge) 10 times plus one motion-blurred card. The Cornelius
// detector returns a full-frame false quad on the striped mat with SimCC
// "sharpness" 0.016-0.024 (live captures recorded 0.020-0.023), just above the
// old 0.02 floor, so live detection and frozen verification (the same model on
// the same scene) both accepted it. Real cards measure 0.035-0.070 (median
// ~0.06); the blurred card measured 0.022.
//
// This check imports the production worker module (the detector gate itself)
// and the production frozen-verification protocol, and uses synthetic quads.
// It covers the shared path used by both Live scan modes: normal scanning and
// sort mode render the same LiveScanCapture, whose live hold and frozen
// verification both consume the worker's `usable` verdict. The legacy
// WebcamCapture auto-capture does not use this detector and is not affected.
//
// Negative control: the mat fixture at sharpness 0.021 IS accepted under the
// removed 0.02 floor, so reverting MIN_SHARPNESS to 0.02 fails the default
// verdict assertions below.
//
// Run with: node scripts/check-card-detection.mjs
import { readFileSync } from 'node:fs'

import { settleVerification } from '../src/utils/captureVerify.js'

// The worker installs its message handler on `self` at module scope.
globalThis.self = { onmessage: null }
const { classifyDetection, MIN_SHARPNESS } = await import('../src/workers/cardDetector.worker.js')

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

// Synthetic fixtures measured from the real frames (normalised frame units).
// A mat-like full-frame quad and a portrait card quad.
const matQuad = [[0.052, 0.28], [0.70, 0.06], [0.82, 0.95], [0.05, 0.95]]
const cardQuad = [[0.20, 0.22], [0.50, 0.22], [0.55, 0.76], [0.18, 0.76]]
const collapsedQuad = [[0.20, 0.20], [0.20, 0.20], [0.50, 0.60], [0.10, 0.60]]

// ── The threshold sits in the measured gap ─────────────────────────────────
check('the gate clears the measured blank-mat maximum (0.024)',
  MIN_SHARPNESS > 0.024, String(MIN_SHARPNESS))
check('the gate stays below the lowest measured real-card capture (0.035)',
  MIN_SHARPNESS <= 0.035, String(MIN_SHARPNESS))

// ── The defect fixture: empty striped mat and blurred card ────────────────
{
  const mat = classifyDetection({ corners: matQuad, sharpness: 0.021 })
  equal('the empty mat quad is rejected as soft', mat.usable, false)
  equal('... and names the soft gate', mat.unusableReason, 'soft')
  // Negative control: this exact fixture passed the old 0.02 floor.
  const oldFloor = classifyDetection({ corners: matQuad, sharpness: 0.021, minSharpness: 0.02 })
  equal('negative control: the old 0.02 floor accepted this mat fixture', oldFloor.usable, true)

  const matHigh = classifyDetection({ corners: matQuad, sharpness: 0.0238 })
  equal('the strongest measured blank witness (0.0238) is rejected', matHigh.usable, false)

  const blurred = classifyDetection({ corners: matQuad, sharpness: 0.022 })
  equal('a motion-blurred card (0.022) is rejected', blurred.usable, false)
}

// ── Real cards still pass ──────────────────────────────────────────────────
{
  const lowCard = classifyDetection({ corners: cardQuad, sharpness: 0.04 })
  equal('the softest measured real card (0.040) passes', lowCard.usable, true)
  equal('... with no unusable reason', lowCard.unusableReason, null)

  const typicalCard = classifyDetection({ corners: cardQuad, sharpness: 0.063 })
  equal('a typical real card (0.063) passes', typicalCard.usable, true)

  const atThreshold = classifyDetection({ corners: cardQuad, sharpness: MIN_SHARPNESS })
  equal('the gate is inclusive (>= threshold)', atThreshold.usable, true)
  const justBelow = classifyDetection({ corners: cardQuad, sharpness: MIN_SHARPNESS - 0.0001 })
  equal('just below the gate is rejected', justBelow.usable, false)
}

// ── Geometry and missing outputs behave as before ──────────────────────────
{
  const collapsed = classifyDetection({ corners: collapsedQuad, sharpness: 0.063 })
  equal('a collapsed quad stays no-quad even with high sharpness', collapsed.unusableReason, 'no-quad')
  const missing = classifyDetection({ corners: cardQuad, sharpness: null })
  equal('a valid quad with no sharpness fails closed as soft', missing.unusableReason, 'soft')
  equal('... and is unusable', missing.usable, false)
}

// ── The same verdict stages in the frozen verification protocol ───────────
// Both capture modes share LiveScanCapture's frozen verification; a mat result
// (usable:false) must not stage while a card result (usable:true) must.
{
  const runFor = corners => ({
    generation: 'g1',
    session: 's1',
    frameId: 'f1',
    acquisitionFrameId: 'f1',
    intendedCorners: corners,
    stableCandidate: true,
    startedAt: 0,
  })
  const settle = (corners, sharpness) => {
    const verdict = classifyDetection({ corners, sharpness })
    return settleVerification({
      run: runFor(corners),
      result: { usable: verdict.usable, corners, verifiedQuads: verdict.usable ? [corners] : [] },
      now: 1000,
      currentGeneration: 'g1',
      currentSession: 's1',
    })
  }
  const matVerify = settle(matQuad, 0.021)
  equal('the mat frozen frame does not stage', matVerify.stage, false)
  equal('... because the frozen frame has no usable card', matVerify.reason, 'no-usable-card')

  const cardVerify = settle(cardQuad, 0.063)
  equal('a real card frozen frame still stages', cardVerify.stage, true)
  equal('... for the expected reason', cardVerify.reason, 'ok')
}

// ── Shared path: both Live scan modes use this one gate ───────────────────
{
  const capture = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
  const scan = readFileSync(new URL('../src/pages/LiveScan.jsx', import.meta.url), 'utf8')
  const worker = readFileSync(new URL('../src/workers/cardDetector.worker.js', import.meta.url), 'utf8')

  // Normal and sort mode render the same <LiveScanCapture> (only finishBase
  // and session setup differ), so neither has a separate capture gate.
  check('Live scan renders one LiveScanCapture shared by both modes',
    (scan.match(/<LiveScanCapture\b/g) || []).length === 1
      && scan.includes("finishBase: sortMode ? '/sort' : '/scans'"))
  check('sort mode chooses its session but not a second capture component',
    scan.includes('const session = sortMode ? sortSession : liveSession'))

  // The gate lives in the worker: live admission and frozen verification both
  // read the worker's `usable`, and the page has no second sharpness floor.
  check('live admission uses the worker usable verdict',
    capture.includes('const modelPresent = result.usable && result.area >= MIN_CARD_AREA'))
  check('frozen verification uses the worker usable verdict',
    capture.includes('const usable = Boolean(result.usable) && result.area >= MIN_CARD_AREA'))
  check('the page does not re-implement the detector sharpness gate',
    !/sharpness\s*(?:[<>]=?)\s*0\.0/.test(capture))
  check('the worker has one sharpness gate and classifyDetection is it',
    /export const MIN_SHARPNESS = 0\.03/.test(worker)
      && /export function classifyDetection\(/.test(worker)
      && worker.includes('classifyDetection({'))

  // The legacy scanner webcam auto-capture (UnifiedCardScanner -> WebcamCapture)
  // does not use cardDetector.worker; the report states it is outside this gate.
  const webcam = readFileSync(new URL('../src/components/WebcamCapture.jsx', import.meta.url), 'utf8')
  check('legacy WebcamCapture does not import the card detector',
    !webcam.includes('cardDetector') && !webcam.includes('classifyDetection'))
}

if (failures) {
  console.error(`${failures} card-detection check(s) failed`)
  process.exit(1)
}
console.log(`card-detection sanity check passed (${checks} checks)`)
