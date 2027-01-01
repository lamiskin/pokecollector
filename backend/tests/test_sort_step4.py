"""Step 4 sort new cards: filing checks, frozen plan, boxing, moves, replanning."""
import copy
import datetime
import json
import unittest
from unittest.mock import patch

try:
    from fastapi import FastAPI, HTTPException
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.scan_jobs import (
        ResolveAndAddScanItemRequest,
        resolve_and_add_scan_job_item,
    )
    from api.sort_cards import router as sort_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
    )
    from services.sort_plan import order_plan_tasks

    STEP4_DEPS = True
except ModuleNotFoundError:
    STEP4_DEPS = False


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


@unittest.skipUnless(STEP4_DEPS, "backend test dependencies are not installed")
class SortStep4Tests(unittest.TestCase):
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
        self.user = User(username="step4-owner", hashed_password="x", is_active=True)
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

    # ── helpers ──────────────────────────────────────────────────────────

    def add_card(self, card_id, name, **overrides):
        card = Card(**card_fields(card_id, name, **overrides))
        self.db.add(card)
        self.db.flush()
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
        for index, slot in enumerate(slots):
            self.db.add(BinderPlacement(
                id=f"00000000-0000-4000-8000-{binder.id:04d}{page:04d}{index:04d}{slot:04d}",
                binder_id=binder.id, binder_card_id=entry.id,
                page=page, slot=slot,
            ))
        self.db.commit()
        return item, entry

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
                capture_defaults=spec.get("capture", {"variant": "Normal", "condition": "NM"}),
            )
            self.db.add(item)
            items.append(item)
        self.db.commit()
        return job, items

    def mark_filed(self, items, *, binder=None, in_hold=True):
        """Simulate resolve-and-add having filed each item."""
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

    def close_sort(self, job):
        self.db.expire_all()
        stored = self.db.get(ScanJob, job.id)
        state = json.loads(json.dumps(stored.sort_state))
        state["status"] = "closed"
        stored.sort_state = state
        self.db.commit()

    def plan(self, job, unit_key=None):
        return self.client.post(
            f"/api/sort/jobs/{job.id}/plan",
            json={"unit_key": unit_key} if unit_key else {},
        )

    # ── filing retry ─────────────────────────────────────────────────────

    def test_filing_retry_adds_each_card_once_and_new_photo_still_adds(self):
        card = self.add_card("sort-filing-1_en", "Filing Card", dex_ids=[4])
        job, items = self.make_job([{"card": card}, {"card": card}])
        data = ResolveAndAddScanItemRequest(
            card_id=card.id,
            confirmed_card_id=card.tcg_card_id,
            quantity=1,
            condition="NM",
            variant="Normal",
            lang="en",
            binder_id=self.hold.id,
            review_group="autoApproved",
        )
        with patch("services.scan_trace.record_ground_truth", return_value=1):
            first = resolve_and_add_scan_job_item(
                job.id, items[0].id, data, db=self.db, current_user=self.user,
            )
            self.assertEqual(first["binder_allocation"]["allocated"], 1)
            # A dropped response means the client retries the same photo.
            with self.assertRaises(HTTPException) as duplicate:
                resolve_and_add_scan_job_item(
                    job.id, items[0].id, data, db=self.db, current_user=self.user,
                )
            self.assertEqual(duplicate.exception.status_code, 409)
            self.db.expire_all()
            self.assertEqual(
                self.db.query(CollectionItem)
                .filter(CollectionItem.user_id == self.user.id, CollectionItem.card_id == card.id)
                .one().quantity,
                1,
            )
            # Control: a new photo of the same card still adds one more copy.
            second = resolve_and_add_scan_job_item(
                job.id, items[1].id, data, db=self.db, current_user=self.user,
            )
            self.assertEqual(second["binder_allocation"]["allocated"], 1)
            self.db.expire_all()
            self.assertEqual(
                self.db.query(CollectionItem)
                .filter(CollectionItem.user_id == self.user.id, CollectionItem.card_id == card.id)
                .one().quantity,
                2,
            )
            allocation = (
                self.db.query(BinderCard)
                .filter(BinderCard.binder_id == self.hold.id, BinderCard.card_id == card.id)
                .one()
            )
            self.assertEqual(allocation.required_quantity, 2)

    def test_plan_never_continues_with_a_card_not_in_the_starting_binder(self):
        card = self.add_card("sort-not-hold_en", "Not In Hold", dex_ids=[4])
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items, binder=self.red, in_hold=False)
        self.begin(job)
        refused = self.plan(job)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_not_in_hold")
        self.close_sort(job)
        # Control: a card actually in the starting binder plans.
        card2 = self.add_card("sort-in-hold_en", "In Hold", dex_ids=[4])
        job2, items2 = self.make_job([{"card": card2}])
        self.mark_filed(items2, in_hold=True)
        self.begin(job2)
        accepted = self.plan(job2)
        self.assertEqual(accepted.status_code, 200, accepted.text)
        self.assertIsNotNone(accepted.json()["plan"])
        self.assertTrue(accepted.json()["plan"]["tasks"])

    def test_plan_rejects_unresolved_items_and_needs_all_questions_answered(self):
        card = self.add_card("sort-wait_en", "Waiting Card", dex_ids=[4])
        job, items = self.make_job([{"card": card}])
        self.begin(job)
        response = self.plan(job)
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["detail"]["code"], "sort_not_filed")

    # ── boxing rules and graduation ──────────────────────────────────────

    def test_graduation_lone_card_is_boxed_and_relative_arrives_both_are_placed(self):
        bulbasaur = self.add_card(
            "sort-bulbasaur_en", "Bulbasaur", types=["Grass"], dex_ids=[1],
        )
        ivysaur = self.add_card(
            "sort-ivysaur_en", "Ivysaur", types=["Grass"], dex_ids=[2],
        )
        self.db.add(Binder(
            name="Green Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "grass"},
        ))
        self.db.commit()
        # Lone Bulbasaur evolves but has no relative kept anywhere: boxed.
        lone_job, lone_items = self.make_job([{"card": bulbasaur}])
        self.mark_filed(lone_items)
        self.begin(lone_job)
        lone = self.plan(lone_job)
        self.assertEqual(lone.status_code, 200, lone.text)
        self.assert_view_plan_consistent(lone.json())
        lone_tasks = lone.json()["plan"]["tasks"]
        self.assertEqual(len(lone_tasks), 1)
        self.assertEqual(lone_tasks[0]["kind"], "box")
        self.assertEqual(lone_tasks[0]["reason"], "lone")
        self.assertEqual(lone_tasks[0]["to"]["binder_id"], self.box.id)
        self.close_sort(lone_job)
        # Control: a relative arrives in the same pile, so both move into the family.
        family_job, family_items = self.make_job([
            {"card": bulbasaur}, {"card": ivysaur},
        ])
        self.mark_filed(family_items)
        self.begin(family_job)
        family = self.plan(family_job)
        self.assertEqual(family.status_code, 200, family.text)
        self.assert_view_plan_consistent(family.json())
        family_tasks = family.json()["plan"]["tasks"]
        self.assertTrue(all(task["kind"] == "put" for task in family_tasks))
        self.assertEqual(len({(task["to"]["binder_id"], task["to"]["page"]) for task in family_tasks}), 1)
        self.assertEqual({task["shape"] for task in family_tasks}, {3})
        self.assertEqual(len({task["to"]["slot"] for task in family_tasks}), 2)

    def test_relative_waiting_in_singles_box_graduates_with_new_card(self):
        bulbasaur = self.add_card(
            "sort-box-bulba_en", "Bulbasaur", types=["Grass"], dex_ids=[1],
        )
        ivysaur = self.add_card(
            "sort-box-ivy_en", "Ivysaur", types=["Grass"], dex_ids=[2],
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
        self.begin(job)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.assert_view_plan_consistent(planned.json())
        tasks = planned.json()["plan"]["tasks"]
        self.assertEqual(sorted(task["kind"] for task in tasks), ["move", "put"])
        move = next(task for task in tasks if task["kind"] == "move")
        put = next(task for task in tasks if task["kind"] == "put")
        self.assertEqual(move["from"]["kind"], "box")
        self.assertEqual(move["from"]["binder_id"], self.box.id)
        self.assertEqual(move["to"]["binder_id"], put["to"]["binder_id"])
        self.assertEqual(move["unit_key"], put["unit_key"])
        self.assertFalse(any(task["kind"] == "box" for task in tasks))

    def test_protected_family_is_boxed_and_unprotected_relative_can_move(self):
        bulbasaur = self.add_card(
            "sort-proto-bulba_en", "Bulbasaur", types=["Grass"], dex_ids=[1],
        )
        ivysaur = self.add_card(
            "sort-proto-ivy_en", "Ivysaur", types=["Grass"], dex_ids=[2],
        )
        self.place_owned(ivysaur, binder=self.protected, slots=(1,))
        self.db.add(Binder(
            name="Green Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "grass"},
        ))
        self.db.commit()
        job, items = self.make_job([{"card": bulbasaur}])
        self.mark_filed(items)
        self.begin(job)
        blocked = self.plan(job)
        self.assertEqual(blocked.status_code, 200, blocked.text)
        tasks = blocked.json()["plan"]["tasks"]
        self.assertEqual(tasks[0]["kind"], "box")
        self.assertEqual(tasks[0]["reason"], "blocked")
        self.close_sort(job)
        # Control: same relative in the marked, unprotected binder lets the family move.
        ivysaur_copy = self.add_card(
            "sort-proto-ivy-en", "Ivysaur", types=["Grass"], dex_ids=[2],
        )
        self.db.query(BinderPlacement).delete()
        self.db.query(BinderCard).delete()
        self.db.query(CollectionItem).delete()
        self.db.commit()
        self.place_owned(ivysaur_copy, binder=self.red, page=2, slots=(1,))
        job2, items2 = self.make_job([{"card": bulbasaur}])
        self.mark_filed(items2)
        self.begin(job2)
        allowed = self.plan(job2)
        self.assertEqual(allowed.status_code, 200, allowed.text)
        move_tasks = allowed.json()["plan"]["tasks"]
        self.assertTrue(any(task["kind"] == "move" for task in move_tasks), move_tasks)
        self.assertFalse(any(task["kind"] == "box" for task in move_tasks), move_tasks)

    def test_spare_page_declined_boxes_and_accepted_marks_the_page(self):
        # Fill every fire pocket on the only marked fire page with unrelated cards.
        for slot in range(1, 13):
            card_slot = self.add_card(
                f"sort-filler-{slot}_en", f"Filler {slot}", types=["Fire"], dex_ids=[],
            )
            self.place_owned(card_slot, binder=self.red, page=1, slots=(slot,))
        new_card = self.add_card(
            "sort-fire-new_en", "New Fire", types=["Fire"], dex_ids=[],
        )
        job, items = self.make_job([{"card": new_card}])
        self.mark_filed(items)
        view = self.begin(job)
        spare_questions = [q for q in view["questions"] if q["type"] == "spare"]
        self.assertEqual(len(spare_questions), 1)
        self.assertEqual(spare_questions[0]["spare"]["page"], 4)
        question = spare_questions[0]
        # Unanswered spare question stops planning.
        refused = self.plan(job)
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_spare_unanswered")
        # Declining keeps the card in the Singles box and leaves the spare unmarked.
        answered = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={
                "rev": view["rev"],
                "choices": {str(question["item_id"]): {"accept_spare": False}},
            },
        )
        self.assertEqual(answered.status_code, 200, answered.text)
        declined = self.plan(job)
        self.assertEqual(declined.status_code, 200, declined.text)
        tasks = declined.json()["plan"]["tasks"]
        self.assertEqual(tasks[0]["kind"], "box")
        self.assertEqual(tasks[0]["reason"], "declined")
        self.db.expire_all()
        self.assertEqual(
            self.db.get(Binder, self.red.id).page_sections.get("4"), None,
        )
        self.close_sort(job)
        # Control: accepting marks the spare page and places the card there.
        job2, items2 = self.make_job([{"card": new_card}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        question2 = next(q for q in view2["questions"] if q["type"] == "spare")
        self.client.put(
            f"/api/sort/jobs/{job2.id}/choices",
            json={
                "rev": view2["rev"],
                "choices": {str(question2["item_id"]): {"accept_spare": True}},
            },
        )
        accepted = self.plan(job2)
        self.assertEqual(accepted.status_code, 200, accepted.text)
        tasks2 = accepted.json()["plan"]["tasks"]
        self.assertEqual(tasks2[0]["kind"], "put")
        self.assertEqual(tasks2[0]["to"]["binder_id"], self.red.id)
        self.assertEqual(tasks2[0]["to"]["page"], 4)
        self.db.expire_all()
        self.assertEqual(
            self.db.get(Binder, self.red.id).page_sections.get("4"), "fire",
        )

    # ── move ordering ────────────────────────────────────────────────────

    def test_move_freeing_a_needed_pocket_is_ordered_before_the_put(self):
        tasks = [
            {
                "id": "put:new",
                "unit_key": "line:37:en",
                "kind": "put",
                "to": {"kind": "pocket", "binder_id": 9, "page": 1, "slot": 2},
            },
            {
                "id": "move:old",
                "unit_key": "line:37:en",
                "kind": "move",
                "from": {"kind": "pocket", "binder_id": 9, "page": 1, "slot": 2},
                "to": {"kind": "pocket", "binder_id": 9, "page": 1, "slot": 5},
            },
        ]
        ordered = order_plan_tasks(copy.deepcopy(tasks))
        self.assertEqual([task["id"] for task in ordered], ["move:old", "put:new"])
        # Control: a move that frees an unrelated pocket does not jump ahead.
        unrelated = copy.deepcopy(tasks)
        unrelated[1]["from"]["slot"] = 8
        ordered_unrelated = order_plan_tasks(unrelated)
        self.assertEqual([task["id"] for task in ordered_unrelated], ["put:new", "move:old"])

    def test_real_plan_puts_a_move_before_the_put_that_needs_its_pocket(self):
        # Existing Vulpix at slot 2 of the marked fire page; new Ninetales.
        # The pair moves into slots 1-2, so Vulpix moves 2 -> 1 and Ninetales
        # takes slot 2 only after Vulpix leaves it.
        vulpix = self.add_card("sort-vulpix_en", "Vulpix", dex_ids=[37])
        ninetales = self.add_card("sort-ninetales_en", "Ninetales", dex_ids=[38])
        self.place_owned(vulpix, binder=self.red, page=1, slots=(2,))
        job, items = self.make_job([{"card": ninetales}])
        self.mark_filed(items)
        self.begin(job)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        kinds = [task["kind"] for task in tasks]
        self.assertEqual(kinds, ["move", "put"], tasks)
        move, put = tasks
        self.assertEqual(move["from"]["slot"], 2)
        self.assertEqual(move["to"]["slot"], 1)
        self.assertEqual(put["to"]["slot"], 2)

    # ── frozen plan, change flag, re-plan one unit ───────────────────────

    def test_plan_is_frozen_and_replan_only_changes_that_unit(self):
        first = self.add_card("sort-plan-1_en", "Plan One", dex_ids=[])
        second = self.add_card("sort-plan-2_en", "Plan Two", dex_ids=[])
        job, items = self.make_job([{"card": first}, {"card": second}])
        self.mark_filed(items)
        self.begin(job)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        view = planned.json()
        plan_tasks = view["plan"]["tasks"]
        self.assertEqual(len(plan_tasks), 2)
        rev = view["rev"]

        # Planning again keeps the same frozen tasks and revision.
        again = self.plan(job)
        self.assertEqual(again.status_code, 200, again.text)
        self.assertEqual(again.json()["rev"], rev)
        self.assertEqual(again.json()["plan"]["tasks"], plan_tasks)

        # Occupy the first task's planned pocket: it shows changed, the other not.
        first_task = next(task for task in plan_tasks if task["to"].get("kind") == "pocket")
        blocker = self.add_card("sort-blocker_en", "Blocker", dex_ids=[])
        self.place_owned(
            blocker, binder=self.red, page=first_task["to"]["page"],
            slots=(first_task["to"]["slot"],),
        )
        changed_view = self.client.get(f"/api/sort/jobs/{job.id}").json()
        by_id = {task["id"]: task for task in changed_view["plan"]["tasks"]}
        self.assertTrue(by_id[first_task["id"]]["changed"])
        self.assertFalse(by_id[plan_tasks[1]["id"]]["changed"])

        replanned = self.plan(job, unit_key=first_task["unit_key"])
        self.assertEqual(replanned.status_code, 200, replanned.text)
        new_view = replanned.json()
        self.assertGreater(new_view["rev"], rev)
        new_by_id = {task["id"]: task for task in new_view["plan"]["tasks"]}
        # The other unit's task is untouched.
        self.assertEqual(new_by_id[plan_tasks[1]["id"]], by_id[plan_tasks[1]["id"]])
        # The replanned unit moved to a different pocket or was boxed.
        new_unit_tasks = [
            task for task in new_view["plan"]["tasks"]
            if task["unit_key"] == first_task["unit_key"]
        ]
        self.assertTrue(new_unit_tasks)
        if new_unit_tasks[0]["kind"] == "put":
            self.assertNotEqual(
                (new_unit_tasks[0]["to"]["page"], new_unit_tasks[0]["to"]["slot"]),
                (first_task["to"]["page"], first_task["to"]["slot"]),
            )
        else:
            self.assertEqual(new_unit_tasks[0]["kind"], "box")
        self.assertTrue(all(not task["changed"] for task in new_unit_tasks))

    # ── preview destinations must equal the frozen plan ──────────────────

    def _preview_slot(self, record):
        place = record.get("place") or {}
        if place.get("slot") is not None:
            return int(place["slot"])
        member_slots = place.get("member_slots")
        if isinstance(member_slots, dict):
            key = str(record.get("member_key") or record.get("card_id"))
            self.assertIn(key, member_slots, (record, place))
            return int(member_slots[key])
        slots = place.get("slots") or []
        if len(slots) == 1:
            return int(slots[0])
        self.fail(f"record has no single own pocket: {record}")

    def assert_view_plan_consistent(self, view):
        tasks = (view.get("plan") or {}).get("tasks") or []
        own_tasks = {}
        for task in tasks:
            if task.get("item_id") is not None:
                own_tasks.setdefault(str(task["item_id"]), []).append(task)
        for record in view["verdicts"].values():
            if record.get("question"):
                continue
            item_id = str(record["item_id"])
            item_tasks = own_tasks.get(item_id, [])
            verdict = record.get("verdict")
            reason = record.get("reason")
            if reason in {"duplicate", "duplicate_owned"} or verdict in {"keep", "same", "stay", "missing"}:
                self.assertEqual(item_tasks, [], (record, item_tasks))
                continue
            if verdict == "ask":
                continue
            if verdict in {"new", "keep_both"} and not item_tasks:
                # Only a lone/full unit whose spare page was declined/full may
                # have no task when the preview says box.
                self.assertIsNone((record.get("place") or {}).get("binder_id"), (record, item_tasks))
                continue
            self.assertEqual(len(item_tasks), 1, (record, item_tasks))
            task = item_tasks[0]
            to = task.get("to") or {}
            place = record.get("place") or {}
            if task["kind"] == "put":
                self.assertEqual(place.get("binder_id"), to.get("binder_id"), (record, task))
                self.assertEqual(place.get("page"), to.get("page"), (record, task))
                self.assertEqual(self._preview_slot(record), to.get("slot"), (record, task))
            elif task["kind"] == "box":
                self.assertIn(verdict, {"new", "keep_both"}, (record, task))
                self.assertIsNone(place.get("binder_id"), (record, task))
                self.assertEqual(to.get("binder_id"), self.box.id, (record, task))
                self.assertEqual(record.get("box_reason"), task.get("reason"), (record, task))
                self.assertEqual(record.get("box_binder_id"), to.get("binder_id"), (record, task))
            elif task["kind"] == "swap":
                location = place.get("location") or place
                self.assertEqual(location.get("binder_id"), to.get("binder_id"), (record, task))
                self.assertEqual(location.get("page"), to.get("page"), (record, task))
                self.assertEqual(location.get("slot"), to.get("slot"), (record, task))

    def test_preview_destinations_match_plan_for_columns_pairs_singles_swaps_and_duplicates(self):
        green = Binder(
            name="Green Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "grass"},
        )
        self.db.add(green)
        self.db.commit()
        bulbasaur = self.add_card("cons-bulba_en", "Bulbasaur", types=["Grass"], dex_ids=[1])
        ivysaur = self.add_card("cons-ivy_en", "Ivysaur", types=["Grass"], dex_ids=[2])
        single = self.add_card("cons-fire_en", "Fire Single", types=["Fire"], dex_ids=[])
        job, items = self.make_job([{"card": single}, {"card": bulbasaur}, {"card": ivysaur}])
        self.mark_filed(items)
        self.begin(job)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        view = planned.json()
        self.assert_view_plan_consistent(view)
        # Family members share a page but each preview row names its own pocket.
        family_tasks = [
            task for task in view["plan"]["tasks"]
            if task.get("kind") == "put" and task.get("unit_key") == view["verdicts"][str(items[1].id)]["unit_key"]
        ]
        self.assertEqual(len(family_tasks), 2)
        self.assertEqual(len({(task["to"]["binder_id"], task["to"]["page"]) for task in family_tasks}), 1)
        self.assertEqual(len({task["to"]["slot"] for task in family_tasks}), 2)
        self.close_sort(job)

        # Swap: the new better copy matches the old copy's own pocket.
        owned_card = self.add_card("cons-swap_en", "Swap Card", types=["Water"], dex_ids=[])
        self.place_owned(owned_card, binder=self.red, page=3, slots=(4,), condition="LP")
        swap_job, swap_items = self.make_job([
            {"card": owned_card, "capture": {"variant": "Normal", "condition": "NM"}},
        ])
        self.mark_filed(swap_items)
        self.begin(swap_job)
        swapped = self.plan(swap_job)
        self.assertEqual(swapped.status_code, 200, swapped.text)
        swap_view = swapped.json()
        self.assert_view_plan_consistent(swap_view)
        swap_task = next(task for task in swap_view["plan"]["tasks"] if task["kind"] == "swap")
        self.assertEqual((swap_task["to"]["binder_id"], swap_task["to"]["page"], swap_task["to"]["slot"]), (self.red.id, 3, 4))
        self.close_sort(swap_job)

        # Exact duplicate of an owned copy: no preference question, no task.
        dup_card = self.add_card("cons-dup_en", "Dup Card", types=["Fire"], dex_ids=[])
        self.place_owned(dup_card, binder=self.box, variant="Normal", condition="NM")
        dup_job, dup_items = self.make_job([
            {"card": dup_card, "capture": {"variant": "Normal", "condition": "NM"}},
        ])
        self.mark_filed(dup_items)
        dup_begin = self.begin(dup_job)
        self.assertEqual(dup_begin["verdicts"][str(dup_items[0].id)]["reason"], "duplicate_owned")
        self.assertEqual(dup_begin["questions"], [])
        dup_plan = self.plan(dup_job)
        self.assertEqual(dup_plan.status_code, 200, dup_plan.text)
        self.assert_view_plan_consistent(dup_plan.json())
        self.close_sort(dup_job)

        # Pile duplicate: the loser stays, the winner's preview matches its task.
        pair = self.add_card("cons-pair_en", "Pile Pair", types=["Fire"], dex_ids=[])
        pair_job, pair_items = self.make_job([
            {"card": pair, "capture": {"variant": "Normal", "condition": "NM"}},
            {"card": pair, "capture": {"variant": "Normal", "condition": "MP"}},
        ])
        self.mark_filed(pair_items)
        self.begin(pair_job)
        pair_plan = self.plan(pair_job)
        self.assertEqual(pair_plan.status_code, 200, pair_plan.text)
        self.assert_view_plan_consistent(pair_plan.json())
        self.close_sort(pair_job)

    def test_preview_destinations_match_plan_for_box_and_spare(self):
        # Fill every fire pocket on the only marked fire page.
        for slot in range(1, 13):
            filler = self.add_card(f"cons-fill-{slot}_en", f"Filler {slot}", types=["Fire"], dex_ids=[])
            self.place_owned(filler, binder=self.red, page=1, slots=(slot,))
        new_card = self.add_card("cons-fire-spare_en", "Fire Spare", types=["Fire"], dex_ids=[])
        job, items = self.make_job([{"card": new_card}])
        self.mark_filed(items)
        view = self.begin(job)
        question = next(q for q in view["questions"] if q["type"] == "spare")
        self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {str(question["item_id"]): {"accept_spare": False}}},
        )
        declined = self.plan(job)
        self.assertEqual(declined.status_code, 200, declined.text)
        declined_view = declined.json()
        self.assert_view_plan_consistent(declined_view)
        self.assertEqual(declined_view["plan"]["tasks"][0]["kind"], "box")
        self.close_sort(job)
        job2, items2 = self.make_job([{"card": new_card}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        question2 = next(q for q in view2["questions"] if q["type"] == "spare")
        self.client.put(
            f"/api/sort/jobs/{job2.id}/choices",
            json={"rev": view2["rev"], "choices": {str(question2["item_id"]): {"accept_spare": True}}},
        )
        accepted = self.plan(job2)
        self.assertEqual(accepted.status_code, 200, accepted.text)
        accepted_view = accepted.json()
        self.assert_view_plan_consistent(accepted_view)
        self.assertEqual(accepted_view["plan"]["tasks"][0]["kind"], "put")

    def test_preview_destinations_match_plan_for_blocked_protected_and_unmarked_relatives(self):
        green = Binder(
            name="Green Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"2": "grass"},
        )
        self.db.add(green)
        self.db.commit()
        bulbasaur = self.add_card("rel-blk-bulba_en", "Bulbasaur", types=["Grass"], dex_ids=[1])
        ivysaur = self.add_card("rel-blk-ivy_en", "Ivysaur", types=["Grass"], dex_ids=[2])
        # Relative on an unmarked page blocks the family into the Singles box.
        self.place_owned(ivysaur, binder=green, page=1, slots=(1,))
        job, items = self.make_job([{"card": bulbasaur}])
        self.mark_filed(items)
        self.begin(job)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        view = planned.json()
        self.assert_view_plan_consistent(view)
        record = view["verdicts"][str(items[0].id)]
        task = next(task for task in view["plan"]["tasks"] if task.get("item_id") == items[0].id)
        self.assertEqual(task["kind"], "box")
        self.assertEqual(task["reason"], "blocked")
        self.assertIsNone(record["place"])
        self.assertEqual(record["box_reason"], "blocked")
        self.assertEqual(record["box_binder_id"], self.box.id)
        self.close_sort(job)

        # Relative in a protected binder blocks the same way.
        protected_ivysaur = self.add_card(
            "rel-blk-ivy-protected_en", "Ivysaur", types=["Grass"], dex_ids=[2],
        )
        self.place_owned(protected_ivysaur, binder=self.protected, page=1, slots=(2,))
        # Move the unmarked copy out so only the protected relative remains.
        self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == green.id,
        ).delete()
        self.db.query(BinderCard).filter(BinderCard.binder_id == green.id).delete()
        self.db.query(CollectionItem).filter(
            CollectionItem.card_id == ivysaur.id,
        ).delete()
        self.db.commit()
        job2, items2 = self.make_job([{"card": bulbasaur}])
        self.mark_filed(items2)
        self.begin(job2)
        planned2 = self.plan(job2)
        self.assertEqual(planned2.status_code, 200, planned2.text)
        view2 = planned2.json()
        self.assert_view_plan_consistent(view2)
        record2 = view2["verdicts"][str(items2[0].id)]
        task2 = next(task for task in view2["plan"]["tasks"] if task.get("item_id") == items2[0].id)
        self.assertEqual(task2["kind"], "box")
        self.assertEqual(task2["reason"], "blocked")
        self.assertIsNone(record2["place"])
        self.assertEqual(record2["box_reason"], "blocked")
        self.close_sort(job2)

    def test_preview_destinations_match_plan_for_ordered_151(self):
        binder = self.db.get(Binder, self.red.id)
        binder.page_sections = {
            "1": "ordered",
            "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
        }
        self.db.commit()
        card = self.add_card("cons-ordered_en", "Ordered Mon", types=["Fire"], dex_ids=[4])
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["ordered"]["label"], "Kanto 1–151")
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        planned_view = planned.json()
        self.assert_view_plan_consistent(planned_view)
        task = next(task for task in planned_view["plan"]["tasks"] if task.get("item_id") == items[0].id)
        self.assertEqual((task["to"]["binder_id"], task["to"]["page"]), (self.red.id, 1))

    def test_plan_tasks_carry_artwork_and_card_snapshots(self):
        card = self.add_card(
            "sort-art_en", "Art Card", dex_ids=[],
            images_small="/api/images/card/sort-art_en/small",
            images_large="/api/images/card/sort-art_en/large",
        )
        job, items = self.make_job([{"card": card}])
        self.mark_filed(items)
        self.begin(job)
        tasks = self.plan(job).json()["plan"]["tasks"]
        self.assertEqual(tasks[0]["card"]["images_small"], card.images_small)
        self.assertEqual(tasks[0]["card"]["images_large"], card.images_large)
        self.assertEqual(tasks[0]["card"]["tcg_card_id"], card.tcg_card_id)


if __name__ == "__main__":
    unittest.main()
