// Guards the card-motion shadow: following the captured card's own texture so
// a recording can say "it left", "that is a different card" or "can't tell".
// Scenes are procedural (textured cards on a playmat or a desk, a moving or a
// fixed camera), so nothing here depends on a collector's photographs; the
// photo-based replay that motivated it lives outside the repository.
//
// The collector's two workflows are the cases that matter:
//   1. Phone: pan from one card to the next. The captured card must be reported
//      gone (or the next card new) and the held card never called new.
//   2. Fixed webcam: card A captured on the left, card B slid in on the right,
//      then A removed. B must be called new while A is still in view, and A's
//      own detections must stay `same`.
// And the hazards: tremor, a focus hunt, a hand over the whole card, a card
// lifted and replaced in the same spot (new) or put back (same).
//
// Negative controls prove the verdicts come from the evidence they claim to:
// without pixels a lost card cannot be re-identified, and a texture-free scene
// gives `unknown`, never `gone`.
// Run with: node scripts/check-card-motion.mjs
import {
  CARD_MOTION_RULE,
  createCardMotion,
  quadIou,
  visibleFraction,
} from '../src/utils/cardMotion.js'
import {
  createCardMotionShadow,
  MOTION_SHADOW_CPU_SHARE,
  MOTION_SHADOW_MAX_FPS,
  motionShadowIntervalMs,
} from '../src/utils/cardMotionShadow.js'

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ── procedural images ────────────────────────────────────────────────────
function prng(seed) {
  let s = seed >>> 0
  return () => {
    s = (s + 0x6d2b79f5) >>> 0
    let t = s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function image(w, h, fill = 0) {
  return { w, h, data: new Float32Array(w * h).fill(fill) }
}

function texture(img, rand, { shapes = 60, lo = 30, hi = 230, noise = 6, x0 = 0, y0 = 0, x1 = img.w, y1 = img.h }) {
  for (let n = 0; n < shapes; n += 1) {
    const cx = x0 + rand() * (x1 - x0)
    const cy = y0 + rand() * (y1 - y0)
    const rx = 4 + rand() * (x1 - x0) * 0.12
    const ry = 4 + rand() * (y1 - y0) * 0.12
    const value = lo + rand() * (hi - lo)
    const round = rand() < 0.5
    for (let y = Math.max(y0, Math.floor(cy - ry)); y < Math.min(y1, Math.ceil(cy + ry)); y += 1) {
      for (let x = Math.max(x0, Math.floor(cx - rx)); x < Math.min(x1, Math.ceil(cx + rx)); x += 1) {
        if (round && ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2 > 1) continue
        img.data[y * img.w + x] = value
      }
    }
  }
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) img.data[y * img.w + x] += (rand() - 0.5) * 2 * noise
  }
}

function card(seed, w = 150, h = 210) {
  const img = image(w, h, 200)
  const rand = prng(seed)
  texture(img, rand, { shapes: 70, x0: 8, y0: 8, x1: w - 8, y1: h - 8 })
  // Fine print: real cards carry detail that blur destroys, which is what
  // makes a blurred exposure useless for re-identification.
  for (let n = 0; n < (w * h) / 12; n += 1) {
    const x = 8 + Math.floor(rand() * (w - 18))
    const y = 8 + Math.floor(rand() * (h - 18))
    const v = rand() < 0.5 ? 15 : 245
    for (let k = 0; k < 3; k += 1) img.data[y * w + x + k] = v
  }
  return img
}

function paste(dst, src, left, top) {
  for (let y = 0; y < src.h; y += 1) {
    const ty = Math.round(top + y)
    if (ty < 0 || ty >= dst.h) continue
    for (let x = 0; x < src.w; x += 1) {
      const tx = Math.round(left + x)
      if (tx < 0 || tx >= dst.w) continue
      dst.data[ty * dst.w + tx] = src.data[y * src.w + x]
    }
  }
}

function sample(img, x, y) {
  const cx = Math.min(img.w - 1.001, Math.max(0, x))
  const cy = Math.min(img.h - 1.001, Math.max(0, y))
  const x0 = cx | 0
  const y0 = cy | 0
  const fx = cx - x0
  const fy = cy - y0
  const i = y0 * img.w + x0
  return (img.data[i] * (1 - fx) + img.data[i + 1] * fx) * (1 - fy)
    + (img.data[i + img.w] * (1 - fx) + img.data[i + img.w + 1] * fx) * fy
}

function boxBlur(frame, w, h, passes = 2) {
  let src = frame
  for (let p = 0; p < passes; p += 1) {
    const out = new Float32Array(w * h)
    for (let y = 1; y < h - 1; y += 1) {
      for (let x = 1; x < w - 1; x += 1) {
        let s = 0
        for (let dy = -1; dy <= 1; dy += 1) for (let dx = -1; dx <= 1; dx += 1) s += src[(y + dy) * w + x + dx]
        out[y * w + x] = s / 9
      }
    }
    src = out
  }
  return src
}

const OUT_W = 240
const OUT_H = 320
const clampByte = v => (v < 0 ? 0 : v > 255 ? 255 : v)

// A camera looking at a static world: (cx, cy) world centre, s world px per output px.
function renderCamera(world, cam, rand, subframes = 1, from = cam) {
  const frame = new Float32Array(OUT_W * OUT_H)
  for (let k = 0; k < subframes; k += 1) {
    const f = (k + 0.5) / subframes
    const cx = from.cx + (cam.cx - from.cx) * f
    const cy = from.cy + (cam.cy - from.cy) * f
    for (let v = 0; v < OUT_H; v += 1) {
      for (let u = 0; u < OUT_W; u += 1) {
        frame[v * OUT_W + u] += sample(world, cx + (u - OUT_W / 2) * cam.s, cy + (v - OUT_H / 2) * cam.s) / subframes
      }
    }
  }
  for (let i = 0; i < frame.length; i += 1) frame[i] = clampByte(frame[i] + (rand() - 0.5) * 6)
  return frame
}

const worldToFrame = (cam, [x, y]) => [((x - cam.cx) / cam.s + OUT_W / 2) / OUT_W, ((y - cam.cy) / cam.s + OUT_H / 2) / OUT_H]
const rectQuad = (left, top, w, h) => [[left, top], [left + w, top], [left + w, top + h], [left, top + h]]
const inside = q => q.every(([x, y]) => x >= 0.015 && x <= 0.985 && y >= 0.015 && y <= 0.985)

// ── a run: frames, a capture, and a late detector ────────────────────────
// `frames[i]` = { gray, cards: {name: quadNorm}, detect: name|null }.
// Detector results are about every 10th frame and arrive 9 frames later.
function run(frames, { captured, captureAt = 6, withPixels = true }) {
  const motion = createCardMotion({ width: OUT_W, height: OUT_H })
  motion.capture(frames[captureAt].gray, captureAt, frames[captureAt].cards[captured])
  const out = { gone: null, verdicts: [], wrongNew: 0, wrongSame: 0, firstNew: null, states: [] }
  for (let i = captureAt + 1; i < frames.length; i += 1) {
    const step = motion.step(frames[i].gray, i)
    out.states.push(step.state)
    if (step.state === 'gone' && out.gone == null) out.gone = i
    const about = i - 9
    if (about > captureAt && about % 10 === 0 && frames[about].detect) {
      const name = frames[about].detect
      const v = motion.judgeDetection(frames[about].cards[name], about, withPixels ? frames[about].gray : null)
      out.verdicts.push({ name, ...v })
      if (v.verdict === 'new' && name === captured) out.wrongNew += 1
      if (v.verdict === 'same' && name !== captured) out.wrongSame += 1
      if (v.verdict === 'new' && name !== captured && out.firstNew == null) out.firstNew = i
    }
  }
  return out
}

// ── scenes ───────────────────────────────────────────────────────────────
function playmat(seed) {
  const world = image(1400, 900, 60)
  const rand = prng(seed)
  texture(world, rand, { shapes: 260, lo: 25, hi: 110, noise: 4 })
  return world
}

function phoneScene({ seed, path, focusBurst = null, flashAt = null, flat = false }) {
  const rand = prng(seed + 99)
  const world = flat ? image(1400, 900, 120) : playmat(seed)
  const cards = { a: flat ? image(300, 420, 120) : scaleUp(card(seed + 1)), b: flat ? image(300, 420, 120) : scaleUp(card(seed + 2)) }
  const placed = { a: [450, 450], b: [950, 450] }
  for (const [name, [cx, cy]] of Object.entries(placed)) paste(world, cards[name], cx - 150, cy - 210)
  const frames = []
  let previous = null
  for (let i = 0; i < path.length; i += 1) {
    const cam = { ...path[i], s: 1.6 }
    const speed = previous ? Math.hypot(cam.cx - previous.cx, cam.cy - previous.cy) / cam.s : 0
    let gray = renderCamera(world, cam, rand, speed > 4 ? 3 : 1, previous || cam)
    if (focusBurst && i >= focusBurst[0] && i < focusBurst[1]) gray = boxBlur(gray, OUT_W, OUT_H, focusBurst[2] ?? 3)
    // A blown-out exposure: every tracked point is lost for that one frame.
    if (flashAt === i) gray = new Float32Array(OUT_W * OUT_H).fill(250)
    const quads = {}
    for (const [name, [cx, cy]] of Object.entries(placed)) {
      quads[name] = rectQuad(cx - 150, cy - 210, 300, 420).map(p => worldToFrame(cam, p))
    }
    const eligible = Object.keys(quads).filter(name => inside(quads[name]))
    const detect = speed > 14 ? null : eligible.length ? eligible[0] : null
    frames.push({ gray, cards: quads, detect })
    previous = cam
  }
  return frames
}

function scaleUp(src) {
  const out = image(300, 420)
  for (let y = 0; y < 420; y += 1) for (let x = 0; x < 300; x += 1) out.data[y * 300 + x] = sample(src, x / 2, y / 2)
  return out
}

function desk(seed) {
  const img = image(OUT_W, OUT_H, 150)
  const rand = prng(seed)
  for (let i = 0; i < img.data.length; i += 1) img.data[i] += (rand() - 0.5) * 4
  return img
}

// Fixed camera: `placements(i)` lists [name, left, top] in output pixels; `hand(i)`
// optionally covers an ellipse [cx, cy, rx, ry]; `detectOrder` alternates eligible cards.
function fixedScene({ seed, frames: count, placements, hand = () => null, cards }) {
  const rand = prng(seed + 7)
  const base = desk(seed)
  const out = []
  for (let i = 0; i < count; i += 1) {
    const img = { w: OUT_W, h: OUT_H, data: Float32Array.from(base.data) }
    const quads = {}
    for (const [name, left, top] of placements(i)) {
      paste(img, cards[name], left, top)
      quads[name] = rectQuad(left / OUT_W, top / OUT_H, cards[name].w / OUT_W, cards[name].h / OUT_H)
    }
    const cover = hand(i)
    const covered = new Set()
    if (cover) {
      const [hx, hy, rx, ry] = cover
      for (let y = 0; y < OUT_H; y += 1) {
        for (let x = 0; x < OUT_W; x += 1) {
          if (((x - hx) / rx) ** 2 + ((y - hy) / ry) ** 2 <= 1) img.data[y * OUT_W + x] = 105 + 10 * Math.sin(x / 5) * Math.cos(y / 7)
        }
      }
      for (const [name, q] of Object.entries(quads)) {
        const [cx, cy] = [(q[0][0] + q[2][0]) / 2 * OUT_W, (q[0][1] + q[2][1]) / 2 * OUT_H]
        if (((cx - hx) / rx) ** 2 + ((cy - hy) / ry) ** 2 <= 1) covered.add(name)
      }
    }
    for (let k = 0; k < img.data.length; k += 1) img.data[k] = clampByte(img.data[k] + (rand() - 0.5) * 6)
    const eligible = Object.keys(quads).filter(name => inside(quads[name]) && !covered.has(name))
    // A real detector flips between visible cards; alternate per detection.
    const detect = eligible.length ? eligible[Math.floor(i / 10) % eligible.length] : null
    out.push({ gray: img.data, cards: quads, detect })
  }
  return out
}

const hold = (cx, n, jitter, seed) => {
  const rand = prng(seed)
  let wx = 0
  let wy = 0
  return Array.from({ length: n }, () => {
    wx = wx * 0.9 + (rand() - 0.5) * jitter
    wy = wy * 0.9 + (rand() - 0.5) * jitter
    return { cx: cx + wx, cy: 450 + wy }
  })
}
const pan = (from, to, n) => Array.from({ length: n }, (_, i) => {
  const t = (i + 1) / n
  const e = t * t * (3 - 2 * t)
  return { cx: from + (to - from) * e, cy: 450 }
})

// ── 1. phone: pan from the captured card to the next ─────────────────────
{
  const frames = phoneScene({ seed: 11, path: [...hold(450, 30, 3, 1), ...pan(450, 950, 24), ...hold(950, 50, 3, 2)] })
  const r = run(frames, { captured: 'a' })
  check('phone pan: the captured card is reported gone after the pan', r.gone != null && r.gone > 30, `gone=${r.gone}`)
  check('phone pan: the held card is never called new', r.wrongNew === 0, JSON.stringify(r.verdicts.filter(v => v.name === 'a' && v.verdict === 'new')))
  check('phone pan: the next card is called new', r.firstNew != null, JSON.stringify(r.verdicts))
  check('phone pan: the next card is never called the captured one', r.wrongSame === 0)
  check('phone pan: the held card is recognised before the pan',
    r.verdicts.some(v => v.name === 'a' && v.verdict === 'same'))
}

// ── 2. phone: hold with tremor, and a focus hunt ─────────────────────────
{
  const frames = phoneScene({ seed: 12, path: hold(450, 120, 6, 3) })
  const r = run(frames, { captured: 'a' })
  check('phone tremor: never gone', r.gone == null, `gone=${r.gone}`)
  check('phone tremor: never new', r.wrongNew === 0)
  check('phone tremor: recognised as the same card', r.verdicts.filter(v => v.verdict === 'same').length >= 8)
}
{
  // The tracker drops out for one blown-out frame and the next detection lands
  // on a blurred exposure: the photo-based replay's failure, reproduced.
  const frames = phoneScene({ seed: 13, path: hold(450, 80, 3, 4), focusBurst: [30, 34, 10], flashAt: 29 })
  const r = run(frames, { captured: 'a' })
  check('focus hunt: a blurred exposure never calls the held card new', r.wrongNew === 0, JSON.stringify(r.verdicts))
  check('focus hunt: never gone', r.gone == null)
  check('focus hunt: the card is recognised again after the hunt',
    r.verdicts.slice(-3).every(v => v.verdict === 'same'), JSON.stringify(r.verdicts))
}

// ── 3. fixed webcam: B slides in beside A, then A is lifted under a hand ─
{
  // Two cards side by side must fit the frame without overlapping.
  const cards = { a: card(21, 100, 140), b: card(22, 100, 140) }
  const frames = fixedScene({
    seed: 14,
    frames: 150,
    cards,
    placements: i => {
      const out = []
      if (i < 80) out.push(['a', 10, 90])
      if (i >= 36) out.push(['b', i < 54 ? 240 - (i - 36) / 18 * (240 - 130) : 130, 90])
      return out
    },
    hand: i => (i >= 72 && i < 88 ? [60, 160, 58, 90] : null),
  })
  const r = run(frames, { captured: 'a' })
  check('two in view: B is called new', r.firstNew != null, JSON.stringify(r.verdicts))
  check('two in view: B is called new while A is still on the table', r.firstNew != null && r.firstNew < 80, `firstNew=${r.firstNew}`)
  check('two in view: A is never called new', r.wrongNew === 0, JSON.stringify(r.verdicts))
  check('two in view: B is never called A', r.wrongSame === 0)
  check('two in view: A keeps being recognised while both are visible',
    r.verdicts.some(v => v.name === 'a' && v.verdict === 'same'))
}

// ── 4. fixed webcam: occlusion and in-place replacement ──────────────────
{
  const cards = { a: card(31), b: card(32) }
  const coverAll = i => (i >= 30 && i < 54 ? [120, 160, 115, 150] : null)
  const back = fixedScene({ seed: 15, frames: 110, cards, placements: () => [['a', 45, 55]], hand: coverAll })
  const r = run(back, { captured: 'a' })
  check('full cover: the card under the hand is never called new', r.wrongNew === 0, JSON.stringify(r.verdicts))
  check('full cover: it is re-identified by its own patches afterwards',
    r.verdicts.some(v => v.verdict === 'same' && v.reason === 'patch-reid'), JSON.stringify(r.verdicts))
  check('full cover: never gone', r.gone == null)

  // Negative control: the same scene without pixels cannot re-identify, so the
  // patch path, not geometry, is what recognised the card.
  const blind = run(back, { captured: 'a', withPixels: false })
  check('control: without pixels a lost card is never re-identified',
    !blind.verdicts.some(v => v.reason === 'patch-reid'), JSON.stringify(blind.verdicts))

  const replace = fixedScene({ seed: 16, frames: 110, cards, placements: i => [[i < 40 ? 'a' : (i < 52 ? null : 'b'), 45, 55]].filter(p => p[0]) })
  const swapped = run(replace, { captured: 'a' })
  check('in-place swap: the new card in the old spot is called new',
    swapped.verdicts.some(v => v.name === 'b' && v.verdict === 'new'), JSON.stringify(swapped.verdicts))
  check('in-place swap: never called the captured card', swapped.wrongSame === 0)

  const putBack = fixedScene({ seed: 17, frames: 110, cards, placements: i => [[i < 40 || i >= 52 ? 'a' : null, 45, 55]].filter(p => p[0]) })
  const returned = run(putBack, { captured: 'a' })
  check('lift and put back: the same card is recognised, not called new', returned.wrongNew === 0, JSON.stringify(returned.verdicts))
}

// ── 5. control: no texture, no evidence ──────────────────────────────────
{
  const frames = phoneScene({ seed: 18, path: [...hold(450, 20, 3, 5), ...pan(450, 950, 24), ...hold(950, 30, 3, 6)], flat: true })
  const r = run(frames, { captured: 'a' })
  check('control: a texture-free scene is never reported gone', r.gone == null, `gone=${r.gone}`)
  check('control: a texture-free scene reports unknown', r.states.includes('unknown'))
}

// ── 6. geometry helpers ──────────────────────────────────────────────────
{
  const q = [[0, 0], [100, 0], [100, 100], [0, 100]]
  check('visible: fully inside is 1', Math.abs(visibleFraction(q, 200, 200) - 1) < 1e-9)
  check('visible: half outside is 0.5', Math.abs(visibleFraction(q.map(([x, y]) => [x - 50, y]), 200, 200) - 0.5) < 1e-9)
  check('visible: fully outside is 0', visibleFraction(q.map(([x, y]) => [x - 300, y]), 200, 200) === 0)
  check('iou: identical quads overlap fully', quadIou(q, q, 200, 200) > 0.95)
  check('iou: disjoint quads do not overlap', quadIou(q, q.map(([x, y]) => [x + 150, y]), 200, 200) === 0)
}

// ── 7. the shadow wrapper ────────────────────────────────────────────────
{
  const events = []
  let clock = 1000
  const shadow = createCardMotionShadow({ onEvent: (type, payload) => events.push({ type, ...payload }), now: () => clock })
  const frames = phoneScene({ seed: 19, path: [...hold(450, 20, 2, 7), ...pan(450, 950, 24), ...hold(950, 40, 2, 8)] })
  check('shadow: refuses a seed without a quad', shadow.seed({ gray: frames[5].gray, width: OUT_W, height: OUT_H, quad: null }) === false)
  shadow.seed({ gray: frames[5].gray, width: OUT_W, height: OUT_H, quad: frames[5].cards.a, attemptId: 'att-1', frameTime: 5 })
  check('shadow: seeding records a motion-seed event', events[0]?.type === 'motion-seed' && events[0].attemptId === 'att-1')
  check('shadow: every event names its rule', events.every(e => e.rule === CARD_MOTION_RULE))
  check('shadow: a detection about a frame before the capture is ignored',
    shadow.judge({ corners: frames[5].cards.a, sourceAt: clock - 50 }) === null)
  check('shadow: a repeated exposure is not a new observation',
    shadow.observe({ gray: frames[5].gray, width: OUT_W, height: OUT_H, frameTime: 5 }) === null)
  clock += 10
  check('shadow: the frame budget skips a frame that comes too soon',
    shadow.observe({ gray: frames[6].gray, width: OUT_W, height: OUT_H, frameTime: 6 }) === null)
  const postedAt = new Map()
  for (let i = 6; i < frames.length; i += 1) {
    clock += 50
    postedAt.set(i, clock)
    shadow.observe({ gray: frames[i].gray, width: OUT_W, height: OUT_H, frameTime: i })
    const about = i - 6
    if (about > 6 && frames[about].detect) shadow.judge({ corners: frames[about].cards[frames[about].detect], sourceAt: postedAt.get(about) })
  }
  const verdicts = events.filter(e => e.type === 'motion-verdict')
  check('shadow: late detections are judged', verdicts.length >= 5, `${verdicts.length}`)
  check('shadow: a late result is matched to the step it was about', verdicts.every(v => v.lagMs >= 0 && v.lagMs < 50), JSON.stringify(verdicts.map(v => v.lagMs)))
  const would = events.filter(e => e.type === 'motion-would-rearm')
  check('shadow: says "would re-arm" exactly once', would.length === 1, `${would.length}`)
  check('shadow: state changes are recorded, not every step',
    events.filter(e => e.type === 'motion-state').length < 10)
  check('shadow: status follows the shadow', shadow.status.active && shadow.status.wouldRearm != null)
  shadow.observe({ gray: new Uint8Array(10), width: 2, height: 5, frameTime: 9999 })
  const stop = events.find(e => e.type === 'motion-stop')
  check('shadow: a frame-size change stops it and says why', stop?.reason === 'frame-size' && !shadow.active)
  check('shadow: the stop reports its cost', Number.isFinite(stop?.avgStepMs) && stop.steps > 0)
}

// ── 7b. what the first real clips taught ─────────────────────────────────
// Each case below reproduces a failure seen in the collector's own recordings.

// Identity: points that end up on a different card must not make it "the
// captured card". On a binder page a lagging pan re-seeded inside a quad that
// had drifted onto the next pocket; a card that turns into another one in place
// is the same situation with the motion taken out.
{
  const a = card(41, 100, 140)
  const b = card(42, 100, 140)
  const rand = prng(43)
  const base = desk(44)
  const frames = []
  for (let i = 0; i < 110; i += 1) {
    const alpha = Math.min(1, Math.max(0, (i - 20) / 20))
    const img = { w: OUT_W, h: OUT_H, data: Float32Array.from(base.data) }
    const blend = { w: a.w, h: a.h, data: a.data.map((v, k) => v * (1 - alpha) + b.data[k] * alpha) }
    paste(img, blend, 70, 90)
    for (let k = 0; k < img.data.length; k += 1) img.data[k] = clampByte(img.data[k] + (rand() - 0.5) * 6)
    const quad = rectQuad(70 / OUT_W, 90 / OUT_H, 100 / OUT_W, 140 / OUT_H)
    // Only a frame that is clearly one card or the other is a detection of it.
    frames.push({ gray: img.data, cards: { a: quad, b: quad }, detect: alpha <= 0.2 ? 'a' : alpha >= 0.8 ? 'b' : null })
  }
  const r = run(frames, { captured: 'a' })
  check('identity: a different card where the captured one was is never called the captured card',
    r.wrongSame === 0, JSON.stringify(r.verdicts))
  check('identity: it is called new once its own patches say so',
    r.verdicts.some(v => v.name === 'b' && v.verdict === 'new'), JSON.stringify(r.verdicts))
}

// Motion prior: a whip pan of ~50 px per frame, more than LK reaches from a
// standing start. The captured card must still be followed out of view.
{
  const frames = phoneScene({ seed: 45, path: [...hold(450, 20, 2, 10), ...pan(450, 950, 6), ...hold(950, 40, 2, 11)] })
  const r = run(frames, { captured: 'a' })
  check('whip pan: the captured card is followed out of view', r.gone != null, `gone=${r.gone} states=${[...new Set(r.states)]}`)
  // Mid-pan every patch is smeared, so the identity check must wait for the
  // camera to settle instead of declaring the track lost while it is fine.
  const beforeGone = r.states.slice(0, r.states.indexOf('gone'))
  check('whip pan: the card is not lost on the way out', !beforeGone.includes('unknown'), beforeGone.join(','))
  check('whip pan: the next card is never called the captured one', r.wrongSame === 0)
  check('whip pan: the held card is never called new', r.wrongNew === 0)
}

// Still camera: the captured card is covered and removed, and the next card
// appears elsewhere. Its patches are ambiguous (same frame and layout, partly
// the same artwork), so its position is what says it is different — unless the
// patches are decisive, as when the captured card is simply put down elsewhere.
{
  const a = card(51, 100, 140)
  const b = card(51, 100, 140)
  texture(b, prng(52), { shapes: 70, x0: 8, y0: 8, x1: 92, y1: 100 })
  const placements = target => i => {
    const out = []
    if (i < 40) out.push(['a', 10, 90])
    if (i >= 48) out.push([target, 130, 90])
    return out
  }
  const hand = i => (i >= 30 && i < 46 ? [60, 160, 60, 95] : null)
  const elsewhere = fixedScene({ seed: 53, frames: 110, cards: { a, b }, placements: placements('b'), hand })
  const moved = fixedScene({ seed: 53, frames: 110, cards: { a, b }, placements: placements('a'), hand })
  const r = run(elsewhere, { captured: 'a' })
  check('still camera: a card that appears elsewhere after the captured one is lost is called new',
    r.verdicts.some(v => v.name === 'b' && v.verdict === 'new'), JSON.stringify(r.verdicts))
  check('still camera: that card is never called the captured one', r.wrongSame === 0)
  // The moved case reuses the name 'a' for the card's new spot, so every 'new'
  // there would be wrong: the patches must win over position.
  const back = run(moved, { captured: 'a' })
  check('still camera: the captured card put down elsewhere is still the same card',
    back.wrongNew === 0 && back.verdicts.some(v => v.verdict === 'same' && v.reason === 'patch-reid'),
    JSON.stringify(back.verdicts))
}

// ── 8. the shadow's CPU budget ───────────────────────────────────────────
{
  const floor = 1000 / MOTION_SHADOW_MAX_FPS
  check('budget: no measurement yet runs at the frame cap', motionShadowIntervalMs({}) === floor)
  check('budget: a cheap step stays at the frame cap', motionShadowIntervalMs({ stepMs: 5 }) === floor)
  check('budget: a slow step waits so the shadow keeps its share',
    Math.abs(motionShadowIntervalMs({ stepMs: 30 }) - 30 / MOTION_SHADOW_CPU_SHARE) < 1e-9)
  check('budget: the share bounds the cost at any step time',
    [12, 40, 120].every(ms => ms / motionShadowIntervalMs({ stepMs: ms }) <= MOTION_SHADOW_CPU_SHARE + 1e-9))
  // A clock that charges 60 ms for every reading, so each step "costs" 60 ms and
  // the budget asks for 300 ms between steps while frames arrive every ~33 ms.
  let clock = 0
  const shadow = createCardMotionShadow({ now: () => (clock += 60) })
  const frames = phoneScene({ seed: 23, path: hold(450, 30, 2, 9) })
  shadow.seed({ gray: frames[0].gray, width: OUT_W, height: OUT_H, quad: frames[0].cards.a })
  let stepped = 0
  const startedAt = clock
  for (let i = 1; i < 30; i += 1) {
    clock += 33
    if (shadow.observe({ gray: frames[i].gray, width: OUT_W, height: OUT_H, frameTime: i })) stepped += 1
  }
  const share = (stepped * 60) / (clock - startedAt)
  check('budget: some frames are skipped when steps are slow', stepped > 0 && stepped < 29, `${stepped} of 29`)
  check('budget: step time stays within its share of elapsed time',
    share <= MOTION_SHADOW_CPU_SHARE + 0.02, share.toFixed(3))
  check('budget: the status reports the interval in force', shadow.status.intervalMs > floor, `${shadow.status.intervalMs}`)
}

if (failures) {
  console.error(`${failures} card motion check(s) failed`)
  process.exit(1)
}
console.log(`card motion sanity check passed (${checks} checks)`)
