"""Tests for the read-only Live scan straightening proposal API."""

import io
import json
import os
import tempfile
import types
import unittest
from datetime import datetime, timedelta, timezone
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
    from api.live_scan_crops import router
    from database import Base, get_db
    from models import ScanJob, ScanJobItem, User
    from services.auth import create_access_token
    from services.scan_straighten import (
        STRAIGHTEN_VERSION,
        Straightened,
        straighten_config_digest,
        transform_quad_for_storage,
        try_straighten,
    )

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False

STEM_A = "a" * 32
STEM_B = "b" * 32
STEM_C = "c" * 32
SOURCE_SIZE = (240, 300)
# A full-frame portrait card claim, inset from the padded raster's edge.
QUAD_PIXELS = [(10.0, 10.0), (230.0, 10.0), (230.0, 290.0), (10.0, 290.0)]


def _card_jpeg(size=SOURCE_SIZE):
    image = Image.new("RGB", size, (246, 246, 242))
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, size[0] - 1, size[1] - 1), outline=(4, 4, 4), width=7)
    for top in (70, 132, 194):
        draw.rectangle((18, top, size[0] - 18, top + 26), fill=(150, 152, 158))
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=92)
    return output.getvalue()


# Marker bars drawn inside QUAD_PIXELS, one per side of the claim, so a crop of
# the right size but the wrong region - or a mirrored/transposed one - cannot
# pass: each colour has a known place in the output.
MARKER_BOXES = {
    "red": (30, 40, 50, 260),       # vertical, near the left edge
    "blue": (190, 40, 210, 260),    # vertical, near the right edge
    "green": (70, 30, 170, 50),     # horizontal, near the top edge
    "yellow": (70, 250, 170, 270),  # horizontal, near the bottom edge
}
MARKER_RGB = {
    "red": (220, 30, 30),
    "blue": (30, 60, 220),
    "green": (30, 160, 60),
    "yellow": (230, 200, 40),
}


def _normalised_quad(pixels=QUAD_PIXELS, size=SOURCE_SIZE):
    width, height = size
    return [[round(x / width, 6), round(y / height, 6)] for x, y in pixels]


def _marked_card_jpeg(size=SOURCE_SIZE):
    """A card whose claimed quad carries four unmistakable edge markers."""
    image = Image.new("RGB", size, (246, 246, 242))
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, size[0] - 1, size[1] - 1), outline=(4, 4, 4), width=7)
    for name, box in MARKER_BOXES.items():
        draw.rectangle(box, fill=MARKER_RGB[name])
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=95)
    return output.getvalue()


def _card_on_desk(*, flush: bool, size=(200, 280)) -> "Image.Image":
    """A bright card on a dark desk, either at the bottom edge or inset."""
    image = Image.new("RGB", size, (26, 26, 30))
    draw = ImageDraw.Draw(image)
    bottom = size[1] - 1 if flush else size[1] - 40
    draw.rectangle((28, 36, size[0] - 28, bottom), fill=(244, 240, 230))
    return image


def _quad(u0: float, v0: float, u1: float, v1: float):
    """An axis-aligned claimed quad, in 0..1 of the stored image."""
    return [(u0, v0), (u1, v0), (u1, v1), (u0, v1)]


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal API dependencies are not installed")
class CropCutOffQuadTests(unittest.TestCase):
    """The cut-off warning: the card touches the photo's edge, not just nears it."""

    def test_a_card_clamped_to_the_photo_edge_is_cut_off(self):
        # Spearow, job 419: CollectorVision clamped the right side to the border.
        quad = [[0.146214, 0.10705], [0.997389, 0.112272], [1.0, 0.94517], [0.075718, 0.879896]]
        self.assertIs(live_scan_crops.crop_cut_off_from_quad(quad), True)

    def test_a_card_near_but_inside_the_edge_is_not_cut_off(self):
        # About 1 % of the card's width from the edge: the edge verdict is
        # ``flush`` (diagnostic), but the card is complete, so review shows the
        # crop and no rescan prompt is raised.
        quad = _quad(0.01, 0.1, 0.8, 0.9)
        self.assertEqual(
            live_scan_crops.crop_edge_state_from_quad(quad), live_scan_crops.EDGE_FLUSH
        )
        self.assertIs(live_scan_crops.crop_cut_off_from_quad(quad), False)

    def test_a_card_well_inside_is_not_cut_off(self):
        self.assertIs(
            live_scan_crops.crop_cut_off_from_quad(_quad(0.15, 0.12, 0.82, 0.86)), False
        )

    def test_an_unmeasurable_quad_gives_no_verdict(self):
        self.assertIsNone(live_scan_crops.crop_cut_off_from_quad(None))
        self.assertIsNone(live_scan_crops.crop_cut_off_from_quad([[0.1, 0.1]] * 4))
        self.assertIsNone(live_scan_crops.crop_cut_off_from_quad([[0.1, "x"]] * 4))


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal API dependencies are not installed")
class CropEdgeQuadTests(unittest.TestCase):
    """The crop-edge verdict, measured from the quad against the source frame.

    ``flush`` means the detected quad is close to the photo's edge; review now
    decides between crop and upload from the stricter cut-off verdict, while
    ``clear`` still means the whole card is comfortably inside the frame.
    """

    def test_a_card_well_inside_the_frame_reads_clear(self):
        self.assertEqual(
            live_scan_crops.crop_edge_state_from_quad(
                _quad(0.15, 0.12, 0.82, 0.86)
            ),
            live_scan_crops.EDGE_CLEAR,
        )

    def test_a_card_at_the_frame_edge_reads_flush(self):
        self.assertEqual(
            live_scan_crops.crop_edge_state_from_quad(
                _quad(0.0, 0.1, 0.8, 0.9)
            ),
            live_scan_crops.EDGE_FLUSH,
        )

    def test_a_card_cut_on_one_side_only_reads_flush(self):
        # Three sides have room; the right edge is at the photo's edge.
        self.assertEqual(
            live_scan_crops.crop_edge_state_from_quad(
                _quad(0.1, 0.1, 1.0, 0.9)
            ),
            live_scan_crops.EDGE_FLUSH,
        )

    def test_a_quad_overhanging_the_frame_reads_flush(self):
        # The detector can predict corners beyond the raster; that is a card the
        # photo cut whatever the magnitude.
        self.assertEqual(
            live_scan_crops.crop_edge_state_from_quad(
                _quad(-0.01, 0.05, 0.85, 0.95)
            ),
            live_scan_crops.EDGE_FLUSH,
        )

    def test_a_tight_crop_with_background_around_it_reads_clear(self):
        # A complete card inset by ~3% of the frame on every side leaves a thin
        # background margin. The crop is tight, the card is whole, and the photo
        # did not cut it.
        for inset in (0.02, 0.03, 0.05):
            with self.subTest(inset=inset):
                self.assertEqual(
                    live_scan_crops.crop_edge_state_from_quad(
                        _quad(inset, inset, 1.0 - inset, 1.0 - inset)
                    ),
                    live_scan_crops.EDGE_CLEAR,
                )

    def test_the_threshold_is_a_fraction_of_the_card_not_the_frame(self):
        # A card far smaller than the frame still gets 2% of its own side: a
        # 0.3% frame margin is 3% of a card 10% wide, but only 1.5% of it at
        # half that margin.
        self.assertEqual(
            live_scan_crops.crop_edge_state_from_quad(
                _quad(0.003, 0.1, 0.103, 0.2)
            ),
            live_scan_crops.EDGE_CLEAR,
        )
        self.assertEqual(
            live_scan_crops.crop_edge_state_from_quad(
                _quad(0.0015, 0.1, 0.1015, 0.2)
            ),
            live_scan_crops.EDGE_FLUSH,
        )

    def test_a_tilted_quad_is_judged_by_its_reachable_box(self):
        diamond = [(0.5, 0.05), (0.95, 0.5), (0.5, 0.95), (0.05, 0.5)]
        self.assertEqual(
            live_scan_crops.crop_edge_state_from_quad(diamond),
            live_scan_crops.EDGE_CLEAR,
        )

    def test_an_unmeasurable_quad_is_not_a_verdict(self):
        # ``None`` tells the caller to fall back; it must never be mistaken for
        # ``clear``.
        for quad in (
            None,
            [],
            [(0.1, 0.1), (0.9, 0.1), (0.9, 0.9)],
            [(0.1, 0.1), (0.1, 0.1), (0.1, 0.1), (0.1, 0.1)],
            [(float("nan"), 0.1), (0.9, 0.1), (0.9, 0.9), (0.1, 0.9)],
            [("left", 0.1), (0.9, 0.1), (0.9, 0.9), (0.1, 0.9)],
        ):
            with self.subTest(quad=quad):
                self.assertIsNone(
                    live_scan_crops.crop_edge_state_from_quad(quad)
                )

    def test_an_unmeasured_quad_falls_back_to_the_pixel_rule_and_says_so(self):
        image = _card_on_desk(flush=True)
        output = io.BytesIO()
        image.save(output, format="JPEG", quality=92)
        with self.assertLogs(live_scan_crops.logger, level="INFO") as logs:
            state = live_scan_crops._edge_state(
                None, output.getvalue(), "test quad unavailable"
            )

        self.assertEqual(state, live_scan_crops.EDGE_FLUSH)
        self.assertTrue(
            any("pixel rule" in line for line in logs.output), logs.output
        )
        self.assertTrue(
            any("test quad unavailable" in line for line in logs.output), logs.output
        )


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal API dependencies are not installed")
class CropEdgeStateTests(unittest.TestCase):
    """The pixel-rule fallback, measured on synthetic images.

    Only reached when no source quad can be measured, but it is the last line of
    defence for a cut crop, so its obvious cases stay pinned.
    """

    def test_a_card_flush_to_the_bottom_edge_reads_flush(self):
        self.assertEqual(
            live_scan_crops.crop_edge_state(_card_on_desk(flush=True)),
            live_scan_crops.EDGE_FLUSH,
        )

    def test_a_card_flush_to_the_top_edge_reads_flush(self):
        image = Image.new("RGB", (200, 280), (26, 26, 30))
        ImageDraw.Draw(image).rectangle((28, 0, 172, 244), fill=(244, 240, 230))
        self.assertEqual(
            live_scan_crops.crop_edge_state(image),
            live_scan_crops.EDGE_FLUSH,
        )

    def test_a_card_flush_to_a_side_edge_reads_flush(self):
        image = Image.new("RGB", (200, 280), (26, 26, 30))
        ImageDraw.Draw(image).rectangle((0, 30, 172, 250), fill=(244, 240, 230))
        self.assertEqual(
            live_scan_crops.crop_edge_state(image),
            live_scan_crops.EDGE_FLUSH,
        )

    def test_a_card_with_background_all_round_reads_clear(self):
        self.assertEqual(
            live_scan_crops.crop_edge_state(_card_on_desk(flush=False)),
            live_scan_crops.EDGE_CLEAR,
        )

    def test_a_dark_card_on_a_dark_background_reads_clear(self):
        # Documented failure mode: the rule compares brightness, so a card
        # whose tone matches the background cannot be told from it. It reads
        # ``clear`` and the cut crop stays on the review page.
        image = Image.new("RGB", (200, 280), (30, 30, 32))
        ImageDraw.Draw(image).rectangle((28, 36, 172, 279), fill=(44, 44, 48))
        self.assertEqual(
            live_scan_crops.crop_edge_state(image),
            live_scan_crops.EDGE_CLEAR,
        )

    def test_a_thin_background_margin_reads_clear(self):
        # Regression for the observed false positive: a 6% band reached into a
        # verified-complete card's own border. A card inset by ~3% on every
        # side is complete, and the band has to stay inside that margin.
        image = Image.new("RGB", (400, 560), (26, 26, 30))
        ImageDraw.Draw(image).rectangle((12, 17, 387, 542), fill=(244, 240, 230))
        self.assertEqual(
            live_scan_crops.crop_edge_state(image),
            live_scan_crops.EDGE_CLEAR,
        )

    def test_a_card_that_fills_every_corner_reads_clear(self):
        # Documented failure mode: with no background in any corner there is no
        # baseline to compare an edge with.
        image = Image.new("RGB", (200, 280), (244, 240, 230))
        self.assertEqual(
            live_scan_crops.crop_edge_state(image),
            live_scan_crops.EDGE_CLEAR,
        )

    def test_a_crop_smaller_than_one_band_does_not_raise(self):
        for size in ((1, 1), (2, 2), (3, 1)):
            with self.subTest(size=size):
                self.assertIn(
                    live_scan_crops.crop_edge_state(Image.new("RGB", size)),
                    (live_scan_crops.EDGE_FLUSH, live_scan_crops.EDGE_CLEAR),
                )

    def test_undecodable_bytes_fall_back_to_flush(self):
        # Fail safe: if the produced bytes cannot be measured, review keeps the
        # raw upload rather than showing a possibly cut crop.
        self.assertEqual(
            live_scan_crops.crop_edge_state_from_bytes(b"not a jpeg"),
            live_scan_crops.EDGE_FLUSH,
        )


def _write_proposal(
    root: Path,
    job_id: int,
    stem: str,
    *,
    quad=None,
    rotation_cw: int = 0,
    data=None,
    size=SOURCE_SIZE,
):
    job_dir = root / str(job_id)
    job_dir.mkdir(parents=True, exist_ok=True)
    image_path = job_dir / f"{stem}.jpg"
    image_path.write_bytes(data if data is not None else _card_jpeg(size))
    geometry = {
        "v": 1,
        "space": "crop-normalized",
        "width": size[0],
        "height": size[1],
        "quad": quad if quad is not None else _normalised_quad(size=size),
        "source": "same-frame-model",
        "storedWidth": size[0],
        "storedHeight": size[1],
        "storedRotationCw": rotation_cw,
    }
    (job_dir / f"{stem}.geometry.json").write_text(
        json.dumps(geometry), encoding="utf-8"
    )
    return image_path, geometry


def _write_gallery(root: Path, job_id: int, stem: str, *, data=None):
    """A gallery upload: the stored JPEG and no ``.geometry.json`` sidecar."""
    job_dir = root / str(job_id)
    job_dir.mkdir(parents=True, exist_ok=True)
    image_path = job_dir / f"{stem}.jpg"
    image_path.write_bytes(data if data is not None else _card_jpeg())
    return image_path


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal API dependencies are not installed")
class LiveScanProposalTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.base = Path(self.temp_dir.name)
        # The API treats the comparison directory as a sibling of the upload
        # root, so keep both inside the temporary directory.
        self.root = self.base / "scan-uploads"
        self.root.mkdir()
        self.cv_dir = self.base / "cv-compare"
        self.user = types.SimpleNamespace(id=11, username="collector")

        # Proposals are scoped to the scan jobs the caller owns, so the API
        # needs a real (SQLite) session and rows for the fixtures it serves.
        # Sync endpoints run in a worker thread, so the in-memory database must
        # be one shared connection usable from any thread.
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        # addCleanup is LIFO: close the session before disposing the engine.
        self.addCleanup(self.engine.dispose)
        self.addCleanup(self.db.close)
        self._own_job(320)
        self._own_job(321)

        app = FastAPI()
        app.include_router(router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: self.user
        app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(app)
        live_scan_crops._clear_cache()

    def _own_job(self, job_id, user_id=11):
        self.db.add(
            ScanJob(
                id=job_id,
                user_id=user_id,
                status="done",
                expires_at=datetime.now(timezone.utc) + timedelta(days=1),
            )
        )
        self.db.commit()

    def _own_user(self, user_id, username, role="trainer"):
        self.db.add(
            User(
                id=user_id,
                username=username,
                hashed_password="not-used-by-token-auth",
                role=role,
                is_active=True,
            )
        )
        self.db.commit()

    def tearDown(self):
        self.client.close()
        live_scan_crops._clear_cache()
        self.temp_dir.cleanup()

    def _enabled_env(self):
        return patch.dict(
            os.environ,
            {
                "LIVE_SCAN_ENABLED": "true",
                "SCAN_UPLOAD_DIR": str(self.root),
            },
        )

    def test_routes_are_404_when_the_live_scan_flag_is_unset(self):
        _write_proposal(self.root, 320, STEM_A)
        with patch.dict(os.environ, {"SCAN_UPLOAD_DIR": str(self.root)}, clear=False):
            os.environ.pop("LIVE_SCAN_ENABLED", None)
            os.environ.pop("LIVE_SCAN_ENABLED", None)
            self.assertEqual(
                self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop").status_code,
                404,
            )

    def test_bad_stem_is_rejected(self):
        with self._enabled_env():
            for bad in ("not-a-stem", "a" * 31, "g" * 32, "a" * 33):
                response = self.client.get(f"/api/live-scan/proposals/{bad}/crop")
                self.assertEqual(response.status_code, 400, bad)
                self.assertEqual(response.headers["cache-control"], "no-store")

    def test_crop_matches_try_straighten_on_the_same_source(self):
        image_path, _ = _write_proposal(self.root, 320, STEM_A)
        with self._enabled_env():
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["content-type"], "image/jpeg")
            self.assertEqual(response.headers["cache-control"], "no-store")

        with Image.open(image_path) as stored:
            stored.load()
            rgb = stored.convert("RGB")
        quad = transform_quad_for_storage(
            _normalised_quad(), 0, rgb.width, rgb.height
        )
        expected = try_straighten(rgb, quad)
        self.assertIsInstance(expected, Straightened)
        with Image.open(io.BytesIO(response.content)) as crop:
            self.assertEqual(crop.size, (expected.width, expected.height))

    def test_crop_places_each_marker_where_the_geometry_says(self):
        # A crop of the right size from the wrong region passes a size-only
        # assertion; four coloured edge bars do not. Each bar's centre in the
        # output is compared with where the claimed quad puts it in the source,
        # and the bars keep their order, side and orientation.
        _write_proposal(self.root, 320, STEM_A, data=_marked_card_jpeg())
        with self._enabled_env():
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )
        self.assertEqual(response.status_code, 200)

        with Image.open(io.BytesIO(response.content)) as crop:
            width, height = crop.size
            pixels = np.asarray(crop.convert("RGB"), dtype=np.int16)

        red, green, blue = pixels[..., 0], pixels[..., 1], pixels[..., 2]
        masks = {
            "red": (red > 140) & (green < 110) & (blue < 110),
            "blue": (blue > 140) & (red < 110) & (green < 110),
            "green": (green > 120) & (red < 110) & (blue < 110),
            "yellow": (red > 170) & (green > 150) & (blue < 120),
        }
        centroids = {}
        bounds = {}
        for name, mask in masks.items():
            self.assertGreater(
                int(mask.sum()),
                300,
                f"{name} marker is missing: the crop is not the claimed region",
            )
            rows, cols = np.nonzero(mask)
            centroids[name] = (cols.mean() / width, rows.mean() / height)
            bounds[name] = (cols.min(), rows.min(), cols.max(), rows.max())

        # QUAD_PIXELS is (10, 10)-(230, 290): a 220 x 280 claim.
        def claim_fraction(name):
            x0, y0, x1, y1 = MARKER_BOXES[name]
            return ((x0 + x1) / 2 - 10) / 220, ((y0 + y1) / 2 - 10) / 280

        # The warp keeps a margin band around the claim, so 8% of the output
        # absorbs it - far less than the ~0.18 a 40 px shift, a mirror or a
        # transpose would move a bar.
        for name in MARKER_BOXES:
            expected_x, expected_y = claim_fraction(name)
            self.assertAlmostEqual(
                centroids[name][0], expected_x, delta=0.08, msg=name
            )
            self.assertAlmostEqual(
                centroids[name][1], expected_y, delta=0.08, msg=name
            )

        # Left/right and top/bottom keep their order, and each bar stays on the
        # side of the crop its marker occupied in the source.
        self.assertLess(centroids["red"][0], centroids["blue"][0])
        self.assertLess(centroids["green"][1], centroids["yellow"][1])
        self.assertLess(centroids["red"][0], 0.5)
        self.assertGreater(centroids["blue"][0], 0.5)
        self.assertLess(centroids["green"][1], 0.5)
        self.assertGreater(centroids["yellow"][1], 0.5)

        # Orientation survives: no transpose and no quarter turn.
        for name in ("red", "blue"):
            x0, y0, x1, y1 = bounds[name]
            self.assertGreater(
                y1 - y0, 2 * (x1 - x0), f"{name} bar is not vertical"
            )
        for name in ("green", "yellow"):
            x0, y0, x1, y1 = bounds[name]
            self.assertGreater(
                x1 - x0, 2 * (y1 - y0), f"{name} bar is not horizontal"
            )

    def test_invalid_geometry_returns_409_without_a_placeholder(self):
        _write_proposal(
            self.root,
            320,
            STEM_C,
            quad=[[0.2, 0.2], [0.2, 0.2], [0.8, 0.8], [0.8, 0.8]],
        )
        with self._enabled_env():
            response = self.client.get(f"/api/live-scan/proposals/{STEM_C}/crop")
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertIn("detail", response.json())

    def test_cache_reuses_bytes_and_a_new_config_digest_invalidates(self):
        _write_proposal(self.root, 320, STEM_A)
        digest = {"value": "digest-a"}
        real_build = live_scan_crops._build_proposal
        with self._enabled_env(), patch.object(
            live_scan_crops,
            "straighten_config_digest",
            side_effect=lambda: digest["value"],
        ), patch.object(
            live_scan_crops, "_build_proposal", wraps=real_build
        ) as builder:
            first = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )
            second = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )
            self.assertEqual(first.content, second.content)
            self.assertEqual(builder.call_count, 1)

            digest["value"] = "digest-b"
            third = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )
            self.assertEqual(third.status_code, 200)
            self.assertEqual(builder.call_count, 2)

    def _cv_proposal(self, *, turned_cw=180):
        image = Image.open(io.BytesIO(_card_jpeg((120, 168)))).convert("RGB")
        return live_scan_crops.cv_crop.ProposalCrop(
            image=image,
            width=120,
            height=168,
            identification=live_scan_crops.cv_crop.CvIdentification(
                id="sv1", name="Charizard", score=0.93
            ),
            turned_cw=turned_cw,
            detection="retry_border_replicate",
        )

    def test_collectorvision_crop_when_selected(self):
        _write_proposal(self.root, 320, STEM_A)
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=self._cv_proposal(),
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            crop = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop")

        self.assertEqual(crop.status_code, 200)
        self.assertEqual(crop.headers["x-crop-source"], "collectorvision")
        self.assertEqual(crop.headers["x-crop-identified"], "1")
        self.assertEqual(crop.headers["x-crop-score"], "0.9300")
        with Image.open(io.BytesIO(crop.content)) as image:
            self.assertEqual(image.size, (120, 168))
            self.assertNotEqual(image.width, image.height)

    def _scan_item(self, job_id, stem, *, matches=None, confirmed=None, position=0):
        self.db.add(
            ScanJobItem(
                job_id=job_id,
                user_id=11,
                position=position,
                image_stem=stem,
                byte_size=1,
                status="done",
                matches=matches,
                confirmed_card_id=confirmed,
            )
        )
        self.db.commit()

    def test_the_scan_card_is_its_confirmed_card_else_the_scanner_top_match(self):
        self._scan_item(320, STEM_A, matches=[{"id": "sv1-1_en"}, {"id": "sv1-2_en"}])
        owned = frozenset({320, 321})
        self.assertEqual(live_scan_crops._reference_card_id(self.db, owned, STEM_A), "sv1-1_en")
        item = self.db.query(ScanJobItem).filter_by(image_stem=STEM_A).one()
        item.confirmed_card_id = None
        item.matches = []
        self.db.commit()
        self.assertIsNone(live_scan_crops._reference_card_id(self.db, owned, STEM_A))
        # Another collector's scan is never looked up.
        self.assertIsNone(live_scan_crops._reference_card_id(self.db, frozenset({999}), STEM_A))

    def test_the_crop_is_matched_against_the_scan_card_and_says_so(self):
        _write_proposal(self.root, 320, STEM_A)
        self._scan_item(320, STEM_A, matches=[{"id": "sv1-1_en"}])
        reference = Image.new("RGB", (60, 84), (200, 50, 50))
        proposal = live_scan_crops.cv_crop.ProposalCrop(
            image=Image.open(io.BytesIO(_card_jpeg((120, 168)))).convert("RGB"),
            width=120,
            height=168,
            identification=None,
            turned_cw=0,
            detection="auto",
            refine="reference",
        )
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop, "propose_with_collectorvision", return_value=proposal
        ) as propose, patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ), patch.object(
            live_scan_crops, "_reference_image", return_value=reference
        ) as load:
            crop = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop")

        self.assertEqual(crop.status_code, 200)
        self.assertEqual(crop.headers["x-crop-refine"], "reference")
        self.assertIs(propose.call_args.kwargs["reference"], reference)
        self.assertEqual(load.call_args.args[1], "sv1-1_en")

    def _reference_proposal(self, refine):
        return live_scan_crops.cv_crop.ProposalCrop(
            image=Image.open(io.BytesIO(_card_jpeg((120, 168)))).convert("RGB"),
            width=120,
            height=168,
            identification=None,
            turned_cw=0,
            detection="auto",
            refine=refine,
        )

    def _get_toned(self, refine, tone):
        _write_proposal(self.root, 320, STEM_A)
        self._scan_item(320, STEM_A, matches=[{"id": "sv1-1_en"}])
        reference = Image.new("RGB", (60, 84), (200, 50, 50))
        toned = Image.new("RGB", (120, 168), (10, 200, 10))
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop, "propose_with_collectorvision", return_value=self._reference_proposal(refine)
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ), patch.object(
            live_scan_crops, "_reference_image", return_value=reference
        ), patch.object(
            live_scan_crops.card_tone, "match_to_reference", return_value=toned
        ) as match:
            response = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop?tone={tone}")
        return response, match

    def test_catalogue_tone_recolours_a_reference_matched_crop(self):
        response, match = self._get_toned("reference", "catalogue")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-tone"], "catalogue")
        match.assert_called_once()
        with Image.open(io.BytesIO(response.content)) as image:
            self.assertGreater(image.convert("RGB").getpixel((60, 84))[1], 150)

    def test_review_crops_keep_the_photo_colour(self):
        response, match = self._get_toned("reference", "photo")
        self.assertEqual(response.headers["x-crop-tone"], "photo")
        match.assert_not_called()

    def test_an_edge_refined_crop_is_never_recoloured(self):
        response, match = self._get_toned("edges", "catalogue")
        self.assertEqual(response.headers["x-crop-tone"], "photo")
        match.assert_not_called()

    def test_an_unknown_tone_is_rejected(self):
        _write_proposal(self.root, 320, STEM_A)
        with self._enabled_env():
            response = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop?tone=vivid")
        self.assertEqual(response.status_code, 400)

    def test_the_phone_crop_asks_for_no_reference(self):
        _write_proposal(self.root, 320, STEM_A)
        self._scan_item(320, STEM_A, matches=[{"id": "sv1-1_en"}])
        with self._enabled_env(), patch.object(live_scan_crops, "_reference_image") as load:
            self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop?source=phone")
        load.assert_not_called()

    def test_collectorvision_keeps_the_crop_when_identification_fails(self):
        _write_proposal(self.root, 320, STEM_A)
        proposal = live_scan_crops.cv_crop.ProposalCrop(
            image=Image.open(io.BytesIO(_card_jpeg((120, 168)))).convert("RGB"),
            width=120,
            height=168,
            identification=None,
            turned_cw=0,
            detection="auto",
        )
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            crop = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop")

        self.assertEqual(crop.status_code, 200)
        self.assertEqual(crop.headers["x-crop-source"], "collectorvision")
        self.assertNotEqual(crop.headers.get("x-crop-identified"), "1")

    def test_crop_phone_source_forces_the_phone_path_when_cv_is_selected(self):
        image_path, _ = _write_proposal(self.root, 320, STEM_A)
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=self._cv_proposal(),
        ) as proposer:
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop",
                params={"source": "phone"},
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "image/jpeg")
        self.assertEqual(response.headers["cache-control"], "no-store")
        proposer.assert_not_called()

        with Image.open(image_path) as stored:
            stored.load()
            rgb = stored.convert("RGB")
        quad = transform_quad_for_storage(
            _normalised_quad(), 0, rgb.width, rgb.height
        )
        expected = try_straighten(rgb, quad)
        self.assertIsInstance(expected, Straightened)
        with Image.open(io.BytesIO(response.content)) as crop:
            self.assertEqual(crop.size, (expected.width, expected.height))

    def test_crop_rejects_an_unknown_source(self):
        _write_proposal(self.root, 320, STEM_A)
        with self._enabled_env():
            for bad in ("collectorvision", "cv", "PHONE", ""):
                response = self.client.get(
                    f"/api/live-scan/proposals/{STEM_A}/crop",
                    params={"source": bad},
                )
                self.assertEqual(response.status_code, 400, bad)
                self.assertEqual(
                    response.headers["cache-control"], "no-store", bad
                )

    def test_phone_source_abstention_is_409_with_the_reason(self):
        _write_proposal(
            self.root,
            320,
            STEM_C,
            quad=[[0.2, 0.2], [0.2, 0.2], [0.8, 0.8], [0.8, 0.8]],
        )
        with self._enabled_env():
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_C}/crop",
                params={"source": "phone"},
            )
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertTrue(response.json()["detail"])

    def test_cache_separates_auto_and_phone_sources(self):
        _write_proposal(self.root, 320, STEM_A)
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        real_build = live_scan_crops._build_proposal
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=self._cv_proposal(turned_cw=0),
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ), patch.object(
            live_scan_crops, "_build_proposal", wraps=real_build
        ) as builder:
            auto_first = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )
            phone_first = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop",
                params={"source": "phone"},
            )
            auto_second = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )
            phone_second = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop",
                params={"source": "phone"},
            )

        self.assertEqual(builder.call_count, 2)
        self.assertEqual(auto_first.content, auto_second.content)
        self.assertEqual(phone_first.content, phone_second.content)
        self.assertNotEqual(auto_first.content, phone_first.content)
        with Image.open(io.BytesIO(auto_first.content)) as image:
            self.assertEqual(image.size, (120, 168))

    # -- gallery uploads without a geometry sidecar ------------------------

    def test_gallery_upload_crops_with_collectorvision_without_geometry(self):
        # The reported defect: a gallery upload stores only the JPEG, so the
        # geometry lookup failed and the crop route answered 404 even though
        # CollectorVision can produce a crop from the pixels alone.
        image_path = _write_gallery(self.root, 320, STEM_A)
        self.assertFalse((image_path.parent / f"{STEM_A}.geometry.json").exists())
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=self._cv_proposal(),
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            response = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "image/jpeg")
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.headers["x-crop-source"], "collectorvision")
        with Image.open(io.BytesIO(response.content)) as crop:
            self.assertEqual(crop.size, (120, 168))

    def test_gallery_upload_phone_source_abstains_with_409(self):
        _write_gallery(self.root, 320, STEM_A)
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=None,
        ) as proposer:
            phone = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop",
                params={"source": "phone"},
            )
            # A forced phone request never runs CollectorVision and has no quad.
            proposer.assert_not_called()
            auto = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )

        for response in (phone, auto):
            self.assertEqual(response.status_code, 409)
            self.assertEqual(response.headers["cache-control"], "no-store")
            self.assertIn("geometry", response.json()["detail"])

    def test_gallery_upload_stays_404_for_a_stem_the_caller_does_not_own(self):
        _write_gallery(self.root, 400, STEM_B)
        self._own_job(400, user_id=12)
        other_client = self._client_for(
            types.SimpleNamespace(id=12, username="other")
        )
        self.addCleanup(other_client.close)

        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=self._cv_proposal(),
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            blocked = self.client.get(
                f"/api/live-scan/proposals/{STEM_B}/crop"
            )
            allowed = other_client.get(
                f"/api/live-scan/proposals/{STEM_B}/crop"
            )

        # 404, not 409: the relaxed geometry rule must not disclose that an
        # unowned image exists.
        self.assertEqual(blocked.status_code, 404)
        self.assertEqual(blocked.headers["cache-control"], "no-store")
        self.assertEqual(allowed.status_code, 200)
        self.assertEqual(allowed.headers["x-crop-source"], "collectorvision")

    def test_a_present_geometry_sidecar_still_serves_the_phone_crop(self):
        image_path, _ = _write_proposal(self.root, 320, STEM_A)
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=None,
        ):
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-source"], "phone")
        # The phone path measures the same sidecar quad it warped, against the
        # stored frame; this fixture's claim is inset, so the photo did not cut
        # the card.
        self.assertEqual(response.headers["x-crop-edge"], "clear")
        with Image.open(image_path) as stored:
            stored.load()
            rgb = stored.convert("RGB")
        expected = try_straighten(
            rgb,
            transform_quad_for_storage(
                _normalised_quad(), 0, rgb.width, rgb.height
            ),
        )
        self.assertIsInstance(expected, Straightened)
        with Image.open(io.BytesIO(response.content)) as crop:
            self.assertEqual(crop.size, (expected.width, expected.height))

    # -- crop confidence headers -------------------------------------------

    def test_crop_headers_carry_the_identification_score(self):
        # The reported defect: the detector framed the card plus part of its
        # neighbour, so the warp produced a plausible-sized crop of the wrong
        # region and only the identification score said so. The score must be
        # on the response.
        _write_proposal(self.root, 320, STEM_A)
        proposal = live_scan_crops.cv_crop.ProposalCrop(
            image=Image.open(io.BytesIO(_card_jpeg((120, 168)))).convert("RGB"),
            width=120,
            height=168,
            identification=live_scan_crops.cv_crop.CvIdentification(
                id="sv1", name="Minccino", score=0.464
            ),
            turned_cw=0,
            detection="auto",
        )
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            response = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.headers["x-crop-source"], "collectorvision")
        # Four decimal places, so a caller compares it without formatting.
        self.assertEqual(response.headers["x-crop-score"], "0.4640")
        self.assertEqual(response.headers["x-crop-identified"], "1")
        # The bytes are still the crop itself: a score is metadata, not a gate.
        with Image.open(io.BytesIO(response.content)) as crop:
            self.assertEqual(crop.size, (120, 168))

    def test_crop_headers_report_an_unidentified_phone_crop(self):
        _write_proposal(self.root, 320, STEM_A)
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=None,
        ):
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-source"], "phone")
        self.assertEqual(response.headers["x-crop-identified"], "0")
        self.assertNotIn("x-crop-score", response.headers)
        # The phone's outline is not the detected card, so no cut-off verdict.
        self.assertNotIn("x-crop-cut-off", response.headers)

    def test_crop_headers_report_an_identification_without_a_score_as_unidentified(self):
        # ``identified`` is 1 exactly when a score is sent, so a caller can gate
        # on that header alone; a score-less identification is not a "1".
        _write_proposal(self.root, 320, STEM_A)
        proposal = live_scan_crops.cv_crop.ProposalCrop(
            image=Image.open(io.BytesIO(_card_jpeg((120, 168)))).convert("RGB"),
            width=120,
            height=168,
            identification=live_scan_crops.cv_crop.CvIdentification(
                id=None, name=None, score=None
            ),
            turned_cw=0,
            detection="auto",
        )
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-source"], "collectorvision")
        self.assertEqual(response.headers["x-crop-identified"], "0")
        self.assertNotIn("x-crop-score", response.headers)

    # -- crop edge header --------------------------------------------------

    def _cv_crop_for_image(self, image, quad=None, card_quad=None):
        return live_scan_crops.cv_crop.ProposalCrop(
            card_quad=card_quad,
            image=image,
            width=image.width,
            height=image.height,
            identification=live_scan_crops.cv_crop.CvIdentification(
                id="sv1", name="Minccino", score=0.91
            ),
            turned_cw=0,
            detection="auto",
            quad=quad,
        )

    def _cv_crop_response(self, proposal):
        """GET the crop with CollectorVision stubbed and detection barred.

        The verdict must come from the quad the proposal carried: nothing on
        the crop route runs a second detection.
        """
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            return self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )

    def test_crop_header_reports_clear_for_a_tight_but_complete_crop(self):
        # The reported defect: the crop itself runs card content to its own
        # edge (the old pixel rule called that ``flush``), but the detected card
        # is inset in the source photo, so the photo did not cut it.
        _write_proposal(self.root, 320, STEM_A)
        proposal = self._cv_crop_for_image(
            _card_on_desk(flush=True), quad=_normalised_quad()
        )
        response = self._cv_crop_response(proposal)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-source"], "collectorvision")
        self.assertEqual(response.headers["x-crop-edge"], "clear")
        # The edge state is metadata: the bytes are still the tight crop.
        with Image.open(io.BytesIO(response.content)) as crop:
            self.assertEqual(crop.size, (200, 280))

    def test_crop_header_reports_flush_when_the_photo_cut_the_card(self):
        # The opposite case, and deliberately not driven by the crop's pixels: a
        # whole-looking crop whose carried quad reaches the photo's left edge.
        _write_proposal(self.root, 320, STEM_A)
        cut_quad = _normalised_quad(
            pixels=[(0.0, 10.0), (230.0, 10.0), (230.0, 290.0), (0.0, 290.0)]
        )
        proposal = self._cv_crop_for_image(
            _card_on_desk(flush=False), quad=cut_quad
        )
        response = self._cv_crop_response(proposal)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-edge"], "flush")

    def test_the_edge_verdict_measures_the_quad_the_proposal_carried(self):
        # Identity, not agreement: the verdict must be computed from the very
        # quad object carried by the proposal, so a second measurement could
        # not disagree with it.
        _write_proposal(self.root, 320, STEM_A)
        quad = _normalised_quad()
        proposal = self._cv_crop_for_image(
            _card_on_desk(flush=True), quad=quad
        )
        measured = []
        original = live_scan_crops.crop_edge_state_from_quad

        def record(candidate):
            measured.append(candidate)
            return original(candidate)

        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ), patch.object(
            live_scan_crops,
            "crop_edge_state_from_quad",
            side_effect=record,
        ):
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )

        self.assertEqual(response.status_code, 200)
        self.assertTrue(measured, "the edge rule never received a quad")
        self.assertIs(measured[0], quad)
        self.assertEqual(response.headers["x-crop-edge"], "clear")

    def test_the_tightened_card_outline_decides_the_edge(self):
        # The Volcanion case (job 424 photo 34): detection framed the sleeve,
        # whose side reached the photo's edge, while the card that the
        # catalogue match tightened onto was clear of it.
        _write_proposal(self.root, 320, STEM_A)
        sleeve = _normalised_quad(
            pixels=[(0.0, 10.0), (230.0, 10.0), (230.0, 290.0), (0.0, 290.0)]
        )
        proposal = self._cv_crop_for_image(
            _card_on_desk(flush=True), quad=sleeve, card_quad=_normalised_quad()
        )
        response = self._cv_crop_response(proposal)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-edge"], "clear")

    def test_the_card_outline_never_hides_a_clear_crop(self):
        # The matched outline is not trusted to take a crop away: a clear
        # detection stays clear, and cut-off stays on the detected quad.
        _write_proposal(self.root, 320, STEM_A)
        proposal = self._cv_crop_for_image(
            _card_on_desk(flush=False),
            quad=_normalised_quad(),
            card_quad=[[-0.03, 0.05], [0.8, 0.05], [0.8, 0.95], [-0.03, 0.95]],
        )
        response = self._cv_crop_response(proposal)

        self.assertEqual(response.headers["x-crop-edge"], "clear")
        self.assertEqual(response.headers["x-crop-cut-off"], "0")

    def test_a_flush_card_outline_does_not_rescue_a_flush_detection(self):
        _write_proposal(self.root, 320, STEM_A)
        cut = _normalised_quad(
            pixels=[(0.0, 10.0), (230.0, 10.0), (230.0, 290.0), (0.0, 290.0)]
        )
        proposal = self._cv_crop_for_image(
            _card_on_desk(flush=False), quad=cut, card_quad=cut
        )
        response = self._cv_crop_response(proposal)

        self.assertEqual(response.headers["x-crop-edge"], "flush")
        self.assertEqual(response.headers["x-crop-cut-off"], "1")

    def test_cut_off_header_flags_a_card_that_runs_off_the_photo(self):
        _write_proposal(self.root, 320, STEM_A)
        cut_quad = _normalised_quad(
            pixels=[(0.0, 10.0), (230.0, 10.0), (230.0, 290.0), (0.0, 290.0)]
        )
        proposal = self._cv_crop_for_image(
            _card_on_desk(flush=False), quad=cut_quad
        )
        response = self._cv_crop_response(proposal)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-cut-off"], "1")

    def test_cut_off_header_is_zero_for_a_complete_card(self):
        _write_proposal(self.root, 320, STEM_A)
        proposal = self._cv_crop_for_image(
            _card_on_desk(flush=True), quad=_normalised_quad()
        )
        response = self._cv_crop_response(proposal)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-cut-off"], "0")

    def test_cut_off_header_is_absent_without_a_measurable_quad(self):
        _write_proposal(self.root, 320, STEM_A)
        proposal = self._cv_crop_for_image(_card_on_desk(flush=False))
        with self.assertLogs(live_scan_crops.logger, level="INFO"):
            response = self._cv_crop_response(proposal)

        self.assertEqual(response.status_code, 200)
        self.assertNotIn("x-crop-cut-off", response.headers)

    def test_crop_header_is_unknown_without_a_quad(self):
        # No readable detection means no clearance was verified. The old code
        # would have quietly reported the pixel rule's answer; ``unknown`` keeps
        # review on the raw upload instead of presenting an unverified crop as
        # clear.
        _write_proposal(self.root, 320, STEM_A)
        proposal = self._cv_crop_for_image(_card_on_desk(flush=False))
        with self.assertLogs(
            live_scan_crops.logger, level="INFO"
        ) as logs:
            response = self._cv_crop_response(proposal)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-edge"], "unknown")
        self.assertTrue(
            any("carried no usable quad" in line for line in logs.output),
            logs.output,
        )

    def test_crop_header_is_unknown_when_the_carried_quad_is_unmeasurable(self):
        # A carried quad that cannot be measured is not a verdict either; it
        # must not fall through to the pixel rule on the CollectorVision path.
        _write_proposal(self.root, 320, STEM_A)
        proposal = self._cv_crop_for_image(
            _card_on_desk(flush=True),
            quad=[[0.1, 0.1], [0.1, 0.1], [0.1, 0.1], [0.1, 0.1]],
        )
        response = self._cv_crop_response(proposal)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-edge"], "unknown")

    def test_cache_key_does_not_collide_with_or_without_the_sidecar(self):
        # The old key folded both files into one ``max`` mtime, so a gallery
        # upload and the same stem once its sidecar appeared could share an
        # entry. The sidecar is written with the image's own mtime here, so the
        # collapsed key would be identical and the stale CollectorVision crop
        # would be served.
        image_path = _write_gallery(self.root, 320, STEM_A)
        before = image_path.stat()
        proposal = self._cv_proposal()
        real_build = live_scan_crops._build_proposal
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(), patch.dict(os.environ, env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            side_effect=[proposal, None, None],
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ), patch.object(
            live_scan_crops, "_build_proposal", wraps=real_build
        ) as builder:
            gallery = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )
            self.assertEqual(gallery.headers["x-crop-source"], "collectorvision")

            _write_proposal(self.root, 320, STEM_A)
            # Keep both files on the image's original mtime, so the old
            # collapsed ``max`` key would be byte-identical to the gallery's.
            os.utime(
                image_path, ns=(before.st_atime_ns, before.st_mtime_ns)
            )
            os.utime(
                image_path.parent / f"{STEM_A}.geometry.json",
                ns=(before.st_atime_ns, before.st_mtime_ns),
            )

            with_sidecar = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )
            again = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop"
            )

        self.assertEqual(with_sidecar.status_code, 200)
        self.assertEqual(with_sidecar.headers["x-crop-source"], "phone")
        self.assertEqual(again.content, with_sidecar.content)
        # One build for the gallery crop, one for the sidecar-backed crop, and
        # the third request is served from the second entry.
        self.assertEqual(builder.call_count, 2)

    # -- ownership --------------------------------------------------------

    def _client_for(self, user):
        app = FastAPI()
        app.include_router(router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: user
        app.dependency_overrides[get_db] = lambda: self.db
        return TestClient(app)

    def test_the_crop_route_is_scoped_to_the_callers_jobs(self):
        _write_proposal(self.root, 320, STEM_A)
        _write_proposal(self.root, 400, STEM_B)
        self._own_job(400, user_id=12)
        other_client = self._client_for(types.SimpleNamespace(id=12, username="other"))
        self.addCleanup(other_client.close)

        with self._enabled_env():
            own = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop")
            theirs = other_client.get(f"/api/live-scan/proposals/{STEM_B}/crop")
            blocked = [
                self.client.get(f"/api/live-scan/proposals/{STEM_B}/crop"),
                other_client.get(f"/api/live-scan/proposals/{STEM_A}/crop"),
            ]

        self.assertEqual((own.status_code, theirs.status_code), (200, 200))
        for response in blocked:
            # 404, not 403: guessing a stem must not disclose that it exists.
            self.assertEqual(response.status_code, 404)
            self.assertEqual(response.headers["cache-control"], "no-store")

    def test_real_tokens_only_reach_the_callers_own_captures(self):
        """The whole auth chain, not an override of it.

        Two real users sign in through ``get_current_user`` with minted tokens:
        the owner gets the crop, the other account gets 404, and an anonymous
        request in multi-user mode is 401 before any scan directory is touched.
        """
        _write_proposal(self.root, 320, STEM_A)
        _write_proposal(self.root, 400, STEM_B)
        self._own_job(400, user_id=12)
        self._own_user(11, "collector")
        self._own_user(12, "other")

        app = FastAPI()
        app.include_router(router, prefix="/api/live-scan")
        # Only the database is substituted: authentication itself is real.
        app.dependency_overrides[get_db] = lambda: self.db
        client = TestClient(app)
        self.addCleanup(client.close)

        owner_token = create_access_token({"sub": "11", "role": "trainer"})
        other_token = create_access_token({"sub": "12", "role": "trainer"})
        url = f"/api/live-scan/proposals/{STEM_A}/crop"
        with self._enabled_env(), patch.dict(os.environ, {"USER_MODE": "multi"}):
            owner = client.get(url, headers={"Authorization": f"Bearer {owner_token}"})
            blocked = client.get(url, headers={"Authorization": f"Bearer {other_token}"})
            anonymous = client.get(url)

        self.assertEqual(owner.status_code, 200)
        self.assertEqual(blocked.status_code, 404)
        self.assertEqual(blocked.headers["cache-control"], "no-store")
        self.assertEqual(anonymous.status_code, 401)

    def test_single_user_mode_still_serves_the_implicit_admin(self):
        """Scoping must not hide a single-user instance's own scans.

        With no token in single-user mode, ``get_current_user`` returns the
        admin; that account owns every job, so review behaves exactly as it did
        before the ownership change.
        """
        _write_proposal(self.root, 320, STEM_A)
        self._own_user(11, "collector", role="admin")

        app = FastAPI()
        app.include_router(router, prefix="/api/live-scan")
        app.dependency_overrides[get_db] = lambda: self.db
        client = TestClient(app)
        self.addCleanup(client.close)

        with self._enabled_env(), patch.dict(os.environ, {"USER_MODE": "single"}):
            response = client.get(f"/api/live-scan/proposals/{STEM_A}/crop")

        self.assertEqual(response.status_code, 200)


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal API dependencies are not installed")
class CropCacheTests(unittest.TestCase):
    """The on-disk thumbnail/full cache beside a stored scan."""

    JOB_ID = 600

    def setUp(self):
        from services import scan_storage

        self.scan_storage = scan_storage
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
        self._own_job(self.JOB_ID, user_id=11)
        self._own_job(self.JOB_ID + 1, user_id=12)

        app = FastAPI()
        app.include_router(router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: self.user
        app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(app)
        live_scan_crops._clear_cache()
        self.addCleanup(live_scan_crops._clear_cache)
        self.addCleanup(self.temp_dir.cleanup)
        self.addCleanup(self.client.close)

    def _own_job(self, job_id, user_id=11):
        self.db.add(
            ScanJob(
                id=job_id,
                user_id=user_id,
                status="done",
                expires_at=datetime.now(timezone.utc) + timedelta(days=1),
            )
        )
        self.db.commit()

    def _enabled_env(self, **extra):
        return patch.dict(
            os.environ,
            {
                "LIVE_SCAN_ENABLED": "true",
                "SCAN_UPLOAD_DIR": str(self.root),
                **extra,
            },
        )

    def _client_for(self, user):
        app = FastAPI()
        app.include_router(router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: user
        app.dependency_overrides[get_db] = lambda: self.db
        return TestClient(app)

    def _big_proposal(self):
        size = (720, 900)
        quad = _normalised_quad(
            pixels=[(20.0, 20.0), (700.0, 20.0), (700.0, 880.0), (20.0, 880.0)],
            size=size,
        )
        image_path, _ = _write_proposal(
            self.root, self.JOB_ID, STEM_A, size=size,
            data=_card_jpeg(size), quad=quad,
        )
        return image_path

    def _cv_proposal(self, *, refine=None, quad=None, image_size=(120, 168)):
        image = Image.open(io.BytesIO(_card_jpeg(image_size))).convert("RGB")
        return live_scan_crops.cv_crop.ProposalCrop(
            image=image,
            width=image.width,
            height=image.height,
            identification=live_scan_crops.cv_crop.CvIdentification(
                id="sv1", name="Charizard", score=0.93
            ),
            turned_cw=0,
            detection="auto",
            quad=quad,
            refine=refine,
        )

    def test_thumb_is_a_small_copy_and_full_is_the_default(self):
        self._big_proposal()
        with self._enabled_env(SCAN_CROP_SOURCE="phone"):
            full = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop")
            thumb = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
            explicit_full = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "full"}
            )
        self.assertEqual((full.status_code, thumb.status_code, explicit_full.status_code), (200, 200, 200))
        self.assertEqual(full.content, explicit_full.content)
        self.assertNotEqual(full.content, thumb.content)
        with Image.open(io.BytesIO(full.content)) as image:
            self.assertGreater(max(image.size), live_scan_crops.THUMBNAIL_LONG_EDGE)
        with Image.open(io.BytesIO(thumb.content)) as image:
            self.assertEqual(max(image.size), live_scan_crops.THUMBNAIL_LONG_EDGE)
        self.assertLess(len(thumb.content), len(full.content))
        # The thumbnail is exactly the production encoder applied to the full crop.
        self.assertEqual(thumb.content, live_scan_crops._thumbnail_bytes(full.content))
        # The verdict headers travel with both encodings.
        self.assertEqual(thumb.headers["x-crop-source"], full.headers["x-crop-source"])
        self.assertEqual(thumb.headers["x-crop-edge"], full.headers["x-crop-edge"])
        self.assertEqual(thumb.headers["x-crop-refine"], full.headers["x-crop-refine"])
        self.assertEqual(thumb.headers["cache-control"], "no-store")

    def test_an_unknown_size_is_rejected(self):
        self._big_proposal()
        with self._enabled_env(SCAN_CROP_SOURCE="phone"):
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "huge"}
            )
        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.headers["cache-control"], "no-store")

    def test_a_warm_disk_hit_does_not_rerun_collectorvision(self):
        image_path = self._big_proposal()
        proposal = self._cv_proposal()
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(**env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ) as propose, patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            first = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
            self.assertEqual(first.status_code, 200)
            self.assertEqual(propose.call_count, 1)
            cache_files = self.scan_storage.crop_cache_paths(image_path)
            self.assertEqual(len(cache_files), 3, [path.name for path in cache_files])
            for path in cache_files:
                self.assertTrue(path.is_file())
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)

            # Drop the in-process cache too: the hit has to come from disk.
            live_scan_crops._clear_cache()
            second = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
            full = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "full"}
            )

        self.assertEqual(second.status_code, 200)
        self.assertEqual(second.content, first.content)
        self.assertEqual(full.status_code, 200)
        self.assertNotEqual(full.content, first.content)
        self.assertEqual(propose.call_count, 1, "a cached crop reran CollectorVision")

    def test_changing_the_source_bytes_invalidates_the_cache(self):
        image_path = self._big_proposal()
        env = {"SCAN_CROP_SOURCE": "phone"}
        real_build = live_scan_crops._build_proposal
        with self._enabled_env(**env), patch.object(
            live_scan_crops, "_build_proposal", wraps=real_build
        ) as builder:
            first = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
            self.assertEqual(first.status_code, 200)
            live_scan_crops._clear_cache()
            self.assertEqual(
                self.client.get(
                    f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
                ).status_code,
                200,
            )
            self.assertEqual(builder.call_count, 1)

            # Same path, same geometry, same timestamps, different source
            # bytes: the content hash, not the mtime, must invalidate the cache.
            before = image_path.stat()
            image_path.write_bytes(_marked_card_jpeg((720, 900)))
            os.utime(image_path, ns=(before.st_atime_ns, before.st_mtime_ns))
            live_scan_crops._clear_cache()
            changed = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )

        self.assertEqual(changed.status_code, 200)
        self.assertEqual(builder.call_count, 2)
        self.assertNotEqual(changed.content, first.content)
        # The old identity is ignored, not overwritten, and both generations sit
        # beside the scan for the existing deletion glob to remove.
        self.assertGreaterEqual(len(self.scan_storage.crop_cache_paths(image_path)), 6)

    def test_a_new_config_digest_or_cut_off_rule_writes_a_new_cache_identity(self):
        self._big_proposal()
        env = {"SCAN_CROP_SOURCE": "phone"}
        digest = {"value": "digest-a"}
        real_build = live_scan_crops._build_proposal
        with self._enabled_env(**env), patch.object(
            live_scan_crops, "straighten_config_digest",
            side_effect=lambda: digest["value"],
        ), patch.object(
            live_scan_crops, "_build_proposal", wraps=real_build
        ) as builder:
            self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"})
            live_scan_crops._clear_cache()
            self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"})
            self.assertEqual(builder.call_count, 1)
            digest["value"] = "digest-b"
            live_scan_crops._clear_cache()
            self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"})
            self.assertEqual(builder.call_count, 2)

        # The cut-off threshold is part of the rule identity too: changing it
        # must not serve the old header from disk.
        quad = _normalised_quad(
            pixels=[(10.0, 10.0), (238.0, 10.0), (238.0, 290.0), (10.0, 290.0)]
        )
        proposal = self._cv_proposal(quad=quad)
        cv_env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(**cv_env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ) as propose, patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ), patch.object(
            live_scan_crops, "straighten_config_digest", return_value="digest-c"
        ):
            first = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
            self.assertEqual(first.status_code, 200)
            self.assertEqual(first.headers["x-crop-edge"], "flush")
            self.assertEqual(first.headers["x-crop-cut-off"], "0")
            self.assertEqual(propose.call_count, 1)
            live_scan_crops._clear_cache()
            with patch.object(live_scan_crops, "CUT_OFF_EDGE_FRACTION", 0.02):
                second = self.client.get(
                    f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
                )
            self.assertEqual(second.status_code, 200)
            self.assertEqual(second.headers["x-crop-cut-off"], "1")
            self.assertEqual(propose.call_count, 2)

    def test_catalogue_tone_reuses_the_cached_full_crop(self):
        self._big_proposal()
        self.db.add(
            ScanJobItem(
                job_id=self.JOB_ID, user_id=11, position=0, image_stem=STEM_A,
                byte_size=1, status="done", matches=[{"id": "sv1-1_en"}],
            )
        )
        self.db.commit()
        proposal = self._cv_proposal(refine="reference")
        reference = Image.new("RGB", (60, 84), (200, 50, 50))
        toned = Image.new("RGB", (120, 168), (10, 200, 10))
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(**env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ) as propose, patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ), patch.object(
            live_scan_crops, "_reference_image", return_value=reference
        ), patch.object(
            live_scan_crops.card_tone, "match_to_reference", return_value=toned
        ):
            photo = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
            self.assertEqual(photo.status_code, 200)
            self.assertEqual(photo.headers["x-crop-tone"], "photo")
            self.assertEqual(propose.call_count, 1)
            live_scan_crops._clear_cache()
            catalogue = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop",
                params={"size": "full", "tone": "catalogue"},
            )

        self.assertEqual(catalogue.status_code, 200)
        self.assertEqual(catalogue.headers["x-crop-tone"], "catalogue")
        self.assertEqual(propose.call_count, 1, "catalogue toning reran CollectorVision")
        with Image.open(io.BytesIO(catalogue.content)) as image:
            self.assertGreater(image.convert("RGB").getpixel((60, 84))[1], 150)

    def test_concurrent_cold_requests_build_once_and_leak_no_temp_files(self):
        import time
        from concurrent.futures import ThreadPoolExecutor

        image_path, geometry = _write_proposal(self.root, self.JOB_ID, STEM_A)
        geometry_path = image_path.with_name(f"{STEM_A}.geometry.json")
        lookup = live_scan_crops._CropLookup(image_path, geometry_path, geometry, None)
        real_build = live_scan_crops._build_proposal
        calls = []

        def slow_build(*args, **kwargs):
            calls.append(1)
            time.sleep(0.1)
            return real_build(*args, **kwargs)

        with patch.object(live_scan_crops, "_build_proposal", side_effect=slow_build), patch.dict(
            os.environ, {"SCAN_CROP_SOURCE": "phone"}
        ):
            with ThreadPoolExecutor(max_workers=4) as pool:
                results = list(pool.map(
                    lambda _: live_scan_crops._serve_crop(
                        None, STEM_A, lookup, "phone", "photo", "thumb"
                    ),
                    range(4),
                ))

        self.assertEqual(len(calls), 1)
        self.assertEqual({result.content for result in results}, {results[0].content})
        self.assertEqual(len(self.scan_storage.crop_cache_paths(image_path)), 3)
        self.assertEqual(list(self.root.rglob("*.tmp")), [])

    def test_atomic_cache_writes_never_mix_concurrent_payloads(self):
        import threading

        target = self.base / "cached.bin"
        payloads = (b"a" * 200_000, b"b" * 200_000)
        barrier = threading.Barrier(2)
        errors = []
        real_replace = os.replace

        def meeting_replace(src, dst):
            barrier.wait(timeout=5)
            real_replace(src, dst)

        def writer(payload):
            try:
                live_scan_crops._atomic_write_cache_file(target, payload)
            except BaseException as exc:  # noqa: BLE001 - recorded for the assertion
                errors.append(exc)

        threads = [threading.Thread(target=writer, args=(payload,)) for payload in payloads]
        with patch.object(live_scan_crops.os, "replace", side_effect=meeting_replace):
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=5)
        self.assertEqual(errors, [])
        self.assertIn(target.read_bytes(), payloads)
        self.assertEqual(list(self.base.glob("*.tmp")), [])

    def test_cached_crops_stay_scoped_to_the_owner(self):
        _write_proposal(self.root, self.JOB_ID, STEM_A)
        _write_proposal(self.root, self.JOB_ID + 1, STEM_B)
        other_client = self._client_for(types.SimpleNamespace(id=12, username="other"))
        self.addCleanup(other_client.close)
        with self._enabled_env(SCAN_CROP_SOURCE="phone"):
            own = self.client.get(f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"})
            theirs = other_client.get(f"/api/live-scan/proposals/{STEM_B}/crop", params={"size": "thumb"})
            blocked_a = self.client.get(f"/api/live-scan/proposals/{STEM_B}/crop", params={"size": "thumb"})
            blocked_b = other_client.get(f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"})
        self.assertEqual((own.status_code, theirs.status_code), (200, 200))
        self.assertEqual((blocked_a.status_code, blocked_b.status_code), (404, 404))
        for response in (blocked_a, blocked_b):
            self.assertEqual(response.headers["cache-control"], "no-store")

    def test_crop_cache_files_are_removed_with_the_scan(self):
        image_path = self._big_proposal()
        with self._enabled_env(SCAN_CROP_SOURCE="phone"):
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
        self.assertEqual(response.status_code, 200)
        cache_files = self.scan_storage.crop_cache_paths(image_path)
        self.assertEqual(len(cache_files), 3)

        with self._enabled_env():
            self.scan_storage.delete_scan_image(f"{self.JOB_ID}/{STEM_A}.jpg")

        self.assertFalse(image_path.exists())
        for path in cache_files:
            self.assertFalse(path.exists(), path.name)
        self.assertEqual(self.scan_storage.crop_cache_paths(image_path), [])

    # -- transient failures must not become durable results ---------------

    def test_a_transient_collectorvision_fallback_is_not_persisted_and_recovers(self):
        image_path = self._big_proposal()
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        # CollectorVision unavailable/failed (returns None) while the phone
        # fallback still answers the request with a generated thumbnail.
        with self._enabled_env(**env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=None,
        ):
            first = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.headers["x-crop-source"], "phone")
        with Image.open(io.BytesIO(first.content)) as thumb:
            self.assertEqual(max(thumb.size), live_scan_crops.THUMBNAIL_LONG_EDGE)
        self.assertEqual(
            self.scan_storage.crop_cache_paths(image_path), [],
            "a transient phone fallback was persisted to disk",
        )

        # Drop the in-process cache (a restart, or the same invalidation as
        # before) once CollectorVision recovers: the next request is the real
        # CollectorVision crop and only now is it persisted.
        live_scan_crops._clear_cache()
        with self._enabled_env(**env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=self._cv_proposal(),
        ) as propose, patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            recovered = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
        self.assertEqual(recovered.status_code, 200)
        self.assertEqual(recovered.headers["x-crop-source"], "collectorvision")
        self.assertNotEqual(recovered.content, first.content)
        self.assertEqual(propose.call_count, 1)
        self.assertEqual(len(self.scan_storage.crop_cache_paths(image_path)), 3)

    def test_an_explicit_phone_crop_is_still_persisted(self):
        # Negative control: an explicit phone request is deterministic, not a
        # fallback, so it remains cacheable.
        image_path = self._big_proposal()
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(**env):
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop",
                params={"size": "thumb", "source": "phone"},
            )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["x-crop-source"], "phone")
        self.assertEqual(len(self.scan_storage.crop_cache_paths(image_path)), 3)

    def test_a_missing_catalogue_reference_is_not_persisted_and_recovers(self):
        image_path = self._big_proposal()
        self.db.add(
            ScanJobItem(
                job_id=self.JOB_ID, user_id=11, position=0, image_stem=STEM_A,
                byte_size=1, status="done", matches=[{"id": "sv1-1_en"}],
            )
        )
        self.db.commit()
        reference = Image.new("RGB", (60, 84), (200, 50, 50))
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(**env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=self._cv_proposal(refine="edges"),
        ), patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ), patch.object(
            live_scan_crops, "_reference_image", return_value=None
        ):
            first = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.headers["x-crop-source"], "collectorvision")
        self.assertEqual(first.headers["x-crop-refine"], "edges")
        self.assertEqual(
            self.scan_storage.crop_cache_paths(image_path), [],
            "an unreferenced crop was persisted while the catalogue image failed",
        )

        live_scan_crops._clear_cache()
        with self._enabled_env(**env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=self._cv_proposal(refine="reference"),
        ) as propose, patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ), patch.object(
            live_scan_crops, "_reference_image", return_value=reference
        ):
            recovered = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
        self.assertEqual(recovered.status_code, 200)
        self.assertEqual(recovered.headers["x-crop-refine"], "reference")
        self.assertEqual(propose.call_count, 1)
        self.assertEqual(len(self.scan_storage.crop_cache_paths(image_path)), 3)

    def test_the_in_process_cache_is_not_stickier_now_that_bytes_are_hashed(self):
        # Same bytes, touched mtime, no _clear_cache: the in-process key keeps
        # the old mtime component, so a cached transient fallback still clears
        # on a file touch exactly as it did before this change.
        image_path = self._big_proposal()
        env = {"SCAN_CROP_SOURCE": "collectorvision"}
        with self._enabled_env(**env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=None,
        ):
            first = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
        self.assertEqual(first.headers["x-crop-source"], "phone")
        before = image_path.stat()
        os.utime(
            image_path,
            ns=(before.st_atime_ns, before.st_mtime_ns + 1_000_000_000),
        )
        with self._enabled_env(**env), patch.object(
            live_scan_crops.cv_crop,
            "propose_with_collectorvision",
            return_value=self._cv_proposal(),
        ) as propose, patch.object(
            live_scan_crops.cv_crop, "cv_identity", return_value={}
        ):
            recovered = self.client.get(
                f"/api/live-scan/proposals/{STEM_A}/crop", params={"size": "thumb"}
            )
        self.assertEqual(recovered.headers["x-crop-source"], "collectorvision")
        self.assertEqual(propose.call_count, 1)


if __name__ == "__main__":
    unittest.main()
