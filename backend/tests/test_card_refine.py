"""The tightening pass on a straightened card crop (services/card_refine.py).

Synthetic crops shaped like the margin warp's output: a 63:88 card with a
yellow border and a printed inner frame, sitting a few percent inside a crop of
the same shape on a dark mat or a pale sleeve, sometimes leaning slightly.
"""

import math
import unittest
from unittest.mock import patch

try:
    import cv2  # noqa: F401
    import numpy as np
    from PIL import Image, ImageDraw

    from services import card_refine, cv_crop

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False

CROP_W, CROP_H = 630, 880
YELLOW = (232, 196, 52)
ART_BLUE = (70, 140, 210)


def _crop(*, inset=0.06, lean_deg=0.0, background=(25, 25, 28), border=YELLOW, inner=True):
    """A crop with a card ``inset`` (fraction of each side) from every edge.

    Returns the image and the card's true corners (TL, TR, BR, BL) in pixels.
    """
    image = Image.new("RGB", (CROP_W, CROP_H), background)
    cx, cy = CROP_W / 2, CROP_H / 2
    half_w = CROP_W * (1 - 2 * inset) / 2
    half_h = CROP_H * (1 - 2 * inset) / 2
    angle = math.radians(lean_deg)

    def place(dx, dy):
        return (
            cx + dx * math.cos(angle) - dy * math.sin(angle),
            cy + dx * math.sin(angle) + dy * math.cos(angle),
        )

    corners = [place(-half_w, -half_h), place(half_w, -half_h), place(half_w, half_h), place(-half_w, half_h)]
    draw = ImageDraw.Draw(image)
    draw.polygon(corners, fill=border)
    if inner:
        # The printed frame inside the border: card-shaped and strong too.
        frame = 0.07
        inner_corners = [place(dx * (1 - frame), dy * (1 - frame)) for dx, dy in (
            (-half_w, -half_h), (half_w, -half_h), (half_w, half_h), (-half_w, half_h))]
        draw.polygon(inner_corners, fill=ART_BLUE)
    return image, corners


def _max_corner_error(found, truth):
    return max(math.hypot(fx - tx, fy - ty) for (fx, fy), (tx, ty) in zip(found, truth))


@unittest.skipUnless(DEPS_AVAILABLE, "OpenCV is not installed")
class FindCardTests(unittest.TestCase):
    def test_finds_the_card_edges_not_the_printed_frame(self):
        image, truth = _crop()
        found = card_refine.find_card(np.asarray(image))
        self.assertIsNotNone(found)
        # Within ~1% of the crop's height of every true corner.
        self.assertLess(_max_corner_error(found.corners, truth), 9.0)
        self.assertLessEqual(found.aspect_error, card_refine.MAX_ASPECT_ERROR)

    def test_follows_a_card_that_leans(self):
        image, truth = _crop(lean_deg=1.5)
        found = card_refine.find_card(np.asarray(image))
        self.assertIsNotNone(found)
        self.assertLess(_max_corner_error(found.corners, truth), 12.0)

    def test_a_yellow_card_on_a_white_sleeve_without_a_competing_frame(self):
        # Little luminance step between border and sleeve: colour carries it.
        image, truth = _crop(background=(236, 236, 232), inner=False)
        found = card_refine.find_card(np.asarray(image))
        self.assertIsNotNone(found)
        self.assertLess(_max_corner_error(found.corners, truth), 9.0)

    def test_a_faint_silver_border_beats_the_strong_printed_frame(self):
        # Newer cards: a silver border barely brighter than a grey sleeve, and a
        # strong edge where it meets the artwork. The outline must be the card.
        image, truth = _crop(background=(150, 150, 155), border=(190, 190, 195))
        found = card_refine.find_card(np.asarray(image))
        self.assertIsNotNone(found)
        self.assertLess(_max_corner_error(found.corners, truth), 9.0)

    def test_never_settles_on_the_printed_frame(self):
        # On a white sleeve the yellow-to-art frame is far stronger than the
        # yellow-to-sleeve edge. The pass must then find the card or abstain;
        # a crop onto the printed frame would cut the card's border off.
        image, truth = _crop(background=(236, 236, 232))
        found = card_refine.find_card(np.asarray(image))
        if found is not None:
            self.assertLess(_max_corner_error(found.corners, truth), 9.0)

    def test_abstains_on_a_blank_crop(self):
        image = Image.new("RGB", (CROP_W, CROP_H), (120, 120, 120))
        self.assertIsNone(card_refine.find_card(np.asarray(image)))

    def test_abstains_when_the_outline_would_be_far_too_small(self):
        # A card a quarter in from each side is not this crop's card outline.
        image, _truth = _crop(inset=0.25, inner=False)
        self.assertIsNone(card_refine.find_card(np.asarray(image)))

    def test_abstains_on_unusable_input(self):
        self.assertIsNone(card_refine.find_card(np.zeros((10, 10, 3), dtype=np.uint8)))
        self.assertIsNone(card_refine.find_card(np.zeros((100, 100), dtype=np.uint8)))
        self.assertIsNone(card_refine.find_card(None))


@unittest.skipUnless(DEPS_AVAILABLE, "OpenCV is not installed")
class TightenedWarpTests(unittest.TestCase):
    """The native warp redone onto the refined corners, from the original pixels."""

    def _photo_and_quad(self):
        # A card in a larger photo; the detector's corners sit ~3% inside it.
        photo = Image.new("RGB", (1200, 1600), (22, 22, 24))
        draw = ImageDraw.Draw(photo)
        left, top, right, bottom = 250, 280, 950, 1258  # 700 x 978 ~ 63:88
        draw.rectangle((left, top, right, bottom), fill=YELLOW)
        draw.rectangle((left + 45, top + 60, right - 45, bottom - 60), fill=ART_BLUE)
        inset_x, inset_y = 21, 29
        quad = np.array(
            [
                [left + inset_x, top + inset_y],
                [right - inset_x, top + inset_y],
                [right - inset_x, bottom - inset_y],
                [left + inset_x, bottom - inset_y],
            ],
            dtype=np.float64,
        ) / np.array([1200, 1600], dtype=np.float64)
        return photo, quad

    def test_the_tight_crop_is_all_card(self):
        photo, quad = self._photo_and_quad()
        crop, _ = cv_crop._native_crop_with_quad(photo, quad, 0)
        self.assertIsNotNone(crop)
        pixels = np.asarray(crop, dtype=np.float64)
        # No dark mat left on any side: the outer rows and columns are border.
        for edge in (pixels[2], pixels[-3], pixels[:, 2], pixels[:, -3]):
            self.assertGreater(edge.mean(), 110.0)
        self.assertAlmostEqual(crop.width / crop.height, 63 / 88, places=2)

    def test_without_refining_the_margin_shows_the_mat(self):
        photo, quad = self._photo_and_quad()
        crop, _ = cv_crop._native_crop_with_quad(photo, quad, 0, refine=False)
        pixels = np.asarray(crop.convert("L"), dtype=np.float64)
        self.assertLess(pixels[1].mean(), 60.0)

    def test_an_abstention_keeps_the_margin_crop(self):
        photo, quad = self._photo_and_quad()
        with patch.object(cv_crop.card_refine, "find_card", return_value=None):
            refined, _ = cv_crop._native_crop_with_quad(photo, quad, 0)
        plain, _ = cv_crop._native_crop_with_quad(photo, quad, 0, refine=False)
        self.assertEqual(refined.size, plain.size)
        self.assertEqual(np.asarray(refined).tobytes(), np.asarray(plain).tobytes())

    def test_the_tight_crop_is_not_an_upscale(self):
        photo, quad = self._photo_and_quad()
        tight, _ = cv_crop._native_crop_with_quad(photo, quad, 0)
        loose, _ = cv_crop._native_crop_with_quad(photo, quad, 0, refine=False)
        self.assertLessEqual(tight.height, loose.height)

    def test_the_refine_version_is_part_of_the_crop_identity(self):
        self.assertIn("cropRefine", cv_crop.IDENTITY_KEYS)
        with patch.object(cv_crop, "_load_engine", return_value=None):
            self.assertEqual(cv_crop.cv_identity()["cropRefine"], card_refine.REFINE_VERSION)


if __name__ == "__main__":
    unittest.main()
