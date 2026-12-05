"""Match a card photo's colour and brightness to its catalogue image.

Once a crop has been matched to the card's catalogue image
(``card_register``), the two are aligned pixel for pixel, so the photo's colour
can be corrected against the real thing instead of guessed (auto white balance,
auto levels). Two steps, both global, so the card's own wear, holo and print
stay visible; nothing is painted in from the catalogue:

1. A 3x3 colour matrix plus offset (white balance, brightness, saturation and
   cross-channel casts), fitted by least squares with a pull towards "no
   change" and refitted on the best-matching 70% of pixels, so glare, holo
   sparkle and sleeve reflections do not drag it.
2. A smooth, increasing tone curve per channel, from the median catalogue value
   at each brightness level of the corrected photo: restores contrast and black
   level that the matrix flattens.

The card's outer 4-5% (rounded corners, the last pixel of alignment error) is
left out of both fits. A fit outside sane limits abstains, and the photo is
used as it is.

Used only for the photo kept on a collection card, never for the review
comparison: review compares the photo against the catalogue to confirm the
printing, and matching their colours first would hide a real difference.
"""

from __future__ import annotations

TONE_VERSION = "matrix-curves1"

FIT_SIZE = (252, 352)
KEEP_FRACTION = 0.70
RIDGE = 0.02
CURVE_BINS = 48
SMOOTH = 13
# Sane limits for the colour matrix: per-channel gain, cross-channel terms and
# offset (in 0..1 units).
GAIN_RANGE = (0.5, 2.5)
MAX_CROSS = 0.6
MAX_OFFSET = 0.35


def _pairs(photo, reference):
    import cv2
    import numpy as np

    width, height = FIT_SIZE
    c = cv2.resize(photo, FIT_SIZE, interpolation=cv2.INTER_AREA).reshape(-1, 3).astype(np.float64) / 255.0
    r = cv2.resize(reference, FIT_SIZE, interpolation=cv2.INTER_AREA).reshape(-1, 3).astype(np.float64) / 255.0
    yy, xx = np.mgrid[0:height, 0:width]
    inner = (
        (xx > width * 0.05) & (xx < width * 0.95) & (yy > height * 0.04) & (yy < height * 0.96)
    ).reshape(-1)
    return c, r, inner


def _fit_matrix(c, r, inner):
    import numpy as np

    usable = inner & (c.max(axis=1) < 0.97) & (r.max(axis=1) < 0.98) & (c.min(axis=1) > 0.02)
    if usable.sum() < 500:
        return None
    x = np.hstack([c, np.ones((len(c), 1))])
    identity = np.vstack([np.eye(3), np.zeros((1, 3))])
    chosen = usable.copy()
    matrix = identity
    for _ in range(4):
        xs, ys = x[chosen], r[chosen]
        weight = RIDGE * len(xs)
        matrix = np.linalg.solve(xs.T @ xs + weight * np.eye(4), xs.T @ ys + weight * identity)
        residual = np.linalg.norm(x @ matrix - r, axis=1)
        chosen = usable & (residual <= np.quantile(residual[usable], KEEP_FRACTION))
    gains = np.diag(matrix[:3])
    cross = matrix[:3][~np.eye(3, dtype=bool)]
    if (
        np.any(gains < GAIN_RANGE[0])
        or np.any(gains > GAIN_RANGE[1])
        or np.any(np.abs(cross) > MAX_CROSS)
        or np.any(np.abs(matrix[3]) > MAX_OFFSET)
    ):
        return None
    return matrix


def _apply_matrix(pixels, matrix):
    import numpy as np

    flat = pixels.reshape(-1, 3).astype(np.float32) / 255.0
    out = np.hstack([flat, np.ones((len(flat), 1), np.float32)]) @ matrix.astype(np.float32)
    return (np.clip(out, 0.0, 1.0) * 255.0 + 0.5).astype(np.uint8).reshape(pixels.shape)


def _fit_curves(c, r, inner):
    """One 256-entry lookup per channel, increasing and smooth."""
    import numpy as np

    grid = np.linspace(0.0, 1.0, 256)
    curves = []
    for channel in range(3):
        x, y = c[inner, channel], r[inner, channel]
        edges = np.quantile(x, np.linspace(0.0, 1.0, CURVE_BINS + 1))
        knots_x, knots_y = [], []
        for low, high in zip(edges[:-1], edges[1:]):
            in_bin = (x >= low) & (x <= high)
            if in_bin.sum() < 20:
                continue
            knots_x.append(float(np.median(x[in_bin])))
            knots_y.append(float(np.median(y[in_bin])))
        if len(knots_x) < 8:
            return None
        knots_y = np.maximum.accumulate(np.array(knots_y))
        knots_x = np.concatenate([[0.0], knots_x, [1.0]])
        knots_y = np.concatenate([[0.0], knots_y, [max(float(knots_y[-1]), 1.0)]])
        curve = np.interp(grid, knots_x, knots_y)
        pad = SMOOTH // 2
        curve = np.convolve(np.pad(curve, pad, mode="edge"), np.ones(SMOOTH) / SMOOTH, mode="valid")
        curves.append(np.clip(curve, 0.0, 1.0))
    return np.stack(curves)


def match_to_reference(photo, reference):
    """``photo`` (a PIL image aligned to ``reference``) recoloured, or ``None``.

    Both cover the whole card in the same orientation; the reference is resized
    to the photo internally. Never raises.
    """
    try:
        return _match(photo, reference)
    except Exception:  # noqa: BLE001 - colour matching is optional
        return None


def _match(photo, reference):
    import numpy as np
    from PIL import Image

    pixels = np.ascontiguousarray(np.asarray(photo.convert("RGB")))
    ref = np.ascontiguousarray(np.asarray(reference.convert("RGB")))
    c, r, inner = _pairs(pixels, ref)
    matrix = _fit_matrix(c, r, inner)
    if matrix is None:
        return None
    corrected = _apply_matrix(pixels, matrix)
    c2, _r, _inner = _pairs(corrected, ref)
    curves = _fit_curves(c2, r, inner)
    if curves is None:
        return Image.fromarray(corrected)
    tables = (curves * 255.0 + 0.5).astype(np.uint8)
    out = np.empty_like(corrected)
    for channel in range(3):
        out[:, :, channel] = tables[channel][corrected[:, :, channel]]
    return Image.fromarray(out)
