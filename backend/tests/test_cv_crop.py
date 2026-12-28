"""Tests for the CollectorVision proposal source and its fallback contract."""

import os
import types
import unittest
from unittest.mock import patch

try:
    import numpy as np
    from PIL import Image, ImageDraw

    from services import cv_crop

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False

# Turning a photo for a rotated retry uses OpenCV, which only the Live scan
# image installs (backend/Dockerfile); the release gate runs without it.
try:
    import cv2  # noqa: F401

    CV2_AVAILABLE = True
except ModuleNotFoundError:
    CV2_AVAILABLE = False


RED = (255, 0, 0)
BLUE = (0, 0, 255)
GREEN = (0, 255, 0)


def _square(top, bottom, size=(448, 448)):
    image = Image.new("RGB", size, bottom)
    image.paste(top, (0, 0, size[0], size[1] // 2))
    return image


class _Detection:
    def __init__(self, crop, *, present=True, corners=None):
        self.crop = crop
        self.card_present = present
        if not present:
            self.corners = None
        elif corners is None:
            # Non-finite corners are unusable: the embedder-raster fallback.
            # (A coincident quad is no longer a fallback trigger -- it is
            # rejected before any warp; see QuadRejectionTests.)
            self.corners = np.full((4, 2), np.nan, dtype=np.float32)
        else:
            self.corners = np.asarray(corners, dtype=np.float32)
        self.dewarped_with = None

    def dewarp(self, frame):
        self.dewarped_with = frame
        return self.crop


class _Detector:
    """Returns queued detections and records every frame it was given."""

    def __init__(self, results):
        self.results = list(results)
        self.seen = []

    def detect(self, frame):
        self.seen.append(frame)
        index = min(len(self.seen) - 1, len(self.results) - 1)
        return self.results[index]


class _Embedder:
    """Scores the crop by its top colour: red=1, blue=2."""

    def __init__(self):
        self.calls = 0

    def embed(self, image):
        self.calls += 1
        red, _green, blue = image.getpixel((1, 1))
        return np.asarray([1.0 if red > blue else 2.0], dtype=np.float32)


class _Catalog:
    def search_records(self, embedding, top_k=1):
        score = float(embedding[0])
        return [
            {
                "id": f"id-{score:.0f}",
                "name": f"Card {score:.0f}",
                "score": score,
            }
        ]


def _engine(results=None, *, top=BLUE, bottom=RED, embedder=None, catalog=None):
    """Build a fake engine plus the exact detection queue it will return."""
    if results is None:
        results = [_Detection(_square(top, bottom))]
    detector = _Detector(results)
    detection = next(
        (result for result in results if result.card_present), results[-1]
    )
    return cv_crop._Engine(
        detector=detector,
        embedder=embedder or _Embedder(),
        catalog=catalog or _Catalog(),
        rotate_180=lambda image: image.transpose(Image.Transpose.ROTATE_180),
        catalog_key="milo1/tcgplayer/pokemon",
        catalog_version=75,
    ), detector, detection


def _quad(width, height, box):
    """Normalised TL, TR, BR, BL corners for an axis-aligned card ``box``."""
    left, top, right, bottom = box
    return np.asarray(
        [
            [left / width, top / height],
            [right / width, top / height],
            [right / width, bottom / height],
            [left / width, bottom / height],
        ],
        dtype=np.float32,
    )


def _card_image(width=1200, height=1600, box=(200, 250, 1000, 1450)):
    """A light card on a dark scene with a green marker in its top-left."""
    image = Image.new("RGB", (width, height), (20, 20, 20))
    draw = ImageDraw.Draw(image)
    draw.rectangle(box, fill=(200, 200, 200))
    left, top, _right, _bottom = box
    draw.rectangle((left, top, left + 60, top + 60), fill=GREEN)
    return image


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal dependencies are not installed")
class QuadRejectionTests(unittest.TestCase):
    """The gate that stops a degenerate detection becoming a black crop."""

    def test_a_plausible_card_quad_passes(self):
        self.assertIsNone(
            cv_crop._quad_rejection(_quad(1200, 1600, (200, 250, 1000, 1450)))
        )
        # A card that fills the frame is still a card (the upper area bound only
        # refuses a quad far larger than the photo).
        self.assertIsNone(
            cv_crop._quad_rejection(
                np.asarray(
                    [[0.0, 0.0], [1.0, 0.0], [1.0, 1.0], [0.0, 1.0]],
                    dtype=np.float32,
                )
            )
        )

    def test_the_coincident_corner_case_is_rejected(self):
        # The quad the Dev container actually produced: corners 0 and 1 are
        # identical, so the homography is underdetermined and the warp samples
        # nothing. This must be refused before any warp.
        corners = np.asarray(
            [
                [0.4464752, 0.8929504],
                [0.4464752, 0.8929504],
                [0.55874676, 0.08616188],
                [0.8981723, 0.37597913],
            ],
            dtype=np.float32,
        )
        reason = cv_crop._quad_rejection(corners)
        self.assertIsNotNone(reason)
        self.assertIn("corners 0 and 1", reason)

    def test_three_collinear_corners_are_rejected(self):
        corners = np.asarray(
            [[0.2, 0.2], [0.5, 0.5], [0.8, 0.8], [0.2, 0.8]], dtype=np.float32
        )
        reason = cv_crop._quad_rejection(corners)
        self.assertIsNotNone(reason)
        self.assertIn("collinear", reason)

    def test_a_near_zero_area_quad_is_rejected(self):
        corners = np.asarray(
            [[0.2, 0.5], [0.8, 0.5], [0.8, 0.505], [0.2, 0.505]], dtype=np.float32
        )
        reason = cv_crop._quad_rejection(corners)
        self.assertIsNotNone(reason)
        self.assertIn("area", reason)

    def test_a_bow_tie_quad_is_rejected(self):
        # TL, TR, BR, BL order crossed: the polygon intersects itself.
        corners = np.asarray(
            [[0.1, 0.1], [0.9, 0.9], [0.9, 0.2], [0.2, 0.9]], dtype=np.float32
        )
        reason = cv_crop._quad_rejection(corners)
        self.assertIsNotNone(reason)
        self.assertIn("not convex", reason)

    def test_a_quad_larger_than_the_frame_is_rejected(self):
        corners = np.asarray(
            [[-0.5, -0.5], [1.5, -0.5], [1.5, 1.5], [-0.5, 1.5]], dtype=np.float32
        )
        reason = cv_crop._quad_rejection(corners)
        self.assertIsNotNone(reason)
        self.assertIn("exceeds the frame", reason)

    def test_non_finite_corners_are_left_to_the_embedder_fallback(self):
        corners = np.asarray(
            [[np.nan, 0], [1, 0], [1, 1], [0, 1]], dtype=np.float32
        )
        self.assertIsNone(cv_crop._quad_rejection(corners))


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal dependencies are not installed")
class ReorderCornerTests(unittest.TestCase):
    """Re-ordering the same four predictions when the library's order collapsed."""

    # The four distinct points behind the Dev stem whose quad collapsed: two of
    # the library's four sum/difference picks landed on the same point.
    RAW = np.asarray(
        [
            [0.1044, 0.4178],
            [0.5770, 0.9060],
            [0.4178, 0.0966],
            [0.8851, 0.5274],
        ],
        dtype=np.float64,
    )
    COLLAPSED = np.asarray(
        [
            [0.4464752, 0.8929504],
            [0.4464752, 0.8929504],
            [0.55874676, 0.08616188],
            [0.8981723, 0.37597913],
        ],
        dtype=np.float64,
    )

    @staticmethod
    def _area(points):
        x = points[:, 0]
        y = points[:, 1]
        return float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1))) / 2.0

    def test_reordering_recovers_a_valid_quad_from_the_same_points(self):
        ordered = cv_crop._reorder_corners(self.RAW, 300, 400)

        self.assertIsNotNone(ordered)
        # Nothing is synthesised: the same four predictions, re-ordered.
        self.assertEqual(
            sorted(map(tuple, np.round(ordered, 6))),
            sorted(map(tuple, np.round(self.RAW, 6))),
        )
        self.assertIsNone(cv_crop._quad_rejection(ordered))
        # Positive signed area in the detector's y-down frame is the winding
        # the native warp expects, so the homography cannot mirror the card.
        self.assertGreater(self._area(ordered), 0.0)
        destination = np.asarray(
            [[0.0, 0.0], [99.0, 0.0], [99.0, 139.0], [0.0, 139.0]],
            dtype=np.float64,
        )
        self.assertGreater(
            float(np.linalg.det(cv_crop._homography(ordered, destination))), 0.0
        )
        # The shared canonicalisation makes the shortest pixel edge the top.
        pixels = ordered * np.array([300.0, 400.0])
        edges = np.linalg.norm(pixels - np.roll(pixels, -1, axis=0), axis=1)
        self.assertEqual(int(np.argmin(edges)), 0)

    def test_reordering_matches_the_existing_canonical_order(self):
        # For a quad the sum/difference heuristic handles correctly the angular
        # order must agree with `_canonical_corners` exactly: one convention.
        quad = np.asarray(
            [[0.18, 0.12], [0.82, 0.20], [0.75, 0.88], [0.12, 0.79]],
            dtype=np.float64,
        )
        np.testing.assert_allclose(
            cv_crop._reorder_corners(quad, 1200, 1600),
            cv_crop._canonical_corners(quad, 1200, 1600),
            atol=1e-9,
        )

    def test_reordering_never_mirrors_an_asymmetric_quad(self):
        # An asymmetric quad, its mirror image, and every rotation of both keep
        # the canonical (positive-area) winding: a shuffled input cannot flip
        # the warp, and a mirrored input is re-oriented rather than mirrored.
        quad = np.asarray(
            [[0.2, 0.1], [0.85, 0.22], [0.7, 0.9], [0.1, 0.75]],
            dtype=np.float64,
        )
        mirrored = quad * np.array([-1.0, 1.0]) + np.array([1.0, 0.0])
        for label, points in (("quad", quad), ("mirror", mirrored)):
            for shift in range(4):
                with self.subTest(points=label, shift=shift):
                    ordered = cv_crop._reorder_corners(
                        np.roll(points, shift, axis=0), 1000, 1000
                    )
                    self.assertIsNotNone(ordered)
                    self.assertGreater(self._area(ordered), 0.0)

    def test_reordering_refuses_a_collapsed_pair(self):
        # Three distinct points are not a quad; the fourth is not invented.
        self.assertIsNone(cv_crop._reorder_corners(self.COLLAPSED, 300, 400))

    def test_reordering_refuses_a_quad_the_gate_still_rejects(self):
        collinear = np.asarray(
            [[0.1, 0.5], [0.35, 0.5], [0.65, 0.5], [0.9, 0.5]], dtype=np.float64
        )
        self.assertIsNone(cv_crop._reorder_corners(collinear, 300, 400))

    def test_the_reordered_label_is_distinct(self):
        self.assertNotIn(
            cv_crop.DETECTION_REORDERED,
            (
                cv_crop.DETECTION_AUTO,
                cv_crop.DETECTION_RETRY,
                cv_crop.DETECTION_DOWNSCALE,
                cv_crop.DETECTION_ROTATED,
                cv_crop.DETECTION_NONE,
            ),
        )


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal dependencies are not installed")
class RotatedMappingGateTests(unittest.TestCase):
    """A valid quad must survive the trip through a turned frame.

    The rotated retry maps its corners back into the original frame. That used
    to re-derive their order with the detector's sum/difference heuristic,
    which picks one point twice when the card sits near 45 degrees: a valid
    quad became a coincident one *after* mapping, the result was never
    re-gated, and the warp sampled nothing -- a black crop of a plausible size.
    The mapped quad now keeps its cycle and is gated before anything is warped.
    """

    # The exact counterexample reproduced against HEAD: valid and non-square,
    # and it collapses through 90, 180 and 270 with the old canonicalisation.
    QUAD = np.asarray(
        [
            [0.375, 0.125],
            [0.875, 0.625],
            [0.625, 0.875],
            [0.125, 0.375],
        ],
        dtype=np.float64,
    )

    @staticmethod
    def _cycle(points):
        """The quad's four points as a set, so only the cycle is compared."""
        return sorted(tuple(np.round(point, 9)) for point in np.asarray(points))

    def test_the_counterexample_quad_is_valid_before_mapping(self):
        self.assertIsNone(cv_crop._quad_rejection(self.QUAD))

    def test_a_valid_quad_survives_every_quarter_turn(self):
        for rotation in (90, 180, 270):
            with self.subTest(rotation=rotation):
                turned = cv_crop._rotate_corners(self.QUAD, rotation)

                # The mapping is a rigid rotation applied point by point, so it
                # preserves the array order exactly -- asserted in order here.
                mapped = cv_crop._original_frame_corners(
                    turned, 1000, 1000, 0, rotation
                )
                np.testing.assert_allclose(mapped, self.QUAD, atol=1e-12)

                # What the warp actually uses is the same cycle with its start
                # corner re-chosen, so equality is asserted order-insensitively.
                points, reason = cv_crop._warp_quad(
                    turned, 1000, 1000, 0, rotation
                )
                self.assertIsNone(reason)
                self.assertIsNotNone(points)
                self.assertIsNone(cv_crop._quad_rejection(points))
                self.assertEqual(self._cycle(points), self._cycle(self.QUAD))

    def test_the_mapped_quad_warps_to_source_pixels_not_black(self):
        # End to end: the crop for this quad must contain the card's pixels, not
        # the black rectangle an underdetermined homography produces.
        size = 1000
        image = Image.new("RGB", (size, size), (0, 0, 0))
        ImageDraw.Draw(image).polygon(
            [tuple(point * size) for point in self.QUAD], fill=(200, 180, 160)
        )
        for rotation in (90, 180, 270):
            with self.subTest(rotation=rotation):
                turned = cv_crop._rotate_corners(self.QUAD, rotation)
                crop, _ = cv_crop._native_crop_with_quad(image, turned, 0, rotation)
                self.assertIsNotNone(crop)
                grey = np.asarray(crop.convert("L"), dtype=np.float64)
                self.assertGreater(grey.mean(), 20.0)


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal dependencies are not installed")
class MarginClampTests(unittest.TestCase):
    """The margin is clamped to the raster per side instead of being skipped.

    Skipping a side outright left a card photographed close to the frame's edge
    with no margin on that side, so the crop cut the card. Each side now takes
    the largest fraction of its requested margin that keeps both of its
    endpoints inside the raster.
    """

    # 1200x1600 raster; the card is 800 wide and 1200 tall, with room on every
    # side, so every side takes the whole margin: 0.08 * 1200 = 96 px vertically
    # and 0.08 * 800 = 64 px horizontally, halved at the corners because each
    # corner averages the two adjacent sides.
    CARD = np.asarray(
        [[200.0, 200.0], [1000.0, 200.0], [1000.0, 1400.0], [200.0, 1400.0]],
        dtype=np.float64,
    )

    def _expanded(self, points, width, height, card_width, card_height):
        return cv_crop._expand_quad(points, card_width, card_height, width, height)

    def test_a_side_with_full_room_gets_the_full_margin(self):
        expanded = self._expanded(self.CARD, 1200, 1600, 800.0, 1200.0)
        np.testing.assert_allclose(
            expanded,
            np.asarray(
                [
                    [200 - 32, 200 - 48],
                    [1000 + 32, 200 - 48],
                    [1000 + 32, 1400 + 48],
                    [200 - 32, 1400 + 48],
                ],
                dtype=np.float64,
            ),
            atol=1e-9,
        )

    def test_a_side_with_partial_room_gets_a_partial_non_zero_margin(self):
        # The bottom edge sits 24 px above the last raster row, but the margin
        # wants 0.08 * 1375 = 110 px there. The side keeps 24 of the 110 px
        # instead of being skipped.
        points = self.CARD.copy()
        points[2][1] = points[3][1] = 1575.0
        card_height = 1375.0
        self.assertAlmostEqual(
            cv_crop._margin_room(
                (points[2], points[3]), np.array([0.0, 1.0]), 0.08 * card_height, 1200, 1600
            ),
            24.0 / (0.08 * card_height),
            places=12,
        )

        expanded = self._expanded(points, 1200, 1600, 800.0, card_height)
        # The bottom corners move down by half the applied offset (24 px), so
        # the margin is present but smaller than the 55 px a full margin would
        # have moved them.
        for corner in (2, 3):
            self.assertGreater(expanded[corner][1], 1575.0)
            self.assertAlmostEqual(expanded[corner][1], 1575.0 + 12.0, places=9)
            self.assertLess(expanded[corner][1] - 1575.0, 55.0)
        # The side moved as a unit: its endpoints share the same x shift.
        self.assertAlmostEqual(
            expanded[2][0] - points[2][0], -(expanded[3][0] - points[3][0]), places=9
        )

    def test_a_side_with_no_room_gets_no_margin(self):
        # The bottom edge is the raster's last row: no room at all.
        points = self.CARD.copy()
        points[2][1] = points[3][1] = 1599.0
        self.assertEqual(
            cv_crop._margin_room(
                (points[2], points[3]),
                np.array([0.0, 1.0]),
                0.08 * 1399.0,
                1200,
                1600,
            ),
            0.0,
        )

        expanded = self._expanded(points, 1200, 1600, 800.0, 1399.0)
        # The bottom edge stays on the last row; only the left and right margins
        # move those corners sideways.
        self.assertEqual(expanded[2][1], 1599.0)
        self.assertEqual(expanded[3][1], 1599.0)
        self.assertGreater(expanded[2][0], 1000.0)
        self.assertLess(expanded[3][0], 200.0)

    def test_a_quad_near_a_corner_expands_without_leaving_the_raster(self):
        # Two sides have no room (the top and left raster edges); the other two
        # take the full margin. Nothing may leave the raster.
        points = np.asarray(
            [[0.0, 0.0], [600.0, 0.0], [600.0, 900.0], [0.0, 900.0]],
            dtype=np.float64,
        )
        expanded = self._expanded(points, 1000, 1000, 600.0, 900.0)
        self.assertTrue(np.all(expanded[:, 0] >= 0.0))
        self.assertTrue(np.all(expanded[:, 1] >= 0.0))
        self.assertTrue(np.all(expanded[:, 0] <= 999.0))
        self.assertTrue(np.all(expanded[:, 1] <= 999.0))
        # It did expand: the right and bottom edges moved outwards.
        self.assertGreater(expanded[1][0], 600.0)
        self.assertGreater(expanded[2][1], 900.0)
        # And the sides with no room did not move their edge off the frame.
        self.assertEqual(expanded[0][1], 0.0)
        self.assertEqual(expanded[3][0], 0.0)

    def test_the_quad_stays_convex_after_clamping(self):
        # A realistic perspective quad with its bottom side clamped hard: the
        # per-side clamp must not shear the card into a non-convex polygon.
        points = np.asarray(
            [
                [300.0, 120.0],
                [1150.0, 220.0],
                [1120.0, 1580.0],
                [330.0, 1560.0],
            ],
            dtype=np.float64,
        )
        width, height = 1400, 1600
        expanded = self._expanded(points, width, height, 860.0, 1440.0)

        def turns(polygon):
            values = []
            for index in range(4):
                first = polygon[index]
                second = polygon[(index + 1) % 4]
                third = polygon[(index + 2) % 4]
                values.append(
                    float(
                        (second[0] - first[0]) * (third[1] - second[1])
                        - (second[1] - first[1]) * (third[0] - second[0])
                    )
                )
            return values

        original = turns(points)
        clamped = turns(expanded)
        self.assertTrue(all(value > 0 for value in original))
        self.assertTrue(all(value > 0 for value in clamped))
        self.assertTrue(np.all(expanded[:, 0] >= 0.0))
        self.assertTrue(np.all(expanded[:, 1] <= height - 1))

        def area(polygon):
            x = polygon[:, 0]
            y = polygon[:, 1]
            return float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1))) / 2.0

        self.assertGreater(area(expanded), area(points))


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal dependencies are not installed")
class NativeWarpGeometryTests(unittest.TestCase):
    """The native warp maps the destination frame onto the expanded quad.

    PIL's PERSPECTIVE transform takes eight coefficients with an implicit
    constant 1 in the denominator, so the inverse homography must be divided by
    its [2, 2] element first. An axis-aligned quad hides the difference (its
    inverse already has [2, 2] == 1); a perspective quad does not, and without
    the division the warp samples inside its own corners, which silently
    cancels the margin the crop exists to add.
    """

    # A perspective quad: the card is wider at the bottom than at the top, so
    # the inverse homography's [2, 2] element is measurably away from 1.
    QUAD = np.asarray(
        [[120.0, 140.0], [480.0, 100.0], [520.0, 700.0], [90.0, 760.0]],
        dtype=np.float64,
    )
    SIZE = (600, 800)
    COLOURS = (RED, GREEN, BLUE, (255, 255, 0))

    def test_the_warp_samples_the_expanded_quad_at_its_corners(self):
        width, height = self.SIZE
        measured_width, measured_height = cv_crop._quad_metrics(self.QUAD)
        source = cv_crop._expand_quad(
            self.QUAD, measured_width, measured_height, width, height
        )
        out_width, out_height = cv_crop._target_size(
            measured_width, measured_height
        )
        destination = np.asarray(
            [
                [0.0, 0.0],
                [out_width - 1.0, 0.0],
                [out_width - 1.0, out_height - 1.0],
                [0.0, out_height - 1.0],
            ],
            dtype=np.float64,
        )
        inverse = np.linalg.inv(cv_crop._homography(source, destination))
        # The quad must actually exercise the bug: if its [2, 2] were 1 this
        # test would pass with the unnormalised coefficients too.
        self.assertGreater(abs(float(inverse[2, 2]) - 1.0), 0.02)

        image = Image.new("RGB", self.SIZE, (10, 10, 10))
        draw = ImageDraw.Draw(image)
        draw.polygon([tuple(point) for point in self.QUAD], fill=(210, 210, 210))
        for (x, y), colour in zip(source, self.COLOURS):
            draw.rectangle((x - 14, y - 14, x + 14, y + 14), fill=colour)

        # The expanded quad's corners are under test, so without the
        # tightening pass that would trim the margin back to the card.
        crop = cv_crop._native_crop_with_quad(
            image, self.QUAD / np.asarray([width, height], dtype=np.float64), 0, refine=False
        )[0]
        self.assertIsNotNone(crop)
        for point, colour in zip(
            (
                (3, 3),
                (out_width - 4, 3),
                (out_width - 4, out_height - 4),
                (3, out_height - 4),
            ),
            self.COLOURS,
        ):
            sampled = crop.getpixel(point)
            for channel, expected in zip(sampled, colour):
                self.assertAlmostEqual(
                    channel,
                    expected,
                    delta=60,
                    msg=f"{point} sampled {sampled}, expected {colour}",
                )


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal dependencies are not installed")
class CvCropTests(unittest.TestCase):
    def setUp(self):
        self.env = patch.dict(os.environ, {})
        self.env.start()
        cv_crop.reset_state()

    def tearDown(self):
        cv_crop.reset_state()
        self.env.stop()

    def _propose(self, engine, image=None):
        if image is None:
            image = Image.new("RGB", (300, 400), (10, 10, 10))
        with patch.object(cv_crop, "_load_engine", return_value=engine), patch.object(
            cv_crop, "_to_bgr", side_effect=lambda frame: frame
        ), patch.object(
            cv_crop, "_pad_border", side_effect=lambda frame: ("padded", frame)
        ):
            return cv_crop.propose_with_collectorvision(image)

    @staticmethod
    def _marker_centroid(image):
        """Where the green top-left marker ended up, as (x, y)."""
        arr = np.asarray(image.convert("RGB"), dtype=np.int16)
        mask = (arr[:, :, 1] > 150) & (arr[:, :, 0] < 100) & (arr[:, :, 2] < 100)
        ys, xs = np.nonzero(mask)
        return float(xs.mean()), float(ys.mean())

    def test_default_crop_source_is_phone(self):
        # The backend image sets SCAN_CROP_SOURCE, so drop it to see the default.
        with patch.dict(os.environ):
            os.environ.pop("SCAN_CROP_SOURCE", None)
            self.assertEqual(cv_crop.crop_source(), "phone")

    def test_known_crop_source_is_read_from_the_environment(self):
        with patch.dict(os.environ, {"SCAN_CROP_SOURCE": "collectorvision"}):
            self.assertEqual(cv_crop.crop_source(), "collectorvision")

    def test_unknown_crop_source_warns_once_and_stays_phone(self):
        with patch.dict(os.environ, {"SCAN_CROP_SOURCE": "magic"}), self.assertLogs(
            "services.cv_crop", level="WARNING"
        ) as logs:
            self.assertEqual(cv_crop.crop_source(), "phone")
            self.assertEqual(cv_crop.crop_source(), "phone")
        self.assertEqual(len(logs.output), 1)

    def test_crop_is_restored_to_the_card_frame_not_the_square(self):
        engine, _detector, _detection = _engine()
        proposal = self._propose(engine)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.image.mode, "RGB")
        self.assertEqual((proposal.width, proposal.height), (448, 626))
        self.assertEqual((proposal.width, proposal.height), proposal.image.size)
        self.assertNotEqual(proposal.width, proposal.height)
        self.assertAlmostEqual(
            proposal.width / proposal.height, 63 / 88, places=3
        )

    def test_native_warp_uses_the_original_pixels_and_measured_size(self):
        image = _card_image()
        corners = _quad(1200, 1600, (200, 250, 1000, 1450))
        engine, _detector, _detection = _engine([_Detection(_square(BLUE, RED), corners=corners)])
        proposal = self._propose(engine, image)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
        # The measured card is 800x1200 px; 63:88 fitted inside it is 800x1117.
        self.assertGreater(proposal.width, 448)
        self.assertGreater(proposal.height, 626)
        self.assertLessEqual(proposal.width, 800)
        self.assertLessEqual(proposal.height, 1200)
        self.assertEqual((proposal.width, proposal.height), proposal.image.size)
        self.assertAlmostEqual(
            proposal.width / proposal.height, 63 / 88, places=2
        )
        # The green top-left marker survives the warp in the top-left quadrant.
        # It is inset by the margin, so the literal corner pixel is background.
        marker_x, marker_y = self._marker_centroid(proposal.image)
        self.assertLess(marker_x, proposal.width / 2)
        self.assertLess(marker_y, proposal.height / 2)
        red, green, blue = proposal.image.getpixel((int(marker_x), int(marker_y)))
        self.assertGreater(green, red)
        self.assertGreater(green, blue)

    def test_native_half_turn_rotates_the_warped_output(self):
        image = _card_image()
        corners = _quad(1200, 1600, (200, 250, 1000, 1450))
        # Red on top loses to the half turn, so the crop must be rotated.
        engine, _detector, _detection = _engine(
            [_Detection(_square(RED, BLUE), corners=corners)]
        )
        proposal = self._propose(engine, image)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
        self.assertEqual(proposal.turned_cw, 180)
        # The marker moved from the top-left to the bottom-right quadrant.
        marker_x, marker_y = self._marker_centroid(proposal.image)
        self.assertGreater(marker_x, proposal.width / 2)
        self.assertGreater(marker_y, proposal.height / 2)
        red, green, blue = proposal.image.getpixel((int(marker_x), int(marker_y)))
        self.assertGreater(green, red)
        self.assertGreater(green, blue)

    def test_coincident_corners_are_rejected_before_any_warp(self):
        corners = np.asarray(
            [
                [0.4464752, 0.8929504],
                [0.4464752, 0.8929504],
                [0.55874676, 0.08616188],
                [0.8981723, 0.37597913],
            ],
            dtype=np.float32,
        )
        engine, _detector, detection = _engine(
            [_Detection(_square(BLUE, RED), corners=corners)]
        )
        with self.assertLogs("services.cv_crop", level="DEBUG") as logs:
            proposal = self._propose(engine)

        self.assertIsNone(proposal)
        # Rejected before the warp: no native warp and no dewarp were asked for.
        self.assertIsNone(detection.dewarped_with)
        self.assertIn("rejected", "\n".join(logs.output))

    def test_non_finite_corners_fall_back_to_the_embedder_raster(self):
        corners = np.asarray(
            [[np.nan, 0], [1, 0], [1, 1], [0, 1]], dtype=np.float32
        )
        engine, _detector, _detection = _engine(
            [_Detection(_square(BLUE, RED), corners=corners)]
        )
        proposal = self._propose(engine)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_EMBEDDER)

    def test_a_card_near_the_bottom_edge_keeps_a_bottom_margin(self):
        # The card's bottom border is 39 px above the raster's last row, less
        # than the 8% margin wants, so that side gets a clamped partial margin.
        # Before the clamp it was skipped and the crop ended inside the card;
        # the bottom rows must now be background like the top rows.
        image = _card_image(box=(200, 250, 1000, 1560))
        corners = _quad(1200, 1600, (200, 250, 1000, 1560))
        engine, _detector, _detection = _engine(
            [_Detection(_square(BLUE, RED), corners=corners)]
        )
        # The margin itself is under test: without the tightening pass, which
        # would otherwise trim it back to this clean synthetic card's edges.
        with patch.object(cv_crop.card_refine, "find_card", return_value=None):
            proposal = self._propose(engine, image)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
        grey = np.asarray(proposal.image.convert("L"), dtype=np.float64)
        self.assertLess(grey[-1].mean(), 100.0)
        self.assertLess(grey[-2].mean(), 100.0)
        self.assertGreater(grey[grey.shape[0] // 2].mean(), 150.0)
        self.assertAlmostEqual(proposal.width / proposal.height, 63 / 88, places=2)

    def test_a_card_filling_the_frame_gets_no_margin_without_failing(self):
        # Every side is against the raster edge, so the clamp leaves the quad
        # alone; the crop is still produced.
        image = _card_image(box=(0, 0, 1200, 1600))
        corners = _quad(1200, 1600, (0, 0, 1200, 1600))
        engine, _detector, _detection = _engine([_Detection(_square(BLUE, RED), corners=corners)])
        proposal = self._propose(engine, image)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
        self.assertGreater(proposal.width, 448)
        self.assertLessEqual(proposal.width, 1200)
        self.assertLessEqual(proposal.height, 1600)

    def test_native_crop_never_upscales_beyond_the_measured_card(self):
        # 300x440 px of a 1200x1600 frame: a small but usable card (the gate
        # refuses anything under 1% of the frame).
        image = _card_image(box=(400, 600, 700, 1040))
        corners = _quad(1200, 1600, (400, 600, 700, 1040))
        engine, _detector, _detection = _engine([_Detection(_square(BLUE, RED), corners=corners)])
        proposal = self._propose(engine, image)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
        self.assertLessEqual(proposal.width, 300)
        self.assertLessEqual(proposal.height, 440)

    def test_native_crop_is_capped_at_max_edge(self):
        width, height = cv_crop._target_size(10000, 14000)
        self.assertLessEqual(max(width, height), cv_crop.MAX_EDGE)
        self.assertGreater(height, 2000)
        self.assertAlmostEqual(width / height, 63 / 88, places=2)

        width, height = cv_crop._target_size(60, 100)
        self.assertLessEqual(width, 60)
        self.assertLessEqual(height, 100)

    def test_upright_choice_keeps_the_pixels_unmoved(self):
        # Blue on top scores 2 upright; the half turn would score 1.
        engine, _detector, _detection = _engine(top=BLUE, bottom=RED)
        proposal = self._propose(engine)

        self.assertEqual(proposal.turned_cw, 0)
        red, _green, blue = proposal.image.getpixel((proposal.width // 2, 4))
        self.assertGreater(blue, red)

    def test_half_turn_choice_is_applied_to_the_returned_pixels(self):
        # Red on top scores 1 upright; the half turn puts blue on top and wins.
        engine, _detector, _detection = _engine(top=RED, bottom=BLUE)
        proposal = self._propose(engine)

        self.assertEqual(proposal.turned_cw, 180)
        red, _green, blue = proposal.image.getpixel((proposal.width // 2, 4))
        self.assertGreater(blue, red)
        self.assertEqual(proposal.identification.id, "id-2")
        self.assertEqual(proposal.identification.name, "Card 2")
        self.assertEqual(proposal.identification.score, 2.0)

    def test_first_detection_failure_retries_on_a_replicated_border(self):
        engine, detector, detection = _engine(
            [
                _Detection(None, present=False),
                _Detection(_square(BLUE, RED)),
            ]
        )
        with patch.object(cv_crop, "_load_engine", return_value=engine), patch.object(
            cv_crop, "_to_bgr", side_effect=lambda image: image
        ), patch.object(
            cv_crop, "_pad_border", side_effect=lambda frame: ("padded", frame)
        ) as padder:
            proposal = cv_crop.propose_with_collectorvision(
                Image.new("RGB", (300, 400), (10, 10, 10))
            )

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_RETRY)
        padder.assert_called_once()
        self.assertEqual(len(detector.seen), 2)
        self.assertEqual(detector.seen[1][0], "padded")
        self.assertEqual(detection.dewarped_with[0], "padded")

    def test_no_card_in_either_attempt_returns_none(self):
        engine, _detector, _detection = _engine(
            [_Detection(None, present=False)]
        )
        self.assertIsNone(self._propose(engine))

    def test_the_proposal_carries_the_quad_its_warp_used(self):
        # The crop's source pixels and the caller's edge verdict must come from
        # one detection, so the proposal hands back the exact corners it
        # warped: the detected four points in 0..1 of the supplied image.
        image = Image.new("RGB", (300, 400), (10, 10, 10))
        corners = _quad(300, 400, (30, 40, 270, 360))
        engine, _detector, _detection = _engine(
            [_Detection(_square(BLUE, RED), corners=corners)]
        )

        with patch.object(
            cv_crop,
            "_native_crop_with_quad",
            wraps=cv_crop._native_crop_with_quad,
        ) as native:
            proposal = self._propose(engine, image)

        self.assertIsNotNone(proposal)
        native.assert_called_once()
        self.assertEqual(len(proposal.quad), 4)
        for point, corner in zip(proposal.quad, corners):
            self.assertAlmostEqual(point[0], float(corner[0]), places=5)
            self.assertAlmostEqual(point[1], float(corner[1]), places=5)
        # The edges the verdict will measure are the card's own corners, inset
        # from this frame on every side.
        for u, v in proposal.quad:
            self.assertGreater(u, 0.0)
            self.assertLess(u, 1.0)
            self.assertGreater(v, 0.0)
            self.assertLess(v, 1.0)
        # A second detection is not paid for: the proposal path detects once.
        self.assertEqual(len(_detector.seen), 1)

    def test_no_card_does_not_spend_the_downscale_attempt(self):
        # A clean "no card" is an answer: the extra pass exists only for a quad
        # the gate refused, so the ordinary fallback costs no extra inference.
        engine, detector, _detection = _engine([_Detection(None, present=False)])
        with patch.object(cv_crop, "_downscale_frame") as downscale:
            self.assertIsNone(self._propose(engine))

        downscale.assert_not_called()
        self.assertEqual(len(detector.seen), 2)

    def test_a_rejected_quad_retries_on_a_replicated_border(self):
        # The first pass returns a coincident-corner quad; the padded retry
        # finds the card. The rejected detection must not be fatal.
        degenerate = np.asarray(
            [
                [0.4464752, 0.8929504],
                [0.4464752, 0.8929504],
                [0.55874676, 0.08616188],
                [0.8981723, 0.37597913],
            ],
            dtype=np.float32,
        )
        valid = _quad(300, 400, (30, 40, 270, 360))
        engine, detector, _detection = _engine(
            [
                _Detection(_square(BLUE, RED), corners=degenerate),
                _Detection(_square(BLUE, RED), corners=valid),
            ]
        )
        first, retry = detector.results

        with patch.object(cv_crop, "_load_engine", return_value=engine), patch.object(
            cv_crop, "_to_bgr", side_effect=lambda image: image
        ), patch.object(
            cv_crop, "_pad_border", side_effect=lambda frame: ("padded", frame)
        ):
            proposal = cv_crop.propose_with_collectorvision(
                Image.new("RGB", (300, 400), (10, 10, 10))
            )

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_RETRY)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
        self.assertEqual(len(detector.seen), 2)
        self.assertEqual(detector.seen[1][0], "padded")
        # The refused quad was never dewarped; the accepted one was.
        self.assertIsNone(first.dewarped_with)
        self.assertEqual(retry.dewarped_with[0], "padded")

    def test_a_coincident_pair_is_reordered_before_the_scale_retries(self):
        # The detector's four predictions are distinct; only the library's
        # ordering collapsed them. The same points re-ordered are accepted on
        # the original frame, so no scale or orientation pass is spent.
        collapsed = np.asarray(
            [
                [0.4464752, 0.8929504],
                [0.4464752, 0.8929504],
                [0.55874676, 0.08616188],
                [0.8981723, 0.37597913],
            ],
            dtype=np.float32,
        )
        raw = np.asarray(
            [
                [0.1044, 0.4178],
                [0.5770, 0.9060],
                [0.4178, 0.0966],
                [0.8851, 0.5274],
            ],
            dtype=np.float64,
        )
        calls = []

        class RecordingDetection(_Detection):
            def dewarp(self, frame):
                calls.append(frame)
                return super().dewarp(frame)

        detection = RecordingDetection(_square(BLUE, RED), corners=collapsed)
        engine, detector, _detection = _engine([detection])
        image = Image.new("RGB", (300, 400), (10, 10, 10))

        with patch.object(
            cv_crop, "_raw_points", return_value=raw
        ) as raw_points, patch.object(cv_crop, "_downscale_frame") as downscale:
            proposal = self._propose(engine, image)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_REORDERED)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
        self.assertAlmostEqual(proposal.width / proposal.height, 63 / 88, places=2)
        # The border retry ran, but the repair accepted the original frame.
        self.assertEqual(len(detector.seen), 2)
        self.assertIs(calls[0], image)
        raw_points.assert_called_once()
        downscale.assert_not_called()
        # The library's result is copied, never mutated in place.
        np.testing.assert_array_equal(detection.corners, collapsed)

    def test_a_failed_reorder_falls_through_to_the_downscale_pass(self):
        # Four distinct but collinear predictions still fail the gate, so the
        # repair is refused and the existing chain continues unchanged.
        collapsed = np.asarray(
            [
                [0.4464752, 0.8929504],
                [0.4464752, 0.8929504],
                [0.55874676, 0.08616188],
                [0.8981723, 0.37597913],
            ],
            dtype=np.float32,
        )
        collinear = np.asarray(
            [[0.1, 0.5], [0.35, 0.5], [0.65, 0.5], [0.9, 0.5]], dtype=np.float64
        )
        valid = _quad(300, 400, (30, 40, 270, 360))
        engine, detector, _detection = _engine(
            [
                _Detection(_square(BLUE, RED), corners=collapsed),
                _Detection(_square(BLUE, RED), corners=collapsed),
                _Detection(_square(BLUE, RED), corners=valid),
            ]
        )

        with patch.object(
            cv_crop, "_raw_points", return_value=collinear
        ) as raw_points, patch.object(
            cv_crop,
            "_downscale_frame",
            side_effect=lambda frame, size: (("downscaled", frame), size),
        ):
            proposal = self._propose(engine)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_DOWNSCALE)
        self.assertEqual(len(detector.seen), 3)
        self.assertEqual(raw_points.call_count, 2)

    def test_a_clean_detection_is_never_reordered(self):
        corners = _quad(300, 400, (30, 40, 270, 360))
        engine, _detector, _detection = _engine(
            [_Detection(_square(BLUE, RED), corners=corners)]
        )

        with patch.object(cv_crop, "_raw_points") as raw_points:
            proposal = self._propose(engine)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_AUTO)
        raw_points.assert_not_called()

    def test_a_non_coincident_refusal_is_not_reordered(self):
        # A bow-tie is real bad geometry, not an ordering collapse: the raw
        # points are never consulted and the retry chain handles it.
        bow_tie = np.asarray(
            [[0.1, 0.1], [0.9, 0.9], [0.9, 0.2], [0.2, 0.9]], dtype=np.float32
        )
        valid = _quad(300, 400, (30, 40, 270, 360))
        engine, detector, _detection = _engine(
            [
                _Detection(_square(BLUE, RED), corners=bow_tie),
                _Detection(_square(BLUE, RED), corners=bow_tie),
                _Detection(_square(BLUE, RED), corners=valid),
            ]
        )

        with patch.object(cv_crop, "_raw_points") as raw_points, patch.object(
            cv_crop,
            "_downscale_frame",
            side_effect=lambda frame, size: (("downscaled", frame), size),
        ):
            proposal = self._propose(engine)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_DOWNSCALE)
        raw_points.assert_not_called()

    def test_a_rejected_retry_falls_back_to_one_downscaled_pass(self):
        degenerate = np.asarray(
            [
                [0.4464752, 0.8929504],
                [0.4464752, 0.8929504],
                [0.55874676, 0.08616188],
                [0.8981723, 0.37597913],
            ],
            dtype=np.float32,
        )
        valid = _quad(300, 400, (30, 40, 270, 360))
        engine, detector, _detection = _engine(
            [
                _Detection(_square(BLUE, RED), corners=degenerate),
                _Detection(_square(BLUE, RED), corners=degenerate),
                _Detection(_square(BLUE, RED), corners=valid),
            ]
        )
        downscaled = detector.results[2]

        with patch.object(cv_crop, "_load_engine", return_value=engine), patch.object(
            cv_crop, "_to_bgr", side_effect=lambda image: image
        ), patch.object(
            cv_crop, "_pad_border", side_effect=lambda frame: ("padded", frame)
        ), patch.object(
            cv_crop,
            "_downscale_frame",
            side_effect=lambda frame, size: (("downscaled", frame), size),
        ) as downscale, patch.object(cv_crop, "_rotate_frame") as rotate:
            proposal = cv_crop.propose_with_collectorvision(
                Image.new("RGB", (300, 400), (10, 10, 10))
            )

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_DOWNSCALE)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
        downscale.assert_called_once()
        rotate.assert_not_called()
        self.assertEqual(len(detector.seen), 3)
        self.assertEqual(detector.seen[2][0], "downscaled")
        self.assertEqual(downscaled.dewarped_with[0], "downscaled")
        self.assertGreater(proposal.width, 0)
        self.assertAlmostEqual(
            proposal.width / proposal.height, 63 / 88, places=2
        )

    def test_a_quad_rejected_by_every_attempt_returns_none(self):
        degenerate = np.asarray(
            [
                [0.4464752, 0.8929504],
                [0.4464752, 0.8929504],
                [0.55874676, 0.08616188],
                [0.8981723, 0.37597913],
            ],
            dtype=np.float32,
        )
        engine, detector, detection = _engine(
            [_Detection(_square(BLUE, RED), corners=degenerate)]
        )

        with patch.object(cv_crop, "_load_engine", return_value=engine), patch.object(
            cv_crop, "_to_bgr", side_effect=lambda image: image
        ), patch.object(
            cv_crop, "_pad_border", side_effect=lambda frame: ("padded", frame)
        ), patch.object(
            cv_crop,
            "_downscale_frame",
            side_effect=lambda frame, size: (("downscaled", frame), size),
        ), self.assertLogs("services.cv_crop", level="DEBUG") as logs:
            proposal = cv_crop.propose_with_collectorvision(
                Image.new("RGB", (300, 400), (10, 10, 10))
            )

        self.assertIsNone(proposal)
        self.assertIsNone(detection.dewarped_with)
        # auto, border retry, downscale, then the two turns that change this
        # solid frame (180 leaves it identical and is skipped).
        self.assertEqual(len(detector.seen), 5)
        output = "\n".join(logs.output)
        # Each refused attempt is logged with its gate reason and its mode.
        self.assertEqual(output.count("corners 0 and 1"), 5)
        self.assertIn("auto quad rejected", output)
        self.assertIn("retry_border_replicate quad rejected", output)
        self.assertIn("retry_downscale quad rejected", output)
        self.assertIn("retry_rotated at 90 degrees quad rejected", output)
        self.assertIn("retry_rotated at 270 degrees quad rejected", output)

    def test_rotated_corners_map_back_to_the_same_frame_positions(self):
        # The exact inverse: turning a known quad into a rotated frame and
        # mapping it back returns the original points, for every quarter turn.
        quad = _quad(1200, 1600, (200, 250, 1000, 1450)).astype(np.float64)
        for rotation in (90, 180, 270):
            with self.subTest(rotation=rotation):
                turned = cv_crop._rotate_corners(quad, rotation)
                back = cv_crop._unrotate_corners(turned, rotation)
                np.testing.assert_allclose(back, quad, atol=1e-6)
                # And the detector's canonical re-ordering leaves that order
                # intact for this portrait card.
                canonical = cv_crop._canonical_corners(back, 1200, 1600)
                np.testing.assert_allclose(canonical, quad, atol=1e-6)

    def test_rotate_frame_matches_the_corner_mapping_direction(self):
        # A marker pixel proves the pixel turn and the corner mapping use the
        # same clockwise convention; otherwise a real detection would map back
        # to the wrong place even though the formulas round-trip.
        height, width = 40, 60
        frame = np.zeros((height, width, 3), dtype=np.uint8)
        x, y = 10, 30
        frame[y, x] = 255
        point = np.repeat(
            np.array([[(x + 0.5) / width, (y + 0.5) / height]], dtype=np.float64),
            4,
            axis=0,
        )
        for rotation in (90, 180, 270):
            with self.subTest(rotation=rotation):
                rotated, size = cv_crop._rotate_frame(frame, rotation)
                expected = cv_crop._rotate_corners(point, rotation)[0]
                ys, xs = np.nonzero(rotated[:, :, 0])
                self.assertEqual(len(xs), 1)
                self.assertAlmostEqual(
                    (xs[0] + 0.5) / size[0], expected[0], places=6
                )
                self.assertAlmostEqual(
                    (ys[0] + 0.5) / size[1], expected[1], places=6
                )

    def test_a_rotation_that_leaves_the_frame_unchanged_is_skipped(self):
        frame = np.full((400, 300, 3), 10, dtype=np.uint8)
        self.assertIsNone(cv_crop._rotate_frame(frame, 180))
        rotated = cv_crop._rotate_frame(frame, 90)
        self.assertIsNotNone(rotated)
        self.assertEqual(rotated[1], (400, 300))

    def _propose_after_rotation(self, rotation, image, original_quad):
        """Queue refusals through the earlier turns, then a hit at ``rotation``."""
        degenerate = np.asarray(
            [
                [0.4464752, 0.8929504],
                [0.4464752, 0.8929504],
                [0.55874676, 0.08616188],
                [0.8981723, 0.37597913],
            ],
            dtype=np.float32,
        )
        # auto and the padded retry both refuse; this frame is small enough
        # that the downscale pass is skipped.
        results = [
            _Detection(_square(BLUE, RED), corners=degenerate) for _ in range(2)
        ]
        for angle in (90, 180, 270):
            if angle == rotation:
                results.append(
                    _Detection(
                        _square(BLUE, RED),
                        corners=cv_crop._rotate_corners(original_quad, angle),
                    )
                )
                break
            results.append(_Detection(_square(BLUE, RED), corners=degenerate))
        engine, detector, _detection = _engine(results)
        return self._propose(engine, image), detector

    @unittest.skipUnless(CV2_AVAILABLE, "OpenCV is not installed")
    def test_each_rotation_is_accepted_and_maps_its_corners_back(self):
        # A card upright in a 300x400 frame; the detector reports it in the
        # turned frame's coordinates and the crop must still come back upright.
        image = _card_image(width=300, height=400, box=(50, 62, 250, 362))
        quad = _quad(300, 400, (50, 62, 250, 362))
        for rotation in (90, 180, 270):
            with self.subTest(rotation=rotation):
                proposal, detector = self._propose_after_rotation(
                    rotation, image, quad
                )
                self.assertIsNotNone(proposal)
                self.assertEqual(proposal.detection, cv_crop.DETECTION_ROTATED)
                self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
                # The green top-left marker is back in the top-left quadrant:
                # the crop is the original pixels in the original frame, not a
                # turned copy of them.
                marker_x, marker_y = self._marker_centroid(proposal.image)
                self.assertLess(marker_x, proposal.width / 2)
                self.assertLess(marker_y, proposal.height / 2)
                self.assertAlmostEqual(
                    proposal.width / proposal.height, 63 / 88, places=2
                )
                # auto, padded, then only the turns up to and including this one.
                self.assertEqual(
                    len(detector.seen), 2 + (90, 180, 270).index(rotation) + 1
                )

    # The coincident pair the old canonicalisation produced from a valid quad.
    COLLAPSED = np.asarray(
        [
            [0.4464752, 0.8929504],
            [0.4464752, 0.8929504],
            [0.55874676, 0.08616188],
            [0.8981723, 0.37597913],
        ],
        dtype=np.float64,
    )

    def _propose_with_collapsing_mapping(self, engine, collapse_at):
        """Propose while the mapping collapses the quad for ``collapse_at``.

        ``collapse_at`` is the set of quarter turns whose mapping returns the
        collapsed pair. The mapping is a rigid rotation now, so a degenerate
        *mapped* quad cannot arise naturally; this injects the collapse the old
        canonicalisation produced so the gate at the point of use is exercised.
        """
        original_map = cv_crop._original_frame_corners

        def map_corners(corners, width, height, pad, rotation=0):
            if rotation % 360 in collapse_at:
                return self.COLLAPSED
            return original_map(corners, width, height, pad, rotation)

        with patch.object(
            cv_crop, "_original_frame_corners", side_effect=map_corners
        ), patch.object(
            cv_crop,
            "_native_crop_with_quad",
            wraps=cv_crop._native_crop_with_quad,
        ) as native, self.assertLogs(
            "services.cv_crop", level="DEBUG"
        ) as logs:
            proposal = self._propose(engine)
        return proposal, native, "\n".join(logs.output)

    @unittest.skipUnless(CV2_AVAILABLE, "OpenCV is not installed")
    def test_a_quad_degenerate_after_mapping_is_refused_and_never_warped(self):
        # Every turned attempt maps back to a coincident pair, so no attempt is
        # accepted: the chain ends with no proposal and nothing was warped.
        valid = _quad(300, 400, (30, 40, 270, 360))
        engine, detector, _detection = _engine(
            [
                _Detection(_square(BLUE, RED), corners=self.COLLAPSED),
                _Detection(_square(BLUE, RED), corners=self.COLLAPSED),
                _Detection(
                    _square(BLUE, RED), corners=cv_crop._rotate_corners(valid, 90)
                ),
                _Detection(
                    _square(BLUE, RED), corners=cv_crop._rotate_corners(valid, 270)
                ),
            ]
        )
        turned = detector.results[2:]

        proposal, native, output = self._propose_with_collapsing_mapping(
            engine, collapse_at={90, 270}
        )

        self.assertIsNone(proposal)
        native.assert_not_called()
        for detection in turned:
            self.assertIsNone(detection.dewarped_with)
        # The refusal is the mapped quad's coincident pair, not a missing card.
        self.assertIn(
            "retry_rotated at 90 degrees quad rejected (corners 0 and 1", output
        )
        self.assertIn(
            "retry_rotated at 270 degrees quad rejected (corners 0 and 1", output
        )

    @unittest.skipUnless(CV2_AVAILABLE, "OpenCV is not installed")
    def test_a_mapped_refusal_continues_to_the_next_turned_attempt(self):
        # Only the 90-degree mapping collapses; the chain must carry on to 270
        # and warp that attempt, never the refused one.
        valid = _quad(300, 400, (30, 40, 270, 360))
        engine, detector, _detection = _engine(
            [
                _Detection(_square(BLUE, RED), corners=self.COLLAPSED),
                _Detection(_square(BLUE, RED), corners=self.COLLAPSED),
                _Detection(
                    _square(BLUE, RED), corners=cv_crop._rotate_corners(valid, 90)
                ),
                _Detection(
                    _square(BLUE, RED), corners=cv_crop._rotate_corners(valid, 270)
                ),
            ]
        )
        refused, accepted = detector.results[2:]

        proposal, native, _output = self._propose_with_collapsing_mapping(
            engine, collapse_at={90}
        )

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_ROTATED)
        self.assertEqual(proposal.crop_raster, cv_crop.CROP_RASTER_NATIVE)
        self.assertEqual(len(detector.seen), 4)
        native.assert_called_once()
        self.assertIsNone(refused.dewarped_with)
        self.assertIsNotNone(accepted.dewarped_with)

    def test_rotation_never_runs_when_an_earlier_attempt_passed(self):
        image = _card_image()
        corners = _quad(1200, 1600, (200, 250, 1000, 1450))
        engine, detector, _detection = _engine(
            [_Detection(_square(BLUE, RED), corners=corners)]
        )
        with patch.object(cv_crop, "_rotate_frame") as rotate:
            proposal = self._propose(engine, image)

        self.assertIsNotNone(proposal)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_AUTO)
        rotate.assert_not_called()
        self.assertEqual(len(detector.seen), 1)

    def test_rotation_does_not_run_after_a_clean_no_card(self):
        engine, detector, _detection = _engine([_Detection(None, present=False)])
        with patch.object(cv_crop, "_rotate_frame") as rotate:
            self.assertIsNone(self._propose(engine))

        rotate.assert_not_called()
        self.assertEqual(len(detector.seen), 2)

    def test_engine_failure_in_identification_still_returns_the_crop(self):
        engine, _detector, _detection = _engine(
            embedder=types.SimpleNamespace(embed=lambda image: 1 / 0)
        )
        with self.assertLogs("services.cv_crop", level="WARNING") as logs:
            proposal = self._propose(engine)
        self.assertIsNotNone(proposal)
        self.assertIsNone(proposal.identification)
        self.assertEqual(proposal.turned_cw, 0)
        self.assertIn("identification failed", "\n".join(logs.output))

    def test_catalogue_failure_still_returns_the_crop(self):
        class BrokenCatalog:
            def search_records(self, embedding, top_k=1):
                raise RuntimeError("catalogue offline")

        engine, _detector, _detection = _engine(catalog=BrokenCatalog())
        with self.assertLogs("services.cv_crop", level="WARNING") as logs:
            proposal = self._propose(engine)

        self.assertIsNotNone(proposal)
        self.assertIsNone(proposal.identification)
        self.assertEqual(proposal.turned_cw, 0)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_AUTO)
        self.assertEqual((proposal.width, proposal.height), (448, 626))
        self.assertIn("identification failed", "\n".join(logs.output))

    def test_orientation_failure_returns_the_crop_unturned(self):
        engine, _detector, _detection = _engine(top=RED, bottom=BLUE)

        def broken_rotate(image):
            raise RuntimeError("rotation broke")

        engine.rotate_180 = broken_rotate
        with self.assertLogs("services.cv_crop", level="WARNING") as logs:
            proposal = self._propose(engine)

        self.assertIsNotNone(proposal)
        self.assertIsNone(proposal.identification)
        self.assertEqual(proposal.turned_cw, 0)
        self.assertEqual(proposal.detection, cv_crop.DETECTION_AUTO)
        # The pixels are the upright crop: red stayed on top.
        red, _green, blue = proposal.image.getpixel((proposal.width // 2, 4))
        self.assertGreater(red, blue)
        self.assertIn("identification failed", "\n".join(logs.output))

    def test_identification_is_present_when_the_catalogue_answers(self):
        engine, _detector, _detection = _engine()
        proposal = self._propose(engine)
        self.assertIsNotNone(proposal.identification)
        self.assertEqual(proposal.identification.id, "id-2")

    def test_cv_identity_records_the_artefacts_and_crop_aspect(self):
        engine, _detector, _detection = _engine()
        identity = cv_crop.cv_identity(engine)

        self.assertEqual(set(identity), set(cv_crop.IDENTITY_KEYS))
        self.assertEqual(identity["algorithmVersion"], cv_crop.CV_ALGORITHM_VERSION)
        self.assertEqual(identity["catalogKey"], "milo1/tcgplayer/pokemon")
        self.assertEqual(identity["catalogVersion"], 75)
        self.assertEqual(
            identity["cropAspect"],
            [cv_crop.CARD_ASPECT_WIDTH, cv_crop.CARD_ASPECT_HEIGHT],
        )
        self.assertEqual(len(cv_crop.cv_identity_digest(identity)), 64)

    def test_changing_any_identity_field_changes_the_digest(self):
        baseline = {
            "algorithmVersion": "cv1",
            "libraryCommit": "a" * 40,
            "detectorFile": "cornelius-2.12.onnx",
            "detectorSha256": "b" * 64,
            "embedderFile": "model.onnx",
            "embedderSha256": "c" * 64,
            "catalogKey": "milo1/tcgplayer/pokemon",
            "catalogVersion": 75,
            "cropAspect": [63, 88],
            "cropRefine": "edges3",
            "cropRegister": "sift-ecc1",
        }
        digest = cv_crop.cv_identity_digest(baseline)
        self.assertEqual(set(baseline), set(cv_crop.IDENTITY_KEYS))

        for key in baseline:
            mutated = dict(baseline)
            if key == "catalogVersion":
                mutated[key] = baseline[key] + 1
            elif key == "cropAspect":
                mutated[key] = [1, 1]
            else:
                mutated[key] = f"changed-{baseline[key]}"
            self.assertNotEqual(
                cv_crop.cv_identity_digest(mutated),
                digest,
                f"changing {key} left the digest unchanged",
            )
        with patch.object(
            cv_crop, "_import_library", side_effect=ImportError("no collector_vision")
        ), self.assertLogs("services.cv_crop", level="WARNING") as logs:
            self.assertIsNone(cv_crop.propose_with_collectorvision(Image.new("RGB", (8, 8))))
            self.assertIsNone(cv_crop.propose_with_collectorvision(Image.new("RGB", (8, 8))))
        unavailable = [line for line in logs.output if "unavailable" in line]
        self.assertEqual(len(unavailable), 1)

    def test_engine_is_initialised_once_and_its_cost_is_logged(self):
        catalog = types.SimpleNamespace(
            catalog_key="milo1/tcgplayer/pokemon",
            version=75,
            card_ids=["a", "b"],
        )
        fake_module = types.SimpleNamespace(
            Catalog=types.SimpleNamespace(load=lambda *args, **kwargs: catalog),
            NeuralCornerDetector=lambda **kwargs: object(),
            rotate_card_180=lambda image: image,
        )
        with patch.object(
            cv_crop, "_import_library", side_effect=lambda: fake_module
        ) as importer, patch.object(
            cv_crop, "_resolve_embedder", return_value=(object(), None)
        ), self.assertLogs(
            "services.cv_crop", level="INFO"
        ) as logs:
            first = cv_crop._load_engine()
            second = cv_crop._load_engine()

        self.assertIs(first, second)
        self.assertEqual(importer.call_count, 1)
        self.assertIn("initialised in", "\n".join(logs.output))

    def test_reset_state_allows_a_fresh_initialisation(self):
        with patch.object(
            cv_crop, "_import_library", side_effect=ImportError("missing")
        ):
            cv_crop.propose_with_collectorvision(Image.new("RGB", (8, 8)))
        self.assertIsNotNone(cv_crop._unavailable_reason)
        cv_crop.reset_state()
        self.assertIsNone(cv_crop._unavailable_reason)
        self.assertIsNone(cv_crop._engine)


if __name__ == "__main__":
    unittest.main()
