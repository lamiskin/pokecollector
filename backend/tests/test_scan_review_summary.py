"""The reviewed scan record: frozen outcomes, retention and the summary list."""

import datetime
import unittest

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.scan_jobs import router, _review_outcome
    from database import Base, get_db
    from models import Card, CollectionItem, ScanJob, ScanJobItem, User
    from schemas import CollectionItemCreate
    from services.scan_queue import purge_expired_scan_jobs

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "Scanner API dependencies are not installed")
class ScanReviewSummaryTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self.db = self.Session()
        self.user = User(username="review-summary-owner", hashed_password="x", is_active=True)
        self.db.add(self.user)
        self.db.commit()

        app = FastAPI()
        app.include_router(router, prefix="/api/cards")

        def override_db():
            yield self.db

        app.dependency_overrides[get_db] = override_db
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()

    def _job(self):
        job = ScanJob(
            user_id=self.user.id,
            status="done",
            expires_at=datetime.datetime.utcnow() + datetime.timedelta(days=14),
        )
        self.db.add(job)
        self.db.commit()
        return job

    def _item(self, job, position=0, *, duplicate_of=None, agrees=False):
        item = ScanJobItem(
            job_id=job.id,
            user_id=self.user.id,
            position=position,
            image_path=None,
            byte_size=0,
            status="done",
            resolved=False,
            matches=[{
                "id": "30th-099_en", "tcg_card_id": "30th-099", "name": "Hydreigon",
                "set": "30th Celebration", "number": "099",
            }],
            recognized={"_agreement": {"agrees": agrees, "cardId": "30th-099_en"}},
            capture_defaults={"condition": "NM", "variant": "Holo", **({"duplicateOf": duplicate_of} if duplicate_of else {})},
        )
        self.db.add(item)
        self.db.commit()
        return item

    def _resolve(self, item, payload=None):
        response = self.client.post(
            f"/api/cards/recognize/jobs/{item.job_id}/items/{item.id}/resolve",
            json=payload or {},
        )
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def test_outcome_is_frozen_and_the_job_is_stamped_when_finished(self):
        job = self._job()
        duplicate = self._item(job, 0, duplicate_of="queue")
        other = self._item(job, 1)

        first = self._resolve(duplicate)
        self.assertEqual(first["reviewOutcome"]["result"], "dismissed")
        self.assertEqual(first["reviewOutcome"]["group"], "setAside")
        self.assertEqual(first["reviewOutcome"]["duplicateOf"], "queue")
        self.assertEqual(first["reviewOutcome"]["name"], "Hydreigon")
        self.assertIsNone(first["reviewOutcome"]["ownedBefore"])
        self.assertIsNone(job.reviewed_at)

        second = self._resolve(other, {"review_group": "owned"})
        self.assertEqual(second["reviewOutcome"]["group"], "owned")
        self.db.refresh(job)
        self.assertIsNotNone(job.reviewed_at)
        # The stored reason, not the live collection, is the record.
        self.assertEqual(first["reviewOutcome"]["group"], "setAside")

    def test_reviewed_jobs_are_listed_separately_and_survive_expiry(self):
        job = self._job()
        self._resolve(self._item(job))
        self.db.refresh(job)
        self.assertIsNotNone(job.reviewed_at)

        self.assertEqual(self.client.get("/api/cards/recognize/jobs").json()["jobs"], [])
        reviewed = self.client.get("/api/cards/recognize/jobs", params={"reviewed": True}).json()["jobs"]
        self.assertEqual([entry["id"] for entry in reviewed], [job.id])
        self.assertIsNotNone(reviewed[0]["reviewed_at"])

        job.expires_at = datetime.datetime.utcnow() - datetime.timedelta(days=1)
        stale = self._job()
        stale.expires_at = job.expires_at
        self._item(stale)
        self.db.commit()
        purge_expired_scan_jobs(self.db)
        self.assertIsNotNone(self.db.get(ScanJob, job.id), "a reviewed scan is a permanent record")
        self.assertIsNone(self.db.get(ScanJob, stale.id), "an unfinished scan still expires")

    def test_an_unreviewed_legacy_item_has_no_invented_outcome(self):
        job = self._job()
        item = self._item(job)
        item.resolved = True
        item.review_outcome = None
        self.db.commit()
        payload = self.client.get(f"/api/cards/recognize/jobs/{job.id}").json()
        self.assertIsNone(payload["items"][0]["reviewOutcome"])

    def test_added_outcome_keeps_the_finish_and_the_owned_answer_before_adding(self):
        job = self._job()
        item = self._item(job, agrees=True)
        card = Card(id="30th-099_en", tcg_card_id="30th-099", name="Hydreigon", set_id="30th", number="099")
        self.db.add(card)
        self.db.commit()
        collection = CollectionItemCreate(
            card_id="30th-099_en", quantity=2, condition="NM", variant="Holo", lang="en",
        )
        outcome = _review_outcome(
            self.db, item, result="added", card_id=card.id, collection=collection, owned_before=False,
        )
        self.assertEqual(outcome["group"], "autoApproved")
        self.assertEqual(outcome["quantity"], 2)
        self.assertEqual(outcome["variant"], "Holo")
        self.assertFalse(outcome["ownedBefore"])

        self.db.add(CollectionItem(user_id=self.user.id, card_id=card.id, quantity=1))
        self.db.commit()
        owned = _review_outcome(self.db, item, result="dismissed", card_id=card.id, owned_before=True)
        self.assertEqual(owned["group"], "owned")


if __name__ == "__main__":
    unittest.main()
