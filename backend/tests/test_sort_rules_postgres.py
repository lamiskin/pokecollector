"""Task 4 PostgreSQL checks: answer a holo, plan and tick/untick a special card."""
import datetime
import json
import os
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
class SortRulesPostgresTests(unittest.TestCase):
    def setUp(self):
        self.schema = "sort_rules_test_" + uuid.uuid4().hex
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
        self.user = User(username="pg-rules-owner", hashed_password="x", is_active=True)
        self.db.add(self.user)
        self.db.flush()
        self.hold = Binder(
            name="Hold", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
        )
        self.box = Binder(
            name="Singles Box", user_id=self.user.id, binder_type="collection",
        )
        self.special_protected = Binder(
            name="Special Protected", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            sort_protected=True, page_sections={"1": "special"},
        )
        self.db.add_all([self.hold, self.box, self.special_protected])
        self.db.flush()
        self.db.add(UserSetting(
            user_id=self.user.id, key="sort_cards_setup",
            value=json.dumps({
                "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
                "variant": "Normal", "condition": "NM", "room": 4,
                "special": {"enabled": True},
                "character": False,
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

    def _make_job(self):
        card = Card(
            id="pg-rules-holo_en", tcg_card_id="pg-rules-holo",
            name="PG Rules Holo", supertype="Pokémon", trainer_type=None,
            types=["Fire"], dex_ids=[], pokedex_entry_ids=None, suffix=None,
            stage=None, lang="en", is_custom=False, rarity="Rare",
            variants_normal=True, variants_holo=True,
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
            matches=[{
                "id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name,
            }],
            recognized={"_agreement": {"agrees": True, "cardId": card.id}},
            capture_defaults={"variant": "Holo", "condition": "NM"},
        )
        self.db.add(item)
        self.db.flush()
        collection = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=1,
            variant="Holo", condition="NM", lang="en",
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
            "name": card.name, "options": {},
            "undo": {
                "collection": {
                    "item_id": collection.id, "quantity": 1, "created": True,
                    "card_id": card.id, "variant": "Holo", "condition": "NM",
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

    def test_pg_special_answer_plan_tick_and_untick_restore_snapshot(self):
        card, job, item = self._make_job()
        begun = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(begun.status_code, 200, begun.text)
        view = begun.json()
        holo_questions = [q for q in view["questions"] if q["type"] == "holo"]
        self.assertEqual(len(holo_questions), 1)
        answered = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={
                "rev": view["rev"],
                "choices": {str(item.id): {"special": True}},
            },
        )
        self.assertEqual(answered.status_code, 200, answered.text)
        answered_view = answered.json()
        record = answered_view["verdicts"][str(item.id)]
        self.assertEqual((record["verdict"], record["question"]), ("new", None))
        self.assertEqual(record["section"], "special")
        planned = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = next(entry for entry in plan_view["plan"]["tasks"] if entry["kind"] == "put")
        self.assertEqual(task["section"], "special")
        self.assertEqual(task["to"]["binder_id"], self.special_protected.id)
        self.assertEqual(task["to"]["page"], 1)
        before = self._snapshot()
        ticked = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task["id"], "on": True, "rev": plan_view["rev"]},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        unticked = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task["id"], "on": False, "rev": ticked.json()["rev"]},
        )
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.assertEqual(self._snapshot(), before)

    def test_pg_ordered_section_places_in_dex_slot_and_ticks(self):
        ordered = Binder(
            name="Red Ordered", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={
                "1": "ordered", "2": "ordered",
                "_ordered": {"dex": [1, 151], "label": "Demo Run"},
            },
        )
        self.db.add(ordered)
        self.db.flush()
        card = Card(
            id="pg-ordered_en", tcg_card_id="pg-ordered",
            name="PG Ordered", supertype="Pokémon", trainer_type=None,
            types=["Fire"], dex_ids=[4], pokedex_entry_ids=None, suffix=None,
            stage=None, lang="en", is_custom=False, rarity="Common",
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
            matches=[{
                "id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name,
            }],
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
        )
        self.db.add(allocation)
        self.db.flush()
        item.resolved = True
        item.confirmed_card_id = card.id
        item.review_outcome = {
            "result": "added", "group": "autoApproved", "cardId": card.id,
            "name": card.name, "options": {},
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
        begun = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(begun.status_code, 200, begun.text)
        view = begun.json()
        record = view["verdicts"][str(item.id)]
        self.assertEqual(record["verdict"], "new")
        self.assertEqual(record["ordered"]["label"], "Demo Run")
        self.assertEqual(
            (record["place"]["binder_id"], record["place"]["page"], record["place"]["slot"]),
            (ordered.id, 1, 4),
        )
        planned = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertEqual(len(tasks), 1)
        task = tasks[0]
        self.assertEqual(task["section"], "ordered")
        self.assertEqual(task["ordered"]["label"], "Demo Run")
        self.assertEqual(
            (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"]),
            (ordered.id, 1, 4),
        )
        ticked = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task["id"], "on": True, "rev": planned.json()["rev"]},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.db.expire_all()
        pocket = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == ordered.id,
            BinderPlacement.page == 1,
            BinderPlacement.slot == 4,
        ).one()
        placed_row = self.db.get(BinderCard, pocket.binder_card_id)
        self.assertEqual(placed_row.collection_item_id, collection.id)


if __name__ == "__main__":
    unittest.main()
