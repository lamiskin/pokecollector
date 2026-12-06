"""Find a card's exact outline by matching its catalogue image.

When the card in a photo is known (the scanner's match in review, the confirmed
card for a saved photo), its catalogue scan shows exactly what the whole card
looks like. Matching the two gives the perspective between them, and the
catalogue image's four corners, mapped into the photo, are the real card's
corners: sleeve edges, glare and a faint silver border no longer matter, and the
result is upright by construction.

How:

- SIFT keypoints on both images (grey, contrast-equalised), matched with a
  ratio test, then a RANSAC homography. Typical cards give hundreds of inlier
  matches; a wrong card (a mistaken scanner match) gives few, and the caller
  falls back to the edge pass (``card_refine``).
- ECC then polishes that homography to sub-pixel accuracy over the whole image.
  If ECC does not converge the RANSAC estimate is kept.

It abstains unless there are enough inliers, the mapped outline is a convex,
card-sized quadrilateral, and it lies (nearly) inside the image it came from.
Tried on the Dev scan corpus (2026-12-05): 106 of 107 confirmed cards with a
catalogue image matched (236-1700 inliers; the one miss is a blurred photo),
about 0.5 s per crop. A card bent in a toploader is matched as well as a flat
homography allows.
"""

from __future__ import annotations

from dataclasses import dataclass

# Part of the crop identity (cv_crop): a crop made by another rule is remade.
REGISTER_VERSION = "sift-ecc2"

REFERENCE_HEIGHT = 900
PHOTO_HEIGHT = 1100
SIFT_FEATURES = 5000
RATIO = 0.75
RANSAC_THRESHOLD = 4.0
MIN_INLIERS = 40
MIN_INLIER_RATIO = 0.25
# The mapped outline, as a share of the image's area, and how far outside the
# image a corner may fall (as a share of its size). The image is usually the
# margin crop, which is clamped to the photo: a card near the photo's edge runs
# past it, while the final warp still samples the whole original photo.
MIN_AREA = 0.30
MAX_OUTSIDE = 0.15
# The outline's side ratio may differ this much from the reference's own.
MAX_SHAPE_ERROR = 0.12


@dataclass(frozen=True)
class Registration:
    """The card's corners in the photo's pixels (TL, TR, BR, BL)."""

    corners: tuple[tuple[float, float], ...]
    inliers: int
    matches: int
    ecc: float | None


def _grey(rgb, height: int):
    import cv2

    scale = height / float(rgb.shape[0])
    small = cv2.resize(
        rgb, (max(1, round(rgb.shape[1] * scale)), height), interpolation=cv2.INTER_AREA
    )
    grey = cv2.cvtColor(small, cv2.COLOR_RGB2GRAY)
    return cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8)).apply(grey), scale


def register(photo, reference, to_source=None) -> Registration | None:
    """Where the reference card lies in ``photo``, or ``None`` to abstain.

    Both are H x W x 3 RGB arrays (or anything ``numpy.asarray`` reads as one).
    ``to_source`` is an optional 3x3 homography from ``photo``'s pixels to the
    photo it was warped from (the margin crop's inverse). When given, an
    outline whose shape fails in ``photo`` gets a second chance there: the
    margin warp stretches what it framed to card shape, so a card inside a
    framed sleeve is the wrong shape in the crop but the right shape in the
    photo it came from. It only rescues, never refuses: a card photographed at
    an angle is card-shaped in the crop (the warp removed the perspective) but
    not in the photo, so the crop stays the first test. Never raises.
    """
    try:
        return _register(photo, reference, to_source)
    except Exception:  # noqa: BLE001 - registration is optional
        return None


def _register(photo, reference, to_source=None) -> Registration | None:
    import cv2
    import numpy as np

    photo = np.ascontiguousarray(np.asarray(photo)[:, :, :3])
    reference = np.ascontiguousarray(np.asarray(reference)[:, :, :3])
    if photo.ndim != 3 or reference.ndim != 3 or min(photo.shape[:2]) < 64 or min(reference.shape[:2]) < 64:
        return None
    ref_grey, ref_scale = _grey(reference, REFERENCE_HEIGHT)
    photo_grey, photo_scale = _grey(photo, PHOTO_HEIGHT)

    sift = cv2.SIFT_create(nfeatures=SIFT_FEATURES)
    ref_points, ref_desc = sift.detectAndCompute(ref_grey, None)
    photo_points, photo_desc = sift.detectAndCompute(photo_grey, None)
    if ref_desc is None or photo_desc is None or len(ref_points) < 20 or len(photo_points) < 20:
        return None
    matcher = cv2.FlannBasedMatcher({"algorithm": 1, "trees": 5}, {"checks": 64})
    good = [
        pair[0]
        for pair in matcher.knnMatch(ref_desc, photo_desc, k=2)
        if len(pair) == 2 and pair[0].distance < RATIO * pair[1].distance
    ]
    if len(good) < MIN_INLIERS:
        return None
    source = np.float32([ref_points[m.queryIdx].pt for m in good])
    target = np.float32([photo_points[m.trainIdx].pt for m in good])
    homography, mask = cv2.findHomography(
        source, target, cv2.RANSAC, RANSAC_THRESHOLD, maxIters=5000, confidence=0.999
    )
    if homography is None or mask is None:
        return None
    inliers = int(mask.sum())
    if inliers < MIN_INLIERS or inliers < MIN_INLIER_RATIO * len(good):
        return None

    ecc = None
    try:
        criteria = (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 200, 1e-6)
        # ECC finds the warp with photo(warp(x)) ~ reference(x): reference to photo.
        ecc, polished = cv2.findTransformECC(
            ref_grey.astype(np.float32),
            photo_grey.astype(np.float32),
            homography.astype(np.float32),
            cv2.MOTION_HOMOGRAPHY,
            criteria,
            None,
            5,
        )
        homography = polished.astype(np.float64)
        ecc = float(ecc)
    except cv2.error:
        ecc = None

    # Working scales back to full resolution: reference pixels to photo pixels.
    full = np.diag([1.0 / photo_scale, 1.0 / photo_scale, 1.0]) @ homography @ np.diag(
        [ref_scale, ref_scale, 1.0]
    )
    ref_h, ref_w = reference.shape[:2]
    corners = cv2.perspectiveTransform(
        np.float32([[0, 0], [ref_w - 1, 0], [ref_w - 1, ref_h - 1], [0, ref_h - 1]]).reshape(-1, 1, 2),
        full,
    ).reshape(-1, 2)
    if not _plausible(corners, photo.shape[1], photo.shape[0], ref_w / float(ref_h), to_source):
        return None
    return Registration(
        corners=tuple((float(x), float(y)) for x, y in corners),
        inliers=inliers,
        matches=len(good),
        ecc=None if ecc is None else round(ecc, 4),
    )


def _plausible(corners, width: int, height: int, ref_aspect: float, to_source=None) -> bool:
    """A convex, card-sized, card-shaped outline (nearly) inside the photo.

    Size and position are judged in ``photo``. Shape is judged there too, and,
    when that fails and ``to_source`` is given, again after mapping the corners
    through it (see ``register``).
    """
    import cv2
    import numpy as np

    if not np.all(np.isfinite(corners)):
        return False
    if not cv2.isContourConvex(np.float32(corners).reshape(-1, 1, 2)):
        return False
    area = abs(float(cv2.contourArea(np.float32(corners))))
    if area < MIN_AREA * width * height:
        return False
    slack_x, slack_y = MAX_OUTSIDE * width, MAX_OUTSIDE * height
    if (
        corners[:, 0].min() < -slack_x
        or corners[:, 1].min() < -slack_y
        or corners[:, 0].max() > width - 1 + slack_x
        or corners[:, 1].max() > height - 1 + slack_y
    ):
        return False
    if _card_shaped(corners, ref_aspect):
        return True
    if to_source is None:
        return False
    mapped = np.column_stack([corners, np.ones(4)]) @ np.asarray(to_source, dtype=np.float64).T
    if np.any(np.abs(mapped[:, 2]) < 1e-12):
        return False
    return _card_shaped(mapped[:, :2] / mapped[:, 2:3], ref_aspect)


def _card_shaped(corners, ref_aspect: float) -> bool:
    """Whether the outline's side ratio is within ``MAX_SHAPE_ERROR`` of the reference's."""
    import numpy as np

    if not np.all(np.isfinite(corners)):
        return False
    top = np.hypot(*(corners[1] - corners[0]))
    bottom = np.hypot(*(corners[2] - corners[3]))
    left = np.hypot(*(corners[3] - corners[0]))
    right = np.hypot(*(corners[2] - corners[1]))
    if min(top, bottom, left, right) <= 0:
        return False
    shape = ((top + bottom) / 2.0) / ((left + right) / 2.0)
    return abs(shape / ref_aspect - 1.0) <= MAX_SHAPE_ERROR
