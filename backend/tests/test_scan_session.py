"""Tests for a Live scan sitting's job: captures appended as they are taken,
a capture withdrawn from the tray after it went up, and review filing one card
into another Card List than the job's ("move to list")."""

import datetime
import json
import unittest
from unittest.mock import AsyncMock, patch

try:
    from api.auth import get_current_user
    from models import BinderCard, ScanJob, ScanJobItem
    from services import scan_storage
    from tests.test_scan_jobs_api import DEPS_AVAILABLE, ScanJobsApiTests, _jpeg_bytes
except ModuleNotFoundError:  # pragma: no cover
    DEPS_AVAILABLE = False
    ScanJobsApiTests = object


@unittest.skipUnless(DEPS_AVAILABLE, "Scanner API dependencies are not installed")
class ScanSessionTests(unittest.TestCase):
    setUp = ScanJobsApiTests.setUp
    tearDown = ScanJobsApiTests.tearDown
    _post_job = ScanJobsApiTests._post_job
    _enqueue = ScanJobsApiTests._enqueue
    _add_catalogue_card = ScanJobsApiTests._add_catalogue_card
    _create_binder = ScanJobsApiTests._create_binder
    _mark_ready = ScanJobsApiTests._mark_ready
    _scan_add_payload = ScanJobsApiTests._scan_add_payload

    def _append(self, job_id, count=1, data=None):
        with patch("api.recognize.get_gemini_key", return_value="secret-key"), \
                patch("api.scan_jobs.drain_scan_queue", new=AsyncMock(return_value=0)):
            return self.client.post(
                f"/api/cards/recognize/jobs/{job_id}/items",
                files=[("files", (f"c{n}.jpg", _jpeg_bytes(), "image/jpeg")) for n in range(count)],
                data=data,
            )

    def test_captures_join_the_sitting_in_order(self):
        job = self._enqueue()
        response = self._append(job["id"], count=2)
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual([entry["position"] for entry in body["appended"]], [1, 2])
        self.assertEqual(body["total"], 3)
        items = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job["id"]).order_by(ScanJobItem.position).all()
        self.assertEqual([item.position for item in items], [0, 1, 2])
        self.assertFalse(any(item.batch_mode for item in items[1:]), "each appended capture is recognised alone")
        self.assertTrue(all(item.image_path for item in items))

    def test_captures_from_two_devices_at_once_both_join_the_sitting(self):
        job = self._enqueue()
        store = scan_storage._store_uploads

        async def store_after_another_device(db, *args, **kwargs):
            db.add(ScanJobItem(
                job_id=job["id"], user_id=self.user.id, position=kwargs["start_position"],
                image_path="other.jpg", content_type="image/jpeg", byte_size=1, status="pending",
            ))
            db.commit()
            return await store(db, *args, **kwargs)

        with patch.object(scan_storage, "_store_uploads", store_after_another_device):
            response = self._append(job["id"], count=2)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual([entry["position"] for entry in response.json()["appended"]], [2, 3])

    def _send(self, ids, job_id=None):
        """Send one photo per capture id, as a new job or into ``job_id``."""
        path = "/api/cards/recognize/jobs" + (f"/{job_id}/items" if job_id else "")
        with patch("api.recognize.get_gemini_key", return_value="secret-key"), \
                patch("api.scan_jobs.drain_scan_queue", new=AsyncMock(return_value=0)):
            return self.client.post(
                path,
                files=[("files", (f"{key}.jpg", _jpeg_bytes(), "image/jpeg")) for key in ids],
                data={"capture_ids": json.dumps(ids)},
            )

    def _stored_ids(self):
        self.db.expire_all()
        return [item.capture_id for item in self.db.query(ScanJobItem).order_by(ScanJobItem.id)]

    def test_a_first_send_repeated_after_a_lost_response_stores_nothing_new(self):
        first = self._send(["capture-a", "capture-b"]).json()
        again = self._send(["capture-a", "capture-b"])
        self.assertEqual(again.status_code, 200, again.text)
        self.assertEqual(again.json()["id"], first["id"])
        self.assertEqual(again.json()["appended"], first["appended"])
        self.assertEqual(self._stored_ids(), ["capture-a", "capture-b"])
        self.assertEqual(self.db.query(ScanJob).count(), 1)

    def test_a_repeated_append_stores_only_the_captures_that_are_new(self):
        job_id = self._send(["capture-a"]).json()["id"]
        first = self._send(["capture-b"], job_id).json()["appended"]
        again = self._send(["capture-b", "capture-c"], job_id)
        self.assertEqual(again.status_code, 200, again.text)
        self.assertEqual(again.json()["appended"][0], first[0])
        self.assertEqual([entry["position"] for entry in again.json()["appended"]], [1, 2])
        self.assertEqual(self._stored_ids(), ["capture-a", "capture-b", "capture-c"])

    def test_a_repeat_sent_with_new_captures_names_the_job_each_is_in(self):
        old = self._send(["capture-a"]).json()["id"]
        body = self._send(["capture-a", "capture-b"]).json()
        self.assertNotEqual(body["id"], old)
        self.assertEqual([entry["job_id"] for entry in body["appended"]], [old, body["id"]])
        self.assertEqual(self._stored_ids(), ["capture-a", "capture-b"])

    def test_a_capture_that_arrived_is_recognised_after_the_sitting_expires(self):
        job_id = self._send(["capture-a"]).json()["id"]
        self.db.get(ScanJob, job_id).expires_at = datetime.datetime(2000, 1, 1)
        self.db.commit()
        self.assertEqual(self._send(["capture-a"], job_id).status_code, 200)
        self.assertEqual(self._send(["capture-b"], job_id).status_code, 409)
        self.assertEqual(self._stored_ids(), ["capture-a"])

    def test_another_users_capture_id_is_not_a_repeat(self):
        self._send(["capture-a"])
        self.app.dependency_overrides[get_current_user] = lambda: self.other_user
        self.assertEqual(self._send(["capture-a"]).status_code, 200)
        self.assertEqual(self._stored_ids(), ["capture-a", "capture-a"])

    def test_unusable_capture_ids_are_refused(self):
        for raw in ("nope", '["short"]', '["capture-a", "capture-b"]', "[1]"):
            with self.subTest(raw=raw):
                self.assertEqual(self._post_ids(raw).status_code, 422)
        self.assertEqual(self._stored_ids(), [])

    def _post_ids(self, raw):
        return self.client.post(
            "/api/cards/recognize/jobs",
            files=[("files", ("c.jpg", _jpeg_bytes(), "image/jpeg"))], data={"capture_ids": raw},
        )

    def test_only_the_owner_appends_to_a_live_job(self):
        job = self._enqueue()
        self.app.dependency_overrides[get_current_user] = lambda: self.other_user
        self.assertEqual(self._append(job["id"]).status_code, 404)
        self.app.dependency_overrides[get_current_user] = lambda: self.user
        row = self.db.get(ScanJob, job["id"])
        row.expires_at = datetime.datetime(2000, 1, 1)
        self.db.commit()
        self.assertEqual(self._append(job["id"]).status_code, 409)

    def test_a_full_sitting_says_so_and_keeps_nothing(self):
        job = self._enqueue()
        with patch.object(scan_storage, "MAX_ITEMS_PER_SESSION_JOB", 2):
            self.assertEqual(self._append(job["id"]).status_code, 200)
            refused = self._append(job["id"])
        self.assertEqual(refused.status_code, 400)
        self.assertIn("full", refused.json()["detail"])
        self.assertEqual(self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job["id"]).count(), 2)

    def test_a_capture_taken_back_is_gone_with_its_photo(self):
        job = self._enqueue()
        appended = self._append(job["id"]).json()["appended"][0]
        item = self.db.get(ScanJobItem, appended["id"])
        path = scan_storage.resolve_scan_path(item.image_path)
        self.assertTrue(path.is_file())
        response = self.client.delete(f"/api/cards/recognize/jobs/{job['id']}/items/{appended['id']}")
        self.assertEqual(response.status_code, 200, response.text)
        self.db.expire_all()
        self.assertIsNone(self.db.get(ScanJobItem, appended["id"]))
        self.assertFalse(path.exists())
        self.assertEqual(self.client.get(f"/api/cards/recognize/jobs/{job['id']}").json()["total"], 1)

    def test_withdrawing_the_last_open_capture_reviews_a_job_with_resolved_siblings(self):
        job = self._enqueue()
        self._append(job["id"])
        first, second = (
            self.db.query(ScanJobItem)
            .filter(ScanJobItem.job_id == job["id"])
            .order_by(ScanJobItem.position)
            .all()
        )
        first.status = "done"
        self.db.commit()
        resolved = self.client.post(
            f"/api/cards/recognize/jobs/{job['id']}/items/{first.id}/resolve",
            json={},
        )
        self.assertEqual(resolved.status_code, 200, resolved.text)
        self.db.expire_all()
        self.assertIsNone(self.db.get(ScanJob, job["id"]).reviewed_at)

        response = self.client.delete(
            f"/api/cards/recognize/jobs/{job['id']}/items/{second.id}"
        )

        self.assertEqual(response.status_code, 200, response.text)
        self.db.expire_all()
        self.assertIsNotNone(self.db.get(ScanJob, job["id"]).reviewed_at)

    def test_withdrawing_the_only_capture_leaves_the_job_unreviewed(self):
        job = self._enqueue()
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job["id"]).one()

        response = self.client.delete(
            f"/api/cards/recognize/jobs/{job['id']}/items/{item.id}"
        )

        self.assertEqual(response.status_code, 200, response.text)
        self.db.expire_all()
        stored = self.db.get(ScanJob, job["id"])
        self.assertIsNotNone(stored)
        self.assertIsNone(stored.reviewed_at)
        reviewed = self.client.get(
            "/api/cards/recognize/jobs", params={"reviewed": True}
        ).json()["jobs"]
        self.assertEqual(reviewed, [])

    def test_appending_reopens_a_finished_sitting_and_renews_its_expiry(self):
        job = self._enqueue()
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job["id"]).one()
        item.status = "done"
        self.db.commit()
        resolved = self.client.post(
            f"/api/cards/recognize/jobs/{job['id']}/items/{item.id}/resolve",
            json={},
        )
        self.assertEqual(resolved.status_code, 200, resolved.text)
        self.db.expire_all()
        stored = self.db.get(ScanJob, job["id"])
        self.assertIsNotNone(stored.reviewed_at)
        stored.expires_at = datetime.datetime.utcnow() - datetime.timedelta(days=1)
        self.db.commit()

        response = self._append(job["id"])

        self.assertEqual(response.status_code, 200, response.text)
        self.db.expire_all()
        stored = self.db.get(ScanJob, job["id"])
        self.assertIsNone(stored.reviewed_at)
        self.assertGreater(stored.expires_at, datetime.datetime.utcnow())

    def test_a_reviewed_capture_cannot_be_taken_back(self):
        job = self._enqueue()
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job["id"]).one()
        item.resolved = True
        self.db.commit()
        self.assertEqual(self.client.delete(f"/api/cards/recognize/jobs/{job['id']}/items/{item.id}").status_code, 409)

    def _add(self, job_id, item_id, **extra):
        with patch("services.scan_trace.record_ground_truth", return_value=1):
            return self.client.post(
                f"/api/cards/recognize/jobs/{job_id}/items/{item_id}/resolve-and-add",
                json={**self._scan_add_payload(), **extra},
            )

    def test_review_can_file_a_card_into_another_list(self):
        sitting_list = self._create_binder(name="Sitting")
        other_list = self._create_binder(name="Other")
        job = self._enqueue(binder_id=sitting_list.id)
        self._add_catalogue_card("card-1")
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job["id"]).one()
        self._mark_ready(item)
        response = self._add(job["id"], item.id, binder_id=other_list.id)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["binder_allocation"]["binder_id"], other_list.id)
        self.assertEqual({row.binder_id for row in self.db.query(BinderCard).all()}, {other_list.id})

    def test_null_files_into_the_collection_only_and_absent_keeps_the_jobs_list(self):
        sitting_list = self._create_binder(name="Sitting")
        job = self._enqueue(binder_id=sitting_list.id)
        self._append(job["id"])
        self._add_catalogue_card("card-1")
        first, second = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job["id"]).order_by(ScanJobItem.position).all()
        self._mark_ready(first)
        self._mark_ready(second)
        self.assertIsNone(self._add(job["id"], first.id, binder_id=None).json()["binder_allocation"])
        self.assertEqual(self._add(job["id"], second.id).json()["binder_allocation"]["binder_id"], sitting_list.id)

    def test_another_users_list_is_refused(self):
        theirs = self._create_binder(name="Theirs", owner=self.other_user)
        job = self._enqueue()
        self._add_catalogue_card("card-1")
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job["id"]).one()
        self._mark_ready(item)
        self.assertEqual(self._add(job["id"], item.id, binder_id=theirs.id).status_code, 404)
        self.db.refresh(item)
        self.assertFalse(item.resolved)

    def test_a_dismissal_can_say_why_and_only_with_a_known_reason(self):
        job = self._enqueue()
        item = self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job["id"]).one()
        self._mark_ready(item)
        url = f"/api/cards/recognize/jobs/{job['id']}/items/{item.id}/resolve"
        self.assertEqual(self.client.post(url, json={"dismiss_reason": "because"}).status_code, 422)
        with patch("api.scan_jobs.resolve_scan_item", wraps=__import__("services.scan_queue", fromlist=["x"]).resolve_scan_item) as resolve:
            response = self.client.post(url, json={"dismiss_reason": "bad_photo"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(resolve.call_args.kwargs["dismiss_reason"], "bad_photo")

    def test_each_capture_keeps_the_finish_and_condition_it_was_taken_with(self):
        job = self._enqueue()
        defaults = [{"condition": "LP", "variant": "Reverse Holo", "setId": "sv03"}, {}, {"condition": "Bad", "variant": "Foil", "x": 1, "setId": "../x"}]
        response = self._append(job["id"], count=3, data={"capture_defaults": __import__("json").dumps(defaults)})
        self.assertEqual(response.status_code, 200, response.text)
        items = self.client.get(f"/api/cards/recognize/jobs/{job['id']}").json()["items"]
        self.assertEqual([item["captureDefaults"] for item in items],
                         [None, {"condition": "LP", "variant": "Reverse Holo", "setId": "sv03"}, {}, {}])
        self.assertEqual(self._append(job["id"], count=2, data={"capture_defaults": "[{}]"}).status_code, 422)

    def test_a_capture_flagged_as_a_duplicate_keeps_where_it_was_already_held(self):
        job = self._enqueue()
        defaults = [{"duplicateOf": "tray"}, {"duplicateOf": "queue", "condition": "NM"}, {"duplicateOf": "recent"}, {"duplicateOf": True}]
        response = self._append(job["id"], count=4, data={"capture_defaults": __import__("json").dumps(defaults)})
        self.assertEqual(response.status_code, 200, response.text)
        items = self.client.get(f"/api/cards/recognize/jobs/{job['id']}").json()["items"]
        self.assertEqual([item["captureDefaults"] for item in items],
                         [None, {"duplicateOf": "tray"}, {"duplicateOf": "queue", "condition": "NM"}, {}, {}])

    def test_a_capture_duplicate_level_is_kept_only_with_a_known_duplicate(self):
        job = self._enqueue()
        defaults = [
            {"duplicateOf": "tray", "duplicateLevel": "reprint"},
            {"duplicateOf": "queue", "duplicateLevel": "species", "condition": "NM"},
            {"duplicateOf": "tray", "duplicateLevel": "exact"},
            {"duplicateOf": "tray", "duplicateLevel": "off"},
            {"duplicateOf": "tray", "duplicateLevel": "nonsense"},
            {"duplicateOf": "recent", "duplicateLevel": "reprint"},
            {"duplicateLevel": "reprint"},
        ]
        response = self._append(job["id"], count=len(defaults), data={"capture_defaults": __import__("json").dumps(defaults)})
        self.assertEqual(response.status_code, 200, response.text)
        items = self.client.get(f"/api/cards/recognize/jobs/{job['id']}").json()["items"]
        self.assertEqual([item["captureDefaults"] for item in items], [
            None,
            {"duplicateOf": "tray", "duplicateLevel": "reprint"},
            {"duplicateOf": "queue", "duplicateLevel": "species", "condition": "NM"},
            {"duplicateOf": "tray", "duplicateLevel": "exact"},
            {"duplicateOf": "tray"},
            {"duplicateOf": "tray"},
            {},
            {},
        ])


if __name__ == "__main__":
    unittest.main()
