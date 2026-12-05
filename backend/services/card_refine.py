"""Tighten a straightened card crop onto the card's own edges.

CollectorVision's corners can sit a few percent inside the card or be slightly
rotated, so ``cv_crop`` warps with an 8% margin per side (``MARGIN_FRACTION``)
to never cut the card. The result shows background, sleeve or toploader around
a card that is not quite square. This pass looks inside that crop for the card's
real outline and returns its corners, so the warp can be redone tight.

How it looks:

- Every side is searched in its outer fifth for long straight lines, nearly
  parallel to that side (a few degrees either way), scored by the luminance and
  colour gradient across them. Colour matters: a yellow border on a white sleeve
  has almost no luminance step.
- One line per side is chosen as a set. The four must make a card-shaped
  rectangle (63:88); the crop was centred on the card, so opposite gaps should
  match; and the colour just inside each line should be the same on all four
  sides, as a card's own border is. Strong, large outlines are preferred.
- The printed frame around the artwork is also a strong, nearly card-shaped
  outline, and on newer silver-bordered cards it is far stronger than the card's
  faint edge against a sleeve. So each chosen side is then widened to another
  line one border width further out, when the band between the two is evenly
  coloured and differs from what lies beyond it (a border, not a sleeve).

It abstains (returns ``None``) unless the outline is close to card shape, its
edges are strong relative to the crop's strongest, its border colour matches
round the card, and it covers a plausible share of the crop: a wrong tight crop
is worse than a loose right one. Tuned on the Dev scan corpus (2026-12-05),
checked card by card at full size: 112 of 125 crops refined, the rest kept as
they were. The earlier rule (edges1/edges2) looked right in thumbnails but often
took the printed frame on silver-bordered cards.
"""

from __future__ import annotations

from dataclasses import dataclass

# Bump when the rule changes: it is part of the crop identity (cv_crop), so a
# stored crop made by another rule is regenerated rather than reused.
REFINE_VERSION = "edges3"

CARD_ASPECT = 63 / 88
# The working raster's height. Edges are found here and scaled back.
WORK_HEIGHT = 640
# Each side is searched in this outer fraction of the crop.
BAND_FRACTION = 0.20
# Lines may lean this far from the crop's own sides (rise per pixel).
MAX_SLOPE = 0.07
SLOPE_STEPS = 29
# Candidate lines kept per side, at least this many working pixels apart.
CANDIDATES_PER_SIDE = 6
CANDIDATE_SEPARATION = 4

# Acceptance (see the module docstring). The shape limit is loose on purpose:
# when the detector's corners are off, the margin warp stretches the card a few
# percent, so the true outline is not quite 63:88 here; warping its corners from
# the original photo is what restores the shape. Edge strength is relative to the
# crop's strongest edges, which on a holo card are often inside the artwork, so
# a weaker outline is accepted when its shape is very close to a card.
MAX_ASPECT_ERROR = 0.045
MIN_STRENGTH = 0.60
CLOSE_ASPECT_ERROR = 0.015
MIN_STRENGTH_WHEN_CLOSE = 0.42
MIN_AREA = 0.72
MAX_AREA = 0.97
# The colour just inside each side of the outline (see _inside_colour), from
# INSIDE_NEAR to INSIDE_FAR of the crop's width/height in from the line. A
# card's own border is one colour all round; the printed frame inside it has the
# artwork, name bar and text box just inside, which differ side to side. The
# spread (largest LAB distance between the four sides) weighs in the choice and
# caps what is accepted.
INSIDE_NEAR = 0.006
INSIDE_FAR = 0.022
SPREAD_WEIGHT = 1.5
MAX_SPREAD = 40.0
# The printed border is 1.5-4 mm on every side (thinner on newer cards): ~1-7.5% of the card's width on
# the left and right, ~0.8-6% of its height at the top and bottom. A chosen side
# with another edge that far further out, an even-coloured band between the two
# that differs from what lies beyond, is the printed frame; the outer line is the
# card's edge (see _widen_to_border).
BORDER_RANGE_X = (0.01, 0.075)
BORDER_RANGE_Y = (0.008, 0.06)
BORDER_MIN_STRENGTH = 0.12
BORDER_MIN_CONTRAST = 18.0



@dataclass(frozen=True)
class Refinement:
    """The card's corners in the crop's pixels (TL, TR, BR, BL) and how sure."""

    corners: tuple[tuple[float, float], ...]
    aspect_error: float
    area: float
    strength: float
    # Largest LAB distance between the strips just inside the four sides.
    spread: float = 0.0


def _gradients(rgb):
    """Gradient magnitude across vertical (gx) and horizontal (gy) edges."""
    import cv2
    import numpy as np

    gray = cv2.GaussianBlur(cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32), (5, 5), 0)
    lab = cv2.cvtColor(rgb, cv2.COLOR_RGB2LAB).astype(np.float32)
    gx = np.abs(cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3))
    gy = np.abs(cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3))
    for channel in (1, 2):
        plane = cv2.GaussianBlur(lab[:, :, channel], (5, 5), 0)
        gx = np.maximum(gx, np.abs(cv2.Sobel(plane, cv2.CV_32F, 1, 0, ksize=3)) * 1.5)
        gy = np.maximum(gy, np.abs(cv2.Sobel(plane, cv2.CV_32F, 0, 1, ksize=3)) * 1.5)
    return gx, gy


def _side_candidates(magnitude, band: tuple[int, int]) -> list[tuple[float, float, float]]:
    """Strong near-vertical lines ``x = offset + slope * (y - centre)`` in a band.

    ``magnitude`` is the gradient across the lines (transpose it for the top
    and bottom sides). Returns ``(score, offset, slope)`` for the strongest
    well-separated offsets. A line is scored along the middle three quarters of
    the side, half median and half mean, so a real edge running the whole side
    beats a short glare streak.
    """
    import numpy as np

    height, width = magnitude.shape
    rows = np.arange(int(height * 0.12), int(height * 0.88))
    centre = height / 2.0
    low, high = band
    offsets = np.arange(max(0, low), min(width, high))
    if offsets.size == 0 or rows.size == 0:
        return []
    best = np.full(offsets.size, -1.0)
    best_slope = np.zeros(offsets.size)
    for slope in np.linspace(-MAX_SLOPE, MAX_SLOPE, SLOPE_STEPS):
        xs = np.clip(
            np.round(offsets[:, None] + slope * (rows[None, :] - centre)).astype(int),
            0,
            width - 1,
        )
        values = magnitude[rows[None, :], xs]
        score = 0.5 * np.median(values, axis=1) + 0.5 * values.mean(axis=1)
        better = score > best
        best[better] = score[better]
        best_slope[better] = slope
    picks: list[tuple[float, float, float]] = []
    for index in np.argsort(-best):
        if len(picks) >= CANDIDATES_PER_SIDE:
            break
        if all(abs(offsets[index] - pick[1]) > CANDIDATE_SEPARATION for pick in picks):
            picks.append((float(best[index]), float(offsets[index]), float(best_slope[index])))
    return picks


def _inside_colour(lab, candidate, inward: int):
    """Median LAB colour of a thin strip just inside a near-vertical line.

    ``lab`` is oriented so the line is near-vertical (transpose it for the top
    and bottom sides); ``inward`` is +1 when the card lies at larger x.
    """
    import numpy as np

    height, width = lab.shape[:2]
    _, offset, slope = candidate
    rows = np.arange(int(height * 0.15), int(height * 0.85))
    near = max(1, int(round(width * INSIDE_NEAR)))
    far = max(near + 1, int(round(width * INSIDE_FAR)))
    depths = np.arange(near, far + 1)
    xs = offset + slope * (rows[None, :] - height / 2.0) + inward * depths[:, None]
    xs = np.clip(np.round(xs).astype(int), 0, width - 1)
    samples = lab[np.broadcast_to(rows[None, :], xs.shape), xs]
    return np.median(samples.reshape(-1, 3), axis=0)


def _band_colour(lab, inner, outer, inward: int):
    """Median LAB colour between two near-vertical lines (``inward`` as above)."""
    import numpy as np

    height, width = lab.shape[:2]
    rows = np.arange(int(height * 0.15), int(height * 0.85))
    centre = height / 2.0
    x_in = inner[1] + inner[2] * (rows - centre)
    x_out = outer[1] + outer[2] * (rows - centre)
    fractions = np.linspace(0.25, 0.75, 5)
    xs = x_out[None, :] + fractions[:, None] * (x_in - x_out)[None, :]
    xs = np.clip(np.round(xs).astype(int), 0, width - 1)
    samples = lab[np.broadcast_to(rows[None, :], xs.shape), xs].reshape(-1, 3)
    return np.median(samples, axis=0), float(np.median(np.std(samples, axis=0)))


def _widen_to_border(lab, chosen, pool, inward: int, card_extent: float, border_range):
    """The card's edge for a side whose chosen line may be the printed frame.

    Looks further out (against ``inward``) for a line one border width away. It
    is taken when the band between is evenly coloured and differs from the
    strip beyond the outer line (the background): a border, not a sleeve or a
    toploader seen against the table. Returns the chosen line otherwise.
    """
    import numpy as np

    low, high = border_range
    options = []
    for other in pool:
        distance = (chosen[1] - other[1]) * inward  # > 0 when ``other`` is further out
        if low * card_extent <= distance <= high * card_extent:
            options.append(other)
    for other in sorted(options, key=lambda c: -c[0]):
        band, band_std = _band_colour(lab, chosen, other, inward)
        beyond = _inside_colour(lab, other, -inward)
        if float(np.linalg.norm(band - beyond)) >= BORDER_MIN_CONTRAST and band_std <= 14.0:
            return other
    return chosen


def _spread(colours) -> float:
    import numpy as np

    return max(
        float(np.linalg.norm(colours[i] - colours[j]))
        for i in range(len(colours))
        for j in range(i + 1, len(colours))
    )


def _intersect(vertical, horizontal, centre_x: float, centre_y: float) -> tuple[float, float]:
    """Where ``x = bv + av (y - cy)`` meets ``y = bh + ah (x - cx)``."""
    _, bv, av = vertical
    _, bh, ah = horizontal
    y = (bh + ah * (bv - av * centre_y - centre_x)) / (1.0 - ah * av)
    x = bv + av * (y - centre_y)
    return x, y


def find_card(rgb) -> Refinement | None:
    """The card's outline inside a straightened crop, or ``None`` to keep it.

    ``rgb`` is an H x W x 3 uint8 array (or anything ``numpy.asarray`` reads as
    one). Never raises: any failure abstains.
    """
    try:
        return _find_card(rgb)
    except Exception:  # noqa: BLE001 - refinement is optional
        return None


def _find_card(rgb) -> Refinement | None:
    import cv2
    import numpy as np

    pixels = np.asarray(rgb)
    if pixels.ndim != 3 or pixels.shape[2] < 3:
        return None
    full_height, full_width = pixels.shape[:2]
    if full_height < 64 or full_width < 64:
        return None
    scale = WORK_HEIGHT / full_height
    small = cv2.resize(
        np.ascontiguousarray(pixels[:, :, :3]),
        (max(1, round(full_width * scale)), WORK_HEIGHT),
        interpolation=cv2.INTER_AREA,
    )
    gx, gy = _gradients(small)
    height, width = gx.shape
    band_x = int(width * BAND_FRACTION)
    band_y = int(height * BAND_FRACTION)
    left = _side_candidates(gx, (1, band_x))
    right = _side_candidates(gx, (width - band_x, width - 1))
    top = _side_candidates(gy.T, (1, band_y))
    bottom = _side_candidates(gy.T, (height - band_y, height - 1))
    if not (left and right and top and bottom):
        return None
    strongest = max(candidate[0] for candidate in left + right + top + bottom)
    if strongest <= 0:
        return None
    lab = cv2.cvtColor(small, cv2.COLOR_RGB2LAB).astype(np.float32)
    lab_t = np.ascontiguousarray(lab.transpose(1, 0, 2))
    inside = {
        ("l", c[1]): _inside_colour(lab, c, +1) for c in left
    } | {
        ("r", c[1]): _inside_colour(lab, c, -1) for c in right
    } | {
        ("t", c[1]): _inside_colour(lab_t, c, +1) for c in top
    } | {
        ("b", c[1]): _inside_colour(lab_t, c, -1) for c in bottom
    }

    best = None
    for lft in left:
        for rgt in right:
            card_width = rgt[1] - lft[1]
            if card_width < width * 0.6:
                continue
            for tp in top:
                for btm in bottom:
                    card_height = btm[1] - tp[1]
                    if card_height < height * 0.6:
                        continue
                    aspect_error = abs((card_width / card_height) / CARD_ASPECT - 1.0)
                    if aspect_error > 0.05:
                        continue
                    strength = (lft[0] + rgt[0] + tp[0] + btm[0]) / (4.0 * strongest)
                    area = (card_width * card_height) / float(width * height)
                    skew = abs(lft[1] - (width - rgt[1])) / width + abs(tp[1] - (height - btm[1])) / height
                    spread = _spread((
                        inside[("l", lft[1])], inside[("r", rgt[1])],
                        inside[("t", tp[1])], inside[("b", btm[1])],
                    ))
                    score = (
                        strength + 1.5 * area - 3.0 * aspect_error - 6.0 * skew
                        - SPREAD_WEIGHT * spread / 100.0
                    )
                    if best is None or score > best[0]:
                        best = (score, lft, rgt, tp, btm, aspect_error, area, strength, spread)
    if best is None:
        return None
    _, lft, rgt, tp, btm, aspect_error, area, strength, spread = best
    # The chosen outline may be the printed frame on some sides: widen those
    # to the border's outer edge, then judge the outline that results.
    weak = [c for c in left + right + top + bottom if c[0] >= BORDER_MIN_STRENGTH * strongest]
    card_w, card_h = rgt[1] - lft[1], btm[1] - tp[1]
    lft = _widen_to_border(lab, lft, [c for c in left if c in weak], +1, card_w, BORDER_RANGE_X)
    rgt = _widen_to_border(lab, rgt, [c for c in right if c in weak], -1, card_w, BORDER_RANGE_X)
    tp = _widen_to_border(lab_t, tp, [c for c in top if c in weak], +1, card_h, BORDER_RANGE_Y)
    btm = _widen_to_border(lab_t, btm, [c for c in bottom if c in weak], -1, card_h, BORDER_RANGE_Y)
    card_w, card_h = rgt[1] - lft[1], btm[1] - tp[1]
    aspect_error = abs((card_w / card_h) / CARD_ASPECT - 1.0)
    area = (card_w * card_h) / float(width * height)
    if aspect_error > MAX_ASPECT_ERROR or not (MIN_AREA <= area <= MAX_AREA) or spread > MAX_SPREAD:
        return None
    floor = MIN_STRENGTH_WHEN_CLOSE if aspect_error <= CLOSE_ASPECT_ERROR else MIN_STRENGTH
    if strength < floor:
        return None
    centre_x, centre_y = width / 2.0, height / 2.0
    corners = (
        _intersect(lft, tp, centre_x, centre_y),
        _intersect(rgt, tp, centre_x, centre_y),
        _intersect(rgt, btm, centre_x, centre_y),
        _intersect(lft, btm, centre_x, centre_y),
    )
    return Refinement(
        corners=tuple((x / scale, y / scale) for x, y in corners),
        aspect_error=round(float(aspect_error), 4),
        area=round(float(area), 4),
        strength=round(float(strength), 4),
        spread=round(float(spread), 1),
    )
