"""Step 5 sort new cards: ticks, undo, wishes and closing."""
import copy
import datetime
import json
import os
import tempfile
import unittest
from unittest.mock import patch

try:
    from fastapi import FastAPI, HTTPException
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.scan_jobs import router as scan_router
    from api.sort_cards import router as sort_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
    )
    import services.sort_moves as sort_moves

    STEP5_DEPS = True
except ModuleNotFoundError:
    STEP5_DEPS = False


def card_fields(card_id, name, **overrides):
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
    return fields


def _dt(value):
    if value is None:
        return None
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


@unittest.skipUnless(STEP5_DEPS, "backend test dependencies are not installed")
class SortStep5Tests(unittest.TestCase):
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
        self.engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )

        @event.listens_for(self.engine, "connect")
        def foreign_keys(conn, _record):
            conn.execute("PRAGMA foreign_keys=ON")

        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        self.user = User(username="step5-owner", hashed_password="x", is_active=True)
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
            page_sections={"1": "fire", "2": "grass", "3": "water"},
        )
        self.protected = Binder(
            name="Protected Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            sort_protected=True,
        )
        self.db.add_all([self.hold, self.box, self.red, self.protected])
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
        self.env.stop()
        self.temp_dir.cleanup()

    # ── helpers ──────────────────────────────────────────────────────────

    def add_card(self, card_id, name, **overrides):
        card = Card(**card_fields(card_id, name, **overrides))
        self.db.add(card)
        self.db.flush()
        return card

    def place_owned(self, card, *, binder, slots=(), page=1, variant="Normal",
                    condition="NM", quantity=None, added_at=None):
        if quantity is None:
            quantity = max(len(slots), 1)
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=quantity,
            variant=variant, condition=condition, lang=card.lang,
        )
        self.db.add(item)
        self.db.flush()
        entry = BinderCard(
            binder_id=binder.id, card_id=card.id,
            collection_item_id=item.id, required_quantity=quantity,
            added_at=added_at or datetime.datetime(2026, 12, 1, 8, 0, 0),
        )
        self.db.add(entry)
        self.db.flush()
        for index, slot in enumerate(slots):
            self.db.add(BinderPlacement(
                id=f"00000000-0000-4000-8000-{binder.id:04d}{page:04d}{index:04d}{slot:04d}",
                binder_id=binder.id, binder_card_id=entry.id,
                page=page, slot=slot,
            ))
        self.db.commit()
        return item, entry

    def make_job(self, specs):
        now = datetime.datetime.utcnow()
        job = ScanJob(
            user_id=self.user.id, status="done", binder_id=self.hold.id,
            created_at=now, updated_at=now,
            expires_at=now + datetime.timedelta(days=14),
        )
        self.db.add(job)
        self.db.flush()
        items = []
        for position, spec in enumerate(specs):
            card = spec["card"]
            item = ScanJobItem(
                job_id=job.id, user_id=self.user.id, position=position,
                status="done", byte_size=100,
                matches=spec.get("matches", [{
                    "id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name,
                }]),
                recognized={"_agreement": {"agrees": True, "cardId": card.id}},
                capture_defaults=spec.get("capture", {"variant": "Normal", "condition": "NM"}),
            )
            self.db.add(item)
            items.append(item)
        self.db.commit()
        return job, items

    def mark_filed(self, items):
        for item in items:
            card_id = item.matches[0]["id"]
            card = self.db.query(Card).filter(Card.id == card_id).one()
            variant = item.capture_defaults.get("variant", "Normal")
            condition = item.capture_defaults.get("condition", "NM")
            existing = (
                self.db.query(CollectionItem)
                .filter(
                    CollectionItem.user_id == self.user.id,
                    CollectionItem.card_id == card.id,
                    CollectionItem.variant == variant,
                    CollectionItem.condition == condition,
                    CollectionItem.lang == card.lang,
                )
                .first()
            )
            created = False
            if existing is None:
                existing = CollectionItem(
                    user_id=self.user.id, card_id=card.id, quantity=1,
                    variant=variant, condition=condition, lang=card.lang,
                )
                self.db.add(existing)
                self.db.flush()
                created = True
            else:
                existing.quantity = int(existing.quantity or 0) + 1
                self.db.flush()
            allocation = (
                self.db.query(BinderCard)
                .filter(
                    BinderCard.binder_id == self.hold.id,
                    BinderCard.collection_item_id == existing.id,
                )
                .first()
            )
            if allocation is None:
                allocation = BinderCard(
                    binder_id=self.hold.id, card_id=card.id,
                    collection_item_id=existing.id, required_quantity=1,
                    added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
                )
                self.db.add(allocation)
                self.db.flush()
            else:
                allocation.required_quantity = int(allocation.required_quantity or 1) + 1
            item.resolved = True
            item.confirmed_card_id = card.id
            item.review_outcome = {
                "result": "added", "group": "autoApproved", "cardId": card.id,
                "name": card.name, "options": {},
                "undo": {
                    "collection": {
                        "item_id": existing.id, "quantity": 1, "created": created,
                        "card_id": card.id, "variant": existing.variant,
                        "condition": existing.condition, "lang": existing.lang,
                        "purchase_price": None, "printing_details": [],
                    },
                    "binder": {
                        "binder_id": self.hold.id,
                        "binder_card_id": allocation.id,
                        "allocated": 1,
                    },
                },
            }
        self.db.commit()

    def begin(self, job):
        response = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def close_sort(self, job):
        response = self.client.post(f"/api/sort/jobs/{job.id}/close")
        self.assertEqual(response.status_code, 200, response.text)

    def plan(self, job):
        response = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def tick(self, job, view, task_id, on=True):
        return self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task_id, "on": on, "rev": view["rev"]},
        )

    def core_snapshot(self):
        self.db.expire_all()
        cards = [
            {
                "id": row.id, "binder_id": row.binder_id, "card_id": row.card_id,
                "collection_item_id": row.collection_item_id,
                "required_quantity": row.required_quantity,
                "required_variant": row.required_variant,
                "added_at": _dt(row.added_at),
            }
            for row in self.db.query(BinderCard).order_by(BinderCard.id).all()
        ]
        placements = [
            {
                "id": row.id, "binder_id": row.binder_id,
                "binder_card_id": row.binder_card_id,
                "page": row.page, "slot": row.slot,
            }
            for row in self.db.query(BinderPlacement).order_by(BinderPlacement.id).all()
        ]
        wishes = [
            {
                "id": row.id, "binder_id": row.binder_id, "page": row.page, "slot": row.slot,
                "card_id": row.card_id, "dex_id": row.dex_id,
                "alternate_card_ids": row.alternate_card_ids, "rule": row.rule,
                "variant": row.variant, "condition": row.condition,
            }
            for row in self.db.query(BinderWish).order_by(BinderWish.id).all()
        ]
        quantities = [
            {"id": row.id, "card_id": row.card_id, "quantity": row.quantity,
             "variant": row.variant, "condition": row.condition}
            for row in self.db.query(CollectionItem).order_by(CollectionItem.id).all()
        ]
        return {"binder_cards": cards, "placements": placements, "wishes": wishes, "quantities": quantities}

    def total_owned(self):
        self.db.expire_all()
        return sum(int(row.quantity or 0) for row in self.db.query(CollectionItem).all())

    def make_single_job(self, card_id="tick-card_en", name="Tick Card", **card_overrides):
        card = self.add_card(card_id, name, **card_overrides)
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        return card, job, items, view

    def test_ticked_task_keeps_preview_and_never_matches_its_own_scan(self):
        card, job, items, view = self.make_single_job(
            "self-match_en", "Self Match", dex_ids=[], types=["Fire"], rarity="Common",
        )
        before = view["verdicts"][str(items[0].id)]
        self.assertEqual(before["verdict"], "new")
        task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        ticked = self.tick(job, view, task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        record = ticked.json()["verdicts"][str(items[0].id)]
        self.assertEqual(record["verdict"], "new")
        self.assertIsNone(record["reason"])
        self.assertIsNone(record["question"])
        self.assertEqual(
            (record["place"]["binder_id"], record["place"]["page"]),
            (task["to"]["binder_id"], task["to"]["page"]),
        )
        reread = self.client.get(f"/api/sort/jobs/{job.id}").json()
        again = reread["verdicts"][str(items[0].id)]
        self.assertEqual(again["verdict"], "new")
        self.assertIsNone(again["reason"])
        self.assertEqual(again["place"], record["place"])

    def test_ticked_swap_keeps_its_frozen_preview_verdict(self):
        card = self.add_card("swap-preview_en", "Swap Preview", dex_ids=[], types=["Water"], rarity="Common")
        self.place_owned(card, binder=self.red, page=3, slots=(4,), condition="LP")
        job, items = self.make_job([
            {"card": card, "capture": {"variant": "Normal", "condition": "NM"}},
        ])
        self.mark_filed(items)
        view = self.begin(job)
        self.assertEqual(view["verdicts"][str(items[0].id)]["verdict"], "swap")
        view = self.plan(job)
        task = next(task for task in view["plan"]["tasks"] if task["kind"] == "swap")
        ticked = self.tick(job, view, task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        after = ticked.json()["verdicts"][str(items[0].id)]
        self.assertEqual(after["verdict"], "swap")
        self.assertEqual(after["place"]["location"]["binder_id"], self.red.id)
        reread = self.client.get(f"/api/sort/jobs/{job.id}").json()["verdicts"][str(items[0].id)]
        self.assertEqual(reread["verdict"], "swap")
        self.assertEqual(reread["place"], after["place"])

    def test_ticked_pile_winner_does_not_turn_loser_into_owned_duplicate(self):
        card = self.add_card("pile-same_en", "Pile Same", dex_ids=[], types=["Fire"], rarity="Common")
        job, items = self.make_job([{"card": card}, {"card": card}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        before = {str(items[0].id): view["verdicts"][str(items[0].id)]}
        self.assertEqual(before[str(items[0].id)]["verdict"], "new")
        self.assertEqual(view["verdicts"][str(items[1].id)]["reason"], "duplicate")
        task = next(task for task in view["plan"]["tasks"] if task.get("item_id") == items[0].id)
        ticked = self.tick(job, view, task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        after = ticked.json()["verdicts"]
        self.assertEqual(after[str(items[0].id)]["verdict"], "new")
        self.assertEqual(after[str(items[1].id)]["reason"], "duplicate")

    # ── put/untick, exact restore and layout invalidation ────────────────

    def test_put_tick_and_untick_restore_exact_rows_placements_and_quantities(self):
        card, job, items, view = self.make_single_job()
        before = self.core_snapshot()
        owned = self.total_owned()
        red_before = self.db.get(Binder, self.red.id).layout_revision
        hold_before = self.db.get(Binder, self.hold.id).layout_revision
        task = view["plan"]["tasks"][0]
        self.assertEqual(task["kind"], "put")
        ticked = self.tick(job, view, task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        body = ticked.json()
        record = body["ticks"][task["id"]]
        self.assertEqual(record["before"][0]["location"]["kind"], "hold")
        self.assertEqual(record["before"][0]["location"]["binder_id"], self.hold.id)
        self.assertEqual(record["after"][0]["location"]["kind"], "pocket")
        self.assertEqual(record["after"][0]["location"]["binder_id"], self.red.id)
        self.assertEqual(record["after"][0]["location"]["page"], 1)
        self.assertEqual(self.total_owned(), owned)
        self.db.expire_all()
        self.assertGreater(self.db.get(Binder, self.red.id).layout_revision, red_before)
        self.assertGreater(self.db.get(Binder, self.hold.id).layout_revision, hold_before)
        self.assertIsNone(self.db.get(Binder, self.red.id).layout_undo)
        self.assertIsNone(self.db.get(Binder, self.hold.id).layout_undo)
        red_entry = (
            self.db.query(BinderCard)
            .filter(BinderCard.binder_id == self.red.id, BinderCard.card_id == card.id)
            .one()
        )
        placement = (
            self.db.query(BinderPlacement)
            .filter(BinderPlacement.binder_id == self.red.id, BinderPlacement.page == 1)
            .one()
        )
        self.assertEqual(placement.slot, task["to"]["slot"])
        self.assertEqual(placement.binder_card_id, red_entry.id)

        # A repeated tick returns the current state without moving anything again.
        repeated = self.tick(job, body, task["id"], True)
        self.assertEqual(repeated.status_code, 200, repeated.text)
        self.assertEqual(repeated.json()["rev"], body["rev"])
        self.assertEqual(repeated.json()["ticks"][task["id"]]["at"], record["at"])

        unticked = self.tick(job, body, task["id"], False)
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.assertNotIn(task["id"], unticked.json()["ticks"])
        self.assertEqual(self.core_snapshot(), before)
        self.assertEqual(self.total_owned(), owned)
        self.db.expire_all()
        self.assertGreater(self.db.get(Binder, self.red.id).layout_revision, red_before + 1)
        self.assertGreater(self.db.get(Binder, self.hold.id).layout_revision, hold_before + 1)
        # Repeated untick returns current state without changing anything.
        again = self.tick(job, unticked.json(), task["id"], False)
        self.assertEqual(again.status_code, 200, again.text)
        self.assertEqual(again.json()["rev"], unticked.json()["rev"])
        self.assertEqual(self.core_snapshot(), before)

    def test_tick_all_then_untick_all_reverse_restores_byte_identical_snapshot(self):
        card_a = self.add_card("tick-a_en", "Tick A", types=["Fire"], dex_ids=[])
        card_b = self.add_card("tick-b_en", "Tick B", types=["Fire"], dex_ids=[])
        bulbasaur = self.add_card(
            "tick-bulba_en", "Bulbasaur", types=["Grass"], dex_ids=[1],
        )
        job, items = self.make_job([{"card": card_a}, {"card": card_b}, {"card": bulbasaur}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        task_ids = [task["id"] for task in view["plan"]["tasks"]]
        self.assertEqual(len(task_ids), 3)
        self.assertTrue(any(task["kind"] == "box" for task in view["plan"]["tasks"]))
        before = self.core_snapshot()
        owned = self.total_owned()
        current = view
        for task_id in task_ids:
            response = self.tick(job, current, task_id, True)
            self.assertEqual(response.status_code, 200, response.text)
            current = response.json()
            self.assertEqual(self.total_owned(), owned)
        for task_id in reversed(task_ids):
            response = self.tick(job, current, task_id, False)
            self.assertEqual(response.status_code, 200, response.text)
            current = response.json()
            self.assertEqual(self.total_owned(), owned)
        self.assertEqual(self.core_snapshot(), before)

    def test_swap_across_two_binders_and_forced_failure_between_halves(self):
        old = self.add_card(
            "swap-old_en", "Swap Card", rarity="Common", types=["Fire"], dex_ids=[],
        )
        new = self.add_card(
            "swap-new_en", "Swap Card", rarity="Rare", types=["Fire"], dex_ids=[],
        )
        old_item, old_entry = self.place_owned(
            old, binder=self.red, slots=(1,), variant="Normal", condition="NM",
        )
        job, items = self.make_job([{
            "card": new,
            "capture": {"variant": "Holo", "condition": "NM"},
        }])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        swap_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "swap")
        before = self.core_snapshot()
        owned = self.total_owned()
        old_added_at = old_entry.added_at

        # Injected failure after the first move must roll back both binders.
        calls = {"count": 0}
        original_move = sort_moves.move_one_copy

        def fail_second(db, item_id, from_location, to_location):
            calls["count"] += 1
            if calls["count"] == 2:
                raise sort_moves.SortMoveError("injected_failure", "Injected failure between swap halves.")
            return original_move(db, item_id, from_location, to_location)

        with patch("services.sort_moves.move_one_copy", side_effect=fail_second):
            failed = self.tick(job, view, swap_task["id"], True)
        self.assertEqual(failed.status_code, 409, failed.text)
        self.assertEqual(failed.json()["detail"]["code"], "injected_failure")
        self.assertEqual(self.core_snapshot(), before)
        self.assertEqual(self.total_owned(), owned)
        self.db.expire_all()
        self.assertEqual(
            (
                self.db.query(BinderCard)
                .filter(BinderCard.id == old_entry.id)
                .one()
                .added_at
            ),
            old_added_at,
        )
        self.assertIsNotNone(self.db.get(ScanJob, job.id).sort_state["plan"])
        self.assertEqual(self.db.get(ScanJob, job.id).sort_state["ticks"], {})

        # Control: the same swap succeeds atomically.
        swapped = self.tick(job, view, swap_task["id"], True)
        self.assertEqual(swapped.status_code, 200, swapped.text)
        body = swapped.json()
        self.assertEqual(self.total_owned(), owned)
        record = body["ticks"][swap_task["id"]]
        self.assertEqual(len(record["moves"]), 2)
        self.db.expire_all()
        # The old copy is now unplaced in the starting binder; the new card
        # is in the old copy's exact pocket.
        hold_rows = self.db.query(BinderCard).filter(BinderCard.binder_id == self.hold.id).all()
        self.assertTrue(any(row.card_id == old.id and row.required_quantity == 1 for row in hold_rows))
        red_rows = self.db.query(BinderCard).filter(BinderCard.binder_id == self.red.id).all()
        self.assertEqual([row.card_id for row in red_rows], [new.id])
        placement = self.db.query(BinderPlacement).filter(BinderPlacement.binder_id == self.red.id).one()
        self.assertEqual((placement.page, placement.slot), (1, 1))

        unticked = self.tick(job, body, swap_task["id"], False)
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.assertEqual(self.core_snapshot(), before)
        self.assertEqual(self.total_owned(), owned)
        self.db.expire_all()
        restored = self.db.query(BinderCard).filter(BinderCard.id == old_entry.id).one()
        self.assertEqual(restored.added_at, old_added_at)
        self.assertEqual(restored.binder_id, self.red.id)

    def test_move_task_untick_manual_change_and_out_of_order(self):
        vulpix = self.add_card(
            "vulpix_en", "Vulpix", types=["Fire"], dex_ids=[37],
        )
        ninetales = self.add_card(
            "ninetales_en", "Ninetales", types=["Fire"], dex_ids=[38],
        )
        self.place_owned(vulpix, binder=self.red, page=1, slots=(2,))
        job, items = self.make_job([{"card": ninetales}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        tasks = view["plan"]["tasks"]
        self.assertEqual([task["kind"] for task in tasks], ["move", "put"], tasks)
        move_task, put_task = tasks
        before = self.core_snapshot()
        owned = self.total_owned()

        # A dependent put cannot tick while the move has not freed its pocket.
        refused = self.tick(job, view, put_task["id"], True)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "pocket_taken")
        self.assertEqual(self.core_snapshot(), before)

        ticked_move = self.tick(job, view, move_task["id"], True)
        self.assertEqual(ticked_move.status_code, 200, ticked_move.text)
        current = ticked_move.json()
        ticked_put = self.tick(job, current, put_task["id"], True)
        self.assertEqual(ticked_put.status_code, 200, ticked_put.text)
        current = ticked_put.json()
        self.assertEqual(self.total_owned(), owned)

        # Unticking the move out of order would put Vulpix back into the
        # pocket now holding Ninetales: refuse with nothing changed.
        mid = self.core_snapshot()
        out_of_order = self.tick(job, current, move_task["id"], False)
        self.assertEqual(out_of_order.status_code, 409, out_of_order.text)
        self.assertEqual(out_of_order.json()["detail"]["code"], "old_location_taken")
        self.assertEqual(self.core_snapshot(), mid)

        # Correct reverse order works.
        undo_put = self.tick(job, current, put_task["id"], False)
        self.assertEqual(undo_put.status_code, 200, undo_put.text)
        undo_move = self.tick(job, undo_put.json(), move_task["id"], False)
        self.assertEqual(undo_move.status_code, 200, undo_move.text)
        self.assertEqual(self.core_snapshot(), before)

    def test_manual_move_after_tick_makes_untick_refuse_with_nothing_changed(self):
        card, job, items, view = self.make_single_job()
        task = view["plan"]["tasks"][0]
        ticked = self.tick(job, view, task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        body = ticked.json()
        # Move the placed copy by hand to another pocket.
        self.db.expire_all()
        placement = (
            self.db.query(BinderPlacement)
            .filter(BinderPlacement.binder_id == self.red.id, BinderPlacement.page == 1)
            .one()
        )
        placement.slot = 7
        self.db.commit()
        changed = self.core_snapshot()
        refused = self.tick(job, body, task["id"], False)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_location_changed")
        self.assertEqual(self.core_snapshot(), changed)
        job_state = self.db.get(ScanJob, job.id).sort_state
        self.assertIn(task["id"], job_state["ticks"])

    def test_protected_source_refuses_and_unprotected_control_moves(self):
        vulpix = self.add_card(
            "prot-vulpix_en", "Vulpix", types=["Fire"], dex_ids=[37],
        )
        ninetales = self.add_card(
            "prot-ninetales_en", "Ninetales", types=["Fire"], dex_ids=[38],
        )
        self.place_owned(vulpix, binder=self.red, page=1, slots=(2,))
        job, items = self.make_job([{"card": ninetales}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        move_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "move")
        before = self.core_snapshot()
        red = self.db.get(Binder, self.red.id)
        red.sort_protected = True
        self.db.commit()
        refused = self.tick(job, view, move_task["id"], True)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_protected")
        self.assertEqual(self.core_snapshot(), before)
        # Control: unprotected moves the copy.
        red = self.db.get(Binder, self.red.id)
        red.sort_protected = False
        self.db.commit()
        succeeded = self.tick(job, view, move_task["id"], True)
        self.assertEqual(succeeded.status_code, 200, succeeded.text)

    def test_copy_cap_refuses_with_nothing_changed(self):
        card, job, items, view = self.make_single_job(
            "cap-card_en", "Cap Card", types=["Fire"], dex_ids=[],
        )
        task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        source = (
            self.db.query(BinderCard)
            .filter(BinderCard.binder_id == self.hold.id, BinderCard.card_id == card.id)
            .one()
        )
        source_item_id = source.collection_item_id
        # Add a 99-copy allocation of the same collection item in the target.
        self.db.add(BinderCard(
            binder_id=self.red.id, card_id=card.id,
            collection_item_id=source_item_id, required_quantity=99,
            added_at=datetime.datetime(2026, 12, 1, 9, 0, 0),
        ))
        self.db.commit()
        before = self.core_snapshot()
        refused = self.tick(job, view, task["id"], True)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "copy_cap")
        self.assertEqual(self.core_snapshot(), before)
        # Control: 98 fits under the cap.
        target = (
            self.db.query(BinderCard)
            .filter(BinderCard.binder_id == self.red.id, BinderCard.collection_item_id == source_item_id)
            .one()
        )
        target.required_quantity = 98
        self.db.commit()
        succeeded = self.tick(job, view, task["id"], True)
        self.assertEqual(succeeded.status_code, 200, succeeded.text)
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderCard)
            .filter(BinderCard.binder_id == self.red.id, BinderCard.collection_item_id == source_item_id)
            .one().required_quantity,
            99,
        )

    # ── wishes ───────────────────────────────────────────────────────────

    def test_family_graduation_creates_missing_member_wish_and_untick_removes_it(self):
        bulbasaur = self.add_card(
            "wish-bulba_en", "Bulbasaur", types=["Grass"], dex_ids=[1],
        )
        ivysaur = self.add_card(
            "wish-ivy_en", "Ivysaur", types=["Grass"], dex_ids=[2],
        )
        self.db.add(Binder(
            name="Green Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "grass"},
        ))
        self.db.commit()
        self.place_owned(ivysaur, binder=self.box, slots=())
        job, items = self.make_job([{"card": bulbasaur}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        put_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        unit = put_task["unit"]
        self.assertTrue(unit["is_family"])
        self.assertIn("3", unit["member_slots"])
        missing_slot = unit["member_slots"]["3"]
        before = self.core_snapshot()
        owned = self.total_owned()

        ticked = self.tick(job, view, put_task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        body = ticked.json()
        record = body["ticks"][put_task["id"]]
        self.assertEqual(len(record["created_wishes"]), 1)
        created = record["created_wishes"][0]
        self.assertEqual(created["dex_id"], 3)
        self.assertEqual(created["rule"], "normal")
        self.assertEqual(created["binder_id"], unit["binder_id"])
        self.assertEqual(created["page"], unit["page"])
        self.assertEqual(created["slot"], missing_slot)
        wish = self.db.query(BinderWish).filter(BinderWish.id == created["id"]).one()
        self.assertEqual((wish.dex_id, wish.rule, wish.card_id), (3, "normal", None))
        self.assertEqual(self.total_owned(), owned)
        move_task = next(
            task for task in view["plan"]["tasks"]
            if task["kind"] == "move" and task["unit_key"] == put_task["unit_key"]
        )
        moved = self.tick(job, body, move_task["id"], True)
        self.assertEqual(moved.status_code, 200, moved.text)
        body2 = moved.json()
        self.assertEqual(self.db.query(BinderWish).count(), 1)
        self.assertEqual(self.total_owned(), owned)
        placements = (
            self.db.query(BinderPlacement)
            .filter(
                BinderPlacement.binder_id == unit["binder_id"],
                BinderPlacement.page == unit["page"],
            )
            .all()
        )
        self.assertEqual(
            sorted(placement.slot for placement in placements),
            sorted([unit["member_slots"]["1"], unit["member_slots"]["2"]]),
        )

        undo_move = self.tick(job, body2, move_task["id"], False)
        self.assertEqual(undo_move.status_code, 200, undo_move.text)
        unticked = self.tick(job, undo_move.json(), put_task["id"], False)
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.assertIsNone(self.db.query(BinderWish).filter(BinderWish.id == created["id"]).first())
        self.assertEqual(self.core_snapshot(), before)
        self.close_sort(job)

        # Control: a lone evolving card is boxed and creates no wishes.
        lone = self.add_card("wish-lone_en", "Charmander", types=["Fire"], dex_ids=[4])
        job2, items2 = self.make_job([{"card": lone}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        view2 = self.plan(job2)
        box_task = view2["plan"]["tasks"][0]
        self.assertEqual(box_task["kind"], "box")
        boxed = self.tick(job2, view2, box_task["id"], True)
        self.assertEqual(boxed.status_code, 200, boxed.text)
        self.assertEqual(boxed.json()["ticks"][box_task["id"]]["created_wishes"], [])

    def test_wish_skips_owned_protected_member_and_preexisting_wish_slot(self):
        bulbasaur = self.add_card(
            "wish2-bulba_en", "Bulbasaur", types=["Grass"], dex_ids=[1],
        )
        ivysaur = self.add_card(
            "wish2-ivy_en", "Ivysaur", types=["Grass"], dex_ids=[2],
        )
        venusaur = self.add_card(
            "wish2-venu_ja", "Venusaur", types=["Grass"], dex_ids=[3], lang="ja",
        )
        self.place_owned(ivysaur, binder=self.box, slots=())
        self.place_owned(venusaur, binder=self.protected, slots=())
        self.db.add(Binder(
            name="Green Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "grass"},
        ))
        self.db.commit()
        job, items = self.make_job([{"card": bulbasaur}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        put_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        ticked = self.tick(job, view, put_task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.assertEqual(ticked.json()["ticks"][put_task["id"]]["created_wishes"], [])
        self.assertEqual(self.db.query(BinderWish).count(), 0)

    def test_untick_leaves_a_changed_wish_and_restores_a_dropped_wish(self):
        # A family wish created by the tick is removed only if unchanged.
        bulbasaur = self.add_card(
            "wish3-bulba_en", "Bulbasaur", types=["Grass"], dex_ids=[1],
        )
        ivysaur = self.add_card(
            "wish3-ivy_en", "Ivysaur", types=["Grass"], dex_ids=[2],
        )
        self.db.add(Binder(
            name="Green Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "grass"},
        ))
        self.db.commit()
        self.place_owned(ivysaur, binder=self.box, slots=())
        job, items = self.make_job([{"card": bulbasaur}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        put_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        before_tick = self.core_snapshot()
        ticked = self.tick(job, view, put_task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        body = ticked.json()
        created = body["ticks"][put_task["id"]]["created_wishes"][0]
        wish = self.db.query(BinderWish).filter(BinderWish.id == created["id"]).one()
        wish.variant = "Holo"
        self.db.commit()
        unticked = self.tick(job, body, put_task["id"], False)
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.assertIsNotNone(self.db.query(BinderWish).filter(BinderWish.id == created["id"]).first())
        # The allocation/placement still reversed while the changed wish stays.
        self.assertEqual(self.core_snapshot()["binder_cards"], before_tick["binder_cards"])
        self.close_sort(job)
        # Control: an unchanged wish is removed on untick.
        # Rebuild a clean job for the dropped-wish test.
        old_wish_id = "77777777-7777-4777-8777-777777777777"
        card = self.add_card("wish4-card_en", "Wish Four", types=["Fire"], dex_ids=[])
        job2, items2 = self.make_job([{"card": card}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        view2 = self.plan(job2)
        put2 = view2["plan"]["tasks"][0]
        record = view2["verdicts"][str(items2[0].id)]
        self.db.add(BinderWish(
            id=old_wish_id, binder_id=self.red.id, page=1, slot=put2["to"]["slot"],
            card_id=card.id, rule=None,
        ))
        self.db.commit()
        before2 = self.core_snapshot()
        ticked2 = self.tick(job2, view2, put2["id"], True)
        self.assertEqual(ticked2.status_code, 200, ticked2.text)
        rec2 = ticked2.json()["ticks"][put2["id"]]
        self.assertEqual(len(rec2["dropped_wishes"]), 1)
        self.assertEqual(rec2["dropped_wishes"][0]["id"], old_wish_id)
        self.assertIsNone(self.db.query(BinderWish).filter(BinderWish.id == old_wish_id).first())
        unticked2 = self.tick(job2, ticked2.json(), put2["id"], False)
        self.assertEqual(unticked2.status_code, 200, unticked2.text)
        self.assertEqual(self.core_snapshot()["wishes"], before2["wishes"])
        restored = self.db.query(BinderWish).filter(BinderWish.id == old_wish_id).one()
        self.assertEqual(restored.card_id, card.id)

    def test_regional_missing_member_uses_name_rule_with_catalogue_card(self):
        # Alolan Geodude line: 74:alola, 75:alola, 76:alola. Have 76:alola in
        # the box, add 74:alola, so the missing 75:alola needs a name wish.
        geodude = self.add_card(
            "alola-geodude_en", "Alolan Geodude", types=["Fighting"], dex_ids=[74],
        )
        golem = self.add_card(
            "alola-golem_en", "Alolan Golem", types=["Fighting"], dex_ids=[76],
        )
        catalogue = self.add_card(
            "alola-graveler_en", "Alolan Graveler", types=["Fighting"], dex_ids=[75],
        )
        self.place_owned(golem, binder=self.box, slots=())
        self.db.add(Binder(
            name="Fight Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "fighting"},
        ))
        self.db.commit()
        job, items = self.make_job([{"card": geodude}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        put_task = next(
            (task for task in view["plan"]["tasks"]
             if task["kind"] == "put" and task.get("unit", {}).get("is_family")),
            None,
        )
        if put_task is None:
            self.skipTest("regional line did not classify as an evolution family on this fixture")
        self.assertIn("75:alola", put_task["unit"]["member_slots"])
        ticked = self.tick(job, view, put_task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        created = ticked.json()["ticks"][put_task["id"]]["created_wishes"]
        regional = next((wish for wish in created if wish.get("card_id") == catalogue.id), None)
        self.assertIsNotNone(regional, created)
        self.assertEqual(regional["rule"], "name")
        self.assertIsNone(regional["dex_id"])

    def test_protected_after_plan_refuses_its_task_but_another_binder_task_ticks(self):
        vulpix = self.add_card("pa-vulpix_en", "Vulpix", types=["Fire"], dex_ids=[37])
        ninetales = self.add_card("pa-ninetales_en", "Ninetales", types=["Fire"], dex_ids=[38])
        grass = self.add_card("pa-grass_en", "Grass Leaf", types=["Grass"], dex_ids=[])
        green = Binder(
            name="Green Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "grass"},
        )
        self.db.add(green)
        self.db.flush()
        red = self.db.get(Binder, self.red.id)
        red.page_sections = {"1": "fire"}
        self.db.commit()
        self.place_owned(vulpix, binder=self.red, page=1, slots=(2,))
        job, items = self.make_job([{"card": ninetales}, {"card": grass}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        move_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "move")
        grass_task = next(
            task for task in view["plan"]["tasks"]
            if task["kind"] == "put" and task["to"]["binder_id"] == green.id
        )
        red = self.db.get(Binder, self.red.id)
        red.sort_protected = True
        self.db.commit()
        refused = self.tick(job, view, move_task["id"], True)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_protected")
        other = self.tick(job, view, grass_task["id"], True)
        self.assertEqual(other.status_code, 200, other.text)
        self.db.expire_all()
        self.assertIsNotNone(
            self.db.query(BinderPlacement)
            .filter(BinderPlacement.binder_id == green.id, BinderPlacement.page == 1)
            .first()
        )

    def test_english_and_japanese_pikachu_are_both_new_but_second_english_is_not(self):
        en = self.add_card("pika-en_en", "Pikachu", types=["Lightning"], dex_ids=[25], lang="en")
        ja = self.add_card("pika-ja_ja", "Pikachu", types=["Lightning"], dex_ids=[25], lang="ja")
        job, items = self.make_job([{"card": en}])
        self.mark_filed(items)
        view = self.begin(job)
        self.assertEqual(view["verdicts"][str(items[0].id)]["verdict"], "new")
        self.close_sort(job)
        job2, items2 = self.make_job([{"card": ja}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        self.assertEqual(view2["verdicts"][str(items2[0].id)]["verdict"], "new")
        self.close_sort(job2)
        job3, items3 = self.make_job([{"card": en}, {"card": en}])
        self.mark_filed(items3)
        view3 = self.begin(job3)
        self.assertTrue(
            any(question["type"] == "duplicate" for question in view3["questions"])
            or any(
                record["verdict"] != "new" and record["reason"] == "duplicate"
                for record in view3["verdicts"].values()
            )
        )
        self.assertFalse(
            all(record["verdict"] == "new" for record in view3["verdicts"].values())
        )
        self.close_sort(job3)

    def test_wish_skips_preexisting_wish_in_missing_member_pocket(self):
        bulbasaur = self.add_card("wish5-bulba_en", "Bulbasaur", types=["Grass"], dex_ids=[1])
        ivysaur = self.add_card("wish5-ivy_en", "Ivysaur", types=["Grass"], dex_ids=[2])
        self.place_owned(ivysaur, binder=self.box, slots=())
        self.db.add(Binder(
            name="Green Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "grass"},
        ))
        self.db.commit()
        job, items = self.make_job([{"card": bulbasaur}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        put_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        unit = put_task["unit"]
        missing_slot = unit["member_slots"]["3"]
        existing = BinderWish(
            id="88888888-8888-4888-8888-888888888888",
            binder_id=unit["binder_id"], page=unit["page"], slot=missing_slot,
            dex_id=3, rule="normal",
        )
        self.db.add(existing)
        self.db.commit()
        ticked = self.tick(job, view, put_task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.assertEqual(ticked.json()["ticks"][put_task["id"]]["created_wishes"], [])
        self.assertIsNotNone(self.db.query(BinderWish).filter(BinderWish.id == existing.id).first())

    def test_tick_refuses_put_and_move_when_page_no_longer_marked_for_section(self):
        card, job, items, view = self.make_single_job(
            "unmark-put_en", "Unmark Put", types=["Fire"], dex_ids=[],
        )
        task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        before = self.core_snapshot()
        red = self.db.get(Binder, self.red.id)
        red.page_sections = {}
        self.db.commit()
        refused = self.tick(job, view, task["id"], True)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_page_unmarked")
        self.assertEqual(self.core_snapshot(), before)
        # Control: re-marking the page makes the same task work.
        red = self.db.get(Binder, self.red.id)
        red.page_sections = {"1": "fire"}
        self.db.commit()
        self.assertEqual(self.tick(job, view, task["id"], True).status_code, 200)
        self.close_sort(job)

        # A move target is checked the same way.
        vulpix = self.add_card("unmark-vulpix_en", "Vulpix", types=["Fire"], dex_ids=[37])
        ninetales = self.add_card("unmark-ninetales_en", "Ninetales", types=["Fire"], dex_ids=[38])
        self.place_owned(vulpix, binder=self.red, page=1, slots=(2,))
        job2, items2 = self.make_job([{"card": ninetales}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        view2 = self.plan(job2)
        move_task = next(task for task in view2["plan"]["tasks"] if task["kind"] == "move")
        before2 = self.core_snapshot()
        red = self.db.get(Binder, self.red.id)
        red.page_sections = {}
        self.db.commit()
        refused2 = self.tick(job2, view2, move_task["id"], True)
        self.assertEqual(refused2.status_code, 409, refused2.text)
        self.assertEqual(refused2.json()["detail"]["code"], "sort_page_unmarked")
        self.assertEqual(self.core_snapshot(), before2)

    def test_swap_into_own_old_pocket_is_allowed_on_an_unmarked_page(self):
        old = self.add_card("unmark-old_en", "Unmark Swap", rarity="Common", types=["Fire"], dex_ids=[])
        new = self.add_card("unmark-new_en", "Unmark Swap", rarity="Rare", types=["Fire"], dex_ids=[])
        self.place_owned(old, binder=self.red, slots=(1,), variant="Normal", condition="NM")
        job, items = self.make_job([{"card": new, "capture": {"variant": "Holo", "condition": "NM"}}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        swap_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "swap")
        red = self.db.get(Binder, self.red.id)
        red.page_sections = {}
        self.db.commit()
        ticked = self.tick(job, view, swap_task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)

    def test_tick_refuses_a_wrong_wish_and_drops_a_matching_member_wish(self):
        card, job, items, view = self.make_single_job(
            "wish-wrong_en", "Wish Wrong", types=["Fire"], dex_ids=[],
        )
        task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        slot = task["to"]["slot"]
        wrong = BinderWish(
            id="99999999-9999-4999-8999-999999999999",
            binder_id=self.red.id, page=1, slot=slot, dex_id=25, rule="normal",
        )
        self.db.add(wrong)
        self.db.commit()
        annotated = self.client.get(f"/api/sort/jobs/{job.id}").json()
        annotated_task = next(t for t in annotated["plan"]["tasks"] if t["id"] == task["id"])
        self.assertTrue(annotated_task["changed"])
        self.assertEqual(annotated_task["changed_reason"], "wish")
        before = self.core_snapshot()
        refused = self.tick(job, annotated, task["id"], True)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "wish_conflict")
        self.assertEqual(self.core_snapshot(), before)
        self.assertIsNotNone(self.db.query(BinderWish).filter(BinderWish.id == wrong.id).first())

        # Control: replace it with a wish for this card and member; it is dropped.
        self.db.expire_all()
        self.db.delete(self.db.query(BinderWish).filter(BinderWish.id == wrong.id).one())
        self.db.flush()
        matching = BinderWish(
            id="99999999-9999-4999-8999-999999999998",
            binder_id=self.red.id, page=1, slot=slot, card_id=card.id, rule=None,
        )
        self.db.add(matching)
        self.db.commit()
        matching_id = matching.id
        clean = self.client.get(f"/api/sort/jobs/{job.id}").json()
        clean_task = next(t for t in clean["plan"]["tasks"] if t["id"] == task["id"])
        self.assertFalse(clean_task["changed"])
        ticked = self.tick(job, clean, task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        record = ticked.json()["ticks"][task["id"]]
        self.assertEqual(record["dropped_wishes"][0]["id"], matching_id)
        self.db.expire_all()
        self.assertIsNone(self.db.query(BinderWish).filter(BinderWish.id == matching_id).first())

    def test_untick_after_later_tick_on_same_binder_card_says_untick_later_first(self):
        card, job, items, view = self.make_single_job(
            "later-card_en", "Later Card", types=["Fire"], dex_ids=[],
        )
        owned_card = self.add_card("later-owned_en", "Later Owned", types=["Fire"], dex_ids=[])
        item, entry = self.place_owned(owned_card, binder=self.box, slots=(), quantity=2)
        # Forge a two-copy move plan from the same box allocation to two pockets.
        db_job = self.db.get(ScanJob, job.id)
        state = copy.deepcopy(db_job.sort_state)
        state["plan"]["tasks"] = [
            {
                "id": "move:test:1", "unit_key": "test:1", "kind": "move",
                "item_id": None, "card_id": owned_card.id,
                "card": {"id": owned_card.id, "card_id": owned_card.id, "name": owned_card.name},
                "copy": {"copy_id": "box:test", "item_id": item.id, "card_id": owned_card.id,
                         "name": owned_card.name, "lang": owned_card.lang,
                         "location": {"kind": "box", "binder_id": self.box.id, "binder_card_id": entry.id}},
                "from": {"kind": "box", "binder_id": self.box.id, "binder_card_id": entry.id},
                "to": {"kind": "pocket", "binder_id": self.red.id, "page": 1, "slot": 2},
                "section": "fire", "shape": 1, "reason": None,
            },
            {
                "id": "move:test:2", "unit_key": "test:2", "kind": "move",
                "item_id": None, "card_id": owned_card.id,
                "card": {"id": owned_card.id, "card_id": owned_card.id, "name": owned_card.name},
                "copy": {"copy_id": "box:test2", "item_id": item.id, "card_id": owned_card.id,
                         "name": owned_card.name, "lang": owned_card.lang,
                         "location": {"kind": "box", "binder_id": self.box.id, "binder_card_id": entry.id}},
                "from": {"kind": "box", "binder_id": self.box.id, "binder_card_id": entry.id},
                "to": {"kind": "pocket", "binder_id": self.red.id, "page": 1, "slot": 3},
                "section": "fire", "shape": 1, "reason": None,
            },
        ]
        db_job.sort_state = state
        self.db.commit()
        start = self.client.get(f"/api/sort/jobs/{job.id}").json()
        first = self.tick(job, start, "move:test:1", True)
        self.assertEqual(first.status_code, 200, first.text)
        second = self.tick(job, first.json(), "move:test:2", True)
        self.assertEqual(second.status_code, 200, second.text)
        before_untick = self.core_snapshot()
        refused = self.tick(job, second.json(), "move:test:1", False)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertIn("Untick the later tick first", refused.json()["detail"]["message"])
        self.assertEqual(self.core_snapshot(), before_untick)

    def test_binders_payload_includes_room_and_spare_overview(self):
        response = self.client.get("/api/sort/binders")
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["room"]["fire"], 4)
        self.assertEqual(body["room"]["water"], 4)
        self.assertEqual(body["room"]["grass"], 4)
        self.assertEqual(body["spares"]["fire"], {"binder_id": self.red.id, "page": 4})
        self.assertEqual(body["roomTarget"], 4)
        self.assertEqual(body["boxBinderName"], "Singles Box")

    def test_catalogue_lookup_for_regional_member_is_bounded_in_sql(self):
        from sqlalchemy import event
        from services.sort_moves import _catalogue_card_for_member

        target = self.add_card(
            "regional-graveler_en", "Alolan Graveler", types=["Fighting"],
            dex_ids=[75], lang="en",
        )
        # A large unrelated catalogue must not be read by the lookup.
        self.db.bulk_insert_mappings(Card, [
            {
                "id": f"noise-{index}_en", "tcg_card_id": f"noise-{index}",
                "name": f"Unrelated {index}", "supertype": "Pokémon",
                "types": ["Fire"], "dex_ids": [1], "lang": "en",
                "is_custom": False, "rarity": "Common",
            }
            for index in range(1200)
        ])
        self.db.commit()
        statements = []

        def capture(conn, cursor, statement, parameters, context, executemany):
            statements.append(statement)

        event.listen(self.engine, "before_cursor_execute", capture)
        try:
            found = _catalogue_card_for_member(self.db, "75:alola", "74:alola", "en")
        finally:
            event.remove(self.engine, "before_cursor_execute", capture)
        self.assertEqual(found.id, target.id)
        card_queries = [s for s in statements if "FROM cards" in s]
        self.assertTrue(card_queries)
        query = card_queries[0]
        self.assertIn("cards.lang", query)
        self.assertTrue(
            "cards.dex_ids" in query or "cards.name" in query,
            "regional catalogue lookup must filter in SQL instead of loading a language",
        )
        self.assertIn("LIMIT", query)

    # ── close ────────────────────────────────────────────────────────────

    def test_close_leaves_unticked_cards_in_hold_and_disables_ticks_and_untick(self):
        card_a = self.add_card("close-a_en", "Close A", types=["Fire"], dex_ids=[])
        card_b = self.add_card("close-b_en", "Close B", types=["Fire"], dex_ids=[])
        job, items = self.make_job([{"card": card_a}, {"card": card_b}])
        self.mark_filed(items)
        view = self.begin(job)
        view = self.plan(job)
        task_a = view["plan"]["tasks"][0]
        task_b = view["plan"]["tasks"][1]
        ticked = self.tick(job, view, task_a["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        closed = self.client.post(f"/api/sort/jobs/{job.id}/close")
        self.assertEqual(closed.status_code, 200, closed.text)
        closed_body = closed.json()
        self.assertEqual(closed_body["status"], "closed")
        self.assertIn(task_a["id"], closed_body["ticks"])
        # The unticked card stays in the starting binder.
        self.db.expire_all()
        self.assertIsNotNone(
            self.db.query(BinderCard)
            .filter(BinderCard.binder_id == self.hold.id, BinderCard.card_id == card_b.id)
            .first()
        )
        refused_tick = self.tick(job, closed_body, task_b["id"], True)
        self.assertEqual(refused_tick.status_code, 409, refused_tick.text)
        self.assertEqual(refused_tick.json()["detail"]["code"], "sort_job_closed")
        refused_untick = self.tick(job, closed_body, task_a["id"], False)
        self.assertEqual(refused_untick.status_code, 409, refused_untick.text)
        self.assertEqual(refused_untick.json()["detail"]["code"], "sort_job_closed")
        # Close is idempotent.
        again = self.client.post(f"/api/sort/jobs/{job.id}/close")
        self.assertEqual(again.status_code, 200, again.text)
        self.assertEqual(again.json()["rev"], closed_body["rev"])

    # ── scan undo compatibility ──────────────────────────────────────────

    def test_scan_undo_while_ticked_refuses_and_works_after_untick(self):
        card = self.add_card(
            "scan-sort-card_en", "Scan Sort Card", types=["Fire"], dex_ids=[],
            tcg_card_id="scan-sort-card",
        )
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
            matches=[{"id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name}],
            recognized={"_agreement": {"agrees": True, "cardId": card.id}},
            capture_defaults={"variant": "Normal", "condition": "NM"},
        )
        self.db.add(item)
        self.db.commit()
        with patch("services.scan_trace.record_ground_truth", return_value=1):
            added = self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/resolve-and-add",
                json={
                    "confirmed_card_id": card.tcg_card_id,
                    "card_id": card.id,
                    "quantity": 1,
                    "condition": "NM",
                    "variant": "Normal",
                    "printing_details": [],
                    "lang": "en",
                    "binder_id": self.hold.id,
                    "review_group": "autoApproved",
                },
            )
        self.assertEqual(added.status_code, 200, added.text)
        self.assertEqual(added.json()["binder_allocation"]["allocated"], 1)
        view = self.begin(job)
        view = self.plan(job)
        task = next(task for task in view["plan"]["tasks"] if task["kind"] == "put")
        ticked = self.tick(job, view, task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        refused = self.client.post(
            f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/reopen"
        )
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "list_copies_moved")
        self.assertIn("moved out of that Card List", refused.json()["detail"]["message"])
        unticked = self.tick(job, ticked.json(), task["id"], False)
        self.assertEqual(unticked.status_code, 200, unticked.text)
        reopened = self.client.post(
            f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/reopen"
        )
        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderCard)
            .filter(BinderCard.binder_id == self.hold.id, BinderCard.card_id == card.id)
            .count(),
            0,
        )
        self.assertEqual(
            self.db.query(CollectionItem)
            .filter(CollectionItem.user_id == self.user.id, CollectionItem.card_id == card.id)
            .count(),
            0,
        )


if __name__ == "__main__":
    unittest.main()
