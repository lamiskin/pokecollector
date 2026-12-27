import subprocess
import unittest
from unittest.mock import Mock, patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from api.auth import get_current_user
    from api.backup import router as backup_router
    from api.cards import router as cards_router
    from database import get_db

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
        with patch.dict("os.environ", {"DATABASE_URL": "postgresql://u:p@db/t"}), \
                patch("api.backup.subprocess.run", return_value=failed):
            self.assert_logged_not_returned("api.backup", lambda: self.client.post(
                "/api/backup/restore", files={"file": ("b.sql", b"SELECT 1;", "application/sql")},
            ))


if __name__ == "__main__":
    unittest.main()
