"""Tests for candidates the scanner did not offer (services/scan_candidates.py).

CollectorVision's upload answer joining the candidates, the reviewer's pick by
set and number, and the two review endpoints. SQLite in memory.
"""

import datetime
import json
import os
import tempfile
import types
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
    from models import Card, ScanJob, ScanJobItem, Set, User
    from services import cv_crop, owned_cards, scan_candidates

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False

# The scanner's picks for the 2026-12-03 Gumshoos (it read "No. 0735" as the number).
WRONG = [
    {"id": "sm1-110_en", "tcg_card_id": "sm1-110", "name": "Gumshoos GX", "set": "Sun & Moon", "number": "110", "lang": "en"},
    {"id": "sm5-113_en", "tcg_card_id": "sm5-113", "name": "Gumshoos", "set": "Ultra Prism", "number": "113", "lang": "en"},
]


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class ScanCandidateTests(unittest.TestCase):
    def setUp(self):
        owned_cards.clear_caches()
        self.temp = tempfile.TemporaryDirectory()
        self.env = patch.dict(os.environ, {"SCAN_UPLOAD_DIR": self.temp.name, "SCAN_STRAIGHTEN": "off"})
        self.env.start()
        self.engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine)()
        self.user = User(username="owner", hashed_password="x", is_active=True)
        self.other = User(username="other", hashed_password="x", is_active=True)
        self.db.add_all([
            self.user, self.other,
            Set(id="sv03_en", tcg_set_id="sv03", name="Obsidian Flames", abbreviation="OBF", printed_total=197, lang="en"),
            Set(id="sm1_en", tcg_set_id="sm1", name="Sun & Moon", lang="en"),
            Card(id="sv03-177_en", tcg_card_id="sv03-177", name="Gumshoos", set_id="sv03", number="177", lang="en",
                 images_small="https://assets.tcgdex.net/en/sv/sv03/177/low.webp"),
            Card(id="sv03-017_en", tcg_card_id="sv03-017", name="Larvesta", set_id="sv03", number="017", lang="en"),
            Card(id="sm1-110_en", tcg_card_id="sm1-110", name="Gumshoos GX", set_id="sm1", number="110", lang="en"),
        ])
        self.db.flush()
        self.job = ScanJob(user_id=self.user.id, status="done", expires_at=datetime.datetime(2099, 1, 1))
        self.db.add(self.job)
        self.db.flush()
        stem = "a" * 32
        folder = Path(self.temp.name) / str(self.job.id)
        folder.mkdir(parents=True)
        (folder / f"{stem}.jpg").write_bytes(b"jpeg")
        (folder / f"{stem}.straighten.json").write_text(json.dumps({"identification": {"id": "509730", "name": "Gumshoos", "score": 0.78}}))
        self.item = ScanJobItem(job_id=self.job.id, user_id=self.user.id, position=0, image_path=f"{self.job.id}/{stem}.jpg",
                                image_stem=stem, byte_size=4, status="done", resolved=False, matches=list(WRONG),
                                recognized={"name": "Gumshoos", "number": "0735/197", "set_code": "STK", "language": "en"})
        self.db.add(self.item)
        self.db.commit()

        app = FastAPI()
        app.include_router(router, prefix="/api/cards")
        app.dependency_overrides[get_db] = lambda: self.db
        app.dependency_overrides[get_current_user] = lambda: self.user
        self.app = app
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.db.close()
        self.engine.dispose()
        self.env.stop()
        self.temp.cleanup()
        owned_cards.clear_caches()

    def record(self, record_id):
        return {"id": record_id, "name": "Gumshoos", "set": "SV03: Obsidian Flames", "number": "177/197", "lang": "en"} if record_id == "509730" else None

    def test_camera_answer_joins_in_second_place(self):
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            self.assertTrue(scan_candidates.add_cv_candidate(self.db, self.item))
        ids = [match["id"] for match in self.item.matches]
        self.assertEqual(ids, ["sm1-110_en", "sv03-177_en", "sm5-113_en"])
        added = self.item.matches[1]
        self.assertEqual((added["_source"], added["set"], added["number"], added["set_abbreviation"]), ("cv", "Obsidian Flames", "177", "OBF"))
        self.assertTrue(added["_camera"])
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            self.assertFalse(scan_candidates.add_cv_candidate(self.db, self.item), "never twice")

    def test_a_listed_camera_card_moves_to_second_place_and_is_marked(self):
        # Job 423 photos 5, 15, 16, 21: the camera's card was the scanner's
        # third or fifth candidate, unmarked, so review could not tell.
        listed = {"id": "sv03-177_en", "name": "Gumshoos", "set": "Obsidian Flames", "number": "177", "lang": "en"}
        self.item.matches = list(WRONG) + [{"id": "x1_en", "name": "Other"}, listed]
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            self.assertTrue(scan_candidates.add_cv_candidate(self.db, self.item))
            self.assertFalse(scan_candidates.add_cv_candidate(self.db, self.item), "never twice")
        ids = [match["id"] for match in self.item.matches]
        self.assertEqual(ids, ["sm1-110_en", "sv03-177_en", "sm5-113_en", "x1_en"])
        moved = self.item.matches[1]
        self.assertTrue(moved["_camera"])
        self.assertNotIn("_source", moved, "still the scanner's own candidate")

    def test_a_camera_card_that_is_the_top_pick_stays_first_and_is_marked(self):
        top = {"id": "sv03-177_en", "name": "Gumshoos", "set": "Obsidian Flames", "number": "177", "lang": "en"}
        self.item.matches = [top] + list(WRONG)
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            self.assertTrue(scan_candidates.add_cv_candidate(self.db, self.item))
        self.assertEqual([m["id"] for m in self.item.matches], ["sv03-177_en", "sm1-110_en", "sm5-113_en"])
        self.assertTrue(self.item.matches[0]["_camera"])

    def test_no_camera_answer_changes_nothing(self):
        for record in (None, {"id": "1", "name": "Nobody", "set": "XX: Nowhere", "number": "1", "lang": "en"}):
            with patch.object(cv_crop, "catalog_record", return_value=record):
                self.assertFalse(scan_candidates.add_cv_candidate(self.db, self.item))
        self.assertEqual([m["id"] for m in self.item.matches], ["sm1-110_en", "sm5-113_en"])

    def test_a_failure_never_raises(self):
        with patch.object(cv_crop, "catalog_record", side_effect=RuntimeError("engine")):
            self.assertFalse(scan_candidates.add_cv_candidate(self.db, self.item))

    def test_backfill_adds_to_unreviewed_scans(self):
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            self.assertEqual(scan_candidates.backfill_cv_candidates(self.db, job_id=self.job.id), 1)
        self.db.refresh(self.item)
        self.assertIn("sv03-177_en", [m["id"] for m in self.item.matches])

    def test_lookup_by_set_and_number_ignores_leading_zeros(self):
        self.assertEqual([c.id for c in scan_candidates.lookup_cards(self.db, "sv03", "177", "en")], ["sv03-177_en"])
        self.assertEqual([c.id for c in scan_candidates.lookup_cards(self.db, "sv03", "17", "en")], ["sv03-017_en"])
        self.assertEqual(scan_candidates.lookup_cards(self.db, "sv03", "999", "en"), [])
        self.assertEqual(scan_candidates.lookup_cards(self.db, "sv03", "177", "ja"), [])

    def url(self, tail):
        return f"/api/cards/recognize/jobs/{self.job.id}/items/{self.item.id}/{tail}"

    def test_review_can_look_up_and_pick_a_card_then_add_it(self):
        found = self.client.get(self.url("lookup"), params={"set_id": "sv03", "number": "0177"})
        self.assertEqual(found.status_code, 200, found.text)
        self.assertEqual([c["id"] for c in found.json()["cards"]], ["sv03-177_en"])
        picked = self.client.post(self.url("candidates"), json={"card_id": "sv03-177_en"})
        self.assertEqual(picked.status_code, 200, picked.text)
        self.assertEqual(picked.json()["matches"][0]["id"], "sv03-177_en")
        self.assertEqual(picked.json()["matches"][0]["_source"], "manual")
        again = self.client.post(self.url("candidates"), json={"card_id": "sv03-177_en"})
        self.assertEqual([m["id"] for m in again.json()["matches"]].count("sv03-177_en"), 1)
        added = self.client.post(self.url("resolve-and-add"), json={
            "confirmed_card_id": "sv03-177", "card_id": "sv03-177", "lang": "en",
        })
        self.assertEqual(added.status_code, 200, added.text)
        self.db.refresh(self.item)
        self.assertEqual(self.item.confirmed_card_id, "sv03-177_en")

    def test_a_pick_must_be_a_catalogue_card_on_an_open_scan_of_the_caller(self):
        self.assertEqual(self.client.post(self.url("candidates"), json={"card_id": "nope_en"}).status_code, 404)
        self.app.dependency_overrides[get_current_user] = lambda: self.other
        self.assertEqual(self.client.post(self.url("candidates"), json={"card_id": "sv03-177_en"}).status_code, 404)
        self.assertEqual(self.client.get(self.url("lookup"), params={"set_id": "sv03", "number": "177"}).status_code, 404)
        self.app.dependency_overrides[get_current_user] = lambda: self.user
        self.item.resolved = True
        self.db.commit()
        self.assertEqual(self.client.post(self.url("candidates"), json={"card_id": "sv03-177_en"}).status_code, 409)


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class AgreementTests(ScanCandidateTests):
    """Phase 2: do the scanner and CollectorVision name the same printing?"""

    RIGHT = {"id": "sv03-177_en", "tcg_card_id": "sv03-177", "name": "Gumshoos", "set": "Obsidian Flames", "number": "177", "lang": "en"}

    def verdict(self, *, confident=True, matches=None, score=None):
        if matches is not None:
            self.item.matches = matches
        if score is not None:
            folder = Path(self.temp.name) / str(self.job.id)
            (folder / f"{'a' * 32}.straighten.json").write_text(json.dumps({"identification": {"id": "509730", "score": score}}))
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            return scan_candidates.agreement_for_item(self.db, self.item, scanner_confident=confident)

    def test_same_printing_and_a_sure_camera_agree(self):
        verdict = self.verdict(matches=[dict(self.RIGHT), WRONG[0]])
        self.assertEqual((verdict["agrees"], verdict["reason"], verdict["cardId"]), (True, "agree", "sv03-177_en"))
        self.assertEqual(verdict["cvScore"], 0.78)

    def test_anything_less_is_not_an_agreement(self):
        self.assertEqual(self.verdict()["reason"], "different-card", "the scanner's top pick is another card")
        self.assertEqual(self.verdict(matches=[dict(self.RIGHT)], score=0.55)["reason"], "camera-unsure")
        self.assertEqual(self.verdict(matches=[dict(self.RIGHT)], score=0.9, confident=False)["reason"], "scanner-unsure",
                         "an unsure scanner without the read number stays unsure")
        reprint = dict(self.RIGHT, id="sv03.5-177_en", tcg_card_id="sv03.5-177", set="Elsewhere", number="0177")
        self.assertEqual(self.verdict(matches=[dict(self.RIGHT), reprint])["reason"], "close-second")
        self.assertEqual(self.verdict(matches=[dict(self.RIGHT, _source="cv")])["reason"], "no-scanner-answer",
                         "the camera's own candidate in first place agrees with nothing")
        self.assertFalse(any(self.verdict(matches=m)["agrees"] for m in ([], None) if m is not None))

    # Punk Helmet, job 423 photo 3: everything matched except the regulation
    # mark, which the model read as "1" for the card's "I".
    PRINTED = dict(RIGHT, set_abbreviation="OBF", printed_total=197, regulation_mark="G")

    def read(self, **changes):
        self.item.recognized = {
            "name": "Gumshoos", "number": "177/197", "number_local": "177", "number_total": "197",
            "set_code": "OBF", "language": "en", "regulation_mark": "1", **changes,
        }

    def test_a_sure_camera_settles_an_unsure_scanner_with_the_read_number(self):
        # Basic Energy, job 414: number and set right, a "165" total read on
        # a card that prints none, and the camera named the card at 0.92.
        self.read(number_total="198")
        verdict = self.verdict(matches=[dict(self.PRINTED), WRONG[0]], score=0.9, confident=False)
        self.assertEqual((verdict["agrees"], verdict["reason"]), (True, "agree-scanner-unsure"))

    def test_an_unsure_scanner_needs_a_camera_from_eighty_five(self):
        self.read(number_total="198")
        verdict = self.verdict(matches=[dict(self.PRINTED), WRONG[0]], score=0.84, confident=False)
        self.assertEqual(verdict["reason"], "scanner-unsure")

    def test_the_number_must_be_confirmed(self):
        self.read(number="", number_local="")
        verdict = self.verdict(matches=[dict(self.PRINTED), WRONG[0]], score=0.9, confident=False)
        self.assertEqual(verdict["reason"], "scanner-unsure")

    def test_the_camera_must_still_agree(self):
        self.read()
        verdict = self.verdict(matches=[dict(self.PRINTED), WRONG[0]], score=0.55, confident=False)
        self.assertEqual(verdict["reason"], "camera-unsure")

    def test_a_same_number_card_from_another_set_size_is_no_close_second(self):
        # Sandile, job 420 photo 20: PFL 064/094 and DEX 64/108.
        self.read(regulation_mark="G")
        printed = dict(self.PRINTED)
        other_set = dict(self.RIGHT, id="sv03.5-177_en", tcg_card_id="sv03.5-177", set="Elsewhere", number="0177", printed_total=108)
        verdict = self.verdict(matches=[printed, other_set], score=0.9)
        self.assertEqual((verdict["agrees"], verdict["reason"]), (True, "agree"))

    def test_a_reprint_with_the_same_set_size_is_still_a_close_second(self):
        self.read(regulation_mark="G")
        reprint = dict(self.RIGHT, id="sv03.5-177_en", tcg_card_id="sv03.5-177", set="Elsewhere", number="0177", printed_total=197)
        self.assertEqual(self.verdict(matches=[dict(self.PRINTED), reprint], score=0.9)["reason"], "close-second")
        unknown = dict(reprint, printed_total=None)
        self.assertEqual(self.verdict(matches=[dict(self.PRINTED), unknown], score=0.9)["reason"], "close-second")

    def test_a_camera_score_from_sixty_counts(self):
        # 2026-12-06: Mimikyu, Fan Rotom and three others matched the scanner's
        # confident card at 0.64-0.69.
        self.assertTrue(self.verdict(matches=[dict(self.RIGHT)], score=0.64)["agrees"])
        self.assertEqual(self.verdict(matches=[dict(self.RIGHT)], score=0.59)["reason"], "camera-unsure")

    def test_no_camera_answer_or_a_failure_is_not_an_agreement(self):
        (Path(self.temp.name) / str(self.job.id) / f"{'a' * 32}.straighten.json").unlink()
        self.assertEqual(self.verdict(matches=[dict(self.RIGHT)])["reason"], "no-camera-answer")
        with patch.object(scan_candidates, "_sidecar_identification", side_effect=RuntimeError("disk")):
            verdict = scan_candidates.agreement_for_item(self.db, self.item, scanner_confident=True)
        self.assertEqual((verdict["agrees"], verdict["reason"]), (False, "error"))

    def test_the_verdict_is_kept_on_the_reading(self):
        self.item.matches = [dict(self.RIGHT)]
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            scan_candidates.record_agreement(self.db, self.item, scanner_confident=True)
        self.db.commit()
        self.db.refresh(self.item)
        self.assertTrue(self.item.recognized["_agreement"]["agrees"])
        self.assertTrue(self.item.recognized["_identity_confident"])
        self.assertEqual(self.item.recognized["name"], "Gumshoos", "the scanner's reading is kept")
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            self.assertEqual(scan_candidates.backfill_agreement(self.db, job_id=self.job.id), 1)


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class ReprintAgreementTests(ScanCandidateTests):
    """The camera names another printing; the scanner's reading names this one.

    The camera answer maps to Gumshoos OBF 177/197. The scanner is confident in
    a same-art Gumshoos from a 50-card set that it read as 010/050.
    """

    REPRINT = {"id": "sv99-010_en", "tcg_card_id": "sv99-010", "name": "Gumshoos", "set": "Elsewhere",
               "number": "010", "lang": "en", "printed_total": 50, "set_abbreviation": "ELS"}

    def setUp(self):
        super().setUp()
        self.db.add_all([
            Set(id="sv99_en", tcg_set_id="sv99", name="Elsewhere", abbreviation="ELS", printed_total=50, lang="en"),
            Card(id="sv99-010_en", tcg_card_id="sv99-010", name="Gumshoos", set_id="sv99", number="010", lang="en"),
        ])
        self.db.commit()
        self.read()

    def read(self, **changes):
        self.item.recognized = {
            "name": "Gumshoos", "number": "010/050", "number_local": "010", "number_total": "050",
            "set_code": "ELS", "language": "en", **changes,
        }

    def verdict(self, *, confident=True, top=None):
        self.item.matches = [dict(top or self.REPRINT), WRONG[0]]
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            return scan_candidates.agreement_for_item(self.db, self.item, scanner_confident=confident)

    def test_the_scanners_printing_agrees(self):
        verdict = self.verdict()
        self.assertEqual((verdict["agrees"], verdict["reason"]), (True, "agree-reprint"))
        self.assertEqual((verdict["cardId"], verdict["cameraCardId"]), ("sv99-010_en", "sv03-177_en"))

    def test_only_a_confident_scanner(self):
        self.assertEqual(self.verdict(confident=False)["reason"], "different-card")

    def test_the_read_total_must_rule_the_cameras_printing_out(self):
        self.read(number_total="197")
        self.assertEqual(self.verdict(top=dict(self.REPRINT, printed_total=197))["reason"], "different-card")

    def test_a_read_set_code_naming_the_cameras_set_refuses(self):
        self.read(set_code="OBF")
        self.assertEqual(self.verdict()["reason"], "different-card")

    def test_a_same_name_sibling_in_the_tops_set_refuses(self):
        # 30th-031 against 30th-032: one misread digit apart.
        self.db.add(Card(id="sv99-011_en", tcg_card_id="sv99-011", name="Gumshoos", set_id="sv99", number="011", lang="en"))
        self.db.commit()
        self.assertEqual(self.verdict()["reason"], "different-card")

    def test_the_same_set_is_never_a_reprint(self):
        same_set = dict(self.REPRINT, id="sv03-010_en", tcg_card_id="sv03-010", printed_total=50)
        self.assertEqual(self.verdict(top=same_set)["reason"], "different-card")


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class ScanLanguageTests(ScanCandidateTests):
    """A camera answer in another language from the scan is never offered.

    English cards and their Japanese releases share artwork, so CollectorVision
    could name the Japanese one on an English Live scan (Hawlucha, job 424).
    """

    RIGHT = AgreementTests.RIGHT

    def setUp(self):
        super().setUp()
        self.japanese = Card(id="SV3-050_ja", tcg_card_id="SV3-050", name="ラッタ", set_id="SV3", number="050", lang="ja")
        self.db.add(self.japanese)
        self.db.commit()
        self.folder = Path(self.temp.name) / str(self.job.id)
        self.stem = "a" * 32

    def session(self, lang):
        (self.folder / f"{self.stem}.geometry.json").write_text(json.dumps({"capture": {"session": {"lang": lang}}}))

    def test_the_session_language_wins_over_the_scanner_reading(self):
        self.assertEqual(scan_candidates.scan_language(self.item), "en", "the scanner's reading without a session")
        self.session("ja")
        self.assertEqual(scan_candidates.scan_language(self.item), "ja")

    GERMAN = {"id": "sv03-177_de", "name": "Gumshoos", "number": "177", "lang": "de"}

    def test_scanner_candidates_in_another_language_are_dropped(self):
        # Punk Helmet, job 423 photo 3: the German Punk-Helm was listed too.
        self.session("en")
        self.item.matches = [dict(self.RIGHT), dict(self.GERMAN), dict(WRONG[0]), {"id": "x", "name": "Unknown"}]
        self.assertEqual(scan_candidates.drop_other_language_candidates(self.item), 1)
        self.assertEqual([m["id"] for m in self.item.matches], ["sv03-177_en", "sm1-110_en", "x"])

    def test_other_language_candidates_stay_without_a_session_language(self):
        self.item.matches = [dict(self.RIGHT), dict(self.GERMAN)]
        self.assertEqual(scan_candidates.drop_other_language_candidates(self.item), 0)
        self.assertEqual(len(self.item.matches), 2)

    def test_they_stay_when_the_scanner_read_another_language(self):
        # The collector may be scanning a German card in an English session.
        self.session("en")
        self.item.recognized = dict(self.item.recognized, language="de")
        self.item.matches = [dict(self.GERMAN), dict(self.RIGHT)]
        self.assertEqual(scan_candidates.drop_other_language_candidates(self.item), 0)

    def test_they_stay_when_nothing_else_would_be_left(self):
        self.session("en")
        self.item.matches = [dict(self.GERMAN)]
        self.assertEqual(scan_candidates.drop_other_language_candidates(self.item), 0)
        self.assertEqual([m["id"] for m in self.item.matches], ["sv03-177_de"])

    def test_a_camera_answer_in_another_language_is_not_offered(self):
        self.session("en")
        with patch.object(scan_candidates, "cv_card_for_item", return_value=self.japanese):
            self.assertFalse(scan_candidates.add_cv_candidate(self.db, self.item))
        self.assertEqual([m["id"] for m in self.item.matches], ["sm1-110_en", "sm5-113_en"])
        # The same answer on a Japanese session is offered as before.
        self.session("ja")
        with patch.object(scan_candidates, "cv_card_for_item", return_value=self.japanese):
            self.assertTrue(scan_candidates.add_cv_candidate(self.db, self.item))
        self.assertEqual(self.item.matches[1]["id"], "SV3-050_ja")

    def test_a_camera_answer_in_another_language_is_not_an_agreement(self):
        self.session("en")
        self.item.matches = [dict(self.RIGHT)]
        with patch.object(scan_candidates, "cv_card_for_item", return_value=self.japanese):
            verdict = scan_candidates.agreement_for_item(self.db, self.item, scanner_confident=True)
        self.assertEqual((verdict["agrees"], verdict["reason"]), (False, "camera-other-language"))

    def _jpeg(self):
        from PIL import Image
        import io
        buffer = io.BytesIO()
        Image.new("RGB", (63, 88), "#888").save(buffer, format="JPEG")
        (self.folder / f"{self.stem}.jpg").write_bytes(buffer.getvalue())

    def test_reidentify_redoes_an_answer_in_another_language(self):
        self._jpeg()
        self.session("en")
        (self.folder / f"{self.stem}.straighten.json").write_text(json.dumps(
            {"identification": {"id": "999", "name": "Gumshoos", "score": 0.81, "detection": "auto", "turnedCw": 0}}))
        self.item.matches = [dict(self.RIGHT), {"id": "SV3-050_ja", "name": "ラッタ", "lang": "ja", "_source": "cv"}]
        self.item.recognized = dict(self.item.recognized, _identity_confident=True)
        records = {"999": {"id": "999", "name": "Gumshoos", "set": "SV3", "number": "050", "lang": "ja"}}
        fresh = types.SimpleNamespace(identification=cv_crop.CvIdentification(id="509730", name="Gumshoos", score=0.88))
        with patch.object(cv_crop, "catalog_record", side_effect=lambda rid: records.get(rid) or self.record(rid)), \
                patch.object(cv_crop, "propose_with_collectorvision", return_value=fresh) as propose:
            outcome = scan_candidates.reidentify_in_scan_language(self.db, self.item)

        self.assertEqual(outcome, "reidentified")
        self.assertEqual(propose.call_args.kwargs["languages"], ["en"])
        manifest = json.loads((self.folder / f"{self.stem}.straighten.json").read_text())
        self.assertEqual((manifest["identification"]["id"], manifest["identification"]["score"]), ("509730", 0.88))
        self.assertEqual(manifest["identification"]["languages"], ["en"])
        self.assertEqual(manifest["identification"]["detection"], "auto", "the crop's own fields are kept")
        self.assertEqual(manifest["previousIdentification"]["id"], "999")
        self.assertNotIn("SV3-050_ja", [m["id"] for m in self.item.matches], "the old camera candidate is gone")
        self.assertTrue(self.item.recognized["_agreement"]["agrees"], self.item.recognized["_agreement"])

    def test_reidentify_leaves_an_answer_in_the_right_language(self):
        self.session("en")
        with patch.object(cv_crop, "catalog_record", side_effect=self.record), \
                patch.object(cv_crop, "propose_with_collectorvision") as propose:
            self.assertEqual(scan_candidates.reidentify_in_scan_language(self.db, self.item), "same-language")
        propose.assert_not_called()

    def test_reidentify_needs_a_session_language(self):
        with patch.object(cv_crop, "propose_with_collectorvision") as propose:
            self.assertEqual(scan_candidates.reidentify_in_scan_language(self.db, self.item), "no-session-language")
        propose.assert_not_called()


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class SetHintTests(ScanCandidateTests):
    """Live scan's set hint: the hinted set's card leads the candidates."""

    def test_no_hint_changes_nothing(self):
        self.assertFalse(scan_candidates.apply_set_hint(self.db, self.item))
        self.assertEqual([m["id"] for m in self.item.matches], ["sm1-110_en", "sm5-113_en"])

    def test_a_candidate_from_the_set_moves_first(self):
        self.item.capture_defaults = {"setId": "sm1"}
        self.item.matches = [WRONG[1], WRONG[0]]
        self.assertTrue(scan_candidates.apply_set_hint(self.db, self.item))
        self.assertEqual(self.item.matches[0]["id"], "sm1-110_en")

    def test_the_card_is_looked_up_by_the_number_read_when_not_offered(self):
        self.item.capture_defaults = {"setId": "sv03"}
        self.item.recognized = {"name": "Gumshoos", "number": "177/197", "language": "en"}
        self.assertTrue(scan_candidates.apply_set_hint(self.db, self.item))
        self.assertEqual((self.item.matches[0]["id"], self.item.matches[0]["_source"]), ("sv03-177_en", "set"))
        self.assertFalse(scan_candidates.apply_set_hint(self.db, self.item), "never twice")

    def test_no_card_with_that_number_changes_nothing(self):
        self.item.capture_defaults = {"setId": "sv03"}
        self.item.recognized = {"name": "Gumshoos", "number": "0735/197", "language": "en"}
        self.assertFalse(scan_candidates.apply_set_hint(self.db, self.item))
        self.assertEqual([m["id"] for m in self.item.matches], ["sm1-110_en", "sm5-113_en"])

    def test_a_looked_up_card_can_agree_with_the_camera(self):
        self.item.capture_defaults = {"setId": "sv03"}
        self.item.recognized = {"name": "Gumshoos", "number": "177/197", "language": "en"}
        scan_candidates.apply_set_hint(self.db, self.item)
        with patch.object(cv_crop, "catalog_record", side_effect=self.record):
            verdict = scan_candidates.agreement_for_item(self.db, self.item, scanner_confident=True)
        self.assertEqual((verdict["agrees"], verdict["cardId"]), (True, "sv03-177_en"))


if __name__ == "__main__":
    unittest.main()
