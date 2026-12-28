"""Tests for the labelled scan corpus (services/scan_corpus.py).

With SCAN_CORPUS_DIR set and Debug Mode on, a scan's photo, sidecars, derived
crops and its capture's full-frame snapshots are copied with a label at each
transition: on review, job deletion, expiry and withdrawal. The upload itself
is kept until the scan is deleted. Off by default.
SQLite in memory and temporary directories only.
"""

import datetime
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from database import Base
    from models import Card, ScanJob, ScanJobItem, Set, Setting
    from services import scan_corpus, scan_queue

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class ScanCorpusTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        root = Path(self.temp.name)
        self.uploads, self.corpus, self.lab = root / "uploads", root / "corpus", root / "lab"
        self.env = patch.dict(os.environ, {
            "SCAN_UPLOAD_DIR": str(self.uploads),
            "SCAN_CORPUS_DIR": str(self.corpus),
            "LIVE_SCAN_DIR": str(self.lab),
        })
        self.env.start()
        self.engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine)()
        self.db.add_all([
            Set(id="sv03_en", tcg_set_id="sv03", name="Obsidian Flames", lang="en"),
            Card(id="sv03-137_en", tcg_card_id="sv03-137", name="Inkay", set_id="sv03", number="137", lang="en"),
            ScanJob(id=5, user_id=7, status="done", expires_at=datetime.datetime(2099, 1, 1)),
            Setting(key="debug_mode", value="true"),
        ])
        self.db.flush()
        self.items = [self._item(10 + n) for n in range(3)]
        self.db.commit()

    def _item(self, item_id):
        stem = f"{item_id:032x}"
        folder = self.uploads / "5"
        folder.mkdir(parents=True, exist_ok=True)
        (folder / f"{stem}.jpg").write_bytes(b"jpeg-" + stem.encode())
        (folder / f"{stem}.geometry.json").write_text(json.dumps({"v": 1, "attemptId": f"att-{item_id}"}))
        (folder / f"{stem}.straighten.json").write_text(json.dumps({"state": "proposed"}))
        (folder / f"{stem}.straight-cv1-abcdef0123456789.jpg").write_bytes(b"crop")
        witnesses = self.lab / "witnesses" / "u7"
        witnesses.mkdir(parents=True, exist_ok=True)
        (witnesses / f"att-{item_id}-12.5.jpg").write_bytes(b"frame")
        (witnesses / f"att-{item_id}-12.5.jpg.json").write_text("{}")
        item = ScanJobItem(
            id=item_id, job_id=5, user_id=7, position=item_id, image_path=f"5/{stem}.jpg", image_stem=stem,
            byte_size=10, status="done",
            recognized={"name": "Inkay", "number": "137/197"},
            matches=[{"id": "sv03-137_en", "name": "Inkay", "set": "Obsidian Flames", "number": "137", "lang": "en"}],
        )
        self.db.add(item)
        return item

    def tearDown(self):
        self.db.close()
        self.engine.dispose()
        self.env.stop()
        self.temp.cleanup()

    def entry(self, item_id):
        return self.corpus / "u7" / str(item_id)

    def test_a_confirmed_review_keeps_the_photo_sidecars_crops_frames_and_label(self):
        scan_queue.resolve_scan_item(self.db, self.items[0], "sv03-137_en")
        entry = self.entry(10)
        self.assertEqual((entry / "original.jpg").read_bytes(), b"jpeg-" + f"{10:032x}".encode())
        for name in ("geometry.json", "straighten.json", "straight-cv1-abcdef0123456789.jpg", "frame-att-10-12.5.jpg", "frame-att-10-12.5.jpg.json"):
            self.assertTrue((entry / name).is_file(), name)
        label = json.loads((entry / "label.json").read_text())
        self.assertEqual(label["outcome"], "confirmed")
        self.assertEqual(label["confirmed"]["name"], "Inkay")
        self.assertEqual(label["confirmed"]["set"], "Obsidian Flames")
        self.assertEqual(label["scanner"]["matches"][0]["id"], "sv03-137_en")
        self.assertIn("_source", label["scanner"]["matches"][0], "where each candidate came from is kept")
        self.assertEqual(label["attemptId"], "att-10")
        self.assertTrue((self.uploads / "5" / f"{10:032x}.jpg").exists(), "the upload is kept until the scan is deleted")

    def test_a_dismissal_is_kept_as_dismissed(self):
        scan_queue.resolve_scan_item(self.db, self.items[1], None)
        label = json.loads((self.entry(11) / "label.json").read_text())
        self.assertEqual((label["outcome"], label["confirmed"], label["dismissReason"]), ("dismissed", None, None))

    def test_a_dismissal_keeps_its_reason(self):
        scan_queue.resolve_scan_item(self.db, self.items[1], None, dismiss_reason="bad_photo")
        label = json.loads((self.entry(11) / "label.json").read_text())
        self.assertEqual(label["dismissReason"], "bad_photo")
        rows = [json.loads(line) for line in (self.corpus / "index.jsonl").read_text().splitlines()]
        self.assertEqual(rows[-1]["dismissReason"], "bad_photo")

    def test_unreviewed_scans_of_a_deleted_or_expired_job_are_kept(self):
        self.assertEqual(scan_corpus.archive_items(self.db, self.items, "job-deleted"), 3)
        self.assertEqual(json.loads((self.entry(12) / "label.json").read_text())["outcome"], "job-deleted")
        job = self.db.get(ScanJob, 5)
        job.expires_at = datetime.datetime(2000, 1, 1)
        self.db.commit()
        self.assertEqual(scan_queue.purge_expired_scan_jobs(self.db), 1)
        self.assertEqual(json.loads((self.entry(12) / "label.json").read_text())["outcome"], "expired")

    def test_off_by_default(self):
        with patch.dict(os.environ, {"SCAN_CORPUS_DIR": ""}):
            scan_queue.resolve_scan_item(self.db, self.items[0], "sv03-137_en")
        self.assertFalse(self.corpus.exists())

    def test_debug_mode_off_keeps_nothing(self):
        self.db.get(Setting, "debug_mode").value = "false"
        self.db.commit()
        scan_queue.resolve_scan_item(self.db, self.items[0], "sv03-137_en")
        self.assertEqual(scan_corpus.archive_items(self.db, self.items[1:], "job-deleted"), 0)
        self.assertFalse(self.corpus.exists())
        self.db.delete(self.db.get(Setting, "debug_mode"))
        self.db.commit()
        self.assertIsNone(scan_corpus.collecting(self.db), "never set is off")

    def test_a_problem_never_blocks_the_review(self):
        with patch.object(scan_corpus.shutil, "copy2", side_effect=OSError("disk full")):
            item = scan_queue.resolve_scan_item(self.db, self.items[0], "sv03-137_en")
        self.assertTrue(item.resolved)
        self.assertTrue((self.uploads / "5" / f"{10:032x}.jpg").exists())

    def test_a_missing_photo_is_skipped(self):
        (self.uploads / "5" / f"{11:032x}.jpg").unlink()
        self.assertIsNone(scan_corpus.archive_item(self.db, self.items[1], "dismissed"))


if __name__ == "__main__":
    unittest.main()


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class CaptureContextTests(unittest.TestCase):
    """The frame position and capture context a client sends with its geometry."""

    def base(self, **extra):
        return {"v": 1, "space": "crop-normalized", "width": 1400, "height": 1800,
                "quad": [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]], "source": "same-frame-track", **extra}

    def test_a_good_frame_and_context_are_kept(self):
        from api.scan_jobs import _normalise_capture_geometry

        frame = {"width": 1920, "height": 1080, "cropRect": {"x": 300, "y": 40, "width": 1400, "height": 1000},
                 "quad": [[0.2, 0.1], [0.6, 0.1], [0.6, 0.9], [0.2, 0.9]]}
        capture = {"trigger": "auto", "holdMs": 400,
                   "identity": {"key": "inkay|137", "name": "Inkay", "set": "SV03", "number": "137/197", "lang": "en",
                                "score": 0.84, "margin": 0.25, "accepted": False},
                   "session": {"mode": "live", "lang": "en", "finish": "Holo", "condition": "NM", "listId": 5},
                   "device": {"phone": True, "facing": "environment", "cameraWidth": 2582, "cameraHeight": 1936},
                   "perf": ["cam5mp", "encodeWorker"],
                   "versions": {"detector": "cornelius-2.12", "identityRule": "identity-v2", "extra": "dropped"},
                   "secret": "dropped"}
        out = _normalise_capture_geometry(self.base(frame=frame, capture=capture))
        self.assertEqual(out["frame"], frame)
        self.assertEqual(out["capture"]["identity"]["name"], "Inkay")
        self.assertEqual(out["capture"]["session"]["listId"], 5)
        self.assertNotIn("secret", out["capture"])
        self.assertEqual(out["capture"]["versions"], {"detector": "cornelius-2.12", "identityRule": "identity-v2"})

    def test_the_late_name_and_the_alerts_are_kept(self):
        from api.scan_jobs import _normalise_capture_geometry

        capture = {"trigger": "auto",
                   "identity": {"name": "Kakuna", "score": 0.89, "accepted": True, "ageMs": 1400},
                   "named": {"key": "beedrill|7", "name": "Beedrill", "set": "XY12", "number": "7/108",
                             "lang": "en", "score": 0.9, "afterMs": 820, "extra": "dropped"},
                   "alerts": {"asked": True, "owned": "exact", "setAside": "value,artist", "card": "xy12-7_en",
                              "quiet": False, "source": "live", "extra": "dropped"}}
        out = _normalise_capture_geometry(self.base(capture=capture))["capture"]
        self.assertEqual(out["identity"]["ageMs"], 1400)
        self.assertEqual(out["named"], {"key": "beedrill|7", "name": "Beedrill", "set": "XY12", "number": "7/108",
                                        "lang": "en", "score": 0.9, "afterMs": 820})
        self.assertEqual(out["alerts"], {"owned": "exact", "setAside": "value,artist", "card": "xy12-7_en",
                                         "quiet": False, "source": "live", "asked": True})

    def test_bad_late_name_and_alerts_are_dropped(self):
        from api.scan_jobs import _normalise_capture_geometry

        capture = {"trigger": "auto", "named": {"afterMs": -5, "score": 3}, "alerts": {"owned": 7, "card": "x" * 200},
                   "identity": {"name": "Inkay", "ageMs": 10_000_000}}
        out = _normalise_capture_geometry(self.base(capture=capture))["capture"]
        self.assertNotIn("named", out)
        self.assertNotIn("alerts", out)
        self.assertEqual(out["identity"], {"name": "Inkay"})

    def test_bad_blocks_are_left_out_without_losing_the_geometry(self):
        from api.scan_jobs import _normalise_capture_geometry

        out = _normalise_capture_geometry(self.base(
            frame={"width": 1920, "height": 1080, "cropRect": {"x": -1, "y": 0, "width": 1, "height": 1},
                   "quad": [[0, 0], [1, 0], [1, 1], [0, 1]]},
            capture={"trigger": "sneaky", "identity": {"score": 7, "name": "x" * 500}, "perf": "nope"},
        ))
        self.assertEqual(out["quad"][0], [0.1, 0.1])
        self.assertNotIn("frame", out)
        self.assertNotIn("capture", out)


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class LabelV2Tests(ScanCorpusTests):
    def test_the_label_says_where_the_card_was_how_it_was_taken_and_how_it_was_reviewed(self):
        item = self.items[0]
        folder = self.uploads / "5"
        stem = f"{10:032x}"
        geometry = json.loads((folder / f"{stem}.geometry.json").read_text())
        geometry["frame"] = {"width": 1920, "height": 1080, "cropRect": {"x": 1, "y": 2, "width": 3, "height": 4}, "quad": [[0, 0], [1, 0], [1, 1], [0, 1]]}
        geometry["capture"] = {"trigger": "auto", "session": {"mode": "live"},
                               "versions": {"detector": "cornelius-2.12", "identityRule": "identity-v2"}}
        (folder / f"{stem}.geometry.json").write_text(json.dumps(geometry))
        cv = {"algorithmVersion": "cv1", "libraryCommit": "abc", "detectorFile": "cornelius.onnx",
              "catalogKey": "milo1/tcgplayer/pokemon", "catalogVersion": 79}
        (folder / f"{stem}.straighten.json").write_text(json.dumps({"state": "proposed", "cvIdentity": cv}))
        item.recognized = dict(item.recognized, _scanner={"provider": "openai", "model": "qwen3-vl"},
                               _gemini_fallback_used=False)
        item.matches = [dict(item.matches[0], id="other_en"), dict(item.matches[0], _source="cv")]
        self.db.commit()
        scan_queue.resolve_scan_item(self.db, item, "sv03-137_en")
        label = json.loads((self.entry(10) / "label.json").read_text())
        self.assertEqual(label["v"], 3)
        system = label["system"]
        self.assertEqual(system["scanner"]["used"], {"provider": "openai", "model": "qwen3-vl"}, "the model that read it")
        self.assertIs(system["scanner"]["fallbackUsed"], False)
        self.assertIn("configured", system["scanner"])
        self.assertEqual(system["cv"]["upload"]["catalogVersion"], 79, "the CollectorVision that ran at upload")
        self.assertEqual(system["capture"], {"detector": "cornelius-2.12", "identityRule": "identity-v2"})
        index = [json.loads(line) for line in (self.corpus / "index.jsonl").read_text().splitlines()]
        self.assertEqual((index[-1]["scannerModel"], index[-1]["cvCatalog"]), ("qwen3-vl", "milo1/tcgplayer/pokemon@79"))
        self.assertEqual(label["frame"]["cropRect"], {"x": 1, "y": 2, "width": 3, "height": 4})
        self.assertEqual(label["capture"]["trigger"], "auto")
        self.assertEqual((label["review"]["candidateIndex"], label["review"]["candidateSource"]), (1, "cv"))
        self.assertIn("system", label)
        self.assertIsNone(label["collection"], "a plain confirm adds nothing to the collection")


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class CorpusUseTests(ScanCorpusTests):
    """What the corpus is for: an index to filter by, custom cards kept as
    confirmed, the scanner's trace beside its entry, and the evaluation."""

    def test_each_entry_joins_the_index_and_the_index_can_be_rebuilt(self):
        scan_queue.resolve_scan_item(self.db, self.items[0], "sv03-137_en")
        scan_queue.resolve_scan_item(self.db, self.items[1], None)
        rows = [json.loads(line) for line in (self.corpus / "index.jsonl").read_text().splitlines()]
        self.assertEqual([(r["item"], r["outcome"], r["truth"]) for r in rows],
                         [(10, "confirmed", "sv03-137_en"), (11, "dismissed", None)])
        self.assertTrue(rows[0]["scannerTopRight"])
        (self.corpus / "index.jsonl").unlink()
        self.assertEqual(scan_corpus.rebuild_index(self.corpus), 2)

    def test_a_custom_card_kept_for_its_photo_is_archived_as_confirmed(self):
        custom = Card(id="custom-1_en", name="Promo", set_id=None, number="1", lang="en", is_custom=True)
        self.db.add(custom)
        item = self.items[2]
        item.resolved, item.confirmed_card_id = True, "custom-1_en"
        self.db.commit()
        scan_corpus.archive_items(self.db, [item], "job-deleted")
        label = json.loads((self.entry(12) / "label.json").read_text())
        self.assertEqual((label["outcome"], label["review"]["candidateSource"]), ("confirmed", "custom"))

    def test_the_scanner_trace_is_copied_beside_its_entry(self):
        trace = Path(self.temp.name) / "job5-item10-x.json"
        trace.write_text("{}")
        with patch.object(scan_corpus, "_trace_files", return_value=[trace]):
            scan_queue.resolve_scan_item(self.db, self.items[0], "sv03-137_en")
        self.assertTrue((self.entry(10) / "trace-job5-item10-x.json").is_file())
        self.assertEqual(json.loads((self.entry(10) / "label.json").read_text())["traces"], ["trace-job5-item10-x.json"])

    def test_the_evaluation_counts_right_answers_and_agreement(self):
        from scripts import scan_corpus_eval
        from services import cv_crop

        folder = self.uploads / "5"
        (folder / f"{10:032x}.straighten.json").write_text(json.dumps({"identification": {"id": "1", "score": 0.9}}))
        scan_queue.resolve_scan_item(self.db, self.items[0], "sv03-137_en")
        scan_queue.resolve_scan_item(self.db, self.items[1], "sv03-137_en")
        record = {"id": "1", "name": "Inkay", "set": "SV03: Obsidian Flames", "number": "137/197", "lang": "en"}
        with patch.object(cv_crop, "catalog_record", return_value=record), patch("database.SessionLocal", return_value=self.db), \
                patch.object(self.db, "close"):
            result = scan_corpus_eval.evaluate(self.corpus)
        overall = result["overall"]
        self.assertEqual(overall["labelled"], 2)
        self.assertEqual(overall["scannerTopRight"], "2/2 (100%)")
        self.assertEqual(overall["cvUploadRight"], "1/1 (100%)")
        self.assertEqual(overall["agreedRight"], "1/1 (100%)")
        self.assertEqual(result["lookAt"], [])
