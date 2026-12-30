"""Opt-in PostgreSQL checks for step 5 ticks and concurrent ticking."""
import concurrent.futures
import datetime
import json
import os
import threading
import unittest
import uuid

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker

    from api.auth import get_current_user
    from api.sort_cards import router as sort_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
    )
    from services.binder_layout_schema import migrate_binder_layout_schema

    PG_DEPS = True
except ModuleNotFoundError:
    PG_DEPS = False

ENABLED = (
    PG_DEPS
    and os.getenv("BINDER_LAYOUTS_POSTGRES_TEST") == "1"
    and os.getenv("DATABASE_URL", "").startswith("postgresql")
)


@unittest.skipUnless(ENABLED, "requires an isolated PostgreSQL physical binder test database")
class SortStep5PostgresTests(unittest.TestCase):
    def setUp(self):
        self.schema = "sort_tick_test_" + uuid.uuid4().hex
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
        self.user = User(username="pg-tick-owner", hashed_password="x", is_active=True)
        self.db.add(self.user)
        self.db.flush()
        self.hold = Binder(
            name="Hold", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
        )
        self.box = Binder(
            name="Singles Box", user_id=self.user.id, binder_type="collection",
        )
        self.red = Binder(
            name="Red Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=8, layout_rows=3, layout_columns=4,
            page_sections={"1": "fire"},
        )
        self.db.add_all([self.hold, self.box, self.red])
        self.db.flush()
        self.db.add(UserSetting(
            user_id=self.user.id, key="sort_cards_setup",
            value=json.dumps({
                "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
                "variant": "Normal", "condition": "NM", "room": 4,
            }),
        ))
        self.db.commit()
        self.app = FastAPI()
        self.app.include_router(sort_router, prefix="/api/sort")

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

    def _make_job(self, card_id="pg-tick_en", name="PG Tick"):
        card = Card(
            id=card_id, tcg_card_id=card_id.rsplit("_", 1)[0], name=name,
            supertype="Pokémon", trainer_type=None, types=["Fire"], dex_ids=[],
            pokedex_entry_ids=None, suffix=None, stage=None, lang="en",
            is_custom=False, rarity="Rare",
        )
        self.db.add(card)
        self.db.flush()
        now = datetime.datetime.utcnow()
        job = ScanJob(
            user_id=self.user.id, status="done", binder_id=self.hold.id,
            created_at=now, updated_at=now,
            expires_at=now + datetime.timedelta(days=14),
        )
        self.db.add(job)
        self.db.flush()
        item = ScanJobItem(
            job_id=job.id, user_id=self.user.id, position=0, status="done",
            byte_size=100,
            matches=[{"id": card.id, "tcg_card_id": card.tcg_card_id, "name": name}],
            recognized={"_agreement": {"agrees": True, "cardId": card.id}},
            capture_defaults={"variant": "Normal", "condition": "NM"},
        )
        self.db.add(item)
        self.db.flush()
        collection = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=1,
            variant="Normal", condition="NM", lang="en",
        )
        self.db.add(collection)
        self.db.flush()
        allocation = BinderCard(
            binder_id=self.hold.id, card_id=card.id,
            collection_item_id=collection.id, required_quantity=1,
            added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
        )
        self.db.add(allocation)
        self.db.flush()
        item.resolved = True
        item.confirmed_card_id = card.id
        item.review_outcome = {
            "result": "added", "group": "autoApproved", "cardId": card.id,
            "name": name, "options": {},
            "undo": {
                "collection": {
                    "item_id": collection.id, "quantity": 1, "created": True,
                    "card_id": card.id, "variant": "Normal", "condition": "NM",
                    "lang": "en", "purchase_price": None, "printing_details": [],
                },
                "binder": {
                    "binder_id": self.hold.id, "binder_card_id": allocation.id,
                    "allocated": 1,
                },
            },
        }
        self.db.commit()
        return card, job, item

    def _snapshot(self):
        self.db.expire_all()
        return {
            "binder_cards": [
                (r.id, r.binder_id, r.card_id, r.collection_item_id,
                 r.required_quantity, r.required_variant, r.added_at)
                for r in self.db.query(BinderCard).order_by(BinderCard.id).all()
            ],
            "placements": [
                (p.id, p.binder_id, p.binder_card_id, p.page, p.slot)
                for p in self.db.query(BinderPlacement).order_by(BinderPlacement.id).all()
            ],
            "wishes": [
                (w.id, w.binder_id, w.page, w.slot, w.card_id, w.dex_id, w.rule)
                for w in self.db.query(BinderWish).order_by(BinderWish.id).all()
            ],
            "quantities": [
                (c.id, c.quantity)
                for c in self.db.query(CollectionItem).order_by(CollectionItem.id).all()
            ],
        }

    def test_pg_tick_and_untick_restore_exact_snapshot(self):
        card, job, item = self._make_job()
        begin = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(begin.status_code, 200, begin.text)
        planned = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(planned.status_code, 200, planned.text)
        view = planned.json()
        task = next(t for t in view["plan"]["tasks"] if t["kind"] == "put")
        before = self._snapshot()
        red_before = self.db.get(Binder, self.red.id).layout_revision
        ticked = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task["id"], "on": True, "rev": view["rev"]},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.db.expire_all()
        self.assertGreater(self.db.get(Binder, self.red.id).layout_revision, red_before)
        self.assertIsNone(self.db.get(Binder, self.red.id).layout_undo)
        unticked = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task["id"], "on": False, "rev": ticked.json()["rev"]},
        )
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.assertEqual(self._snapshot(), before)

    def test_pg_concurrent_same_task_tick_is_applied_once(self):
        card, job, item = self._make_job(card_id="pg-concurrent_en", name="PG Concurrent")
        begin = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(begin.status_code, 200, begin.text)
        planned = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(planned.status_code, 200, planned.text)
        view = planned.json()
        task = next(t for t in view["plan"]["tasks"] if t["kind"] == "put")
        barrier = threading.Barrier(2)

        def tick_once():
            client = TestClient(self.app)
            try:
                barrier.wait(timeout=10)
                response = client.post(
                    f"/api/sort/jobs/{job.id}/ticks",
                    json={"task_id": task["id"], "on": True, "rev": view["rev"]},
                )
                return response.status_code, response.json()
            finally:
                client.close()

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: tick_once(), range(2)))
        statuses = sorted(status for status, _body in results)
        self.assertEqual(statuses, [200, 409], results)
        self.db.expire_all()
        state = self.db.get(ScanJob, job.id).sort_state
        self.assertEqual(list(state["ticks"].keys()), [task["id"]])
        self.assertEqual(
            self.db.query(BinderCard)
            .filter(BinderCard.binder_id == self.hold.id, BinderCard.card_id == card.id)
            .count(),
            0,
        )
        red_rows = (
            self.db.query(BinderCard)
            .filter(BinderCard.binder_id == self.red.id, BinderCard.card_id == card.id)
            .all()
        )
        self.assertEqual([row.required_quantity for row in red_rows], [1])
        placement = (
            self.db.query(BinderPlacement)
            .filter(BinderPlacement.binder_id == self.red.id, BinderPlacement.binder_card_id == red_rows[0].id)
            .one()
        )
        self.assertEqual((placement.page, placement.slot), (1, task["to"]["slot"]))
        self.assertEqual(self.db.query(CollectionItem).one().quantity, 1)


if __name__ == "__main__":
    unittest.main()
