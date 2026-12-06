// Card motion in shadow: drives cardMotion.js from the lab page and turns what
// it sees into diagnostic events, without ever touching the presentation latch.
//
// The page hands it the tracker-sized gray frame it already reads, and every
// detector result with the time its source frame was posted. A detector result
// is ~300 ms late, so it is judged against the step that was current when its
// frame was taken, using that step's own pixels from a short ring.
//
// Events (all carry `rule` and the seeding capture's `attemptId`):
// - `motion-seed`      a capture seeded the tracker
// - `motion-state`     present/gone/unknown or tracking/camera/lost changed
// - `motion-verdict`   one detector result judged same/new/unknown
// - `motion-would-rearm` the first time this capture's shadow says "advance",
//                       by `gone` or by `new-card` — the number a recording is
//                       read for, beside the collector's own Next presses
// - `motion-stop`      the shadow ended (next capture, camera stop, toggle off)

import { CARD_MOTION_RULE, createCardMotion } from './cardMotion.js'

export const MOTION_SHADOW_MAX_FPS = 20
export const MOTION_SHADOW_RING = 24
// The shadow shares the main thread with the detector, the box tracker and the
// overlay. On the collector's phone a step measured 10–14 ms (up to ~60), so it
// is held to this share of wall time: a slow step waits longer before the next.
export const MOTION_SHADOW_CPU_SHARE = 0.2
const STEP_EMA = 0.3

/** Minimum time between steps for the measured cost of one step. */
export function motionShadowIntervalMs({
  maxFps = MOTION_SHADOW_MAX_FPS,
  stepMs = null,
  cpuShare = MOTION_SHADOW_CPU_SHARE,
} = {}) {
  const floor = 1000 / maxFps
  if (!Number.isFinite(stepMs) || stepMs <= 0 || !(cpuShare > 0)) return floor
  return Math.max(floor, stepMs / cpuShare)
}

const round = (value, digits = 3) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : null)

export function createCardMotionShadow({
  onEvent = () => {},
  now = () => performance.now(),
  maxFps = MOTION_SHADOW_MAX_FPS,
  ringSize = MOTION_SHADOW_RING,
  cpuShare = MOTION_SHADOW_CPU_SHARE,
} = {}) {
  let stepEma = null
  let tracker = null
  let attemptId = null
  let seededAt = null
  let index = 0
  let lastFrameTime = null
  let lastStepAt = null
  let last = { state: null, mode: null }
  let wouldRearm = null
  let ring = []
  let steps = []          // [{index, at}] for matching late detector results
  let stepMs = { total: 0, count: 0, max: 0 }
  let status = { active: false }

  const emit = (type, payload) => {
    try {
      onEvent(type, { rule: CARD_MOTION_RULE, attemptId, ...payload })
    } catch {
      // A recording failure must never break the page's frame loop.
    }
  }
  const sinceSeed = () => (seededAt == null ? null : Math.round(now() - seededAt))
  const markWouldRearm = (by, extra = {}) => {
    if (wouldRearm) return
    wouldRearm = { by, sinceSeedMs: sinceSeed() }
    emit('motion-would-rearm', { by, sinceSeedMs: wouldRearm.sinceSeedMs, ...extra })
  }
  const refreshStatus = result => {
    status = {
      active: true,
      attemptId,
      state: result?.state ?? last.state,
      mode: result?.mode ?? last.mode,
      visible: result?.visible ?? status.visible ?? null,
      wouldRearm,
      avgStepMs: stepMs.count ? round(stepMs.total / stepMs.count, 1) : null,
      intervalMs: Math.round(motionShadowIntervalMs({ maxFps, stepMs: stepEma, cpuShare })),
    }
  }

  const stop = reason => {
    if (!tracker?.active) return
    emit('motion-stop', {
      reason,
      steps: stepMs.count,
      avgStepMs: stepMs.count ? round(stepMs.total / stepMs.count, 2) : null,
      maxStepMs: round(stepMs.max, 2),
      intervalMs: Math.round(motionShadowIntervalMs({ maxFps, stepMs: stepEma, cpuShare })),
      sinceSeedMs: sinceSeed(),
      wouldRearm,
    })
    tracker.stop()
    ring = []
    steps = []
    status = { active: false }
  }

  return {
    get active() { return Boolean(tracker?.active) },
    get status() { return status },

    seed({ gray, width, height, quad, attemptId: id = null, frameTime = null }) {
      if (!gray || !width || !height || !Array.isArray(quad) || quad.length !== 4) return false
      stop('next-capture')
      if (!tracker || tracker.width !== width || tracker.height !== height) {
        tracker = createCardMotion({ width, height })
      }
      attemptId = id
      seededAt = now()
      index = 0
      lastFrameTime = frameTime
      lastStepAt = seededAt
      last = { state: 'present', mode: 'tracking' }
      wouldRearm = null
      stepMs = { total: 0, count: 0, max: 0 }
      // The cost estimate is the device's, so it carries over between captures.
      const frame = Uint8Array.from(gray)
      ring = [{ index, at: seededAt, gray: frame }]
      steps = [{ index, at: seededAt }]
      const seeded = tracker.capture(frame, index, quad)
      emit('motion-seed', { ...seeded, width, height, quad: quad.map(([x, y]) => [round(x, 4), round(y, 4)]) })
      refreshStatus({ state: 'present', mode: 'tracking', visible: 1 })
      return true
    },

    // One camera frame; returns the step result, or null when it was skipped.
    observe({ gray, width, height, frameTime = null }) {
      if (!tracker?.active || !gray) return null
      if (width !== tracker.width || height !== tracker.height) {
        stop('frame-size')
        return null
      }
      // One exposure is one observation, and the shadow never runs faster than
      // its budget: on a phone it shares the main thread with the page.
      if (frameTime != null && frameTime === lastFrameTime) return null
      const at = now()
      const interval = motionShadowIntervalMs({ maxFps, stepMs: stepEma, cpuShare })
      if (lastStepAt != null && at - lastStepAt < interval) return null
      lastFrameTime = frameTime
      lastStepAt = at
      index += 1
      const frame = Uint8Array.from(gray)
      ring.push({ index, at, gray: frame })
      if (ring.length > ringSize) ring.shift()
      steps.push({ index, at })
      if (steps.length > 120) steps.shift()
      const started = now()
      const result = tracker.step(frame, index)
      const ms = now() - started
      stepEma = stepEma == null ? ms : stepEma * (1 - STEP_EMA) + ms * STEP_EMA
      stepMs.total += ms
      stepMs.count += 1
      stepMs.max = Math.max(stepMs.max, ms)
      if (result.state !== last.state || result.mode !== last.mode) {
        emit('motion-state', {
          state: result.state,
          mode: result.mode,
          from: last.state,
          visible: round(result.visible),
          cardPoints: result.cardPoints,
          scenePoints: result.scenePoints,
          cameraLock: result.cameraLock,
          stepMs: round(ms, 2),
          intervalMs: Math.round(interval),
          sinceSeedMs: sinceSeed(),
        })
        last = { state: result.state, mode: result.mode }
      }
      if (result.state === 'gone') markWouldRearm('gone', { visible: round(result.visible) })
      refreshStatus(result)
      return result
    },

    // One detector result. `sourceAt` is when its frame was posted, on the same
    // clock as `now`. Results about frames before the capture are ignored.
    judge({ corners, sourceAt, usable = true }) {
      if (!tracker?.active || !usable || !Array.isArray(corners) || corners.length !== 4) return null
      if (!Number.isFinite(sourceAt) || sourceAt < seededAt) return null
      let match = null
      for (const step of steps) if (step.at <= sourceAt) match = step
      if (!match) return null
      const pixels = ring.find(entry => entry.index === match.index)?.gray ?? null
      const verdict = tracker.judgeDetection(corners, match.index, pixels)
      emit('motion-verdict', {
        verdict: verdict.verdict,
        reason: verdict.reason,
        iou: round(verdict.iou),
        visible: round(verdict.visible),
        match: round(verdict.match),
        tried: verdict.tried ?? null,
        energy: round(verdict.energy),
        moreCentral: verdict.moreCentral ?? null,
        hadPixels: Boolean(pixels),
        lagMs: Math.round(sourceAt - match.at),
        sinceSeedMs: sinceSeed(),
      })
      if (verdict.verdict === 'new') markWouldRearm('new-card', { iou: round(verdict.iou), reason: verdict.reason })
      refreshStatus(null)
      return verdict
    },

    stop,
  }
}
