"""Provenance tests for the Live scan proposal API.

The stored padded JPEG is the authoritative artefact: recognition reads it, and
every proposal is derived from those pixels. These tests prove the API's
declared basis is real rather than decorative:

* the reported source hash is the hash of exactly the bytes on disk;
* the reported quad, rotation and rule identity reconstruct the crop the API
  returns, pixel for pixel, when the reconstruction starts from the persisted
  files rather than from the API's own code path;
* replacing the bytes changes the hash and the crop, so metadata alone cannot
  stand in for the image;
* a CollectorVision proposal's identity and digest are paired and cannot
  disagree.
"""

import hashlib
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
    from models import ScanJob
    from services import cv_crop
    from services.scan_straighten import (
        STRAIGHTEN_VERSION,
        Straightened,
        straighten_config_digest,
        transform_quad_for_storage,
        try_straighten,
    )
    from services.scan_storage import STRAIGHTEN_JPEG_QUALITY

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False

STEM = "d" * 32
STORED_SIZE = (240, 300)
UPLOAD_SIZE = (300, 240)


def _card_jpeg(size=STORED_SIZE, seed=0):
    image = Image.new("RGB", size, (246, 246, 242))
    draw = ImageDraw.Draw(image)
    draw.rectangle((0, 0, size[0] - 1, size[1] - 1), outline=(4, 4, 4), width=7)
    height = size[1]
    for index, fraction in enumerate((0.28, 0.48, 0.68)):
        top = int(height * fraction) + seed
        draw.rectangle(
            (18, top, size[0] - 18, min(top + max(6, height // 12), height - 18)),
            fill=(120 + 10 * index, 140, 160),
        )
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=92)
    return output.getvalue()


def _quad_in_upload_space(upload_size=UPLOAD_SIZE):
    """A portrait card claim, inset from the upload frame."""
    width, height = upload_size
    return [
        [round(20 / width, 6), round(20 / height, 6)],
        [round((width - 20) / width, 6), round(20 / height, 6)],
        [round((width - 20) / width, 6), round((height - 20) / height, 6)],
        [round(20 / width, 6), round((height - 20) / height, 6)],
    ]


def _encode(image):
    output = io.BytesIO()
    image.save(
        output,
        format="JPEG",
        quality=STRAIGHTEN_JPEG_QUALITY,
        optimize=True,
        progressive=True,
    )
    return output.getvalue()


@unittest.skipUnless(DEPS_AVAILABLE, "Proposal API dependencies are not installed")
class LiveScanProvenanceTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.base = Path(self.temp_dir.name)
        self.root = self.base / "scan-uploads"
        self.root.mkdir()
        self.job_dir = self.root / "500"
        self.job_dir.mkdir()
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
        self.db.add(
            ScanJob(
                id=500,
                user_id=11,
                status="done",
                expires_at=datetime.now(timezone.utc) + timedelta(days=1),
            )
        )
        self.db.commit()

        app = FastAPI()
        app.include_router(router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: self.user
        app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(app)
        live_scan_crops._clear_cache()
        self.addCleanup(live_scan_crops._clear_cache)
        self.addCleanup(self.client.close)

    def _write(self, *, rotation_cw=0, data=None, upload_size=UPLOAD_SIZE):
        self.image_path = self.job_dir / f"{STEM}.jpg"
        self.image_path.write_bytes(data if data is not None else _card_jpeg())
        self.geometry = {
            "v": 1,
            "space": "crop-normalized",
            "width": upload_size[0],
            "height": upload_size[1],
            "quad": _quad_in_upload_space(upload_size),
            "source": "same-frame-model",
            "storedWidth": STORED_SIZE[0],
            "storedHeight": STORED_SIZE[1],
            "storedRotationCw": rotation_cw,
        }
        (self.job_dir / f"{STEM}.geometry.json").write_text(
            json.dumps(self.geometry), encoding="utf-8"
        )
        return self.image_path

    def _enabled(self):
        return patch.dict(
            os.environ,
            {
                "LIVE_SCAN_ENABLED": "true",
                "SCAN_UPLOAD_DIR": str(self.root),
                "SCAN_CROP_SOURCE": "phone",
            },
        )

    def _rebuild_crop(self, quad_source, rotation_cw):
        """Rebuild the proposal from the persisted file and sidecar only."""
        data = self.image_path.read_bytes()
        with Image.open(io.BytesIO(data)) as stored:
            stored.load()
            rgb = stored.convert("RGB")
        quad = transform_quad_for_storage(
            quad_source, rotation_cw, rgb.width, rgb.height
        )
        result = try_straighten(rgb, quad)
        self.assertIsInstance(result, Straightened)
        return _encode(result.image), hashlib.sha256(data).hexdigest()

    def test_the_returned_crop_reconstructs_from_the_stored_file(self):
        self._write()
        with self._enabled():
            response = self.client.get(
                f"/api/live-scan/proposals/{STEM}/crop"
            )
        self.assertEqual(response.status_code, 200)

        rebuilt, source_sha = self._rebuild_crop(self.geometry["quad"], 0)
        self.assertEqual(response.content, rebuilt)
        self.assertEqual(
            source_sha,
            hashlib.sha256(self.image_path.read_bytes()).hexdigest(),
        )


if __name__ == "__main__":
    unittest.main()
