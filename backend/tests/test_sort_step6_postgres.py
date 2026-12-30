"""Opt-in PostgreSQL end-to-end sort flow through real HTTP endpoints."""
import datetime
import json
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

    from api.auth import get_current_user
    from api.scan_jobs import router as scan_router
    from api.sort_cards import router as sort_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, Card, CollectionItem,
        ScanJob, ScanJobItem, User,
    )
    import services.sort_moves as sort_moves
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
class SortStep6PostgresFlowTests(unittest.TestCase):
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
        self.schema = "sort_flow_test_" + uuid.uuid4().hex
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
        self.user = User(username="pg-flow-owner", hashed_password="x", is_active=True)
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
            layout_pages=4, layout_rows=3, layout_columns=4,
        )
        self.extra = Binder(
            name="Extra Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=2, layout_rows=3, layout_columns=4,
        )
        self.db.add_all([self.hold, self.box, self.red, self.extra])
        self.db.commit()
        self.app = FastAPI()
        self.app.include_router(sort_router, prefix="/api/sort")
        self.app.include_router(scan_router, prefix="/api/cards")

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

    def _card(self, card_id, name, **overrides):
        fields = {
            "id": card_id,
            "tcg_card_id": card_id.rsplit("_", 1)[0],
            "name": name,
            "supertype": "Pokémon",
            "trainer_type": None,
            "types": ["Fire"],
            "dex_ids": [],
            "pokedex_entry_ids": None,
            "suffix": None,
            "stage": None,
            "lang": "en",
            "is_custom": False,
            "rarity": "Rare",
        }
        fields.update(overrides)
        card = Card(**fields)
        self.db.add(card)
        self.db.flush()
        return card

    def _place_owned(self, card, binder, slots=(), page=1, quantity=None,
                     variant="Normal", condition="NM"):
        if quantity is None:
            quantity = max(len(slots), 1)
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=quantity,
            variant=variant, condition=condition, lang=card.lang,
        )
        self.db.add(item)
        self.db.flush()
        entry = BinderCard(
            binder_id=binder.id, card_id=card.id, collection_item_id=item.id,
            required_quantity=quantity,
            added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
        )
        self.db.add(entry)
        self.db.flush()
        for index, slot in enumerate(slots):
            self.db.add(BinderPlacement(
                id=str(uuid.uuid4()), binder_id=binder.id,
                binder_card_id=entry.id, page=page, slot=slot,
            ))
        self.db.commit()
        return item, entry

    def _scan_job(self, cards, captures):
        now = datetime.datetime.utcnow()
        job = ScanJob(
            user_id=self.user.id, status="done", binder_id=self.hold.id,
            created_at=now, updated_at=now,
            expires_at=now + datetime.timedelta(days=14),
        )
        self.db.add(job)
        self.db.flush()
        items = []
        for position, (card, capture) in enumerate(zip(cards, captures)):
            item = ScanJobItem(
                job_id=job.id, user_id=self.user.id, position=position,
                status="done", byte_size=100,
                matches=[{"id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name}],
                recognized={"_agreement": {"agrees": True, "cardId": card.id}},
                capture_defaults=capture,
            )
            self.db.add(item)
            items.append(item)
        self.db.commit()
        return job, items

    def _file(self, item):
        with patch("services.scan_trace.record_ground_truth", return_value=1):
            response = self.client.post(
                f"/api/cards/recognize/jobs/{item.job_id}/items/{item.id}/resolve-and-add",
                json={
                    "confirmed_card_id": item.matches[0]["tcg_card_id"],
                    "card_id": item.matches[0]["id"],
                    "quantity": 1,
                    "condition": item.capture_defaults.get("condition", "NM"),
                    "variant": item.capture_defaults.get("variant", "Normal"),
                    "printing_details": [],
                    "lang": "en",
                    "binder_id": self.hold.id,
                    "review_group": "autoApproved",
                },
            )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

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
            "quantities": [
                (c.id, c.quantity)
                for c in self.db.query(CollectionItem).order_by(CollectionItem.id).all()
            ],
        }

    def _prepare(self, cards, captures, mark_pages=None):
        setup = self.client.put("/api/sort/setup", json={
            "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
            "variant": "Normal", "condition": "NM", "room": 4,
        })
        self.assertEqual(setup.status_code, 200, setup.text)
        marked = self.client.patch(
            f"/api/sort/binders/{self.red.id}",
            json={"pages": mark_pages or {"2": "fire"}},
        )
        self.assertEqual(marked.status_code, 200, marked.text)
        protected = self.client.patch(
            f"/api/sort/binders/{self.extra.id}", json={"protected": True},
        )
        self.assertEqual(protected.status_code, 200, protected.text)
        unprotected = self.client.patch(
            f"/api/sort/binders/{self.extra.id}", json={"protected": False},
        )
        self.assertEqual(unprotected.status_code, 200, unprotected.text)
        job, items = self._scan_job(cards, captures)
        for item in items:
            self._file(item)
        begin = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(begin.status_code, 200, begin.text)
        return job, items, begin.json()

    def test_pg_full_sort_flow_through_http(self):
        old = self._card("flow-old_en", "Flow Card", rarity="Common")
        new = self._card("flow-new_en", "Flow Card", rarity="Rare")
        standalone = self._card("flow-leaf_en", "Flow Leaf", types=["Fire"])
        self._place_owned(old, self.red, slots=(2,), page=2)
        job, items, view = self._prepare(
            [new, standalone],
            [{"variant": "Holo", "condition": "HP"}, {"variant": "Normal", "condition": "NM"}],
        )
        got = self.client.get(f"/api/sort/jobs/{job.id}")
        self.assertEqual(got.status_code, 200, got.text)
        view = got.json()
        compare = next(q for q in view["questions"] if q["type"] == "compare")
        answered = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {str(compare["item_id"]): {"decision": "swap"}}},
        )
        self.assertEqual(answered.status_code, 200, answered.text)
        view = answered.json()
        self.assertFalse([q for q in view["questions"] if q["type"] == "compare"])
        planned = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(planned.status_code, 200, planned.text)
        view = planned.json()
        kinds = {task["kind"] for task in view["plan"]["tasks"]}
        self.assertEqual(kinds, {"swap", "put"})
        put_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        replanned = self.client.post(
            f"/api/sort/jobs/{job.id}/plan", json={"unit_key": put_task["unit_key"]},
        )
        self.assertEqual(replanned.status_code, 200, replanned.text)
        view = replanned.json()
        swap_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "swap")
        before = self._snapshot()
        ticked = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": swap_task["id"], "on": True, "rev": view["rev"]},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.assertNotEqual(self._snapshot(), before)
        unticked = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": swap_task["id"], "on": False, "rev": ticked.json()["rev"]},
        )
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.assertEqual(self._snapshot(), before)
        closed = self.client.post(f"/api/sort/jobs/{job.id}/close")
        self.assertEqual(closed.status_code, 200, closed.text)
        self.assertEqual(closed.json()["status"], "closed")
        refused = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": swap_task["id"], "on": True, "rev": closed.json()["rev"]},
        )
        self.assertEqual(refused.status_code, 409, refused.text)

    def test_pg_swap_failure_between_halves_rolls_back_both_binders(self):
        old = self._card("pg-swap-old_en", "PG Swap", rarity="Common")
        new = self._card("pg-swap-new_en", "PG Swap", rarity="Rare")
        self._place_owned(old, self.red, slots=(2,), page=2)
        job, items, view = self._prepare(
            [new], [{"variant": "Holo", "condition": "NM"}],
        )
        put = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {str(items[0].id): {"decision": "swap"}}},
        )
        self.assertEqual(put.status_code, 200, put.text)
        view = put.json()
        planned = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(planned.status_code, 200, planned.text)
        view = planned.json()
        swap_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "swap")
        before = self._snapshot()
        calls = {"count": 0}
        original = sort_moves.move_one_copy

        def fail_second(db, item_id, from_location, to_location):
            calls["count"] += 1
            if calls["count"] == 2:
                raise sort_moves.SortMoveError(
                    "injected_failure", "Injected failure between swap halves.",
                )
            return original(db, item_id, from_location, to_location)

        with patch("services.sort_moves.move_one_copy", side_effect=fail_second):
            failed = self.client.post(
                f"/api/sort/jobs/{job.id}/ticks",
                json={"task_id": swap_task["id"], "on": True, "rev": view["rev"]},
            )
        self.assertEqual(failed.status_code, 409, failed.text)
        self.assertEqual(failed.json()["detail"]["code"], "injected_failure")
        self.assertEqual(self._snapshot(), before)
        # Control: without the injected failure the same swap succeeds atomically.
        succeeded = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": swap_task["id"], "on": True, "rev": view["rev"]},
        )
        self.assertEqual(succeeded.status_code, 200, succeeded.text)
        self.assertEqual(len(succeeded.json()["ticks"][swap_task["id"]]["moves"]), 2)


if __name__ == "__main__":
    unittest.main()
