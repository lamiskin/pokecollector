import subprocess
import tempfile
import unittest
from unittest.mock import Mock, patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.auth import get_current_user
    from api.backup import router as backup_router
    from api.cards import router as cards_router
    from api.collection import bulk_add_to_collection
    from database import get_db
    from schemas import BulkCollectionAddRequest
    from services import scheduler

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False

LEAK = "relation private_table does not exist"


@unittest.skipUnless(DEPS_AVAILABLE, "Backend dependencies are not installed")
class ServerErrorTextTests(unittest.TestCase):
    def setUp(self):
        db = Mock()
        db.query.side_effect = RuntimeError(LEAK)
        app = FastAPI()
        app.include_router(cards_router, prefix="/api/cards")
        app.include_router(backup_router, prefix="/api/backup")
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_user] = lambda: Mock(id=1, role="admin")
        self.client = TestClient(app, raise_server_exceptions=False)

    def assert_logged_not_returned(self, logger, send):
        with self.assertLogs(logger, "ERROR") as logs:
            response = send()
        self.assertEqual(response.status_code, 500, response.text)
        self.assertIn("See the server log", response.json()["detail"])
        self.assertNotIn("private_table", response.text)
        self.assertIn(LEAK, "\n".join(logs.output))

    def test_card_search(self):
        self.assert_logged_not_returned("api.cards", lambda: self.client.get("/api/cards/search?name=mew&lang=en"))

    def test_restore(self):
        failed = subprocess.CompletedProcess([], 3, "", f"psql: ERROR:  {LEAK}\nCONTEXT: COPY users, line 1: private row")
        with tempfile.TemporaryDirectory() as folder, \
                patch("api.backup.BACKUP_DIR", folder), \
                patch.dict("os.environ", {"DATABASE_URL": "postgresql://u:p@db/t"}), \
                patch("api.backup.subprocess.run", return_value=failed):
            self.assert_logged_not_returned("api.backup", lambda: self.client.post(
                "/api/backup/restore", files={"file": ("b.sql", b"SELECT 1;", "application/sql")},
            ))

    def test_bulk_add(self):
        user, db = Mock(id=1), Mock()
        request = BulkCollectionAddRequest(items=[{"card_id": "a_en", "quantity": 1, "lang": "en"}])
        with patch("api.collection._upsert_collection_item", side_effect=RuntimeError(LEAK)), \
                patch("api.collection._schedule_card_artwork_warm"), \
                self.assertLogs("api.collection", "ERROR") as logs:
            result = bulk_add_to_collection(request, current_user=user, db=db)
        self.assertEqual((result.failed, result.errors), (1, ["a_en: Could not be added. See the server log."]))
        self.assertIn(LEAK, "\n".join(logs.output))

    def test_scheduled_sync_logs(self):
        for job, target, log_name in [
            (scheduler.run_jp_price_sync, "services.suruga_ya_pricing.sync_jp_prices_for_collection", "ERROR"),
            (scheduler.run_cv_catalog_update_job, "services.cv_catalog.update_catalogues", "WARNING"),
        ]:
            with self.subTest(job=job.__name__):
                db = Mock()
                with patch("database.SessionLocal", return_value=db), \
                        patch("services.cv_catalog.library_installed", return_value=True), \
                        patch(target, side_effect=RuntimeError(LEAK)), \
                        self.assertLogs("services.scheduler", log_name) as logs:
                    job()
                row = db.add.call_args.args[0]
                self.assertEqual(row.status, "error")
                self.assertIn("See the server log", row.error_message)
                self.assertNotIn("private_table", row.error_message)
                self.assertIn(LEAK, "\n".join(logs.output))


if __name__ == "__main__":
    unittest.main()
