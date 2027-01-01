"""Task 4: section rules, holos, characters and family colour in the sort flow."""
import datetime
import json
import unittest

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.sort_cards import router as sort_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
    )
    from services.sort_moves import create_unit_wishes
    from services.sort_rules import TYPE_SECTIONS, rules_from_options

    RULES_FLOW_DEPS = True
except ModuleNotFoundError:
    RULES_FLOW_DEPS = False


def card_fields(card_id, name, **overrides):
    fields = {
        "id": card_id,
        "tcg_card_id": card_id.rsplit("_", 1)[0],
        "name": name,
        "supertype": "Pokémon",
        "trainer_type": None,
        "types": ["Fire"],
        "dex_ids": [4],
        "pokedex_entry_ids": None,
        "suffix": None,
        "stage": None,
        "lang": "en",
        "is_custom": False,
        "rarity": "Rare",
    }
    fields.update(overrides)
    return fields


@unittest.skipUnless(RULES_FLOW_DEPS, "backend test dependencies are not installed")
class SortRulesFlowTests(unittest.TestCase):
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
        self.user = User(username="flow-owner", hashed_password="x", is_active=True)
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
            page_sections={
                "1": "fire", "2": "grass", "3": "water", "4": "lightning",
            },
        )
        self.metal = Binder(
            name="Metal Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "metal"},
        )
        self.special_protected = Binder(
            name="Special Protected", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            sort_protected=True, page_sections={"1": "special"},
        )
        self.special_open = Binder(
            name="Special Open", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "special"},
        )
        self.ex_binder = Binder(
            name="Ex Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "ex"},
        )
        self.db.add_all([
            self.hold, self.box, self.red, self.metal,
            self.special_protected, self.special_open, self.ex_binder,
        ])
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

    def place_owned(self, card, *, binder, slots=(), page=1, variant="Normal",
                    condition="NM", quantity=None):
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
        )
        self.db.add(entry)
        self.db.flush()
        placements = []
        for index, slot in enumerate(slots):
            self._placement_seq += 1
            placement = BinderPlacement(
                id=f"00000000-0000-4000-8000-{self._placement_seq:012d}",
                binder_id=binder.id, binder_card_id=entry.id,
                page=page, slot=slot,
            )
            self.db.add(placement)
            placements.append(placement)
        self.db.commit()
        return item, entry, placements

    def make_job(self, specs, binder=None):
        now = datetime.datetime.utcnow()
        job = ScanJob(
            user_id=self.user.id, status="done", binder_id=(binder or self.hold).id,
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
                capture_defaults=spec.get(
                    "capture", {"variant": "Normal", "condition": "NM"},
                ),
            )
            self.db.add(item)
            items.append(item)
        self.db.commit()
        return job, items

    def mark_filed(self, items, *, binder=None, in_hold=True):
        binder = binder or self.hold
        for item in items:
            card_id = item.matches[0]["id"]
            card = self.db.query(Card).filter(Card.id == card_id).one()
            existing = (
                self.db.query(CollectionItem)
                .filter(CollectionItem.user_id == self.user.id, CollectionItem.card_id == card.id)
                .first()
            )
            created = False
            if existing is None:
                existing = CollectionItem(
                    user_id=self.user.id, card_id=card.id, quantity=1,
                    variant=item.capture_defaults.get("variant", "Normal"),
                    condition=item.capture_defaults.get("condition", "NM"),
                    lang=card.lang,
                )
                self.db.add(existing)
                self.db.flush()
                created = True
            else:
                existing.quantity = int(existing.quantity or 0) + 1
                self.db.flush()
            if in_hold:
                allocation = (
                    self.db.query(BinderCard)
                    .filter(
                        BinderCard.binder_id == binder.id,
                        BinderCard.collection_item_id == existing.id,
                    )
                    .first()
                )
                if allocation is None:
                    allocation = BinderCard(
                        binder_id=binder.id, card_id=card.id,
                        collection_item_id=existing.id, required_quantity=1,
                    )
                    self.db.add(allocation)
                    self.db.flush()
                else:
                    allocation.required_quantity = int(allocation.required_quantity or 1) + 1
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
                        "item_id": existing.id,
                        "quantity": 1,
                        "created": created,
                        "card_id": card.id,
                        "variant": existing.variant,
                        "condition": existing.condition,
                        "lang": existing.lang,
                        "purchase_price": None,
                        "printing_details": [],
                    },
                    "binder": None,
                },
            }
        self.db.commit()

    def begin(self, job):
        response = self.client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def answer(self, job, view, choices):
        response = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": choices},
        )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def plan(self, job, unit_key=None):
        return self.client.post(
            f"/api/sort/jobs/{job.id}/plan",
            json={"unit_key": unit_key} if unit_key else {},
        )

    def tick(self, job, view, task_id, on):
        return self.client.post(
            f"/api/sort/jobs/{job.id}/ticks",
            json={"task_id": task_id, "on": on, "rev": view["rev"]},
        )

    def set_options(self, payload):
        response = self.client.patch("/api/sort/setup/options", json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def put_setup(self, **overrides):
        current = self.client.get("/api/sort/setup").json()
        payload = {
            key: current.get(key)
            for key in ("holdBinderId", "boxBinderId", "variant", "condition", "room")
        }
        payload.update(overrides)
        response = self.client.put("/api/sort/setup", json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def close_sort(self, job):
        self.db.expire_all()
        stored = self.db.get(ScanJob, job.id)
        state = json.loads(json.dumps(stored.sort_state))
        state["status"] = "closed"
        stored.sort_state = state
        self.db.commit()

    # ── 1. special card vs ordinary family copy ──────────────────────────

    def test_special_card_goes_to_protected_special_page_and_control_uses_ordinary(self):
        pika_special = self.add_card(
            "flow-pika-special_en", "Test Pika", dex_ids=[25],
            types=["Lightning"], rarity="Illustration rare",
        )
        pika_ordinary = self.add_card(
            "flow-pika-ordinary_en", "Test Pika", dex_ids=[25],
            types=["Lightning"], rarity="Common",
        )
        _, _, ordinary_placements = self.place_owned(
            pika_ordinary, binder=self.red, page=4, slots=(1,),
        )
        self.set_options({"special": {"enabled": True}})
        job, items = self.make_job([{"card": pika_special}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["verdict"], "new")
        self.assertEqual(record["section"], "special")
        self.assertEqual(record["copies"], [])
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]["section"], "special")
        self.assertEqual(tasks[0]["to"]["binder_id"], self.special_protected.id)
        self.assertEqual(tasks[0]["to"]["page"], 1)
        ticked = self.tick(job, planned.json(), tasks[0]["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.db.expire_all()
        self.assertIsNotNone(self.db.get(BinderPlacement, ordinary_placements[0].id))
        self.close_sort(job)

        # Control: options off compares the new card with the ordinary copy.
        self.set_options({"special": {"enabled": False}})
        job2, items2 = self.make_job([{"card": pika_special}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        record2 = view2["verdicts"][str(items2[0].id)]
        self.assertNotEqual(record2["verdict"], "new")
        self.assertIn(
            pika_ordinary.id,
            [copy_item["card_id"] for copy_item in record2["copies"]],
        )
        self.assertEqual(record2["section"], "lightning")

    # ── 2. better ex copy on protected page asks keep both ───────────────

    def test_better_ex_copy_on_protected_special_page_keeps_both_control_swaps(self):
        ex_card = self.add_card(
            "flow-ex-protected_en", "Test Protected Ex", dex_ids=[],
            types=["Fire"], suffix="ex", rarity="Double rare",
        )
        self.place_owned(
            ex_card, binder=self.special_protected, page=1, slots=(1,),
            condition="NM",
        )
        self.set_options({"special": {"enabled": True}})
        job, items = self.make_job([{
            "card": ex_card,
            "capture": {"variant": "Normal", "condition": "Mint"},
        }])
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual((record["verdict"], record["question"]), ("ask", "keep_both"))
        self.assertEqual(record["section"], "special")
        self.close_sort(job)

        # Control: the same card in an unprotected binder can swap.
        other_card = self.add_card(
            "flow-ex-open_en", "Test Open Ex", dex_ids=[],
            types=["Fire"], suffix="ex", rarity="Double rare",
        )
        self.place_owned(
            other_card, binder=self.special_open, page=1, slots=(1,),
            condition="NM",
        )
        job2, items2 = self.make_job([{
            "card": other_card,
            "capture": {"variant": "Normal", "condition": "Mint"},
        }])
        view2 = self.begin(job2)
        record2 = view2["verdicts"][str(items2[0].id)]
        self.assertEqual((record2["verdict"], record2["question"]), ("swap", None))

    # ── 3. ex page effective mark keeps stored mark ──────────────────────

    def test_ex_page_works_for_special_then_ex_without_rewriting_mark(self):
        ex_card = self.add_card(
            "flow-ex-page_en", "Page Ex Card", dex_ids=[],
            types=["Fire"], suffix="ex", rarity="Double rare",
        )
        self.set_options({"special": {"enabled": True}})
        # Isolate the ex-marked binder from the other special pages in this fixture.
        self.special_protected.page_sections = None
        self.special_open.page_sections = None
        self.db.commit()
        binders = self.client.get("/api/sort/binders").json()["binders"]
        ex_payload = next(binder for binder in binders if binder["id"] == self.ex_binder.id)
        self.assertEqual(ex_payload["pages"][0]["section"], "special")
        self.assertNotIn("ex", self.client.get("/api/sort/binders").json()["sections"])
        job, items = self.make_job([{"card": ex_card}])
        self.mark_filed(items)
        view = self.begin(job)
        self.assertEqual(view["verdicts"][str(items[0].id)]["section"], "special")
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertEqual(tasks[0]["section"], "special")
        self.assertEqual(tasks[0]["to"]["binder_id"], self.ex_binder.id)
        self.assertEqual(tasks[0]["to"]["page"], 1)
        ticked = self.tick(job, planned.json(), tasks[0]["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.db.expire_all()
        self.assertEqual(self.db.get(Binder, self.ex_binder.id).page_sections, {"1": "ex"})
        self.close_sort(job)

        # Control: options off files the next ex as ex on the same marked page.
        self.set_options({"special": {"enabled": False}})
        ex_card2 = self.add_card(
            "flow-ex-page2_en", "Second Page Ex Card", dex_ids=[],
            types=["Fire"], suffix="ex", rarity="Double rare",
        )
        job2, items2 = self.make_job([{"card": ex_card2}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        self.assertEqual(view2["verdicts"][str(items2[0].id)]["section"], "ex")
        binders2 = self.client.get("/api/sort/binders").json()["binders"]
        ex_payload2 = next(binder for binder in binders2 if binder["id"] == self.ex_binder.id)
        self.assertEqual(ex_payload2["pages"][0]["section"], "ex")
        planned2 = self.plan(job2)
        self.assertEqual(planned2.status_code, 200, planned2.text)
        tasks2 = planned2.json()["plan"]["tasks"]
        self.assertEqual(tasks2[0]["section"], "ex")
        self.assertEqual(tasks2[0]["to"]["binder_id"], self.ex_binder.id)
        self.assertEqual(tasks2[0]["to"]["page"], 1)
        ticked2 = self.tick(job2, planned2.json(), tasks2[0]["id"], True)
        self.assertEqual(ticked2.status_code, 200, ticked2.text)

    # ── 4. holo question and finish changes ──────────────────────────────

    def test_two_holos_and_reverse_holo_one_question_and_finish_change(self):
        holo_one = self.add_card(
            "flow-holo-1_en", "Test Holo One", dex_ids=[], types=["Fire"],
            variants_normal=True, variants_reverse=True, variants_holo=True,
        )
        holo_two = self.add_card(
            "flow-holo-2_en", "Test Holo Two", dex_ids=[], types=["Fire"],
            variants_normal=True, variants_reverse=True, variants_holo=True,
        )
        reverse = self.add_card(
            "flow-reverse_en", "Test Reverse", dex_ids=[], types=["Fire"],
            variants_normal=True, variants_reverse=True, variants_holo=True,
        )
        self.set_options({"special": {"enabled": True}})
        job, items = self.make_job([
            {"card": holo_one, "capture": {"variant": "Holo", "condition": "NM"}},
            {"card": holo_two, "capture": {"variant": "Holo", "condition": "NM"}},
            {"card": reverse, "capture": {"variant": "Reverse Holo", "condition": "NM"}},
        ])
        view = self.begin(job)
        holo_questions = [q for q in view["questions"] if q["type"] == "holo"]
        self.assertEqual(len(holo_questions), 1)
        question = holo_questions[0]
        self.assertEqual(question["id"], "holo")
        self.assertEqual(question["item_id"], items[0].id)
        self.assertEqual(question["item_ids"], [items[0].id, items[1].id])
        holo_ids = {entry["item_id"] for entry in view["holos"]}
        self.assertEqual(holo_ids, {items[0].id, items[1].id})
        self.assertTrue(all(entry["special"] is None for entry in view["holos"]))
        for item in items:
            self.assertEqual(
                view["verdicts"][str(item.id)]["section"], "fire",
            )

        answered = self.answer(job, view, {
            str(items[0].id): {"special": True},
            str(items[1].id): {"special": False},
        })
        self.assertEqual(answered["verdicts"][str(items[0].id)]["section"], "special")
        self.assertEqual(answered["verdicts"][str(items[1].id)]["section"], "fire")
        self.assertEqual([q for q in answered["questions"] if q["type"] == "holo"], [])

        changed = self.answer(job, answered, {
            str(items[0].id): {"variant": "Normal"},
        })
        self.assertEqual(changed["verdicts"][str(items[0].id)]["section"], "fire")
        self.assertNotEqual(changed["verdicts"][str(items[0].id)]["verdict"], "ask")
        self.assertNotIn(items[0].id, [entry["item_id"] for entry in changed["holos"]])
        self.assertIn(items[1].id, [entry["item_id"] for entry in changed["holos"]])

    # ── 5. unknown finish with holo possible ─────────────────────────────

    def test_unknown_finish_with_holo_asks_finish_even_without_owned_control_off(self):
        card = self.add_card(
            "flow-finish-holo_en", "Test Finish Holo", dex_ids=[], types=["Fire"],
            variants_normal=True, variants_reverse=True, variants_holo=True,
        )
        self.put_setup(variant=None)
        self.set_options({"special": {"enabled": True, "holo": True}})
        job, items = self.make_job([{
            "card": card, "capture": {"condition": "NM"},
        }])
        view = self.begin(job)
        finish_questions = [q for q in view["questions"] if q["type"] == "finish"]
        self.assertEqual(len(finish_questions), 1)
        self.assertEqual(finish_questions[0]["item_id"], items[0].id)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual((record["verdict"], record["question"]), ("ask", "finish"))
        self.close_sort(job)

        # Control: holo off and no owned copies means no finish question.
        self.set_options({"special": {"enabled": True, "holo": False}})
        job2, items2 = self.make_job([{
            "card": card, "capture": {"condition": "NM"},
        }])
        view2 = self.begin(job2)
        self.assertEqual([q for q in view2["questions"] if q["type"] == "finish"], [])
        record2 = view2["verdicts"][str(items2[0].id)]
        self.assertEqual((record2["verdict"], record2["question"]), ("new", None))
        self.assertEqual(record2["section"], "fire")
        self.assertEqual(view2["holos"], [])

    # ── 6. special and new ordinary copy are both kept ───────────────────

    def test_special_copy_and_new_ordinary_copy_are_both_kept(self):
        special_card = self.add_card(
            "flow-zacian-special_en", "Test Legend Card", dex_ids=[888],
            types=["Metal"], rarity="Illustration rare",
        )
        ordinary_card = self.add_card(
            "flow-zacian-ordinary_en", "Test Legend Card", dex_ids=[888],
            types=["Metal"], rarity="Common",
        )
        _, _, special_placements = self.place_owned(
            special_card, binder=self.special_protected, page=1, slots=(1,),
        )
        self.set_options({"special": {"enabled": True}})
        job, items = self.make_job([{"card": ordinary_card}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["verdict"], "new")
        self.assertEqual(record["section"], "metal")
        self.assertEqual(record["copies"], [])
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertFalse(any(task["kind"] in {"move", "swap"} for task in tasks))
        ticked = self.tick(job, planned.json(), tasks[0]["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.db.expire_all()
        self.assertIsNotNone(self.db.get(BinderPlacement, special_placements[0].id))
        self.assertEqual(self.db.get(BinderPlacement, special_placements[0].id).binder_id,
                         self.special_protected.id)

    # ── 7. character section and missing family member ───────────────────

    def test_character_card_keeps_family_member_missing_control_off(self):
        owned = self.add_card(
            "flow-zacian-owner_en", "Hop's Zacian", dex_ids=[888],
            types=["Psychic"], suffix=None, rarity="Common",
        )
        self.set_options({"character": True})
        job, items = self.make_job([{"card": owned}])
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["section"], "character")
        self.assertIsNone(record["line_id"])
        rules = rules_from_options(self.client.get("/api/sort/setup").json())
        self.place_owned(owned, binder=self.special_protected, page=2, slots=())
        task = {
            "unit": {
                "is_family": True, "line_id": "888", "lang": "en",
                "binder_id": self.red.id, "page": 5,
                "member_slots": {"888": 1}, "present_members": [],
            },
        }
        created = create_unit_wishes(self.db, self.user.id, task, rules)
        self.assertEqual(len(created), 1)
        self.assertEqual(created[0]["dex_id"], 888)
        self.db.rollback()
        self.close_sort(job)

        # Control: character off gives the base card facts and owns the member.
        self.set_options({"character": False})
        control_rules = rules_from_options(self.client.get("/api/sort/setup").json())
        job2, items2 = self.make_job([{"card": owned}])
        view2 = self.begin(job2)
        record2 = view2["verdicts"][str(items2[0].id)]
        self.assertEqual(record2["section"], "psychic")
        self.assertIsNone(record2["question"])
        control_task = {
            "unit": {
                "is_family": True, "line_id": "888", "lang": "en",
                "binder_id": self.red.id, "page": 6,
                "member_slots": {"888": 1}, "present_members": [],
            },
        }
        created_control = create_unit_wishes(
            self.db, self.user.id, control_task, control_rules,
        )
        self.assertEqual(created_control, [])

    # ── 8. family colour rules ───────────────────────────────────────────

    def test_family_colour_earliest_anchor_missing_and_duplicate_control(self):
        earliest = self.add_card(
            "flow-early_en", "Test Early", dex_ids=[1], types=["Grass"], rarity="Common",
        )
        later = self.add_card(
            "flow-late_en", "Test Late", dex_ids=[2], types=["Water"], rarity="Common",
        )
        job, items = self.make_job([{"card": earliest}, {"card": later}])
        view = self.begin(job)
        for item in items:
            self.assertEqual(view["verdicts"][str(item.id)]["section"], "grass")
        self.assertEqual([q for q in view["questions"] if q["type"] == "colour"], [])
        self.close_sort(job)

        # A page mark matching no family member's printed colour does not
        # anchor the family: the earliest owned stage colour wins.
        self.place_owned(earliest, binder=self.red, page=1, slots=(1,))
        job2, items2 = self.make_job([{"card": later}])
        view2 = self.begin(job2)
        self.assertEqual(view2["verdicts"][str(items2[0].id)]["section"], "grass")
        self.close_sort(job2)

        # Missing colour asks once for two pile members; answer applies to both.
        no_colour_a = self.add_card(
            "flow-nocolour-a_en", "Test No Colour A", dex_ids=[133],
            types=None, rarity="Common",
        )
        no_colour_b = self.add_card(
            "flow-nocolour-b_en", "Test No Colour B", dex_ids=[134],
            types=None, rarity="Common",
        )
        job3, items3 = self.make_job([
            {"card": no_colour_a}, {"card": no_colour_b},
        ])
        view3 = self.begin(job3)
        colour_questions = [q for q in view3["questions"] if q["type"] == "colour"]
        self.assertEqual(len(colour_questions), 1)
        question = colour_questions[0]
        self.assertEqual(question["id"], "colour:line:133:en")
        self.assertEqual(question["type"], "colour")
        self.assertEqual(question["item_id"], items3[0].id)
        self.assertEqual(question["item_ids"], [items3[0].id, items3[1].id])
        self.assertEqual(question["unit_key"], "line:133:en")
        self.assertEqual(question["name"], no_colour_a.name)
        self.assertEqual(question["sections"], list(TYPE_SECTIONS))
        for item in items3:
            record = view3["verdicts"][str(item.id)]
            self.assertEqual((record["verdict"], record["question"]), ("new", "colour"))
            self.assertIsNone(record["section"])
        answered = self.answer(job3, view3, {
            str(items3[0].id): {"section": "grass"},
        })
        for item in items3:
            record = answered["verdicts"][str(item.id)]
            self.assertEqual(record["section"], "grass")
            self.assertIsNone(record["question"])
        self.assertEqual([q for q in answered["questions"] if q["type"] == "colour"], [])
        self.close_sort(job3)

        # A same-or-worse duplicate with no colour is not asked about.
        duplicate = self.add_card(
            "flow-nocolour-dup_en", "Test No Colour Dup", dex_ids=[52],
            types=None, rarity="Common",
        )
        job4, items4 = self.make_job([
            {"card": duplicate, "capture": {"variant": "Normal", "condition": "Mint"}},
            {"card": duplicate, "capture": {"variant": "Normal", "condition": "LP"}},
        ])
        view4 = self.begin(job4)
        stay = view4["verdicts"][str(items4[1].id)]
        winner = view4["verdicts"][str(items4[0].id)]
        self.assertEqual(stay["verdict"], "stay")
        self.assertIsNone(stay["question"])
        self.assertEqual((winner["verdict"], winner["question"]), ("new", "colour"))
        colour_questions4 = [q for q in view4["questions"] if q["type"] == "colour"]
        self.assertEqual(len(colour_questions4), 1)
        self.assertEqual(colour_questions4[0]["item_ids"], [items4[0].id])

    def test_hisuian_family_on_lightning_page_is_darkness_in_new_scan_sort(self):
        owned = self.add_card(
            "flow-hisui-sneasel_en", "Hisuian Sneasel", dex_ids=[215],
            types=["Darkness"], rarity="Common",
        )
        sneasler = self.add_card(
            "flow-sneasler_en", "Sneasler", dex_ids=[903],
            types=["Fighting"], rarity="Common",
        )
        red = self.db.get(Binder, self.red.id)
        red.page_sections = {**(red.page_sections or {}), "5": "darkness"}
        self.db.commit()
        self.place_owned(owned, binder=self.red, page=4, slots=(1,))
        job, items = self.make_job([{"card": sneasler}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["section"], "darkness")
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertTrue(tasks)
        self.assertEqual({task["section"] for task in tasks}, {"darkness"})
        self.assertEqual(
            {task["card_id"] for task in tasks}, {owned.id, sneasler.id},
        )
        moves = [task for task in tasks if task["kind"] == "move"]
        self.assertEqual(len(moves), 1)
        self.assertEqual(moves[0]["from"]["page"], 4)
        self.assertEqual(moves[0]["to"]["page"], 5)
        self.assertTrue(all(task["to"]["page"] == 5 for task in tasks))
        self.close_sort(job)

    def test_correctly_placed_mixed_colour_family_stays_put(self):
        basic = self.add_card(
            "flow-mixed-basic_en", "Test Mixed Basic", dex_ids=[1],
            types=["Grass"], rarity="Common",
        )
        evolution = self.add_card(
            "flow-mixed-evolution_en", "Test Mixed Evolution", dex_ids=[2],
            types=["Water"], rarity="Common",
        )
        third = self.add_card(
            "flow-mixed-third_en", "Test Mixed Third", dex_ids=[3],
            types=["Grass"], rarity="Common",
        )
        self.place_owned(basic, binder=self.red, page=2, slots=(1,))
        self.place_owned(evolution, binder=self.red, page=2, slots=(2,))
        job, items = self.make_job([{"card": third}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["section"], "grass")
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertEqual({task["section"] for task in tasks}, {"grass"})
        self.assertTrue(all(task["to"]["binder_id"] == self.red.id for task in tasks))
        self.assertTrue(all(task["to"]["page"] == 2 for task in tasks))
        self.close_sort(job)

    def test_regional_section_on_off_priority_ordered_and_japanese(self):
        red = self.db.get(Binder, self.red.id)
        red.page_sections = {
            **(red.page_sections or {}), "5": "darkness", "6": "regional",
        }
        self.db.commit()
        ordered = Binder(
            name="Ordered Regional", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={
                "1": "ordered", "2": "ordered",
                "_ordered": {"dex": [200, 250], "label": "Regional Range"},
            },
        )
        self.db.add(ordered)
        self.db.commit()
        hisuian = self.add_card(
            "flow-reg-hisui_en", "Hisuian Sneasel", dex_ids=[215],
            types=["Darkness"], rarity="Common",
        )

        # Off: the card falls back to its printed colour and ordered pages.
        self.set_options({"regional": False})
        job, items = self.make_job([{"card": hisuian}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["section"], "darkness")
        self.assertIsNotNone(record.get("ordered"))
        self.assertEqual(record["place"]["binder_id"], ordered.id)
        self.close_sort(job)

        # On: regional wins, even for a Japanese name, and ordered pages are
        # never used for it.
        self.set_options({"regional": True})
        japanese = self.add_card(
            "flow-reg-hisui-ja_en",
            "\u30d2\u30b9\u30a4\u30cf\u30ea\u30fc\u30bb\u30f3",
            dex_ids=[215], types=["Darkness"], rarity="Common",
        )
        job2, items2 = self.make_job([{"card": japanese}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        record2 = view2["verdicts"][str(items2[0].id)]
        self.assertEqual(record2["section"], "regional")
        self.assertIsNone(record2.get("ordered"))
        self.assertEqual(record2["place"]["binder_id"], self.red.id)
        self.assertEqual(record2["place"]["page"], 6)
        planned = self.plan(job2)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertTrue(tasks)
        self.assertEqual({task["section"] for task in tasks}, {"regional"})
        self.assertEqual({task["to"]["binder_id"] for task in tasks}, {self.red.id})
        self.assertEqual({task["to"]["page"] for task in tasks}, {6})
        self.close_sort(job2)

        # Priority: character beats regional; regional is used when character
        # is off.
        owned = self.add_card(
            "flow-reg-owned_en", "Hop's Galarian Zigzagoon", dex_ids=[263],
            types=["Darkness"], rarity="Common",
        )
        self.set_options({"regional": True, "character": False})
        job3, items3 = self.make_job([{"card": owned}])
        self.mark_filed(items3)
        view3 = self.begin(job3)
        self.assertEqual(view3["verdicts"][str(items3[0].id)]["section"], "regional")
        self.close_sort(job3)
        self.set_options({"regional": True, "character": True})
        job4, items4 = self.make_job([{"card": owned}])
        self.mark_filed(items4)
        view4 = self.begin(job4)
        self.assertEqual(view4["verdicts"][str(items4[0].id)]["section"], "character")
        self.close_sort(job4)

        # A page marked regional while the option is off does not act as home.
        self.set_options({"regional": False})
        owned_vulpix = self.add_card(
            "flow-reg-vulpix_en", "Alolan Vulpix", dex_ids=[37],
            types=["Water"], rarity="Common",
        )
        self.place_owned(owned_vulpix, binder=self.red, page=6, slots=(1,))
        ninetales = self.add_card(
            "flow-reg-ninetales_en", "Alolan Ninetales", dex_ids=[38],
            types=["Water"], rarity="Common",
        )
        job5, items5 = self.make_job([{"card": ninetales}])
        self.mark_filed(items5)
        view5 = self.begin(job5)
        record5 = view5["verdicts"][str(items5[0].id)]
        self.assertEqual(record5["section"], "water")
        planned5 = self.plan(job5)
        self.assertEqual(planned5.status_code, 200, planned5.text)
        tasks5 = planned5.json()["plan"]["tasks"]
        self.assertTrue(tasks5)
        self.assertEqual({task["section"] for task in tasks5}, {"water"})
        self.assertEqual({task["to"]["page"] for task in tasks5}, {3})
        moves5 = [task for task in tasks5 if task["kind"] == "move"]
        self.assertEqual(len(moves5), 1)
        self.assertEqual(moves5[0]["from"]["page"], 6)
        self.close_sort(job5)

        # On: the same marked page is the regional home.
        self.set_options({"regional": True})
        ninetales_again = self.add_card(
            "flow-reg-ninetales2_en", "Alolan Ninetales", dex_ids=[38],
            types=["Water"], rarity="Common",
        )
        job6, items6 = self.make_job([{"card": ninetales_again}])
        self.mark_filed(items6)
        view6 = self.begin(job6)
        self.assertEqual(view6["verdicts"][str(items6[0].id)]["section"], "regional")
        planned6 = self.plan(job6)
        self.assertEqual(planned6.status_code, 200, planned6.text)
        tasks6 = planned6.json()["plan"]["tasks"]
        self.assertTrue(tasks6)
        self.assertEqual({task["section"] for task in tasks6}, {"regional"})
        self.assertEqual({task["to"]["page"] for task in tasks6}, {6})
        self.close_sort(job6)

    # ── 9. section is stable before filing, after filing and in the plan ──

    def test_section_same_before_filing_after_filing_and_in_plan(self):
        first = self.add_card(
            "flow-stable-1_en", "Test Stable One", dex_ids=[1], types=["Grass"], rarity="Common",
        )
        second = self.add_card(
            "flow-stable-2_en", "Test Stable Two", dex_ids=[2], types=["Grass"], rarity="Common",
        )
        job, items = self.make_job([{"card": first}, {"card": second}])
        before = self.begin(job)
        for item in items:
            self.assertEqual(before["verdicts"][str(item.id)]["section"], "grass")
        self.mark_filed(items)
        after = self.client.get(f"/api/sort/jobs/{job.id}").json()
        for item in items:
            self.assertEqual(after["verdicts"][str(item.id)]["section"], "grass")
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertTrue(tasks)
        self.assertTrue(all(task["section"] == "grass" for task in tasks))
        self.assertEqual(
            {before["verdicts"][str(item.id)]["section"] for item in items},
            {task["section"] for task in tasks},
        )

    # ── 10. options changed after plan ───────────────────────────────────

    def test_options_changed_after_plan_keeps_tasks_and_ticks_work(self):
        card = self.add_card(
            "flow-after-plan_en", "Test After Plan", dex_ids=[],
            types=["Grass"], rarity="Common",
        )
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        view = self.begin(job)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        plan_body = planned.json()
        task = next(entry for entry in plan_body["plan"]["tasks"] if entry["kind"] == "put")
        self.set_options({"special": {"enabled": True}, "character": True})
        ticked = self.tick(job, plan_body, task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        unticked = self.tick(job, ticked.json(), task["id"], False)
        self.assertEqual(unticked.status_code, 200, unticked.text)
        replanned = self.plan(job, unit_key=task["unit_key"])
        self.assertEqual(replanned.status_code, 200, replanned.text)
        task_ids = [entry["id"] for entry in replanned.json()["plan"]["tasks"]]
        self.assertIn(task["id"], task_ids)

    # ── 11. older sort state without rules ───────────────────────────────

    def test_sort_state_without_rules_can_view_tick_untick_and_replan(self):
        card = self.add_card(
            "flow-old-state_en", "Test Old State", dex_ids=[],
            types=["Grass"], rarity="Common",
        )
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        self.begin(job)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.db.expire_all()
        stored = self.db.get(ScanJob, job.id)
        state = json.loads(json.dumps(stored.sort_state))
        state.pop("rules", None)
        stored.sort_state = state
        self.db.commit()
        fetched = self.client.get(f"/api/sort/jobs/{job.id}")
        self.assertEqual(fetched.status_code, 200, fetched.text)
        view = fetched.json()
        task = next(entry for entry in view["plan"]["tasks"] if entry["kind"] == "put")
        ticked = self.tick(job, view, task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        unticked = self.tick(job, ticked.json(), task["id"], False)
        self.assertEqual(unticked.status_code, 200, unticked.text)
        replanned = self.plan(job, unit_key=task["unit_key"])
        self.assertEqual(replanned.status_code, 200, replanned.text)
        self.assertIn(task["id"], [entry["id"] for entry in replanned.json()["plan"]["tasks"]])

    # ── 12. options API ──────────────────────────────────────────────────

    def test_put_setup_keeps_options_patch_works_before_binders_and_rejects_unknown(self):
        valid = {
            "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
            "variant": "Normal", "condition": "NM", "room": 4,
        }
        saved = self.client.put("/api/sort/setup", json={
            **valid,
            "special": {
                "enabled": True, "ex": False, "rare": True, "art": True,
                "ace": True, "pikachu": True, "holo": False,
            },
            "character": True,
            "regional": True,
        })
        self.assertEqual(saved.status_code, 200, saved.text)
        kept = self.client.put("/api/sort/setup", json=valid)
        self.assertEqual(kept.status_code, 200, kept.text)
        kept_body = kept.json()
        self.assertTrue(kept_body["special"]["enabled"])
        self.assertFalse(kept_body["special"]["ex"])
        self.assertFalse(kept_body["special"]["holo"])
        self.assertTrue(kept_body["character"])
        self.assertTrue(kept_body["regional"])
        patched = self.client.patch("/api/sort/setup/options", json={
            "special": {"ex": True}, "character": False, "regional": False,
        })
        self.assertEqual(patched.status_code, 200, patched.text)
        patched_body = patched.json()
        self.assertEqual(patched_body["holdBinderId"], self.hold.id)
        self.assertTrue(patched_body["special"]["enabled"])
        self.assertTrue(patched_body["special"]["ex"])
        self.assertFalse(patched_body["special"]["holo"])
        self.assertFalse(patched_body["character"])
        self.assertFalse(patched_body["regional"])
        for payload in (
            {"unknown": True},
            {"special": {"unknown": True}},
            {"special": {"enabled": "yes"}},
            {"character": 1},
            {"regional": 1},
        ):
            with self.subTest(payload=payload):
                bad = self.client.patch("/api/sort/setup/options", json=payload)
                self.assertEqual(bad.status_code, 422, bad.text)
        # PATCH works before binders are chosen.
        self.db.query(UserSetting).filter(UserSetting.user_id == self.user.id).delete()
        self.db.commit()
        fresh = self.client.patch("/api/sort/setup/options", json={
            "special": {"enabled": True}, "character": True, "regional": True,
        })
        self.assertEqual(fresh.status_code, 200, fresh.text)
        fresh_body = fresh.json()
        self.assertIsNone(fresh_body["holdBinderId"])
        self.assertIsNone(fresh_body["boxBinderId"])
        self.assertTrue(fresh_body["special"]["enabled"])
        self.assertTrue(fresh_body["character"])
        self.assertTrue(fresh_body["regional"])


if __name__ == "__main__":
    unittest.main()
