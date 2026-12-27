"""Tests for the Live scan full-frame witness endpoint.

The corpus is evidence, so the properties here are about what a witness may
become: it is stored under the account that posted it, it can never be replaced
by a later upload, identical bytes are accepted as a no-op, and the payload has
to be a JPEG that actually decodes.
"""

import base64
import io
import json
import os
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from PIL import Image

    from api.auth import get_current_user
    from api.live_scan_witness import (
        MAX_WITNESS_CAPTURES,
        MAX_WITNESS_IMAGE_BYTES,
        MAX_WITNESS_REQUEST_BYTES,
        router,
    )

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


def _jpeg_bytes(size=(32, 24), colour="#d92828"):
    image = Image.new("RGB", size, colour)
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=80)
    return output.getvalue()


def _capture(attempt_id="att-1", frame_key="1234", data=None, **extra):
    entry = {
        "attemptId": attempt_id,
        "frameKey": frame_key,
        "capturedAt": "2026-11-29T10:00:00.000Z",
        "jpegBase64": base64.b64encode(data if data is not None else _jpeg_bytes()).decode("ascii"),
    }
    entry.update(extra)
    return entry


@unittest.skipUnless(DEPS_AVAILABLE, "Live scan dependencies are not installed")
class LiveScanWitnessTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.user = types.SimpleNamespace(id=7, username="live-scan-owner", role="trainer")
        debug = patch("api.live_scan_witness.debug_enabled", return_value=True)
        self.debug_enabled = debug.start()
        self.addCleanup(debug.stop)

        app = FastAPI()
        app.include_router(router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.client = TestClient(app)

        from api import live_scan_witness
        live_scan_witness._recent_uploads.clear()

    def tearDown(self):
        self.client.close()
        self.temp_dir.cleanup()

    def _enabled_env(self):
        return patch.dict(
            os.environ,
            {
                "LIVE_SCAN_ENABLED": "true",
                "LIVE_SCAN_DIR": self.temp_dir.name,
            },
        )

    def _client_for(self, user):
        app = FastAPI()
        app.include_router(router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: user
        return TestClient(app)

    def _witness_path(self, attempt_id="att-1", frame_key="1234", user_id=7):
        return (
            Path(self.temp_dir.name)
            / "witnesses"
            / f"u{user_id}"
            / f"{attempt_id}-{frame_key}.jpg"
        )

    def _sidecar(self, path):
        return json.loads(
            path.with_name(f"{path.name}.json").read_text(encoding="utf-8")
        )

    # ── Baseline record ────────────────────────────────────────────────────

    def test_writes_and_reads_back(self):
        data = _jpeg_bytes()
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=data)]},
            )
            self.assertEqual(response.status_code, 200, response.text)
            created = response.json()
            self.assertEqual(created["saved"], 1)
            self.assertEqual(created["accepted"], 1)
            self.assertEqual(created["unchanged"], 0)
            self.assertEqual(created["files"], ["att-1-1234.jpg"])

            path = self._witness_path()
            self.assertTrue(path.is_file())
            self.assertEqual(path.read_bytes(), data)

            sidecar = self._sidecar(path)
            self.assertEqual(sidecar["attemptId"], "att-1")
            self.assertEqual(sidecar["frameKey"], "1234")
            self.assertEqual(sidecar["kind"], "witness")
            self.assertIsNone(sidecar["reason"])
            self.assertEqual(sidecar["user_id"], 7)
            self.assertEqual(sidecar["username"], "live-scan-owner")
            self.assertEqual(sidecar["capturedAt"], "2026-11-29T10:00:00.000Z")
            self.assertEqual(sidecar["bytes"], len(data))
            self.assertEqual(sidecar["width"], 32)
            self.assertEqual(sidecar["height"], 24)

            self.assertEqual(self._witness_path().read_bytes(), data)

    def test_numeric_frame_keys_are_accepted(self):
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(frame_key=1000123)]},
            )
            self.assertEqual(response.status_code, 200, response.text)
            self.assertTrue(self._witness_path(frame_key="1000123").is_file())

    # ── Immutability ───────────────────────────────────────────────────────

    def test_identical_reupload_is_a_noop(self):
        data = _jpeg_bytes()
        with self._enabled_env():
            first = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=data)]},
            )
            self.assertEqual(first.status_code, 200, first.text)
            path = self._witness_path()
            before_bytes = path.read_bytes()
            before_sidecar = self._sidecar(path)

            second = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=data)]},
            )
            self.assertEqual(second.status_code, 200, second.text)
            body = second.json()
            self.assertEqual(body["saved"], 0)
            self.assertEqual(body["unchanged"], 1)
            self.assertEqual(body["accepted"], 1)
            self.assertEqual(body["files"], ["att-1-1234.jpg"])

            # The stored record is untouched, including the receive time that a
            # rewrite would silently move.
            self.assertEqual(path.read_bytes(), before_bytes)
            self.assertEqual(self._sidecar(path), before_sidecar)

    def test_conflicting_content_is_refused_and_changes_nothing(self):
        original = _jpeg_bytes()
        replacement = _jpeg_bytes(colour="#1a49c8")
        self.assertNotEqual(original, replacement)
        with self._enabled_env():
            posted = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=original)]},
            )
            self.assertEqual(posted.status_code, 200, posted.text)
            path = self._witness_path()
            before_bytes = path.read_bytes()
            before_sidecar = self._sidecar(path)

            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=replacement)]},
            )
            self.assertEqual(response.status_code, 409, response.text)
            self.assertIn("conflicts", response.json()["detail"])

            self.assertEqual(path.read_bytes(), before_bytes)
            self.assertEqual(self._sidecar(path), before_sidecar)
            self.assertEqual(path.read_bytes(), original)

    def test_conflict_inside_one_request_writes_nothing(self):
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={
                    "captures": [
                        _capture(attempt_id="att-a", data=_jpeg_bytes()),
                        _capture(attempt_id="att-b", data=_jpeg_bytes()),
                        _capture(attempt_id="att-a", data=_jpeg_bytes(colour="#1a49c8")),
                    ]
                },
            )
        self.assertEqual(response.status_code, 409, response.text)
        self.assertFalse(self._witness_path(attempt_id="att-a").exists())
        self.assertFalse(self._witness_path(attempt_id="att-b").exists())

    def test_a_later_entry_conflict_leaves_earlier_entries_unwritten(self):
        with self._enabled_env():
            first = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(attempt_id="att-b", data=_jpeg_bytes())]},
            )
            self.assertEqual(first.status_code, 200, first.text)

            response = self.client.post(
                "/api/live-scan/witness",
                json={
                    "captures": [
                        _capture(attempt_id="att-c", data=_jpeg_bytes()),
                        _capture(attempt_id="att-b", data=_jpeg_bytes(colour="#1a49c8")),
                    ]
                },
            )
            self.assertEqual(response.status_code, 409, response.text)
            # The whole batch is checked before the first write.
            self.assertFalse(self._witness_path(attempt_id="att-c").exists())

    # ── Ownership ──────────────────────────────────────────────────────────

    def test_another_account_cannot_reach_or_overwrite_a_witness(self):
        owner_bytes = _jpeg_bytes()
        other_bytes = _jpeg_bytes(colour="#1a49c8")
        with self._enabled_env():
            stored = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=owner_bytes)]},
            )
            self.assertEqual(stored.status_code, 200, stored.text)

            other = types.SimpleNamespace(id=8, username="other", role="trainer")
            with self._client_for(other) as other_client:
                # The same attempt and frame identity is a different record for
                # this account, so it may not replace the owner's file.
                write = other_client.post(
                    "/api/live-scan/witness",
                    json={"captures": [_capture(data=other_bytes)]},
                )
                self.assertEqual(write.status_code, 200, write.text)
                self.assertEqual(write.json()["saved"], 1)

            self.assertEqual(self._witness_path().read_bytes(), owner_bytes)
            self.assertEqual(self._sidecar(self._witness_path())["user_id"], 7)
            self.assertEqual(
                self._witness_path(user_id=8).read_bytes(), other_bytes
            )
            self.assertEqual(self._sidecar(self._witness_path(user_id=8))["user_id"], 8)


    # ── Payload validation ─────────────────────────────────────────────────

    def test_rejects_non_jpeg_payload(self):
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=b"not a jpeg")]},
            )
        self.assertEqual(response.status_code, 422)
        self.assertFalse(self._witness_path().exists())

    def test_rejects_bytes_that_only_look_like_a_jpeg(self):
        # The marker is not a JPEG: garbage behind it must never be stored,
        # hashed and later served as evidence.
        fake = b"\xff\xd8" + (b"\x00\xff" * 64)
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=fake)]},
            )
        self.assertEqual(response.status_code, 422, response.text)
        self.assertIn("decodable JPEG", response.json()["detail"])
        self.assertFalse(self._witness_path().exists())

    def test_rejects_a_truncated_jpeg(self):
        data = _jpeg_bytes(size=(240, 180))
        truncated = data[: len(data) // 2]
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=truncated)]},
            )
        self.assertEqual(response.status_code, 422, response.text)
        self.assertFalse(self._witness_path().exists())

    def test_rejects_a_png_relabelled_as_jpeg(self):
        image = Image.new("RGB", (16, 16), "#00a000")
        output = io.BytesIO()
        image.save(output, format="PNG")
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=output.getvalue())]},
            )
        self.assertEqual(response.status_code, 422, response.text)

    def test_rejects_oversized_image(self):
        oversized = b"\xff\xd8" + (b"\xff" * MAX_WITNESS_IMAGE_BYTES)
        self.assertGreater(len(oversized), MAX_WITNESS_IMAGE_BYTES)
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture(data=oversized)]},
            )
        self.assertEqual(response.status_code, 413)
        self.assertIn("2 MiB", response.json()["detail"])
        self.assertFalse(self._witness_path().exists())

    def test_rejects_missing_or_invalid_attempt_id(self):
        with self._enabled_env():
            for attempt_id in (None, "", "   ", "../../etc/passwd", "-leading-hyphen"):
                capture = _capture(attempt_id=attempt_id)
                if attempt_id is None:
                    capture.pop("attemptId")
                response = self.client.post(
                    "/api/live-scan/witness",
                    json={"captures": [capture]},
                )
                self.assertEqual(
                    response.status_code,
                    422,
                    f"attemptId={attempt_id!r} -> {response.status_code} {response.text}",
                )
            self.assertFalse(self._witness_path().exists())

    def test_rejects_missing_frame_key(self):
        with self._enabled_env():
            capture = _capture()
            capture.pop("frameKey")
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [capture]},
            )
        self.assertEqual(response.status_code, 422)

    def test_rejects_an_unknown_kind_or_reason(self):
        with self._enabled_env():
            for extra in ({"kind": "guess"}, {"reason": "has spaces and /"}):
                response = self.client.post(
                    "/api/live-scan/witness",
                    json={"captures": [_capture(**extra)]},
                )
                self.assertEqual(response.status_code, 422, f"{extra} -> {response.text}")
        self.assertFalse(self._witness_path().exists())

    def test_rejects_oversized_request_body(self):
        # The declared Content-Length is checked before any byte is buffered;
        # this body is over the request cap even though each image is under it.
        many = [
            _capture(attempt_id=f"att-{index}", frame_key="1")
            for index in range(MAX_WITNESS_CAPTURES)
        ]
        padded = [dict(entry, jpegBase64=entry["jpegBase64"] + ("A" * 300_000)) for entry in many]
        body = json.dumps({"captures": padded})
        self.assertGreater(len(body.encode("utf-8")), MAX_WITNESS_REQUEST_BYTES)
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                content=body,
                headers={"Content-Type": "application/json"},
            )
        self.assertEqual(response.status_code, 413)
        self.assertIn("16 MiB", response.json()["detail"])

    def test_routes_are_404_when_the_flag_is_unset(self):
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("LIVE_SCAN_ENABLED", None)
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": [_capture()]},
            )
            self.assertEqual(response.status_code, 404)

    def test_empty_captures_array_is_rejected(self):
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={"captures": []},
            )
        self.assertEqual(response.status_code, 422)

    # ── Rejected detector frames ───────────────────────────────────────────

    def test_rejected_frame_is_stored_with_its_reason(self):
        data = _jpeg_bytes(colour="#5a5a5a")
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={
                    "captures": [
                        _capture(
                            attempt_id="rej-3f2a-1000456",
                            frame_key=1000456,
                            data=data,
                            kind="rejected",
                            reason="too-soft",
                            detectorReason="soft",
                        )
                    ]
                },
            )
            self.assertEqual(response.status_code, 200, response.text)
            path = self._witness_path(attempt_id="rej-3f2a-1000456", frame_key="1000456")
            self.assertTrue(path.is_file())
            sidecar = self._sidecar(path)
            self.assertEqual(sidecar["kind"], "rejected")
            self.assertEqual(sidecar["reason"], "too-soft")
            self.assertEqual(sidecar["detectorReason"], "soft")
            self.assertEqual(sidecar["frameKey"], "1000456")

    def test_a_rejected_and_a_staged_frame_with_the_same_key_do_not_collide(self):
        # Their attempt ids differ, so the stored names do too; neither may
        # overwrite the other.
        staged = _jpeg_bytes()
        rejected = _jpeg_bytes(colour="#5a5a5a")
        with self._enabled_env():
            response = self.client.post(
                "/api/live-scan/witness",
                json={
                    "captures": [
                        _capture(attempt_id="att-1", frame_key=42, data=staged),
                        _capture(
                            attempt_id="rej-3f2a-42",
                            frame_key=42,
                            data=rejected,
                            kind="rejected",
                            reason="too-soft",
                        ),
                    ]
                },
            )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self._witness_path(attempt_id="att-1", frame_key="42").read_bytes(), staged)
        self.assertEqual(
            self._witness_path(attempt_id="rej-3f2a-42", frame_key="42").read_bytes(),
            rejected,
        )

    # ── Limits ─────────────────────────────────────────────────────────────

    def _send(self, *captures):
        return self.client.post("/api/live-scan/witness", json={"captures": list(captures)})

    def test_nothing_is_stored_while_debug_mode_is_off(self):
        self.debug_enabled.return_value = False
        with self._enabled_env():
            self.assertEqual(self._send(_capture()).status_code, 403)
        self.assertFalse(self._witness_path().exists())

    def test_a_full_account_refuses_new_frames_and_keeps_the_stored_ones(self):
        with self._enabled_env(), patch("api.live_scan_witness._quota_bytes", return_value=2500):
            self.assertEqual(self._send(_capture()).status_code, 200)
            stored = self._witness_path().read_bytes()
            with patch("api.live_scan_witness._quota_bytes", return_value=len(stored)):
                refused = self._send(_capture(attempt_id="att-2"))
                self.assertEqual(refused.status_code, 507, refused.text)
                self.assertFalse(self._witness_path(attempt_id="att-2").exists())
                # A repeat needs no room, and other accounts have their own.
                self.assertEqual(self._send(_capture()).status_code, 200)
            self.assertEqual(self._witness_path().read_bytes(), stored)

    def test_an_account_that_uploads_too_often_waits_without_blocking_others(self):
        with self._enabled_env(), patch("api.live_scan_witness.UPLOADS_PER_MINUTE", 2):
            for _ in range(2):
                self.assertEqual(self._send(_capture()).status_code, 200)
            refused = self._send(_capture(attempt_id="att-2"))
            self.assertEqual(refused.status_code, 429, refused.text)
            self.assertGreater(int(refused.headers["Retry-After"]), 0)
            self.assertFalse(self._witness_path(attempt_id="att-2").exists())
            other = types.SimpleNamespace(id=8, username="other", role="trainer")
            with self._client_for(other) as client:
                response = client.post("/api/live-scan/witness", json={"captures": [_capture()]})
            self.assertEqual(response.status_code, 200, response.text)
            with patch("api.live_scan_witness.time.monotonic", return_value=time.monotonic() + 61):
                self.assertEqual(self._send(_capture(attempt_id="att-2")).status_code, 200)

    def test_old_frames_are_deleted_only_when_a_retention_age_is_set(self):
        from services.scheduler import run_live_scan_frame_cleanup

        with self._enabled_env():
            self._send(_capture(), _capture(attempt_id="att-2"))
            old, new = self._witness_path(), self._witness_path(attempt_id="att-2")
            stamp = time.time() - 8 * 86400
            os.utime(old, (stamp, stamp))
            for days in ("", "0", "soon", "-3", "9"):
                with patch.dict(os.environ, {"LIVE_SCAN_FRAME_RETENTION_DAYS": days}):
                    run_live_scan_frame_cleanup()
                self.assertTrue(old.exists(), days)
            with patch.dict(os.environ, {"LIVE_SCAN_FRAME_RETENTION_DAYS": "7"}):
                run_live_scan_frame_cleanup()
            self.assertEqual(sorted(p.name for p in old.parent.iterdir()), [new.name, f"{new.name}.json"])

    def test_the_quota_setting_is_in_megabytes_with_a_safe_default(self):
        from api.live_scan_witness import DEFAULT_QUOTA_MB, _quota_bytes

        for value, megabytes in (("5", 5), ("", DEFAULT_QUOTA_MB), ("lots", DEFAULT_QUOTA_MB), ("-1", 0)):
            with self.subTest(value=value), patch.dict(os.environ, {"LIVE_SCAN_FRAME_QUOTA_MB": value}):
                self.assertEqual(_quota_bytes(), megabytes * 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
