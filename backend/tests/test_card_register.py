"""Matching a card's catalogue image into a photo (services/card_register.py)."""

import math
import unittest
from unittest.mock import patch

try:
    import cv2
    import numpy as np
    from PIL import Image, ImageDraw

    from services import card_register, cv_crop

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


def _reference(seed=1, size=(600, 825)):
    """A synthetic 'catalogue card': textured enough for features to match."""
    rng = np.random.default_rng(seed)
    width, height = size
    image = Image.new("RGB", size, (200, 200, 205))
    draw = ImageDraw.Draw(image)
    draw.rectangle((20, 20, width - 21, height - 21), fill=(230, 200, 60))
    draw.rectangle((50, 90, width - 51, 430), fill=(80, 130, 200))
    for _ in range(260):
        x, y = int(rng.integers(40, width - 60)), int(rng.integers(40, height - 60))
        r = int(rng.integers(4, 22))
        colour = tuple(int(c) for c in rng.integers(0, 255, 3))
        if rng.random() < 0.5:
            draw.ellipse((x, y, x + r, y + r), fill=colour)
        else:
            draw.rectangle((x, y, x + r * 2, y + r), fill=colour)
    return np.asarray(image)


def _photo(reference, corners, size=(900, 1200), background=(30, 30, 34)):
    """``reference`` warped onto ``corners`` in a photo of ``size``."""
    height, width = reference.shape[:2]
    source = np.float32([[0, 0], [width - 1, 0], [width - 1, height - 1], [0, height - 1]])
    matrix = cv2.getPerspectiveTransform(source, np.float32(corners))
    canvas = np.full((size[1], size[0], 3), background, dtype=np.uint8)
    return cv2.warpPerspective(reference, matrix, size, dst=canvas, borderMode=cv2.BORDER_TRANSPARENT)


def _error(found, truth):
    return max(math.hypot(fx - tx, fy - ty) for (fx, fy), (tx, ty) in zip(found, truth))


@unittest.skipUnless(DEPS_AVAILABLE, "OpenCV is not installed")
class RegisterTests(unittest.TestCase):
    def test_finds_the_corners_of_a_card_in_perspective(self):
        reference = _reference()
        truth = [(130, 160), (760, 190), (790, 1060), (110, 1030)]
        found = card_register.register(_photo(reference, truth), reference)
        self.assertIsNotNone(found)
        self.assertGreaterEqual(found.inliers, card_register.MIN_INLIERS)
        self.assertLess(_error(found.corners, truth), 3.0)

    def test_the_outline_is_upright_even_for_an_upside_down_card(self):
        reference = _reference()
        # The card lies upside down: its top-left corner is at the bottom right.
        truth = [(780, 1040), (140, 1050), (120, 170), (770, 150)]
        found = card_register.register(_photo(reference, truth), reference)
        self.assertIsNotNone(found)
        self.assertLess(_error(found.corners, truth), 3.0)

    def test_abstains_for_a_different_card(self):
        found = card_register.register(
            _photo(_reference(seed=1), [(130, 160), (760, 190), (790, 1060), (110, 1030)]),
            _reference(seed=2),
        )
        self.assertIsNone(found)

    def test_abstains_on_blank_or_unusable_input(self):
        reference = _reference()
        self.assertIsNone(card_register.register(np.full((1200, 900, 3), 90, np.uint8), reference))
        self.assertIsNone(card_register.register(np.zeros((10, 10, 3), np.uint8), reference))
        self.assertIsNone(card_register.register(None, reference))


@unittest.skipUnless(DEPS_AVAILABLE, "OpenCV is not installed")
class ShapeInSourceTests(unittest.TestCase):
    """A card inside a framed sleeve: the wrong shape in the crop, right in the photo."""

    # The Raikou case (job 424 photo 23): the margin warp stretched a sleeve
    # to card shape, so the card inside measured 0.828 wide-to-tall against
    # the reference's 0.727, a 13.9% error.
    REF_ASPECT = 0.727
    # Built only when numpy is present: a class body runs even when skipped.
    STRETCHED = np.float64([[100, 100], [928, 100], [928, 1100], [100, 1100]]) if DEPS_AVAILABLE else None

    def test_the_stretched_outline_is_refused_in_the_crop(self):
        self.assertFalse(
            card_register._plausible(self.STRETCHED, 1100, 1300, self.REF_ASPECT)
        )

    def test_the_same_outline_is_accepted_once_mapped_to_the_photo(self):
        # The margin warp's inverse undoes the stretch: x shrinks by 0.878.
        to_source = np.diag([0.878, 1.0, 1.0])
        self.assertTrue(
            card_register._plausible(
                self.STRETCHED, 1100, 1300, self.REF_ASPECT, to_source
            )
        )

    def test_a_card_shaped_crop_outline_needs_no_rescue(self):
        # A card photographed at an angle: card-shaped in the crop, whatever
        # the perspective makes of it in the photo.
        square = np.float64([[100, 100], [827, 100], [827, 1100], [100, 1100]])
        self.assertTrue(
            card_register._plausible(
                square, 1100, 1300, self.REF_ASPECT, np.diag([1.4, 1.0, 1.0])
            )
        )

    def test_a_wrong_shape_in_the_photo_is_still_refused(self):
        self.assertFalse(
            card_register._plausible(
                self.STRETCHED, 1100, 1300, self.REF_ASPECT, np.eye(3)
            )
        )


@unittest.skipUnless(DEPS_AVAILABLE, "OpenCV is not installed")
class ReferenceCropTests(unittest.TestCase):
    """The margin crop redone onto the matched outline, from the original photo."""

    def setUp(self):
        self.reference = _reference()
        self.truth = [(260, 300), (900, 330), (930, 1190), (240, 1170)]
        self.photo = Image.fromarray(_photo(self.reference, self.truth, size=(1200, 1500)))
        # The detector's corners: a few percent inside the card and skewed.
        inner = np.float32([[290, 340], [870, 360], [895, 1150], [275, 1130]])
        self.quad = inner / np.float32([1200, 1500])

    def test_a_reference_match_gives_an_upright_card_filling_the_crop(self):
        report = {}
        crop, _ = cv_crop._native_crop_with_quad(
            self.photo, self.quad, 0, reference=self.reference, report=report
        )
        self.assertEqual(report["refine"], "reference")
        expected = cv2.resize(self.reference, crop.size, interpolation=cv2.INTER_AREA).astype(np.float64)
        diff = np.abs(np.asarray(crop, dtype=np.float64) - expected).mean()
        self.assertLess(diff, 18.0)

    def test_the_report_carries_the_card_outline_in_the_photo(self):
        report = {}
        cv_crop._native_crop_with_quad(
            self.photo, self.quad, 0, reference=self.reference, report=report
        )
        found = [(u * 1200, v * 1500) for u, v in report["card_quad"]]
        self.assertLess(_error(found, self.truth), 4.0)

    def test_without_a_match_the_edge_pass_or_the_margin_is_used(self):
        report = {}
        with patch.object(cv_crop.card_register, "register", return_value=None):
            cv_crop._native_crop_with_quad(
                self.photo, self.quad, 0, reference=self.reference, report=report
            )
        self.assertIn(report["refine"], ("edges", None))

    def test_the_register_version_is_part_of_the_crop_identity(self):
        self.assertIn("cropRegister", cv_crop.IDENTITY_KEYS)
        with patch.object(cv_crop, "_load_engine", return_value=None):
            self.assertEqual(cv_crop.cv_identity()["cropRegister"], card_register.REGISTER_VERSION)


if __name__ == "__main__":
    unittest.main()
