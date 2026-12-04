// Sanity checks for the linked pan/zoom maths used by CardZoomModal.
//
// The gesture itself needs a real touchscreen, but every rule that decides
// what the image does — how far a pinch zooms, what stays under the fingers,
// where a double tap lands, when it clamps — is pure arithmetic and is checked
// here. A regression in these numbers shows up as "the corner I was looking at
// slid away", which is hard to notice by hand and trivial to assert.
import {
  IDENTITY_ZOOM,
  MAX_ZOOM,
  MIN_ZOOM,
  beginPinch,
  focusOn,
  frameFraction,
  imagePointAt,
  pan,
  pointerDistance,
  renderedAt,
  updatePinch,
  zoomAt,
} from '../src/utils/linkedZoom.js'

let failures = 0
const check = (name, ok, detail = '') => {
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const near = (a, b, tolerance = 1e-9) => Math.abs(a - b) <= tolerance
const nearPoint = (p, q, tolerance = 1e-9) =>
  near(p.x, q.x, tolerance) && near(p.y, q.y, tolerance)

// A 200x280 frame at an offset, so a bug that forgets to subtract the frame
// origin cannot pass by accident.
const box = { left: 20, top: 40, width: 200, height: 280 }
// Client coordinates for a point given in frame fractions.
const at = (fx, fy) => ({ x: box.left + fx * box.width, y: box.top + fy * box.height })

check('frameFraction maps the frame corners', nearPoint(frameFraction(at(0, 0), box), { x: 0, y: 0 })
  && nearPoint(frameFraction(at(1, 1), box), { x: 1, y: 1 }))
check('pointerDistance is Euclidean', near(pointerDistance({ x: 0, y: 0 }, { x: 3, y: 4 }), 5))

// ─── Pinch out ──────────────────────────────────────────────────────────────
// Fingers 40 px apart around the frame centre, spread to 80 px without moving
// the midpoint: the image doubles, and because it started at 1x with the
// midpoint at the centre, the focus stays at the centre.
{
  const session = beginPinch(IDENTITY_ZOOM, at(0.4, 0.5), at(0.6, 0.5), box)
  const next = updatePinch(session, at(0.3, 0.5), at(0.7, 0.5))
  check('pinching out doubles the scale', near(next.scale, 2), `scale ${next.scale}`)
  check('a centred pinch out keeps the centre focused',
    nearPoint(renderedAt(next, { x: 0.5, y: 0.5 }), { x: 0.5, y: 0.5 }, 1e-9),
    `rendered at ${JSON.stringify(renderedAt(next, { x: 0.5, y: 0.5 }))}`)
}

// ─── Pinch in ───────────────────────────────────────────────────────────────
{
  const zoomed = { scale: 4, x: 0.3, y: 0.7 }
  const session = beginPinch(zoomed, at(0.2, 0.5), at(0.8, 0.5), box) // 0.6 wide
  const next = updatePinch(session, at(0.35, 0.5), at(0.65, 0.5)) // 0.3 wide
  check('pinching in halves the scale', near(next.scale, 2), `scale ${next.scale}`)
  const anchor = imagePointAt(zoomed, { x: 0.5, y: 0.5 })
  check('pinching in keeps the anchored point still',
    nearPoint(renderedAt(next, anchor), { x: 0.5, y: 0.5 }, 1e-9),
    `rendered at ${JSON.stringify(renderedAt(next, anchor))}`)
}

// ─── Clamping at both ends ──────────────────────────────────────────────────
{
  const session = beginPinch(IDENTITY_ZOOM, at(0.45, 0.5), at(0.55, 0.5), box)
  const far = updatePinch(session, at(0.05, 0.5), at(0.95, 0.5)) // 9x asked for
  check('pinching out clamps at MAX_ZOOM', far.scale === MAX_ZOOM, `scale ${far.scale}`)
  check('the clamped focus stays inside the frame',
    far.x >= 0 && far.x <= 1 && far.y >= 0 && far.y <= 1,
    `focus ${far.x},${far.y}`)
}
{
  const zoomed = { scale: 2, x: 0.2, y: 0.8 }
  const session = beginPinch(zoomed, at(0.1, 0.5), at(0.9, 0.5), box)
  const close = updatePinch(session, at(0.49, 0.5), at(0.51, 0.5))
  check('pinching in clamps at MIN_ZOOM', close.scale === MIN_ZOOM, `scale ${close.scale}`)
  check('at 1x the focus returns to the middle',
    nearPoint({ x: close.x, y: close.y }, { x: 0.5, y: 0.5 }))
}

// ─── The focus stays under the midpoint, even when it moves ─────────────────
// Two fingers spreading and sliding: the point that started under the midpoint
// must be under the new midpoint afterwards. This is the rule that makes a
// pinch feel anchored rather than elastic.
{
  const session = beginPinch(IDENTITY_ZOOM, at(0.4, 0.5), at(0.6, 0.5), box)
  const next = updatePinch(session, at(0.1, 0.4), at(0.5, 0.4)) // mid 0.3, 0.4; 2x
  check('a moving midpoint still anchors its image point',
    nearPoint(renderedAt(next, { x: 0.5, y: 0.5 }), { x: 0.3, y: 0.4 }, 1e-9),
    `rendered at ${JSON.stringify(renderedAt(next, { x: 0.5, y: 0.5 }))}`)
  check('the moving midpoint produces the expected focus',
    nearPoint({ x: next.x, y: next.y }, { x: 0.7, y: 0.6 }, 1e-9),
    `focus ${next.x},${next.y}`)
}

// Same rule from an already zoomed, off-centre state — the case a reviewer is
// actually in when they pinch after tapping a corner.
{
  const zoomed = { scale: 2, x: 0.3, y: 0.6 }
  const session = beginPinch(zoomed, at(0.0, 0.75), at(0.5, 0.75), box)
  const anchor = imagePointAt(zoomed, { x: 0.25, y: 0.75 })
  const next = updatePinch(session, at(0.125, 0.5), at(0.875, 0.5)) // 1.5x, mid 0.5
  check('a zoomed pinch keeps its anchor under the midpoint',
    nearPoint(renderedAt(next, anchor), { x: 0.5, y: 0.5 }, 1e-9),
    `rendered at ${JSON.stringify(renderedAt(next, anchor))}`)
  check('a zoomed pinch scales from the current scale', near(next.scale, 3), `scale ${next.scale}`)
}

// ─── Lifting one pointer does not change the scale ─────────────────────────
// The contract: with fewer than two pointers there is no answer, so updatePinch
// reports null and the caller keeps the state it already had. A pinch that
// silently fell back to the remaining finger would either jump or stall.
{
  const session = beginPinch(IDENTITY_ZOOM, at(0.4, 0.5), at(0.6, 0.5), box)
  check('one pointer lifted yields no new state', updatePinch(session, at(0.4, 0.5), null) === null)
  check('the other pointer lifted yields no new state', updatePinch(session, null, at(0.6, 0.5)) === null)
  check('no session yields no new state', updatePinch(null, at(0.4, 0.5), at(0.6, 0.5)) === null)

  // And the same pair reported again is stable: a stationary two-finger hold
  // must not creep.
  const held = updatePinch(session, at(0.4, 0.5), at(0.6, 0.5))
  check('a stationary pinch holds its state',
    near(held.scale, 1) && nearPoint({ x: held.x, y: held.y }, { x: 0.5, y: 0.5 }))
}

// ─── Double tap lands on the tapped point ──────────────────────────────────
// A double tap is "look here, closely": the tapped fraction becomes the fixed
// point exactly, so the collector number stays under the finger.
{
  const next = focusOn(IDENTITY_ZOOM, 3, 0.25, 0.8)
  check('a double tap zooms to the requested scale', near(next.scale, 3), `scale ${next.scale}`)
  check('a double tap focuses the tapped point',
    nearPoint({ x: next.x, y: next.y }, { x: 0.25, y: 0.8 }),
    `focus ${next.x},${next.y}`)

  // From an already zoomed view the tap point is the *image* point under the
  // finger, not the frame fraction — otherwise a second double tap on a corner
  // would jump to the wrong part of the card.
  const zoomed = { scale: 2, x: 0.4, y: 0.6 }
  const deeper = focusOn(zoomed, 1.5, 0.5, 0.5)
  check('a double tap from a zoomed view keeps the tapped image point',
    nearPoint({ x: deeper.x, y: deeper.y }, { x: 0.45, y: 0.55 }),
    `focus ${deeper.x},${deeper.y}`)
  check('a double tap from a zoomed view scales from the current scale',
    near(deeper.scale, 3), `scale ${deeper.scale}`)
}

// ─── Wheel and drag keep their existing behaviour ──────────────────────────
{
  const next = zoomAt(IDENTITY_ZOOM, 1.15, 0.2, 0.3)
  check('wheel zoom moves the focus toward the pointer',
    next.scale > 1 && next.x < 0.5 && next.x > 0.2 && next.y < 0.5 && next.y > 0.3,
    `focus ${next.x},${next.y} at ${next.scale}`)
  check('wheel zoom never exceeds MAX_ZOOM', zoomAt({ scale: MAX_ZOOM, x: 0.5, y: 0.5 }, 1.15, 0.5, 0.5).scale === MAX_ZOOM)
  const back = zoomAt({ scale: 1.15, x: 0.2, y: 0.3 }, 1 / 1.15, 0.5, 0.5)
  check('wheel zoom back to 1x resets the focus', back.scale === 1 && nearPoint({ x: back.x, y: back.y }, { x: 0.5, y: 0.5 }))
}
{
  const panned = pan({ scale: 2, x: 0.5, y: 0.5 }, 0.1, 0.05)
  check('drag moves the focus opposite the pointer', nearPoint({ x: panned.x, y: panned.y }, { x: 0.4, y: 0.45 }))
  const still = { scale: 1, x: 0.5, y: 0.5 }
  check('drag at 1x is a no-op', pan(still, 0.1, 0.1) === still)
}

if (failures) {
  console.error(`${failures} linked zoom check(s) failed`)
  process.exit(1)
}
console.log('linked zoom gesture sanity check passed')
