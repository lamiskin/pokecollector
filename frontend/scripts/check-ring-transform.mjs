// Guards the compositor ring's geometry (src/utils/ringTransform.js): the CSS
// matrix3d must put the box's corners exactly on the card's corners, refuse
// quads that would fold through infinity, re-base the box before its stroke
// visibly scales, and size each glide to the sample rhythm.
// Run with: node scripts/check-ring-transform.mjs
import { readFileSync } from 'node:fs'
import {
  RING_DEADBAND_PX,
  RING_RETARGET_MIN_MS,
  ringRetargetDecision,
  RING_GLIDE_MAX_MS,
  RING_GLIDE_MIN_MS,
  applyHomography,
  homographyToMatrix3d,
  nextSampleGapMs,
  quadBoxSize,
  quadHomography,
  ringGlideMs,
  ringNeedsRebase,
} from '../src/utils/ringTransform.js'

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

const equal = (name, actual, expected) => check(name, actual === expected, `${actual} !== ${expected}`)

// What a browser does with `transform: matrix3d(...)` and origin 0 0: the 16
// values are column-major; a point (x, y, 0, 1) maps to (X/W, Y/W).
const cssApply = (matrix, x, y) => {
  const v = matrix.slice('matrix3d('.length, -1).split(',').map(Number)
  const X = v[0] * x + v[4] * y + v[12]
  const Y = v[1] * x + v[5] * y + v[13]
  const W = v[3] * x + v[7] * y + v[15]
  return [X / W, Y / W]
}
const near = (p, q, tolerance = 1e-6) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= tolerance

const boxCorners = (w, h) => [[0, 0], [w, 0], [w, h], [0, h]]

// ── corners land on corners ──────────────────────────────────────────────
{
  const quads = {
    'an axis-aligned card': [[40, 30], [190, 30], [190, 240], [40, 240]],
    'a rotated card': [[120, 20], [250, 95], [160, 260], [30, 185]],
    'a card in perspective (top farther away)': [[70, 40], [170, 42], [200, 250], [40, 248]],
    'the recorded Tyrantrum half-card quad, in a 230x307 preview': [[13.8, 36.9], [112.9, 36.1], [115.3, 219.6], [12.0, 216.4]],
  }
  for (const [name, quad] of Object.entries(quads)) {
    const size = quadBoxSize(quad)
    const m = quadHomography(quad, size.width, size.height)
    check(`${name}: a map exists`, m != null)
    if (!m) continue
    const css = homographyToMatrix3d(m)
    const ok = boxCorners(size.width, size.height).every((corner, i) => near(applyHomography(m, ...corner), quad[i])
      && near(cssApply(css, ...corner), quad[i], 1e-4))
    check(`${name}: every box corner lands on its card corner, in CSS too`, ok, css)
    // The box centre lands inside the quad (no fold).
    const centre = cssApply(css, size.width / 2, size.height / 2)
    const xs = quad.map(p => p[0])
    const ys = quad.map(p => p[1])
    check(`${name}: the middle stays inside`,
      centre[0] > Math.min(...xs) && centre[0] < Math.max(...xs) && centre[1] > Math.min(...ys) && centre[1] < Math.max(...ys))
  }
  // A card listed from its top-right corner (rotated a quarter turn in its
  // corner order): the box takes the quad's own proportions, so every side of
  // the ring is scaled by about 1 and the stroke keeps one width.
  const turned = [[190, 30], [190, 240], [40, 240], [40, 30]]
  const turnedSize = quadBoxSize(turned)
  check('a quad listed from another corner gets a box of its own proportions',
    Math.abs(turnedSize.width - 210) < 1e-9 && Math.abs(turnedSize.height - 150) < 1e-9, JSON.stringify(turnedSize))
  const tm = quadHomography(turned, turnedSize.width, turnedSize.height)
  const stretch = (x0, y0, x1, y1) => Math.hypot(...applyHomography(tm, x1, y1).map((v, i) => v - applyHomography(tm, x0, y0)[i])) / Math.hypot(x1 - x0, y1 - y0)
  check('... and maps at 1:1 along both of its sides',
    Math.abs(stretch(0, 0, 10, 0) - 1) < 1e-9 && Math.abs(stretch(0, 0, 0, 10) - 1) < 1e-9)
  const plain = quadHomography([[10, 20], [110, 20], [110, 160], [10, 160]], 100, 140)
  check('a quad the same size as the box is a pure translation',
    plain && Math.abs(plain.a - 1) < 1e-12 && Math.abs(plain.e - 1) < 1e-12 && plain.g === 0 && plain.h === 0
      && plain.c === 10 && plain.f === 20)
}

// ── refusals ─────────────────────────────────────────────────────────────
check('no map for a malformed quad',
  quadHomography(null, 10, 10) === null
  && quadHomography([[0, 0], [1, 0], [1, 1]], 10, 10) === null
  && quadHomography([[0, 0], [1, 0], [NaN, 1], [0, 1]], 10, 10) === null
  && quadHomography([[0, 0], [1, 0], [1, 1], [0, 1]], 0, 10) === null)
check('no map for a flat quad', quadHomography([[0, 0], [10, 0], [20, 0], [30, 0]], 10, 10) === null)
check('no map for a bow-tie (crossed) quad, which would project part of the box through infinity',
  quadHomography([[0, 0], [100, 0], [0, 100], [100, 100]], 100, 100) === null)

// ── re-basing and glide time ─────────────────────────────────────────────
check('no box yet: re-base', ringNeedsRebase(null, { width: 100, height: 140 }))
check('a card at the box size keeps the box', !ringNeedsRebase({ width: 100, height: 140 }, { width: 110, height: 150 }))
check('a card twice as wide on screen re-bases', ringNeedsRebase({ width: 100, height: 140 }, { width: 200, height: 280 }))
check('a card half as big re-bases', ringNeedsRebase({ width: 100, height: 140 }, { width: 50, height: 70 }))
check('glides cover the gap to the next sample, a little longer',
  ringGlideMs(100) === 120 && ringGlideMs(140) === 168, `${ringGlideMs(100)} ${ringGlideMs(140)}`)
check('glides stay within bounds',
  ringGlideMs(5) === RING_GLIDE_MIN_MS && ringGlideMs(5000) === RING_GLIDE_MAX_MS && ringGlideMs(undefined) === 40)
{
  let gap = nextSampleGapMs(undefined, 140)
  check('the first gap is taken as is', gap === 140)
  for (let i = 0; i < 20; i += 1) gap = nextSampleGapMs(gap, 70)
  check('the gap estimate follows a faster tracker', Math.abs(gap - 70) < 1, String(gap))
  check('a nonsense gap is ignored', nextSampleGapMs(gap, -5) === gap && nextSampleGapMs(gap, NaN) === gap)
  check('a long pause counts as at most one second', nextSampleGapMs(undefined, 9000) === 1000)
}

// ── retargeting ──────────────────────────────────────────────────────────
{
  const at = [[10, 10], [110, 10], [110, 150], [10, 150]]
  const shift = d => at.map(([x, y]) => [x + d, y])
  check('the first target is always taken', ringRetargetDecision({ target: at, current: null, now: 0, lastAt: null }).retarget)
  equal('a sub-pixel change on a still card is ignored',
    ringRetargetDecision({ target: shift(RING_DEADBAND_PX * 0.9), current: at, now: 1000, lastAt: 0 }).reason, 'still')
  equal('a real move within the minimum interval waits',
    ringRetargetDecision({ target: shift(5), current: at, now: RING_RETARGET_MIN_MS - 1, lastAt: 0 }).reason, 'too-soon')
  equal('... and is taken once the interval has passed',
    ringRetargetDecision({ target: shift(5), current: at, now: RING_RETARGET_MIN_MS, lastAt: 0 }).reason, 'moved')
  // 100 tracker reports a second on a still card with ±0.4 px noise: no restarts.
  let restarts = 0
  let current = at
  let lastAt = 0
  for (let i = 1; i <= 100; i += 1) {
    const noisy = shift(Math.sin(i * 1.7) * 0.4)
    const decision = ringRetargetDecision({ target: noisy, current, now: i * 10, lastAt })
    if (decision.retarget) { restarts += 1; current = noisy; lastAt = i * 10 }
  }
  check('a still card with tracker noise does not restart the glide', restarts === 0, String(restarts))
  // A card sliding 2 px per report at 100 Hz: retargets at most every 60 ms.
  restarts = 0; current = at; lastAt = 0
  for (let i = 1; i <= 100; i += 1) {
    const moving = shift(i * 2)
    const decision = ringRetargetDecision({ target: moving, current, now: i * 10, lastAt })
    if (decision.retarget) { restarts += 1; current = moving; lastAt = i * 10 }
  }
  check('a moving card retargets about every 60 ms, not every report', restarts >= 14 && restarts <= 17, String(restarts))
}

// ── the charge-up leaves nothing behind ──────────────────────────────────
{
  // Writing a charge value onto the element (commitStyles) left a gold glow
  // that came back for good when the capture pop cancelled the release.
  const overlay = readFileSync(new URL('../src/components/CaptureOverlay.jsx', import.meta.url), 'utf8')
  const charge = overlay.slice(overlay.indexOf('// The charge-up (see CHARGE_* above).'), overlay.indexOf('// The name pop:'))
  check('the charge-up never writes its values onto the elements', charge.length > 0 && !charge.includes('commitStyles'))
  check('stopping the charge returns the glow to rest', charge.includes("ringChargeRef.current.style.opacity = '0'"))
  check('... and the ring to its natural size', charge.includes("ringLineRef.current.style.transform = ''"))
}

if (failures) {
  console.error(`${failures} ring transform check(s) failed`)
  process.exit(1)
}
console.log(`ring transform sanity check passed (${checks} checks)`)
