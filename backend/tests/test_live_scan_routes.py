"""Live scan's own switch and routes (2026-12-04).

The routes are served under /api/live-scan. LIVE_SCAN_ENABLED turns them on.
Disabled, every route is a 404 before authentication.
"""

import os
import types
import unittest
from unittest.mock import patch

try:
    from fastapi.testclient import TestClient

    import main
    from api.auth import get_current_user
    from api.live_scan_common import live_scan_enabled

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "API dependencies are not installed")
class LiveScanRouteTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)
        main.app.dependency_overrides[get_current_user] = lambda: types.SimpleNamespace(id=5, username="live", role="trainer")
        self.env = patch.dict(os.environ, {"LIVE_SCAN_ENABLED": ""})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        main.app.dependency_overrides.pop(get_current_user, None)
        self.client.close()

    def status(self, prefix):
        return self.client.get(f"{prefix}/status").status_code

    def test_off_by_default(self):
        self.assertFalse(live_scan_enabled())
        self.assertEqual(self.status("/api/live-scan"), 404)

    def test_live_scan_enabled_turns_it_on(self):
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": "true"}):
            self.assertEqual(self.status("/api/live-scan"), 200)

    def test_every_route_is_under_live_scan(self):
        # The OpenAPI paths, not ``app.routes``: since FastAPI 0.16x an included
        # router appears there as one ``_IncludedRouter`` without a path.
        paths = set(main.app.openapi()["paths"])
        for tail in ("status", "identify", "preview-crop", "owned", "card-facts", "queue-cards", "witness", "proposals/{stem}/crop"):
            self.assertIn(f"/api/live-scan/{tail}", paths)


if __name__ == "__main__":
    unittest.main()
