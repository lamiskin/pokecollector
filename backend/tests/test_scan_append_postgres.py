"""Opt-in check for two devices adding to one scan job, which SQLite cannot exercise."""

import asyncio
import concurrent.futures
import datetime
import io
import os
import tempfile
import threading
import unittest
import uuid
from unittest.mock import patch

try:
    from fastapi import UploadFile
    from PIL import Image

    from database import SessionLocal, init_db
    from models import ScanJob, ScanJobItem, User
    from services import scan_storage

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(
    DEPS_AVAILABLE
    and os.environ.get("SCAN_APPEND_POSTGRES_TEST") == "1"
    and os.environ.get("DATABASE_URL", "").startswith("postgresql"),
    "requires an isolated PostgreSQL scan test database",
)
class ScanAppendPostgresTests(unittest.TestCase):
    def test_simultaneous_appends_all_join_the_job(self):
        init_db()
        image = io.BytesIO()
        Image.new("RGB", (64, 90), "red").save(image, format="JPEG")
        now = datetime.datetime.utcnow()
        with SessionLocal() as db:
            user = User(username=f"append-{uuid.uuid4().hex}", hashed_password=uuid.uuid4().hex, is_active=True)
            db.add(user)
            db.flush()
            job = ScanJob(user_id=user.id, status="pending", expires_at=now + datetime.timedelta(hours=1))
            db.add(job)
            db.commit()
            user_id, job_id = user.id, job.id
        together = threading.Barrier(4)

        def append(_index):
            with SessionLocal() as db:
                job = db.get(ScanJob, job_id)
                together.wait(timeout=30)
                uploads = [UploadFile(file=io.BytesIO(image.getvalue()), filename="c.jpg") for _ in range(2)]
                asyncio.run(scan_storage.append_scan_items(db, user_id, job, uploads))

        try:
            with tempfile.TemporaryDirectory() as directory, \
                    patch.dict(os.environ, {"SCAN_UPLOAD_DIR": directory}), \
                    concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(append, range(4)))
            with SessionLocal() as db:
                positions = [row.position for row in db.query(ScanJobItem).filter(ScanJobItem.job_id == job_id)]
            self.assertEqual(sorted(positions), list(range(8)))
        finally:
            with SessionLocal() as db:
                db.query(ScanJobItem).filter(ScanJobItem.job_id == job_id).delete()
                db.query(ScanJob).filter(ScanJob.id == job_id).delete()
                db.query(User).filter(User.id == user_id).delete()
                db.commit()


if __name__ == "__main__":
    unittest.main()
