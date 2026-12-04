// The capture overlay's ring, drawn by the compositor.
//
// The ring is one HTML box (`width` x `height` px, origin at its top-left)
// placed on the card's four corners by a single CSS `matrix3d`: the projective
// map from the box's corners to the quad's. Moving it is then a transform
// animation, which browsers run on the compositor thread at the display's
// refresh rate even while the page's own thread is busy reading camera frames.
// On the lab phone those reads held the thread for ~57 ms at a time, so a ring
// redrawn from JavaScript every animation frame still moved in jumps.
//
// Everything here is pure: the page decides when to move the ring and for how
// long; this module only turns corners into a transform and a glide time.

const EPSILON = 1e-9

function finitePoint(point) {
  return Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1])
}

/**
 * Projective map from the box (0,0)-(width,height) to `corners`, in the order
 * top-left, top-right, bottom-right, bottom-left of the box (Heckbert's
 * square-to-quad, rescaled). Returns `{ a, b, c, d, e, f, g, h }` with
 *   x' = (a x + b y + c) / (g x + h y + 1),  y' = (d x + e y + f) / (g x + h y + 1),
 * or null for a degenerate quad or one that folds over the box (any corner
 * with a non-positive projective weight).
 */
export function quadHomography(corners, width, height) {
  if (!Array.isArray(corners) || corners.length !== 4 || !corners.every(finitePoint)) return null
  if (!(width > 0) || !(height > 0)) return null
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = corners
  const dx1 = x1 - x2
  const dx2 = x3 - x2
  const dx3 = x0 - x1 + x2 - x3
  const dy1 = y1 - y2
  const dy2 = y3 - y2
  const dy3 = y0 - y1 + y2 - y3
  let g = 0
  let h = 0
  if (Math.abs(dx3) > EPSILON || Math.abs(dy3) > EPSILON) {
    const det = dx1 * dy2 - dx2 * dy1
    if (Math.abs(det) < EPSILON) return null
    g = (dx3 * dy2 - dx2 * dy3) / det
    h = (dx1 * dy3 - dx3 * dy1) / det
  }
  // Unit square to quad.
  const a = x1 - x0 + g * x1
  const b = x3 - x0 + h * x3
  const d = y1 - y0 + g * y1
  const e = y3 - y0 + h * y3
  // The four corners' weights are 1, 1+g, 1+g+h, 1+h: all must stay positive,
  // or part of the box is projected through infinity.
  if (!(1 + g > EPSILON) || !(1 + h > EPSILON) || !(1 + g + h > EPSILON)) return null
  // Determinant of the linear part must not vanish (a flat quad).
  if (Math.abs(a * e - b * d) < EPSILON) return null
  // Box pixels to unit square.
  return { a: a / width, b: b / height, c: x0, d: d / width, e: e / height, f: y0, g: g / width, h: h / height }
}

/** Where the map sends box point (x, y). */
export function applyHomography(m, x, y) {
  const w = m.g * x + m.h * y + 1
  return [(m.a * x + m.b * y + m.c) / w, (m.d * x + m.e * y + m.f) / w]
}

/** The CSS value for `transform` (with `transform-origin: 0 0`). */
export function homographyToMatrix3d(m) {
  const n = value => (Math.abs(value) < 1e-12 ? 0 : Number(value.toPrecision(10)))
  return `matrix3d(${n(m.a)},${n(m.d)},0,${n(m.g)},${n(m.b)},${n(m.e)},0,${n(m.h)},0,0,1,0,${n(m.c)},${n(m.f)},0,1)`
}

/**
 * The box size that maps onto the quad at about 1:1, so the ring's stroke keeps
 * its width: the mean lengths of the quad's top/bottom and left/right sides,
 * in its own corner order (a card listed from another corner, or rotated,
 * still gets a box of its own proportions).
 */
export function quadBoxSize(corners) {
  if (!Array.isArray(corners) || corners.length !== 4 || !corners.every(finitePoint)) return null
  const side = (p, q) => Math.hypot(q[0] - p[0], q[1] - p[1])
  const [p0, p1, p2, p3] = corners
  const width = (side(p0, p1) + side(p3, p2)) / 2
  const height = (side(p1, p2) + side(p0, p3)) / 2
  if (!(width > 1) || !(height > 1)) return null
  return { width, height }
}

// The box is resized (one jump-free re-base) when the card's size on screen
// has drifted this far from it, so the ring's stroke never grows or shrinks
// visibly with distance.
export const RING_REBASE_MIN = 0.6
export const RING_REBASE_MAX = 1.7

/** Whether the box must be re-based for a quad of this size. */
export function ringNeedsRebase(box, size) {
  if (!box || !size) return true
  const sx = size.width / box.width
  const sy = size.height / box.height
  return !(sx >= RING_REBASE_MIN && sx <= RING_REBASE_MAX && sy >= RING_REBASE_MIN && sy <= RING_REBASE_MAX)
}

// The glide to each new position lasts about as long as the gap until the next
// one, a little longer so the ring is still moving when the next sample
// retargets it (no stop-start), within bounds.
export const RING_GLIDE_STRETCH = 1.2
export const RING_GLIDE_MIN_MS = 40
export const RING_GLIDE_MAX_MS = 260

/** Running estimate of the gap between quad samples. */
export function nextSampleGapMs(previousMs, gapMs) {
  if (!Number.isFinite(gapMs) || gapMs <= 0) return previousMs
  const clamped = Math.min(1000, gapMs)
  return Number.isFinite(previousMs) ? previousMs * 0.7 + clamped * 0.3 : clamped
}

/** Glide length for the next move, from the sample-gap estimate. */
export function ringGlideMs(sampleGapMs) {
  const base = Number.isFinite(sampleGapMs) ? sampleGapMs : 1000 / 30
  return Math.round(Math.min(RING_GLIDE_MAX_MS, Math.max(RING_GLIDE_MIN_MS, base * RING_GLIDE_STRETCH)))
}

// Retargeting. Every new quad used to cancel the running glide and start a new
// one. On the webcam PC the tracker reports ~100 times a second, and each restart
// resumes from the page's idea of where the ring is, which can trail what the
// compositor already drew: the ring stepped back and forth on a card that was
// not moving (2026-12-02, Seel held still for 18 s, detector corners steady to
// 0.001 of the frame). So a new target is taken only when it has moved more
// than RING_DEADBAND_PX, and at most every RING_RETARGET_MIN_MS; the glide is
// then at least that long, so the ring keeps moving between retargets.
export const RING_DEADBAND_PX = 1
export const RING_RETARGET_MIN_MS = 60

/** Largest corner distance between two quads, in their own units. */
export function quadMove(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== 4 || b.length !== 4) return Infinity
  let max = 0
  for (let i = 0; i < 4; i += 1) max = Math.max(max, Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]))
  return max
}

/**
 * Should the ring glide to `target` now? `current` is the target it is gliding
 * to (or resting at), `lastAt` when that glide started.
 */
export function ringRetargetDecision({
  target, current, now, lastAt,
  deadbandPx = RING_DEADBAND_PX, minIntervalMs = RING_RETARGET_MIN_MS,
}) {
  if (!current) return { retarget: true, reason: 'first' }
  if (quadMove(target, current) <= deadbandPx) return { retarget: false, reason: 'still' }
  if (Number.isFinite(lastAt) && now - lastAt < minIntervalMs) return { retarget: false, reason: 'too-soon' }
  return { retarget: true, reason: 'moved' }
}
