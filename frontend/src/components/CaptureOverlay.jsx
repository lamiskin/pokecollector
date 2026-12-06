import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { createQuadSmoother, QUAD_GLIDE_MS } from '../utils/quadSmoothing'
import { EDGE_ADVISORY_COPY } from '../utils/edgeAdvisory'
import { OWNED_VIOLET } from '../utils/ownedCue'
import { SET_ASIDE_TEAL } from '../utils/setAside'
import {
  homographyToMatrix3d,
  nextSampleGapMs,
  quadBoxSize,
  quadHomography,
  RING_REBASE_MIN,
  RING_RETARGET_MIN_MS,
  ringGlideMs,
  ringNeedsRebase,
  ringRetargetDecision,
} from '../utils/ringTransform'

/**
 * Capture overlay: one ring, the dim outside it, and the status pill.
 *
 * The ring is a single gold style. It fades up in 120 ms when a card is
 * credible, latches through 300 ms of lost observation, then relaxes over
 * 250 ms. A discontinuity is a cut, never an interpolation: the ring fades out,
 * the geometry swaps at the trough, and it fades back in.
 *
 * Capture confirmation pops: the ring turns thick, glowing green on the captured
 * quad and bounces, the card flashes green and two ripples spread out from it;
 * it holds for most of a second so it registers, then fades. The dock below the
 * preview carries the receipt.
 *
 * The ring itself is an HTML box placed on the card by one CSS matrix3d
 * (utils/ringTransform.js) and moved by transform animations, which the
 * browser runs on the compositor at the display's refresh rate. On the lab
 * phone the page's own thread is held ~57 ms at a time by camera-frame reads,
 * so a ring redrawn from this paint loop moved in visible jumps; the
 * compositor keeps gliding through those stalls. Each new quad starts a linear
 * glide from wherever the ring is to the smoothed target, lasting about one
 * sample gap. The dim outside the card rides on the same box (a wide box
 * shadow), so its edge moves with the ring.
 *
 * There is deliberately no blur (the old soft-focus layer, or backdrop blur
 * behind the pills): a backdrop filter over live video is recomputed on every
 * camera frame, and the collector found the soft-focus layer jarring
 * (2026-12-02).
 *
 * Everything here is presentation only. Capture, hold, corroboration,
 * signatures and diagnostics read the raw quad held by the page.
 */

const GOLD = '#f5c842'
const GREEN = '#22c55e'

// The capture beat: the white bloom fades over CAPTURE_SETTLE_MS (the bounce,
// flash and ripples are the pop, below), the dim lifts over CAPTURE_DIM_FADE_MS, and the green ring holds until
// CAPTURE_HOLD_MS, then fades over CAPTURE_RING_FADE_MS. The page keeps the
// 'captured' phase for the sum (CAPTURE_BEAT_MS in LiveScanCapture.jsx).
const CAPTURE_SETTLE_MS = 230
const CAPTURE_DIM_FADE_MS = 300
const CAPTURE_HOLD_MS = 700
const CAPTURE_RING_FADE_MS = 300
const LOCK_RISE_MS = 120
const LOCK_RELAX_MS = 250
const LOST_LATCH_MS = 300
const HINT_DELAY_MS = 900
const CUT_OUT_MS = 80
const CUT_IN_MS = 120

const OUTSET = 3.4
const RING_STROKE_PX = 2.2
// The capture pop (2026-12-02, "make it pop, the line is quite small"): a thick
// glowing green ring that bounces, a green flash over the card and two ripples
// spreading out from it. All of it is transform/opacity animation, so it runs
// on the compositor; reduced motion keeps only the thick green ring.
const CAPTURE_STROKE_PX = 5.5
// "Already got this one": the ring's head-shake.
const DUPLICATE_SHAKE_MS = 460
// Where the card already is, beyond the last few captures.
const DUPLICATE_WHERE = {
  tray: 'Already in this tray',
  queue: 'Waiting in your scan queue',
}
const CAPTURE_BOUNCE_MS = 420
const CAPTURE_FLASH_MS = 360
const CAPTURE_RIPPLE_MS = 560
const CAPTURE_RIPPLE_GAP_MS = 130
// The card's name pops out above the ring with the capture (when identity knows
// it), then fades with the ring, done before the page ends the 1 s beat.
const LABEL_POP_MS = 460
// The captured card flies into the tray count (2026-12-03): the staged photo
// lifts off the card after the pop has landed and shrinks into the corner
// badge, which bumps as it arrives.
const FLY_DELAY_MS = 380
const FLY_MS = 560
const FLY_BUMP_MS = 260
const LABEL_FADE_DELAY_MS = 620
const LABEL_FADE_MS = 330
// The charge-up while a capture is on its way (the hold, then the frozen-frame
// check and the encode, `charging` from the page): a warm glow builds inside the
// ring and the ring draws in slightly, so the wait reads as the app getting
// ready rather than stuck; the capture pop then releases it. It was first tied
// to the 'holding' phase, which ends 0.46-0.75 s before the capture lands, so
// it was cancelled before anyone saw it (2026-12-02 webcam). A drop shorter than
// CHARGE_BLIP_MS does not restart it; otherwise it eases back over
// CHARGE_RELEASE_MS. Compositor-only, like the pop.
const CHARGE_MAX_OPACITY = 0.4
const CHARGE_SQUEEZE = 0.96
const CHARGE_BLIP_MS = 120
const CHARGE_RELEASE_MS = 180
// Diagnostics: a single placement moving any ring corner by more than this share
// of the preview diagonal is reported as a ring jump.
const RING_JUMP_FRACTION = 0.04
// A card's corner radius is about 5 % of its short side.
const RING_RADIUS_FRACTION = 0.05
// The dim is a box shadow around the ring's box, as wide as the preview's
// diagonal (set when the box is sized; the box maps at about 1:1), so it always
// covers the preview without making an oversized layer. The overlay clips it.
const DIM_COLOR = 'rgb(4,4,10)'
// How dark the outside of a held card gets. 0.5 read as a heavy flash with
// every lock; the soft-focus era showed 0.125 under a blur.
const DIM_OPACITY = 0.3
const ringShadow = color => `0 0 0 1.2px rgba(0,0,0,.4), inset 0 0 0 1.2px rgba(0,0,0,.4), 0 0 9px 2px ${color}80`
const captureShadow = color => `0 0 0 1.5px rgba(0,0,0,.35), inset 0 0 0 1.5px rgba(0,0,0,.35), 0 0 16px 5px ${color}b3, 0 0 34px 10px ${color}4d`
const MIN_CARD_AREA = 0.12

// One pill message per state, cause first. Priority matters: a finished capture
// outranks a stale refusal, and an active refusal outranks the state it
// interrupted. Every key maps to exactly one string; null means the ring alone
// speaks (or the green capture beat, which already reads 'Captured').
const HINTS = {
  nothing: 'Point the camera at a card',
  steady: 'Hold the card steady',
  holding: 'Hold steady',
  size: 'Move closer',
  soft: "Can't confirm the card yet — hold it flat",
  aspect: 'Show the whole card',
  edge: 'Move the card away from the edge',
  rechecking: 'Checking the card…',
  // A card that is inside the frame but close to the border is captured anyway;
  // this is the same pill saying so while the card is still being held.
  edgeAdvisory: EDGE_ADVISORY_COPY,
  // Automatic re-arm is absence-or-explicit, so telling the collector to
  // "move the next card in" describes behaviour the app no longer has.
  waitingForCard: 'Captured — clear the card from view, or press Next card',
}

function resolveHintKey({ visual, reason, tracked, refusal, rechecking, trayFull, edgeAdvisory }) {
  if (visual === 'captured') return null
  // 'disarmed' is the capture that just landed, except when the tray ran out of
  // room and the card was never taken; that state keeps the tray note instead.
  if (reason === 'disarmed') return trayFull ? null : 'waitingForCard'
  if (refusal === 'aspect' || refusal === 'edge') return refusal
  if (rechecking) return 'rechecking'
  // A refusal is about a capture that cannot happen; the advisory is about one
  // that will. The refusal therefore keeps the pill whenever both apply.
  if (edgeAdvisory) return 'edgeAdvisory'
  if (visual === 'tooSmall') return 'size'
  if (visual === 'lost') return 'steady'
  if (visual === 'holding') return 'holding'
  // A tracked card the detector has not confirmed yet is a hold problem, not a
  // not-a-card problem; a confirmed one keeps the plain 'Card detected' pill.
  if (visual === 'tracking' && tracked) return 'steady'
  if (visual === 'none') {
    return reason === 'too-soft' || reason === 'model-unusable' ? 'soft' : 'nothing'
  }
  return null
}

const easeOutCubic = t => 1 - (1 - t) ** 3
const clamp01 = value => (value < 0 ? 0 : value > 1 ? 1 : value)

function outset(points, distance) {
  const cx = (points[0][0] + points[1][0] + points[2][0] + points[3][0]) / 4
  const cy = (points[0][1] + points[1][1] + points[2][1] + points[3][1]) / 4
  const ring = points.map(([x, y]) => {
    const dx = x - cx
    const dy = y - cy
    const length = Math.hypot(dx, dy) || 1
    return [x + (dx / length) * distance, y + (dy / length) * distance]
  })
  return { ring, cx, cy }
}

const CaptureOverlay = forwardRef(function CaptureOverlay({
  quad = null,
  phase,
  tracked = false,
  confirmed = false,
  tooSmall = false,
  cardArea,
  pendingCount = 0,
  trayFull = false,
  reason = null,
  refusal = null,
  rechecking = false,
  edgeAdvisory = false,
  receiptCorners = null,
  captureLabel = null,
  holdDurationMs = 400,
  charging = false,
  // "Already got this one": { key, title, number } while automatic capture holds
  // back from a card identity names as a recent capture.
  duplicate = null,
  // "Already own it": { token, level, strong, title, detail } for a moment after
  // a captured card turned out to be owned (utils/ownedCue.js).
  owned = null,
  // "Set aside": { token, title, detail } for a moment after a captured card
  // matches the collector's set-aside rules (utils/setAside.js). Shown beside
  // the own-it cue, never instead of it.
  setAsideNotice = null,
  // The staged photo of the capture just taken (an object URL), for the flight
  // into the tray count.
  captureThumb = null,
  onRingJump = null,
}, ref) {
  const quadRef = useRef(quad)
  // Diagnostics only: told when the ring moves far between two placements.
  const onRingJumpRef = useRef(onRingJump)
  onRingJumpRef.current = onRingJump
  const [hasQuad, setHasQuad] = useState(Boolean(quad))
  const hasQuadRef = useRef(Boolean(quad))

  const svgRef = useRef(null)
  const ringBoxRef = useRef(null)
  const ringShadeRef = useRef(null)
  const ringFlashRef = useRef(null)
  const ringRippleRef = useRef(null)
  const ringRipple2Ref = useRef(null)
  const popAnimationsRef = useRef([])
  const ringChargeRef = useRef(null)
  const chargeAnimationsRef = useRef([])
  const chargeStateRef = useRef({ active: false, releaseTimer: null })
  const labelRef = useRef(null)
  const labelAnimationsRef = useRef([])
  const flyRef = useRef(null)
  const badgeRef = useRef(null)
  const flyAnimationsRef = useRef([])
  const captureThumbRef = useRef(captureThumb)
  captureThumbRef.current = captureThumb
  const ringLineRef = useRef(null)
  const bloomRef = useRef(null)
  // The compositor ring: its box size, last transform, running glide, shown
  // opacity and colour, and the running estimate of the gap between quads.
  const ringStateRef = useRef({
    box: null,
    transform: '',
    anim: null,
    opacity: -1,
    shade: -1,
    color: null,
    gapMs: undefined,
    placed: null,
    placedBefore: null,
    hiddenAt: null,
    target: null,
    targetAt: null,
  })

  const sizeRef = useRef({ width: 0, height: 0 })
  const pixelRef = useRef([[0, 0], [0, 0], [0, 0], [0, 0]])
  const smootherRef = useRef(null)
  const quadStampRef = useRef(0)
  const quadArrivalRef = useRef(0)
  const paintedStampRef = useRef(-1)
  const lastArrivalRef = useRef(0)
  const blankRef = useRef(false)
  const reducedRef = useRef(false)
  const lastJumpCountRef = useRef(0)
  const lastDrawnRef = useRef(null)
  const cutRef = useRef(null)
  const lostSinceRef = useRef(null)

  const animRef = useRef({
    phase: 'none',
    beatStart: 0,
    lock: 0,
    lockFrom: 0,
    lockTo: 0,
    lockStart: 0,
  })

  const [hint, setHint] = useState('')

  useEffect(() => {
    const media = window.matchMedia('(prefers-reduced-motion: reduce)')
    const sync = event => {
      reducedRef.current = event.matches
      smootherRef.current?.setGlideMs(event.matches ? 0 : QUAD_GLIDE_MS)
    }
    reducedRef.current = media.matches
    media.addEventListener?.('change', sync)
    return () => media.removeEventListener?.('change', sync)
  }, [])

  const writeQuad = useCallback(corners => {
    const next = Array.isArray(corners) && corners.length === 4 ? corners : null
    quadRef.current = next
    quadStampRef.current += 1
    if (next) quadArrivalRef.current = performance.now()
    const present = Boolean(next)
    if (present !== hasQuadRef.current) {
      hasQuadRef.current = present
      setHasQuad(present)
    }
  }, [])

  const setQuad = writeQuad
  useImperativeHandle(ref, () => ({ setQuad }), [setQuad])

  useEffect(() => {
    writeQuad(quad)
  }, [quad, writeQuad])

  const isTooSmall = tooSmall
    || phase === 'tooSmall'
    || (Number.isFinite(cardArea) && cardArea > 0 && cardArea < MIN_CARD_AREA)

  let visual = 'none'
  if (phase === 'captured') visual = 'captured'
  else if (phase === 'lost') visual = 'lost'
  else if (phase === 'tooSmall') visual = 'tooSmall'
  else if (phase === 'holding') visual = 'holding'
  else if (phase === 'locked' || phase === 'tracking') visual = phase
  else if (phase === 'none') visual = 'none'
  else if (hasQuad) {
    if (isTooSmall) visual = 'tooSmall'
    else if (tracked) visual = 'tracking'
    else visual = confirmed ? 'locked' : 'tracking'
  }

  const hintKey = resolveHintKey({ visual, reason, tracked, refusal, rechecking, trayFull, edgeAdvisory })

  useEffect(() => {
    animRef.current.phase = visual
    if (visual === 'captured') animRef.current.beatStart = performance.now()
    // The pop: started once when the capture lands, cleared when it ends.
    const running = popAnimationsRef.current
    popAnimationsRef.current = []
    running.forEach(animation => {
      try { animation.cancel() } catch { /* already gone */ }
    })
    if (visual !== 'captured' || reducedRef.current) return
    const play = (node, keyframes, options) => {
      if (!node || typeof node.animate !== 'function') return
      try {
        popAnimationsRef.current.push(node.animate(keyframes, options))
      } catch {
        // No Web Animations: the thick green ring still shows the capture.
      }
    }
    play(ringLineRef.current, [
      { transform: 'scale(1)', offset: 0 },
      { transform: 'scale(1.1)', offset: 0.32, easing: 'ease-in-out' },
      { transform: 'scale(0.98)', offset: 0.62, easing: 'ease-in-out' },
      { transform: 'scale(1.03)', offset: 1 },
    ], { duration: CAPTURE_BOUNCE_MS, easing: 'ease-out', fill: 'forwards' })
    play(ringFlashRef.current, [
      { opacity: 0.42 },
      { opacity: 0 },
    ], { duration: CAPTURE_FLASH_MS, easing: 'ease-out', fill: 'forwards' })
    ;[ringRippleRef.current, ringRipple2Ref.current].forEach((node, index) => play(node, [
      { transform: 'scale(1)', opacity: 0.85 },
      { transform: `scale(${index === 0 ? 1.38 : 1.6})`, opacity: 0 },
    ], { duration: CAPTURE_RIPPLE_MS, delay: index * CAPTURE_RIPPLE_GAP_MS, easing: 'cubic-bezier(0.2, 0.7, 0.3, 1)', fill: 'both' }))
  }, [visual])

  // The charge-up (see CHARGE_* above).
  useEffect(() => {
    const state = chargeStateRef.current
    // Cancelling must leave the resting look behind: a value written onto the
    // element would come back as a lasting gold glow once its animation ends.
    const stopAll = () => {
      const running = chargeAnimationsRef.current
      chargeAnimationsRef.current = []
      running.forEach(animation => {
        try { animation.cancel() } catch { /* already gone */ }
      })
      if (ringChargeRef.current) ringChargeRef.current.style.opacity = '0'
      if (ringLineRef.current) ringLineRef.current.style.transform = ''
    }
    const clearRelease = () => {
      if (state.releaseTimer != null) window.clearTimeout(state.releaseTimer)
      state.releaseTimer = null
    }
    const play = (node, keyframes, options) => {
      if (!node || typeof node.animate !== 'function') return
      try {
        chargeAnimationsRef.current.push(node.animate(keyframes, { fill: 'forwards', ...options }))
      } catch {
        // No Web Animations: the hold simply shows the steady ring.
      }
    }
    if (visual === 'captured' || reducedRef.current) {
      // The pop takes over from a full charge.
      clearRelease()
      stopAll()
      state.active = false
      return
    }
    if (charging) {
      clearRelease()
      if (state.active) return
      stopAll()
      state.active = true
      const duration = Math.max(120, Number(holdDurationMs) || 400)
      play(ringChargeRef.current, [{ opacity: 0 }, { opacity: CHARGE_MAX_OPACITY }], { duration, easing: 'ease-in' })
      play(ringLineRef.current, [{ transform: 'scale(1)' }, { transform: `scale(${CHARGE_SQUEEZE})` }], { duration, easing: 'ease-in' })
      return
    }
    if (!state.active || state.releaseTimer != null) return
    state.releaseTimer = window.setTimeout(() => {
      state.releaseTimer = null
      state.active = false
      // Ease back from wherever the charge had got to: read it, return the
      // elements to rest, and fade from the read value (never written onto them).
      const glow = ringChargeRef.current
      const line = ringLineRef.current
      const from = {
        opacity: glow ? Number(window.getComputedStyle(glow).opacity) || 0 : 0,
        transform: line ? window.getComputedStyle(line).transform : 'none',
      }
      stopAll()
      play(glow, [{ opacity: from.opacity }, { opacity: 0 }], { duration: CHARGE_RELEASE_MS, easing: 'ease-out', fill: 'none' })
      play(line, [{ transform: from.transform === 'none' ? 'scale(1)' : from.transform }, { transform: 'scale(1)' }],
        { duration: CHARGE_RELEASE_MS, easing: 'ease-out', fill: 'none' })
    }, CHARGE_BLIP_MS)
  }, [charging, visual, holdDurationMs])

  useEffect(() => () => {
    const state = chargeStateRef.current
    if (state.releaseTimer != null) window.clearTimeout(state.releaseTimer)
  }, [])

  // "Already got this one": a little head-shake of the ring, once per card. It
  // uses the separate `translate` property, so it never fights the transform
  // the pop and the charge-up animate.
  const duplicateKey = duplicate?.key ?? null
  useEffect(() => {
    if (!duplicateKey || reducedRef.current) return undefined
    const node = ringLineRef.current
    if (!node || typeof node.animate !== 'function') return undefined
    let shake = null
    try {
      shake = node.animate([
        { translate: '0 0' },
        { translate: '-7px 0', offset: 0.15 },
        { translate: '6px 0', offset: 0.35 },
        { translate: '-4px 0', offset: 0.55 },
        { translate: '3px 0', offset: 0.75 },
        { translate: '0 0' },
      ], { duration: DUPLICATE_SHAKE_MS, easing: 'ease-out' })
    } catch {
      // No Web Animations: the label alone says it.
    }
    return () => {
      try { shake?.cancel() } catch { /* already gone */ }
    }
  }, [duplicateKey])

  // "Already own it": the ring has usually moved on by the time the card is
  // named, so the cue is a violet glow around the whole preview, pulsing twice
  // for the exact printing and once for the looser levels.
  const ownedGlowRef = useRef(null)
  const ownedToken = owned?.token ?? null
  const ownedStrong = Boolean(owned?.strong)
  useEffect(() => {
    const node = ownedGlowRef.current
    if (!ownedToken || !node) return undefined
    if (reducedRef.current || typeof node.animate !== 'function') {
      node.style.opacity = '0.8'
      return () => { node.style.opacity = '0' }
    }
    let pulse = null
    try {
      pulse = node.animate(
        ownedStrong
          ? [{ opacity: 0 }, { opacity: 1, offset: 0.18 }, { opacity: 0.35, offset: 0.42 }, { opacity: 1, offset: 0.6 }, { opacity: 0 }]
          : [{ opacity: 0 }, { opacity: 0.7, offset: 0.25 }, { opacity: 0 }],
        { duration: ownedStrong ? 1400 : 1100, easing: 'ease-out' },
      )
    } catch {
      // The pill alone says it.
    }
    return () => {
      try { pulse?.cancel() } catch { /* already gone */ }
    }
  }, [ownedToken, ownedStrong])

  // The name pop: placed above the captured quad and animated on the
  // compositor; it waits for a name if identity supplies one a moment later.
  useEffect(() => {
    const running = labelAnimationsRef.current
    labelAnimationsRef.current = []
    running.forEach(animation => {
      try { animation.cancel() } catch { /* already gone */ }
    })
    const node = labelRef.current
    if (!node) return
    if (visual !== 'captured' || !captureLabel?.title || !Array.isArray(receiptCorners) || receiptCorners.length !== 4) {
      node.style.opacity = '0'
      return
    }
    const { width, height } = sizeRef.current
    if (!width || !height) return
    const xs = receiptCorners.map(([x]) => x * width)
    const ys = receiptCorners.map(([, y]) => y * height)
    const centre = xs.reduce((sum, x) => sum + x, 0) / 4
    // Above the card, kept inside the preview; inside the top edge when the
    // card fills the frame.
    const top = Math.max(34, Math.min(...ys) - 10)
    node.style.left = `${Math.max(60, Math.min(width - 60, centre)).toFixed(1)}px`
    node.style.top = `${top.toFixed(1)}px`
    node.style.opacity = '1'
    if (reducedRef.current || typeof node.animate !== 'function') return
    try {
      labelAnimationsRef.current.push(node.animate([
        { transform: 'translate(-50%, -40%) scale(0.55)', opacity: 0 },
        { transform: 'translate(-50%, -112%) scale(1.12)', opacity: 1, offset: 0.5 },
        { transform: 'translate(-50%, -100%) scale(1)', opacity: 1 },
      ], { duration: LABEL_POP_MS, easing: 'cubic-bezier(0.2, 0.8, 0.3, 1.2)', fill: 'forwards' }))
      labelAnimationsRef.current.push(node.animate([
        { opacity: 1 },
        { opacity: 0 },
      ], { duration: LABEL_FADE_MS, delay: LABEL_FADE_DELAY_MS, easing: 'ease-in', fill: 'forwards', composite: 'replace' }))
    } catch {
      // No Web Animations: the label shows without the pop.
    }
  }, [visual, captureLabel, receiptCorners])

  // The flight into the tray count: from the captured card's box to the badge.
  useEffect(() => {
    const running = flyAnimationsRef.current
    flyAnimationsRef.current = []
    running.forEach(animation => {
      try { animation.cancel() } catch { /* already gone */ }
    })
    const node = flyRef.current
    if (!node) return
    node.style.opacity = '0'
    const thumb = captureThumbRef.current
    if (visual !== 'captured' || !thumb || reducedRef.current || typeof node.animate !== 'function') return
    if (!Array.isArray(receiptCorners) || receiptCorners.length !== 4) return
    const { width, height } = sizeRef.current
    if (!width || !height) return
    const xs = receiptCorners.map(([x]) => x * width)
    const ys = receiptCorners.map(([, y]) => y * height)
    const left = Math.min(...xs)
    const top = Math.min(...ys)
    const boxWidth = Math.max(...xs) - left
    const boxHeight = Math.max(...ys) - top
    if (boxWidth < 8 || boxHeight < 8) return
    // The badge sits at the top right; aim for its centre, or that corner when
    // it has not rendered yet.
    const badge = badgeRef.current
    const target = badge
      ? { x: badge.offsetLeft + badge.offsetWidth / 2, y: badge.offsetTop + badge.offsetHeight / 2 }
      : { x: width - 28, y: 18 }
    if (node.getAttribute('src') !== thumb) node.setAttribute('src', thumb)
    node.style.left = `${left.toFixed(1)}px`
    node.style.top = `${top.toFixed(1)}px`
    node.style.width = `${boxWidth.toFixed(1)}px`
    node.style.height = `${boxHeight.toFixed(1)}px`
    const dx = target.x - (left + boxWidth / 2)
    const dy = target.y - (top + boxHeight / 2)
    const scale = Math.max(0.05, 26 / Math.max(boxWidth, boxHeight))
    try {
      flyAnimationsRef.current.push(node.animate([
        { transform: 'translate(0, 0) scale(1) rotate(0deg)', opacity: 0, offset: 0 },
        { transform: 'translate(0, 0) scale(1.02) rotate(0deg)', opacity: 1, offset: 0.08 },
        { transform: `translate(${(dx * 0.35).toFixed(1)}px, ${(dy * 0.15 - 18).toFixed(1)}px) scale(${(0.55 + scale * 0.45).toFixed(3)}) rotate(-6deg)`, opacity: 1, offset: 0.45 },
        { transform: `translate(${dx.toFixed(1)}px, ${dy.toFixed(1)}px) scale(${scale.toFixed(3)}) rotate(-12deg)`, opacity: 0.85, offset: 1 },
      ], { duration: FLY_MS, delay: FLY_DELAY_MS, easing: 'cubic-bezier(0.45, 0, 0.2, 1)', fill: 'both' }))
      if (badge) {
        flyAnimationsRef.current.push(badge.animate([
          { transform: 'scale(1)' },
          { transform: 'scale(1.35)', offset: 0.4 },
          { transform: 'scale(1)' },
        ], { duration: FLY_BUMP_MS, delay: FLY_DELAY_MS + FLY_MS - 40, easing: 'ease-out' }))
      }
      // Gone once it lands.
      flyAnimationsRef.current.push(node.animate([{ opacity: 0.85 }, { opacity: 0 }], {
        duration: 120, delay: FLY_DELAY_MS + FLY_MS, fill: 'forwards', composite: 'replace',
      }))
    } catch {
      // No Web Animations: the badge count still goes up.
    }
  }, [visual, receiptCorners])

  // Hint copy appears only after the same problem has persisted 900 ms, so
  // ordinary churn between states never flickers text. The key, not the
  // rendered string, is what has to persist.
  useEffect(() => {
    if (!hintKey) {
      setHint('')
      return undefined
    }
    setHint('')
    const timer = window.setTimeout(() => setHint(HINTS[hintKey]), HINT_DELAY_MS)
    return () => window.clearTimeout(timer)
  }, [hintKey])

  // ── paint ───────────────────────────────────────────────────────────────
  useEffect(() => {
    let frame = 0

    const ring = ringStateRef.current

    const stopRingGlide = () => {
      const running = ring.anim
      ring.anim = null
      if (!running) return
      try {
        running.commitStyles?.()
      } catch {
        // Not rendered: nothing on screen to keep.
      }
      try {
        running.cancel()
      } catch {
        // Already gone.
      }
    }

    // Put the ring on `corners` (overlay pixels), gliding there over `glideMs`
    // on the compositor, or at once when `glideMs` is 0.
    // Diagnostics: a placement that moves the ring by more than RING_JUMP_FRACTION
    // of the preview's diagonal is reported, with whether it went back to where
    // the ring was two placements ago (the signature of flicking between two
    // positions). Captured-beat frames are not placements of a new quad.
    const noteRingJump = (corners, kind) => {
      const { width, height } = sizeRef.current
      const previous = ring.placed
      const before = ring.placedBefore
      // A frame that re-places the same corners (a cut holding still) is not a
      // new placement.
      if (previous && corners.every(([x, y], i) => x === previous[i][0] && y === previous[i][1])) return
      ring.placedBefore = previous
      ring.placed = corners.map(([x, y]) => [x, y])
      const hiddenMs = ring.hiddenAt == null ? null : Math.round(performance.now() - ring.hiddenAt)
      ring.hiddenAt = null
      if (!previous || !width || !height || kind === 'captured' || !onRingJumpRef.current) return
      const diagonal = Math.hypot(width, height)
      const move = (a, b) => Math.max(...a.map(([x, y], i) => Math.hypot(x - b[i][0], y - b[i][1])))
      const jump = move(corners, previous)
      if (jump < RING_JUMP_FRACTION * diagonal) return
      const centre = quad => [
        Number((quad.reduce((s, [x]) => s + x, 0) / 4 / width).toFixed(4)),
        Number((quad.reduce((s, [, y]) => s + y, 0) / 4 / height).toFixed(4)),
      ]
      try {
        onRingJumpRef.current({
          kind,
          jump: Number((jump / diagonal).toFixed(4)),
          from: centre(previous),
          to: centre(corners),
          size: [Number((quadBoxSize(corners)?.width / width).toFixed(4)), Number((quadBoxSize(corners)?.height / height).toFixed(4))],
          backToBefore: before ? move(corners, before) < 0.3 * jump : false,
          hiddenMs,
        })
      } catch {
        // Diagnostics must never break drawing.
      }
    }

    const placeRing = (corners, glideMs, kind = glideMs > 0 ? 'glide' : 'place') => {
      const node = ringBoxRef.current
      if (!node) return
      const size = quadBoxSize(corners)
      if (!size) return
      noteRingJump(corners, kind)
      let glide = glideMs > 0
      if (ringNeedsRebase(ring.box, size)) {
        // A new box size: transforms from the old size cannot be interpolated
        // into it, so this one move is a placement, not a glide.
        stopRingGlide()
        ring.box = { width: size.width, height: size.height }
        node.style.width = `${size.width}px`
        node.style.height = `${size.height}px`
        const radius = `${(RING_RADIUS_FRACTION * Math.min(size.width, size.height)).toFixed(2)}px`
        for (const part of [ringLineRef, ringFlashRef, ringRippleRef, ringRipple2Ref, ringChargeRef]) {
          if (part.current) part.current.style.borderRadius = radius
        }
        if (ringShadeRef.current) {
          // Divided by the smallest scale a box may be shown at before it is
          // re-based, so the shadow still reaches every corner.
          const spread = Math.ceil(Math.hypot(sizeRef.current.width, sizeRef.current.height) / RING_REBASE_MIN) + 8
          ringShadeRef.current.style.borderRadius = radius
          ringShadeRef.current.style.boxShadow = `0 0 0 ${spread}px ${DIM_COLOR}`
        }
        glide = false
      }
      const map = quadHomography(corners, ring.box.width, ring.box.height)
      if (!map) return
      const transform = homographyToMatrix3d(map)
      if (transform === ring.transform && !ring.anim) return
      ring.transform = transform
      if (glide && typeof node.animate === 'function') {
        try {
          stopRingGlide()
          ring.anim = node.animate([{ transform }], { duration: glideMs, easing: 'linear', fill: 'forwards' })
          return
        } catch {
          // No Web Animations: place it directly.
        }
      }
      stopRingGlide()
      node.style.transform = transform
    }

    const styleRing = (opacity, color) => {
      const line = ringLineRef.current
      if (!line) return
      const shown = Math.round(opacity * 200) / 200
      if (shown !== ring.opacity) {
        ring.opacity = shown
        line.style.opacity = String(shown)
      }
      if (color !== ring.color) {
        ring.color = color
        const captured = color === GREEN
        line.style.borderColor = color
        line.style.borderWidth = `${captured ? CAPTURE_STROKE_PX : RING_STROKE_PX}px`
        line.style.boxShadow = captured ? captureShadow(color) : ringShadow(color)
      }
    }

    const styleShade = opacity => {
      const shown = Math.round(opacity * 200) / 200
      if (shown === ring.shade || !ringShadeRef.current) return
      ring.shade = shown
      ringShadeRef.current.style.opacity = String(shown)
    }

    const hideRing = () => {
      styleRing(0, ring.color || GOLD)
      styleShade(0)
      stopRingGlide()
      // The next card is placed where it is, never glided to from here.
      ring.box = null
      ring.transform = ''
      ring.gapMs = undefined
      // The last placement is kept, so a ring that blanks and comes back
      // somewhere else is still reported as a jump (with how long it was gone).
      ring.hiddenAt = performance.now()
      ring.target = null
      ring.targetAt = null
    }

    const toPixels = corners => corners.map(([x, y]) => [x * sizeRef.current.width, y * sizeRef.current.height])

    const paint = now => {
      frame = window.requestAnimationFrame(paint)
      const svg = svgRef.current
      const { width, height } = sizeRef.current
      if (!svg || !width || !height) return

      const anim = animRef.current
      const reduced = reducedRef.current
      const current = anim.phase
      const raw = quadRef.current

      if (!raw) {
        smootherRef.current?.reset()
        paintedStampRef.current = -1
        lastArrivalRef.current = 0
        lastJumpCountRef.current = 0
        lastDrawnRef.current = null
        cutRef.current = null
        lostSinceRef.current = null
        anim.lock = 0
        anim.lockFrom = 0
        anim.lockTo = 0
        if (blankRef.current) return
        blankRef.current = true
        hideRing()
        bloomRef.current?.setAttribute('opacity', '0')
        return
      }

      blankRef.current = false

      const smoother = smootherRef.current || (smootherRef.current = createQuadSmoother({
        glideMs: reduced ? 0 : QUAD_GLIDE_MS,
      }))
      let points
      let arrived = false
      if (paintedStampRef.current !== quadStampRef.current) {
        const gap = lastArrivalRef.current ? quadArrivalRef.current - lastArrivalRef.current : 0
        lastArrivalRef.current = quadArrivalRef.current
        paintedStampRef.current = quadStampRef.current
        points = smoother.sample(raw, gap, now)
        ring.gapMs = nextSampleGapMs(ring.gapMs, gap)
        arrived = true
      } else {
        points = smoother.tick(now)
      }

      // A discontinuity is a cut: hold the old quad, fade the ring out, swap at
      // the trough, fade back in. Never interpolate across the frame.
      if (current !== 'captured'
        && smoother.jumpCount !== lastJumpCountRef.current
        && lastDrawnRef.current) {
        cutRef.current = {
          from: lastDrawnRef.current.map(([x, y]) => [x, y]),
          to: points.map(([x, y]) => [x, y]),
          start: now,
          swapped: false,
        }
      }
      lastJumpCountRef.current = smoother.jumpCount

      let display = points
      let cutOpacity = 1
      const cut = cutRef.current
      if (cut && !reduced) {
        const elapsed = now - cut.start
        if (elapsed < CUT_OUT_MS) {
          display = cut.from
          cutOpacity = 1 - elapsed / CUT_OUT_MS
        } else if (elapsed < CUT_OUT_MS + CUT_IN_MS) {
          display = cut.to
          cutOpacity = (elapsed - CUT_OUT_MS) / CUT_IN_MS
        } else {
          cutRef.current = null
        }
      } else if (cut) {
        cutRef.current = null
      }

      if (current === 'captured' && receiptCorners?.length === 4) {
        display = receiptCorners
      }
      lastDrawnRef.current = display.map(([x, y]) => [x, y])

      const px = pixelRef.current
      for (let i = 0; i < 4; i += 1) {
        px[i][0] = display[i][0] * width
        px[i][1] = display[i][1] * height
      }

      // One ring strength. Lost observations hold for 300 ms before the relax
      // begins.
      const credible = current === 'tracking' || current === 'locked' || current === 'holding'
      let target = credible || current === 'captured' ? 1 : 0
      if (current === 'lost') {
        if (lostSinceRef.current == null) lostSinceRef.current = now
        if (now - lostSinceRef.current < LOST_LATCH_MS) target = 1
      } else {
        lostSinceRef.current = null
      }
      if (reduced) {
        anim.lock = target
        anim.lockTo = target
      } else {
        if (anim.lockTo !== target) {
          anim.lockFrom = anim.lock
          anim.lockTo = target
          anim.lockStart = now
        }
        if (anim.lock !== anim.lockTo) {
          const span = anim.lockTo > anim.lockFrom ? LOCK_RISE_MS : LOCK_RELAX_MS
          const ratio = clamp01((now - anim.lockStart) / span)
          anim.lock = ratio >= 1
            ? anim.lockTo
            : anim.lockFrom + (anim.lockTo - anim.lockFrom) * easeOutCubic(ratio)
        }
      }
      const lock = anim.lock

      if (current === 'captured') {
        const since = now - anim.beatStart
        const beat = clamp01(since / CAPTURE_SETTLE_MS)
        const fade = clamp01((since - CAPTURE_HOLD_MS) / CAPTURE_RING_FADE_MS)
        styleRing((1 - fade) * cutOpacity, GREEN)
        styleShade(DIM_OPACITY * (1 - clamp01(since / CAPTURE_DIM_FADE_MS)))
        bloomRef.current?.setAttribute('opacity', reduced ? '0' : String(
          Math.max(0, 0.13 * (1 - beat * 2.2)).toFixed(3),
        ))
        // The ring sits on the captured quad; the bounce, flash and ripples are
        // compositor animations on its parts (see the pop effect above).
        placeRing(outset(px, OUTSET).ring, 0, 'captured')
      } else {
        styleRing(lock * cutOpacity, GOLD)
        styleShade(DIM_OPACITY * lock)
        bloomRef.current?.setAttribute('opacity', '0')
        if (cutRef.current || !ring.box) {
          // A cut swaps the geometry at its trough; a newly shown ring appears
          // where the card is. Neither glides.
          const placed = outset(px, OUTSET).ring
          placeRing(placed, 0, cutRef.current ? 'cut' : 'appear')
          ring.target = placed
          ring.targetAt = now
        } else if (arrived) {
          // A new quad: glide from wherever the ring is to the smoothed target,
          // over about one sample gap (at least the retarget interval), on the
          // compositor. Sub-pixel changes and retargets faster than the
          // interval are skipped, so a fast tracker cannot restart the glide
          // a hundred times a second (see ringRetargetDecision).
          const target = outset(toPixels(smoother.target), OUTSET).ring
          const decision = ringRetargetDecision({ target, current: ring.target, now, lastAt: ring.targetAt })
          if (decision.retarget) {
            ring.target = target
            ring.targetAt = now
            placeRing(target, reduced ? 0 : ringGlideMs(Math.max(ring.gapMs ?? 0, RING_RETARGET_MIN_MS)))
          }
        }
      }
    }

    frame = window.requestAnimationFrame(paint)
    return () => {
      window.cancelAnimationFrame(frame)
      stopRingGlide()
    }
  }, [receiptCorners])

  useEffect(() => {
    const svg = svgRef.current
    if (!svg || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(entries => {
      const box = entries[0]?.contentRect
      if (!box || !box.width || !box.height) return
      sizeRef.current = { width: box.width, height: box.height }
      svg.setAttribute('viewBox', `0 0 ${box.width} ${box.height}`)
      // The dim's reach depends on the preview size: re-size the ring's box at
      // the next quad.
      ringStateRef.current.box = null
    })
    observer.observe(svg)
    return () => observer.disconnect()
  }, [])

  const visible = visual !== 'none' || hasQuad
  const captured = visual === 'captured'
  const tone = captured
    ? { color: GREEN, border: 'rgba(34,197,94,.45)', bg: 'rgba(5,20,10,.82)' }
    : { color: GOLD, border: 'rgba(245,200,66,.35)', bg: 'rgba(18,14,6,.82)' }
  const pillText = captured
    ? 'Captured'
    : duplicate
      ? 'Next card takes it again'
      : (hint || (visible ? 'Card detected' : ''))

  return (
    <div className="pointer-events-none absolute inset-0 select-none overflow-hidden">
      <svg
        ref={svgRef}
        className="absolute inset-0 block h-full w-full"
        viewBox="0 0 1 1"
        preserveAspectRatio="none"
        aria-hidden="true"
        focusable="false"
      >
        <rect ref={bloomRef} x="0" y="0" width="100%" height="100%" fill="#fff" opacity="0" />
      </svg>

      {/* The ring: one box, placed on the card by a compositor transform. */}
      <div
        ref={ringBoxRef}
        className="pointer-events-none absolute left-0 top-0"
        style={{ width: 0, height: 0, transformOrigin: '0 0', willChange: 'transform' }}
        aria-hidden="true"
      >
        <div
          ref={ringShadeRef}
          className="absolute inset-0"
          style={{ opacity: 0 }}
        />
        <div
          ref={ringChargeRef}
          className="absolute inset-0"
          style={{ background: `radial-gradient(ellipse at center, ${GOLD}00 35%, ${GOLD} 100%)`, opacity: 0 }}
        />
        <div
          ref={ringFlashRef}
          className="absolute inset-0"
          style={{ backgroundColor: GREEN, opacity: 0 }}
        />
        <div
          ref={ringLineRef}
          className="absolute inset-0"
          style={{
            boxSizing: 'border-box',
            border: `${RING_STROKE_PX}px solid ${GOLD}`,
            boxShadow: ringShadow(GOLD),
            transformOrigin: '50% 50%',
            opacity: 0,
          }}
        />
        {[ringRippleRef, ringRipple2Ref].map((rippleRef, index) => (
          <div
            key={index}
            ref={rippleRef}
            className="absolute inset-0"
            style={{
              boxSizing: 'border-box',
              border: `${index === 0 ? 3 : 2}px solid ${GREEN}`,
              transformOrigin: '50% 50%',
              opacity: 0,
            }}
          />
        ))}
      </div>

      {/* The captured card's name, popping out above the ring. */}
      <div
        ref={labelRef}
        className="pointer-events-none absolute left-0 top-0 whitespace-nowrap rounded-full px-3 py-1.5 text-center shadow-[0_6px_22px_rgba(0,0,0,.55)]"
        style={{
          opacity: 0,
          transform: 'translate(-50%, -100%)',
          backgroundColor: GREEN,
          color: '#04140a',
        }}
        aria-hidden="true"
      >
        {captureLabel?.title ? (
          <>
            <span className="text-[15px] font-extrabold leading-none tracking-tight">{captureLabel.title}</span>
            {captureLabel.number ? (
              <span className="ml-1.5 text-[11px] font-semibold leading-none opacity-75">{captureLabel.number}</span>
            ) : null}
          </>
        ) : null}
      </div>

      <div
        ref={ownedGlowRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 rounded"
        style={{ opacity: 0, boxShadow: `inset 0 0 0 3px ${OWNED_VIOLET}, inset 0 0 48px 10px ${OWNED_VIOLET}99` }}
      />

      {/* Below the card count, which owns the top right corner. */}
      <div className="pointer-events-none absolute inset-x-0 top-10 flex flex-col items-center gap-1.5 px-3">
      {owned ? (
        <div
          className="capture-owned-pill inline-flex max-w-full flex-wrap items-baseline justify-center gap-x-1.5 gap-y-0.5 rounded-2xl px-3 py-1.5 text-center text-white shadow-[0_6px_22px_rgba(0,0,0,.55)]"
          style={{ backgroundColor: owned.strong ? OWNED_VIOLET : 'rgba(76,29,149,.88)', border: `1px solid ${OWNED_VIOLET}` }}
        >
          <span className="text-[13px] font-extrabold leading-none tracking-tight">{owned.title}</span>
          {owned.detail ? (
            <span className="text-[11px] font-semibold leading-none opacity-80">{owned.detail}</span>
          ) : null}
        </div>
      ) : null}
      {setAsideNotice ? (
        <div
          className="capture-set-aside-pill inline-flex max-w-full flex-wrap items-baseline justify-center gap-x-1.5 gap-y-0.5 rounded-2xl px-3 py-1.5 text-center text-white shadow-[0_6px_22px_rgba(0,0,0,.55)]"
          style={{ backgroundColor: SET_ASIDE_TEAL, border: `1px solid ${SET_ASIDE_TEAL}` }}
        >
          <span className="text-[13px] font-extrabold leading-none tracking-tight">{setAsideNotice.title}</span>
          {setAsideNotice.detail ? (
            <span className="text-[11px] font-semibold leading-none opacity-90">{setAsideNotice.detail}</span>
          ) : null}
        </div>
      ) : null}
      {duplicate ? (
        <div className="flex justify-center">
          <div
            className="capture-duplicate-pill inline-flex max-w-full flex-wrap items-baseline justify-center gap-x-1.5 gap-y-0.5 rounded-2xl px-3 py-1.5 text-center shadow-[0_6px_22px_rgba(0,0,0,.55)]"
            style={{ backgroundColor: GOLD, color: '#1a1405' }}
          >
            <span className="text-[13px] font-extrabold leading-none tracking-tight">Already got this one</span>
            {duplicate.title ? (
              <span className="text-[11px] font-semibold leading-none opacity-75">
                {duplicate.title}{duplicate.number ? ` ${duplicate.number}` : ''}
              </span>
            ) : null}
            {DUPLICATE_WHERE[duplicate.where] ? (
              <span className="basis-full text-[10.5px] font-semibold leading-tight opacity-75">
                {DUPLICATE_WHERE[duplicate.where]}
              </span>
            ) : null}
          </div>
        </div>
      ) : null}
      </div>

      <img
        ref={flyRef}
        alt=""
        aria-hidden="true"
        className="pointer-events-none absolute left-0 top-0 rounded-[6px] object-cover shadow-[0_8px_24px_rgba(0,0,0,.55)]"
        style={{ opacity: 0, width: 0, height: 0, transformOrigin: '50% 50%', willChange: 'transform, opacity' }}
      />

      {pendingCount > 0 ? (
        <p
          ref={badgeRef}
          className="absolute right-2 top-2 rounded-full bg-black/55 px-2 py-1 text-[10px] font-semibold text-text-primary"
        >
          {pendingCount} {pendingCount === 1 ? 'card' : 'cards'}
        </p>
      ) : null}

      {pillText ? (
        <div className="absolute inset-x-0 bottom-0 flex justify-center px-3 pb-3 pt-8">
          <div
            className="inline-flex items-center gap-2 rounded-full border px-2.5 py-1.5 text-[11.5px] font-medium leading-none shadow-[0_5px_20px_rgba(0,0,0,.55)]"
            style={{ color: tone.color, borderColor: tone.border, backgroundColor: tone.bg }}
          >
            <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-90" />
            <span>{pillText}</span>
          </div>
        </div>
      ) : null}

      <span className="sr-only" role="status" aria-live="polite" aria-atomic="true">
        {captured
          ? `Card captured${captureLabel?.title ? `: ${captureLabel.title}` : ''}.`
          : duplicate
            ? `Already got this one${duplicate.title ? `: ${duplicate.title}` : ''}${DUPLICATE_WHERE[duplicate.where] ? ` (${DUPLICATE_WHERE[duplicate.where].toLowerCase()})` : ''}. Press Next card to take it again.`
            : hint}
      </span>
      <span className="sr-only" role="status" aria-live="assertive" aria-atomic="true">
        {[owned, setAsideNotice]
          .filter(Boolean)
          .map(cue => `${cue.title}${cue.detail ? `, ${cue.detail}` : ''}.`)
          .join(' ')}
      </span>
    </div>
  )
})

export default CaptureOverlay
