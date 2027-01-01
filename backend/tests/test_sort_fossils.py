"""Fossil Items as the first step of their Pokémon family."""
import datetime
import json
import unittest
from types import SimpleNamespace

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.scan_jobs import router as scan_router
    from api.sort_cards import router as sort_router
    from api.sort_organise import router as organise_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
    )
    from services.card_sections import classify

    FOSSIL_DEPS = True
except ModuleNotFoundError:
    FOSSIL_DEPS = False


def card_fields(card_id, name, **overrides):
    fields = {
        "id": card_id,
        "tcg_card_id": card_id.rsplit("_", 1)[0],
        "name": name,
        "supertype": "Pokémon",
        "trainer_type": None,
        "types": ["Fighting"],
        "dex_ids": [],
        "pokedex_entry_ids": None,
        "suffix": None,
        "stage": None,
        "lang": "en",
        "is_custom": False,
        "rarity": "Common",
    }
    fields.update(overrides)
    return fields


@unittest.skipUnless(FOSSIL_DEPS, "backend test dependencies are not installed")
class FossilClassifyTests(unittest.TestCase):
    def test_species_fossils_classify_but_generic_fossils_stay_items(self):
        cases = {
            "Antique Jaw Fossil": ("696", "fossil:696"),
            "Jaw Fossil": ("696", "fossil:696"),
            "Antique Armor Fossil": ("410", "fossil:410"),
            "Armor Fossil": ("410", "fossil:410"),
            "Antique Helix Fossil": ("138", "fossil:138"),
            "Antique Dome Fossil": ("140", "fossil:140"),
            "Antique Skull Fossil": ("408", "fossil:408"),
            "Antique Cover Fossil": ("564", "fossil:564"),
            "Antique Plume Fossil": ("566", "fossil:566"),
            "Antique Root Fossil": ("345", "fossil:345"),
            "Antique Claw Fossil": ("347", "fossil:347"),
            "Antique Sail Fossil": ("698", "fossil:698"),
            "Old Amber": ("142", "fossil:142"),
            "Antique Old Amber": ("142", "fossil:142"),
        }
        for name, expected in cases.items():
            with self.subTest(name=name):
                card = SimpleNamespace(
                    name=name, supertype="Trainer", trainer_type="Item",
                    types=None, dex_ids=[], lang="en", rarity="Common",
                    suffix=None, tcg_card_id=None, stage=None,
                )
                facts = classify(card)
                self.assertEqual((facts.section, facts.line_id, facts.member_key), ("items", *expected))
                self.assertTrue(facts.fossil)
        for name in (
            "Unidentified Fossil", "Rare Fossil", "Fossilized Bird",
            "Fossilized Fish", "Fossilized Drake", "Fossilized Dino",
        ):
            with self.subTest(name=name):
                card = SimpleNamespace(
                    name=name, supertype="Trainer", trainer_type="Item",
                    types=None, dex_ids=[], lang="en", rarity="Common",
                    suffix=None, tcg_card_id=None, stage=None,
                )
                facts = classify(card)
                self.assertEqual(facts.section, "items")
                self.assertIsNone(facts.line_id)
                self.assertFalse(facts.fossil)


@unittest.skipUnless(FOSSIL_DEPS, "backend test dependencies are not installed")
class FossilSortFlowTests(unittest.TestCase):
    def setUp(self):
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
        self.user = User(username="fossil-owner", hashed_password="x", is_active=True)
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
            layout_pages=4, layout_rows=3, layout_columns=4, page_sections={},
        )
        self.black = Binder(
            name="Black Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "fighting", "2": "items", "3": "metal"},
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
        self.app.include_router(sort_router, prefix="/api/sort")
        self.app.include_router(scan_router, prefix="/api/cards")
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
        self._placement_seq = 0

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()

    # ── helpers ──────────────────────────────────────────────────────────

    def add_card(self, card_id, name, **overrides):
        card = Card(**card_fields(card_id, name, **overrides))
        self.db.add(card)
        self.db.commit()
        return card

    def fossil_card(self, card_id, name):
        return self.add_card(
            card_id, name, supertype="Trainer", trainer_type="Item",
            types=None, dex_ids=[],
        )

    def place_owned(self, card, binder, page=1, slots=(), quantity=None):
        if quantity is None:
            quantity = max(len(slots), 1)
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=quantity,
            variant="Normal", condition="NM", lang=card.lang,
        )
        self.db.add(item)
        self.db.flush()
        entry = BinderCard(
            binder_id=binder.id, card_id=card.id,
            collection_item_id=item.id, required_quantity=quantity,
        )
        self.db.add(entry)
        self.db.flush()
        for slot in slots:
            self._placement_seq += 1
            self.db.add(BinderPlacement(
                id=f"00000000-0000-4000-8000-{self._placement_seq:012d}",
                binder_id=binder.id, binder_card_id=entry.id,
                page=page, slot=slot,
            ))
        self.db.commit()
        return item

    def make_job(self, cards):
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
            item = ScanJobItem(
                job_id=job.id, user_id=self.user.id, position=position,
                status="done", byte_size=100,
                matches=[{
                    "id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name,
                }],
                recognized={"_agreement": {"agrees": True, "cardId": card.id}},
                capture_defaults={"variant": "Normal", "condition": "NM"},
            )
            self.db.add(item)
            items.append(item)
        self.db.flush()
        for item in items:
            card = self.db.query(Card).filter(Card.id == item.matches[0]["id"]).one()
            collection = CollectionItem(
                user_id=self.user.id, card_id=card.id, quantity=1,
                variant="Normal", condition="NM", lang=card.lang,
            )
            self.db.add(collection)
            self.db.flush()
            self.db.add(BinderCard(
                binder_id=self.hold.id, card_id=card.id,
                collection_item_id=collection.id, required_quantity=1,
            ))
            item.resolved = True
            item.confirmed_card_id = card.id
            item.review_outcome = {
                "result": "added",
                "group": "autoApproved",
                "cardId": card.id,
                "name": card.name,
                "options": {},
                "undo": {
                    "collection": {
                        "item_id": collection.id, "quantity": 1, "created": True,
                        "card_id": card.id, "variant": "Normal", "condition": "NM",
                        "lang": card.lang, "purchase_price": None,
                        "printing_details": [],
                    },
                    "binder": None,
                },
            }
        self.db.commit()
        return job, items

    def begin(self, job):
        response = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def plan(self, job):
        response = self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def tick_all(self, job, plan_view):
        current = plan_view
        for task in plan_view["plan"]["tasks"]:
            response = self.client.post(
                f"/api/sort/jobs/{job.id}/ticks",
                json={"task_id": task["id"], "on": True, "rev": current["rev"]},
            )
            self.assertEqual(response.status_code, 200, response.text)
            current = response.json()
        return current

    def organise_start(self, binder_ids, sections, **overrides):
        body = {
            "binder_ids": binder_ids, "sections": sections,
            "special_copy_ids": [], "answers": {}, "add_wishes": True,
        }
        body.update(overrides)
        response = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def organise_tick_all(self, started):
        rev = started["rev"]
        remaining = list(started["tasks"])
        done = set()
        while remaining:
            task = next(
                (entry for entry in remaining
                 if all(str(blocker) in done for blocker in (entry.get("after") or []))),
                None,
            )
            if task is None:
                task = remaining[0]
            response = self.client.post(
                "/api/sort/organise/ticks",
                json={"task_id": task["id"], "on": True, "rev": rev},
            )
            self.assertEqual(response.status_code, 200, response.text)
            done.add(str(task["id"]))
            remaining.remove(task)
            rev = response.json()["rev"]
        return rev

    @staticmethod
    def tasks_by_member(tasks):
        by_member = {}
        for task in tasks:
            if task.get("to", {}).get("kind") != "pocket":
                continue
            by_member[str(task.get("member_key"))] = task
        return by_member

    def assert_column(self, tasks, *, member_order, page=None, binder_id=None):
        self.assertEqual(len(tasks), len(member_order), tasks)
        slots = []
        for member_key in member_order:
            task = next(
                task for task in tasks
                if str(task.get("member_key")) == member_key
            )
            self.assertEqual(task["to"]["kind"], "pocket", task)
            self.assertEqual(task["section"], "fighting" if "fossil:696" in member_order or "fossil:410" in member_order else task["section"])
            if page is not None:
                self.assertEqual(task["to"]["page"], page, task)
            if binder_id is not None:
                self.assertEqual(task["to"]["binder_id"], binder_id, task)
            slots.append(int(task["to"]["slot"]))
        self.assertEqual(sorted(slots), [slots[0], slots[0] + 4, slots[0] + 8], slots)
        self.assertEqual(slots[1], slots[0] + 4, slots)
        self.assertEqual(slots[2], slots[0] + 8, slots)
        targets = [
            (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"])
            for task in tasks
        ]
        self.assertEqual(len(targets), len(set(targets)), tasks)

    # ── 1. Jaw Fossil + Tyrunt + Tyrantrum column ────────────────────────

    def test_jaw_fossil_tyrunt_tyrantrum_form_a_three_card_column_new_scan(self):
        fossil = self.fossil_card("fossil-jaw_en", "Antique Jaw Fossil")
        tyrunt = self.add_card("fossil-tyrunt_en", "Tyrunt", dex_ids=[696])
        tyrantrum = self.add_card("fossil-tyrantrum_en", "Tyrantrum", dex_ids=[697])
        job, items = self.make_job([fossil, tyrunt, tyrantrum])
        view = self.begin(job)
        for item in items:
            record = view["verdicts"][str(item.id)]
            self.assertEqual(record["verdict"], "new", record)
            self.assertEqual(record["section"], "fighting", record)
            self.assertEqual(record["line_id"], "696", record)
        records = [view["verdicts"][str(item.id)] for item in items]
        self.assertIn("fossil:696", [record["member_key"] for record in records])
        planned = self.plan(job)
        tasks = planned["plan"]["tasks"]
        self.assertEqual(len(tasks), 3, tasks)
        self.assertTrue(all(task["section"] == "fighting" for task in tasks), tasks)
        self.assert_column(
            tasks, member_order=["fossil:696", "696", "697"],
            page=1, binder_id=self.black.id,
        )
        self.tick_all(job, planned)
        self.db.expire_all()
        self.assertEqual(self.db.query(BinderWish).count(), 0)
        placements = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == self.black.id,
            BinderPlacement.page == 1,
        ).all()
        self.assertEqual(len(placements), 3)

    def test_jaw_fossil_tyrunt_tyrantrum_form_a_three_card_column_organise(self):
        fossil = self.fossil_card("orgf-jaw_en", "Antique Jaw Fossil")
        tyrunt = self.add_card("orgf-tyrunt_en", "Tyrunt", dex_ids=[696])
        tyrantrum = self.add_card("orgf-tyrantrum_en", "Tyrantrum", dex_ids=[697])
        self.place_owned(fossil, self.red, page=1, slots=(1,))
        self.place_owned(tyrunt, self.red, page=2, slots=(1,))
        self.place_owned(tyrantrum, self.red, page=3, slots=(1,))
        started = self.organise_start(
            [self.red.id], ["fighting", "items"],
        )
        tasks = started["tasks"]
        family_tasks = [task for task in tasks if task["section"] == "fighting"]
        self.assertEqual(len(family_tasks), 3, tasks)
        self.assert_column(
            family_tasks, member_order=["fossil:696", "696", "697"],
            page=1, binder_id=self.black.id,
        )
        self.organise_tick_all(started)
        self.db.expire_all()
        placements = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == self.black.id,
            BinderPlacement.page == 1,
        ).all()
        self.assertEqual(len(placements), 3)
        self.assertEqual(len({placement.slot for placement in placements}), 3)

    def test_armor_fossil_line_is_a_three_card_column(self):
        fossil = self.fossil_card("orgf-armor_en", "Armor Fossil")
        shieldon = self.add_card(
            "orgf-shieldon_en", "Shieldon", dex_ids=[410], types=["Metal"],
        )
        bastiodon = self.add_card(
            "orgf-bastiodon_en", "Bastiodon", dex_ids=[411], types=["Metal"],
        )
        self.place_owned(fossil, self.red, page=1, slots=(2,))
        self.place_owned(shieldon, self.red, page=2, slots=(1,))
        self.place_owned(bastiodon, self.red, page=2, slots=(2,))
        started = self.organise_start(
            [self.red.id], ["metal", "items"],
        )
        tasks = started["tasks"]
        family_tasks = [task for task in tasks if task["section"] == "metal"]
        self.assertEqual(len(family_tasks), 3, tasks)
        by_member = self.tasks_by_member(family_tasks)
        slots = [int(by_member[key]["to"]["slot"]) for key in ("fossil:410", "410", "411")]
        self.assertEqual(slots, [slots[0], slots[0] + 4, slots[0] + 8], slots)
        for task in family_tasks:
            self.assertEqual(task["to"]["binder_id"], self.black.id)
            self.assertEqual(task["to"]["page"], 3)
        self.organise_tick_all(started)

    # ── 2. already-filed pair reshaped by Organise ───────────────────────

    def test_organise_reshapes_already_filed_pair_with_fossil_binder_source(self):
        fossil = self.fossil_card("orgf-pair-fossil_en", "Jaw Fossil")
        tyrunt = self.add_card("orgf-pair-tyrunt_en", "Tyrunt", dex_ids=[696])
        tyrantrum = self.add_card("orgf-pair-tyrantrum_en", "Tyrantrum", dex_ids=[697])
        self.place_owned(tyrunt, self.black, page=1, slots=(1,))
        self.place_owned(tyrantrum, self.black, page=1, slots=(2,))
        self.place_owned(fossil, self.red, page=1, slots=(1,))
        started = self.organise_start([self.red.id], ["fighting"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 3, tasks)
        self.assert_column(
            tasks, member_order=["fossil:696", "696", "697"],
            page=1, binder_id=self.black.id,
        )
        self.organise_tick_all(started)
        self.db.expire_all()
        placements = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == self.black.id,
            BinderPlacement.page == 1,
        ).all()
        self.assertEqual(len(placements), 3)
        self.assertEqual(len({p.slot for p in placements}), 3)

    def test_organise_reshapes_pair_when_family_binder_is_the_source(self):
        fossil = self.fossil_card("orgf-pair2-fossil_en", "Antique Jaw Fossil")
        tyrunt = self.add_card("orgf-pair2-tyrunt_en", "Tyrunt", dex_ids=[696])
        tyrantrum = self.add_card("orgf-pair2-tyrantrum_en", "Tyrantrum", dex_ids=[697])
        self.place_owned(tyrunt, self.black, page=1, slots=(1,))
        self.place_owned(tyrantrum, self.black, page=1, slots=(2,))
        self.place_owned(fossil, self.black, page=2, slots=(1,))
        started = self.organise_start(
            [self.black.id], ["fighting", "items"],
        )
        tasks = started["tasks"]
        family_tasks = [task for task in tasks if task["section"] == "fighting"]
        self.assertEqual(len(family_tasks), 3, tasks)
        self.assert_column(
            family_tasks, member_order=["fossil:696", "696", "697"],
            page=1, binder_id=self.black.id,
        )
        self.organise_tick_all(started)
        self.db.expire_all()
        placements = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == self.black.id,
            BinderPlacement.page == 1,
        ).all()
        self.assertEqual(len(placements), 3)
        self.assertEqual(len({p.slot for p in placements}), 3)

    # ── 3. fossil alone, generic fossils and spare fossils go to Items ───

    def test_fossil_alone_goes_to_items_new_scan_and_organise(self):
        fossil = self.fossil_card("fossil-alone_en", "Antique Jaw Fossil")
        job, items = self.make_job([fossil])
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["section"], "items", record)
        self.assertIsNone(record["line_id"], record)
        planned = self.plan(job)
        tasks = planned["plan"]["tasks"]
        self.assertEqual(len(tasks), 1, tasks)
        self.assertEqual(tasks[0]["section"], "items")
        self.assertEqual(tasks[0]["to"]["binder_id"], self.black.id)
        self.assertEqual(tasks[0]["to"]["page"], 2)
        self.tick_all(job, planned)
        self.db.expire_all()
        self.assertEqual(self.db.query(BinderWish).count(), 0)

        # Same in Organise: the lone fossil is an Item, not a lone family member
        # sent to the Singles box.
        self.db.query(BinderWish).delete()
        self.db.commit()
        fossil2 = self.fossil_card("orgf-alone_en", "Armor Fossil")
        self.place_owned(fossil2, self.red, page=1, slots=(1,))
        started = self.organise_start(
            [self.red.id], ["fighting", "metal", "items"],
        )
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 1, tasks)
        self.assertEqual(tasks[0]["section"], "items")
        self.assertEqual(tasks[0]["to"]["binder_id"], self.black.id)
        self.assertEqual(tasks[0]["to"]["page"], 2)
        self.assertNotEqual(tasks[0]["to"]["binder_id"], self.box.id)
        self.organise_tick_all(started)
        self.db.expire_all()
        self.assertEqual(self.db.query(BinderWish).count(), 0)

    def test_generic_fossils_remain_items_even_with_owned_family(self):
        tyrunt = self.add_card("orgf-gen-tyrunt_en", "Tyrunt", dex_ids=[696])
        tyrantrum = self.add_card("orgf-gen-tyrantrum_en", "Tyrantrum", dex_ids=[697])
        self.place_owned(tyrunt, self.black, page=1, slots=(1,))
        self.place_owned(tyrantrum, self.black, page=1, slots=(2,))
        generic = self.fossil_card("orgf-generic_en", "Unidentified Fossil")
        job, items = self.make_job([generic])
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["section"], "items", record)
        self.assertIsNone(record["line_id"], record)
        planned = self.plan(job)
        tasks = planned["plan"]["tasks"]
        item_tasks = [task for task in tasks if task["section"] == "items"]
        self.assertEqual(len(item_tasks), 1, tasks)
        self.assertEqual(item_tasks[0]["to"]["page"], 2)
        self.assertEqual(item_tasks[0]["to"]["binder_id"], self.black.id)

    def test_spare_fossil_copy_goes_to_items(self):
        # New scan: one print joins the family, another print is an Item.
        tyrunt = self.add_card("orgf-spare-tyrunt_en", "Tyrunt", dex_ids=[696])
        self.place_owned(tyrunt, self.black, page=1, slots=(1,))
        first = self.fossil_card("fossil-spare-a_en", "Jaw Fossil")
        second = self.fossil_card("fossil-spare-b_en", "Antique Jaw Fossil")
        job, items = self.make_job([first, second])
        view = self.begin(job)
        records = [view["verdicts"][str(item.id)] for item in items]
        sections = sorted(record["section"] for record in records)
        self.assertEqual(sections, ["fighting", "items"], records)
        planned = self.plan(job)
        tasks = planned["plan"]["tasks"]
        item_tasks = [task for task in tasks if task["section"] == "items"]
        self.assertEqual(len(item_tasks), 1, tasks)
        self.assertEqual(item_tasks[0]["to"]["binder_id"], self.black.id)
        self.assertEqual(item_tasks[0]["to"]["page"], 2)
        self.assertEqual(item_tasks[0]["to"]["kind"], "pocket")

        # Organise: same split for two fossil copies in the source binder.
        self.db.rollback()
        self.db.query(BinderPlacement).delete()
        self.db.query(BinderCard).delete()
        self.db.query(CollectionItem).delete()
        self.db.query(BinderWish).delete()
        self.db.commit()
        fossil_a = self.fossil_card("orgf-spare-a_en", "Jaw Fossil")
        fossil_b = self.fossil_card("orgf-spare-b_en", "Antique Jaw Fossil")
        tyrunt2 = self.add_card("orgf-spare2-tyrunt_en", "Tyrunt", dex_ids=[696])
        tyrantrum2 = self.add_card(
            "orgf-spare2-tyrantrum_en", "Tyrantrum", dex_ids=[697],
        )
        self.place_owned(fossil_a, self.red, page=1, slots=(1,))
        self.place_owned(fossil_b, self.red, page=1, slots=(2,))
        self.place_owned(tyrunt2, self.red, page=2, slots=(1,))
        self.place_owned(tyrantrum2, self.red, page=2, slots=(2,))
        started = self.organise_start(
            [self.red.id], ["fighting", "items"],
        )
        tasks = started["tasks"]
        family_tasks = [task for task in tasks if task["section"] == "fighting"]
        item_tasks = [task for task in tasks if task["section"] == "items"]
        self.assertEqual(len(family_tasks), 3, tasks)
        self.assertEqual(len(item_tasks), 1, tasks)
        self.assertEqual(item_tasks[0]["to"]["page"], 2)
        self.assertEqual(item_tasks[0]["to"]["binder_id"], self.black.id)
        self.assert_column(
            family_tasks, member_order=["fossil:696", "696", "697"],
            page=1, binder_id=self.black.id,
        )
        targets = [
            (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"])
            for task in tasks
            if task["to"]["kind"] == "pocket"
        ]
        self.assertEqual(len(targets), len(set(targets)), tasks)

    # ── 4. missing fossil: gap and wish ──────────────────────────────────

    def test_missing_fossil_leaves_gap_and_creates_wish(self):
        catalogue = self.fossil_card("cat-jaw_en", "Antique Jaw Fossil")
        tyrunt = self.add_card("orgf-miss-tyrunt_en", "Tyrunt", dex_ids=[696])
        tyrantrum = self.add_card("orgf-miss-tyrantrum_en", "Tyrantrum", dex_ids=[697])
        job, _items = self.make_job([tyrunt, tyrantrum])
        view = self.begin(job)
        planned = self.plan(job)
        tasks = planned["plan"]["tasks"]
        self.assertEqual(len(tasks), 2, tasks)
        by_member = self.tasks_by_member(tasks)
        fossil_slot = int(by_member["696"]["to"]["slot"]) - 4
        self.assertEqual(int(by_member["697"]["to"]["slot"]), fossil_slot + 8)
        targets = {
            (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"])
            for task in tasks
            if task["to"]["kind"] == "pocket"
        }
        self.assertNotIn((self.black.id, 1, fossil_slot), targets)
        self.tick_all(job, planned)
        self.db.expire_all()
        wishes = self.db.query(BinderWish).all()
        self.assertEqual(len(wishes), 1, wishes)
        wish = wishes[0]
        self.assertEqual(wish.binder_id, self.black.id)
        self.assertEqual(wish.page, 1)
        self.assertEqual(wish.slot, fossil_slot)
        self.assertEqual(wish.card_id, catalogue.id)
        self.assertIsNone(wish.dex_id)
        self.assertEqual(wish.rule, "name")

        # Organise creates the same fossil wish for a moved family.
        self.db.query(BinderWish).delete()
        self.db.commit()
        self.db.query(BinderPlacement).delete()
        self.db.query(BinderCard).delete()
        self.db.query(CollectionItem).delete()
        self.db.commit()
        tyrunt2 = self.add_card("orgf-miss2-tyrunt_en", "Tyrunt", dex_ids=[696])
        tyrantrum2 = self.add_card(
            "orgf-miss2-tyrantrum_en", "Tyrantrum", dex_ids=[697],
        )
        self.place_owned(tyrunt2, self.red, page=1, slots=(1,))
        self.place_owned(tyrantrum2, self.red, page=2, slots=(1,))
        started = self.organise_start([self.red.id], ["fighting"])
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 2, tasks)
        by_member = self.tasks_by_member(tasks)
        fossil_slot = int(by_member["696"]["to"]["slot"]) - 4
        self.assertEqual(int(by_member["697"]["to"]["slot"]), fossil_slot + 8)
        self.organise_tick_all(started)
        self.db.expire_all()
        wishes = self.db.query(BinderWish).all()
        self.assertEqual(len(wishes), 1, wishes)
        wish = wishes[0]
        self.assertEqual(wish.binder_id, self.black.id)
        self.assertEqual(wish.page, 1)
        self.assertEqual(wish.slot, fossil_slot)
        self.assertEqual(wish.card_id, catalogue.id)
        self.assertIsNone(wish.dex_id)
        self.assertEqual(wish.rule, "name")

    # ── 5. ordered section unaffected ────────────────────────────────────

    def test_ordered_kabuto_never_pulls_dome_fossil_out_of_items(self):
        ordered = Binder(
            name="Ordered Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={
                "1": "ordered", "2": "ordered",
                "3": "items", "4": "fighting",
                "_ordered": {"dex": [140, 151], "label": "Origin"},
            },
        )
        self.db.add(ordered)
        self.db.commit()
        kabuto = self.add_card("orgf-kabuto_en", "Kabuto", dex_ids=[140])
        dome = self.fossil_card("fossil-dome_en", "Dome Fossil")
        self.place_owned(kabuto, ordered, page=1, slots=(1,))
        self.place_owned(dome, ordered, page=3, slots=(1,))
        # The fossil is already filed in Items; Organise must leave it there.
        started = self.organise_start(
            [ordered.id], ["fighting", "items"],
        )
        self.assertEqual(started["tasks"], [], started)
        # New scan: Kabuto sits in the ordered section; Dome Fossil stays Items.
        dome_new = self.fossil_card("fossil-dome-new_en", "Antique Dome Fossil")
        job, items = self.make_job([dome_new])
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["section"], "items", record)
        self.assertIsNone(record["line_id"], record)
        planned = self.plan(job)
        tasks = planned["plan"]["tasks"]
        self.assertEqual(len(tasks), 1, tasks)
        self.assertEqual(tasks[0]["section"], "items")
        self.assertEqual(tasks[0]["to"]["kind"], "pocket")
        if tasks[0]["to"]["binder_id"] == ordered.id:
            self.assertNotIn(tasks[0]["to"]["page"], (1, 2))
        # Kabuto is not moved and no fossil family wish is made.
        self.tick_all(job, planned)
        self.db.expire_all()
        self.assertEqual(self.db.query(BinderWish).count(), 0)
        kabuto_entry = self.db.query(BinderCard).filter(
            BinderCard.binder_id == ordered.id,
            BinderCard.card_id == kabuto.id,
        ).one()
        kabuto_place = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_card_id == kabuto_entry.id,
        ).one()
        self.assertEqual((kabuto_place.page, kabuto_place.slot), (1, 1))


if __name__ == "__main__":
    unittest.main()
