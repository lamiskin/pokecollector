"""Task 6 PostgreSQL checks: concurrent organise tick and rollback after move."""
import concurrent.futures
import datetime
import json
import os
import threading
import unittest
import uuid
from unittest.mock import patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker

    from api.auth import get_current_user
    from api.sort_organise import router as organise_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        User, UserSetting,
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
class SortOrganisePostgresTests(unittest.TestCase):
    def setUp(self):
        self.schema = "sort_org_test_" + uuid.uuid4().hex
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
        self.user = User(username="pg-org-owner", hashed_password="x", is_active=True)
        self.db.add(self.user)
        self.db.flush()
        self.hold = Binder(
            name="Start Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
        )
        self.box = Binder(
            name="Singles Box", user_id=self.user.id, binder_type="collection",
        )
        self.red = Binder(
            name="Red Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=8, layout_rows=3, layout_columns=4, page_sections={},
        )
        self.black = Binder(
            name="Black Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=8, layout_rows=3, layout_columns=4,
            page_sections={"1": "fire", "2": "lightning", "3": "darkness"},
        )
        self.db.add_all([self.hold, self.box, self.red, self.black])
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
        self.app.include_router(organise_router, prefix="/api/sort/organise")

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

    def _make_card(
        self, card_id="pg-org-card_en", name="PG Organise Card", *,
        types=None, dex_ids=None, binder=None, page=1, slot=1,
        supertype="Pokémon", trainer_type=None,
    ):
        binder = binder or self.red
        card_types = types if types is not None else (
            ["Fire"] if supertype == "Pokémon" else None
        )
        card = Card(
            id=card_id, tcg_card_id=card_id.rsplit("_", 1)[0], name=name,
            supertype=supertype, trainer_type=trainer_type,
            types=card_types,
            dex_ids=dex_ids if dex_ids is not None else [],
            pokedex_entry_ids=None, suffix=None, stage=None, lang="en",
            is_custom=False, rarity="Common",
        )
        self.db.add(card)
        self.db.flush()
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=1,
            variant="Normal", condition="NM", lang="en",
        )
        self.db.add(item)
        self.db.flush()
        entry = BinderCard(
            binder_id=binder.id, card_id=card.id,
            collection_item_id=item.id, required_quantity=1,
            added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
        )
        self.db.add(entry)
        self.db.flush()
        self.db.add(BinderPlacement(
            id=str(uuid.uuid4()), binder_id=binder.id,
            binder_card_id=entry.id, page=page, slot=slot,
        ))
        self.db.commit()
        return card, item

    def _snapshot(self):
        self.db.expire_all()
        return {
            "binder_cards": sorted(
                (r.id, r.binder_id, r.card_id, r.collection_item_id,
                 r.required_quantity, r.required_variant, r.added_at)
                for r in self.db.query(BinderCard).order_by(BinderCard.id).all()
            ),
            "placements": sorted(
                (p.id, p.binder_id, p.binder_card_id, p.page, p.slot)
                for p in self.db.query(BinderPlacement).order_by(BinderPlacement.id).all()
            ),
            "wishes": sorted(
                (w.id, w.binder_id, w.page, w.slot, w.card_id, w.dex_id, w.rule)
                for w in self.db.query(BinderWish).order_by(BinderWish.id).all()
            ),
            "quantities": sorted(
                (c.id, c.quantity)
                for c in self.db.query(CollectionItem).order_by(CollectionItem.id).all()
            ),
        }

    def _start_list(self):
        card, item = self._make_card()
        response = self.client.post(
            "/api/sort/organise/start",
            json={
                "binder_ids": [self.red.id],
                "sections": ["fire"],
                "special_copy_ids": [],
                "answers": {},
                "add_wishes": True,
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        view = response.json()
        task = next(
            entry for entry in view["tasks"]
            if entry["to"]["kind"] == "pocket" and entry["card_id"] == card.id
        )
        return card, item, view, task

    def test_pg_concurrent_same_task_tick_is_applied_once(self):
        card, item, view, task = self._start_list()
        barrier = threading.Barrier(2)

        def tick_once():
            client = TestClient(self.app)
            try:
                barrier.wait(timeout=10)
                response = client.post(
                    "/api/sort/organise/ticks",
                    json={"task_id": task["id"], "on": True, "rev": view["rev"]},
                )
                return response.status_code, response.json()
            finally:
                client.close()

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: tick_once(), range(2)))
        statuses = sorted(status for status, _body in results)
        self.assertEqual(statuses, [200, 409], results)
        loser = next(body for status, body in results if status == 409)
        detail = loser["detail"]
        self.assertIn(
            detail.get("code"),
            {"stale_rev", "sort_location_changed", "pocket_taken", "source_missing"},
            detail,
        )
        self.db.expire_all()
        rows = self.db.query(UserSetting).filter(
            UserSetting.user_id == self.user.id,
            UserSetting.key == "sort_organise_state",
        ).all()
        self.assertEqual(len(rows), 1)
        state = json.loads(rows[0].value)
        self.assertEqual(list(state["ticks"].keys()), [task["id"]])
        red_rows = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.red.id, BinderCard.card_id == card.id,
        ).all()
        self.assertEqual(red_rows, [])
        black_rows = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.black.id, BinderCard.card_id == card.id,
        ).all()
        self.assertEqual([row.required_quantity for row in black_rows], [1])
        placements = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == self.black.id,
            BinderPlacement.binder_card_id == black_rows[0].id,
        ).all()
        self.assertEqual(len(placements), 1)
        self.assertEqual(placements[0].page, 1)
        self.assertEqual(
            self.db.query(CollectionItem).filter(CollectionItem.id == item.id).one().quantity,
            1,
        )

    def test_pg_anchor_requires_matching_printed_colour(self):
        sneasel, _item = self._make_card(
            "pg-hisui-sneasel_en", "Hisuian Sneasel", types=["Darkness"],
            dex_ids=[215], binder=self.black, page=2, slot=1,
        )
        sneasler, _item2 = self._make_card(
            "pg-sneasler_en", "Sneasler", types=["Fighting"], dex_ids=[903],
            binder=self.black, page=2, slot=2,
        )
        response = self.client.post(
            "/api/sort/organise/start",
            json={
                "binder_ids": [self.black.id],
                "sections": ["darkness"],
                "special_copy_ids": [],
                "answers": {},
                "add_wishes": True,
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        tasks = response.json()["tasks"]
        self.assertEqual(len(tasks), 2, response.json())
        self.assertEqual({task["card_id"] for task in tasks}, {sneasel.id, sneasler.id})
        for task in tasks:
            self.assertEqual(task["section"], "darkness")
            self.assertEqual(task["from"]["page"], 2)
            self.assertEqual(task["to"]["binder_id"], self.black.id)
            self.assertEqual(task["to"]["page"], 3)

    def test_pg_fossil_family_reshapes_filed_pair_into_column(self):
        tyrunt, _ = self._make_card(
            "pg-org-tyrunt_en", "Tyrunt", dex_ids=[696],
            binder=self.black, page=1, slot=1,
        )
        tyrantrum, _ = self._make_card(
            "pg-org-tyrantrum_en", "Tyrantrum", dex_ids=[697],
            binder=self.black, page=1, slot=2,
        )
        self._make_card(
            "pg-org-fossil_en", "Antique Jaw Fossil",
            supertype="Trainer", trainer_type="Item", types=[],
            binder=self.red, page=1, slot=1,
        )
        response = self.client.post(
            "/api/sort/organise/start",
            json={
                "binder_ids": [self.red.id],
                "sections": ["fire"],
                "special_copy_ids": [],
                "answers": {},
                "add_wishes": True,
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        started = response.json()
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 3, tasks)
        slots = []
        for task in tasks:
            self.assertEqual(task["to"]["binder_id"], self.black.id)
            self.assertEqual(task["to"]["page"], 1)
            slots.append(int(task["to"]["slot"]))
        self.assertEqual(len(set(slots)), 3, tasks)
        self.assertEqual(
            sorted(slots),
            [sorted(slots)[0], sorted(slots)[0] + 4, sorted(slots)[0] + 8],
            tasks,
        )
        rev = started["rev"]
        remaining = list(tasks)
        done = set()
        while remaining:
            task = next(
                (entry for entry in remaining
                 if all(str(blocker) in done for blocker in (entry.get("after") or []))),
                remaining[0],
            )
            tick = self.client.post(
                "/api/sort/organise/ticks",
                json={"task_id": task["id"], "on": True, "rev": rev},
            )
            self.assertEqual(tick.status_code, 200, tick.text)
            done.add(str(task["id"]))
            remaining.remove(task)
            rev = tick.json()["rev"]
        self.db.expire_all()
        placements = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == self.black.id,
            BinderPlacement.page == 1,
        ).all()
        self.assertEqual(len(placements), 3)
        self.assertEqual(len({placement.slot for placement in placements}), 3)

    def test_pg_error_after_move_one_copy_leaves_nothing_changed(self):
        card, item, view, task = self._start_list()
        before = self._snapshot()
        rows = self.db.query(UserSetting).filter(
            UserSetting.user_id == self.user.id,
            UserSetting.key == "sort_organise_state",
        ).all()
        state_before = rows[0].value
        client = TestClient(self.app, raise_server_exceptions=False)
        try:
            with patch(
                "services.sort_moves._bump_touched_binders",
                side_effect=RuntimeError("after move failure"),
            ):
                response = client.post(
                    "/api/sort/organise/ticks",
                    json={"task_id": task["id"], "on": True, "rev": view["rev"]},
                )
        finally:
            client.close()
        self.assertEqual(response.status_code, 500, response.text)
        self.assertEqual(self._snapshot(), before)
        self.db.expire_all()
        rows = self.db.query(UserSetting).filter(
            UserSetting.user_id == self.user.id,
            UserSetting.key == "sort_organise_state",
        ).all()
        self.assertEqual(rows[0].value, state_before)
        state = json.loads(rows[0].value)
        self.assertEqual(state["ticks"], {})


if __name__ == "__main__":
    unittest.main()
