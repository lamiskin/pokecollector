// The phone's periodic detection loop must not pay for a native-resolution copy.
//
// Usable detections were arriving every ~1.2 s while inference cost ~300 ms: the
// page drew a 3000x4000 frame on every attempt, so preparation filled the loop.
// The periodic path now draws the current exposure once, directly into one
// reused canvas at the detector's input size, and native pixels are copied only
// when a capture freezes. This check pins that shape and the corner mapping that
// keeps capture geometry correct:
//
//   * corners round-trip through both stream orientations and a non-square
//     detector input (a normalised detector corner is a source-frame fraction);
//   * the preparation path allocates nothing native-sized and reads nothing back
//     per attempt (source-level assertion on the page plus a stub canvas);
//   * every request redraws the current exposure instead of reusing the last;
//   * the retained canvas is at most 640 px on its long edge, drawn once per
//     dispatched request from the same exposure, and overwritten in place by the
//     next request;
//   * the frozen-snapshot crop and witness still produce the same rectangle and
//     size for a fixed input as they did before this change.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { WITNESS_EDGE } from '../src/utils/captureWitness.js'
import {
  DETECTOR_INPUT_SIZE,
  RETAINED_FRAME_MAX_EDGE,
  detectorCornersToFrame,
  detectorPlacement,
  drawDetectorInput,
  drawRetainedFrame,
} from '../src/utils/detectorFrame.js'

const page = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')

// ── Corner mapping round-trips ─────────────────────────────────────────────
// The preparation draws the whole frame stretched to the input rectangle, so a
// source pixel lands at input pixel (px * inputWidth / width, ...) and the
// worker reports it normalised to the input. Mapping that back must return the
// source pixel exactly, for landscape, portrait and a non-square input.
function roundTripMapping({ label, width, height, inputWidth, inputHeight }) {
  const placement = detectorPlacement(width, height)
  assert.deepEqual(
    placement,
    { x: 0, y: 0, width, height },
    `${label}: the periodic path draws the whole frame`,
  )
  const sourcePixels = [
    [width * 0.18, height * 0.14],
    [width * 0.82, height * 0.16],
    [width * 0.84, height * 0.86],
    [width * 0.16, height * 0.84],
  ]
  const inputPixels = sourcePixels.map(([px, py]) => [
    ((px - placement.x) / placement.width) * inputWidth,
    ((py - placement.y) / placement.height) * inputHeight,
  ])
  const reported = inputPixels.map(([px, py]) => [px / inputWidth, py / inputHeight])
  const mapped = detectorCornersToFrame(reported, placement, width, height)
  mapped.forEach(([x, y], index) => {
    const [expectedX, expectedY] = sourcePixels[index]
    assert.ok(
      Math.abs(x * width - expectedX) < 1e-6,
      `${label}: corner ${index} x round-trips (${x * width} vs ${expectedX})`,
    )
    assert.ok(
      Math.abs(y * height - expectedY) < 1e-6,
      `${label}: corner ${index} y round-trips (${y * height} vs ${expectedY})`,
    )
  })
}

roundTripMapping({
  label: 'landscape 3000x4000 (4000 wide x 3000 high)',
  width: 4000,
  height: 3000,
  inputWidth: DETECTOR_INPUT_SIZE,
  inputHeight: DETECTOR_INPUT_SIZE,
})
roundTripMapping({
  label: 'portrait 4000x3000 (3000 wide x 4000 high)',
  width: 3000,
  height: 4000,
  inputWidth: DETECTOR_INPUT_SIZE,
  inputHeight: DETECTOR_INPUT_SIZE,
})
roundTripMapping({
  label: 'landscape source, non-square detector input 384x288',
  width: 4000,
  height: 3000,
  inputWidth: 384,
  inputHeight: 288,
})
roundTripMapping({
  label: 'portrait source, non-square detector input 288x384',
  width: 3000,
  height: 4000,
  inputWidth: 288,
  inputHeight: 384,
})

// The whole-frame placement returns the corners unchanged, so a result recorded
// today is bit-identical to what the loop recorded before this change.
{
  const corners = [[0.1, 0.2], [0.9, 0.21], [0.91, 0.8], [0.09, 0.79]]
  assert.equal(
    detectorCornersToFrame(corners, detectorPlacement(3000, 4000), 3000, 4000),
    corners,
    'the whole-frame placement returns the same corner array',
  )
}

// Sensitivity: the mapping must actually move corners when the placement is not
// the whole frame. If this control passes while the round-trip above also
// passes, the round-trip could not have caught a preparation that crops.
{
  const placement = { x: 250, y: 0, width: 2500, height: 2000 }
  const [[x, y]] = detectorCornersToFrame([[0, 0]], placement, 3000, 2500)
  assert.equal(x, 250 / 3000, 'a cropped placement moves x to the crop edge')
  assert.equal(y, 0, 'a cropped placement leaves the un-cropped axis at 0')
  assert.notEqual(x, 0, 'the mapping is not a hard-coded identity')
}

// ── The preparation draws small, once per request, and never reads back ────
function stubCanvas(width = 0, height = 0) {
  const draws = []
  const reads = []
  const canvas = {
    width,
    height,
    sizesAtDraw: [],
    getContext: () => ({
      drawImage: (...args) => {
        draws.push(args)
        canvas.sizesAtDraw.push([canvas.width, canvas.height])
      },
      getImageData: (...args) => {
        reads.push(args)
        return { data: new Uint8ClampedArray(4) }
      },
    }),
    draws,
    reads,
  }
  return canvas
}

{
  const exposure = { videoWidth: 3000, videoHeight: 4000, currentTime: 1 }
  const canvas = stubCanvas()
  const returned = drawDetectorInput({ canvas, source: exposure })

  assert.equal(returned, canvas, 'the existing canvas is reused')
  assert.deepEqual([canvas.width, canvas.height], [DETECTOR_INPUT_SIZE, DETECTOR_INPUT_SIZE],
    'the reusable detector canvas is the detector input size')
  assert.equal(canvas.draws.length, 1, 'one draw per attempt')
  const [, dx, dy, dw, dh] = canvas.draws[0]
  assert.deepEqual([dx, dy, dw, dh], [0, 0, DETECTOR_INPUT_SIZE, DETECTOR_INPUT_SIZE],
    'the draw target is the detector input, never the native frame')
  assert.equal(canvas.draws[0][0], exposure, 'the draw source is the current exposure')
  assert.deepEqual(canvas.sizesAtDraw[0], [DETECTOR_INPUT_SIZE, DETECTOR_INPUT_SIZE],
    'nothing native-sized was drawn')
  assert.equal(canvas.reads.length, 0, 'the preparation reads no pixels back')

  // A new request must redraw from the new exposure, not reuse the old pixels.
  const nextExposure = { videoWidth: 3000, videoHeight: 4000, currentTime: 1.03 }
  drawDetectorInput({ canvas, source: nextExposure })
  assert.equal(canvas.draws.length, 2, 'a second request draws again')
  assert.equal(canvas.draws[1][0], nextExposure, 'the second draw uses the new exposure')
  assert.deepEqual([canvas.width, canvas.height], [DETECTOR_INPUT_SIZE, DETECTOR_INPUT_SIZE],
    'the canvas is not resized between requests')
  assert.equal(canvas.reads.length, 0, 'still no readback')
  assert.notEqual(canvas.draws[0][0], canvas.draws[1][0],
    'a request never carries the previous exposure forward')

  // No frame yet: no draw, no allocation.
  assert.equal(drawDetectorInput({ canvas, source: { videoWidth: 0, videoHeight: 0 } }), null,
    'an exposure with no size prepares nothing')
  assert.equal(canvas.draws.length, 2, 'a missing exposure draws nothing')
}

// ── The retained canvas is small, reused, and overwritten per request ──────
// A model result's pixels live in one retained canvas. It must stay at a 640 px
// long edge (not the native frame), be drawn once per dispatched request, and be
// overwritten by the next request rather than copied or accumulated.
{
  assert.ok(RETAINED_FRAME_MAX_EDGE <= 640,
    'the retained frame is at most 640 px on its long edge')
  const exposure = { videoWidth: 3000, videoHeight: 4000, currentTime: 1 }
  const canvas = stubCanvas()
  const first = drawRetainedFrame({ canvas, source: exposure })
  assert.ok(first, 'a sized exposure produces a retained frame')
  assert.equal(first.canvas, canvas, 'the existing retained canvas is reused')
  assert.deepEqual([canvas.width, canvas.height], [480, 640],
    'portrait 3000x4000 is retained at a 640 px long edge')
  assert.equal(canvas.draws.length, 1, 'one retained draw per dispatched request')
  const [, dx, dy, dw, dh] = canvas.draws[0]
  assert.deepEqual([dx, dy, dw, dh], [0, 0, 480, 640],
    'the retained draw is the scaled exposure, never the native frame')
  assert.equal(canvas.draws[0][0], exposure, 'the retained draw uses the dispatched exposure')
  assert.ok(canvas.width * canvas.height <= 640 * 640,
    'the retained canvas stays within a 640 px box (~0.3 M px)')
  assert.notDeepEqual([canvas.width, canvas.height], [3000, 4000],
    'the retained canvas is not native-sized')

  // A second request must overwrite the same canvas, not allocate another.
  const nextExposure = { videoWidth: 4000, videoHeight: 3000, currentTime: 1.04 }
  const second = drawRetainedFrame({ canvas: first.canvas, source: nextExposure })
  assert.equal(second.canvas, canvas, 'a second request reuses the one retained canvas')
  assert.deepEqual([canvas.width, canvas.height], [640, 480],
    'the reused canvas is resized to the new exposure')
  assert.equal(canvas.draws.length, 2, 'a second request draws again')
  assert.equal(canvas.draws[1][0], nextExposure, 'the second draw replaces the previous pixels')
  assert.notEqual(canvas.draws[0][0], canvas.draws[1][0],
    'the previous frame is overwritten, not carried forward')

  assert.equal(drawRetainedFrame({ canvas, source: { videoWidth: 0, videoHeight: 0 } }), null,
    'an exposure with no size retains nothing')
  assert.equal(canvas.draws.length, 2, 'a missing exposure draws nothing')
}

// The page's own allocation path must be detector-sized too, not video-sized.
{
  const created = []
  globalThis.OffscreenCanvas = class {
    constructor(width, height) {
      this.width = width
      this.height = height
      this.draws = []
      created.push(this)
    }

    getContext() {
      return { drawImage: (...args) => this.draws.push(args) }
    }
  }
  const exposure = { videoWidth: 4000, videoHeight: 3000 }
  const canvas = drawDetectorInput({ source: exposure })
  assert.equal(created.length, 1, 'one canvas is allocated when none is supplied')
  assert.deepEqual([canvas.width, canvas.height], [DETECTOR_INPUT_SIZE, DETECTOR_INPUT_SIZE],
    'a fresh detector canvas is the detector input size, not the frame size')
  assert.deepEqual(canvas.draws[0].slice(1), [0, 0, DETECTOR_INPUT_SIZE, DETECTOR_INPUT_SIZE],
    'a fresh canvas is drawn at the detector input size')
  delete globalThis.OffscreenCanvas
}

// ── The page's periodic path has the same shape ────────────────────────────
const sliceBetween = (startMarker, endMarker) => {
  const start = page.indexOf(startMarker)
  assert.notEqual(start, -1, `the page must contain ${startMarker}`)
  const end = page.indexOf(endMarker, start)
  assert.notEqual(end, -1, `${startMarker} must be followed by ${endMarker}`)
  return page.slice(start, end)
}

const prepare = sliceBetween(
  'const prepareDetectorFrame = () => {',
  'const runLiveDetection = async () => {',
)
const liveLoop = sliceBetween(
  'const runLiveDetection = async () => {',
  '// Cheap motion sample',
)
const liveResult = sliceBetween(
  'const handleLiveResult = message => {',
  'const prepareDetectorFrame',
)

assert.ok(prepare.includes('fromRetained: true') && !prepare.includes('drawDetectorInput('),
  'preparation draws nothing: the detector input comes from the retained copy')
assert.ok(page.includes('drawDetectorInput({ canvas: liveCanvasRef.current, source: fromCopy || source })'),
  'the dispatch draws the detector input through the shared helper')
for (const [snippet, message] of [
  ['CAPTURE_SOURCE_MAX_EDGE', 'preparation must not size anything from the capture maximum'],
  ['LIVE_MAX_EDGE', 'preparation must not draw an intermediate inference copy'],
  ['getImageData', 'preparation must not read pixels back'],
  ['new OffscreenCanvas', 'preparation must not allocate its own canvas'],
]) {
  assert.ok(!prepare.includes(snippet), message)
}

assert.ok(!page.includes('retainLiveFramePixels'),
  'the per-attempt native-resolution retained frame helper is gone')
assert.ok(page.includes('retainedFrameCanvasRef'),
  'one reusable retained canvas is kept')
// The retained draw happens exactly once, inside the detection dispatch. A
// second call site (per tracker sample, per motion sample, per video frame)
// would quietly reintroduce the cost this change removed.
const retainedCallSites = page.match(/\bdrawRetainedFrame\(/g) || []
assert.equal(retainedCallSites.length, 1,
  'the retained frame is drawn from exactly one place: the dispatched request')
assert.ok(liveLoop.includes('drawRetainedFrame({'),
  'the retained frame is drawn when a detection request is dispatched')
assert.ok(!prepare.includes('drawRetainedFrame('),
  'preparing the detector input does not also retain pixels')
assert.ok(liveLoop.includes('canvas: retainedFrameCanvasRef.current,'),
  'the retained draw reuses the one retained canvas')
{
  const seqIndex = liveLoop.indexOf('const seq = LIVE_SEQ_BASE')
  const retainIndex = liveLoop.indexOf('drawRetainedFrame({')
  const postIndex = liveLoop.indexOf("worker.postMessage({ type: 'detect', bitmap, seq }")
  assert.ok(seqIndex !== -1 && retainIndex > seqIndex,
    'the retained frame is tagged with this request\'s seq')
  assert.ok(postIndex !== -1 && retainIndex < postIndex,
    'the frame is retained before the request is posted')
}
assert.ok(
  /retainedFrameRef\.current = \{\s*\.\.\.retained,\s*seq,\s*postedAt,\s*frameTime: source\.currentTime,/.test(page),
  'the retained frame records seq, postedAt and frameTime',
)
for (const [snippet, message] of [
  ['CAPTURE_SOURCE_MAX_EDGE', 'the detection loop must not size anything from the capture maximum'],
  ['getImageData', 'the detection loop must not read pixels back'],
  ['new OffscreenCanvas', 'the detection loop must not allocate a canvas'],
]) {
  assert.ok(!liveLoop.includes(snippet), message)
}
assert.ok(liveLoop.includes("worker.postMessage({ type: 'detect', bitmap, seq }"),
  'the detector input is posted unchanged')
assert.ok(liveLoop.includes('if (!liveDetectionRef.current || liveInFlightRef.current) return'),
  'exactly one detection request is ever in flight')
assert.ok(liveLoop.includes('readTrackerGray(videoRef.current)'),
  'the tracker reference comes from the same decoded exposure')
assert.ok(liveLoop.includes('liveFrameDimsRef.current = { seq, frameWidth, frameHeight }'),
  'the request records the source-frame size the result is mapped against')
assert.ok(liveResult.includes('detectorCornersToFrame(') && liveResult.includes('detectorPlacement('),
  'the live result maps detector corners back to source-frame fractions before use')

// The frozen capture still derives its crop, witness and verification input from
// one native snapshot: no detection-path change may replace those pixels.
assert.ok(page.includes("const snapshot = snapshotVideoFrame(video)"),
  'a capture still takes one native snapshot of the decoded frame')
assert.ok(page.includes('drawImage(snapshot.canvas, 0, 0, width, height)'),
  'the verification input is still a downscale of that snapshot')
assert.ok(/canvas\.getContext\('2d'\)\.drawImage\(\s*snapshot\.canvas,/.test(page),
  'the padded crop is still drawn from the snapshot')
assert.ok(/const witnessCanvas = drawWitnessCanvas\(\s*snapshot\.canvas,/.test(page),
  'the witness is still drawn from the same snapshot')

// ── Crop and witness from a frozen snapshot are unchanged ──────────────────
// The values below were captured from the page before the detection change.
// They are the frozen-snapshot crop rectangle and the witness size for one fixed
// quad; a deliberate change to either must update this baseline, never drift.
const CORNERS = [[0.30, 0.25], [0.70, 0.27], [0.72, 0.72], [0.28, 0.70]]
const CROP_BASELINES = {
  '3000x4000': {
    minX: 682,
    minY: 774,
    sourceWidth: 1636,
    sourceHeight: 2332,
    width: 1636,
    height: 2332,
    paddingClipped: false,
    cardLongEdge: 1801,
    sourceRect: { x: 682, y: 774, width: 1636, height: 2332 },
  },
  '4000x3000': {
    minX: 909,
    minY: 581,
    sourceWidth: 2182,
    sourceHeight: 1748,
    width: 2182,
    height: 1748,
    paddingClipped: false,
    cardLongEdge: 1761,
    sourceRect: { x: 909, y: 581, width: 2182, height: 1748 },
  },
}
// 1,600 px long edge since 2026-12-03 (the scan corpus keeps these frames).
const WITNESS_BASELINES = {
  '3000x4000': [1200, 1600],
  '4000x3000': [1600, 1200],
}

// The page keeps these as module constants; read them so the comparison follows
// the page rather than a second copy of its numbers.
const constant = name => {
  const match = new RegExp(`const ${name} = ([0-9.]+)`).exec(page)
  assert.ok(match, `the page must define ${name}`)
  return Number(match[1])
}
const padFraction = constant('CAPTURE_BOX_PAD_FRACTION')
const sourceMaxEdge = constant('CAPTURE_SOURCE_MAX_EDGE')

const planCaptureCrop = (() => {
  const start = page.indexOf('function planCaptureCrop(')
  assert.notEqual(start, -1, 'the page must define planCaptureCrop')
  const end = page.indexOf('\n}\n', start) + 3
  const text = page.slice(start, end)
  return new Function('CAPTURE_BOX_PAD_FRACTION', 'CAPTURE_SOURCE_MAX_EDGE',
    `return ${text}`)(padFraction, sourceMaxEdge)
})()

const drawWitnessCanvas = (() => {
  const start = page.indexOf('const drawWitnessCanvas = (source, width, height) => {')
  assert.notEqual(start, -1, 'the page must define drawWitnessCanvas')
  const end = page.indexOf('\n\n  // One immutable copy', start)
  assert.notEqual(end, -1, 'drawWitnessCanvas must be followed by the snapshot comment')
  const text = page.slice(start + 'const drawWitnessCanvas = '.length, end)
  return new Function('WITNESS_EDGE', 'document', `return ${text}`)
})()

for (const [key, baseline] of Object.entries(CROP_BASELINES)) {
  const [width, height] = key.split('x').map(Number)
  assert.deepEqual(
    JSON.parse(JSON.stringify(planCaptureCrop(CORNERS, width, height))),
    baseline,
    `the frozen-snapshot crop rectangle for ${key} is unchanged`,
  )
}

for (const [key, [witnessWidth, witnessHeight]] of Object.entries(WITNESS_BASELINES)) {
  const [width, height] = key.split('x').map(Number)
  const draws = []
  const stubDocument = {
    createElement: () => {
      const canvas = {
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: (...args) => draws.push(args) }),
      }
      return canvas
    },
  }
  const snapshot = { id: 'sn-1', width, height }
  const witness = drawWitnessCanvas(WITNESS_EDGE, stubDocument)(snapshot, width, height)
  assert.deepEqual([witness.width, witness.height], [witnessWidth, witnessHeight],
    `the frozen-snapshot witness for ${key} keeps its size`)
  assert.equal(draws.length, 1, `the witness for ${key} is one draw from the snapshot`)
  assert.equal(draws[0][0], snapshot, `the witness for ${key} is drawn from the snapshot`)
  assert.deepEqual(draws[0].slice(1), [0, 0, witnessWidth, witnessHeight],
    `the witness for ${key} is drawn at its own size`)
}

console.log('detector preparation check passed')
