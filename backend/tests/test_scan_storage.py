import datetime
import hashlib
import io
import json
import os
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    from fastapi import UploadFile
    from PIL import Image, ImageDraw
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool
    from starlette.datastructures import Headers

    from database import Base
    from models import ScanJobItem, User
    from services import scan_storage
    from services.scan_storage import ScanUploadError, create_scan_job, sanitize_image_bytes

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


def _image_bytes(image_format="JPEG", *, size=(800, 1100), exif=False):
    image = Image.new("RGB", size, "#d92828")
    output = io.BytesIO()
    kwargs = {}
    if exif:
        metadata = Image.Exif()
        metadata[274] = 6
        metadata[270] = "private scan metadata"
        kwargs["exif"] = metadata
    image.save(output, format=image_format, **kwargs)
    return output.getvalue()


def _upload(data, content_type="image/jpeg"):
    return UploadFile(
        file=io.BytesIO(data),
        filename="private-original-name.jpg",
        headers=Headers({"content-type": content_type}),
    )


def _marker_image_bytes(size=(90, 130)):
    """JPEG whose left half is red and right half blue, for rotation checks."""
    width, height = size
    image = Image.new("RGB", size, "#2828d9")
    image.paste("#d92828", (0, 0, width // 2, height))
    output = io.BytesIO()
    image.save(output, format="JPEG")
    return output.getvalue()


def _decoded(data):
    return Image.open(io.BytesIO(data)).convert("RGB")


def _geometry(**overrides):
    """A client geometry object matching the capture contract."""
    geometry = {
        "v": 1,
        "space": "crop-normalized",
        "width": 800,
        "height": 1100,
        "quad": [[0.1, 0.05], [0.9, 0.06], [0.92, 0.95], [0.08, 0.94]],
        "source": "same-frame-model",
        "modelScore": 0.061,
        "modelAgeMs": 12,
        "agreement": 0.02,
        "pendingReanchor": False,
        "frameEdgeMargin": 0.18,
        "quadAspect": 0.716,
        "paddingClipped": False,
    }
    geometry.update(overrides)
    return geometry


CARD_BACKGROUND = (26, 28, 34)
CARD_STOCK = (246, 246, 242)
CARD_RECT = (20, 20, 399, 579)
CARD_CANVAS = (420, 600)


def _card_canvas_bytes(size=CARD_CANVAS, rect=CARD_RECT):
    """A bright card on a dark background: every claimed side has a real edge."""
    canvas = Image.new("RGB", size, CARD_BACKGROUND)
    draw = ImageDraw.Draw(canvas)
    draw.rectangle(rect, fill=CARD_STOCK, outline=(4, 4, 4), width=6)
    output = io.BytesIO()
    canvas.save(output, format="JPEG", quality=95)
    return output.getvalue()


def _card_geometry(size=CARD_CANVAS, rect=CARD_RECT):
    width, height = size
    left, top, right, bottom = rect
    return _geometry(
        width=width,
        height=height,
        quad=[
            [left / width, top / height],
            [right / width, top / height],
            [right / width, bottom / height],
            [left / width, bottom / height],
        ],
    )


def _shrink_geometry(geometry, fraction=0.6):
    quad = geometry["quad"]
    cx = sum(point[0] for point in quad) / 4.0
    cy = sum(point[1] for point in quad) / 4.0
    return {
        **geometry,
        "quad": [
            [cx + (u - cx) * fraction, cy + (v - cy) * fraction]
            for u, v in quad
        ],
    }


def _is_red(pixel):
    return pixel[0] > 150 and pixel[0] > pixel[2]


def _is_blue(pixel):
    return pixel[2] > 150 and pixel[2] > pixel[0]


@unittest.skipUnless(DEPS_AVAILABLE, "Scanner image dependencies are not installed")
class ScanSanitizationTests(unittest.TestCase):
    def test_reencodes_orients_resizes_and_strips_metadata(self):
        sanitized = sanitize_image_bytes(_image_bytes(size=(3000, 4000), exif=True))

        with Image.open(io.BytesIO(sanitized.data)) as result:
            self.assertEqual(result.format, "JPEG")
            self.assertLessEqual(max(result.size), scan_storage.MAX_IMAGE_EDGE)
            self.assertFalse(result.getexif())
        self.assertEqual(sanitized.content_type, "image/jpeg")

    def test_accepts_png_and_webp_but_always_outputs_safe_jpeg(self):
        for image_format in ("PNG", "WEBP"):
            with self.subTest(image_format=image_format):
                sanitized = sanitize_image_bytes(_image_bytes(image_format))
                with Image.open(io.BytesIO(sanitized.data)) as result:
                    self.assertEqual(result.format, "JPEG")

    def test_rejects_non_images_and_unsupported_formats(self):
        with self.assertRaises(ScanUploadError):
            sanitize_image_bytes(b"not an image")

        animated = io.BytesIO()
        frames = [Image.new("RGB", (8, 8), color) for color in ("red", "blue")]
        frames[0].save(animated, format="GIF", save_all=True, append_images=frames[1:])
        with self.assertRaises(ScanUploadError):
            sanitize_image_bytes(animated.getvalue())

    @unittest.skipUnless(getattr(scan_storage, "HEIC_AVAILABLE", False), "pillow-heif is unavailable")
    def test_accepts_heic_and_normalizes_it_to_jpeg(self):
        raw = _image_bytes("HEIF")
        sanitized = sanitize_image_bytes(raw)
        with Image.open(io.BytesIO(sanitized.data)) as result:
            self.assertEqual(result.format, "JPEG")

    def test_sanitized_result_exposes_the_pre_encode_rgb(self):
        sanitized = sanitize_image_bytes(_marker_image_bytes((90, 130)))

        self.assertIsNotNone(sanitized.rgb)
        self.assertEqual(sanitized.rgb.mode, "RGB")
        self.assertEqual(sanitized.rgb.size, (90, 130))
        # The bytes are encoded from the same raster, not a decode of them.
        with Image.open(io.BytesIO(sanitized.data)) as stored:
            self.assertEqual(stored.size, sanitized.rgb.size)

    def test_rotation_90_is_a_clockwise_quarter_turn_of_the_stored_pixels(self):
        sanitized = sanitize_image_bytes(_marker_image_bytes((90, 130)), rotation_cw=90)

        self.assertEqual(sanitized.rotation_cw, 90)
        with _decoded(sanitized.data) as result:
            self.assertEqual(result.size, (130, 90))
            # Clockwise: the original left (red) half becomes the top half.
            self.assertTrue(_is_red(result.getpixel((5, 5))))
            self.assertTrue(_is_blue(result.getpixel((5, 85))))

    def test_rotation_180_and_270_are_baked_into_the_stored_pixels(self):
        raw = _marker_image_bytes((90, 130))

        turned = sanitize_image_bytes(raw, rotation_cw=180)
        with _decoded(turned.data) as result:
            self.assertEqual(result.size, (90, 130))
            # Half a turn: red moves from the left half to the right half.
            self.assertTrue(_is_blue(result.getpixel((5, 5))))
            self.assertTrue(_is_red(result.getpixel((85, 5))))

        turned = sanitize_image_bytes(raw, rotation_cw=270)
        with _decoded(turned.data) as result:
            self.assertEqual(result.size, (130, 90))
            # Three-quarter turn: red moves from the left half to the bottom.
            self.assertTrue(_is_blue(result.getpixel((5, 5))))
            self.assertTrue(_is_red(result.getpixel((5, 85))))

    def test_no_rotation_is_unchanged_where_pillow_reencoding_allows(self):
        raw = _marker_image_bytes((90, 130))
        plain = sanitize_image_bytes(raw)
        explicit_zero = sanitize_image_bytes(raw, rotation_cw=0)

        self.assertEqual(plain.rotation_cw, 0)
        self.assertEqual(explicit_zero.rotation_cw, 0)
        with _decoded(plain.data) as expected, _decoded(explicit_zero.data) as result:
            self.assertEqual(result.size, expected.size)
            self.assertEqual(result.getpixel((5, 5)), expected.getpixel((5, 5)))

    def test_rejects_an_unsupported_rotation(self):
        with self.assertRaises(ScanUploadError):
            sanitize_image_bytes(_marker_image_bytes(), rotation_cw=45)

    def test_twelve_megapixel_capture_keeps_aspect_at_the_storage_edge(self):
        sanitized = sanitize_image_bytes(_image_bytes(size=(4000, 3000)))

        with _decoded(sanitized.data) as result:
            self.assertEqual(result.size, (3200, 2400))
        self.assertEqual((sanitized.width, sanitized.height), (3200, 2400))

    def test_photo_within_the_storage_edge_is_not_resized_or_upscaled(self):
        sanitized = sanitize_image_bytes(_image_bytes(size=(3000, 2000)))

        with _decoded(sanitized.data) as result:
            self.assertEqual(result.size, (3000, 2000))
        self.assertEqual((sanitized.width, sanitized.height), (3000, 2000))

    def test_image_that_already_fits_is_not_resampled(self):
        # The stored bytes are exactly one re-encode of the decoded pixels; any
        # resample would change them.
        raw = _image_bytes(size=(1600, 1200))

        sanitized = sanitize_image_bytes(raw)
        with Image.open(io.BytesIO(raw)) as source:
            expected = io.BytesIO()
            source.convert("RGB").save(
                expected,
                format="JPEG",
                quality=scan_storage.JPEG_QUALITY,
                optimize=True,
                progressive=True,
            )
        self.assertEqual(sanitized.data, expected.getvalue())

    def test_rejects_a_sixty_megapixel_photo(self):
        with self.assertRaises(ScanUploadError):
            sanitize_image_bytes(_image_bytes(size=(8000, 7500)))

    def test_exif_orientation_and_rotation_apply_at_the_storage_edge(self):
        # EXIF orientation 6 is a quarter turn: 3000x4000 becomes 4000x3000 and
        # is then fitted to 3200x2400.
        sanitized = sanitize_image_bytes(_image_bytes(size=(3000, 4000), exif=True))
        with _decoded(sanitized.data) as result:
            self.assertEqual(result.size, (3200, 2400))
            self.assertFalse(result.getexif())

        turned = sanitize_image_bytes(_image_bytes(size=(4000, 3000)), rotation_cw=90)
        with _decoded(turned.data) as result:
            self.assertEqual(result.size, (2400, 3200))
        self.assertEqual((turned.width, turned.height), (2400, 3200))



@unittest.skipUnless(DEPS_AVAILABLE, "Scanner image dependencies are not installed")
class ScanJobStorageTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.env = patch.dict(
            os.environ,
            {"SCAN_UPLOAD_DIR": self.temp_dir.name, "SCAN_STRAIGHTEN": "off"},
        )
        self.env.start()
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self.db = self.Session()
        self.user = User(username="scan-owner", hashed_password="x")
        self.db.add(self.user)
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()
        self.env.stop()
        self.temp_dir.cleanup()

    async def test_job_stores_only_sanitized_randomly_named_files(self):
        before = datetime.datetime.utcnow()
        job = await create_scan_job(self.db, self.user.id, [_upload(_image_bytes())])
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()

        self.assertNotIn("private-original-name", item.image_path)
        stored = scan_storage.resolve_scan_path(item.image_path)
        self.assertTrue(stored.is_file())
        self.assertEqual(stored.read_bytes()[:2], b"\xff\xd8")
        self.assertEqual(item.content_type, "image/jpeg")
        self.assertGreaterEqual(job.expires_at, before + datetime.timedelta(days=13, hours=23))

    async def test_job_applies_per_photo_rotation_to_the_stored_file(self):
        job = await create_scan_job(
            self.db,
            self.user.id,
            [_upload(_marker_image_bytes((90, 130)))],
            rotations=[90],
        )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        stored = scan_storage.resolve_scan_path(item.image_path).read_bytes()

        with _decoded(stored) as result:
            self.assertEqual(result.size, (130, 90))
            self.assertTrue(_is_red(result.getpixel((5, 5))))
            self.assertTrue(_is_blue(result.getpixel((5, 85))))

    async def test_job_rejects_rotations_that_do_not_match_the_photos(self):
        with self.assertRaises(ScanUploadError):
            await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_image_bytes(size=(8, 8)))],
                rotations=[90, 180],
            )
        self.assertEqual(list(scan_storage.scan_upload_root().iterdir()), [])

    async def test_job_writes_the_client_geometry_beside_the_stored_image(self):
        job = await create_scan_job(
            self.db,
            self.user.id,
            [_upload(_image_bytes())],
            capture_geometry=[_geometry()],
        )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        sidecar = scan_storage.geometry_sidecar_path(image_path)

        self.assertEqual(sidecar.name, f"{image_path.stem}.geometry.json")
        self.assertEqual(sidecar.parent, image_path.parent)
        self.assertTrue(sidecar.is_file())
        self.assertEqual(sidecar.stat().st_mode & 0o777, 0o600)
        payload = json.loads(sidecar.read_text())
        with Image.open(image_path) as stored:
            expected_size = stored.size
        self.assertEqual(
            payload,
            {
                **_geometry(),
                "storedWidth": expected_size[0],
                "storedHeight": expected_size[1],
                "storedRotationCw": 0,
            },
        )

    async def test_geometry_sidecar_records_stored_dimensions_after_rotation(self):
        job = await create_scan_job(
            self.db,
            self.user.id,
            [_upload(_image_bytes())],
            rotations=[90],
            capture_geometry=[_geometry()],
        )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        payload = json.loads(scan_storage.geometry_sidecar_path(image_path).read_text())

        with Image.open(image_path) as stored:
            self.assertEqual((payload["storedWidth"], payload["storedHeight"]), stored.size)
        # The encoded upload's own dimensions are untouched by the rotation
        # baked into the stored pixels.
        self.assertEqual((payload["width"], payload["height"]), (800, 1100))
        self.assertEqual(payload["storedRotationCw"], 90)

    async def test_absent_or_abstained_geometry_writes_no_sidecar(self):
        for geometry in (None, [None]):
            with self.subTest(geometry=geometry):
                kwargs = {} if geometry is None else {"capture_geometry": geometry}
                job = await create_scan_job(
                    self.db, self.user.id, [_upload(_image_bytes())], **kwargs
                )
                item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
                image_path = scan_storage.resolve_scan_path(item.image_path)
                self.assertEqual(
                    list(image_path.parent.glob(f"*{scan_storage.GEOMETRY_SIDECAR_SUFFIX}")),
                    [],
                )

    async def test_sidecar_failure_never_fails_the_scan(self):
        class _FailingJson:
            @staticmethod
            def dump(*_args, **_kwargs):
                raise OSError("disk full")

        with patch.object(scan_storage, "json", _FailingJson()), self.assertLogs(
            "services.scan_storage", level="WARNING"
        ) as logs:
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_image_bytes())],
                capture_geometry=[_geometry()],
            )

        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        self.assertTrue(image_path.is_file())
        self.assertFalse(scan_storage.geometry_sidecar_path(image_path).exists())
        self.assertIn("scan geometry sidecar not written", "\n".join(logs.output))

    async def test_deleting_the_image_removes_its_geometry_sidecar(self):
        job = await create_scan_job(
            self.db,
            self.user.id,
            [_upload(_image_bytes())],
            capture_geometry=[_geometry()],
        )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        sidecar = scan_storage.geometry_sidecar_path(image_path)
        self.assertTrue(sidecar.is_file())

        scan_storage.delete_scan_image(item.image_path)

        self.assertFalse(image_path.exists())
        self.assertFalse(sidecar.exists())
        self.assertFalse(image_path.parent.exists())

    async def test_job_rejects_geometry_that_does_not_match_the_photos(self):
        with self.assertRaises(ScanUploadError):
            await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_image_bytes(size=(8, 8)))],
                capture_geometry=[_geometry(), None],
            )
        self.assertEqual(list(scan_storage.scan_upload_root().iterdir()), [])

    async def test_rejects_more_than_fifty_photos_before_writing(self):
        uploads = [_upload(_image_bytes(size=(8, 8))) for _ in range(51)]
        with self.assertRaises(ScanUploadError):
            await create_scan_job(self.db, self.user.id, uploads)
        self.assertEqual(list(scan_storage.scan_upload_root().iterdir()), [])

    async def test_rejects_per_file_and_total_limits_and_cleans_partial_job(self):
        small = _image_bytes(size=(8, 8))
        with patch.object(scan_storage, "MAX_FILE_BYTES", len(small) - 1):
            with self.assertRaises(ScanUploadError):
                await create_scan_job(self.db, self.user.id, [_upload(small)])

        with patch.object(scan_storage, "MAX_JOB_BYTES", len(small) + 10):
            with self.assertRaises(ScanUploadError):
                await create_scan_job(
                    self.db,
                    self.user.id,
                    [_upload(small), _upload(small)],
                )
        self.assertEqual(list(scan_storage.scan_upload_root().iterdir()), [])

    async def _shadow_job(self, geometry):
        with patch.dict(os.environ, {"SCAN_STRAIGHTEN": "shadow"}):
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_card_canvas_bytes())],
                capture_geometry=[geometry],
            )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        return item, image_path

    async def test_straighten_off_still_writes_a_skipped_manifest(self):
        job = await create_scan_job(
            self.db,
            self.user.id,
            [_upload(_card_canvas_bytes())],
            capture_geometry=[_card_geometry()],
        )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        manifest_path = scan_storage.straighten_manifest_path(image_path)

        payload = json.loads(manifest_path.read_text())
        self.assertEqual(payload["state"], "skipped_disabled", payload)
        self.assertIsNone(payload["reason"])
        self.assertIsNone(payload["artifact"])
        self.assertEqual(payload["algorithmVersion"], "v1")
        self.assertEqual(len(payload["configDigest"]), 64)
        self.assertEqual(
            payload["generation"]["sourceSha256"], payload["sourceSha256"]
        )
        self.assertEqual(scan_storage.straighten_artifact_paths(image_path), [])

    async def test_shadow_mode_writes_artifact_and_manifest(self):
        from services import scan_straighten

        raw = _card_canvas_bytes()
        geometry = _card_geometry()
        with patch.dict(os.environ, {"SCAN_STRAIGHTEN": "shadow"}), self.assertLogs(
            "services.scan_storage", level="INFO"
        ) as logs:
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(raw)],
                capture_geometry=[geometry],
            )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        manifest_path = scan_storage.straighten_manifest_path(image_path)

        self.assertEqual(
            manifest_path.name, f"{image_path.stem}.straighten.json"
        )
        payload = json.loads(manifest_path.read_text())
        self.assertEqual(payload["state"], "proposed", payload)
        self.assertIsNone(payload["reason"])
        self.assertEqual(payload["algorithmVersion"], "v1")
        self.assertEqual(
            payload["configDigest"],
            scan_straighten.straighten_config_digest(),
        )
        self.assertEqual(
            payload["sourceSha256"],
            hashlib.sha256(image_path.read_bytes()).hexdigest(),
        )
        self.assertEqual(payload["geometry"], geometry)
        self.assertEqual(payload["rotationCw"], 0)
        self.assertIsInstance(payload["createdAt"], str)
        self.assertEqual(
            payload["generation"],
            {
                "sourceSha256": payload["sourceSha256"],
                "algorithmVersion": "v1",
                "configDigest": payload["configDigest"],
                "rotationCw": 0,
            },
        )
        # Boundary evidence is developer diagnostics, recorded without a
        # collector-facing confidence label and with no authority over state.
        boundary = payload["diagnostics"]["boundary"]
        self.assertEqual(boundary["verdict"], "ok", payload)
        self.assertNotIn("confidence", boundary)
        self.assertEqual(len(boundary["sideRatios"]), 4)
        self.assertEqual(boundary["shavedSides"], [])
        self.assertEqual(len(boundary["sideVerdicts"]), 4)
        self.assertEqual(len(boundary["sideOffsets"]), 4)
        self.assertEqual(len(boundary["sideEvidence"]), 4)
        self.assertEqual(len(boundary["sideSamples"]), 4)
        self.assertTrue(all(len(samples) == 7 for samples in boundary["sideSamples"]))
        self.assertIn("4/4 sides supported", boundary["detail"])
        # The only collector-facing description of a derivative.
        self.assertEqual(payload["description"], "Unverified crop")
        # A portrait capture is not turned.
        self.assertEqual(payload["turnedCw"], 0)

        artifacts = scan_storage.straighten_artifact_paths(image_path)
        self.assertEqual(len(artifacts), 1)
        artifact = artifacts[0]
        self.assertEqual(
            artifact.name,
            payload["artifact"],
        )
        prefix = f"{image_path.stem}.straight-v1-"
        self.assertTrue(artifact.name.startswith(prefix))
        suffix = artifact.name[len(prefix):-len(".jpg")]
        self.assertEqual(len(suffix), 16)
        self.assertEqual(suffix, payload["artifactSha256"][:16])
        self.assertEqual(
            payload["artifactSha256"],
            hashlib.sha256(artifact.read_bytes()).hexdigest(),
        )
        self.assertTrue(artifact.is_file())
        self.assertEqual(artifact.stat().st_mode & 0o777, 0o600)
        self.assertEqual(manifest_path.stat().st_mode & 0o777, 0o600)
        with Image.open(artifact) as output:
            self.assertEqual(
                (payload["outputWidth"], payload["outputHeight"]), output.size
            )
        self.assertEqual(payload["outputBytes"], artifact.stat().st_size)
        self.assertIn("straighten mode=shadow state=proposed", "\n".join(logs.output))

    async def test_shadow_geometry_follows_the_collector_rotation(self):
        geometry = _card_geometry()
        with patch.dict(os.environ, {"SCAN_STRAIGHTEN": "shadow"}):
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_card_canvas_bytes())],
                rotations=[90],
                capture_geometry=[geometry],
            )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )

        with Image.open(image_path) as stored:
            self.assertEqual(stored.size, (600, 420))
        self.assertEqual(payload["state"], "proposed", payload)
        self.assertEqual(payload["rotationCw"], 90)
        artifact = image_path.with_name(payload["artifact"])
        with Image.open(artifact) as output:
            self.assertEqual(
                (payload["outputWidth"], payload["outputHeight"]), output.size
            )

    async def test_shadow_landscape_capture_proposes_portrait_without_turning(self):
        size = (600, 420)
        rect = (20, 20, 579, 399)
        with patch.dict(os.environ, {"SCAN_STRAIGHTEN": "shadow"}):
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_card_canvas_bytes(size=size, rect=rect))],
                capture_geometry=[_card_geometry(size=size, rect=rect)],
            )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )

        self.assertEqual(payload["state"], "proposed", payload)
        self.assertEqual(payload["description"], "Unverified crop")
        # The warp re-sequences the corners so the card's long pair is vertical,
        # so the destination is portrait before anything is turned.
        self.assertEqual(payload["turnedCw"], 0)
        self.assertGreater(payload["outputHeight"], payload["outputWidth"])

    async def test_shadow_shaved_diagnostics_never_withhold_the_proposal(self):
        """A boundary verdict never withholds the proposal.

        The shrunken quad cuts inside the card, which the old rule treated as
        an abstention. It is now recorded as developer diagnostics and the
        derivative is still produced.
        """
        geometry = _shrink_geometry(_card_geometry())
        _, image_path = await self._shadow_job(geometry)
        manifest_path = scan_storage.straighten_manifest_path(image_path)

        payload = json.loads(manifest_path.read_text())
        self.assertEqual(payload["state"], "proposed", payload)
        self.assertEqual(payload["description"], "Unverified crop")
        self.assertIsNone(payload["reason"])
        self.assertIsNotNone(payload["artifact"])
        self.assertIsNotNone(payload["outputWidth"])
        # Diagnostics are retained even when they look like a shave, but they
        # never decide the state.
        boundary = payload["diagnostics"]["boundary"]
        self.assertIn(boundary["verdict"], {"unsupported", "shaved"})
        self.assertNotIn("confidence", boundary)
        self.assertEqual(len(boundary["sideRatios"]), 4)
        self.assertTrue(
            all(isinstance(value, float) for value in boundary["sideRatios"])
        )
        self.assertEqual(len(boundary["sideVerdicts"]), 4)
        self.assertEqual(len(boundary["sideOffsets"]), 4)
        self.assertEqual(len(boundary["sideEvidence"]), 4)
        self.assertEqual(len(boundary["sideSamples"]), 4)
        self.assertIn("sides=", boundary["detail"])
        self.assertEqual(len(scan_storage.straighten_artifact_paths(image_path)), 1)

    async def test_shadow_manifest_records_the_outward_expansion(self):
        """The growth applied to the crop is diagnostics beside the claim's own.

        A shrunken quad sits inside the card, so the recorded outboard evidence
        grows the warp quad outward. The block says how far each side moved and
        the quad the warp used; the boundary numbers stay the claim's.
        """
        geometry = _shrink_geometry(_card_geometry(), fraction=0.9)
        _, image_path = await self._shadow_job(geometry)
        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )

        self.assertEqual(payload["state"], "proposed", payload)
        expansion = payload["diagnostics"]["expansion"]
        self.assertIsInstance(expansion, dict)
        self.assertEqual(len(expansion["sides"]), 4)
        self.assertEqual(len(expansion["clamped"]), 4)
        self.assertEqual(len(expansion["quad"]), 4)
        self.assertGreater(expansion["percentile"], 0.0)
        for entry in expansion["sides"]:
            self.assertGreaterEqual(entry["expandPx"], 0.0)
            self.assertIsInstance(entry["expandClamped"], bool)
        self.assertTrue(any(entry["expandPx"] > 0.0 for entry in expansion["sides"]))
        # The claimed quad's numbers are untouched and still per supplied side.
        boundary = payload["diagnostics"]["boundary"]
        self.assertEqual(len(boundary["sideSamples"]), 4)
        self.assertTrue(all(len(samples) == 7 for samples in boundary["sideSamples"]))

    async def test_diagnostics_failure_never_withholds_the_proposal(self):
        """Serialising boundary diagnostics is optional; the crop is not."""
        with patch(
            "services.scan_straighten.boundary_diagnostics",
            side_effect=RuntimeError("diagnostics broke"),
        ):
            _, image_path = await self._shadow_job(_shrink_geometry(_card_geometry()))

        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )
        self.assertEqual(payload["state"], "proposed", payload)
        self.assertEqual(payload["description"], "Unverified crop")
        self.assertIsNone(payload["diagnostics"]["boundary"])
        self.assertIsNotNone(payload["artifact"])
        self.assertEqual(len(scan_storage.straighten_artifact_paths(image_path)), 1)

    async def test_shadow_invalid_geometry_still_abstains_without_artifact(self):
        """Only a quad no derivative can be produced from is ``abstained``."""
        geometry = _card_geometry()
        # A duplicated corner is invalid geometry, not a boundary verdict.
        geometry["quad"] = [[0.5, 0.2], [0.5, 0.2], [0.8, 0.8], [0.2, 0.8]]
        _, image_path = await self._shadow_job(geometry)
        manifest_path = scan_storage.straighten_manifest_path(image_path)

        payload = json.loads(manifest_path.read_text())
        self.assertEqual(payload["state"], "abstained", payload)
        self.assertEqual(payload["reason"], "bad_quad")
        self.assertIsNone(payload["artifact"])
        self.assertIsNone(payload["outputWidth"])
        self.assertIsNone(payload["diagnostics"]["boundary"])
        self.assertIsNone(payload["description"])
        self.assertEqual(scan_storage.straighten_artifact_paths(image_path), [])

    async def test_shadow_without_geometry_writes_a_skipped_manifest(self):
        _, image_path = await self._shadow_job(None)
        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )

        self.assertEqual(payload["state"], "skipped_no_geometry", payload)
        self.assertIn("geometry", payload["reason"])
        self.assertIsNone(payload["artifact"])
        self.assertIsNone(payload["diagnostics"]["boundary"])
        self.assertEqual(scan_storage.straighten_artifact_paths(image_path), [])

    async def test_a_later_attempt_replaces_a_stale_proposed_manifest(self):
        _, image_path = await self._shadow_job(_card_geometry())
        manifest_path = scan_storage.straighten_manifest_path(image_path)
        self.assertEqual(json.loads(manifest_path.read_text())["state"], "proposed")

        with Image.open(image_path) as stored:
            width, height = stored.size
        sanitized = scan_storage.SanitizedScanImage(
            data=image_path.read_bytes(),
            rotation_cw=0,
            width=width,
            height=height,
        )
        with patch.dict(os.environ, {"SCAN_STRAIGHTEN": "shadow"}):
            scan_storage.derive_straight_image(
                self.db.query(ScanJobItem).one().image_path,
                {"quad": [[0.0, 0.0]]},
                sanitized,
            )

        payload = json.loads(manifest_path.read_text())
        self.assertEqual(payload["state"], "skipped_no_geometry", payload)
        self.assertIsNone(payload["artifact"])

    async def test_shadow_helper_failure_is_logged_and_the_scan_succeeds(self):
        with patch.dict(os.environ, {"SCAN_STRAIGHTEN": "shadow"}), patch(
            "services.scan_straighten.try_straighten",
            side_effect=RuntimeError("boom"),
        ), self.assertLogs("services.scan_storage", level="WARNING") as logs:
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_card_canvas_bytes())],
                capture_geometry=[_card_geometry()],
            )

        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )

        self.assertTrue(image_path.is_file())
        self.assertEqual(item.status, "pending")
        self.assertEqual(payload["state"], "error", payload)
        self.assertIn("RuntimeError", payload["reason"])
        self.assertEqual(scan_storage.straighten_artifact_paths(image_path), [])
        self.assertIn("scan straighten failed", "\n".join(logs.output))

    async def test_deleting_the_image_removes_straight_files(self):
        _, image_path = await self._shadow_job(_card_geometry())
        manifest_path = scan_storage.straighten_manifest_path(image_path)
        artifacts = scan_storage.straighten_artifact_paths(image_path)
        self.assertEqual(len(artifacts), 1)
        self.assertTrue(manifest_path.is_file())

        scan_storage.delete_scan_image(
            self.db.query(ScanJobItem).one().image_path
        )

        self.assertFalse(image_path.exists())
        self.assertFalse(manifest_path.exists())
        for artifact in artifacts:
            self.assertFalse(artifact.exists())
        self.assertFalse(image_path.parent.exists())

    async def test_deleting_the_image_removes_artifacts_across_versions(self):
        _, image_path = await self._shadow_job(_card_geometry())
        manifest_path = scan_storage.straighten_manifest_path(image_path)
        older = image_path.with_name(
            f"{image_path.stem}.straight-v0-0123456789abcdef.jpg"
        )
        newer = image_path.with_name(
            f"{image_path.stem}.straight-v2-ffffffffffffffff.jpg"
        )
        older.write_bytes(b"older")
        newer.write_bytes(b"newer")
        self.assertEqual(len(scan_storage.straighten_artifact_paths(image_path)), 3)

        relative_path = self.db.query(ScanJobItem).one().image_path
        scan_storage.delete_scan_image(relative_path)

        self.assertFalse(image_path.exists())
        self.assertFalse(manifest_path.exists())
        self.assertFalse(older.exists())
        self.assertFalse(newer.exists())
        self.assertFalse(image_path.parent.exists())
        # Deleting again, after everything is gone, must stay quiet.
        scan_storage.delete_scan_image(relative_path)

    def test_atomic_write_uses_a_unique_temporary_name_per_writer(self):
        """Two concurrent writers must not share a staging path.

        The writers meet inside fsync, after both have opened their temporary
        file and before either renames it. A deterministic ``.<name>.tmp``
        would let the second open truncate the first writer's staging file and
        the second rename then fail with ENOENT.
        """
        target = Path(self.temp_dir.name) / "artifact.bin"
        barrier = threading.Barrier(2)
        errors: list[BaseException] = []
        real_fsync = os.fsync

        def synchronised_fsync(fd):
            try:
                barrier.wait(timeout=5)
            except threading.BrokenBarrierError:
                pass
            real_fsync(fd)

        def writer(data):
            try:
                scan_storage._atomic_write_bytes(target, data)
            except BaseException as exc:  # noqa: BLE001 - reported as a failure
                errors.append(exc)

        with patch("services.scan_storage.os.fsync", side_effect=synchronised_fsync):
            threads = [
                threading.Thread(target=writer, args=(b"a" * 64,)),
                threading.Thread(target=writer, args=(b"b" * 64,)),
            ]
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(timeout=10)

        self.assertEqual(errors, [])
        self.assertIn(target.read_bytes(), (b"a" * 64, b"b" * 64))
        self.assertEqual(sorted(path.name for path in Path(self.temp_dir.name).iterdir()),
                         ["artifact.bin"])

    async def test_artifact_is_published_before_its_manifest(self):
        seen = {}
        original = scan_storage._write_straighten_manifest

        def recorder(image_path, payload):
            seen["state"] = payload["state"]
            seen["artifact"] = payload["artifact"]
            seen["exists"] = (
                (image_path.parent / payload["artifact"]).is_file()
                if payload["artifact"]
                else None
            )
            original(image_path, payload)

        with patch.object(
            scan_storage, "_write_straighten_manifest", side_effect=recorder
        ):
            _, image_path = await self._shadow_job(_card_geometry())

        self.assertEqual(seen["state"], "proposed")
        self.assertTrue(seen["exists"])
        self.assertTrue((image_path.parent / seen["artifact"]).is_file())

    async def test_shadow_prefers_collectorvision_when_selected(self):
        from services import cv_crop

        proposal = cv_crop.ProposalCrop(
            image=Image.new("RGB", (189, 264), "#c8c8c8"),
            width=189,
            height=264,
            identification=cv_crop.CvIdentification(
                id="sv1", name="Charizard", score=0.91
            ),
            turned_cw=180,
            detection="auto",
        )
        identity = {
            "algorithmVersion": "cv1",
            "libraryCommit": "8b295ab80a997766afc00c640a616c1f2716df21",
            "detectorFile": "cornelius-2.12.onnx",
            "detectorSha256": "d" * 64,
            "embedderFile": "model.onnx",
            "embedderSha256": "e" * 64,
            "catalogKey": "milo1/tcgplayer/pokemon",
            "catalogVersion": 75,
            "cropAspect": [63, 88],
        }
        env = {
            "SCAN_STRAIGHTEN": "shadow",
            "SCAN_CROP_SOURCE": "collectorvision",
        }
        with patch.dict(os.environ, env), patch.object(
            scan_storage.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ), patch.object(
            scan_storage.cv_crop, "cv_identity", return_value=identity
        ):
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_card_canvas_bytes())],
                capture_geometry=[_card_geometry()],
            )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )

        self.assertEqual(payload["state"], "proposed", payload)
        self.assertEqual(payload["source"], "collectorvision")
        self.assertEqual(payload["algorithmVersion"], "cv1")
        self.assertEqual(payload["cvIdentity"], identity)
        self.assertEqual(
            payload["configDigest"],
            scan_storage.cv_crop.cv_identity_digest(identity),
        )
        self.assertEqual(
            payload["generation"]["configDigest"], payload["configDigest"]
        )
        self.assertTrue(scan_storage.cv_manifest_is_current(payload))
        self.assertEqual(payload["turnedCw"], 180)
        self.assertEqual(
            payload["identification"],
            {
                "id": "sv1",
                "name": "Charizard",
                "score": 0.91,
                "detection": "auto",
                "turnedCw": 180,
            },
        )
        self.assertEqual(
            (payload["outputWidth"], payload["outputHeight"]), (189, 264)
        )
        self.assertIsNone(payload["diagnostics"]["boundary"])
        artifacts = scan_storage.straighten_artifact_paths(image_path)
        self.assertEqual(len(artifacts), 1)
        self.assertTrue(
            artifacts[0].name.startswith(f"{image_path.stem}.straight-cv1-")
        )
        with Image.open(artifacts[0]) as output:
            self.assertEqual(output.size, (189, 264))

    async def test_identification_stays_in_the_session_language(self):
        # An English Live scan must not be answered with the Japanese release
        # of the same artwork, so the session's language limits the search.
        from services import cv_crop

        proposal = cv_crop.ProposalCrop(
            image=Image.new("RGB", (189, 264), "#c8c8c8"),
            width=189,
            height=264,
            identification=cv_crop.CvIdentification(id="sv1", name="Charizard", score=0.91),
            turned_cw=0,
            detection="auto",
        )
        env = {"SCAN_STRAIGHTEN": "shadow", "SCAN_CROP_SOURCE": "collectorvision"}
        english = dict(_card_geometry(), capture={"session": {"mode": "live", "lang": "en"}})
        with patch.dict(os.environ, env), patch.object(
            scan_storage.cv_crop, "propose_with_collectorvision", return_value=proposal
        ) as propose, patch.object(scan_storage.cv_crop, "cv_identity", return_value={}):
            await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_card_canvas_bytes()), _upload(_card_canvas_bytes())],
                capture_geometry=[english, _card_geometry()],
            )
        languages = [call.kwargs.get("languages") for call in propose.call_args_list]
        self.assertEqual(languages, [["en"], None], "no session language searches every catalogue")

    def test_capture_session_language_reads_only_a_real_choice(self):
        read = scan_storage.capture_session_language
        self.assertEqual(read({"capture": {"session": {"lang": " JA "}}}), "ja")
        for geometry in (None, {}, {"capture": None}, {"capture": {"session": {}}},
                         {"capture": {"session": {"lang": ""}}}, {"capture": {"session": {"lang": 3}}}):
            with self.subTest(geometry=geometry):
                self.assertIsNone(read(geometry))

    async def test_identification_failure_keeps_the_collectorvision_crop(self):
        """A failed identification must not discard a good crop.

        The proposal carries the detection but no identity; the manifest must
        still record the CollectorVision source and the identifiable artefact.
        """
        from services import cv_crop

        proposal = cv_crop.ProposalCrop(
            image=Image.new("RGB", (189, 264), "#c8c8c8"),
            width=189,
            height=264,
            identification=None,
            turned_cw=0,
            detection="auto",
        )
        identity = {
            "algorithmVersion": "cv1",
            "libraryCommit": "8b295ab80a997766afc00c640a616c1f2716df21",
            "detectorFile": "cornelius-2.12.onnx",
            "detectorSha256": "d" * 64,
            "embedderFile": "model.onnx",
            "embedderSha256": "e" * 64,
            "catalogKey": "milo1/tcgplayer/pokemon",
            "catalogVersion": 75,
            "cropAspect": [63, 88],
        }
        env = {
            "SCAN_STRAIGHTEN": "shadow",
            "SCAN_CROP_SOURCE": "collectorvision",
        }
        with patch.dict(os.environ, env), patch.object(
            scan_storage.cv_crop,
            "propose_with_collectorvision",
            return_value=proposal,
        ), patch.object(
            scan_storage.cv_crop, "cv_identity", return_value=identity
        ):
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_card_canvas_bytes())],
                capture_geometry=[_card_geometry()],
            )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )

        self.assertEqual(payload["state"], "proposed", payload)
        self.assertEqual(payload["source"], "collectorvision")
        self.assertIsNone(payload["identification"])
        self.assertEqual(payload["turnedCw"], 0)
        self.assertIsNotNone(payload["artifact"])
        self.assertEqual(
            (payload["outputWidth"], payload["outputHeight"]), (189, 264)
        )
        self.assertEqual(payload["cvIdentity"], identity)
        self.assertTrue(scan_storage.cv_manifest_is_current(payload))

    def test_a_manifest_without_an_identity_digest_is_stale(self):
        """An older ``cv1`` manifest has no artefact identity and is not trusted."""
        legacy = {
            "state": "proposed",
            "source": "collectorvision",
            "algorithmVersion": "cv1",
            "configDigest": None,
            "identification": {"id": "sv1", "name": "Charizard", "score": 0.9},
        }
        self.assertFalse(scan_storage.cv_manifest_is_current(legacy))

        identity = {
            "algorithmVersion": "cv1",
            "libraryCommit": "8b295ab80a997766afc00c640a616c1f2716df21",
            "detectorFile": "cornelius-2.12.onnx",
            "detectorSha256": "d" * 64,
            "embedderFile": "model.onnx",
            "embedderSha256": "e" * 64,
            "catalogKey": "milo1/tcgplayer/pokemon",
            "catalogVersion": 75,
            "cropAspect": [63, 88],
        }
        current = dict(
            legacy,
            cvIdentity=identity,
            configDigest=scan_storage.cv_crop.cv_identity_digest(identity),
        )
        self.assertTrue(scan_storage.cv_manifest_is_current(current))

        tampered = dict(current, cvIdentity=dict(identity, catalogVersion=76))
        self.assertFalse(scan_storage.cv_manifest_is_current(tampered))

    async def test_shadow_falls_back_to_phone_when_collectorvision_returns_none(self):
        env = {
            "SCAN_STRAIGHTEN": "shadow",
            "SCAN_CROP_SOURCE": "collectorvision",
        }
        with patch.dict(os.environ, env), patch.object(
            scan_storage.cv_crop,
            "propose_with_collectorvision",
            return_value=None,
        ) as cv:
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_card_canvas_bytes())],
                capture_geometry=[_card_geometry()],
            )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )

        cv.assert_called_once()
        self.assertEqual(payload["state"], "proposed", payload)
        self.assertEqual(payload["source"], "phone")
        self.assertIsNone(payload["identification"])
        self.assertEqual(payload["algorithmVersion"], "v1")
        self.assertIsNotNone(payload["diagnostics"]["boundary"])

    async def test_on_mode_warns_once_and_runs_as_shadow(self):
        scan_storage._straighten_on_warned = False
        with patch.dict(os.environ, {"SCAN_STRAIGHTEN": "on"}), self.assertLogs(
            "services.scan_storage", level="WARNING"
        ) as logs:
            job = await create_scan_job(
                self.db,
                self.user.id,
                [_upload(_card_canvas_bytes())],
                capture_geometry=[_card_geometry()],
            )
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).one()
        image_path = scan_storage.resolve_scan_path(item.image_path)
        payload = json.loads(
            scan_storage.straighten_manifest_path(image_path).read_text()
        )

        self.assertEqual(payload["state"], "proposed", payload)
        self.assertIn("not implemented yet", "\n".join(logs.output))


if __name__ == "__main__":
    unittest.main()
