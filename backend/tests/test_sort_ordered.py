"""Task 8: ordered never-pull sections (storage, placement, upgrade, organise)."""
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
    from api.sort_organise import router as organise_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
    )
    from services.binder_places import (
        _location_reason, find_places, load_binder_world, normalize_ordered,
        ordered_card_target, ordered_slot_for_dex,
    )
    from services.sort_copies import load_owned_copies

    ORDERED_DEPS = True
except ModuleNotFoundError:
    ORDERED_DEPS = False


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
        "rarity": "Common",
    }
    fields.update(overrides)
    return fields


def world_binder(binder_id, pages=4, columns=4, rows=3, marks=None, ordered=None,
                 protected=False):
    return {
        "id": binder_id,
        "protected": protected,
        "layout": {"page_count": pages, "rows": rows, "columns": columns},
        "pages": dict(marks or {}),
        "ordered": ordered,
    }


def world(binders=None, placements=None, wishes=None):
    return {
        "binders": list(binders or []),
        "placements": list(placements or []),
        "wishes": list(wishes or []),
    }


def placement(binder_id, page, slot, card_id, section="fire", shape=1,
              name=None, lang="en", rarity="Common", variant="Normal",
              condition="NM", member_key=None):
    return {
        "binder_id": binder_id, "page": page, "slot": slot,
        "card_id": card_id, "section": section, "shape": shape,
        "name": name or card_id, "lang": lang,
        "rarity": rarity, "variant": variant, "condition": condition,
        "member_key": member_key,
    }


@unittest.skipUnless(ORDERED_DEPS, "backend test dependencies are not installed")
class SortOrderedPureTests(unittest.TestCase):
    # ── 1. storage / normalization ────────────────────────────────────────

    def test_normalize_ordered_round_trip_junk_pages_and_range(self):
        raw = {"1": "ordered", "2": "ordered", "_ordered": {"dex": [1, 151], "label": "Demo Run"}}
        self.assertEqual(
            normalize_ordered(raw, 40),
            {"pages": [1, 2], "dex": [1, 151], "label": "Demo Run"},
        )
        # Extra entries are ignored, never an error.
        extra = {
            "1": "ordered", "2": "ordered", "3": "fire", "_other": {"x": 1},
            "_ordered": {"dex": [1, 3], "label": "Run", "extra": "ignored"},
        }
        self.assertEqual(
            normalize_ordered(extra, 4),
            {"pages": [1, 2], "dex": [1, 3], "label": "Run"},
        )
        # Pages beyond page_count are dropped; no pages left -> None.
        self.assertIsNone(normalize_ordered(
            {"5": "ordered", "_ordered": {"dex": [1, 3], "label": "x"}}, 4,
        ))
        self.assertEqual(
            normalize_ordered(raw, 1),
            {"pages": [1], "dex": [1, 151], "label": "Demo Run"},
        )
        self.assertEqual(
            normalize_ordered(raw, 2),
            {"pages": [1, 2], "dex": [1, 151], "label": "Demo Run"},
        )
        # Junk input and invalid ranges return None.
        self.assertIsNone(normalize_ordered(None, 40))
        self.assertIsNone(normalize_ordered({}, 40))
        self.assertIsNone(normalize_ordered({"1": "ordered"}, 40))
        self.assertIsNone(normalize_ordered({"1": "ordered", "_ordered": "junk"}, 40))
        self.assertIsNone(normalize_ordered({"1": "ordered", "_ordered": {"dex": [5, 3], "label": "x"}}, 40))
        self.assertIsNone(normalize_ordered({"1": "ordered", "_ordered": {"dex": [0, 3], "label": "x"}}, 40))
        self.assertIsNone(normalize_ordered({"1": "ordered", "_ordered": {"dex": [1, 1026], "label": "x"}}, 40))
        self.assertIsNone(normalize_ordered({"1": "ordered", "_ordered": {"dex": [True, 3], "label": "x"}}, 40))
        self.assertIsNone(normalize_ordered({"1": "ordered", "_ordered": {"dex": [1], "label": "x"}}, 40))
        # A page with an unknown non-integer key is not an ordered page.
        self.assertIsNone(normalize_ordered({"x": "ordered", "_ordered": {"dex": [1, 3], "label": "x"}}, 40))
        # Control: the same marks without _ordered have no ordered section.
        self.assertIsNone(normalize_ordered({"1": "ordered", "2": "ordered"}, 40))

    def test_old_flat_map_readers_ignore_ordered_payload(self):
        binder = world_binder(
            1, pages=4, marks={"1": "ordered", "2": "fire"},
            ordered={"pages": [1], "dex": [1, 3], "label": "Run"},
        )
        # _location_reason reads the flat mark; _ordered never becomes a page.
        reason = _location_reason(
            {"kind": "pocket", "binder_id": 1, "page": 1, "slot": 1},
            {1: binder},
        )
        self.assertEqual(reason, "ordered")
        self.assertIsNone(_location_reason(
            {"kind": "pocket", "binder_id": 1, "page": 2, "slot": 1},
            {1: binder},
        ))
        # The finder still sees the type page and never the ordered page.
        unit = {
            "id": "card:new", "position": 0, "section": "fire", "lang": "en",
            "line": None, "member_key": "new",
            "cards": [{"id": "new", "name": "Demo", "member_key": "new",
                       "is_new": True, "location": None}],
        }
        result = find_places(world([binder]), [unit])[unit["id"]]
        self.assertEqual(result["place"]["page"], 2)

    # ── 2. never pulled ──────────────────────────────────────────────────

    def test_ordered_pocket_never_promised_or_moved_and_control(self):
        ordered_binder = world_binder(
            1, pages=4, marks={"1": "ordered", "2": "fire"},
            ordered={"pages": [1], "dex": [1, 3], "label": "Run"},
        )
        # A new card for the same section cannot use the ordered pocket even
        # though the page has space, and no unit is promised that slot.
        unit = {
            "id": "card:new", "position": 0, "section": "ordered", "lang": "en",
            "line": None, "member_key": "new",
            "cards": [{"id": "new", "name": "Demo", "member_key": "new",
                       "is_new": True, "location": None}],
        }
        result = find_places(world([ordered_binder]), [unit])[unit["id"]]
        self.assertIsNone(result["place"])
        # A relative in an ordered pocket blocks instead of moving.
        cards = [
            {"id": "new", "name": "Demo", "member_key": "4", "is_new": True, "location": None},
            {"id": "old", "name": "Demo", "member_key": "5", "is_new": False,
             "location": {"kind": "pocket", "binder_id": 1, "page": 1, "slot": 1}},
        ]
        family = {
            "id": "line:4:en", "position": 0, "section": "fire", "lang": "en",
            "line": {"id": "4", "section": "fire", "members": [["4", "x"], ["5", "y"]]},
            "line_id": "4", "cards": cards,
        }
        placements = [placement(1, 1, 1, "old", "fire", 1, name="Demo", member_key="5")]
        blocked = find_places(world([ordered_binder], placements=placements), [family])[family["id"]]
        self.assertIsNone(blocked["place"])
        self.assertEqual(blocked["blocked_by"][0]["reason"], "ordered")

        # Control: mark the same page for fire and the relative can move.
        open_binder = world_binder(
            1, pages=4, marks={"1": "fire", "2": "fire"},
        )
        moved = find_places(world([open_binder], placements=placements), [family])[family["id"]]
        self.assertIsNotNone(moved["place"])
        self.assertIn("old", [move["card_id"] for move in moved["place"]["moves"]])

    def test_ordered_copy_reports_reason_and_is_not_movable(self):
        ordered_binder = world_binder(
            1, pages=4, marks={"1": "ordered"},
            ordered={"pages": [1], "dex": [1, 3], "label": "Run"},
        )
        owner = {"id": 1}
        copies = load_owned_copies_for_world(self, ordered_binder, owner)
        self.assertEqual(copies[0]["location"].get("reason"), "ordered")
        self.assertFalse(copies[0]["movable"])

        # Control: the same placement on a fire page is movable.
        open_binder = world_binder(1, pages=4, marks={"1": "fire"})
        control = load_owned_copies_for_world(self, open_binder, owner)
        self.assertNotIn("reason", control[0]["location"])
        self.assertTrue(control[0]["movable"])

    # ── 4. slot math ─────────────────────────────────────────────────────

    def test_slot_math_first_middle_last_before_after_and_overflow(self):
        binder = world_binder(
            1, pages=4, columns=4, rows=3, marks={"1": "ordered", "2": "ordered"},
            ordered={"pages": [1, 2], "dex": [1, 25], "label": "Run"},
        )
        first = ordered_slot_for_dex(binder, 1)
        self.assertEqual((first["page"], first["slot"]), (1, 1))
        middle = ordered_slot_for_dex(binder, 13)
        self.assertEqual((middle["page"], middle["slot"]), (2, 1))
        last = ordered_slot_for_dex(binder, 24)
        self.assertEqual((last["page"], last["slot"]), (2, 12))
        self.assertIsNone(ordered_slot_for_dex(binder, 25))
        self.assertIsNone(ordered_slot_for_dex(binder, 0))
        # Range longer than the pages hold: 12 is the last pocket of one page;
        # 13 overflows (start 12 >= 1 page * 12 pockets) -> rule B4 ask.
        short = world_binder(
            1, pages=4, columns=4, rows=3, marks={"1": "ordered"},
            ordered={"pages": [1], "dex": [1, 25], "label": "Long"},
        )
        self.assertEqual(
            (ordered_slot_for_dex(short, 12)["page"], ordered_slot_for_dex(short, 12)["slot"]),
            (1, 12),
        )
        self.assertIsNone(ordered_slot_for_dex(short, 13))
        card = {"id": "new", "name": "Demo", "member_key": "13", "section": "fire",
                "rarity": "Common", "variant": "Normal", "condition": "NM"}
        overflow = ordered_card_target(world([short]), card)
        self.assertEqual(overflow["status"], "ask")
        self.assertIsNone(overflow["page"])
        # Control: 12 (last pocket of one page) is placed.
        card_last = {**card, "member_key": "12"}
        placed = ordered_card_target(world([short]), card_last)
        self.assertEqual(placed["status"], "place")
        self.assertEqual((placed["page"], placed["slot"]), (1, 12))

    # ── 5. out-of-range, Trainer and Energy never placed ─────────────────

    def test_out_of_range_trainer_and_energy_never_enter_empty_ordered_slots(self):
        binder = world_binder(
            1, pages=4, marks={"1": "ordered"},
            ordered={"pages": [1], "dex": [1, 3], "label": "Run"},
        )
        base = {"id": "new", "name": "Demo", "variant": "Normal",
                "condition": "NM", "rarity": "Common"}
        pokemon = {**base, "member_key": "2", "section": "fire"}
        self.assertEqual(
            ordered_card_target(world([binder]), pokemon)["status"], "place",
        )
        out_of_range = {**base, "member_key": "4", "section": "fire"}
        self.assertEqual(
            ordered_card_target(world([binder]), out_of_range)["status"], "none",
        )
        trainer = {**base, "member_key": "2", "section": "supporters"}
        self.assertEqual(
            ordered_card_target(world([binder]), trainer)["status"], "none",
        )
        energy = {**base, "member_key": "2", "section": "energy"}
        self.assertEqual(
            ordered_card_target(world([binder]), energy)["status"], "none",
        )


def load_owned_copies_for_world(test, binder_world, owner):
    """Run load_owned_copies against a tiny SQLite fixture for one placement."""
    engine = create_engine(
        "sqlite:///:memory:", connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )

    @event.listens_for(engine, "connect")
    def foreign_keys(conn, _record):
        conn.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False)
    db = Session()
    try:
        user = User(username="copies-owner", hashed_password="x", is_active=True)
        card = Card(**card_fields("copies-card_en", "Demo Copy", dex_ids=[2]))
        db.add_all([user, card])
        db.flush()
        binder = Binder(
            name="Copy Binder", user_id=user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={str(page): mark for page, mark in binder_world["pages"].items()},
        )
        db.add(binder)
        db.flush()
        item = CollectionItem(
            user_id=user.id, card_id=card.id, quantity=1,
            variant="Normal", condition="NM", lang="en",
        )
        db.add(item)
        db.flush()
        entry = BinderCard(
            binder_id=binder.id, card_id=card.id, collection_item_id=item.id,
            required_quantity=1,
        )
        db.add(entry)
        db.flush()
        db.add(BinderPlacement(
            id="11111111-1111-4111-8111-111111111111",
            binder_id=binder.id, binder_card_id=entry.id, page=1, slot=1,
        ))
        db.commit()
        return load_owned_copies(db, user.id)
    finally:
        db.close()
        engine.dispose()


@unittest.skipUnless(ORDERED_DEPS, "backend test dependencies are not installed")
class SortOrderedApiTests(unittest.TestCase):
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
        self.user = User(username="ordered-owner", hashed_password="x", is_active=True)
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
            page_sections={
                "1": "ordered", "2": "ordered",
                "_ordered": {"dex": [1, 151], "label": "Demo Run"},
                "3": "fire",
            },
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
        for slot in slots:
            self._placement_seq += 1
            placement_row = BinderPlacement(
                id=f"00000000-0000-4000-8000-{self._placement_seq:012d}",
                binder_id=binder.id, binder_card_id=entry.id,
                page=page, slot=slot,
            )
            self.db.add(placement_row)
            placements.append(placement_row)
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
                matches=[{
                    "id": card.id, "tcg_card_id": card.tcg_card_id, "name": card.name,
                }],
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
                "result": "added", "group": "autoApproved", "cardId": card.id,
                "name": card.name, "options": {},
                "undo": {
                    "collection": {
                        "item_id": existing.id, "quantity": 1, "created": created,
                        "card_id": card.id, "variant": existing.variant,
                        "condition": existing.condition, "lang": existing.lang,
                        "purchase_price": None, "printing_details": [],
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

    def close_sort(self, job):
        self.db.expire_all()
        stored = self.db.get(ScanJob, job.id)
        state = json.loads(json.dumps(stored.sort_state))
        state["status"] = "closed"
        stored.sort_state = state
        self.db.commit()

    # ── 7. API persistence ───────────────────────────────────────────────

    def test_api_ordered_marks_and_payload_persist_and_flat_map_keeps_payload(self):
        saved = self.client.patch(
            f"/api/sort/binders/{self.red.id}",
            json={
                "pages": {"1": "ordered", "2": "ordered"},
                "ordered": {"dex": [1, 151], "label": "Kanto Run"},
            },
        )
        self.assertEqual(saved.status_code, 200, saved.text)
        payload = saved.json()
        self.assertEqual(payload["pages"][0]["section"], "ordered")
        self.assertEqual(
            payload["ordered"],
            {"pages": [1, 2], "dex": [1, 151], "label": "Kanto Run"},
        )
        fetched = self.client.get("/api/sort/binders").json()
        binder_payload = next(b for b in fetched["binders"] if b["id"] == self.red.id)
        self.assertEqual(
            binder_payload["ordered"],
            {"pages": [1, 2], "dex": [1, 151], "label": "Kanto Run"},
        )
        self.assertIn("ordered", fetched["sections"])

        # A client sending only the flat map does not destroy _ordered.
        flat = self.client.patch(
            f"/api/sort/binders/{self.red.id}",
            json={"pages": {"4": "fire"}},
        )
        self.assertEqual(flat.status_code, 200, flat.text)
        self.assertEqual(
            flat.json()["ordered"],
            {"pages": [1, 2], "dex": [1, 151], "label": "Kanto Run"},
        )

        # Unknown payload shapes are dropped, never an error.
        junk = self.client.patch(
            f"/api/sort/binders/{self.red.id}",
            json={"pages": {"1": "ordered"}, "ordered": "not-a-shape"},
        )
        self.assertEqual(junk.status_code, 200, junk.text)
        self.assertEqual(
            junk.json()["ordered"],
            {"pages": [1, 2], "dex": [1, 151], "label": "Kanto Run"},
        )

        # Clearing the last ordered page removes _ordered.
        cleared = self.client.patch(
            f"/api/sort/binders/{self.red.id}",
            json={"pages": {"1": None, "2": None}},
        )
        self.assertEqual(cleared.status_code, 200, cleared.text)
        self.assertIsNone(cleared.json()["ordered"])
        self.db.expire_all()
        stored = self.db.get(Binder, self.red.id)
        self.assertNotIn("_ordered", stored.page_sections)
        # Control: restoring one ordered page without a payload has no section.
        self.red.page_sections = {"1": "ordered"}
        self.db.commit()
        binders = self.client.get("/api/sort/binders").json()["binders"]
        restored = next(b for b in binders if b["id"] == self.red.id)
        self.assertIsNone(restored["ordered"])

    # ── 3. upgrade in place / equal or worse / different card ────────────

    def test_upgrade_in_place_same_card_better_condition_asks_and_swaps(self):
        card = self.add_card("ord-upgrade_en", "Demo Ember", dex_ids=[4], types=["Fire"])
        _, _, old_placements = self.place_owned(
            card, binder=self.red, page=1, slots=(4,), condition="NM",
        )
        job, items = self.make_job([{
            "card": card,
            "capture": {"variant": "Normal", "condition": "Mint"},
        }])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual((record["verdict"], record["question"]), ("ask", "keep_both"))
        ordered_copy = record["copies"][0]
        self.assertEqual(ordered_copy["location"].get("reason"), "ordered")
        self.assertFalse(ordered_copy["movable"])
        question = next(q for q in view["questions"] if q["type"] == "keep_both")
        self.assertIs(question["ordered_upgrade"], True)

        # Negative control: the flag follows the planner. If the planner does
        # not see an ordered upgrade, the same live view reports it as false.
        from unittest.mock import patch
        import services.sort_plan as sort_plan_module
        with patch.object(
            sort_plan_module, "ordered_card_target",
            lambda *args, **kwargs: {"status": "none"},
        ):
            unplanned = self.client.get(f"/api/sort/jobs/{job.id}")
            self.assertEqual(unplanned.status_code, 200, unplanned.text)
            unplanned_question = next(
                q for q in unplanned.json()["questions"] if q["type"] == "keep_both"
            )
            self.assertIs(unplanned_question["ordered_upgrade"], False)
        # An explicit "Put the new one in" is accepted for the ordered pocket.
        accepted = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {str(items[0].id): {"decision": "swap"}}},
        )
        self.assertEqual(accepted.status_code, 200, accepted.text)
        accepted_view = accepted.json()
        self.assertEqual(
            accepted_view["verdicts"][str(items[0].id)]["verdict"], "swap",
        )

        answered = self.answer(job, accepted_view, {
            str(items[0].id): {"decision": "keep_both"},
        })
        record = answered["verdicts"][str(items[0].id)]
        self.assertEqual(record["ordered"].get("upgrade"), True)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertEqual(len(tasks), 1)
        task = tasks[0]
        self.assertEqual(task["kind"], "swap")
        self.assertEqual(task["to"]["binder_id"], self.red.id)
        self.assertEqual((task["to"]["page"], task["to"]["slot"]), (1, 4))
        self.assertEqual(task["old_to"]["binder_id"], self.hold.id)
        self.assertEqual(task["ordered"]["label"], "Demo Run")
        old_placement_id = old_placements[0].id
        ticked = self.tick(job, planned.json(), task["id"], True)
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.db.expire_all()
        # The old copy left the ordered pocket for the holding binder and the
        # new copy took the same pocket.
        self.assertIsNone(self.db.get(BinderPlacement, old_placement_id))
        item_id = items[0].review_outcome["undo"]["collection"]["item_id"]
        pocket = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == self.red.id,
            BinderPlacement.page == 1,
            BinderPlacement.slot == 4,
        ).one()
        pocket_row = self.db.get(BinderCard, pocket.binder_card_id)
        self.assertEqual(pocket_row.collection_item_id, item_id)
        red_row = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.red.id,
            BinderCard.collection_item_id == item_id,
        ).one()
        self.assertEqual(red_row.required_quantity, 1)
        hold_row = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.hold.id,
            BinderCard.collection_item_id == item_id,
        ).one()
        self.assertEqual(hold_row.required_quantity, 1)

        # Negative control: an equal copy has no upgrade and no move.
        self.close_sort(job)
        job2, items2 = self.make_job([{
            "card": card,
            "capture": {"variant": "Normal", "condition": "NM"},
        }])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        record2 = view2["verdicts"][str(items2[0].id)]
        self.assertIn(record2["verdict"], {"keep", "same"})
        self.assertIsNone(record2.get("question"))
        planned2 = self.plan(job2)
        self.assertEqual(planned2.status_code, 200, planned2.text)
        self.assertEqual(planned2.json()["plan"]["tasks"], [])

    def test_different_card_in_ordered_slot_asks_hold_after_skip_and_never_reflows(self):
        occupant = self.add_card("ord-holder_en", "Demo Holder", dex_ids=[4], types=["Fire"])
        newcomer = self.add_card("ord-new_en", "Demo New", dex_ids=[132], types=["Fire"])
        newcomer2 = self.add_card("ord-new2_en", "Demo New Two", dex_ids=[132], types=["Fire"])
        _, _, old_placements = self.place_owned(
            occupant, binder=self.red, page=1, slots=(4,),
        )
        # One pile: two new cards both targeting occupied slots -> one question.
        job, items = self.make_job([
            {"card": newcomer},
            {"card": newcomer2},
        ])
        self.mark_filed(items)
        view = self.begin(job)
        questions = [q for q in view["questions"] if q["type"] == "ordered_slot"]
        self.assertEqual(len(questions), 1)
        question = questions[0]
        self.assertEqual(len(question["rows"]), 2)
        self.assertTrue(all(row["chosen"] is None for row in question["rows"]))
        blocked = self.plan(job)
        self.assertEqual(blocked.status_code, 409)
        self.assertIn("ordered_slot", blocked.json()["detail"]["question_ids"])

        # Hold: the card stays in the starting binder, the ordered pocket stays.
        held = self.answer(job, view, {
            str(items[0].id): {"ordered_action": "hold"},
            str(items[1].id): {"ordered_action": "hold"},
        })
        self.assertEqual(
            [q for q in held["questions"] if q["type"] == "ordered_slot"], [],
        )
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.assertEqual(planned.json()["plan"]["tasks"], [])
        self.db.expire_all()
        still = self.db.get(BinderPlacement, old_placements[0].id)
        self.assertEqual((still.binder_id, still.page, still.slot), (self.red.id, 1, 4))
        self.close_sort(job)

        # After section: first free pocket after the last ordered page, only on
        # a page marked for the card's own section.
        job2, items2 = self.make_job([{"card": newcomer}])
        self.mark_filed(items2)
        view2 = self.begin(job2)
        answered = self.answer(job2, view2, {
            str(items2[0].id): {"ordered_action": "after"},
        })
        record2 = answered["verdicts"][str(items2[0].id)]
        self.assertEqual(record2["ordered"]["action"], "after")
        self.assertEqual(
            (record2["place"]["binder_id"], record2["place"]["page"], record2["place"]["slot"]),
            (self.red.id, 3, 1),
        )
        planned2 = self.plan(job2)
        self.assertEqual(planned2.status_code, 200, planned2.text)
        tasks2 = planned2.json()["plan"]["tasks"]
        self.assertEqual(len(tasks2), 1)
        self.assertEqual(
            (tasks2[0]["to"]["page"], tasks2[0]["to"]["slot"]), (3, 1),
        )
        self.assertEqual(tasks2[0]["ordered"]["label"], "Demo Run")
        self.close_sort(job2)

        # Skip: normal filing into the card's own section (fire page 3 slot 1
        # is taken by the previous sort? use a fresh job after unticking? use
        # another binder page: red has only page 3 fire; previous job was closed
        # without tick so it is still free).
        job3, items3 = self.make_job([{"card": newcomer}])
        self.mark_filed(items3)
        view3 = self.begin(job3)
        skipped = self.answer(job3, view3, {
            str(items3[0].id): {"ordered_action": "skip"},
        })
        record3 = skipped["verdicts"][str(items3[0].id)]
        self.assertIsNone(record3.get("ordered"))
        self.assertEqual(record3["place"]["page"], 3)
        self.close_sort(job3)

        # Control: the ordered pocket was never emptied or moved.
        self.db.expire_all()
        still = self.db.get(BinderPlacement, old_placements[0].id)
        self.assertEqual((still.binder_id, still.page, still.slot), (self.red.id, 1, 4))

    def test_better_copy_of_card_outside_range_never_touches_ordered_section(self):
        card = self.add_card("ord-out_en", "Demo Out", dex_ids=[900], types=["Fire"])
        self.place_owned(card, binder=self.red, page=3, slots=(1,), condition="NM")
        job, items = self.make_job([{
            "card": card,
            "capture": {"variant": "Normal", "condition": "Mint"},
        }])
        self.mark_filed(items)
        view = self.begin(job)
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["verdict"], "swap")
        self.assertNotEqual(record.get("ordered"), True)
        self.assertEqual(record["place"]["page"], 3)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        tasks = planned.json()["plan"]["tasks"]
        self.assertEqual(tasks[0]["to"]["page"], 3)
        self.assertNotEqual(tasks[0].get("section"), "ordered")
        self.close_sort(job)

    # ── 6. Organise skips ordered pages as a source ──────────────────────

    def test_organise_source_skips_ordered_pages_with_note_and_keeps_rest(self):
        in_ordered = self.add_card("ord-src_en", "Demo Ordered", dex_ids=[4], types=["Fire"])
        movable = self.add_card(
            "ord-move_en", "Demo Mover", supertype="Trainer", trainer_type="Item",
            types=[], dex_ids=[],
        )
        self.red.page_sections = {**self.red.page_sections, "4": "items"}
        self.db.commit()
        self.place_owned(in_ordered, binder=self.red, page=1, slots=(4,))
        self.place_owned(movable, binder=self.red, page=3, slots=(4,))
        body = {
            "binder_ids": [self.red.id],
            "sections": ["fire", "items"],
            "special_copy_ids": [],
            "answers": {},
            "add_wishes": True,
        }
        response = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(response.status_code, 200, response.text)
        preview = response.json()
        ordered_left = next(
            group for group in preview["left"] if group["reason"] == "ordered"
        )
        self.assertEqual(
            [card["card_id"] for card in ordered_left["cards"]], [in_ordered.id],
        )
        # The rest of the binder behaves normally: the fire copy still moves.
        self.assertGreaterEqual(preview["counts"]["place"], 1)
        started = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(started.status_code, 200, started.text)
        tasks = started.json()["tasks"]
        self.assertFalse(any(
            (task.get("copy") or {}).get("card_id") == in_ordered.id
            for task in tasks
        ))
        self.assertTrue(any(
            (task.get("copy") or {}).get("card_id") == movable.id
            for task in tasks
        ))
        finished = self.client.post(
            "/api/sort/organise/finish",
            json={"rev": started.json()["rev"]},
        )
        self.assertEqual(finished.status_code, 200, finished.text)
        # Ordered page is not offered as a section.
        overview = self.client.get("/api/sort/organise").json()
        self.assertNotIn("ordered", [entry["section"] for entry in overview["sections"]])


if __name__ == "__main__":
    unittest.main()
