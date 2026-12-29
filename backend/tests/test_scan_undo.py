"""Reopen/undo for reviewed scans and restorable instant dismissals.

Sessions run with autoflush=False, matching production's SessionLocal, so a
missing explicit flush cannot hide behind test-only behaviour.
"""

import datetime
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.scan_jobs import router
    from database import Base, get_db
    from models import (
        Binder,
        BinderCard,
        BinderPlacement,
        CollectionCardPhoto,
        CollectionItem,
        PrintingDetailTag,
        ProductCard,
        ProductPurchase,
        ScanJob,
        ScanJobItem,
        Setting,
        User,
    )
    from services.scan_queue import purge_expired_scan_jobs

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "Scanner API dependencies are not installed")
class ScanUndoTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        root = Path(self.temp_dir.name)
        self.uploads = root / "uploads"
        self.trace_dir = root / "traces"
        self.corpus_dir = root / "corpus"
        self.env = patch.dict(
            os.environ,
            {
                "SCAN_UPLOAD_DIR": str(self.uploads),
                "SCAN_STRAIGHTEN": "off",
                "SCAN_TRACE_DIR": "",
                "SCAN_CORPUS_DIR": "",
            },
        )
        self.env.start()
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        self.user = User(username="undo-owner", hashed_password="x", is_active=True)
        self.other_user = User(username="undo-other", hashed_password="x", is_active=True)
        self.db.add_all([self.user, self.other_user])
        self.db.commit()

        self.card = None
        self._add_card("card-1", "Pikachu")
        self._add_card("card-2", "Bulbasaur")

        app = FastAPI()
        app.include_router(router, prefix="/api/cards")

        def override_db():
            yield self.db

        app.dependency_overrides[get_db] = override_db
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.app = app
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()
        self.env.stop()
        self.temp_dir.cleanup()

    def _add_card(self, tcg_id, name):
        from models import Card

        card = Card(
            id=f"{tcg_id}_en",
            tcg_card_id=tcg_id,
            name=name,
            set_id="set-1",
            number="1",
            lang="en",
            is_custom=False,
        )
        self.db.add(card)
        self.db.commit()
        return card

    def _job(self, *, binder=None, expires_at=None, user=None):
        job = ScanJob(
            user_id=(user or self.user).id,
            status="done",
            binder_id=binder.id if binder else None,
            expires_at=expires_at or (datetime.datetime.utcnow() + datetime.timedelta(days=14)),
        )
        self.db.add(job)
        self.db.commit()
        return job

    def _item(self, job, position=0, *, tcg_id="card-1", created_at=None, image_path=None, user=None):
        item = ScanJobItem(
            job_id=job.id,
            user_id=(user or self.user).id,
            position=position,
            image_path=image_path,
            byte_size=0,
            status="done",
            matches=[{"id": f"{tcg_id}_en", "tcg_card_id": tcg_id, "name": "Card"}],
            created_at=created_at or datetime.datetime(2026, 12, 1, 8, 0, 0),
        )
        self.db.add(item)
        self.db.commit()
        return item

    def _binder(self, name="Target", binder_type="collection", user=None):
        binder = Binder(
            name=name,
            user_id=(user or self.user).id,
            binder_type=binder_type,
        )
        self.db.add(binder)
        self.db.commit()
        return binder

    def _add(self, job, item, *, tcg_id="card-1", quantity=1, condition="NM", variant="Normal"):
        response = self.client.post(
            f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/resolve-and-add",
            json={
                "confirmed_card_id": tcg_id,
                "card_id": f"{tcg_id}_en",
                "quantity": quantity,
                "condition": condition,
                "variant": variant,
                "lang": "en",
                "purchase_price": None,
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def _reopen(self, job, item):
        return self.client.post(
            f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/reopen"
        )

    def _assert_conflict(self, response, code):
        self.assertEqual(response.status_code, 409, response.text)
        detail = response.json()["detail"]
        self.assertEqual(detail["code"], code)
        self.assertTrue(detail["message"])

    def _reload(self, item):
        self.db.expire_all()
        return self.db.get(ScanJobItem, item.id)

    # ── adding and reversing ────────────────────────────────────────────────

    def test_new_row_is_deleted_and_re_adding_gives_the_same_total(self):
        job = self._job()
        item = self._item(job)
        body = self._add(job, item, quantity=2)
        self.assertTrue(body["item"]["can_reopen"])
        self.assertNotIn("undo", body["item"]["reviewOutcome"])
        collection_id = body["collection_item"]["id"]
        self.assertEqual(body["collection_item"]["quantity"], 2)

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.assertFalse(reopened.json()["resolved"])
        self.assertIsNone(reopened.json()["reviewOutcome"])
        self.assertIsNone(self.db.get(CollectionItem, collection_id))
        stored = self._reload(item)
        self.assertFalse(stored.resolved)
        self.assertIsNone(stored.confirmed_card_id)
        self.assertIsNone(stored.confirmed_at)
        self.assertIsNone(stored.review_outcome)
        # The capture's recognition state and photo are kept for review.
        self.assertEqual(stored.status, "done")
        self.assertEqual(stored.matches[0]["tcg_card_id"], "card-1")

        again = self._add(job, item, quantity=2)
        self.assertEqual(again["collection_item"]["quantity"], 2)

    def test_existing_row_is_reduced_by_only_what_this_scan_added(self):
        job = self._job()
        self._item(job, 0)
        first = self._item(job, 1)
        existing = CollectionItem(
            card_id="card-1_en", user_id=self.user.id, quantity=5,
            condition="NM", variant="Normal", lang="en", purchase_price=None,
        )
        self.db.add(existing)
        self.db.commit()
        before_photo = CollectionCardPhoto(
            user_id=self.user.id, card_id="card-1_en", data=b"old", content_type="image/jpeg",
        )
        self.db.add(before_photo)
        self.db.commit()

        # Scan adds 3 to the existing 5; undo leaves 5 and keeps the photo.
        self._add(job, first, quantity=3)
        self.assertEqual(self.db.get(CollectionItem, existing.id).quantity, 8)
        reopened = self._reopen(job, first)
        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.assertEqual(self.db.get(CollectionItem, existing.id).quantity, 5)
        self.assertIsNotNone(self.db.get(CollectionCardPhoto, before_photo.id))

        # Re-adding after undo gives the right total again.
        self._add(job, first, quantity=3)
        self.assertEqual(self.db.get(CollectionItem, existing.id).quantity, 8)

    def test_undoing_the_last_copy_removes_the_owners_collection_photo(self):
        job = self._job()
        item = self._item(job)
        self._add(job, item)
        photo = CollectionCardPhoto(
            user_id=self.user.id, card_id="card-1_en", data=b"scan", content_type="image/jpeg",
        )
        self.db.add(photo)
        self.db.commit()

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.assertIsNone(
            self.db.query(CollectionCardPhoto)
            .filter(
                CollectionCardPhoto.user_id == self.user.id,
                CollectionCardPhoto.card_id == "card-1_en",
            )
            .first()
        )

    def test_same_card_added_twice_can_be_undone_newest_first(self):
        job = self._job()
        first = self._item(job, 0)
        second = self._item(job, 1)
        self._add(job, first)
        self._add(job, second)
        row_id = self.db.query(CollectionItem).one().id
        self.assertEqual(self.db.get(CollectionItem, row_id).quantity, 2)

        self.assertEqual(self._reopen(job, second).status_code, 200)
        self.assertEqual(self.db.get(CollectionItem, row_id).quantity, 1)
        self.assertEqual(self._reopen(job, first).status_code, 200)
        self.assertIsNone(self.db.get(CollectionItem, row_id))

    def test_same_card_added_twice_can_be_undone_oldest_first(self):
        job = self._job()
        first = self._item(job, 0)
        second = self._item(job, 1)
        self._add(job, first)
        self._add(job, second)
        row_id = self.db.query(CollectionItem).one().id
        self.assertEqual(self.db.get(CollectionItem, row_id).quantity, 2)

        self.assertEqual(self._reopen(job, first).status_code, 200)
        self.assertEqual(self.db.get(CollectionItem, row_id).quantity, 1)
        self.assertEqual(self._reopen(job, second).status_code, 200)
        self.assertIsNone(self.db.get(CollectionItem, row_id))

    def test_same_card_added_twice_to_one_binder_row_can_be_undone_in_either_order(self):
        for undo_order in ((1, 0), (0, 1)):
            with self.subTest(order=undo_order):
                binder = self._binder(name=f"Binder {undo_order}")
                job = self._job(binder=binder)
                first = self._item(job, 0)
                second = self._item(job, 1)
                self._add(job, first)
                self._add(job, second)
                items = [first, second]
                row = self.db.query(BinderCard).filter(BinderCard.binder_id == binder.id).one()
                self.assertEqual(row.required_quantity, 2)
                self.assertEqual(self._reopen(job, items[undo_order[0]]).status_code, 200)
                self.db.expire_all()
                self.assertEqual(self.db.get(BinderCard, row.id).required_quantity, 1)
                self.assertEqual(self.db.query(CollectionItem).one().quantity, 1)
                self.assertEqual(self._reopen(job, items[undo_order[1]]).status_code, 200)
                self.assertIsNone(self.db.get(BinderCard, row.id))
                self.assertIsNone(self.db.query(CollectionItem).first())
                self.db.query(ScanJobItem).delete()
                self.db.query(ScanJob).delete()
                self.db.query(Binder).delete()
                self.db.commit()

    def test_another_users_item_cannot_be_reopened(self):
        job = self._job()
        item = self._item(job)
        self._add(job, item)
        self.app.dependency_overrides[get_current_user] = lambda: self.other_user

        response = self._reopen(job, item)

        self.assertEqual(response.status_code, 404)
        self.assertTrue(self._reload(item).resolved)
        self.assertEqual(self.db.query(CollectionItem).one().quantity, 1)

    def test_double_reopen_reverses_only_once(self):
        job = self._job()
        item = self._item(job)
        self._add(job, item)
        collection_id = self.db.query(CollectionItem).one().id

        first = self._reopen(job, item)
        second = self._reopen(job, item)

        self.assertEqual(first.status_code, 200, first.text)
        self._assert_conflict(second, "scan_not_resolved")
        self.assertIsNone(self.db.get(CollectionItem, collection_id))

    # ── lists, physical decks and plans ─────────────────────────────────────

    def test_binder_allocation_is_reversed_and_the_binder_card_deleted_at_zero(self):
        binder = self._binder()
        job = self._job(binder=binder)
        item = self._item(job)
        self._add(job, item, quantity=2)
        row = self.db.query(BinderCard).filter(BinderCard.binder_id == binder.id).one()
        self.assertEqual(row.required_quantity, 2)

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.assertIsNone(self.db.get(BinderCard, row.id))
        self.assertIsNone(self.db.query(CollectionItem).first())

    def test_binder_row_with_other_copies_keeps_them(self):
        binder = self._binder()
        job = self._job(binder=binder)
        item = self._item(job)
        self._add(job, item)
        collection = self.db.query(CollectionItem).one()
        collection.quantity = 3
        row = self.db.query(BinderCard).filter(BinderCard.binder_id == binder.id).one()
        row.required_quantity = 3
        self.db.commit()

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.db.expire_all()
        self.assertEqual(self.db.get(BinderCard, row.id).required_quantity, 2)
        self.assertEqual(self.db.get(CollectionItem, collection.id).quantity, 2)

    def test_scan_moving_added_at_earlier_is_restored_on_undo(self):
        binder = self._binder()
        earlier = datetime.datetime(2026, 12, 1, 8, 0, 0)
        later = datetime.datetime(2026, 12, 5, 8, 0, 0)
        collection = CollectionItem(
            card_id="card-1_en", user_id=self.user.id, quantity=1,
            condition="NM", variant="Normal", lang="en", purchase_price=None,
        )
        self.db.add(collection)
        self.db.flush()
        row = BinderCard(
            binder_id=binder.id, card_id="card-1_en", collection_item_id=collection.id,
            required_quantity=1, added_at=later,
        )
        self.db.add(row)
        self.db.commit()
        job = self._job(binder=binder)
        item = self._item(job, created_at=earlier)
        # The scan adds to the existing collection row and allocates 1 more copy.
        self._add(job, item)
        self.db.expire_all()
        row = self.db.get(BinderCard, row.id)
        self.assertEqual(row.added_at, earlier)

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.db.expire_all()
        row = self.db.get(BinderCard, row.id)
        self.assertEqual(row.added_at, later)

    def test_a_later_added_at_edit_is_not_undone(self):
        binder = self._binder()
        earlier = datetime.datetime(2026, 12, 1, 8, 0, 0)
        later = datetime.datetime(2026, 12, 5, 8, 0, 0)
        edited = datetime.datetime(2026, 12, 9, 8, 0, 0)
        collection = CollectionItem(
            card_id="card-1_en", user_id=self.user.id, quantity=1,
            condition="NM", variant="Normal", lang="en", purchase_price=None,
        )
        self.db.add(collection)
        self.db.flush()
        row = BinderCard(
            binder_id=binder.id, card_id="card-1_en", collection_item_id=collection.id,
            required_quantity=1, added_at=later,
        )
        self.db.add(row)
        self.db.commit()
        job = self._job(binder=binder)
        item = self._item(job, created_at=earlier)
        self._add(job, item)
        self.db.expire_all()
        row = self.db.get(BinderCard, row.id)
        row.added_at = edited
        self.db.commit()

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.db.expire_all()
        self.assertEqual(self.db.get(BinderCard, row.id).added_at, edited)

    def test_physical_deck_created_plan_is_removed_on_undo(self):
        deck = self._binder("Deck", "physical_deck")
        job = self._job(binder=deck)
        item = self._item(job)
        self._add(job, item, quantity=2)
        plan = self.db.query(BinderCard).filter(
            BinderCard.binder_id == deck.id,
            BinderCard.collection_item_id.is_(None),
        ).one()
        self.assertEqual(plan.required_quantity, 2)

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.assertIsNone(self.db.get(BinderCard, plan.id))
        self.assertEqual(
            self.db.query(BinderCard).filter(BinderCard.binder_id == deck.id).count(), 0
        )

    def test_physical_deck_existing_plan_is_restored_when_unchanged(self):
        deck = self._binder("Deck", "physical_deck")
        plan = BinderCard(
            binder_id=deck.id, card_id="card-1_en", collection_item_id=None,
            required_quantity=1,
        )
        self.db.add(plan)
        self.db.commit()
        job = self._job(binder=deck)
        item = self._item(job)
        self._add(job, item, quantity=2)
        self.db.refresh(plan)
        self.assertEqual(plan.required_quantity, 2)

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.db.expire_all()
        self.assertEqual(self.db.get(BinderCard, plan.id).required_quantity, 1)

    def test_physical_deck_plan_later_edit_is_not_undone(self):
        deck = self._binder("Deck", "physical_deck")
        plan = BinderCard(
            binder_id=deck.id, card_id="card-1_en", collection_item_id=None,
            required_quantity=1,
        )
        self.db.add(plan)
        self.db.commit()
        job = self._job(binder=deck)
        item = self._item(job)
        self._add(job, item, quantity=2)
        plan.required_quantity = 5
        self.db.commit()

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.db.expire_all()
        self.assertEqual(self.db.get(BinderCard, plan.id).required_quantity, 5)

    def test_plan_is_not_lowered_below_copies_the_deck_still_holds(self):
        deck = self._binder("Deck", "physical_deck")
        plan = BinderCard(
            binder_id=deck.id, card_id="card-1_en", collection_item_id=None,
            required_quantity=1,
        )
        self.db.add(plan)
        self.db.commit()
        job = self._job(binder=deck)
        item = self._item(job)
        self._add(job, item, quantity=2)
        # A second owned row still holds copies allocated in the same deck.
        other = CollectionItem(
            card_id="card-1_en", user_id=self.user.id, quantity=2,
            condition="LP", variant="Normal", lang="en", purchase_price=None,
        )
        self.db.add(other)
        self.db.flush()
        self.db.add(BinderCard(
            binder_id=deck.id, card_id="card-1_en", collection_item_id=other.id,
            required_quantity=2,
        ))
        self.db.commit()

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.db.expire_all()
        # Plan before was 1, but the deck still holds 2 copies: stay at 2, not 1.
        self.assertEqual(self.db.get(BinderCard, plan.id).required_quantity, 2)

    def test_deleted_destination_list_still_reverses_the_collection_add(self):
        binder = self._binder("Gone")
        job = self._job(binder=binder)
        item = self._item(job)
        self._add(job, item)
        self.db.expire_all()
        binder = self.db.get(Binder, binder.id)
        self.db.delete(binder)
        self.db.commit()
        self.assertEqual(self.db.query(BinderCard).count(), 0)

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.assertIsNone(self.db.query(CollectionItem).first())

    # ── refusals change nothing ─────────────────────────────────────────────

    def _snapshot(self, item, job):
        self.db.expire_all()
        rows = [
            (row.id, row.quantity, row.card_id, row.variant, row.condition, row.lang, row.purchase_price)
            for row in self.db.query(CollectionItem).order_by(CollectionItem.id).all()
        ]
        cards = [
            (row.id, row.required_quantity, row.added_at)
            for row in self.db.query(BinderCard).order_by(BinderCard.id).all()
        ]
        stored = self.db.get(ScanJobItem, item.id)
        stored_job = self.db.get(ScanJob, job.id)
        return {
            "collection": rows,
            "binders": cards,
            "item": (stored.resolved, stored.confirmed_card_id, stored.review_outcome),
            "job": (stored_job.reviewed_at, stored_job.expires_at),
        }

    def test_unresolved_item_reopen_is_refused(self):
        job = self._job()
        item = self._item(job)
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "scan_not_resolved")
        self.assertEqual(self._snapshot(item, job), before)

    def test_legacy_add_without_undo_record_is_refused(self):
        job = self._job()
        item = self._item(job)
        item.resolved = True
        item.confirmed_card_id = "card-1_en"
        item.confirmed_at = datetime.datetime.utcnow()
        item.review_outcome = {
            "result": "added", "group": "autoApproved", "cardId": "card-1_en",
            "name": "Pikachu", "quantity": 1, "condition": "NM", "variant": "Normal",
        }
        self.db.commit()
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "undo_unavailable")
        self.assertEqual(self._snapshot(item, job), before)

    def test_custom_card_add_is_refused(self):
        job = self._job()
        item = self._item(job)
        item.resolved = True
        item.confirmed_card_id = "custom-abc_en"
        item.confirmed_at = datetime.datetime.utcnow()
        item.review_outcome = {
            "result": "added", "group": "failed", "cardId": "custom-abc_en",
            "name": "Misprint", "quantity": 1, "condition": "NM", "variant": "Normal",
        }
        self.db.commit()
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "custom_card_undo_unavailable")
        self.assertEqual(self._snapshot(item, job), before)

    def test_missing_collection_row_is_refused(self):
        job = self._job()
        item = self._item(job)
        self._add(job, item)
        self.db.query(CollectionItem).delete()
        self.db.commit()
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "collection_row_missing")
        self.assertEqual(self._snapshot(item, job), before)

    def test_edited_collection_row_identity_is_refused(self):
        for field, value in (
            ("condition", "LP"),
            ("variant", "Holo"),
            ("lang", "de"),
            ("purchase_price", 12.5),
            ("card_id", "card-2_en"),
        ):
            with self.subTest(field=field):
                job = self._job()
                item = self._item(job)
                self._add(job, item)
                row = self.db.query(CollectionItem).one()
                setattr(row, field, value)
                self.db.commit()
                before = self._snapshot(item, job)

                response = self._reopen(job, item)

                self._assert_conflict(response, "collection_row_changed")
                self.assertEqual(self._snapshot(item, job), before)
                # Clean up for the next subtest.
                self.db.query(CollectionItem).delete()
                self.db.query(ScanJobItem).delete()
                self.db.query(ScanJob).delete()
                self.db.commit()

    def test_edited_printing_details_are_refused(self):
        from services.printing_details import printing_detail_normalized_key

        job = self._job()
        item = self._item(job)
        self._add(job, item)
        row = self.db.query(CollectionItem).one()
        normalized = "pattern"
        tag = PrintingDetailTag(
            user_id=self.user.id,
            name="Pattern",
            normalized_name=normalized,
            normalized_key=printing_detail_normalized_key(normalized),
        )
        self.db.add(tag)
        self.db.flush()
        row.printing_detail_tags = [tag]
        self.db.commit()
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "collection_row_changed")
        self.assertEqual(self._snapshot(item, job), before)

    def test_too_few_copies_is_refused(self):
        job = self._job()
        item = self._item(job)
        self._add(job, item, quantity=2)
        row = self.db.query(CollectionItem).one()
        row.quantity = 1
        self.db.commit()
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "not_enough_copies")
        self.assertEqual(self._snapshot(item, job), before)

    def test_copies_moved_out_of_the_list_are_refused(self):
        binder = self._binder()
        job = self._job(binder=binder)
        item = self._item(job)
        self._add(job, item)
        self.db.query(BinderCard).delete()
        self.db.commit()
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "list_copies_moved")
        self.assertEqual(self._snapshot(item, job), before)

    def test_remaining_fewer_than_other_list_allocations_is_refused(self):
        binder = self._binder("Target")
        other = self._binder("Other")
        job = self._job(binder=binder)
        item = self._item(job)
        self._add(job, item)
        collection = self.db.query(CollectionItem).one()
        self.db.add(BinderCard(
            binder_id=other.id,
            card_id=collection.card_id,
            collection_item_id=collection.id,
            required_quantity=1,
        ))
        self.db.commit()
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "remaining_below_list_allocations")
        self.assertEqual(self._snapshot(item, job), before)

    def test_product_link_need_is_refused(self):
        job = self._job()
        item = self._item(job)
        self._add(job, item)
        collection = self.db.query(CollectionItem).one()
        product = ProductPurchase(
            product_name="Booster",
            user_id=self.user.id,
            purchase_price=10.0,
            purchase_date=datetime.date.today(),
        )
        self.db.add(product)
        self.db.flush()
        self.db.add(ProductCard(
            product_id=product.id,
            user_id=self.user.id,
            card_id=collection.card_id,
            collection_item_id=collection.id,
            initial_quantity=1,
            active_quantity=1,
        ))
        self.db.commit()
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "product_links_need_copies")
        self.assertEqual(self._snapshot(item, job), before)

    def test_fully_sold_product_link_does_not_block_deleting_the_collection_row(self):
        # The ordinary delete and loose-only removal both use
        # product_sources_by_collection_item, which only reports active
        # (active_quantity > 0) links. A fully sold link is historical source
        # data and does not block removing the row, so undo matches it.
        job = self._job()
        item = self._item(job)
        self._add(job, item)
        collection = self.db.query(CollectionItem).one()
        product = ProductPurchase(
            product_name="Booster",
            user_id=self.user.id,
            purchase_price=10.0,
            purchase_date=datetime.date.today(),
        )
        self.db.add(product)
        self.db.flush()
        sold_link = ProductCard(
            product_id=product.id,
            user_id=self.user.id,
            card_id=collection.card_id,
            collection_item_id=collection.id,
            initial_quantity=1,
            active_quantity=0,
            sold_quantity=1,
        )
        self.db.add(sold_link)
        self.db.commit()

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.assertIsNone(self.db.get(CollectionItem, collection.id))
        self.db.expire_all()
        stored_link = self.db.get(ProductCard, sold_link.id)
        self.assertIsNotNone(stored_link)
        self.assertEqual(stored_link.active_quantity, 0)
        self.assertEqual(stored_link.collection_item_id, collection.id)

    def test_binder_layout_undo_is_invalidated_when_undo_deletes_the_entry(self):
        binder = self._binder("Layout binder")
        binder.layout_pages = 1
        binder.layout_rows = 3
        binder.layout_columns = 3
        binder.layout_first_page_single = False
        binder.layout_revision = 5
        binder.layout_undo = {"before": {"placements": []}, "expected": "stale"}
        self.db.commit()
        job = self._job(binder=binder)
        item = self._item(job)
        self._add(job, item)
        self.db.expire_all()
        binder = self.db.get(Binder, binder.id)
        self.assertEqual(binder.layout_revision, 5)

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.db.expire_all()
        binder = self.db.get(Binder, binder.id)
        self.assertIsNone(binder.layout_undo)
        self.assertEqual(binder.layout_revision, 6)
        self.assertEqual(
            self.db.query(BinderCard).filter(BinderCard.binder_id == binder.id).count(),
            0,
        )

    def test_placed_copy_in_a_pocket_is_refused(self):
        binder = self._binder()
        job = self._job(binder=binder)
        item = self._item(job)
        self._add(job, item)
        row = self.db.query(BinderCard).filter(BinderCard.binder_id == binder.id).one()
        self.db.add(BinderPlacement(
            id="placement-1",
            binder_id=binder.id,
            binder_card_id=row.id,
            page=1,
            slot=1,
        ))
        self.db.commit()
        before = self._snapshot(item, job)

        response = self._reopen(job, item)

        self._assert_conflict(response, "copies_in_pockets")
        self.assertEqual(self._snapshot(item, job), before)

    # ── dismissals, legacy items, review state and expiry ──────────────────

    def test_dismissed_item_returns_to_review_and_keeps_its_photo(self):
        job = self._job()
        item = self._item(job)
        stored = self.uploads / "7"
        stored.mkdir(parents=True)
        image_path = stored / "capture.jpg"
        image_path.write_bytes(b"jpeg")
        item.image_path = "7/capture.jpg"
        self.db.commit()
        dismissed = self.client.post(
            f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/resolve",
            json={"review_group": "needsReview"},
        )
        self.assertEqual(dismissed.status_code, 200, dismissed.text)
        self.assertTrue(dismissed.json()["can_reopen"])
        self.assertIsNotNone(self.db.get(ScanJob, job.id).reviewed_at)

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.assertFalse(reopened.json()["resolved"])
        self.assertIsNone(reopened.json()["reviewOutcome"])
        self.assertEqual(reopened.json()["status"], "done")
        stored_item = self._reload(item)
        self.assertEqual(stored_item.image_path, "7/capture.jpg")
        self.assertTrue(image_path.is_file())
        self.assertIsNone(self.db.get(ScanJob, job.id).reviewed_at)

    def test_legacy_dismissal_restores_even_without_a_review_outcome(self):
        job = self._job()
        item = self._item(job)
        item.resolved = True
        item.review_outcome = None
        self.db.commit()

        response = self._reopen(job, item)

        self.assertEqual(response.status_code, 200, response.text)
        self.assertFalse(self._reload(item).resolved)

    def test_reopen_clears_reviewed_at_and_renews_expiry(self):
        job = self._job(expires_at=datetime.datetime.utcnow() - datetime.timedelta(days=2))
        item = self._item(job)
        self._add(job, item)
        self.db.expire_all()
        self.assertIsNotNone(self.db.get(ScanJob, job.id).reviewed_at)

        reopened = self._reopen(job, item)

        self.assertEqual(reopened.status_code, 200, reopened.text)
        self.db.expire_all()
        job_row = self.db.get(ScanJob, job.id)
        self.assertIsNone(job_row.reviewed_at)
        self.assertGreater(job_row.expires_at, datetime.datetime.utcnow())
        # The renewed job is not purged straight away.
        self.assertEqual(purge_expired_scan_jobs(self.db), 0)
        self.assertIsNotNone(self.db.get(ScanJob, job.id))

    def test_can_reopen_is_exposed_and_the_raw_undo_record_is_hidden(self):
        job = self._job()
        item = self._item(job)
        unresolved = self.client.get(f"/api/cards/recognize/jobs/{job.id}").json()["items"][0]
        self.assertFalse(unresolved["can_reopen"])

        self._add(job, item)
        payload = self.client.get(f"/api/cards/recognize/jobs/{job.id}").json()["items"][0]
        self.assertTrue(payload["can_reopen"])
        self.assertNotIn("undo", payload["reviewOutcome"])
        self.assertNotIn("item_id", json.dumps(payload))

        # Legacy adds are not advertised as reopenable.
        item.resolved = True
        item.confirmed_card_id = "card-1_en"
        item.review_outcome = {"result": "added", "cardId": "card-1_en"}
        self.db.commit()
        payload = self.client.get(f"/api/cards/recognize/jobs/{job.id}").json()["items"][0]
        self.assertFalse(payload["can_reopen"])

    # ── labels and dismiss reason endpoint ──────────────────────────────────

    def test_reopen_clears_trace_ground_truth_and_corpus_confirmation(self):
        self.db.add(Setting(key="debug_mode", value="true"))
        self.db.commit()
        with patch.dict(os.environ, {
            "SCAN_TRACE_DIR": str(self.trace_dir),
            "SCAN_CORPUS_DIR": str(self.corpus_dir),
        }):
            job = self._job()
            folder = self.uploads / str(job.id)
            folder.mkdir(parents=True)
            image_path = folder / "capture.jpg"
            image_path.write_bytes(b"jpeg")
            item = self._item(job, image_path=f"{job.id}/capture.jpg")
            # A trace file for this attempt, as the scanner writes.
            day = self.trace_dir / f"user-{self.user.id}" / "2026-12-29"
            day.mkdir(parents=True)
            trace_path = day / f"job{job.id}-item{item.id}-abc123.json"
            trace_path.write_text(json.dumps({
                "decision": {"mechanism": "model", "selected": "card-1"},
                "candidates": [{"tcg_card_id": "card-1"}],
                "ground_truth": None,
                "correct": None,
                "ground_truth_rank": None,
            }))
            self._add(job, item)
            trace = json.loads(trace_path.read_text())
            self.assertEqual(trace["ground_truth"], "card-1")
            self.assertTrue(trace["correct"])
            label_path = self.corpus_dir / f"u{self.user.id}" / str(item.id) / "label.json"
            label = json.loads(label_path.read_text())
            self.assertEqual(label["outcome"], "confirmed")

            reopened = self._reopen(job, item)

            self.assertEqual(reopened.status_code, 200, reopened.text)
            trace = json.loads(trace_path.read_text())
            self.assertIsNone(trace["ground_truth"])
            self.assertIsNone(trace["correct"])
            self.assertIsNone(trace["ground_truth_rank"])
            label = json.loads(label_path.read_text())
            self.assertEqual(label["outcome"], "reopened")
            self.assertIsNone(label["confirmed"])
            self.assertIsNone(label["confirmedAt"])
            rows = [json.loads(line) for line in (self.corpus_dir / "index.jsonl").read_text().splitlines()]
            self.assertEqual(rows[-1]["outcome"], "reopened")
            self.assertIsNone(rows[-1]["truth"])

    def test_dismiss_reason_can_be_set_after_an_instant_dismissal(self):
        self.db.add(Setting(key="debug_mode", value="true"))
        self.db.commit()
        with patch.dict(os.environ, {"SCAN_CORPUS_DIR": str(self.corpus_dir)}):
            job = self._job()
            folder = self.uploads / str(job.id)
            folder.mkdir(parents=True)
            (folder / "capture.jpg").write_bytes(b"jpeg")
            item = self._item(job, image_path=f"{job.id}/capture.jpg")
            self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/resolve",
                json={"review_group": "needsReview"},
            )
            label_path = self.corpus_dir / f"u{self.user.id}" / str(item.id) / "label.json"
            self.assertIsNone(json.loads(label_path.read_text())["dismissReason"])

            response = self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items/{item.id}/dismiss-reason",
                json={"dismiss_reason": "bad_photo"},
            )

            self.assertEqual(response.status_code, 200, response.text)
            self.assertEqual(response.json()["reviewOutcome"]["dismissReason"], "bad_photo")
            self.assertEqual(json.loads(label_path.read_text())["dismissReason"], "bad_photo")
            rows = [json.loads(line) for line in (self.corpus_dir / "index.jsonl").read_text().splitlines()]
            self.assertEqual(rows[-1]["dismissReason"], "bad_photo")

    def test_label_update_failures_never_fail_the_reopen(self):
        job = self._job()
        item = self._item(job)
        self._add(job, item)
        with patch("services.scan_trace.clear_ground_truth", side_effect=RuntimeError("trace fail")), \
                patch("services.scan_corpus.reopen_label", side_effect=RuntimeError("corpus fail")):
            response = self._reopen(job, item)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertFalse(self._reload(item).resolved)

    def test_dismiss_reason_rejects_invalid_value_added_and_unresolved_items(self):
        job = self._job()
        unresolved = self._item(job, 0)
        invalid = self.client.post(
            f"/api/cards/recognize/jobs/{job.id}/items/{unresolved.id}/dismiss-reason",
            json={"dismiss_reason": "not_a_reason"},
        )
        self.assertEqual(invalid.status_code, 422)
        self._assert_conflict(
            self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items/{unresolved.id}/dismiss-reason",
                json={"dismiss_reason": "bad_photo"},
            ),
            "scan_not_resolved",
        )
        added = self._item(job, 1)
        self._add(job, added)
        self._assert_conflict(
            self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items/{added.id}/dismiss-reason",
                json={"dismiss_reason": "bad_photo"},
            ),
            "scan_not_dismissed",
        )


if __name__ == "__main__":
    unittest.main()
