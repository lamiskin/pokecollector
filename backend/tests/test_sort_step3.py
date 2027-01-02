"""Step 3 sort new cards: answers applied, placements for going cards, unsure items."""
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
        Binder, BinderCard, BinderPlacement, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
    )

    STEP3_DEPS = True
except ModuleNotFoundError:
    STEP3_DEPS = False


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


@unittest.skipUnless(STEP3_DEPS, "backend test dependencies are not installed")
class SortStep3Tests(unittest.TestCase):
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
        self.user = User(username="step3-owner", hashed_password="x", is_active=True)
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
                "1": "fire", "2": "supporters", "3": "items",
                "4": "colorless", "5": "water", "6": "psychic",
            },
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
        self.db.close()
        self.engine.dispose()

    # ── helpers ──────────────────────────────────────────────────────────

    def add_card(self, card_id, name, **overrides):
        card = Card(**card_fields(card_id, name, **overrides))
        self.db.add(card)
        self.db.flush()
        return card

    def add_owned(self, card, *, binder=None, variant="Normal", condition="NM",
                  quantity=1, slots=()):
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=quantity,
            variant=variant, condition=condition, lang="en",
        )
        self.db.add(item)
        self.db.flush()
        entry = BinderCard(
            binder_id=(binder or self.red).id, card_id=card.id,
            collection_item_id=item.id, required_quantity=max(quantity, len(slots) or 1),
        )
        self.db.add(entry)
        self.db.flush()
        for index, slot in enumerate(slots):
            self.db.add(BinderPlacement(
                id=f"00000000-0000-4000-8000-{index:012d}",
                binder_id=(binder or self.red).id, binder_card_id=entry.id,
                page=1, slot=slot,
            ))
        self.db.commit()
        return item

    def make_job(self, specs):
        now = datetime.datetime.utcnow()
        job = ScanJob(
            user_id=self.user.id, status="done",
            created_at=now, updated_at=now,
            expires_at=now + datetime.timedelta(days=14),
        )
        self.db.add(job)
        self.db.flush()
        items = []
        for position, spec in enumerate(specs):
            card = spec["card"]
            auto = spec.get("auto", True)
            resolved = spec.get("resolved", False)
            outcome = spec.get("outcome")
            matches = spec.get("matches", [{
                "id": card.id, "tcg_card_id": card.tcg_card_id,
            }] if card is not None else [])
            recognized = spec.get("recognized")
            if auto and recognized is None:
                recognized = {"_agreement": {"agrees": True, "cardId": card.id}} if card else None
            item = ScanJobItem(
                job_id=job.id, user_id=self.user.id, position=position,
                status=spec.get("status", "done"), byte_size=100,
                confirmed_card_id=(card.id if (card and (resolved or spec.get("confirmed"))) else None),
                matches=matches, recognized=recognized,
                resolved=resolved, review_outcome=outcome,
                capture_defaults=spec.get("capture", {"variant": "Normal", "condition": "NM"}),
            )
            self.db.add(item)
            items.append(item)
        self.db.commit()
        return job, items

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

    # ── every question type from asked to resolved ───────────────────────

    def test_compare_question_from_asked_to_resolved_uses_old_location(self):
        card = self.add_card("compare-4_en", "Compare Card")
        self.add_owned(card, slots=(1,))
        job, items = self.make_job([{
            "card": card,
            "capture": {"variant": "Reverse Holo", "condition": "HP"},
        }])
        view = self.begin(job)
        asked = view["verdicts"][str(items[0].id)]
        self.assertEqual((asked["verdict"], asked["question"]), ("ask", "compare"))
        self.assertIsNone(asked["place"])
        self.assertEqual(view["places"], {})

        resolved = self.answer(job, view, {str(items[0].id): {"decision": "swap"}})
        self.assertEqual(resolved["questions"], [])
        record = resolved["verdicts"][str(items[0].id)]
        self.assertEqual((record["verdict"], record["question"]), ("swap", None))
        # The swap takes the old copy's own pocket, never a finder pocket.
        self.assertEqual(record["place"]["source"], "swap")
        self.assertEqual(record["place"]["binder_id"], self.red.id)
        self.assertEqual(record["place"]["page"], 1)
        self.assertEqual(record["place"]["slots"], [1])
        self.assertEqual(resolved["places"], {})

    def test_keep_both_question_from_asked_to_resolved_places_new_card(self):
        card = self.add_card("both-4_en", "Both Card")
        self.add_owned(card, binder=self.protected)
        job, items = self.make_job([{
            "card": card,
            "capture": {"variant": "Holo", "condition": "NM"},
        }])
        view = self.begin(job)
        asked = view["verdicts"][str(items[0].id)]
        self.assertEqual((asked["verdict"], asked["question"]), ("ask", "keep_both"))
        self.assertIsNone(asked["place"])
        keep_both_question = next(
            q for q in view["questions"] if q["type"] == "keep_both"
        )
        # A real keep-both (protected binder) is not an ordered upgrade.
        self.assertIs(keep_both_question["ordered_upgrade"], False)

        resolved = self.answer(job, view, {str(items[0].id): {"decision": "keep_both"}})
        record = resolved["verdicts"][str(items[0].id)]
        self.assertEqual((record["verdict"], record["question"]), ("keep_both", None))
        # Lone family cards wait in the Singles box, so the view does not promise a place.
        self.assertIsNone(record["place"])
        self.assertIn("line:4:en", resolved["places"])

    def test_exact_duplicate_of_owned_copy_skips_preference_and_marks_duplicate(self):
        card = self.add_card("exact-4_en", "Exact Card")
        self.add_owned(card, variant="Normal", condition="NM", quantity=1, slots=(2, 3))
        job, items = self.make_job([{
            "card": card,
            "capture": {"variant": "Normal", "condition": "NM"},
        }])
        view = self.begin(job)
        self.assertEqual(view["questions"], [])
        record = view["verdicts"][str(items[0].id)]
        self.assertEqual(record["verdict"], "same")
        self.assertEqual(record["reason"], "duplicate_owned")
        self.assertIsNone(record["question"])
        self.assertIsNone(record["place"])
        closed = self.client.post(f"/api/sort/jobs/{job.id}/close")
        self.assertEqual(closed.status_code, 200, closed.text)
        # Same card, different finish or condition still compares as today.
        job2, items2 = self.make_job([{
            "card": card,
            "capture": {"variant": "Normal", "condition": "LP"},
        }])
        view2 = self.begin(job2)
        record2 = view2["verdicts"][str(items2[0].id)]
        self.assertNotEqual(record2["reason"], "duplicate_owned")

    def test_choose_copy_question_from_asked_to_resolved_uses_chosen_copy(self):
        card = self.add_card("copy-4_en", "Copy Card")
        self.add_owned(card, quantity=2, slots=(1, 2))
        job, items = self.make_job([{
            "card": card,
            "capture": {"variant": "Holo", "condition": "NM"},
        }])
        view = self.begin(job)
        asked = view["verdicts"][str(items[0].id)]
        self.assertEqual((asked["verdict"], asked["question"]), ("ask", "choose_copy"))
        self.assertEqual(len(asked["copies"]), 2)
        chosen = next(entry for entry in asked["copies"] if entry["location"].get("slot") == 2)

        resolved = self.answer(job, view, {str(items[0].id): {"copy_id": chosen["copy_id"]}})
        record = resolved["verdicts"][str(items[0].id)]
        self.assertEqual((record["verdict"], record["question"]), ("swap", None))
        self.assertEqual(resolved["questions"], [])
        self.assertEqual(record["place"]["source"], "swap")
        self.assertEqual(record["place"]["slots"], [2])
        self.assertEqual(record["place"]["location"]["slot"], 2)

    def test_duplicate_question_from_asked_to_resolved_chooses_winner(self):
        card = self.add_card("dup-4_en", "Duplicate Card")
        job, items = self.make_job([
            {"card": card, "capture": {"variant": "Holo", "condition": "MP"}},
            {"card": card, "capture": {"variant": "Normal", "condition": "NM"}},
        ])
        view = self.begin(job)
        duplicate = next(q for q in view["questions"] if q["type"] == "duplicate")
        self.assertEqual(set(duplicate["item_ids"]), {items[0].id, items[1].id})
        self.assertEqual(view["verdicts"][str(items[0].id)]["verdict"], "ask")

        resolved = self.answer(job, view, {
            str(duplicate["item_id"]): {"duplicate_winner": items[1].id},
        })
        resolved_question = next(
            q for q in resolved["questions"] if q["type"] == "duplicate"
        )
        self.assertIs(resolved_question["blocking"], False)
        self.assertEqual(len(resolved_question["options"]), 2)
        self.assertEqual(resolved["verdicts"][str(items[0].id)]["verdict"], "stay")
        self.assertEqual(resolved["verdicts"][str(items[0].id)]["reason"], "duplicate_other")
        self.assertIsNone(resolved["verdicts"][str(items[0].id)]["place"])
        winner = resolved["verdicts"][str(items[1].id)]
        self.assertEqual((winner["verdict"], winner["question"]), ("new", None))
        self.assertIsNone(winner["place"])
        self.assertIn("line:4:en", resolved["places"])

    def test_trainer_kind_and_unknown_section_questions_resolve(self):
        trainer = self.add_card(
            "trainer-1_en", "Mystery Trainer", supertype="Trainer",
            trainer_type=None, types=None, dex_ids=[], rarity="Common",
        )
        unknown = self.add_card(
            "unknown-1_en", "Mystery Thing", supertype="Mysterious",
            types=None, dex_ids=[], rarity="Common",
        )
        job, items = self.make_job([{"card": trainer}, {"card": unknown}])
        view = self.begin(job)
        types_by_item = {q["item_id"]: q["type"] for q in view["questions"]}
        self.assertEqual(types_by_item[items[0].id], "trainer_kind")
        self.assertEqual(types_by_item[items[1].id], "unknown")
        for item in items:
            record = view["verdicts"][str(item.id)]
            self.assertEqual(record["verdict"], "ask")
            self.assertIsNone(record["section"])
            self.assertIsNone(record["place"])
        self.assertEqual(view["places"], {})

        first = self.answer(job, view, {str(items[0].id): {"section": "supporters"}})
        trainer_record = first["verdicts"][str(items[0].id)]
        self.assertEqual(trainer_record["section"], "supporters")
        self.assertEqual(trainer_record["question"], None)
        self.assertEqual(trainer_record["place"]["binder_id"], self.red.id)
        self.assertEqual(trainer_record["place"]["page"], 2)
        self.assertNotIn(items[0].id, [q["item_id"] for q in first["questions"]])

        second = self.answer(job, first, {str(items[1].id): {"section": "items"}})
        unknown_record = second["verdicts"][str(items[1].id)]
        self.assertEqual(unknown_record["section"], "items")
        self.assertEqual(unknown_record["question"], None)
        self.assertEqual(unknown_record["place"]["binder_id"], self.red.id)
        self.assertEqual(unknown_record["place"]["page"], 3)
        self.assertEqual(second["questions"], [])

    # ── validation and unsure scans ──────────────────────────────────────

    def test_unsure_scan_is_not_silently_taken_and_validation_is_422(self):
        card = self.add_card("unsure-4_en", "Unsure Card")
        agreed_card = self.add_card("agreed-19_en", "Agreed Card", dex_ids=[19], types=["Colorless"])
        other = self.add_card("other-4_en", "Other Card")
        job, items = self.make_job([
            {"card": card, "auto": False},
            {"card": agreed_card, "auto": True},
        ])
        view = self.begin(job)
        # The unsure item has no verdict or place yet; the agreed one does.
        self.assertNotIn(str(items[0].id), view["verdicts"])
        self.assertIn(str(items[1].id), view["verdicts"])
        self.assertEqual(view["verdicts"][str(items[1].id)]["verdict"], "new")
        self.assertIsNone(view["verdicts"][str(items[1].id)]["place"])

        bad_answers = [
            {"999999": {"decision": "swap"}},
            {str(items[0].id): {"decision": "maybe"}},
            {str(items[0].id): {"section": "galaxy"}},
            {str(items[0].id): {"variant": "Sparkle"}},
            {str(items[0].id): {"condition": "Perfect"}},
            {str(items[0].id): {"card_id": other.id}},
            {str(items[0].id): {"copy_id": "not-a-copy"}},
            {str(items[0].id): {"duplicate_winner": 999999}},
            {str(items[0].id): {"unexpected": True}},
            {"_stage": "somewhere"},
            {str(items[1].id): {"decision": "swap"}},
        ]
        for answer in bad_answers:
            with self.subTest(answer=answer):
                response = self.client.put(
                    f"/api/sort/jobs/{job.id}/choices",
                    json={"rev": view["rev"], "choices": answer},
                )
                self.assertEqual(response.status_code, 422, response.text)
        # Nothing changed after all the rejected attempts.
        unchanged = self.client.get(f"/api/sort/jobs/{job.id}").json()
        self.assertEqual(unchanged["rev"], view["rev"])

        # Choosing the candidate settles "which card" and computes the verdict.
        chosen = self.answer(job, view, {
            str(items[0].id): {"card_id": card.id},
            "_stage": "choose",
        })
        self.assertEqual(chosen["rev"], view["rev"] + 1)
        self.assertEqual(chosen["choices"]["_stage"], "choose")
        record = chosen["verdicts"][str(items[0].id)]
        self.assertEqual((record["card_id"], record["verdict"]), (card.id, "new"))
        # A lone family card waits for the plan's box rule; no place is promised.
        self.assertIsNone(record["place"])

        # The scan-check stage saves and reloads like every other stage.
        checked = self.answer(job, chosen, {"_stage": "scan_check"})
        self.assertEqual(checked["choices"]["_stage"], "scan_check")
        reloaded = self.client.get(f"/api/sort/jobs/{job.id}").json()
        self.assertEqual(reloaded["choices"]["_stage"], "scan_check")

    # ── only cards going somewhere get a place / unit ────────────────────

    def test_only_cards_going_somewhere_get_a_place(self):
        stay = self.add_card("stay-4_en", "Stay Card")
        self.add_owned(stay, slots=(5,))
        keep = self.add_card(
            "keep-52_en", "Keep Card", types=["Colorless"], dex_ids=[52],
        )
        self.add_owned(keep, binder=self.protected, variant="Holo", condition="Mint")
        new = self.add_card(
            "new-19_en", "New Card", types=["Colorless"], dex_ids=[19],
        )
        ask = self.add_card(
            "ask-1_en", "Ask Trainer", supertype="Trainer", trainer_type=None,
            types=None, dex_ids=[], rarity="Common",
        )
        job, items = self.make_job([
            {"card": stay, "capture": {"variant": "Normal", "condition": "NM"}},
            {"card": keep, "capture": {"variant": "Normal", "condition": "HP"}},
            {"card": new},
            {"card": ask},
        ])
        view = self.begin(job)
        verdicts = view["verdicts"]
        self.assertEqual(verdicts[str(items[0].id)]["verdict"], "same")
        self.assertEqual(verdicts[str(items[1].id)]["verdict"], "keep")
        self.assertEqual(verdicts[str(items[2].id)]["verdict"], "new")
        self.assertEqual(verdicts[str(items[3].id)]["verdict"], "ask")
        for staying_id in (items[0].id, items[1].id):
            self.assertIsNone(verdicts[str(staying_id)]["place"])
        # The unresolved unknown/trainer card has no place either until answered.
        self.assertIsNone(verdicts[str(items[3].id)]["place"])
        # A lone family card has no place promise either (the plan boxes it).
        self.assertIsNone(verdicts[str(items[2].id)]["place"])
        # Only the going card's unit was sent to the finder.
        self.assertEqual(set(view["places"]), {"line:19:en"})
        self.assertNotIn("line:4:en", view["places"])
        self.assertNotIn("line:52:en", view["places"])

    def test_staying_cards_leave_their_pockets_free(self):
        stay = self.add_card("stay-free_en", "Stay Free Card", types=["Colorless"], dex_ids=[52])
        self.add_owned(stay, slots=(5,))
        relative = self.add_card("relative-free_en", "Relative Free Card", types=["Colorless"], dex_ids=[20])
        self.add_owned(relative, binder=self.box)
        new = self.add_card("going-free_en", "Going Free Card", types=["Colorless"], dex_ids=[19])

        with_stay_job, with_stay_items = self.make_job([{"card": stay}, {"card": new}])
        with_stay = self.begin(with_stay_job)
        self.assertEqual(with_stay["verdicts"][str(with_stay_items[0].id)]["verdict"], "same")
        self.assertIsNone(with_stay["verdicts"][str(with_stay_items[0].id)]["place"])
        stay_place = with_stay["verdicts"][str(with_stay_items[1].id)]["place"]
        self.assertIsNotNone(stay_place)
        self.assertEqual(
            self.client.post(f"/api/sort/jobs/{with_stay_job.id}/close").status_code, 200,
        )

        without_job, without_items = self.make_job([{"card": new}])
        without = self.begin(without_job)
        without_place = without["verdicts"][str(without_items[0].id)]["place"]
        self.assertEqual(stay_place, without_place)

    def test_jobs_listing_returns_recent_scan_jobs(self):
        card = self.add_card("list-4_en", "List Card")
        job, items = self.make_job([{"card": card}])
        self.make_job([{"card": card, "auto": False}])
        response = self.client.get("/api/sort/jobs")
        self.assertEqual(response.status_code, 200)
        jobs = response.json()["jobs"]
        self.assertGreaterEqual(len(jobs), 2)
        listed = next(entry for entry in jobs if entry["id"] == job.id)
        self.assertEqual(listed["total"], 1)
        self.assertEqual(listed["unresolved"], 1)
        self.assertIsNone(listed["sort_status"])


if __name__ == "__main__":
    unittest.main()
