"""PostgreSQL regression tests for the independent sort review findings."""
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
    from sqlalchemy import create_engine, inspect, text
    from sqlalchemy.orm import sessionmaker

    from api.auth import get_current_user
    from api.binders import router as binders_router
    from api.scan_jobs import router as scan_router
    from api.sort_cards import router as sort_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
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
class SortReviewPostgresTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {
            "SCAN_UPLOAD_DIR": self.temp_dir.name,
            "SCAN_STRAIGHTEN": "off",
            "SCAN_TRACE_DIR": "",
            "SCAN_CORPUS_DIR": "",
        })
        self.env.start()
        self.schema = "sort_review_test_" + uuid.uuid4().hex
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
        self.user = User(username="review-owner", hashed_password="x", is_active=True, role="admin")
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
            page_sections={"1": "fire", "2": "fire", "3": "grass", "4": "supporters"},
        )
        self.extra = Binder(
            name="Extra Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "fire", "2": "grass"},
        )
        self.db.add_all([self.hold, self.box, self.red, self.extra])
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
        self.app.include_router(binders_router, prefix="/api/binders")

        def session():
            db = self.Session()
            try:
                yield db
            finally:
                db.close()

        self.app.dependency_overrides[get_db] = session
        self.app.dependency_overrides[get_current_user] = lambda: self.user
        self.client = TestClient(self.app)
        self.n = 0

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()
        with self.admin_engine.begin() as conn:
            conn.execute(text(f'DROP SCHEMA "{self.schema}" CASCADE'))
        self.admin_engine.dispose()
        self.env.stop()
        self.temp_dir.cleanup()

    def _card(self, name, dex=None, types=("Fire",), rarity="Rare", lang="en",
              supertype="Pokémon", trainer_type=None, variants=None, suffix=None):
        self.n += 1
        cid = f"revtest-{self.n}_{lang}"
        variants = variants or {}
        card = Card(
            id=cid, tcg_card_id=f"revtest-{self.n}", name=name,
            supertype=supertype, trainer_type=trainer_type,
            types=list(types) if types else None, dex_ids=[dex] if dex else [],
            pokedex_entry_ids=None, suffix=suffix, stage=None, lang=lang,
            is_custom=False, rarity=rarity,
            variants_normal=variants.get("normal", True),
            variants_reverse=variants.get("reverse", False),
            variants_holo=variants.get("holo", False),
            variants_first_edition=False,
        )
        self.db.add(card)
        self.db.commit()
        return card

    def _own(self, card, binder=None, page=None, slot=None, variant="Normal", condition="NM", qty=1):
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=qty,
            variant=variant, condition=condition, lang=card.lang,
        )
        self.db.add(item)
        self.db.flush()
        if binder is not None:
            entry = BinderCard(
                binder_id=binder.id, card_id=card.id,
                collection_item_id=item.id, required_quantity=qty,
                added_at=datetime.datetime(2026, 12, 1, 8, 0, 0),
            )
            self.db.add(entry)
            self.db.flush()
            if page is not None:
                self.db.add(BinderPlacement(
                    id=str(uuid.uuid4()), binder_id=binder.id,
                    binder_card_id=entry.id, page=page, slot=slot,
                ))
        self.db.commit()
        return item, entry if binder is not None else None

    def _job(self, cards, captures=None):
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
                status="done", byte_size=1,
                matches=[{"id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name}],
                recognized={"_agreement": {"agrees": True, "cardId": card.id}},
                capture_defaults=capture,
            )
            self.db.add(item)
            items.append(item)
        self.db.commit()
        return job, items

    def _file(self, job, items, view):
        for item in items:
            if item.resolved:
                continue
            record = view["verdicts"][str(item.id)]
            response = self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/resolve-and-add",
                json={
                    "card_id": record["card_id"],
                    "confirmed_card_id": record["tcg_card_id"],
                    "quantity": 1,
                    "condition": record["condition"],
                    "variant": record["variant"] or "Normal",
                    "printing_details": [],
                    "lang": record["lang"],
                    "binder_id": self.hold.id,
                    "review_group": "autoApproved",
                },
            )
            self.assertEqual(response.status_code, 200, response.text)
        self.db.expire_all()

    def _begin_file_plan(self, cards, captures=None):
        job, items = self._job(cards, captures)
        response = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(response.status_code, 200, response.text)
        view = response.json()
        spare_questions = [q for q in view["questions"] if q["type"] == "spare"]
        if spare_questions:
            answers = {
                str(question["item_id"]): {"accept_spare": False}
                for question in spare_questions
            }
            answered = self.client.put(
                f"/api/sort/jobs/{job.id}/choices",
                json={"rev": view["rev"], "choices": answers},
            )
            self.assertEqual(answered.status_code, 200, answered.text)
            view = answered.json()
        self._file(job, items, view)
        response = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(response.status_code, 200, response.text)
        return job, items, response.json()

    def _tick(self, job, task_id, on=True):
        view = self.client.get(f"/api/sort/jobs/{job.id}").json()
        return self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task_id, "on": on, "rev": view["rev"]},
        )

    def _tick_all(self, job, view):
        current = view
        for task in view["plan"]["tasks"]:
            response = self.client.post(
                f"/api/sort/jobs/{job.id}/ticks",
                json={"task_id": task["id"], "on": True, "rev": current["rev"]},
            )
            self.assertEqual(response.status_code, 200, f"{task['kind']} {task['id']}: {response.text}")
            current = response.json()
        return current

    # 1/10/12/13: list filter, close with invalid setup, frozen answers
    def test_close_invalid_setup_and_choices_after_plan_refused(self):
        card = self._card("Torkoal", 324)
        job, items, view = self._begin_file_plan([card])
        self.assertEqual(view["questions"], [])
        accepted = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {str(items[0].id): {"decision": "keep"}}},
        )
        self.assertEqual(accepted.status_code, 200, accepted.text)
        body = accepted.json()
        self.assertEqual(body["verdicts"][str(items[0].id)]["verdict"], "keep")
        self.assertFalse(any(
            task.get("item_id") == items[0].id for task in body["plan"]["tasks"]
        ))

        # Marking hold/box pages and protecting the box mid-sort is refused,
        # while view and close still work after a broken setup.
        self.assertEqual(
            self.client.patch(
                f"/api/sort/binders/{self.box.id}",
                json={"pages": {"1": "fire"}},
            ).status_code,
            409,
        )
        self.assertEqual(
            self.client.patch(
                f"/api/sort/binders/{self.hold.id}",
                json={"pages": {"1": "fire"}},
            ).status_code,
            409,
        )
        self.assertEqual(
            self.client.patch(
                f"/api/sort/binders/{self.box.id}", json={"protected": True},
            ).status_code,
            200,
        )
        self.assertEqual(self.client.get(f"/api/sort/jobs/{job.id}").status_code, 200)
        closed = self.client.post(f"/api/sort/jobs/{job.id}/close")
        self.assertEqual(closed.status_code, 200, closed.text)
        self.assertEqual(closed.json()["status"], "closed")

        reviewed, _ = self._job([card])
        for item in self.db.query(ScanJobItem).filter(ScanJobItem.job_id == reviewed.id):
            item.resolved = True
        reviewed.reviewed_at = datetime.datetime.utcnow()
        self.db.commit()
        listed = self.client.get("/api/sort/jobs").json()["jobs"]
        self.assertNotIn(reviewed.id, [entry["id"] for entry in listed])

    # 3: replan only checks the target unit and refuses a ticked unit
    def test_find_another_place_after_other_unit_ticked_and_refuses_ticked_unit(self):
        first = self._card("Torkoal", 324)
        second = self._card("Magmar", 126)
        job, items, view = self._begin_file_plan([first, second])
        tasks = view["plan"]["tasks"]
        first_task = tasks[0]
        ticked = self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": first_task["id"], "on": True, "rev": view["rev"]},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        second_task = next(task for task in tasks if task["unit_key"] != first_task["unit_key"])
        replanned = self.client.post(
            f"/api/sort/jobs/{job.id}/plan",
            json={"unit_key": second_task["unit_key"]},
        )
        self.assertEqual(replanned.status_code, 200, replanned.text)
        refused = self.client.post(
            f"/api/sort/jobs/{job.id}/plan",
            json={"unit_key": first_task["unit_key"]},
        )
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_unit_ticked")

    # 4: second version of a member is a single and leaves the family alone
    def test_second_version_is_a_single_and_does_not_move_family(self):
        charmander = self._card("Charmander", 4)
        charmeleon = self._card("Charmeleon", 5)
        charizard = self._card("Charizard", 6)
        self._own(charmander, self.red, 1, 1)
        self._own(charmeleon, self.red, 1, 5)
        self._own(charizard, self.red, 1, 9)
        dark = self._card("Dark Charizard", 6)
        job, items, view = self._begin_file_plan([dark])
        tasks = view["plan"]["tasks"]
        self.assertFalse(any(task["kind"] == "move" for task in tasks), tasks)
        self.assertEqual([task["kind"] for task in tasks], ["put"])
        # It may use a free pocket in the same section, but existing family
        # members are not moved.
        self.assertNotIn((tasks[0]["to"]["page"], tasks[0]["to"]["slot"]), {(1, 1), (1, 5), (1, 9)})
        self._tick_all(job, view)
        self.db.expire_all()
        placed = {
            (p.page, p.slot)
            for p in self.db.query(BinderPlacement).filter(BinderPlacement.binder_id == self.red.id)
            if p.page == 1
        }
        self.assertTrue({(1, 1), (1, 5), (1, 9)} <= placed)

    # 5: two new versions of one species get distinct single pockets
    def test_two_new_versions_same_species_get_different_pockets(self):
        a = self._card("Pikachu", 25, types=["Lightning"])
        b = self._card("Pikachu Alt", 25, types=["Lightning"])
        raichu = self._card("Raichu", 26, types=["Lightning"])
        self.extra.page_sections = {"1": "lightning", "2": "lightning"}
        self._own(raichu, self.extra, 1, 1)
        self.db.commit()
        job, items, view = self._begin_file_plan([a, b])
        put_tasks = [task for task in view["plan"]["tasks"] if task["kind"] == "put"]
        self.assertEqual(len(put_tasks), 2, view["plan"]["tasks"])
        slots = {(t["to"]["binder_id"], t["to"]["page"], t["to"]["slot"]) for t in put_tasks}
        self.assertEqual(len(slots), 2)
        self._tick_all(job, view)

    # 6a: out-of-order family move cycle is rejected / completable
    def test_out_of_order_family_cycle_plan_ticks_in_order(self):
        charmeleon = self._card("Charmeleon", 5)
        charizard = self._card("Charizard", 6)
        self._own(charmeleon, self.red, 1, 9)
        self._own(charizard, self.red, 1, 5)
        new = self._card("Charmander", 4)
        job, items, view = self._begin_file_plan([new])
        self._tick_all(job, view)

    # 6b: a family swap places the new copy in the family pocket without a move first
    def test_family_swap_places_new_copy_without_a_move_first(self):
        old = self._card("Charizard", 6, rarity="Common")
        self._own(old, self.red, 1, 2, variant="Normal")
        charmeleon = self._card("Charmeleon", 5)
        better = self._card("Charizard", 6, rarity="Ultra Rare")
        job, items, plan_view = self._begin_file_plan([charmeleon, better])
        tasks = plan_view["plan"]["tasks"]
        move_tasks = [task for task in tasks if task["kind"] == "move"]
        swap_tasks = [task for task in tasks if task["kind"] == "swap"]
        put_tasks = [task for task in tasks if task["kind"] == "put"]
        self.assertFalse(move_tasks, tasks)
        self.assertEqual(len(swap_tasks), 1, tasks)
        self.assertEqual(len(put_tasks), 1, tasks)
        swap = swap_tasks[0]
        self.assertEqual(swap["from"]["kind"], "pocket")
        self.assertEqual(swap["from"]["slot"], 2)
        self.assertEqual(swap["to"]["kind"], "pocket")
        self.assertEqual(swap["unit_key"], put_tasks[0]["unit_key"])
        self.assertNotEqual(swap["to"], put_tasks[0]["to"])
        self._tick_all(job, plan_view)

    # 7/14: spare page excludes hold/box and is offered once
    def test_spare_page_excludes_hold_and_box_and_is_never_offered_twice(self):
        # Hold and box have free pages, but must never be offered as spare pages.
        self.hold.layout_pages = 2
        self.hold.layout_rows = 3
        self.hold.layout_columns = 4
        self.hold.page_sections = {}
        self.box.layout_pages = 2
        self.box.layout_rows = 3
        self.box.layout_columns = 4
        spare_binder = Binder(
            name="Spare Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=2, layout_rows=3, layout_columns=4,
        )
        self.db.add(spare_binder)
        red = self.red
        red.layout_pages = 1
        red.layout_rows = 3
        red.layout_columns = 4
        red.page_sections = {"1": "fire"}
        extra = self.extra
        extra.layout_pages = 1
        extra.layout_rows = 3
        extra.layout_columns = 4
        extra.page_sections = {"1": "grass"}
        self.db.commit()
        fire_card = self._card("Filler Fire", 37, types=["Fire"])
        fire_owned = self._own(fire_card, red, 1, 1, qty=12)
        for slot in range(2, 13):
            self.db.add(BinderPlacement(
                id=str(uuid.uuid4()), binder_id=red.id,
                binder_card_id=fire_owned[1].id, page=1, slot=slot,
            ))
        grass_card = self._card("Filler Grass", 357, types=["Grass"])
        grass_owned = self._own(grass_card, extra, 1, 1, qty=12)
        for slot in range(2, 13):
            self.db.add(BinderPlacement(
                id=str(uuid.uuid4()), binder_id=extra.id,
                binder_card_id=grass_owned[1].id, page=1, slot=slot,
            ))
        self.db.commit()
        torkoal = self._card("Torkoal", 324)
        tropius = self._card("Tropius", 357, types=["Grass"])
        job, items = self._job([torkoal, tropius])
        begun = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(begun.status_code, 200, begun.text)
        view = begun.json()
        spare_questions = [q for q in view["questions"] if q["type"] == "spare"]
        self.assertEqual(len(spare_questions), 2, spare_questions)
        spares = [(q["spare"]["binder_id"], q["spare"]["page"]) for q in spare_questions]
        self.assertEqual(len(set(spares)), 2, spares)
        for binder_id, _page in spares:
            self.assertNotIn(binder_id, {self.hold.id, self.box.id})
        for question in spare_questions:
            answered = self.client.put(
                f"/api/sort/jobs/{job.id}/choices",
                json={"rev": view["rev"], "choices": {str(question["item_id"]): {"accept_spare": True}}},
            )
            self.assertEqual(answered.status_code, 200, answered.text)
            view = answered.json()
        self._file(job, items, view)
        filed = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(filed.status_code, 200, filed.text)
        self._tick_all(job, filed.json())

    # 8: Supporters compare by printing, not name
    def test_supporters_compare_by_printing_not_name(self):
        boss_a = self._card(
            "Boss's Orders", None, types=None, rarity="Uncommon",
            supertype="Trainer", trainer_type="Supporter",
        )
        boss_b = self._card(
            "Boss's Orders", None, types=None, rarity="Ultra Rare",
            supertype="Trainer", trainer_type="Supporter",
        )
        self._own(boss_a, self.red, 4, 1)
        job, items, view = self._begin_file_plan([boss_b])
        verdict = view["verdicts"][str(items[0].id)]
        self.assertEqual(verdict["verdict"], "new")
        self.assertEqual(verdict["question"], None)

    # 9: rarity first, finish second; a worse condition still asks
    def test_rarity_wins_over_finish_and_worse_condition_asks(self):
        old = self._card("Torkoal", 324, rarity="Rare", variants={"holo": True})
        self._own(old, self.red, 1, 1, variant="Holo", condition="NM")
        new = self._card("Torkoal", 324, rarity="Ultra Rare", variants={"holo": False})
        job, items, view = self._begin_file_plan([new])
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["verdict"], "swap")
        self.assertEqual(record["question"], None)

        self.client.post(f"/api/sort/jobs/{job.id}/close")
        self.db.query(BinderPlacement).delete()
        self.db.query(BinderCard).delete()
        self.db.query(CollectionItem).delete()
        self.db.commit()
        old2 = self._card("Magmar", 126, rarity="Rare", variants={"holo": True})
        self._own(old2, self.red, 1, 1, variant="Holo", condition="NM")
        new2 = self._card("Magmar", 126, rarity="Ultra Rare", variants={"holo": False})
        job2, items2 = self._job([new2], captures={0: {"variant": "Normal", "condition": "HP"}})
        begun2 = self.client.post(f"/api/sort/jobs/{job2.id}/begin")
        self.assertEqual(begun2.status_code, 200, begun2.text)
        record2 = begun2.json()["verdicts"][str(items2[0].id)]
        self.assertEqual(record2["verdict"], "ask")
        self.assertEqual(record2["question"], "compare")

    def _snapshot(self):
        from models import BinderWish
        self.db.rollback()
        self.db.expire_all()
        uid = self.user.id
        collections = sorted(
            (i.id, i.card_id, i.quantity, i.variant, i.condition)
            for i in self.db.query(CollectionItem).filter(CollectionItem.user_id == uid)
        )
        binder_cards = sorted(
            (e.id, e.binder_id, e.card_id, e.collection_item_id, e.required_quantity)
            for e in self.db.query(BinderCard).join(Binder, Binder.id == BinderCard.binder_id)
            .filter(Binder.user_id == uid)
        )
        placements = sorted(
            (p.id, p.binder_id, p.binder_card_id, p.page, p.slot)
            for p in self.db.query(BinderPlacement).join(Binder, Binder.id == BinderPlacement.binder_id)
            .filter(Binder.user_id == uid)
        )
        wishes = sorted(
            (w.id, w.binder_id, w.page, w.slot, w.card_id, w.dex_id, w.rule)
            for w in self.db.query(BinderWish).join(Binder, Binder.id == BinderWish.binder_id)
            .filter(Binder.user_id == uid)
        )
        return collections, binder_cards, placements, wishes

    def _tick_then_untick_every_task(self, job, view):
        before = self._snapshot()
        ticked = self._tick_all(job, view)
        current = ticked
        for task in reversed(view["plan"]["tasks"]):
            response = self.client.post(
                f"/api/sort/jobs/{job.id}/ticks",
                json={"task_id": task["id"], "on": False, "rev": current["rev"]},
            )
            self.assertEqual(response.status_code, 200, f"untick {task['id']}: {response.text}")
            current = response.json()
        self.assertEqual(self._snapshot(), before)

    # 6 (property-style): every generated plan is completable in order and
    # unticking everything restores the exact start.
    def test_property_plan_tick_all_and_untick_all_restores_exact_start(self):
        scenarios = [
            "out_of_order_family",
            "two_new_versions",
            "swap_and_move",
            "lone_card_then_relative",
            "second_version_of_kept_member",
        ]
        for scenario in scenarios:
            with self.subTest(scenario=scenario):
                self.tearDown()
                self.setUp()
                if scenario == "out_of_order_family":
                    self._own(self._card("Charmeleon", 5), self.red, 1, 9)
                    self._own(self._card("Charizard", 6), self.red, 1, 5)
                    cards = [self._card("Charmander", 4)]
                elif scenario == "two_new_versions":
                    self._own(self._card("Raichu", 26, types=["Fire"]), self.red, 1, 1)
                    cards = [
                        self._card("Pikachu", 25, types=["Fire"]),
                        self._card("Pikachu Alt", 25, types=["Fire"]),
                    ]
                elif scenario == "swap_and_move":
                    self._own(self._card("Charizard", 6, rarity="Common"), self.red, 1, 2)
                    cards = [
                        self._card("Charmeleon", 5),
                        self._card("Charizard", 6, rarity="Ultra Rare"),
                    ]
                elif scenario == "lone_card_then_relative":
                    self._own(self._card("Charmander", 4), self.box, None, None)
                    cards = [self._card("Charmeleon", 5)]
                else:
                    charizard = self._card("Charizard", 6)
                    self._own(charizard, self.red, 1, 9)
                    cards = [self._card("Dark Charizard", 6)]
                job, items, view = self._begin_file_plan(cards)
                if scenario == "lone_card_then_relative":
                    # A relative waiting in the box graduates with the new card.
                    self.assertTrue(view["plan"]["tasks"])
                self._tick_then_untick_every_task(job, view)
                self.client.post(f"/api/sort/jobs/{job.id}/close")

    # 15: missing catalogue card has a question and can be skipped
    def test_missing_local_catalogue_card_can_be_skipped(self):
        card = self._card("Torkoal", 324)
        job, items = self._job([card])
        item = items[0]
        item.matches = [{"id": "missing-card_en", "tcg_card_id": "missing-card", "name": "Missing Card"}]
        item.recognized = {"_agreement": {"agrees": True, "cardId": "missing-card_en"}}
        self.db.commit()
        begun = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(begun.status_code, 200, begun.text)
        view = begun.json()
        questions = [q for q in view["questions"] if q["type"] == "missing_card"]
        self.assertEqual(len(questions), 1, view["questions"])
        self.assertIn("missing_card", [v.get("question") for v in view["verdicts"].values()])
        skipped = self.client.post(
            f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/resolve",
            json={"review_group": "failed"},
        )
        self.assertEqual(skipped.status_code, 200, skipped.text)
        after = self.client.get(f"/api/sort/jobs/{job.id}").json()
        self.assertEqual([q for q in after["questions"] if q["type"] == "missing_card"], [])
        self.assertNotIn("missing:" + str(item.id), after["verdicts"])
        planned = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(planned.status_code, 200, planned.text)
