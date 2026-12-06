// Detector input preparation and corner mapping for the periodic detection loop.
//
// The phone delivers a 3000x4000 camera frame, and usable detections were
// arriving about every 1.2 s while inference costs ~300 ms. The page drew the
// native frame twice per attempt (a 640 px inference copy and a 3200 px retained
// copy), so preparation, not inference, filled the loop. The periodic path now
// draws the whole exposure into one reused canvas at the detector's input size
// and keeps a second reusable canvas at a 640 px long edge for the pixels a
// model result is bound to; the native frame is copied only when a capture
// freezes (see LiveScanCapture.snapshotVideoFrame and buildFrozenAcquisition).
//
// The draw stretches the entire frame to the input rectangle. A corner reported
// as a fraction of that input is therefore the same fraction of the source
// frame, which is exactly what the capture geometry uses. The placement and the
// mapping are kept explicit so a future crop or letterbox cannot silently shift
// every capture region: the check in scripts/check-detector-preparation.mjs
// round-trips corners through both stream orientations and a non-square input.

export const DETECTOR_INPUT_SIZE = 384

// Long edge of the single reusable canvas holding the pixels a model result is
// bound to. Consumers (model-source capture, rejected-frame retention, the
// model-source fingerprint measurement) crop and measure only this canvas,
// never a newer video frame. 640 keeps a 4:3 frame at ~0.3 M px - the native
// 3200 px copy was ~7.7 M px and dominated the loop.
export const RETAINED_FRAME_MAX_EDGE = 640

// The part of the source frame drawn into the detector input. The periodic path
// draws the whole frame: no crop, no letterbox bars.
export function detectorPlacement(frameWidth, frameHeight) {
  if (!(frameWidth > 0) || !(frameHeight > 0)) return null
  return { x: 0, y: 0, width: frameWidth, height: frameHeight }
}

// Draw the current exposure into the one reusable detector canvas and return it.
// The canvas is resized only when the input size changes, and every call draws
// the source again, so a request can never reach the worker carrying the
// previous exposure's pixels. Nothing is read back here.
export function drawDetectorInput({ canvas, source, size = DETECTOR_INPUT_SIZE } = {}) {
  const sourceWidth = source?.videoWidth || source?.width || 0
  const sourceHeight = source?.videoHeight || source?.height || 0
  if (!sourceWidth || !sourceHeight) return null
  const target = canvas || new OffscreenCanvas(size, size)
  if (target.width !== size) target.width = size
  if (target.height !== size) target.height = size
  const context = target.getContext('2d')
  if (!context) return null
  context.drawImage(source, 0, 0, size, size)
  return target
}

// Draw the current exposure into the one reusable retained canvas, scaled to at
// most `maxEdge` on its long edge and preserving aspect. It is called once per
// dispatched detection request, from the same decoded exposure drawn into the
// detector input, so the retained pixels and the model's corners are one moment
// by construction. The canvas is reused and resized in place: no per-attempt
// allocation, and the next request overwrites (releases) the previous frame.
export function drawRetainedFrame({ canvas, source, maxEdge = RETAINED_FRAME_MAX_EDGE } = {}) {
  const sourceWidth = source?.videoWidth || source?.width || 0
  const sourceHeight = source?.videoHeight || source?.height || 0
  if (!sourceWidth || !sourceHeight) return null
  const scale = Math.min(1, maxEdge / Math.max(sourceWidth, sourceHeight))
  const width = Math.max(1, Math.round(sourceWidth * scale))
  const height = Math.max(1, Math.round(sourceHeight * scale))
  const target = canvas || (
    typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(width, height)
      : document.createElement('canvas')
  )
  if (target.width !== width) target.width = width
  if (target.height !== height) target.height = height
  const context = target.getContext('2d')
  if (!context) return null
  context.drawImage(source, 0, 0, width, height)
  return { canvas: target, width, height }
}

// Normalised detector corners (0..1 of the input bitmap) to the same corners as
// fractions of the native source frame. When the placement is the whole frame
// the corners are already source-frame fractions and are returned unchanged, so
// geometry recorded today stays bit-identical.
export function detectorCornersToFrame(corners, placement, frameWidth, frameHeight) {
  if (!placement || !(frameWidth > 0) || !(frameHeight > 0)) return corners
  if (placement.x === 0 && placement.y === 0
    && placement.width === frameWidth && placement.height === frameHeight) {
    return corners
  }
  return corners.map(([x, y]) => [
    (placement.x + x * placement.width) / frameWidth,
    (placement.y + y * placement.height) / frameHeight,
  ])
}
