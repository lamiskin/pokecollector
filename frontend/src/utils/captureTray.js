// Live scan's tray contract.
//
// Everything here is pure so the tray rail, the inspection sheet and the scan
// submission can share one definition of order, rotation and capacity. None of
// it reads recognition, upload or decode state: an item's place in the tray is
// its immutable staging sequence.
//
// Pure enough to run without a DOM, and covered by scripts/check-capture-tray.mjs.

export const TRAY_CAPACITY = 50
export const ROTATION_STEP = 90
const ROTATIONS = [0, 90, 180, 270]

// A capture attempt id, as the witness store already accepts it: it becomes part
// of the witness filename (`{attemptId}-{frameKey}.jpg`). Validated, never
// rewritten — a rewritten id would name a different attempt.
const ATTEMPT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

// null = no choice (correct as photographed, but deliberately untouched);
// 0 is an explicit "this orientation is right" and must survive to the server.
export function normalizeRotation(value) {
  return ROTATIONS.includes(value) ? value : null
}

// One tap is always a quarter turn clockwise. "No choice" starts from the
// photograph's own orientation, so the visible sequence is 90 → 180 → 270 → 0.
export function nextRotationCW(current) {
  const base = normalizeRotation(current)
  return ((base == null ? 0 : base) + ROTATION_STEP) % 360
}

export function rotationDegrees(rotationCW) {
  return normalizeRotation(rotationCW) ?? 0
}

export function isQuarterTurn(rotationCW) {
  const value = normalizeRotation(rotationCW)
  return value === 90 || value === 270
}

// Which quarter turn makes a staged capture portrait, so the stored image and
// the reviewer's crop can be compared without mentally rotating one of them.
//
// Only the crop's own shape is used: a landscape box is turned 90 degrees
// clockwise. That settles portrait-vs-landscape, which geometry can decide. It
// cannot decide which way is up - a card held upside down is portrait too - so
// this never invents a half turn, and an explicit choice always wins.
export function autoPortraitRotation({ width, height, sessionRotation = null } = {}) {
  const chosen = normalizeRotation(sessionRotation)
  if (chosen != null) return chosen
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return null
  }
  return width > height ? 90 : null
}

// First presented on the left, newest on the right. Sorting never mutates the
// caller's array and never looks at anything but `sequence`.
export function sortTrayItems(items) {
  return [...(items || [])].sort(
    (a, b) => (a?.sequence ?? 0) - (b?.sequence ?? 0),
  )
}

// "Undo last" removes the latest unsent item by identity, not the card nearest
// whatever the collector happens to be looking at. Sent items and items already
// on the wire are skipped.
/** Latest capture already sent to the scan queue (Live scan sends as it goes). */
export function latestSentItem(items) {
  let best = null
  for (const item of items || []) {
    if (!item || item.scanStatus !== 'done' || !item.scanJobId) continue
    if (!best || (item.sequence ?? 0) > (best.sequence ?? 0)) best = item
  }
  return best
}

// Live scan sends captures as they are taken (pages/LiveScanCapture.jsx): a capture
// goes up once it is AUTO_SEND_AFTER_MS old, so "Undo last" and "Retake" still
// work on it first, or straight away once AUTO_SEND_BATCH are waiting. The tray
// keeps the last TRAY_KEEP_SENT sent captures in view.
export const AUTO_SEND_AFTER_MS = 6000
export const AUTO_SEND_BATCH = 5
export const TRAY_KEEP_SENT = 12

/** When to send next: ms from `now`, or null when nothing is waiting. */
export function autoSendDelay(items, now) {
  const waiting = (items || []).filter(item => item && (!item.scanStatus || item.scanStatus === 'idle'))
  if (!waiting.length) return null
  if (waiting.length >= AUTO_SEND_BATCH) return 0
  const oldest = Math.min(...waiting.map(item => Number(item.stagedAt) || now))
  return Math.max(0, oldest + AUTO_SEND_AFTER_MS - now)
}

/** Sent captures beyond the newest TRAY_KEEP_SENT, oldest first: they leave the tray. */
export function sentOverflow(items) {
  const sent = (items || []).filter(item => item?.scanStatus === 'done' && item.scanJobId)
    .sort((a, b) => (a.sequence ?? 0) - (b.sequence ?? 0))
  return sent.slice(0, Math.max(0, sent.length - TRAY_KEEP_SENT))
}

export function latestUnsentItem(items) {
  let best = null
  for (const item of items || []) {
    if (!item) continue
    if (item.scanStatus === 'done' || item.scanStatus === 'uploading') continue
    if (item.status === 'uploading') continue
    if (!best || (item.sequence ?? 0) > (best.sequence ?? 0)) best = item
  }
  return best
}

// Names one photo of one tray slot to the server, so a send repeated after a lost
// response (or after leaving the page mid-send) is recognised instead of stored
// twice. A retake keeps the slot's id but is staged anew, so it is a new photo.
export function captureUploadId(item) {
  return `${item.id}:${item.stagedAt ?? 0}`
}

// One frozen snapshot is the only source for files, rotations, geometry and
// item ids in a submission. Callers must not rebuild any of them from visible
// indices.
export function buildTraySubmission(items) {
  const snapshot = Object.freeze(
    sortTrayItems(items).map(item => Object.freeze({
      id: item.id,
      file: item.file,
      sequence: item.sequence,
      captureId: captureUploadId(item),
      rotationCW: normalizeRotation(item.rotationCW),
      geometry: item.geometry ?? null,
      captureDefaults: item.captureDefaults ?? null,
    })),
  )
  const rotations = snapshot.map(item => item.rotationCW)
  const geometries = snapshot.map(item => item.geometry)
  return {
    items: snapshot,
    files: snapshot.map(item => item.file),
    rotations,
    geometries,
    // Live scan: the finish and condition each card was captured with.
    captureDefaults: snapshot.map(item => item.captureDefaults),
    captureIds: snapshot.map(item => item.captureId),
    hasRotationChoice: rotations.some(value => value !== null),
    hasGeometry: geometries.some(value => value != null),
  }
}

// ── Preview provenance ──────────────────────────────────────────────────────
// A tray item starts with the staged phone capture. Once a scan job has stored
// the image and the server can produce a CollectorVision rectified crop, the
// thumbnail may be upgraded to that crop; the upload and recognition still read
// the padded phone capture, so this is presentation only.
//
// `sequence` is the tray item's staging sequence. An update carrying an older
// sequence than the preview already shown is a late response from a superseded
// staging and is refused, so it can never replace a newer preview. A preview
// already showing the crop is never downgraded to the phone capture, and a
// failed fetch passes no url and leaves the current preview untouched.
export function nextPreview({
  current = null,
  url = null,
  source = 'phone',
  sequence = null,
} = {}) {
  const currentSequence = Number.isFinite(current?.sequence) ? current.sequence : null
  const incomingSequence = Number.isFinite(sequence) ? sequence : currentSequence
  if (
    currentSequence != null
    && incomingSequence != null
    && incomingSequence < currentSequence
  ) {
    return current
  }
  if (current?.source === 'cv' && source !== 'cv') return current
  if (!url) return current
  return { url, source: source === 'cv' ? 'cv' : 'phone' }
}

// A CollectorVision crop is produced from the stored image, which already has
// the collector's clockwise rotation baked in, so it is shown unrotated. The
// staged phone capture is still raw and keeps its chosen display rotation.
// Every preview surface (rail slot, inspection sheet) asks this one function.
export function previewRotationDegrees({ rotationCW = null, previewSource = 'phone' } = {}) {
  if (previewSource === 'cv') return 0
  return rotationDegrees(rotationCW)
}

// ── Capture geometry provenance ─────────────────────────────────────────────
// A capture's crop is frozen when the frame is acquired: the padded, integer,
// frame-clamped source rect and the quad that produced it travel together. The
// quad is stored relative to that encoded crop, so a later overlay update, a
// different frame or the tray's visible order can never move it.
export const CAPTURE_GEOMETRY_VERSION = 1
export const CAPTURE_GEOMETRY_SPACE = 'crop-normalized'

const clampUnit = value => Math.min(1, Math.max(0, value))

// Unit contract, deliberately explicit because these two spaces are easy to
// confuse when the caller holds both:
//   quad  — frame-normalised, 0..1 across the whole video frame (what the
//           tracker and detector produce).
//   rect  — native frame pixels, as acquireVideoFrame returns it.
//   frame — native frame pixels ({ width, height }), required: without it there
//           is no way to turn normalised corners into pixels, so a mixed-unit
//           call fails closed instead of sending a collapsed quad.
// The result is crop-relative, 0..1 across `rect`. Points are clamped to the
// crop so the contract's 0..1 range holds even for a corner the video frame
// itself cut off; a quad with no overlap at all is a different capture, not a
// clamped one, and returns null.
export function cropQuadFromFrame(quad, rect, frame) {
  if (!Array.isArray(quad) || quad.length !== 4) return null
  if (!rect || !frame) return null
  const { x, y, width, height } = rect
  if (![x, y, width, height].every(Number.isFinite)) return null
  if (!(width > 0) || !(height > 0)) return null
  const frameWidth = frame.width
  const frameHeight = frame.height
  if (!(frameWidth > 0) || !(frameHeight > 0)) return null
  const pixels = []
  for (const point of quad) {
    if (!Array.isArray(point) || point.length !== 2) return null
    const [u, v] = point
    if (!Number.isFinite(u) || !Number.isFinite(v)) return null
    pixels.push([u * frameWidth, v * frameHeight])
  }
  const xs = pixels.map(([px]) => px)
  const ys = pixels.map(([, py]) => py)
  const overlaps = Math.max(...xs) > x
    && Math.min(...xs) < x + width
    && Math.max(...ys) > y
    && Math.min(...ys) < y + height
  if (!overlaps) return null
  return pixels.map(([px, py]) => [
    clampUnit((px - x) / width),
    clampUnit((py - y) / height),
  ])
}

// Inverse of cropQuadFromFrame: crop-relative quad -> frame pixels. Takes no
// frame size because the rect already carries pixels. Exported so the
// provenance check can prove the mapping round-trips.
export function frameQuadFromCrop(cropQuad, rect) {
  if (!Array.isArray(cropQuad) || cropQuad.length !== 4) return null
  if (!rect) return null
  const { x, y, width, height } = rect
  if (![x, y, width, height].every(Number.isFinite)) return null
  return cropQuad.map(([u, v]) => [x + u * width, y + v * height])
}

// Evidence comes from the same decision and the same acquisition that produced
// the capture; a caller must not fill these from the live overlay afterwards.
// `quad` is frame-normalised and `frame` is the native pixel size of the frame
// it was normalised against; both are required, so mixed units fail closed.
//
// `attemptId` (optional, additive to the v1 contract) names the capture attempt
// this geometry belongs to, so the stored item can be paired with the witness
// frame uploaded for the same attempt. It is omitted when absent or unusable
// rather than replaced with a placeholder.
// The browser's card detector, as recorded with a capture (Debug Mode). It must
// name the model workers/cardDetector.worker.js loads (MODEL_URL);
// scripts/check-live-scan-setup.mjs holds the two together.
export const DETECTOR_MODEL = 'cornelius-2.12'

export function buildCaptureGeometry({
  quad,
  cropRect,
  frame,
  encodedWidth,
  encodedHeight,
  source,
  attemptId = null,
  modelScore = null,
  modelAgeMs = null,
  agreement = null,
  pendingReanchor = false,
  frameEdgeMargin = null,
  quadAspect = null,
  paddingClipped = false,
  // How the capture was taken, for the labelled scan corpus (trigger, hold,
  // the camera's answer at that moment, session, device). Passed through.
  capture = null,
  // Whether to keep the `frame` block (the capture's place in its full frame).
  // Live scan sets it from Debug Mode; `frame` itself is always needed for the
  // crop's own quad.
  keepFrameBlock = true,
} = {}) {
  // `quad` is frame-normalised and `frame` is the native pixel size of the
  // frame it was normalised against; see cropQuadFromFrame.
  const cropQuad = cropQuadFromFrame(quad, cropRect, frame)
  if (!cropQuad) return null
  const width = Math.round(Number(encodedWidth))
  const height = Math.round(Number(encodedHeight))
  if (!(width > 0) || !(height > 0)) return null
  const attempt = typeof attemptId === 'string' ? attemptId.trim() : ''
  return Object.freeze({
    v: CAPTURE_GEOMETRY_VERSION,
    space: CAPTURE_GEOMETRY_SPACE,
    width,
    height,
    quad: Object.freeze(cropQuad.map(point => Object.freeze(point))),
    source,
    ...(ATTEMPT_ID_PATTERN.test(attempt) ? { attemptId: attempt } : {}),
    modelScore,
    modelAgeMs,
    agreement,
    pendingReanchor: Boolean(pendingReanchor),
    frameEdgeMargin,
    quadAspect,
    paddingClipped: Boolean(paddingClipped),
    // Where the upload and the card sit in the full frame, so the frame's
    // snapshot shows which card was taken even with several in view.
    ...(keepFrameBlock && frameBlock(quad, cropRect, frame) ? { frame: frameBlock(quad, cropRect, frame) } : {}),
    ...(capture && typeof capture === 'object' ? { capture } : {}),
  })
}

// The capture's place in its full frame: native size, the uploaded crop's
// rectangle in it, and the card's corners normalised to it. Null when any part
// is unusable (the server would drop it anyway).
export function frameBlock(quad, cropRect, frame) {
  const width = Math.round(Number(frame?.width))
  const height = Math.round(Number(frame?.height))
  if (!(width > 0) || !(height > 0) || !Array.isArray(quad) || quad.length !== 4 || !cropRect) return null
  const rect = {
    x: Math.round(Number(cropRect.x)),
    y: Math.round(Number(cropRect.y)),
    width: Math.round(Number(cropRect.width)),
    height: Math.round(Number(cropRect.height)),
  }
  if (!Object.values(rect).every(value => Number.isFinite(value) && value >= 0)) return null
  const points = quad.map(point => [Number(point?.[0]), Number(point?.[1])])
  if (!points.every(([u, v]) => Number.isFinite(u) && Number.isFinite(v) && u >= 0 && u <= 1 && v >= 0 && v <= 1)) return null
  return {
    width,
    height,
    cropRect: rect,
    quad: points.map(([u, v]) => [Math.round(u * 1e6) / 1e6, Math.round(v * 1e6) / 1e6]),
  }
}

// The multipart field is omitted entirely when every item is "no choice", so a
// batch from today's path sends exactly the fields it always did.
export function rotationPayload(rotations, expectedLength = null) {
  if (!Array.isArray(rotations)) return null
  const normalized = rotations.map(normalizeRotation)
  if (expectedLength != null && normalized.length !== expectedLength) return null
  return normalized.some(value => value !== null) ? normalized : null
}

// Same rule for `capture_geometry`: aligned with the uploaded files, `null` for
// a photo without a frozen crop, and the whole field omitted when every entry
// is null (gallery/manual uploads).
export function geometryPayload(geometries, expectedLength = null) {
  if (!Array.isArray(geometries)) return null
  if (expectedLength != null && geometries.length !== expectedLength) return null
  if (!geometries.some(entry => entry != null)) return null
  return geometries.map(entry => entry ?? null)
}

export function isRailAtEnd({ scrollLeft, clientWidth, scrollWidth }, tolerance = 2) {
  if (!(clientWidth >= 0) || !(scrollWidth >= 0)) return true
  return scrollLeft + clientWidth >= scrollWidth - tolerance
}

export function railEdges({ scrollLeft, clientWidth, scrollWidth }, tolerance = 1) {
  return {
    left: scrollLeft > tolerance,
    right: scrollLeft + clientWidth < scrollWidth - tolerance,
  }
}

// Size of the rotated bounding box, and the unrotated image size that fills it.
// At 90°/270° the contained dimensions swap, so the preview is never clipped by
// the portrait aspect of a card.
export function containedRotatedBox({
  width,
  height,
  rotationCW,
  maxWidth,
  maxHeight,
}) {
  const naturalWidth = Number(width)
  const naturalHeight = Number(height)
  if (!(naturalWidth > 0) || !(naturalHeight > 0)) return null
  if (!(maxWidth > 0) || !(maxHeight > 0)) return null

  const rotated = isQuarterTurn(rotationCW)
  const visualAspect = rotated
    ? naturalHeight / naturalWidth
    : naturalWidth / naturalHeight

  let boxWidth = maxWidth
  let boxHeight = boxWidth / visualAspect
  if (boxHeight > maxHeight) {
    boxHeight = maxHeight
    boxWidth = boxHeight * visualAspect
  }
  return {
    width: boxWidth,
    height: boxHeight,
    imageWidth: rotated ? boxHeight : boxWidth,
    imageHeight: rotated ? boxWidth : boxHeight,
    rotated,
  }
}
