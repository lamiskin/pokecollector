"""Live scan's setup, kept per user (api/live_scan.py ``/setup``).

A session started on the phone is reviewed on the desktop with the same
set-aside rules, so the setup sheet's answers live on the server. SQLite in
memory; nothing touches the network or the Dev database.
"""

import json
import os
import types
import unittest
from unittest.mock import patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api import live_scan, settings
    from api.auth import get_current_user
    from database import Base, get_db
    from models import UserSetting

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


SETUP = {
    "binderId": "4",
    "lang": "en",
    "owned": {"levels": ["species", "exact"], "scope": "lists", "binderIds": ["4", 9, "4"]},
    "setAside": {"minValue": 20, "artists": ["Mitsuhiro  Arita", "mitsuhiro arita", "Ken Sugimori"]},
    "duplicates": "species",
}


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class LiveScanSetupRouteTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self.user = types.SimpleNamespace(id=7)

        def session():
            db = self.Session()
            try:
                yield db
            finally:
                db.close()

        app = FastAPI()
        app.include_router(live_scan.router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: self.user
        app.dependency_overrides[get_db] = session
        self.client = TestClient(app)
        self.env = patch.dict(os.environ, {"LIVE_SCAN_ENABLED": "true"})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.engine.dispose()

    def test_nothing_saved_reads_as_null(self):
        response = self.client.get("/api/live-scan/setup")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"setup": None})
        self.assertEqual(response.headers["cache-control"], "no-store")

    def test_saved_setup_is_normalised_and_read_back(self):
        saved = self.client.put("/api/live-scan/setup", json={"setup": SETUP}).json()["setup"]
        expected = {
            "binderId": "4",
            "lang": "en",
            "owned": {"levels": ["exact", "species"], "scope": "lists", "binderIds": ["4", "9"]},
            "setAside": {"minValue": 20, "artists": ["Mitsuhiro Arita", "Ken Sugimori"]},
            "duplicates": "species",
        }
        self.assertEqual(saved, expected)
        self.assertEqual(self.client.get("/api/live-scan/setup").json(), {"setup": expected})

    def test_saving_again_replaces_the_setup(self):
        self.client.put("/api/live-scan/setup", json={"setup": SETUP})
        self.client.put("/api/live-scan/setup", json={"setup": {"lang": "ja"}})
        setup = self.client.get("/api/live-scan/setup").json()["setup"]
        self.assertEqual(setup["lang"], "ja")
        self.assertEqual(setup["setAside"], {"minValue": None, "artists": []})
        self.assertEqual(setup["duplicates"], "exact")
        with self.Session() as db:
            self.assertEqual(db.query(UserSetting).filter(UserSetting.key == "live_scan_setup").count(), 1)

    def test_each_collector_has_their_own(self):
        self.client.put("/api/live-scan/setup", json={"setup": SETUP})
        self.user = types.SimpleNamespace(id=8)
        self.assertEqual(self.client.get("/api/live-scan/setup").json(), {"setup": None})

    def test_unknown_or_unbounded_values_fall_back_to_off(self):
        bad = {
            "binderId": "-3", "lang": "fr", "extra": "x",
            "owned": {"levels": ["exact", "everything"], "scope": "galaxy", "binderIds": [True, "x", 0]},
            "setAside": {"minValue": -5, "artists": ["", "a" * 101, 7] + [f"Artist {n}" for n in range(30)]},
        }
        setup = self.client.put("/api/live-scan/setup", json={"setup": bad}).json()["setup"]
        self.assertEqual(setup["binderId"], "")
        self.assertEqual(setup["lang"], "en")
        self.assertEqual(setup["duplicates"], "exact")
        self.assertEqual(setup["owned"], {"levels": ["exact"], "scope": "collection", "binderIds": []})
        self.assertIsNone(setup["setAside"]["minValue"])
        self.assertEqual(len(setup["setAside"]["artists"]), 20)
        self.assertNotIn("extra", setup)
        for value in (True, "20", float("inf"), 1e9):
            self.assertIsNone(live_scan.normalize_live_scan_setup({"setAside": {"minValue": value}})["setAside"]["minValue"])

    def test_duplicate_level_defaults_and_keeps_each_known_value(self):
        self.assertEqual(live_scan.normalize_live_scan_setup({})["duplicates"], "exact")
        for level in ("off", "exact", "reprint", "species"):
            saved = self.client.put("/api/live-scan/setup", json={"setup": {"duplicates": level}}).json()["setup"]
            self.assertEqual(saved["duplicates"], level)
            self.assertEqual(self.client.get("/api/live-scan/setup").json()["setup"]["duplicates"], level)
        for junk in (None, "exact-ish", "", 7, True, ["species"], {"level": "species"}):
            self.assertEqual(live_scan.normalize_live_scan_setup({"duplicates": junk})["duplicates"], "exact")

    def test_a_corrupt_stored_value_reads_as_null(self):
        with self.Session() as db:
            db.add(UserSetting(user_id=7, key="live_scan_setup", value="{not json"))
            db.commit()
        self.assertEqual(self.client.get("/api/live-scan/setup").json(), {"setup": None})

    def test_behind_the_live_scan_switch(self):
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": "false"}):
            self.assertEqual(self.client.get("/api/live-scan/setup").status_code, 404)


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class GenericSettingsLeaveTheSetupAloneTests(unittest.TestCase):
    def test_the_generic_settings_routes_refuse_and_hide_it(self):
        with self.assertRaises(Exception) as raised:
            settings._refuse_dedicated_setting("live_scan_setup")
        self.assertEqual(getattr(raised.exception, "status_code", None), 409)
        engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(engine)
        with sessionmaker(bind=engine)() as db:
            db.add(UserSetting(user_id=7, key="live_scan_setup", value=json.dumps({"lang": "en"})))
            db.commit()
            self.assertNotIn("live_scan_setup", settings._get_user_settings(db, 7))
        engine.dispose()


if __name__ == "__main__":
    unittest.main()
