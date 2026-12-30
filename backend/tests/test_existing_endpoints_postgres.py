"""PostgreSQL coverage for existing GET endpoints with JSON sort columns populated.

Runs with sorting off and with non-null ``scan_jobs.sort_state`` and
``binders.page_sections`` so any whole-row DISTINCT / GROUP BY / UNION over
those JSON columns fails loudly.
"""
import datetime
import os
import tempfile
import unittest
import uuid
from unittest.mock import patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker

    from api import backup as backup_api
    from api.auth import get_current_user
    from api.binders import router as binders_router
    from api.cards import router as cards_router
    from api.collection import router as collection_router
    from api.decks import router as decks_router
    from api.public import router as public_router
    from api.scan_jobs import router as scan_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        ScanJob, ScanJobItem, Setting, User,
    )
    from services.binder_layout_schema import migrate_binder_layout_schema

    PG_DEPS = True
except ModuleNotFoundError:
    PG_DEPS = False

ENABLED = (
    PG_DEPS
    and os.getenv("BINDER_LAYOUTS_POSTGRES_TEST") == "1"
    and os.getenv("DATABASE_URL", "").startswith(("postgresql://", "postgres://"))
)


@unittest.skipUnless(ENABLED, "requires an isolated PostgreSQL test database")
class ExistingEndpointsPostgresTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.env = patch.dict(
            os.environ,
            {
                "SCAN_UPLOAD_DIR": self.temp_dir.name,
                "SCAN_STRAIGHTEN": "off",
                "SCAN_TRACE_DIR": "",
                "SCAN_CORPUS_DIR": "",
            },
        )
        self.env.start()
        self.schema = "existing_endpoints_test_" + uuid.uuid4().hex
        self.admin_engine = create_engine(os.environ["DATABASE_URL"])
        with self.admin_engine.begin() as conn:
            conn.execute(text(f'CREATE SCHEMA "{self.schema}"'))
        self.engine = create_engine(
            os.environ["DATABASE_URL"],
            connect_args={"options": f"-csearch_path={self.schema}"},
        )
        Base.metadata.create_all(self.engine)
        migrate_binder_layout_schema(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()

        self.user = User(
            username="existing-owner",
            hashed_password="x",
            is_active=True,
            role="admin",
            public_handle="existing-owner",
            is_profile_public=True,
            public_show_values=False,
        )
        self.db.add(self.user)
        self.db.flush()
        self.db.add_all([
            Setting(key="public_profiles_enabled", value="true"),
            Setting(key="sort_cards_enabled", value="false"),
        ])
        self.card = Card(
            id="existing-card_en",
            tcg_card_id="existing-card",
            name="Placeholder Card",
            supertype="Pokémon",
            trainer_type=None,
            types=["Fire"],
            dex_ids=[4],
            pokedex_entry_ids=None,
            suffix=None,
            stage=None,
            lang="en",
            is_custom=False,
            rarity="Rare",
            set_id="placeholder-set",
            number="1",
        )
        self.db.add(self.card)
        self.db.flush()
        self.binder = Binder(
            name="Existing Binder",
            user_id=self.user.id,
            binder_type="collection",
            layout_pages=4,
            layout_rows=3,
            layout_columns=4,
            page_sections={"1": "fire", "2": "grass"},
            sort_protected=True,
            is_public=True,
            show_wishes=True,
            color="#EE1515",
            created_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
        )
        self.deck = Binder(
            name="Existing Deck",
            user_id=self.user.id,
            binder_type="deck",
            format="Casual",
            target_size=60,
            is_public=True,
            color="#3b82f6",
            created_at=datetime.datetime(2026, 12, 1, 8, 1, 0),
        )
        self.db.add_all([self.binder, self.deck])
        self.db.flush()
        self.item = CollectionItem(
            user_id=self.user.id,
            card_id=self.card.id,
            quantity=1,
            variant="Normal",
            condition="NM",
            lang="en",
        )
        self.db.add(self.item)
        self.db.flush()
        self.binder_card = BinderCard(
            binder_id=self.binder.id,
            card_id=self.card.id,
            collection_item_id=self.item.id,
            required_quantity=1,
            added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
        )
        self.db.add(self.binder_card)
        self.db.flush()
        self.db.add_all([
            BinderPlacement(
                id=str(uuid.uuid4()),
                binder_id=self.binder.id,
                binder_card_id=self.binder_card.id,
                page=1,
                slot=1,
            ),
            BinderWish(
                id=str(uuid.uuid4()),
                binder_id=self.binder.id,
                page=2,
                slot=1,
                dex_id=1,
                rule="normal",
            ),
        ])

        now = datetime.datetime.utcnow()
        self.open_job = ScanJob(
            user_id=self.user.id,
            status="done",
            binder_id=self.binder.id,
            created_at=now,
            updated_at=now,
            expires_at=now + datetime.timedelta(days=14),
            sort_state={"v": 1, "status": "open", "rev": 2, "choices": {}, "plan": {"tasks": []}, "ticks": {}},
        )
        self.reviewed_job = ScanJob(
            user_id=self.user.id,
            status="done",
            binder_id=self.binder.id,
            created_at=now - datetime.timedelta(hours=1),
            updated_at=now - datetime.timedelta(hours=1),
            reviewed_at=now - datetime.timedelta(hours=1),
            expires_at=now + datetime.timedelta(days=14),
            sort_state={"v": 1, "status": "closed", "rev": 3, "choices": {}, "plan": {"tasks": []}, "ticks": {}},
        )
        self.db.add_all([self.open_job, self.reviewed_job])
        self.db.flush()
        self.open_item = ScanJobItem(
            job_id=self.open_job.id,
            user_id=self.user.id,
            position=0,
            image_path=None,
            byte_size=0,
            status="done",
            resolved=False,
            matches=[{"id": self.card.id, "tcg_card_id": self.card.tcg_card_id, "name": self.card.name}],
            recognized={"_agreement": {"agrees": True, "cardId": self.card.id}},
            capture_defaults={"variant": "Normal", "condition": "NM"},
        )
        self.open_item_second = ScanJobItem(
            job_id=self.open_job.id,
            user_id=self.user.id,
            position=1,
            image_path=None,
            byte_size=0,
            status="done",
            resolved=False,
            matches=[{"id": self.card.id, "tcg_card_id": self.card.tcg_card_id, "name": self.card.name}],
            recognized={"_agreement": {"agrees": True, "cardId": self.card.id}},
            capture_defaults={"variant": "Normal", "condition": "NM"},
        )
        self.reviewed_item = ScanJobItem(
            job_id=self.reviewed_job.id,
            user_id=self.user.id,
            position=0,
            image_path=None,
            byte_size=0,
            status="done",
            resolved=True,
            matches=[{"id": self.card.id, "tcg_card_id": self.card.tcg_card_id, "name": self.card.name}],
            recognized={"_agreement": {"agrees": True, "cardId": self.card.id}},
            capture_defaults={"variant": "Normal", "condition": "NM"},
            confirmed_card_id=self.card.id,
            review_outcome={
                "result": "added", "group": "autoApproved",
                "cardId": self.card.id, "name": self.card.name, "options": {},
            },
        )
        self.db.add_all([self.open_item, self.open_item_second, self.reviewed_item])
        self.db.commit()

        self.app = FastAPI()
        self.app.include_router(cards_router, prefix="/api/cards")
        self.app.include_router(scan_router, prefix="/api/cards")
        self.app.include_router(binders_router, prefix="/api/binders")
        self.app.include_router(collection_router, prefix="/api/collection")
        self.app.include_router(public_router, prefix="/api/public")
        self.app.include_router(decks_router, prefix="/api/decks")
        self.app.include_router(backup_api.router, prefix="/api/backup")

        def session():
            db = self.Session()
            try:
                yield db
            finally:
                db.close()

        self.app.dependency_overrides[get_db] = session
        self.app.dependency_overrides[get_current_user] = lambda: self.user
        self.client = TestClient(self.app)

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()
        with self.admin_engine.begin() as conn:
            conn.execute(text(f'DROP SCHEMA "{self.schema}" CASCADE'))
        self.admin_engine.dispose()
        self.env.stop()
        self.temp_dir.cleanup()

    def _get(self, path, params=None):
        response = self.client.get(path, params=params)
        self.assertEqual(
            response.status_code,
            200,
            f"GET {path} {params or ''} -> {response.status_code}: {response.text[:800]}",
        )
        return response

    def test_existing_get_endpoints_with_json_sort_columns(self):
        # Scan lists/detail with non-null scan_jobs.sort_state.
        open_jobs = self._get("/api/cards/recognize/jobs").json()["jobs"]
        self.assertEqual([job["id"] for job in open_jobs], [self.open_job.id])
        reviewed_jobs = self._get(
            "/api/cards/recognize/jobs", params={"reviewed": True},
        ).json()["jobs"]
        self.assertEqual([job["id"] for job in reviewed_jobs], [self.reviewed_job.id])
        self._get(f"/api/cards/recognize/jobs/{self.open_job.id}")
        self._get(f"/api/cards/recognize/jobs/{self.reviewed_job.id}")

        # Binder and layout reads with non-null binders.page_sections.
        binders = self._get("/api/binders/").json()
        self.assertIn(self.binder.id, [binder["id"] for binder in binders])
        self._get(f"/api/binders/{self.binder.id}/cards")
        self._get(f"/api/binders/{self.binder.id}/layout")
        self._get(f"/api/binders/{self.binder.id}/optimize-prints")
        self._get(f"/api/binders/{self.binder.id}/export-csv")
        self._get(
            f"/api/binders/{self.binder.id}/entries/{self.binder_card.id}/equivalent-prints"
        )

        # Collection, card ownership detail/locations/defaults.
        self._get("/api/collection/")
        self._get("/api/collection/unfiled-summary")
        self._get("/api/collection/by-species")
        card_detail = self._get(f"/api/cards/{self.card.id}").json()
        self.assertEqual(card_detail["id"], self.card.id)
        self._get(f"/api/cards/{self.card.id}/locations")
        self._get(f"/api/cards/{self.card.id}/collection-defaults")

        # Public Binder/Scan-adjacent reads.
        self._get("/api/public/profiles")
        self._get("/api/public/profiles/existing-owner")
        self._get(f"/api/public/profiles/existing-owner/binders/{self.binder.id}")
        self._get(f"/api/public/profiles/existing-owner/binders/{self.binder.id}/layout")
        self._get(f"/api/public/profiles/existing-owner/cards/{self.card.id}/locations")

        # Deck routes read Binder rows too.
        self._get("/api/decks/")
        self._get(f"/api/decks/{self.deck.id}")

        # Backup export uses pg_dump over the database; give it a writable dir
        # and point pg_dump at this test's schema so it dumps the real tables.
        with patch.object(backup_api, "BACKUP_DIR", self.temp_dir.name), patch.dict(
            os.environ, {"PGOPTIONS": f"-csearch_path={self.schema}"},
        ):
            backup = self.client.get("/api/backup/download", params={"include": "full"})
        self.assertEqual(backup.status_code, 200, backup.text[:800])
        self.assertIn("PostgreSQL database dump", backup.text)
        self.assertIn("scan_jobs", backup.text)
        self.assertIn("page_sections", backup.text)


if __name__ == "__main__":
    unittest.main()
