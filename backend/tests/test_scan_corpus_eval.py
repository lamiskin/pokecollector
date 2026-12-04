"""Tests for the corpus evaluation CLI (scripts/scan_corpus_eval.py).

A small hand-written corpus (label.json and straighten.json per entry) is read
against an in-memory catalogue. Each entry is built to exercise one rule of the
evaluation: right and wrong answers, agreement with CollectorVision, the
"worth a look" list, breakdowns, the user filter and the command line.
Temporary directories and SQLite in memory only.
"""

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from database import Base
    from models import Card, Set
    from scripts import scan_corpus_eval
    from services import cv_crop, owned_cards

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False

# The CollectorVision record each catalogue id stands for.
CV_RECORDS = {
    "1": {"id": "1", "name": "Inkay", "set": "SV03: Obsidian Flames", "number": "137/197", "lang": "en"},
    "2": {"id": "2", "name": "Pidgey", "set": "SV03: Obsidian Flames", "number": "138/197", "lang": "en"},
}


def _match(card_id, name, number):
    return {"id": card_id, "name": name, "set": "Obsidian Flames", "number": number, "lang": "en"}


INKAY = _match("sv03-137_en", "Inkay", "137")
PIDGEY = _match("sv03-138_en", "Pidgey", "138")


def _entry(root, user, item, label, straighten=None):
    folder = root / f"u{user}" / str(item)
    folder.mkdir(parents=True, exist_ok=True)
    (folder / "label.json").write_text(json.dumps({"item": item, **label}))
    if straighten is not None:
        (folder / "straighten.json").write_text(json.dumps(straighten))


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class CorpusEvaluationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name) / "corpus"
        self.engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine)()
        self.db.add_all([
            Set(id="sv03_en", tcg_set_id="sv03", name="Obsidian Flames", lang="en"),
            Card(id="sv03-137_en", tcg_card_id="sv03-137", name="Inkay", set_id="sv03", number="137", lang="en"),
            Card(id="sv03-138_en", tcg_card_id="sv03-138", name="Pidgey", set_id="sv03", number="138", lang="en"),
        ])
        self.db.commit()
        self.patches = [
            patch.object(cv_crop, "catalog_record", side_effect=CV_RECORDS.get),
            patch("database.SessionLocal", return_value=self.db),
            patch.object(self.db, "close"),
        ]
        for p in self.patches:
            p.start()
        owned_cards._mapping_cache.clear()
        self.build_corpus()

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        self.db.rollback()
        self.db.close()
        self.engine.dispose()
        self.temp.cleanup()

    def build_corpus(self):
        root = self.root
        # E1: live, phone; scanner and CollectorVision agree, and are right.
        _entry(root, 7, 10, {
            "outcome": "confirmed", "confirmed": {"id": "sv03-137_en", "name": "Inkay", "lang": "en"},
            "review": {"candidateSource": "scanner"},
            "scanner": {"matches": [INKAY], "recognized": {"_agreement": {"agrees": True}}},
            "capture": {"session": {"mode": "live"}, "device": {"phone": True},
                        "identity": dict(INKAY, score=0.93)},
            "system": {"scanner": {"used": {"provider": "openai", "model": "qwen3-vl"}}},
        }, straighten={"identification": {"id": "1", "score": 0.9}})
        # E2: lab, desktop; the pair agrees on Inkay but the reviewer confirmed Pidgey.
        _entry(root, 7, 11, {
            "outcome": "confirmed", "confirmed": {"id": "sv03-138_en", "name": "Pidgey", "lang": "en"},
            "review": {"candidateSource": "cv"},
            "scanner": {"matches": [INKAY], "recognized": {"_agreement": {"agrees": True}}},
            "capture": {"session": {"mode": "lab"}, "device": {"phone": False}},
        }, straighten={"identification": {"id": "1", "score": 0.8}})
        # E3: live, device unknown; the scanner never offered the confirmed card.
        _entry(root, 7, 12, {
            "outcome": "confirmed", "confirmed": {"id": "sv03-138_en", "name": "Pidgey", "lang": "en"},
            "review": {"candidateSource": "camera"},
            "scanner": {"matches": [INKAY]},
            "capture": {"session": {"mode": "live"}},
        })
        # E4: dismissed with a reason; never labelled.
        _entry(root, 7, 13, {"outcome": "dismissed", "dismissReason": "bad_photo", "confirmed": None,
                             "scanner": {"matches": [INKAY]}})
        # E5: a custom card kept for its photo; not offered by the scanner, but not a scanner miss.
        _entry(root, 7, 14, {
            "outcome": "confirmed", "confirmed": {"id": "custom-1_en", "name": "Promo", "lang": "en"},
            "review": {"candidateSource": "custom"},
            "scanner": {"matches": [INKAY]},
            "capture": {"session": {"mode": "live"}},
        })
        # E6: another user's confirmed scan; only counted without --user.
        _entry(root, 8, 20, {
            "outcome": "confirmed", "confirmed": {"id": "sv03-137_en", "name": "Inkay", "lang": "en"},
            "review": {"candidateSource": "scanner"},
            "scanner": {"matches": [INKAY]},
            "capture": {"session": {"mode": "live"}, "device": {"phone": True}},
        })

    def evaluate(self, **kwargs):
        return scan_corpus_eval.evaluate(self.root, **kwargs)

    def test_counts_every_entry_and_only_confirmed_ones_are_labelled(self):
        result = self.evaluate()
        self.assertEqual(result["entries"], 6)
        self.assertEqual(result["outcomes"], {"confirmed": 5, "dismissed": 1})
        self.assertEqual(result["dismissReasons"], {"bad_photo": 1})
        self.assertEqual(result["overall"]["labelled"], 5)

    def test_the_user_filter_keeps_one_users_entries(self):
        result = self.evaluate(user=7)
        self.assertEqual(result["entries"], 5)
        self.assertEqual(result["overall"]["labelled"], 4)
        self.assertTrue(all(row["item"] != 20 for row in result["rows"]))

    def test_scanner_right_answers_and_offered_truth(self):
        overall = self.evaluate(user=7)["overall"]
        self.assertEqual(overall["scannerTopRight"], "1/4 (25%)")
        self.assertEqual(overall["truthOffered"], "1/4 (25%)")
        self.assertEqual(overall["truthSource"], {"scanner": 1, "cv": 1, "camera": 1, "custom": 1})

    def test_collectorvision_and_agreement(self):
        overall = self.evaluate(user=7)["overall"]
        self.assertEqual(overall["cvUploadRight"], "1/2 (50%)", "two straightened uploads, one named the truth")
        self.assertEqual(overall["cvLiveRight"], "1/1 (100%)", "only E1's capture identity was asked")
        self.assertEqual(overall["agreed"], "2/4 (50%)")
        self.assertEqual(overall["agreedRight"], "1/2 (50%)")

    def test_agreement_is_banded_by_collectorvision_score(self):
        by_score = self.evaluate(user=7)["overall"]["agreedRightByScore"]
        self.assertEqual(by_score, {"0.75–0.85": "0/1 (0%)", "≥0.85": "1/1 (100%)"})

    def test_the_stored_auto_approval_verdict_is_scored(self):
        overall = self.evaluate(user=7)["overall"]
        self.assertEqual(overall["autoApproved"], "2/2 (100%)", "entries without a verdict are not counted")
        self.assertEqual(overall["autoApprovedRight"], "1/2 (50%)")

    def test_breakdowns_split_by_mode_device_language_and_model(self):
        by = self.evaluate(user=7)["by"]
        self.assertEqual(by["mode"]["live"]["labelled"], 3)
        self.assertEqual(by["mode"]["live"]["scannerTopRight"], "1/3 (33%)")
        self.assertEqual(by["mode"]["lab"]["scannerTopRight"], "0/1 (0%)")
        self.assertEqual(by["device"]["phone"]["labelled"], 1)
        self.assertEqual(by["device"]["desktop"]["labelled"], 1)
        self.assertEqual(by["device"]["unknown"]["labelled"], 2)
        self.assertEqual(by["lang"]["en"]["labelled"], 4)
        self.assertEqual(by["model"]["openai/qwen3-vl"]["scannerTopRight"], "1/1 (100%)")
        self.assertEqual(by["model"]["unknown"]["labelled"], 3)

    def test_the_worth_a_look_list_names_review_slips_and_scanner_misses_only(self):
        look = self.evaluate(user=7)["lookAt"]
        reasons = sorted((row["item"], row["why"]) for row in look)
        self.assertEqual(reasons, [
            (11, "agreed, confirmed as another card (review slip?)"),
            (11, "confirmed card was not offered by the scanner"),
            (12, "confirmed card was not offered by the scanner"),
        ])
        self.assertNotIn(14, {row["item"] for row in look}, "a custom card is not a scanner miss")

    def test_the_command_line_prints_a_summary_and_writes_the_json(self):
        json_out = Path(self.temp.name) / "result.json"
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = scan_corpus_eval.main(["--root", str(self.root), "--user", "7", "--json", str(json_out)])
        self.assertEqual(code, 0)
        text = out.getvalue()
        self.assertIn("Scan corpus: 5 entries", text)
        self.assertIn("dismissed because: {'bad_photo': 1}", text)
        self.assertIn("worth a look:", text)
        written = json.loads(json_out.read_text())
        self.assertEqual(written["overall"]["labelled"], 4)

    def test_a_missing_corpus_is_reported_not_evaluated(self):
        err = io.StringIO()
        with contextlib.redirect_stderr(err):
            code = scan_corpus_eval.main(["--root", str(Path(self.temp.name) / "nowhere")])
        self.assertEqual(code, 1)
        self.assertIn("No scan corpus", err.getvalue())

    def test_rates_read_as_zero_of_zero_when_nothing_is_counted(self):
        self.assertEqual(scan_corpus_eval._rate(0, 0), "0/0")
        self.assertEqual(scan_corpus_eval._rate(1, 3), "1/3 (33%)")

    def test_an_empty_corpus_gives_empty_rates_not_a_crash(self):
        empty = Path(self.temp.name) / "empty"
        empty.mkdir()
        result = scan_corpus_eval.evaluate(empty)
        self.assertEqual(result["entries"], 0)
        self.assertEqual(result["overall"]["scannerTopRight"], "0/0")
        self.assertEqual(result["lookAt"], [])


if __name__ == "__main__":
    unittest.main()
