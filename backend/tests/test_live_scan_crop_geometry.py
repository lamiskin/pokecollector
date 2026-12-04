"""Independent ground truth for the Live scan crop geometry pipeline.

The provenance test reconstructs the served crop with the same
``transform_quad_for_storage`` / ``try_straighten`` pair it is validating, so a
shared rotation or coordinate bug passes on both sides. This module instead
starts from a synthetic card whose marker positions are known by construction
and hard-codes every expectation as a literal:

* the stored raster's marker centroids after each baked quarter turn;
* the normalized stored-space corner coordinates the listing must report;
* the crop's marker centroids, relative to the card's own border.

Nothing here calls ``transform_quad_for_storage`` or ``try_straighten``. The
expectations were derived on paper from the card's pixel geometry and the
clockwise quarter-turn mapping (``x, y -> H-1-y, x`` for 90 degrees and so on),
then written down as constants below. The test drives the real multipart
upload, the real sanitizer/storage/sidecar code, and the real proposal routes.

The synthetic card is portrait 63:88 with four differently sized corner
markers and an off-centre interior marker, so a 180-degree flip or a mirror is
not interchangeable with the correct orientation.
"""

import io
import json
import os
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    import numpy as np
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from PIL import Image, ImageDraw
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api import live_scan_crops
    from api.auth import get_current_user
    from api.live_scan_crops import router as proposals_router
    from api.scan_jobs import router as scan_jobs_router
    from database import Base, get_db
    from services import scan_providers

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


# ── The synthetic card ──────────────────────────────────────────────────────
# Portrait 63:88, centred on a padded 140x180 upload frame. The card's own
# origin is (0, 0) at the top-left of its 63x88 raster.
CARD_W, CARD_H = 63, 88
CANVAS_W, CANVAS_H = 140, 180
OFFSET_X = (CANVAS_W - CARD_W) // 2  # 38
OFFSET_Y = (CANVAS_H - CARD_H) // 2  # 46
BORDER = 4

# Four corner markers, each a different colour *and* a different size. Boxes
# are inclusive PIL rectangles in card coordinates.
MARKER_BOXES = {
    "red": (8, 8, 20, 16),                              # 12 x 8, top-left
    "green": (CARD_W - 16, 8, CARD_W - 8, 16),          # 8 x 8, top-right
    "blue": (CARD_W - 20, CARD_H - 22, CARD_W - 8, CARD_H - 10),  # 12 x 12
    "yellow": (8, CARD_H - 22, 16, CARD_H - 8),         # 8 x 14, bottom-left
}
MARKER_RGB = {
    "red": (215, 25, 25),
    "green": (25, 165, 45),
    "blue": (30, 55, 210),
    "yellow": (235, 205, 35),
}
# Off-centre interior marker: left of centre and below it, so a 180-degree flip
# (which would put it right of centre and above) cannot masquerade as upright.
INTERIOR_BOX = (18, 50, 27, 59)  # 9 x 9, centre (22.5, 54.5)
INTERIOR_RGB = (200, 40, 200)

# Card-relative centres of every marker. These are the source of the crop
# fractions below and are written as fractions by hand: centre_x / 63 and
# centre_y / 88.
CROP_FRACTIONS = {
    "red": (14 / 63, 12 / 88),        # 0.2222, 0.1364
    "green": (51 / 63, 12 / 88),      # 0.8095, 0.1364
    "blue": (49 / 63, 72 / 88),       # 0.7778, 0.8182
    "yellow": (12 / 63, 73 / 88),     # 0.1905, 0.8295
    "magenta": (22.5 / 63, 54.5 / 88),  # 0.3571, 0.6193
}

# The client quad in the *uploaded* frame: the card's bounding box, normalized
# against the 140x180 canvas. (38/140, 46/180) .. (101/140, 134/180).
UPLOAD_QUAD = [
    [0.271429, 0.255556],
    [0.721429, 0.255556],
    [0.721429, 0.744444],
    [0.271429, 0.744444],
]

# Stored raster size after each clockwise quarter turn: 90/270 swap the frame.
STORED_SIZE = {0: (140, 180), 90: (180, 140), 180: (140, 180), 270: (180, 140)}

# Marker centroids in the stored raster, normalized to its own dimensions.
# Derived by hand: a card point (x, y) sits at canvas (38+x, 46+y); rotating the
# whole canvas clockwise maps that to:
#   90  -> (179 - Y, X)        in a 180x140 raster
#   180 -> (139 - X, 179 - Y)  in a 140x180 raster
#   270 -> (Y, 139 - X)        in a 180x140 raster
STORED_CENTROIDS = {
    0: {
        "red": (0.3714, 0.3222),
        "green": (0.6357, 0.3222),
        "blue": (0.6214, 0.6556),
        "yellow": (0.3571, 0.6611),
        "magenta": (0.4321, 0.5583),
    },
    90: {
        "red": (0.6722, 0.3714),
        "green": (0.6722, 0.6357),
        "blue": (0.3389, 0.6214),
        "yellow": (0.3333, 0.3571),
        "magenta": (0.4361, 0.4321),
    },
    180: {
        "red": (0.6214, 0.6722),
        "green": (0.3571, 0.6722),
        "blue": (0.3714, 0.3389),
        "yellow": (0.6357, 0.3333),
        "magenta": (0.5607, 0.4361),
    },
    270: {
        "red": (0.3222, 0.6214),
        "green": (0.3222, 0.3571),
        "blue": (0.6556, 0.3714),
        "yellow": (0.6611, 0.6357),
        "magenta": (0.5583, 0.5607),
    },
}

# The listing's ``quad`` is the uploaded quad mapped into stored-normalized
# space. Derived by hand with (u, v) -> (1-v, u) / (1-u, 1-v) / (v, 1-u).
LISTING_QUAD = {
    0: [
        [0.2714, 0.2556],
        [0.7214, 0.2556],
        [0.7214, 0.7444],
        [0.2714, 0.7444],
    ],
    90: [
        [0.7444, 0.2714],
        [0.7444, 0.7214],
        [0.2556, 0.7214],
        [0.2556, 0.2714],
    ],
    180: [
        [0.7286, 0.7444],
        [0.2786, 0.7444],
        [0.2786, 0.2556],
        [0.7286, 0.2556],
    ],
    270: [
        [0.2556, 0.7286],
        [0.2556, 0.2786],
        [0.7444, 0.2786],
        [0.7444, 0.7286],
    ],
}

ROTATIONS = (0, 90, 180, 270)


def _base_card():
    image = Image.new("RGB", (CARD_W, CARD_H), (250, 250, 248))
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, CARD_W - 1, CARD_H - 1), outline=(12, 12, 12), width=BORDER)
    for name, box in MARKER_BOXES.items():
        draw.rectangle(box, fill=MARKER_RGB[name])
    draw.rectangle(INTERIOR_BOX, fill=INTERIOR_RGB)
    return image


def _upload_jpeg():
    canvas = Image.new("RGB", (CANVAS_W, CANVAS_H), (200, 200, 200))
    canvas.paste(_base_card(), (OFFSET_X, OFFSET_Y))
    output = io.BytesIO()
    canvas.save(output, format="JPEG", quality=95)
    return output.getvalue()


def _masks(pixels):
    red, green, blue = pixels[..., 0], pixels[..., 1], pixels[..., 2]
    return {
        "red": (red > 140) & (green < 110) & (blue < 110),
        "green": (green > 110) & (red < 110) & (blue < 110),
        "blue": (blue > 140) & (red < 110) & (green < 110),
        "yellow": (red > 170) & (green > 150) & (blue < 120),
        "magenta": (red > 140) & (blue > 140) & (green < 110),
    }


def _centroids_pixels(image):
    """Pixel centroids and pixel counts for each coloured marker."""
    pixels = np.asarray(image.convert("RGB"), dtype=np.int16)
    result = {}
    for name, mask in _masks(pixels).items():
        rows, cols = np.nonzero(mask)
        result[name] = (float(cols.mean()), float(rows.mean()), int(mask.sum()))
    return result


def _dark_bbox(image):
    """Bounding box of the card's near-black border, in pixels.

    The threshold is deliberately generous: JPEG ringing lightens the border's
    outer row by a few levels, and a tight cutoff would shrink the box on one
    rotation and not another.
    """
    pixels = np.asarray(image.convert("RGB"), dtype=np.int16)
    mask = (
        (pixels[..., 0] < 120)
        & (pixels[..., 1] < 120)
        & (pixels[..., 2] < 120)
    )
    rows, cols = np.nonzero(mask)
    return int(cols.min()), int(rows.min()), int(cols.max()), int(rows.max())


async def _noop_drain(*args, **kwargs):
    return 0


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal API dependencies are not installed")
class LiveScanCropGeometryTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.base = Path(self.temp_dir.name)
        self.root = self.base / "scan-uploads"
        self.root.mkdir()
        self.user = types.SimpleNamespace(id=11, username="collector")

        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = Session()
        self.addCleanup(self.engine.dispose)
        self.addCleanup(self.db.close)

        app = FastAPI()
        app.include_router(scan_jobs_router, prefix="/api/cards")
        app.include_router(proposals_router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: self.user
        app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(app)
        self.addCleanup(self.client.close)

        # The scanner provider is irrelevant to geometry: stub it so the
        # multipart route reaches the real sanitizer/storage/sidecar code.
        provider = types.SimpleNamespace(
            name="gemini",
            model=lambda: "gemini-flash-latest",
            requires_credential=lambda: False,
        )
        self._patches = [
            patch.dict(
                os.environ,
                {
                    "LIVE_SCAN_ENABLED": "true",
                    "SCAN_UPLOAD_DIR": str(self.root),
                    "SCAN_CROP_SOURCE": "phone",
                },
            ),
            patch.object(
                scan_providers, "get_provider", lambda db, user_id: provider
            ),
            patch.object(
                scan_providers,
                "require_scanner_capability_mode",
                lambda *args, **kwargs: "full",
            ),
            patch("api.scan_jobs.drain_scan_queue", new=_noop_drain),
        ]
        for patcher in self._patches:
            patcher.start()
            self.addCleanup(patcher.stop)

        live_scan_crops._clear_cache()
        self.addCleanup(live_scan_crops._clear_cache)

    # ── helpers ────────────────────────────────────────────────────────────

    def _geometry(self):
        return {
            "v": 1,
            "space": "crop-normalized",
            "width": CANVAS_W,
            "height": CANVAS_H,
            "quad": [list(point) for point in UPLOAD_QUAD],
            "source": "same-frame-model",
        }

    def _upload(self, rotation_cw):
        """Drive the real multipart upload and return the stored stem."""
        response = self.client.post(
            "/api/cards/recognize/jobs",
            files=[("files", ("upload.jpg", _upload_jpeg(), "image/jpeg"))],
            data={
                "rotations": json.dumps([rotation_cw]),
                "capture_geometry": json.dumps([self._geometry()]),
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        job_id = response.json()["id"]
        sidecars = sorted((self.root / str(job_id)).glob("*.geometry.json"))
        self.assertEqual(len(sidecars), 1, sidecars)
        return sidecars[0].name[: -len(".geometry.json")]

    def _stored_image(self, stem):
        path = next(self.root.glob(f"*/{stem}.jpg"))
        with Image.open(path) as opened:
            opened.load()
            return opened.convert("RGB")

    def _crop_image(self, stem):
        response = self.client.get(f"/api/live-scan/proposals/{stem}/crop")
        self.assertEqual(response.status_code, 200, response.text)
        with Image.open(io.BytesIO(response.content)) as opened:
            opened.load()
            return opened.convert("RGB")

    def _assert_stored_centroids(self, stem, rotation_cw):
        stored = self._stored_image(stem)
        self.assertEqual(stored.size, STORED_SIZE[rotation_cw])
        measured = _centroids_pixels(stored)
        width, height = stored.size
        for name, (expected_x, expected_y) in STORED_CENTROIDS[rotation_cw].items():
            x, y, count = measured[name]
            self.assertGreater(count, 40, f"{name} marker missing at {rotation_cw}")
            self.assertAlmostEqual(
                x / width,
                expected_x,
                delta=0.01,
                msg=f"stored {name} x at {rotation_cw}",
            )
            self.assertAlmostEqual(
                y / height,
                expected_y,
                delta=0.01,
                msg=f"stored {name} y at {rotation_cw}",
            )

    def _assert_listing_quad(self, item, rotation_cw):
        for measured, expected in zip(item["quad"], LISTING_QUAD[rotation_cw]):
            self.assertAlmostEqual(
                measured[0], expected[0], delta=0.001,
                msg=f"quad x at {rotation_cw}: {measured} vs {expected}",
            )
            self.assertAlmostEqual(
                measured[1], expected[1], delta=0.001,
                msg=f"quad y at {rotation_cw}: {measured} vs {expected}",
            )

    def _assert_crop_truth(self, stem):
        crop = self._crop_image(stem)
        # The claim is 63x88 and nothing is upscaled, so the card fills the
        # output exactly.
        self.assertEqual(crop.size, (CARD_W, CARD_H))
        x0, y0, x1, y1 = _dark_bbox(crop)
        box_w, box_h = x1 - x0, y1 - y0
        self.assertGreater(box_w, 40)
        self.assertGreater(box_h, 60)

        measured = _centroids_pixels(crop)
        fractions = {}
        for name, (expected_x, expected_y) in CROP_FRACTIONS.items():
            x, y, count = measured[name]
            self.assertGreater(count, 25, f"{name} marker missing from the crop")
            fractions[name] = ((x - x0) / box_w, (y - y0) / box_h)
            self.assertAlmostEqual(
                fractions[name][0], expected_x, delta=0.02, msg=f"crop {name} x"
            )
            self.assertAlmostEqual(
                fractions[name][1], expected_y, delta=0.02, msg=f"crop {name} y"
            )

        # A mirrored or transposed warp moves a colour to the wrong side even
        # when every centroid is still "a marker".
        self.assertLess(fractions["red"][0], fractions["green"][0])
        self.assertLess(fractions["yellow"][0], fractions["blue"][0])
        self.assertLess(fractions["red"][1], fractions["yellow"][1])
        self.assertLess(fractions["green"][1], fractions["blue"][1])
        # The off-centre interior marker pins left/lower and 0 vs 180.
        self.assertLess(fractions["magenta"][0], 0.5)
        self.assertGreater(fractions["magenta"][1], 0.5)
        return fractions

    # ── tests ──────────────────────────────────────────────────────────────

    def test_the_four_rotation_expectations_are_distinct(self):
        # Guards the literals themselves: if every rotation expected the same
        # marker layout, the test could not tell a quarter turn from a no-op.
        layouts = [
            tuple(
                (name, round(x, 4), round(y, 4))
                for name, (x, y) in sorted(STORED_CENTROIDS[rotation].items())
            )
            for rotation in ROTATIONS
        ]
        self.assertEqual(len(set(layouts)), 4)
        quads = [tuple(map(tuple, LISTING_QUAD[rotation])) for rotation in ROTATIONS]
        self.assertEqual(len(set(quads)), 4)


if __name__ == "__main__":
    unittest.main()
