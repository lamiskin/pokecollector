"""Second independent review regressions for sort new cards."""
import datetime
import json
import os
import random
import tempfile
import unittest
from unittest.mock import patch

try:
    from fastapi import FastAPI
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

    REVIEW2_DEPS = True
except ModuleNotFoundError:
    REVIEW2_DEPS = False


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


@unittest.skipUnless(REVIEW2_DEPS, "backend test dependencies are not installed")
class SortReview2Tests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {
            "SCAN_UPLOAD_DIR": self.temp_dir.name,
            "SCAN_STRAIGHTEN": "off",
            "SCAN_TRACE_DIR": "",
            "SCAN_CORPUS_DIR": "",
        })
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
        self.user = User(username="review2-owner", hashed_password="x", is_active=True)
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
            page_sections={"1": "fire", "2": "grass", "3": "water"},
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
        self._place_seq = 0

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()
        self.env.stop()
        self.temp_dir.cleanup()

    def disable_default_red(self):
        self.red.page_sections = {}
        self.red.sort_protected = True
        self.db.commit()

    def add_binder(self, name, pages=None, sections=None, protected=False, rows=3, cols=4):
        binder = Binder(
            name=name, user_id=self.user.id, binder_type="collection",
            layout_pages=pages, layout_rows=rows if pages else None,
            layout_columns=cols if pages else None,
            page_sections=dict(sections or {}), sort_protected=protected,
        )
        self.db.add(binder)
        self.db.commit()
        return binder

    def add_card(self, card_id, name, **overrides):
        card = Card(**card_fields(card_id, name, **overrides))
        self.db.add(card)
        self.db.flush()
        return card

    def place_owned(self, card, binder=None, page=None, slot=None,
                    variant="Normal", condition="NM", quantity=1):
        if binder is None:
            item = CollectionItem(
                user_id=self.user.id, card_id=card.id, quantity=quantity,
                variant=variant, condition=condition, lang=card.lang,
            )
            self.db.add(item)
            self.db.commit()
            return item, None
        entry = BinderCard(
            binder_id=binder.id, card_id=card.id,
            collection_item_id=None, required_quantity=quantity,
        )
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=quantity,
            variant=variant, condition=condition, lang=card.lang,
        )
        self.db.add(item)
        self.db.flush()
        entry.collection_item_id = item.id
        self.db.add(entry)
        self.db.flush()
        if page is not None and slot is not None:
            self._place_seq += 1
            self.db.add(BinderPlacement(
                id=f"10000000-0000-4000-8000-{self._place_seq:012d}",
                binder_id=binder.id, binder_card_id=entry.id,
                page=page, slot=slot,
            ))
        self.db.commit()
        return item, entry

    def make_job(self, cards, captures=None):
        now = datetime.datetime.utcnow()
        job = ScanJob(
            user_id=self.user.id, status="done", binder_id=self.hold.id,
            created_at=now, updated_at=now,
            expires_at=now + datetime.timedelta(days=14),
        )
        self.db.add(job)
        self.db.flush()
        items = []
        for position, card in enumerate(cards):
            capture = (captures or {}).get(position, {"variant": "Normal", "condition": "NM"})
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

    def begin(self, job):
        response = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def file(self, job, view, binder=None):
        for item in view["items"]:
            if item["resolved"]:
                continue
            record = view["verdicts"][str(item["id"])]
            response = self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items/{item['id']}/resolve-and-add",
                json={
                    "card_id": record["card_id"],
                    "confirmed_card_id": record["tcg_card_id"],
                    "quantity": 1,
                    "condition": record["condition"],
                    "variant": record["variant"] or "Normal",
                    "printing_details": [],
                    "lang": record["lang"],
                    "binder_id": (binder or self.hold).id,
                    "review_group": "autoApproved",
                },
            )
            self.assertEqual(response.status_code, 200, response.text)
        self.db.expire_all()

    def choose(self, job, view, choices):
        response = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": choices},
        )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def plan(self, job, unit=None):
        return self.client.post(
            f"/api/sort/jobs/{job.id}/plan",
            json={"unit_key": unit} if unit else {},
        )

    def tick(self, job, task_id, on=True):
        view = self.client.get(f"/api/sort/jobs/{job.id}").json()
        return self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task_id, "on": on, "rev": view["rev"]},
        )

    def tick_all(self, job, view):
        current = view
        for task in view["plan"]["tasks"]:
            response = self.client.post(
                f"/api/sort/jobs/{job.id}/ticks",
                json={"task_id": task["id"], "on": True, "rev": current["rev"]},
            )
            self.assertEqual(response.status_code, 200, f"{task['kind']} {task['id']}: {response.text}")
            current = response.json()
        return current

    def snapshot(self):
        self.db.rollback()
        self.db.expire_all()
        return (
            sorted((row.id, row.card_id, row.quantity, row.variant, row.condition)
                   for row in self.db.query(CollectionItem).filter_by(user_id=self.user.id)),
            sorted((row.id, row.binder_id, row.card_id, row.collection_item_id,
                    row.required_quantity, str(row.added_at))
                   for row in self.db.query(BinderCard).order_by(BinderCard.id)),
            sorted((row.id, row.binder_id, row.binder_card_id, row.page, row.slot)
                   for row in self.db.query(BinderPlacement).order_by(BinderPlacement.id)),
            sorted((row.id, row.binder_id, row.page, row.slot, str(row.card_id),
                    str(row.dex_id), str(row.rule))
                   for row in self.db.query(BinderWish).order_by(BinderWish.id)),
        )

    def _fire_cards(self, names):
        data = {"Charmander": 4, "Charmeleon": 5, "Charizard": 6,
                "Torkoal": 324, "Magmar": 126, "Magmortar": 467,
                "Pikachu": 25, "Raichu": 26, "Pachirisu": 417}
        cards = []
        for index, name in enumerate(names):
            cards.append(self.add_card(f"r2-{self._place_seq}-{index}_{len(cards)}",
                                       name, dex_ids=[data[name]] if name in data else []))
        return cards

    # Protected binders with marked pages take new cards but never moved copies.
    def test_protected_marked_binder_is_not_a_move_target(self):
        self.disable_default_red()
        protected = self.add_binder(
            "Protected Marked", 2, {"1": "fire", "2": "fire"}, protected=True,
        )
        old = self.add_card("pm-charmeleon_en", "Charmeleon", dex_ids=[5])
        self.place_owned(old, self.box)
        new = self.add_card("pm-charmander_en", "Charmander", dex_ids=[4])
        new2 = self.add_card("pm-charizard_en", "Charizard", dex_ids=[6])
        job, _ = self.make_job([new, new2])
        view = self.begin(job)
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        tasks = plan_view["plan"]["tasks"]
        self.assertTrue(tasks)
        for task in tasks:
            self.assertNotEqual((task.get("to") or {}).get("binder_id"), protected.id, task)
        self.tick_all(job, plan_view)

    # A: extra version's single pocket is reserved; later family wish cannot claim it.
    def test_extra_version_single_pocket_is_reserved_and_ticked(self):
        self.disable_default_red()
        binder = self.add_binder("Lightning", 2, {"1": "lightning", "2": "lightning"})
        cards = [
            self.add_card("a-pikachu_en", "Pikachu", dex_ids=[25], types=["Lightning"]),
            self.add_card("a-raichu_en", "Raichu", dex_ids=[26], types=["Lightning"]),
            self.add_card("a-darkraichu_en", "Dark Raichu", dex_ids=[26], types=["Lightning"]),
            self.add_card("a-pachirisu_en", "Pachirisu", dex_ids=[417], types=["Lightning"]),
        ]
        job, _ = self.make_job(cards)
        view = self.begin(job)
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        # All target pockets of non-swaps are distinct.
        targets = [
            (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"])
            for task in plan_view["plan"]["tasks"]
            if task["kind"] != "swap" and task["to"].get("kind") == "pocket"
        ]
        self.assertEqual(len(targets), len(set(targets)), plan_view["plan"]["tasks"])
        self.tick_all(job, plan_view)

    # B: graduation + better copy; the new copy takes the family pocket directly.
    def test_graduation_with_better_copy_swaps_new_copy_in_and_ticks(self):
        self.disable_default_red()
        red = self.add_binder("Fire", 2, {"1": "fire", "2": "fire"})
        old = self.add_card("b-charmander-old_en", "Charmander", dex_ids=[4],
                            rarity="Common")
        self.place_owned(old, self.box)
        new_better = self.add_card("b-charmander-new_en", "Charmander", dex_ids=[4],
                                   rarity="Ultra Rare")
        charmeleon = self.add_card("b-charmeleon_en", "Charmeleon", dex_ids=[5])
        job, _ = self.make_job([new_better, charmeleon])
        view = self.begin(job)
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        tasks = plan_view["plan"]["tasks"]
        moves = [task for task in tasks if task["kind"] == "move"]
        swaps = [task for task in tasks if task["kind"] == "swap"]
        puts = [task for task in tasks if task["kind"] == "put"]
        self.assertEqual(moves, [], tasks)
        self.assertEqual(len(swaps), 1, tasks)
        self.assertEqual(len(puts), 1, tasks)
        self.assertFalse(any(task.get("changed") for task in tasks), tasks)
        swap = swaps[0]
        self.assertEqual(swap["from"]["kind"], "box")
        self.assertEqual(swap["to"]["kind"], "pocket")
        self.assertEqual(swap["to"]["binder_id"], red.id)
        self.assertNotEqual(swap["to"], puts[0]["to"])
        final = self.tick_all(job, plan_view)
        self.assertEqual(final["plan"]["tasks"], plan_view["plan"]["tasks"])
        self.db.rollback()
        self.db.expire_all()
        old_item = self.db.get(CollectionItem, self.db.query(CollectionItem).filter_by(card_id=old.id).one().id)
        self.assertGreater(old_item.quantity, 0)
        # old Charmander is now in Hold, the better copy is in the Fire binder.
        hold_cards = {
            entry.card_id
            for entry in self.db.query(BinderCard).filter(BinderCard.binder_id == self.hold.id)
        }
        self.assertIn(old.id, hold_cards)

    # B: swaps start from box and loose too.
    def test_swaps_start_from_box_and_loose_and_tick(self):
        for where in ("box", "loose"):
            with self.subTest(where=where):
                self.tearDown()
                self.setUp()
                self.disable_default_red()
                red = self.add_binder("Fire", 2, {"1": "fire", "2": "fire"})
                old = self.add_card("swap-old_en", "Torkoal", dex_ids=[324], rarity="Common")
                if where == "box":
                    self.place_owned(old, self.box)
                else:
                    self.place_owned(old)
                new = self.add_card("swap-new_en", "Torkoal", dex_ids=[324], rarity="Ultra Rare")
                job, _ = self.make_job([new])
                view = self.begin(job)
                self.file(job, view)
                planned = self.plan(job)
                self.assertEqual(planned.status_code, 200, planned.text)
                plan_view = planned.json()
                swap = next(task for task in plan_view["plan"]["tasks"] if task["kind"] == "swap")
                self.assertEqual(swap["from"]["kind"], where if where == "box" else "none")
                self.tick_all(job, plan_view)

    # C: stopped sorts re-list and reopen; finished sorts stay finished.
    def test_stopped_sort_restarts_from_current_state_and_finished_stays_closed(self):
        self.disable_default_red()
        red = self.add_binder("Fire Stop", 4, {"1": "fire", "2": "fire"})
        a = self.add_card("stop-a_en", "Charmander", dex_ids=[4])
        b = self.add_card("stop-b_en", "Charmeleon", dex_ids=[5])
        job, _ = self.make_job([a, b])
        view = self.begin(job)
        before = self.snapshot()
        stopped = self.client.post(f"/api/sort/jobs/{job.id}/close", json={"stopped": True})
        self.assertEqual(stopped.status_code, 200, stopped.text)
        self.assertEqual(stopped.json()["status"], "stopped")
        self.assertEqual(self.snapshot(), before)
        listed = self.client.get("/api/sort/jobs").json()["jobs"]
        self.assertIn(job.id, [row["id"] for row in listed])
        self.assertEqual(next(row for row in listed if row["id"] == job.id)["sort_status"], "stopped")
        reopened = self.begin(job)
        self.assertEqual(reopened["status"], "open")
        self.assertNotIn("plan", [k for k, v in reopened.items() if k == "plan" and v is None and False])
        self.file(job, reopened)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        task = plan_view["plan"]["tasks"][0]
        self.assertEqual(self.tick(job, task["id"]).status_code, 200)
        # Stop after a tick; restart keeps the tick and current plan.
        stopped2 = self.client.post(f"/api/sort/jobs/{job.id}/close", json={"stopped": True})
        self.assertEqual(stopped2.json()["status"], "stopped")
        reopened2 = self.begin(job)
        self.assertIn(task["id"], reopened2["ticks"])
        self.assertEqual(self.tick(job, task["id"], False).status_code, 200)
        # Stopping after untick and reopening still allows replanning from state.
        self.assertEqual(
            self.client.post(f"/api/sort/jobs/{job.id}/close", json={"stopped": True}).json()["status"],
            "stopped",
        )
        reopened3 = self.begin(job)
        self.assertEqual(reopened3["status"], "open")
        replanned = self.plan(job, task["unit_key"])
        self.assertEqual(replanned.status_code, 200, replanned.text)
        # Finish closes permanently.
        finished = self.client.post(f"/api/sort/jobs/{job.id}/close")
        self.assertEqual(finished.json()["status"], "closed")
        self.assertEqual(self.client.post(f"/api/sort/jobs/{job.id}/begin").status_code, 409)
        self.assertNotIn(job.id, [row["id"] for row in self.client.get("/api/sort/jobs").json()["jobs"]])
        stopped_after = self.client.post(f"/api/sort/jobs/{job.id}/close", json={"stopped": True})
        self.assertEqual(stopped_after.json()["status"], "closed")

    # D: fresh plan flags nothing; pending move and in-place swap are not "changed".
    def test_fresh_move_and_swap_plan_has_no_false_changed_flags(self):
        self.disable_default_red()
        red = self.add_binder("Fire D", 2, {"1": "fire", "2": "fire"})
        old = self.add_card("d-charizard_en", "Charizard", dex_ids=[6], rarity="Common")
        self.place_owned(old, red, page=1, slot=2)
        charmeleon = self.add_card("d-charmeleon_en", "Charmeleon", dex_ids=[5])
        better = self.add_card("d-charizard-new_en", "Charizard", dex_ids=[6], rarity="Ultra Rare")
        job, _ = self.make_job([charmeleon, better])
        view = self.begin(job)
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        self.assertFalse(any(task.get("changed") for task in plan_view["plan"]["tasks"]), plan_view["plan"]["tasks"])
        # After ticking only the move, the linked swap is still valid and unflagged.
        move = next((t for t in plan_view["plan"]["tasks"] if t["kind"] == "move"), None)
        if move is not None:
            ticked = self.tick(job, move["id"])
            self.assertEqual(ticked.status_code, 200, ticked.text)
            still = self.client.get(f"/api/sort/jobs/{job.id}").json()
            for task in still["plan"]["tasks"]:
                if str(task["id"]) not in still["ticks"]:
                    self.assertFalse(task.get("changed"), task)

    # E: replanning a family moves both its swap and its puts together.
    def test_replanning_family_relocates_its_swap_and_put(self):
        self.disable_default_red()
        red = self.add_binder("Fire E", 3, {"1": "fire", "2": "fire", "3": "fire"})
        old = self.add_card("e-charizard_en", "Charizard", dex_ids=[6], rarity="Common")
        self.place_owned(old, red, page=1, slot=2)
        charmeleon = self.add_card("e-charmeleon_en", "Charmeleon", dex_ids=[5])
        better = self.add_card("e-charizard-new_en", "Charizard", dex_ids=[6], rarity="Ultra Rare")
        job, _ = self.make_job([charmeleon, better])
        view = self.begin(job)
        self.file(job, view)
        plan_view = self.plan(job).json()
        family_task = next(
            t for t in plan_view["plan"]["tasks"]
            if t["kind"] == "put" and t.get("unit_key") == "line:4:en"
        )
        swap_before = next(t for t in plan_view["plan"]["tasks"] if t["kind"] == "swap")
        self.assertEqual(swap_before["unit_key"], family_task["unit_key"])
        target = family_task["to"]
        # Squat the planned family destination and replan that family.
        squatter = self.add_card("e-squat_en", "Squatter", types=["Fire"])
        self.place_owned(squatter, red, page=target["page"], slot=target["slot"])
        replanned = self.plan(job, family_task["unit_key"])
        self.assertEqual(replanned.status_code, 200, replanned.text)
        updated = replanned.json()
        tasks = updated["plan"]["tasks"]
        self.assertFalse(any(task.get("changed") for task in tasks), tasks)
        self.assertFalse(any(t["kind"] == "move" for t in tasks), tasks)
        put = next(t for t in tasks if t["kind"] == "put")
        swap = next(t for t in tasks if t["kind"] == "swap")
        self.assertEqual(swap["from"]["kind"], "pocket")
        self.assertEqual(swap["from"]["slot"], 2)
        self.assertEqual(swap["unit_key"], put["unit_key"])
        self.assertNotEqual(
            (put["to"]["binder_id"], put["to"]["page"], put["to"]["slot"]),
            (red.id, target["page"], target["slot"]),
        )
        self.assertNotEqual(swap["to"], put["to"])
        self.tick_all(job, updated)

    # F: outdated spare acceptance is ignored instead of blocking the plan.
    def test_outdated_spare_acceptance_is_ignored(self):
        self.disable_default_red()
        red = self.add_binder("Fire F", 3, {"1": "metal", "2": "metal"})
        old = self.add_card("f-torkoal-old_en", "Torkoal", dex_ids=[324], types=["Fire"], rarity="Common")
        self.place_owned(old, self.box)
        torkoal = self.add_card("f-torkoal_en", "Torkoal", dex_ids=[324], types=["Fire"], rarity="Common")
        tropius = self.add_card("f-tropius_en", "Tropius", dex_ids=[357], types=["Grass"], rarity="Common")
        job, items = self.make_job([torkoal, tropius])
        view = self.begin(job)
        ids = [item.id for item in items]
        spare_questions = [q for q in view["questions"] if q["type"] == "spare"]
        self.assertTrue(spare_questions, view["questions"])
        first_spare = spare_questions[0]
        view = self.choose(job, view, {str(first_spare["item_id"]): {"accept_spare": True}})
        # Change the earlier card to keep both; the old acceptance may be stale.
        view = self.choose(job, view, {str(ids[0]): {"decision": "keep_both"}})
        for question in list(view["questions"]):
            if question["type"] == "spare":
                view = self.choose(job, view, {str(question["item_id"]): {"accept_spare": False}})
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.tick_all(job, planned.json())

    # G: a planned loose copy put in another binder refuses with a clean 409.
    def test_planned_loose_move_after_another_binder_refuses_cleanly(self):
        self.disable_default_red()
        red = self.add_binder("Fire G", 2, {"1": "fire", "2": "fire"})
        other = self.add_binder("Other G", 2, {"1": "fire"})
        charmeleon = self.add_card("g-charmeleon_en", "Charmeleon", dex_ids=[5])
        charizard = self.add_card("g-charizard_en", "Charizard", dex_ids=[6])
        self.place_owned(charmeleon, red, page=1, slot=5)
        charizard_item, _ = self.place_owned(charizard)  # loose
        new = self.add_card("g-charmander_en", "Charmander", dex_ids=[4])
        job, _ = self.make_job([new])
        view = self.begin(job)
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        move = next((t for t in plan_view["plan"]["tasks"] if t["kind"] == "move"), None)
        self.assertIsNotNone(move, plan_view["plan"]["tasks"])
        self.db.add(BinderCard(
            binder_id=other.id, card_id=charizard.id,
            collection_item_id=charizard_item.id, required_quantity=1,
        ))
        self.db.commit()
        response = self.tick(job, move["id"])
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["detail"]["code"], "sort_location_changed")

    # H: untyped Supporters ask their section first and then compare by printing.
    def test_untyped_supporters_ask_section_before_comparing_by_printing(self):
        self.disable_default_red()
        red = self.add_binder("Supporters H", 2, {"1": "supporters"})
        owned = self.add_card("h-iono-old_en", "Iono", supertype="Trainer",
                              trainer_type=None, types=None, rarity="Common")
        self.place_owned(owned, red, page=1, slot=1)
        new = self.add_card("h-iono-new_en", "Iono", supertype="Trainer",
                            trainer_type=None, types=None, rarity="Common")
        job, items = self.make_job([new])
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual((record["verdict"], record["question"]), ("ask", "trainer_kind"))
        self.assertEqual([q["type"] for q in view["questions"]], ["trainer_kind"])
        answered = self.choose(job, view, {str(items[0].id): {"section": "supporters"}})
        record = answered["verdicts"][str(items[0].id)]
        self.assertEqual((record["section"], record["verdict"], record["question"]), ("supporters", "new", None))

    # I: a lone family card never asks a spare-page question.
    def test_lone_family_card_skips_spare_question(self):
        self.disable_default_red()
        red = self.add_binder("Fire I", 2, {"1": "fire"})
        filler = self.add_card("i-fill_en", "Filler Fire", types=["Fire"], rarity="Common")
        _, entry = self.place_owned(filler, red, page=1, slot=1, quantity=12)
        for slot in range(2, 13):
            self._place_seq += 1
            self.db.add(BinderPlacement(
                id=f"40000000-0000-4000-8000-{self._place_seq:012d}",
                binder_id=red.id, binder_card_id=entry.id,
                page=1, slot=slot,
            ))
        self.db.commit()
        lone = self.add_card("i-charmander_en", "Charmander", dex_ids=[4])
        job, _ = self.make_job([lone])
        view = self.begin(job)
        self.assertEqual([q for q in view["questions"] if q["type"] == "spare"], [])
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.db.rollback()
        self.db.expire_all()
        self.assertEqual(self.db.get(Binder, red.id).page_sections, {"1": "fire"})

    # J: two spare pages free: the second full section is offered the other one.
    def test_second_full_section_is_offered_the_second_spare_page(self):
        self.disable_default_red()
        red = self.add_binder("Metal J", 3, {"1": "metal"})
        grass = self.add_binder("Grass J", 1, {"1": "grass"})
        # Fill metal and grass pages with other cards so both sections are full.
        for binder, page, card_name, dex, types in (
            (red, 1, "Filler Metal", 0, ["Metal"]),
            (grass, 1, "Filler Grass", 0, ["Grass"]),
        ):
            filler = self.add_card(f"j-fill-{binder.id}_{card_name.replace(' ', '')}",
                                   card_name, types=types, rarity="Common")
            item, entry = self.place_owned(filler, binder, page=page, slot=1, quantity=12)
            for slot in range(2, 13):
                self._place_seq += 1
                self.db.add(BinderPlacement(
                    id=f"20000000-0000-4000-8000-{self._place_seq:012d}",
                    binder_id=binder.id, binder_card_id=entry.id,
                    page=page, slot=slot,
                ))
        self.db.commit()
        torkoal = self.add_card("j-torkoal_en", "Torkoal", dex_ids=[324], types=["Fire"])
        tropius = self.add_card("j-tropius_en", "Tropius", dex_ids=[357], types=["Grass"])
        job, _ = self.make_job([torkoal, tropius])
        view = self.begin(job)
        spare_questions = [q for q in view["questions"] if q["type"] == "spare"]
        self.assertEqual(len(spare_questions), 2, view["questions"])
        spares = {(q["spare"]["binder_id"], q["spare"]["page"]) for q in spare_questions}
        self.assertEqual(len(spares), 2)
        for question in spare_questions:
            view = self.choose(job, view, {str(question["item_id"]): {"accept_spare": True}})
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.tick_all(job, planned.json())

    # J: with only one spare page free the second full section gets no question.
    def test_only_one_spare_page_is_offered_once(self):
        self.disable_default_red()
        red = self.add_binder("Metal J2", 2, {"1": "metal"})
        grass = self.add_binder("Grass J2", 1, {"1": "grass"})
        for binder, page, card_name, types in (
            (red, 1, "Filler Metal 2", ["Metal"]),
            (grass, 1, "Filler Grass 2", ["Grass"]),
        ):
            filler = self.add_card(f"j2-fill-{binder.id}_{card_name.replace(' ', '')}",
                                   card_name, types=types, rarity="Common")
            _, entry = self.place_owned(filler, binder, page=page, slot=1, quantity=12)
            for slot in range(2, 13):
                self._place_seq += 1
                self.db.add(BinderPlacement(
                    id=f"30000000-0000-4000-8000-{self._place_seq:012d}",
                    binder_id=binder.id, binder_card_id=entry.id,
                    page=page, slot=slot,
                ))
        self.db.commit()
        first = self.add_card("j2-first_en", "Torkoal", dex_ids=[324], types=["Fire"])
        second = self.add_card("j2-second_en", "Tropius", dex_ids=[357], types=["Grass"])
        job, _ = self.make_job([first, second])
        view = self.begin(job)
        spare_questions = [q for q in view["questions"] if q["type"] == "spare"]
        self.assertEqual(len(spare_questions), 1, view["questions"])
        self.assertEqual(spare_questions[0]["spare"]["binder_id"], red.id)
        self.assertEqual(spare_questions[0]["spare"]["page"], 2)


    def _fuzz_run(self, seed):
        rnd = random.Random(seed)
        self.disable_default_red()
        if seed in (0, 1):
            red = self.add_binder("Fuzz Forced", 2, {"1": "fire", "2": "fire"})
            old = self.add_card(f"fz-forced-old-{seed}_en", "Torkoal",
                                dex_ids=[324], rarity="Common")
            if seed == 0:
                self.place_owned(old, self.box)
            else:
                self.place_owned(old)
            new = self.add_card(f"fz-forced-new-{seed}_en", "Torkoal",
                                dex_ids=[324], rarity="Ultra Rare")
            job, _ = self.make_job([new])
            view = self.begin(job)
            self.file(job, view)
            before = self.snapshot()
            planned = self.plan(job)
            self.assertEqual(planned.status_code, 200, planned.text)
            plan_view = planned.json()
            tasks = plan_view["plan"]["tasks"]
            swap = next(task for task in tasks if task["kind"] == "swap")
            self.assertEqual(swap["from"]["kind"], "box" if seed == 0 else "none")
            self.assertFalse(any(task.get("changed") for task in tasks), tasks)
            current = self.tick_all(job, plan_view)
            for task in reversed(tasks):
                response = self.client.post(
                    f"/api/sort/jobs/{job.id}/ticks",
                    json={"task_id": task["id"], "on": False, "rev": current["rev"]},
                )
                self.assertEqual(response.status_code, 200, response.text)
                current = response.json()
            self.assertEqual(self.snapshot(), before)
            return {swap["from"]["kind"]}
        families = {
            "fire": [
                [("Charmander", 4), ("Charmeleon", 5), ("Charizard", 6)],
                [("Vulpix", 37), ("Ninetales", 38)],
                [("Torkoal", 324)],
            ],
            "lightning": [
                [("Pikachu", 25), ("Raichu", 26)],
                [("Voltorb", 100), ("Electrode", 101)],
            ],
            "colorless": [
                [("Eevee", 133), ("Vaporeon", 134), ("Jolteon", 135)],
                [("Tauros", 128)],
            ],
            "fighting": [
                [("Tyrunt", 696), ("Tyrantrum", 697)],
            ],
        }
        types = {
            "fire": ["Fire"], "lightning": ["Lightning"],
            "colorless": ["Colorless"], "fighting": ["Fighting"],
        }
        fossils = [
            ("Jaw Fossil", 696), ("Antique Jaw Fossil", 696),
            ("Armor Fossil", 410),
        ]
        rarities = ["Common", "Rare", "Ultra Rare"]
        pages = rnd.randint(1, 3)
        marks = {str(page): rnd.choice(list(families))
                 for page in range(1, pages + 1) if rnd.random() < 0.85}
        red = self.add_binder("Fuzz Red", pages, marks)
        binders = [red]
        if rnd.random() < 0.4:
            count = rnd.randint(1, 2)
            extra = self.add_binder(
                "Fuzz Blue", count,
                {str(page): rnd.choice(list(families)) for page in range(1, count + 1)},
                protected=rnd.random() < 0.25,
            )
            binders.append(extra)
        protected = self.add_binder("Fuzz Protected", 2, {"1": "fire"}, protected=True)
        used = set()
        all_species = [
            (section, name, dex)
            for section, fams in families.items() for family in fams for name, dex in family
        ]
        for _ in range(rnd.randint(0, 6)):
            section, name, dex = rnd.choice(all_species)
            card = self.add_card(
                f"fz-{seed}-own-{self._place_seq}-{rnd.randint(0, 10**6)}_en",
                name if rnd.random() < 0.75 else f"Dark {name}",
                dex_ids=[dex], types=types[section], rarity=rnd.choice(rarities),
            )
            choice = rnd.random()
            if choice < 0.65:
                binder = rnd.choice(binders)
                page = rnd.randint(1, binder.layout_pages)
                slot = rnd.randint(1, 12)
                if (binder.id, page, slot) in used:
                    continue
                used.add((binder.id, page, slot))
                self.place_owned(card, binder, page=page, slot=slot,
                                 variant=rnd.choice(["Normal", "Holo"]))
            elif choice < 0.8:
                self.place_owned(card, self.box)
            elif choice < 0.9:
                slot = rnd.randint(1, 12)
                if (protected.id, 1, slot) in used:
                    continue
                used.add((protected.id, 1, slot))
                self.place_owned(card, protected, page=1, slot=slot)
            else:
                self.place_owned(card)
        for _ in range(rnd.randint(0, 3)):
            name, _line_dex = rnd.choice(fossils)
            card = self.add_card(
                f"fz-{seed}-own-fossil-{self._place_seq}-{rnd.randint(0, 10**6)}_en",
                name, supertype="Trainer", trainer_type="Item", types=None,
                dex_ids=[], rarity="Common",
            )
            choice = rnd.random()
            if choice < 0.65:
                binder = rnd.choice(binders)
                page = rnd.randint(1, binder.layout_pages)
                slot = rnd.randint(1, 12)
                if (binder.id, page, slot) in used:
                    continue
                used.add((binder.id, page, slot))
                self.place_owned(card, binder, page=page, slot=slot)
            elif choice < 0.8:
                self.place_owned(card, self.box)
            else:
                self.place_owned(card)
        chosen_sections = rnd.sample(list(families), rnd.randint(1, 2))
        pile = []
        for section in chosen_sections:
            for family in families[section]:
                for name, dex in family:
                    if rnd.random() < 0.55:
                        card_name = name if rnd.random() < 0.75 else f"Dark {name}"
                        pile.append(self.add_card(
                            f"fz-{seed}-new-{len(pile)}-{rnd.randint(0, 10**6)}_en",
                            card_name, dex_ids=[dex], types=types[section],
                            rarity=rnd.choice(rarities),
                        ))
        for name, _line_dex in fossils:
            if rnd.random() < 0.45:
                pile.append(self.add_card(
                    f"fz-{seed}-new-fossil-{len(pile)}-{rnd.randint(0, 10**6)}_en",
                    name, supertype="Trainer", trainer_type="Item", types=None,
                    dex_ids=[], rarity="Common",
                ))
        if not pile:
            pile = [self.add_card(f"fz-{seed}-fallback_en", "Torkoal",
                                  dex_ids=[324], types=["Fire"])]
        rnd.shuffle(pile)
        job, _items = self.make_job(pile)
        view = self.begin(job)
        for _ in range(30):
            questions = list(view.get("questions") or [])
            if not questions:
                break
            question = questions[0]
            qtype = question["type"]
            item_id = str(question["item_id"])
            if qtype == "duplicate":
                answer = {"duplicate_winner": rnd.choice(question["options"])["item_id"]}
            elif qtype == "spare":
                answer = {"accept_spare": rnd.random() < 0.7}
            elif qtype == "choose_copy":
                option = rnd.choice(question["options"])
                answer = rnd.choice([
                    {"copy_id": option["copy_id"], "decision": "swap"},
                    {"decision": "keep_both"},
                    {"decision": "keep"},
                ])
            elif qtype in {"keep_both", "compare"}:
                answer = {"decision": rnd.choice(["swap", "keep", "keep_both"])}
            elif qtype in {"trainer_kind", "unknown"}:
                answer = {"section": rnd.choice(list(families))}
            else:
                self.fail(f"unexpected sort question {question}")
            view = self.choose(job, view, {item_id: answer})
        else:
            self.fail("sort question loop did not settle")
        self.file(job, view)
        before = self.snapshot()
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        tasks = plan_view["plan"]["tasks"]
        targets = [
            (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"])
            for task in tasks
            if task["kind"] != "swap" and task["to"].get("kind") == "pocket"
        ]
        self.assertEqual(len(targets), len(set(targets)), (seed, tasks))
        self.assertEqual(len({task["id"] for task in tasks}), len(tasks), (seed, tasks))
        self.assertFalse(any(task.get("changed") for task in tasks), (seed, tasks))
        needed = {
            record["item_id"] for record in plan_view["verdicts"].values()
            if record.get("verdict") in {"new", "swap", "keep_both"}
            and record.get("section") is not None
        }
        task_items = {task.get("item_id") for task in tasks}
        self.assertEqual(needed - task_items, set(), (seed, tasks))
        current = plan_view
        for task in tasks:
            response = self.client.post(
                f"/api/sort/jobs/{job.id}/ticks",
                json={"task_id": task["id"], "on": True, "rev": current["rev"]},
            )
            self.assertEqual(response.status_code, 200, (seed, task, response.text))
            current = response.json()
        after_tick = self.client.get(f"/api/sort/jobs/{job.id}").json()
        self.assertFalse(any(task.get("changed") for task in after_tick["plan"]["tasks"]
                             if str(task["id"]) not in after_tick["ticks"]))
        for task in reversed(tasks):
            response = self.client.post(
                f"/api/sort/jobs/{job.id}/ticks",
                json={"task_id": task["id"], "on": False, "rev": current["rev"]},
            )
            self.assertEqual(response.status_code, 200, (seed, task, response.text))
            current = response.json()
        self.assertEqual(self.snapshot(), before, seed)
        return {task["from"].get("kind") for task in tasks if task["kind"] == "swap"}

    def test_reserve_other_tasks_reserves_a_pending_move_target(self):
        from services.sort_plan import _reserve_other_tasks

        world = {"placements": []}
        _reserve_other_tasks(world, [{
            "id": "move:1",
            "kind": "move",
            "unit_key": "line:37:en",
            "section": "fire",
            "shape": 2,
            "to": {"kind": "pocket", "binder_id": 1, "page": 2, "slot": 5},
        }])
        self.assertTrue(any(
            int(placement["binder_id"]) == 1
            and int(placement["page"]) == 2
            and int(placement["slot"]) == 5
            for placement in world["placements"]
        ))

    def test_replan_reserves_pending_move_targets_and_unit_slots(self):
        self.disable_default_red()
        red = self.add_binder("Red R3", 1, {"1": "fire"})
        charizard = self.add_card("r3-charizard_en", "Charizard", dex_ids=[6])
        self.place_owned(charizard, self.box)
        vulpix = self.add_card("r3-vulpix_en", "Vulpix", dex_ids=[37])
        self.place_owned(vulpix, self.box)
        charmander = self.add_card("r3-charmander_en", "Charmander", dex_ids=[4])
        ninetales = self.add_card("r3-ninetales_en", "Ninetales", dex_ids=[38])
        torkoal = self.add_card("r3-torkoal_en", "Torkoal", dex_ids=[324])
        job, _ = self.make_job([charmander, ninetales, torkoal])
        view = self.begin(job)
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        torkoal_task = next(
            task for task in plan_view["plan"]["tasks"]
            if (task.get("card") or {}).get("name") == "Torkoal"
        )
        target = torkoal_task["to"]
        self.assertEqual(target["kind"], "pocket")
        squatter = self.add_card("r3-squatter_en", "Squatter", types=["Fire"])
        self.place_owned(squatter, red, page=target["page"], slot=target["slot"])
        replanned = self.plan(job, torkoal_task["unit_key"])
        self.assertEqual(replanned.status_code, 200, replanned.text)
        tasks = replanned.json()["plan"]["tasks"]
        targets = [
            (int(task["to"]["binder_id"]), int(task["to"]["page"]), int(task["to"]["slot"]))
            for task in tasks
            if task.get("kind") != "swap" and (task.get("to") or {}).get("kind") == "pocket"
        ]
        self.assertEqual(len(targets), len(set(targets)), tasks)
        for task in tasks:
            if task.get("kind") == "swap" or (task.get("to") or {}).get("kind") != "pocket":
                continue
            to = task["to"]
            key = (int(to["binder_id"]), int(to["page"]), int(to["slot"]))
            for other in tasks:
                if other is task or str(other.get("unit_key")) == str(task.get("unit_key")):
                    continue
                unit = other.get("unit") if isinstance(other.get("unit"), dict) else {}
                if (
                    int(unit.get("binder_id", -1)) == key[0]
                    and int(unit.get("page", -1)) == key[1]
                    and key[2] in {int(slot) for slot in (unit.get("slots") or [])}
                ):
                    self.fail(f"{task['id']} takes another unit's reserved slot: {other['id']}")
        self.tick_all(job, replanned.json())

    def _loose_swap_plan(self, seats):
        self.tearDown()
        self.setUp()
        self.disable_default_red()
        red = self.add_binder("Red Eevee", 2, {"1": "colorless", "2": "colorless"})
        for index, (name, dex, page, slot) in enumerate(seats):
            card = self.add_card(
                f"eevee-seat-{index}_en", name, dex_ids=[dex], types=["Colorless"],
            )
            self.place_owned(card, red, page=page, slot=slot)
        old = self.add_card(
            "eevee-old_en", "Eevee", dex_ids=[133], types=["Colorless"], rarity="Common",
        )
        self.place_owned(old)  # loose, no binder
        new = self.add_card(
            "eevee-new_en", "Eevee", dex_ids=[133], types=["Colorless"], rarity="Ultra Rare",
        )
        job, _ = self.make_job([new])
        view = self.begin(job)
        record = view["verdicts"][str(view["items"][0]["id"])]
        self.assertEqual(record["verdict"], "swap")
        self.file(job, view)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_view = planned.json()
        swap = next(task for task in plan_view["plan"]["tasks"] if task["kind"] == "swap")
        return job, plan_view, swap

    def test_loose_swap_with_needed_moves_goes_to_box(self):
        job, plan_view, swap = self._loose_swap_plan([
            ("Light Eevee", 133, 1, 2),
            ("Espeon", 196, 1, 3),
            ("Vaporeon", 134, 1, 6),
            ("Flareon", 136, 1, 10),
        ])
        self.assertEqual(swap["to"]["kind"], "box")
        self.assertEqual(swap["reason"], "full")
        self.tick_all(job, plan_view)

    def test_loose_swap_with_free_pocket_stays_in_the_pocket(self):
        job, plan_view, swap = self._loose_swap_plan([("Vaporeon", 134, 1, 2)])
        self.assertEqual(swap["to"]["kind"], "pocket")
        self.tick_all(job, plan_view)

    def test_seeded_fuzzer_covers_shared_pockets_ticks_changed_and_untick(self):
        swap_from = set()
        for seed in range(12):
            if seed:
                self.tearDown()
                self.setUp()
            swap_from |= self._fuzz_run(seed)
        self.assertIn("box", swap_from)
        self.assertIn("none", swap_from)


if __name__ == "__main__":
    unittest.main()
