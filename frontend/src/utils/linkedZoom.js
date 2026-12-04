// Gesture maths for the linked scan/candidate zoom in ScanReview.
//
// Deliberately pure and DOM-free apart from reading numbers off a box, so the
// rules below can be checked without a touchscreen (scripts/check-linked-zoom.mjs)
// and so the component only has to translate pointer events into these calls.
//
// Coordinate convention: every position is a fraction of ONE card frame —
// (0, 0) top-left, (1, 1) bottom-right — because both cards share a single
// zoom state and identical frames. A zoom state is { scale, x, y }, where
// (x, y) is the transform origin: the point of the image that stays put while
// the image scales about it. An image point p therefore renders at
//     s * p + o * (1 - s)
// in frame fractions, which is the identity every function below inverts.

export const MIN_ZOOM = 1
export const MAX_ZOOM = 6

// At 1x there is nothing to anchor, so the focus is reset to the middle. One
// shared object so a reset does not churn renders when already at identity.
export const IDENTITY_ZOOM = Object.freeze({ scale: 1, x: 0.5, y: 0.5 })

export const clamp01 = value => Math.min(1, Math.max(0, value))
export const clampScale = scale => Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale))

// Client coordinates (pointer events) to frame fractions. Not clamped: a
// pinch midpoint may legitimately sit just outside the card, and clamping it
// would drag the anchored point away from the fingers.
export const frameFraction = (point, box) => ({
  x: (point.x - box.left) / box.width,
  y: (point.y - box.top) / box.height,
})

export const pointerDistance = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
export const pointerMidpoint = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })

// The image point (fraction) currently rendered under `fraction`.
export function imagePointAt(state, fraction) {
  return {
    x: (fraction.x + state.x * (state.scale - 1)) / state.scale,
    y: (fraction.y + state.y * (state.scale - 1)) / state.scale,
  }
}

// Where an image point lands on screen (frame fractions). The inverse of
// imagePointAt, and the assertion that matters for every gesture: the point
// you started on is still under your fingers.
export function renderedAt(state, imagePoint) {
  return {
    x: state.scale * imagePoint.x + state.x * (1 - state.scale),
    y: state.scale * imagePoint.y + state.y * (1 - state.scale),
  }
}

// Wheel zoom. Keeps whatever is under the pointer under the pointer, but
// blends the focus toward it by how much of the zoom is new, so a slow scroll
// drifts gently instead of snapping to each pointer position.
export function zoomAt(state, factor, originX, originY) {
  const scale = clampScale(state.scale * factor)
  if (scale === state.scale) return state
  if (scale === MIN_ZOOM) return IDENTITY_ZOOM
  const weight = 1 - state.scale / scale
  return {
    scale,
    x: clamp01(state.x + (originX - state.x) * weight),
    y: clamp01(state.y + (originY - state.y) * weight),
  }
}

// Click / double-tap zoom. One deliberate "look here", so the point clicked
// becomes the fixed point of the magnification exactly rather than being
// drifted toward as the wheel does.
export function focusOn(state, factor, clickX, clickY) {
  const scale = clampScale(state.scale * factor)
  if (scale === state.scale) return state
  const image = imagePointAt(state, { x: clickX, y: clickY })
  return { scale, x: clamp01(image.x), y: clamp01(image.y) }
}

// Drag to pan. For scale s about origin o on a frame of width W, shifting the
// origin by d moves the content by W*d*(s - 1), so d = dragFraction / (s - 1)
// makes the card follow the finger rather than lag behind it. Floored below
// 1.5x: as the scale approaches 1 the divisor approaches zero and the smallest
// drag would fling the focus across the whole card.
export function pan(state, dxFraction, dyFraction) {
  if (state.scale === MIN_ZOOM) return state
  const travel = Math.max(state.scale - 1, 0.5)
  return {
    ...state,
    x: clamp01(state.x - dxFraction / travel),
    y: clamp01(state.y - dyFraction / travel),
  }
}

// ─── Pinch ──────────────────────────────────────────────────────────────────
//
// A pinch is one gesture with a fixed reference: the image point under the
// starting midpoint must stay under the moving midpoint, while the scale
// follows the change in finger separation. Capturing that reference once at
// the start (rather than re-deriving it each move) is what makes a pinch feel
// anchored instead of elastic — and what makes "lift one finger" a no-op for
// the scale, because nothing is recomputed until both fingers report again.
export function beginPinch(state, a, b, box) {
  const midpoint = frameFraction(pointerMidpoint(a, b), box)
  return {
    scale: state.scale,
    x: state.x,
    y: state.y,
    // Guarded so two pointers landing on the same pixel cannot divide by zero.
    distance: Math.max(pointerDistance(a, b), 1e-6),
    midX: midpoint.x,
    midY: midpoint.y,
    // Captured once: the frame does not move during a gesture, and keeping it
    // on the session means every move is measured against the same geometry.
    box: { left: box.left, top: box.top, width: box.width, height: box.height },
  }
}

// Next zoom state for the current finger positions. Returns null when there is
// no complete pair — the caller must then leave its state untouched, which is
// exactly what "lifting one pointer does not change the scale" requires.
export function updatePinch(session, a, b) {
  if (!session || !a || !b) return null
  const scale = clampScale(session.scale * (pointerDistance(a, b) / session.distance))
  // Nothing to anchor at 1x, and the identity focus is the middle.
  if (scale === MIN_ZOOM) return IDENTITY_ZOOM

  const anchor = imagePointAt(
    { scale: session.scale, x: session.x, y: session.y },
    { x: session.midX, y: session.midY },
  )
  const midpoint = frameFraction(pointerMidpoint(a, b), session.box)
  const denominator = 1 - scale
  return {
    scale,
    // Solve s*p + o*(1 - s) = midpoint for the new origin.
    x: clamp01((midpoint.x - scale * anchor.x) / denominator),
    y: clamp01((midpoint.y - scale * anchor.y) / denominator),
  }
}
