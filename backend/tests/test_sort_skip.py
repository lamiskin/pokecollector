"""Explicitly skipped sort questions: saved state and keep-aside planning."""
import datetime
import json
import os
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
        Binder, BinderCard, Card, CollectionItem, ScanJob, ScanJobItem,
        User, UserSetting,
    )

    SKIP_DEPS = True
except ModuleNotFoundError:
    SKIP_DEPS = False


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


@unittest.skipUnless(SKIP_DEPS, "backend test dependencies are not installed")
class SortSkipTests(unittest.TestCase):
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
        self.user = User(username="skip-owner", hashed_password="x", is_active=True)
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

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()
        self.env.stop()
        self.temp_dir.cleanup()

    def add_card(self, card_id, name, **overrides):
        card = Card(**card_fields(card_id, name, **overrides))
        self.db.add(card)
        self.db.flush()
        return card

    def add_owned(self, card, *, variant="Normal", condition="NM", quantity=1, slots=()):
        item = CollectionItem(
            user_id=self.user.id, card_id=card.id, quantity=quantity,
            variant=variant, condition=condition, lang="en",
        )
        self.db.add(item)
        self.db.flush()
        entry = BinderCard(
            binder_id=self.red.id, card_id=card.id,
            collection_item_id=item.id, required_quantity=max(quantity, len(slots) or 1),
        )
        self.db.add(entry)
        self.db.flush()
        self.db.commit()
        return item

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
            card = spec.get("card")
            matches = spec.get("matches")
            if matches is None:
                matches = [{
                    "id": card.id, "tcg_card_id": card.tcg_card_id,
                    "name": card.name,
                }] if card is not None else []
            recognized = spec.get("recognized")
            if recognized is None and spec.get("auto", True) and card is not None:
                recognized = {"_agreement": {"agrees": True, "cardId": card.id}}
            item = ScanJobItem(
                job_id=job.id, user_id=self.user.id, position=position,
                status=spec.get("status", "done"), byte_size=100,
                confirmed_card_id=(card.id if spec.get("resolved") and card else None),
                matches=matches, recognized=recognized,
                resolved=spec.get("resolved", False),
                review_outcome=spec.get("outcome"),
                capture_defaults=spec.get(
                    "capture", {"variant": "Normal", "condition": "NM"},
                ),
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

    def file(self, job, view):
        for item in view["items"]:
            if item["resolved"] or (item.get("reviewOutcome") or {}).get("result") == "dismissed":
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
                    "binder_id": self.hold.id,
                    "review_group": "autoApproved",
                },
            )
            self.assertEqual(response.status_code, 200, response.text)
        self.db.expire_all()

    def plan(self, job):
        return self.client.post(f"/api/sort/jobs/{job.id}/plan", json={})

    def test_skipped_finish_stays_aside_and_survives_reload(self):
        card = self.add_card(
            "finish-4_en", "Finish Skip",
            variants_normal=True, variants_reverse=True, variants_holo=True,
        )
        self.add_owned(card, variant="Normal", condition="NM")
        job, items = self.make_job([{
            "card": card,
            "capture": {"variant": None, "condition": "NM"},
        }])
        view = self.begin(job)
        question = next(q for q in view["questions"] if q["type"] == "finish")
        self.assertEqual(question["item_id"], items[0].id)

        skipped = self.answer(job, view, {str(items[0].id): {"skipped": True}})
        self.assertEqual(skipped["questions"], [])
        self.assertTrue(skipped["choices"][str(items[0].id)]["skipped"])
        record = skipped["verdicts"][str(items[0].id)]
        self.assertEqual((record["verdict"], record["reason"]), ("stay", "skipped"))
        self.assertTrue(record["skipped"])
        self.assertIsNone(record["question"])

        # A reload on another device reads the same saved skip.
        reloaded = self.client.get(f"/api/sort/jobs/{job.id}").json()
        self.assertEqual(reloaded["questions"], [])
        self.assertTrue(reloaded["choices"][str(items[0].id)]["skipped"])
        self.assertEqual(reloaded["verdicts"][str(items[0].id)]["reason"], "skipped")

        self.file(job, reloaded)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        body = planned.json()
        self.assertEqual(body["plan"]["tasks"], [])

        # Answering later clears the skip and returns the card to the question.
        current = self.client.get(f"/api/sort/jobs/{job.id}").json()
        answered = self.answer(job, current, {
            str(items[0].id): {"skipped": None, "variant": "Normal"},
        })
        self.assertFalse(answered["choices"][str(items[0].id)].get("skipped", False))

    def test_skipped_duplicate_group_keeps_both_aside(self):
        card = self.add_card("dup-skip_en", "Duplicate Skip")
        job, items = self.make_job([
            {"card": card, "capture": {"variant": "Holo", "condition": "MP"}},
            {"card": card, "capture": {"variant": "Normal", "condition": "NM"}},
        ])
        view = self.begin(job)
        duplicate = next(q for q in view["questions"] if q["type"] == "duplicate")
        self.assertTrue(duplicate["blocking"])
        skipped = self.answer(job, view, {
            str(item_id): {"skipped": True} for item_id in duplicate["item_ids"]
        })
        self.assertEqual(
            [q for q in skipped["questions"] if q["type"] == "duplicate"], [],
        )
        for item in items:
            record = skipped["verdicts"][str(item.id)]
            self.assertEqual((record["verdict"], record["reason"]), ("stay", "skipped"))
        self.file(job, skipped)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.assertEqual(planned.json()["plan"]["tasks"], [])

    def test_skipped_unsure_scan_uses_best_guess_to_stay_aside(self):
        card = self.add_card("unsure-skip_en", "Unsure Skip")
        job, items = self.make_job([{
            "card": card, "auto": False,
            "recognized": {"name": "Unsure"},
        }])
        view = self.begin(job)
        self.assertNotIn(str(items[0].id), view["verdicts"])
        skipped = self.answer(job, view, {str(items[0].id): {"skipped": True}})
        record = skipped["verdicts"][str(items[0].id)]
        self.assertEqual(record["card_id"], card.id)
        self.assertEqual((record["verdict"], record["reason"]), ("stay", "skipped"))
        self.assertTrue(skipped["choices"][str(items[0].id)]["skipped"])
        self.assertEqual(skipped["choices"][str(items[0].id)]["card_id"], card.id)

        self.file(job, skipped)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.assertEqual(planned.json()["plan"]["tasks"], [])

    def test_skipped_compare_keeps_current_card(self):
        card = self.add_card("compare-skip_en", "Compare Skip")
        self.add_owned(card, variant="Normal", condition="NM")
        job, items = self.make_job([{
            "card": card,
            "capture": {"variant": "Holo", "condition": "LP"},
        }])
        view = self.begin(job)
        asked = view["verdicts"][str(items[0].id)]
        self.assertEqual(asked["question"], "compare")
        skipped = self.answer(job, view, {str(items[0].id): {"skipped": True}})
        self.assertEqual(
            [q for q in skipped["questions"] if q["type"] == "compare"], [],
        )
        record = skipped["verdicts"][str(items[0].id)]
        self.assertEqual((record["verdict"], record["reason"]), ("stay", "skipped"))
        self.assertTrue(skipped["choices"][str(items[0].id)]["skipped"])
        self.file(job, skipped)
        planned = self.plan(job)
        self.assertEqual(planned.status_code, 200, planned.text)
        self.assertEqual(planned.json()["plan"]["tasks"], [])

    def test_skipped_missing_card_question_is_not_asked(self):
        job, items = self.make_job([{
            "card": None, "auto": False, "resolved": True,
            "matches": [],
        }])
        view = self.begin(job)
        self.assertEqual(
            [q["type"] for q in view["questions"] if q["type"] == "missing_card"],
            ["missing_card"],
        )
        skipped = self.answer(job, view, {str(items[0].id): {"skipped": True}})
        self.assertEqual(
            [q for q in skipped["questions"] if q["type"] == "missing_card"], [],
        )
        self.assertNotIn(str(items[0].id), skipped["verdicts"])

    def test_skip_rejects_non_boolean_value(self):
        card = self.add_card("bad-skip_en", "Bad Skip")
        job, items = self.make_job([{"card": card}])
        view = self.begin(job)
        response = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {
                str(items[0].id): {"skipped": "yes"},
            }},
        )
        self.assertEqual(response.status_code, 422)


if __name__ == "__main__":
    unittest.main()
