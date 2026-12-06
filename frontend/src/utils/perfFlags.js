// How Live scan's capture runs on this device.
//
// These were chosen by interleaved A/B runs on the real phone and the desktop
// webcam (2026-12-02). The winners are fixed:
//
//   encodeWorker     the identity crop is encoded to JPEG in a worker
//                    (helped on both devices)
//   detFromRetained  the detector reads the retained 640 px copy of the frame,
//                    so a detection reads the full video once (helped on both)
//   cam5mp           a phone asks the camera for ~5 MP instead of its maximum
//                    (12 MP on the test phone): the main thread's frame rate
//                    roughly doubled (8.5 -> 18.5 per second) and the identity
//                    round trip fell 622 -> 374 ms, every card still above
//                    1,400 px. A desktop keeps the camera at full size: there
//                    it shrank the card to ~1,030 px.
//
// None changes a capture gate. Nothing is read from storage or the address
// any more; `devicePerf` names what is in force under the old switch names,
// and each capture and diagnostics sample records it (`perf`).

export const CAMERA_5MP_PIXELS = 5_000_000
export const PHONE_PERF = Object.freeze(['cam5mp', 'encodeWorker', 'detFromRetained'])
export const DESKTOP_PERF = Object.freeze(['encodeWorker', 'detFromRetained'])

/**
 * A phone, for the defaults: a touch-first screen or a mobile browser. A desktop
 * with a touch screen still has a fine primary pointer.
 */
export function isPhoneLike({ matchMedia = null, userAgent = '' } = {}) {
  try {
    if (matchMedia?.('(pointer: coarse)')?.matches) return true
  } catch {
    // No media queries: fall back to the browser's name.
  }
  return /Android|iPhone|iPad|iPod|Mobile/i.test(userAgent || '')
}

/** What runs on this device, as the old switch names (for the records). */
export function devicePerf(env = {}) {
  return [...(isPhoneLike(env) ? PHONE_PERF : DESKTOP_PERF)]
}

/**
 * Camera constraints from the track's own capabilities. A phone asks for about
 * 5 MP at the sensor's aspect ratio; a camera already at or below that, and any
 * desktop camera, is left at its maximum.
 */
export function cameraConstraints({ maxWidth, maxHeight, phone = false }) {
  const constraints = {}
  if (maxWidth > 0 && maxHeight > 0) {
    const scale = phone ? Math.min(1, Math.sqrt(CAMERA_5MP_PIXELS / (maxWidth * maxHeight))) : 1
    constraints.width = { ideal: Math.round(maxWidth * scale) }
    constraints.height = { ideal: Math.round(maxHeight * scale) }
  }
  return constraints
}

/**
 * Animation-frame gaps over a window: the main thread's stalls as the collector
 * feels them. `gaps` are milliseconds between consecutive frames.
 */
export function frameGapStats(gaps) {
  const values = (Array.isArray(gaps) ? gaps : []).filter(Number.isFinite).sort((a, b) => a - b)
  if (!values.length) return null
  const at = q => values[Math.min(values.length - 1, Math.floor(q * values.length))]
  return {
    frames: values.length,
    p50: Math.round(at(0.5) * 10) / 10,
    p95: Math.round(at(0.95) * 10) / 10,
    max: Math.round(values[values.length - 1] * 10) / 10,
    over50: values.filter(value => value > 50).length,
  }
}
