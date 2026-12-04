// Card motion: follow the captured card's own texture after the capture, so a
// recording can say whether the card left the view, whether a detected card is
// somewhere the captured card is not, or that it cannot tell.
//
// Measurement only. Nothing here touches the presentation latch; the page runs
// it in shadow (see cardMotionShadow.js) and records its verdicts beside the
// collector's own Next presses, which are the labels it is judged against.
//
// Why not the corner tracker: four corner patches cannot be followed once a
// corner leaves the frame, so a departure is never observable that way
// (check-track-exit.mjs records the negative result). Here many interior points
// are tracked with pyramidal Lucas–Kanade plus a forward–backward check, and a
// similarity transform fitted to the survivors moves an *unclamped* card quad,
// so the visible fraction can fall to zero. Points on the surroundings carry the
// quad when the card's own points blur out and the card has been moving with the
// room (a handheld camera panning over cards that lie still). Small patches cut
// from the card at capture re-identify it after an occlusion.
//
// Pure and DOM-free: frames are 8-bit (or float) luminance arrays.

export const CARD_MOTION_RULE = 'card-motion-v1'

export const MOTION_LEVELS = 4
export const MOTION_HALF_WINDOW = 4          // 9x9 Lucas–Kanade window
export const MOTION_ITERATIONS = 10
export const MOTION_FB_MAX_PX = 1.0          // forward–backward error bound
export const MOTION_CARD_POINTS = 40
export const MOTION_SCENE_POINTS = 32
export const MOTION_RESEED_BELOW = 16
export const MOTION_FIT_MIN = 6
// `gone`: at most a quarter of the predicted card is inside the frame, on two
// consecutive trusted steps.
export const MOTION_GONE_VISIBLE = 0.25
export const MOTION_GONE_STEPS = 2
// A detection overlapping the predicted card this much is the captured card;
// this little is a different one.
export const MOTION_SAME_IOU = 0.5
export const MOTION_NEW_IOU = 0.2
// Card motion must agree with the surroundings' motion this closely (px, worst
// corner) for this many steps before the surroundings may carry the card.
export const MOTION_CAMERA_AGREE_PX = 2.5
export const MOTION_CAMERA_LOCK_STEPS = 3
// Re-identification patches.
export const MOTION_TEMPLATES = 24
export const MOTION_TEMPLATE_HALF = 5        // 11x11
export const MOTION_TEMPLATE_SEARCH = 4
export const MOTION_TEMPLATE_NCC = 0.7
export const MOTION_REID_SAME = 0.5
export const MOTION_REID_NEW = 0.2
export const MOTION_REID_MIN_PATCHES = 6
// A loss this short (a focus hunt, one blurred exposure) still trusts the
// prediction for `same`; it never licenses `new`.
export const MOTION_LOST_GRACE_STEPS = 4
// Patches from a frame with less than this share of the capture's texture
// energy cannot call a card different: blur decorrelates every patch.
export const MOTION_REID_MIN_ENERGY = 0.5
// Identity guard. Points can drift onto the neighbouring card when a pan
// outruns them over a repeating layout (a binder page), and re-seeding inside
// that drifted quad used to make the next card "the captured card". So the
// card's own patches are checked at the predicted position every few steps and
// before any re-seed: too few matching means the track is lost, not the card.
export const MOTION_IDENTITY_CHECK_STEPS = 5
export const MOTION_IDENTITY_LOST = 0.3
// Mid-pan the frame is smeared along the motion and every patch fails, so the
// check (and any re-seed) waits until the camera moves less than this per step.
// The drift it guards against shows once the camera settles on the next card.
export const MOTION_IDENTITY_MAX_SHIFT = 6
// Coarse motion prior, searched on the coarsest pyramid level (1/8 scale), so a
// pan of up to ±80 px between steps at 480 px starts LK near the answer instead
// of at zero motion.
export const MOTION_PRIOR_RADIUS = 10
export const MOTION_PRIOR_MIN_GAIN = 0.1
// The camera is still when the surroundings move less than this per step, for
// this many steps. A lost card's last position is then still where it was, so
// a card detected elsewhere is a different one unless its patches say otherwise.
export const MOTION_STILL_PX = 1.5
export const MOTION_STILL_STEPS = 5

const MIN_EIGEN = 1e-3
const HISTORY_LIMIT = 120

// ── images ───────────────────────────────────────────────────────────────
function toLevel(gray, w, h) {
  const data = new Float32Array(w * h)
  for (let i = 0; i < data.length; i += 1) data[i] = gray[i]
  return { data, w, h }
}

function halve(img) {
  const w = Math.max(1, img.w >> 1)
  const h = Math.max(1, img.h >> 1)
  const data = new Float32Array(w * h)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const sx = Math.min(img.w - 2, x * 2)
      const sy = Math.min(img.h - 2, y * 2)
      const i = sy * img.w + sx
      data[y * w + x] = 0.25 * (img.data[i] + img.data[i + 1] + img.data[i + img.w] + img.data[i + img.w + 1])
    }
  }
  return { data, w, h }
}

function withGradients(img) {
  const { data, w, h } = img
  const gx = new Float32Array(w * h)
  const gy = new Float32Array(w * h)
  for (let y = 1; y < h - 1; y += 1) {
    for (let x = 1; x < w - 1; x += 1) {
      const i = y * w + x
      // Scharr, normalised by 32
      gx[i] = (3 * (data[i - w + 1] - data[i - w - 1]) + 10 * (data[i + 1] - data[i - 1])
        + 3 * (data[i + w + 1] - data[i + w - 1])) / 32
      gy[i] = (3 * (data[i + w - 1] - data[i - w - 1]) + 10 * (data[i + w] - data[i - w])
        + 3 * (data[i + w + 1] - data[i - w + 1])) / 32
    }
  }
  img.gx = gx
  img.gy = gy
  return img
}

export function buildPyramid(gray, width, height, levels = MOTION_LEVELS) {
  const out = [withGradients(toLevel(gray, width, height))]
  for (let l = 1; l < levels; l += 1) out.push(withGradients(halve(out[l - 1])))
  return out
}

function sample(buf, w, h, x, y) {
  if (x < 0) x = 0
  else if (x > w - 1.001) x = w - 1.001
  if (y < 0) y = 0
  else if (y > h - 1.001) y = h - 1.001
  const x0 = x | 0
  const y0 = y | 0
  const fx = x - x0
  const fy = y - y0
  const i = y0 * w + x0
  return (buf[i] * (1 - fx) + buf[i + 1] * fx) * (1 - fy)
    + (buf[i + w] * (1 - fx) + buf[i + w + 1] * fx) * fy
}

// ── pyramidal Lucas–Kanade ───────────────────────────────────────────────
const WINDOW = (2 * MOTION_HALF_WINDOW + 1) ** 2
const templI = new Float32Array(WINDOW)
const templX = new Float32Array(WINDOW)
const templY = new Float32Array(WINDOW)

// `guessX`/`guessY` are a full-resolution motion prior; LK starts from it at the
// coarsest level instead of from zero, which is what lets a fast pan converge.
function trackOne(prev, next, px, py, guessX = 0, guessY = 0) {
  const H = MOTION_HALF_WINDOW
  const top = 1 << (prev.length - 1)
  let gx = guessX / top
  let gy = guessY / top
  for (let l = prev.length - 1; l >= 0; l -= 1) {
    const P = prev[l]
    const N = next[l]
    const s = 1 / (1 << l)
    const cx = px * s
    const cy = py * s
    if (cx < H + 1 || cy < H + 1 || cx > P.w - H - 2 || cy > P.h - H - 2) {
      if (l === 0) return null
      gx *= 2
      gy *= 2
      continue
    }
    let a = 0
    let b = 0
    let c = 0
    let k = 0
    for (let dy = -H; dy <= H; dy += 1) {
      for (let dx = -H; dx <= H; dx += 1) {
        const ix = sample(P.gx, P.w, P.h, cx + dx, cy + dy)
        const iy = sample(P.gy, P.w, P.h, cx + dx, cy + dy)
        templI[k] = sample(P.data, P.w, P.h, cx + dx, cy + dy)
        templX[k] = ix
        templY[k] = iy
        a += ix * ix
        b += ix * iy
        c += iy * iy
        k += 1
      }
    }
    const det = a * c - b * b
    const minEig = (a + c - Math.sqrt((a - c) ** 2 + 4 * b * b)) / 2 / WINDOW
    if (det < 1e-6 || minEig < MIN_EIGEN) return null
    let ux = gx
    let uy = gy
    for (let it = 0; it < MOTION_ITERATIONS; it += 1) {
      let bx = 0
      let by = 0
      k = 0
      for (let dy = -H; dy <= H; dy += 1) {
        for (let dx = -H; dx <= H; dx += 1) {
          const diff = templI[k] - sample(N.data, N.w, N.h, cx + dx + ux, cy + dy + uy)
          bx += diff * templX[k]
          by += diff * templY[k]
          k += 1
        }
      }
      const stepX = (c * bx - b * by) / det
      const stepY = (a * by - b * bx) / det
      ux += stepX
      uy += stepY
      if (stepX * stepX + stepY * stepY < 1e-4) break
    }
    if (l > 0) {
      gx = ux * 2
      gy = uy * 2
    } else {
      gx = ux
      gy = uy
    }
  }
  return [px + gx, py + gy]
}

function trackPoints(prev, next, points, prior = [0, 0]) {
  const w = prev[0].w
  const h = prev[0].h
  const out = []
  for (const p of points) {
    const forward = trackOne(prev, next, p.x, p.y, prior[0], prior[1])
    if (!forward || forward[0] < 1 || forward[1] < 1 || forward[0] > w - 2 || forward[1] > h - 2) continue
    const back = trackOne(next, prev, forward[0], forward[1], -prior[0], -prior[1])
    if (!back || Math.hypot(back[0] - p.x, back[1] - p.y) > MOTION_FB_MAX_PX) continue
    out.push({ px: p.x, py: p.y, x: forward[0], y: forward[1] })
  }
  return out
}

// ── coarse motion prior ──────────────────────────────────────────────────
/**
 * Whole-pixel shift of a region between two pyramids, searched exhaustively on
 * the coarsest level by mean absolute difference (each frame mean-subtracted,
 * so an exposure change does not read as motion). `box` is a full-resolution
 * `{x0, y0, x1, y1}`, or null for the whole frame. Returns the shift in
 * full-resolution pixels, or [0, 0] when no shift is clearly better than none.
 */
function levelMean(level) {
  let sum = 0
  for (let i = 0; i < level.data.length; i += 1) sum += level.data[i]
  return sum / level.data.length
}

// Mean absolute difference of a box under each shift around (cx, cy).
function sadSearch(P, N, box, cx, cy, radius) {
  const { x0, y0, x1, y1 } = box
  const meanP = levelMean(P)
  const meanN = levelMean(N)
  const area = ((x1 - x0 + 1) * (y1 - y0 + 1)) / 4
  let best = { dx: cx, dy: cy, cost: Infinity }
  let zero = Infinity
  for (let dy = cy - radius; dy <= cy + radius; dy += 1) {
    for (let dx = cx - radius; dx <= cx + radius; dx += 1) {
      let sum = 0
      let n = 0
      for (let y = y0; y <= y1; y += 2) {
        const yn = y + dy
        if (yn < 0 || yn >= N.h) continue
        for (let x = x0; x <= x1; x += 2) {
          const xn = x + dx
          if (xn < 0 || xn >= N.w) continue
          sum += Math.abs((P.data[y * P.w + x] - meanP) - (N.data[yn * N.w + xn] - meanN))
          n += 1
        }
      }
      if (n < area * 0.5) continue
      const cost = sum / n
      if (dx === 0 && dy === 0) zero = cost
      if (cost < best.cost) best = { dx, dy, cost }
    }
  }
  return { ...best, zero }
}

const boxAtLevel = (box, level, scale) => {
  const x0 = Math.max(0, Math.floor((box ? box.x0 : 0) / scale))
  const y0 = Math.max(0, Math.floor((box ? box.y0 : 0) / scale))
  const x1 = Math.min(level.w - 1, Math.ceil((box ? box.x1 : level.w * scale) / scale))
  const y1 = Math.min(level.h - 1, Math.ceil((box ? box.y1 : level.h * scale) / scale))
  return { x0, y0, x1, y1 }
}

export function coarseShift(prev, next, box = null, radius = MOTION_PRIOR_RADIUS) {
  const L = prev.length - 1
  const scale = 1 << L
  const coarseBox = boxAtLevel(box, prev[L], scale)
  if (coarseBox.x1 - coarseBox.x0 < 4 || coarseBox.y1 - coarseBox.y0 < 4) return [0, 0]
  const coarse = sadSearch(prev[L], next[L], coarseBox, 0, 0, radius)
  if (!(coarse.cost < coarse.zero * (1 - MOTION_PRIOR_MIN_GAIN))) return [0, 0]
  if (L === 0) return [coarse.dx, coarse.dy]
  // Refine one level finer around the coarse answer: the coarse grid is 8 px
  // at full resolution and blur pulls it short of a fast pan.
  const fine = sadSearch(prev[L - 1], next[L - 1], boxAtLevel(box, prev[L - 1], scale / 2), coarse.dx * 2, coarse.dy * 2, 2)
  return [fine.dx * (scale / 2), fine.dy * (scale / 2)]
}

// ── features ─────────────────────────────────────────────────────────────
function goodFeatures(level, accept, count, minDistance) {
  if (count <= 0) return []
  const { gx, gy, w, h } = level
  const candidates = []
  const R = 2
  for (let y = 6; y < h - 6; y += 2) {
    for (let x = 6; x < w - 6; x += 2) {
      if (!accept(x, y)) continue
      let a = 0
      let b = 0
      let c = 0
      for (let dy = -R; dy <= R; dy += 1) {
        for (let dx = -R; dx <= R; dx += 1) {
          const i = (y + dy) * w + x + dx
          a += gx[i] * gx[i]
          b += gx[i] * gy[i]
          c += gy[i] * gy[i]
        }
      }
      const e = (a + c - Math.sqrt((a - c) ** 2 + 4 * b * b)) / 2
      if (e > 0) candidates.push([e, x, y])
    }
  }
  candidates.sort((p, q) => q[0] - p[0])
  const floor = candidates.length ? candidates[0][0] * 0.02 : 0
  const picked = []
  const d2 = minDistance * minDistance
  for (const [e, x, y] of candidates) {
    if (e < floor) break
    if (picked.some(p => (p.x - x) ** 2 + (p.y - y) ** 2 < d2)) continue
    picked.push({ x, y })
    if (picked.length >= count) break
  }
  return picked
}

// ── geometry ─────────────────────────────────────────────────────────────
function insidePolygon(poly, x, y) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i, i += 1) {
    const [xi, yi] = poly[i]
    const [xj, yj] = poly[j]
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside
  }
  return inside
}

function scaleAbout(quad, factor) {
  const cx = (quad[0][0] + quad[1][0] + quad[2][0] + quad[3][0]) / 4
  const cy = (quad[0][1] + quad[1][1] + quad[2][1] + quad[3][1]) / 4
  return quad.map(([x, y]) => [cx + (x - cx) * factor, cy + (y - cy) * factor])
}

function polygonArea(points) {
  let s = 0
  for (let i = 0; i < points.length; i += 1) {
    const [x1, y1] = points[i]
    const [x2, y2] = points[(i + 1) % points.length]
    s += x1 * y2 - x2 * y1
  }
  return Math.abs(s) / 2
}

function clipToRect(points, w, h) {
  const edges = [
    [p => p[0] >= 0, (a, b) => [0, a[1] + ((0 - a[0]) / (b[0] - a[0])) * (b[1] - a[1])]],
    [p => p[0] <= w, (a, b) => [w, a[1] + ((w - a[0]) / (b[0] - a[0])) * (b[1] - a[1])]],
    [p => p[1] >= 0, (a, b) => [a[0] + ((0 - a[1]) / (b[1] - a[1])) * (b[0] - a[0]), 0]],
    [p => p[1] <= h, (a, b) => [a[0] + ((h - a[1]) / (b[1] - a[1])) * (b[0] - a[0]), h]],
  ]
  let out = points
  for (const [keep, cut] of edges) {
    const input = out
    out = []
    for (let i = 0; i < input.length; i += 1) {
      const current = input[i]
      const previous = input[(i + input.length - 1) % input.length]
      if (keep(current)) {
        if (!keep(previous)) out.push(cut(previous, current))
        out.push(current)
      } else if (keep(previous)) {
        out.push(cut(previous, current))
      }
    }
    if (!out.length) break
  }
  return out
}

/** Fraction of a pixel-space quad that lies inside a `w`×`h` frame. */
export function visibleFraction(quad, w, h) {
  const total = polygonArea(quad)
  return total > 0 ? polygonArea(clipToRect(quad, w, h)) / total : 0
}

/** Raster IoU of two pixel-space quads; coarse, but enough for 0.2 / 0.5. */
export function quadIou(a, b, w, h) {
  const step = Math.max(2, Math.round(Math.min(w, h) / 90))
  let inter = 0
  let union = 0
  for (let y = -h; y < 2 * h; y += step) {
    for (let x = -w; x < 2 * w; x += step) {
      const ia = insidePolygon(a, x, y)
      const ib = insidePolygon(b, x, y)
      if (ia && ib) inter += 1
      if (ia || ib) union += 1
    }
  }
  return union ? inter / union : 0
}

// Similarity x' = a x - b y + tx, y' = b x + a y + ty, with one outlier pass.
function fitSimilarity(pairs, minInliers = MOTION_FIT_MIN) {
  const solve = list => {
    if (list.length < 2) return null
    let mx = 0
    let my = 0
    let nx = 0
    let ny = 0
    for (const p of list) {
      mx += p.px
      my += p.py
      nx += p.x
      ny += p.y
    }
    mx /= list.length
    my /= list.length
    nx /= list.length
    ny /= list.length
    let n1 = 0
    let n2 = 0
    let den = 0
    for (const p of list) {
      const xc = p.px - mx
      const yc = p.py - my
      const xn = p.x - nx
      const yn = p.y - ny
      n1 += xc * xn + yc * yn
      n2 += xc * yn - yc * xn
      den += xc * xc + yc * yc
    }
    if (den < 1e-6) return { a: 1, b: 0, tx: nx - mx, ty: ny - my }
    const a = n1 / den
    const b = n2 / den
    return { a, b, tx: nx - (a * mx - b * my), ty: ny - (b * mx + a * my) }
  }
  let model = solve(pairs)
  if (!model) return null
  const residual = pairs.map(p => Math.hypot(
    model.a * p.px - model.b * p.py + model.tx - p.x,
    model.b * p.px + model.a * p.py + model.ty - p.y,
  ))
  const sorted = [...residual].sort((x, y) => x - y)
  const cut = Math.max(1.5, 3 * sorted[sorted.length >> 1])
  const inliers = pairs.filter((_, i) => residual[i] <= cut)
  if (inliers.length < minInliers) return null
  model = solve(inliers)
  return { ...model, inliers }
}

const applySimilarity = (s, [x, y]) => [s.a * x - s.b * y + s.tx, s.b * x + s.a * y + s.ty]

function similarityBetweenQuads(from, to) {
  return fitSimilarity(from.map((p, i) => ({ px: p[0], py: p[1], x: to[i][0], y: to[i][1] })), 4)
}

// ── re-identification patches ────────────────────────────────────────────
function cutPatch(level, x, y) {
  const H = MOTION_TEMPLATE_HALF
  const n = 2 * H + 1
  const patch = new Float32Array(n * n)
  let k = 0
  for (let dy = -H; dy <= H; dy += 1) {
    for (let dx = -H; dx <= H; dx += 1) patch[k++] = sample(level.data, level.w, level.h, x + dx, y + dy)
  }
  let mean = 0
  for (const v of patch) mean += v
  mean /= patch.length
  let sd = 0
  for (let i = 0; i < patch.length; i += 1) {
    patch[i] -= mean
    sd += patch[i] * patch[i]
  }
  sd = Math.sqrt(sd / patch.length)
  // A flat patch carries no evidence for or against a match.
  if (sd < 4) return null
  for (let i = 0; i < patch.length; i += 1) patch[i] /= sd
  return patch
}

// Best correlation of a template around (x, y), or null when every candidate
// patch is flat (glare, a blown-out area): no evidence either way.
function bestCorrelation(level, template, x, y) {
  const S = MOTION_TEMPLATE_SEARCH
  let best = null
  for (let oy = -S; oy <= S; oy += 1) {
    for (let ox = -S; ox <= S; ox += 1) {
      const patch = cutPatch(level, x + ox, y + oy)
      if (!patch) continue
      let s = 0
      for (let i = 0; i < patch.length; i += 1) s += patch[i] * template[i]
      best = best == null ? s / patch.length : Math.max(best, s / patch.length)
    }
  }
  return best
}

// How many of the card's patches are found where `mapping` puts them. Only
// patches that land inside the frame and on texture count as tried.
function templateMatch(level, templates, mapping) {
  const R = MOTION_TEMPLATE_HALF + MOTION_TEMPLATE_SEARCH
  let tried = 0
  let matched = 0
  for (const t of templates) {
    const [x, y] = applySimilarity(mapping, [t.sx, t.sy])
    if (x < R || y < R || x > level.w - R - 1 || y > level.h - R - 1) continue
    const correlation = bestCorrelation(level, t.patch, x, y)
    if (correlation == null) continue
    tried += 1
    if (correlation >= MOTION_TEMPLATE_NCC) matched += 1
  }
  return { tried, matched, match: tried ? matched / tried : null }
}

// Mean gradient magnitude inside a pixel-space quad: a blur measure that needs
// no reference, compared against the same measure on the capture frame.
function regionEnergy(level, quadPx) {
  const xs = quadPx.map(p => p[0])
  const ys = quadPx.map(p => p[1])
  const x0 = Math.max(1, Math.floor(Math.min(...xs)))
  const x1 = Math.min(level.w - 2, Math.ceil(Math.max(...xs)))
  const y0 = Math.max(1, Math.floor(Math.min(...ys)))
  const y1 = Math.min(level.h - 2, Math.ceil(Math.max(...ys)))
  const inner = scaleAbout(quadPx, 0.85)
  let sum = 0
  let n = 0
  for (let y = y0; y <= y1; y += 3) {
    for (let x = x0; x <= x1; x += 3) {
      if (!insidePolygon(inner, x, y)) continue
      const i = y * level.w + x
      sum += Math.abs(level.gx[i]) + Math.abs(level.gy[i])
      n += 1
    }
  }
  return n ? sum / n : 0
}

const centreOf = q => [(q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4]

// ── the tracker ──────────────────────────────────────────────────────────
/**
 * One captured card followed through later frames.
 *
 * `capture(gray, index, quad)` seeds it from the frame the card was staged on;
 * `step(gray, index)` advances it one camera frame and returns
 * `{state: present|gone|unknown, mode: tracking|camera|lost, visible, ...}`;
 * `judgeDetection(quad, index, gray)` says whether a detector quad *about frame
 * `index`* is the captured card (`same`), a different card (`new`), or cannot be
 * told (`unknown`). Quads are frame-normalised; `index` is the caller's own
 * monotonic frame counter, so a late detector result is judged against where the
 * card was predicted to be when that frame was exposed.
 */
export function createCardMotion({ width, height }) {
  const W = width
  const H = height
  let prev = null
  let quad = null
  let seedQuad = null
  let cardPoints = []
  let scenePoints = []
  let templates = []
  let mode = 'idle'
  let goneSteps = 0
  let cameraLock = 0
  let reanchorTo = null
  let lostSteps = 0
  let seedEnergy = 0
  let stepsSinceCheck = 0
  let stillSteps = 0
  let lastIdentity = null
  // Steps since the card was last seen moving on its own (a hand moving it
  // while the camera stayed still). Until that has faded, the room's motion
  // says nothing about where the card went.
  let sinceOwnMotion = Infinity
  // A restored track describes a card nobody has seen since the restart: it
  // stays lost until a detection re-identifies it by its patches.
  let awaitingReid = false
  const history = new Map()

  // The card's own patches at the predicted position. `decisive` only when
  // enough textured patches are in view and the frame is not blurred.
  const checkIdentity = level => {
    const mapping = similarityBetweenQuads(seedQuad, quad)
    if (!mapping) return null
    const energy = seedEnergy > 0 ? regionEnergy(level, quad) / seedEnergy : 1
    const result = templateMatch(level, templates, mapping)
    return {
      ...result,
      energy,
      decisive: result.tried >= MOTION_REID_MIN_PATCHES && energy >= MOTION_REID_MIN_ENERGY,
    }
  }
  const quadBox = q => ({
    x0: Math.min(...q.map(p => p[0])),
    y0: Math.min(...q.map(p => p[1])),
    x1: Math.max(...q.map(p => p[0])),
    y1: Math.max(...q.map(p => p[1])),
  })

  const seedCard = level => {
    const inner = scaleAbout(quad, 0.85)
    cardPoints = cardPoints.concat(goodFeatures(
      level, (x, y) => insidePolygon(inner, x, y), MOTION_CARD_POINTS - cardPoints.length, 8,
    ))
  }
  const seedScene = level => {
    const outer = scaleAbout(quad, 1.12)
    scenePoints = scenePoints.concat(goodFeatures(
      level, (x, y) => !insidePolygon(outer, x, y), MOTION_SCENE_POINTS - scenePoints.length, 14,
    ))
  }
  const remember = index => {
    history.set(index, {
      quad: quad.map(p => [...p]),
      mode,
      lostSteps,
      still: stillSteps >= MOTION_STILL_STEPS,
    })
    while (history.size > HISTORY_LIMIT) history.delete(history.keys().next().value)
  }

  return {
    get width() { return W },
    get height() { return H },
    get active() { return prev != null },
    /** The predicted card quad in frame-normalised coordinates (may leave 0..1). */
    get quad() { return quad && quad.map(([x, y]) => [x / W, y / H]) },

    capture(gray, index, quadNorm) {
      prev = buildPyramid(gray, W, H)
      quad = quadNorm.map(([x, y]) => [x * W, y * H])
      seedQuad = quad.map(p => [...p])
      cardPoints = []
      scenePoints = []
      seedCard(prev[0])
      seedScene(prev[0])
      templates = cardPoints.slice(0, MOTION_TEMPLATES)
        .map(p => ({ sx: p.x, sy: p.y, patch: cutPatch(prev[0], p.x, p.y) }))
        .filter(t => t.patch)
      mode = 'tracking'
      goneSteps = 0
      cameraLock = 0
      reanchorTo = null
      lostSteps = 0
      stepsSinceCheck = 0
      stillSteps = 0
      lastIdentity = null
      sinceOwnMotion = Infinity
      awaitingReid = false
      seedEnergy = regionEnergy(prev[0], quad)
      history.clear()
      remember(index)
      return { cardPoints: cardPoints.length, scenePoints: scenePoints.length, templates: templates.length }
    },

    step(gray, index) {
      if (!prev) return { state: 'idle', mode: 'idle' }
      const next = buildPyramid(gray, W, H)
      if (reanchorTo) {
        // Re-identified after a loss: the detector's quad is where the card is.
        quad = reanchorTo
        reanchorTo = null
        awaitingReid = false
        cardPoints = []
        seedCard(next[0])
        mode = 'tracking'
        prev = next
        goneSteps = 0
        lostSteps = 0
        remember(index)
        return { state: 'present', mode, visible: visibleFraction(quad, W, H), cardPoints: cardPoints.length, scenePoints: scenePoints.length, cameraLock, reanchored: true }
      }
      // Coarse priors: the whole frame for the surroundings, the card's own
      // region for the card while most of it is in view.
      const globalPrior = coarseShift(prev, next, null)
      const cardPrior = mode !== 'lost' && visibleFraction(quad, W, H) > 0.5
        ? coarseShift(prev, next, quadBox(quad))
        : globalPrior
      const cardTracked = trackPoints(prev, next, cardPoints, cardPrior)
      const sceneTracked = trackPoints(prev, next, scenePoints, globalPrior)
      const cardFit = cardTracked.length >= MOTION_FIT_MIN ? fitSimilarity(cardTracked) : null
      const sceneFit = sceneTracked.length >= MOTION_FIT_MIN ? fitSimilarity(sceneTracked) : null
      const sceneShift = sceneFit
        ? Math.hypot(...[0, 1].map(k => applySimilarity(sceneFit, [W / 2, H / 2])[k] - [W / 2, H / 2][k]))
        : 0
      if (sceneFit) stillSteps = sceneShift < MOTION_STILL_PX ? stillSteps + 1 : 0
      else stillSteps = 0

      let used = null
      sinceOwnMotion += 1
      if (cardFit) {
        used = cardFit
        mode = 'tracking'
        const cardShift = Math.hypot(...[0, 1].map(k => applySimilarity(cardFit, [W / 2, H / 2])[k] - [W / 2, H / 2][k]))
        if (sceneFit && sceneShift > 1.0) {
          const disagreement = Math.max(...quad.map(p => {
            const a = applySimilarity(cardFit, p)
            const b = applySimilarity(sceneFit, p)
            return Math.hypot(a[0] - b[0], a[1] - b[1])
          }))
          cameraLock = disagreement < MOTION_CAMERA_AGREE_PX
            ? Math.min(30, cameraLock + 1)
            : Math.max(0, cameraLock - 2)
        } else if (sceneFit && cardShift > 2 * MOTION_STILL_PX) {
          // The card moved while the room did not: a hand is moving it.
          sinceOwnMotion = 0
          cameraLock = 0
        }
      } else if (!awaitingReid && sceneFit && (cameraLock >= MOTION_CAMERA_LOCK_STEPS
        || (sceneShift > MOTION_STILL_PX && sinceOwnMotion > 2 * MOTION_STILL_STEPS))) {
        // The card has been moving with the room, or the room is moving and the
        // card has not been seen moving on its own: the camera is what moves,
        // and a card lying on the table moves with everything else.
        used = sceneFit
        mode = 'camera'
      } else {
        mode = 'lost'
      }
      if (used) quad = quad.map(p => applySimilarity(used, p))
      cardPoints = (cardFit ? cardFit.inliers : cardTracked).map(({ x, y }) => ({ x, y }))
      scenePoints = (sceneFit ? sceneFit.inliers : sceneTracked).map(({ x, y }) => ({ x, y }))
      const visible = visibleFraction(quad, W, H)
      // Identity guard: before a re-seed, and every few steps, the card's own
      // patches must still be where the quad says it is. A decisive mismatch
      // means the points followed something else: the track is lost.
      const steady = !sceneFit || sceneShift < MOTION_IDENTITY_MAX_SHIFT
      if (mode !== 'lost') {
        stepsSinceCheck += 1
        const wantReseed = cardPoints.length < MOTION_RESEED_BELOW && visible > 0.3
        if (steady && (wantReseed || stepsSinceCheck >= MOTION_IDENTITY_CHECK_STEPS)) {
          stepsSinceCheck = 0
          lastIdentity = checkIdentity(next[0])
          if (lastIdentity?.decisive && lastIdentity.match <= MOTION_IDENTITY_LOST) {
            mode = 'lost'
            cardPoints = []
          } else if (wantReseed && lastIdentity?.decisive && lastIdentity.match >= MOTION_REID_SAME) {
            seedCard(next[0])
          }
        }
      }
      if (scenePoints.length < MOTION_RESEED_BELOW) seedScene(next[0])
      prev = next
      lostSteps = mode === 'lost' ? lostSteps + 1 : 0
      remember(index)
      goneSteps = mode !== 'lost' && visible <= MOTION_GONE_VISIBLE ? goneSteps + 1 : 0
      const state = goneSteps >= MOTION_GONE_STEPS ? 'gone' : mode === 'lost' ? 'unknown' : 'present'
      return {
        state,
        mode,
        visible,
        cardPoints: cardPoints.length,
        scenePoints: scenePoints.length,
        cameraLock,
        still: stillSteps >= MOTION_STILL_STEPS,
        identity: lastIdentity?.match ?? null,
        prior: cardPrior,
      }
    },

    judgeDetection(quadNorm, index, gray = null) {
      if (!prev) return { verdict: 'unknown', reason: 'idle' }
      const detected = quadNorm.map(([x, y]) => [x * W, y * H])
      let then = history.get(index)
      if (!then) {
        // The nearest remembered step at or before that frame.
        let bestKey = null
        for (const key of history.keys()) if (key <= index && (bestKey == null || key > bestKey)) bestKey = key
        then = bestKey == null ? null : history.get(bestKey)
      }
      if (!then) return { verdict: 'unknown', reason: 'no-history' }
      const iou = quadIou(detected, then.quad, W, H)
      const visible = visibleFraction(then.quad, W, H)
      const offCentre = q => {
        const [x, y] = centreOf(q)
        return Math.hypot(x - W / 2, y - H / 2)
      }
      if (then.mode !== 'lost') {
        if (iou >= MOTION_SAME_IOU) return { verdict: 'same', reason: 'overlaps-prediction', iou, visible }
        // Anywhere the captured card is not: the next card after a pan, or a
        // second card placed beside the captured one. Centrality is reported but
        // not required, because a side-by-side swap puts both cards off-centre.
        if (iou <= MOTION_NEW_IOU) {
          return {
            verdict: 'new',
            reason: 'not-where-captured-card-is',
            iou,
            visible,
            moreCentral: offCentre(detected) < offCentre(then.quad),
          }
        }
        return { verdict: 'unknown', reason: 'partial-overlap', iou, visible }
      }
      if (then.lostSteps <= MOTION_LOST_GRACE_STEPS) {
        // A momentary loss: the prediction is still where the card was a few
        // frames ago. Good enough to recognise it, never to call a card new.
        if (iou >= MOTION_SAME_IOU) {
          reanchorTo = detected
          return { verdict: 'same', reason: 'overlaps-recent-prediction', iou, visible }
        }
        return { verdict: 'unknown', reason: 'brief-loss', iou, visible }
      }
      // Lost: the prediction is stale. Look for the card's own patches where the
      // detector now sees a card.
      if (!gray) return { verdict: 'unknown', reason: 'lost-no-pixels', iou }
      const level = buildPyramid(gray, W, H, 1)[0]
      const energy = seedEnergy > 0 ? regionEnergy(level, detected) / seedEnergy : 1
      const mapping = similarityBetweenQuads(seedQuad, detected)
      if (!mapping) return { verdict: 'unknown', reason: 'no-fit', iou }
      const { tried, match } = templateMatch(level, templates, mapping)
      const decisive = tried >= MOTION_REID_MIN_PATCHES
      // The card's own patches outrank position: a lost card that was put back
      // somewhere else is still the same card.
      if (decisive && match >= MOTION_REID_SAME) {
        reanchorTo = detected
        return { verdict: 'same', reason: 'patch-reid', iou, match, tried, energy }
      }
      if (decisive && match <= MOTION_REID_NEW && energy >= MOTION_REID_MIN_ENERGY) {
        return { verdict: 'new', reason: 'patch-reid', iou, match, tried, energy }
      }
      // With the camera still, the lost card's last position is still where it
      // was, so a card detected clearly elsewhere is a different one. In place
      // it could be either (lifted and replaced), so that stays with patches.
      if (then.still && iou <= MOTION_NEW_IOU) {
        return { verdict: 'new', reason: 'elsewhere-camera-still', iou, match, tried, energy }
      }
      if (!decisive) return { verdict: 'unknown', reason: 'few-patches', iou, tried, energy }
      if (match <= MOTION_REID_NEW) return { verdict: 'unknown', reason: 'blurred', iou, match, tried, energy }
      return { verdict: 'unknown', reason: 'patch-reid', iou, match, tried, energy }
    },

    /**
     * The captured card's identity — its patches and where it was — so a
     * tracker stopped by a camera or detector restart can be restored.
     */
    snapshot() {
      if (!seedQuad || !templates.length) return null
      return {
        width: W,
        height: H,
        quad: quad.map(p => [...p]),
        seedQuad: seedQuad.map(p => [...p]),
        templates,
        seedEnergy,
      }
    },

    /**
     * Restore a snapshot as a *lost* track on `gray`. Nothing is assumed about
     * where the card is now: the next detection is judged by the card's own
     * patches (same, new, or undecided), exactly as after an occlusion.
     */
    restore(snap, gray, index) {
      if (!snap || snap.width !== W || snap.height !== H) return false
      prev = buildPyramid(gray, W, H)
      quad = snap.quad.map(p => [...p])
      seedQuad = snap.seedQuad.map(p => [...p])
      templates = snap.templates
      seedEnergy = snap.seedEnergy
      cardPoints = []
      scenePoints = []
      seedScene(prev[0])
      mode = 'lost'
      lostSteps = MOTION_LOST_GRACE_STEPS + 1
      goneSteps = 0
      cameraLock = 0
      reanchorTo = null
      stepsSinceCheck = 0
      stillSteps = 0
      lastIdentity = null
      sinceOwnMotion = Infinity
      awaitingReid = true
      history.clear()
      remember(index)
      return true
    },

    stop() {
      prev = null
      quad = null
      seedQuad = null
      cardPoints = []
      scenePoints = []
      templates = []
      history.clear()
      mode = 'idle'
    },
  }
}
