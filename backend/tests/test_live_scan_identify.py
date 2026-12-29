"""Tests for live identification in Live scan.

Two halves: ``cv_crop.identify_with_collectorvision`` (which half turn wins,
what a match carries, that it never raises) and the ``/identify`` route (gated,
bounded, nothing stored, one at a time, and the states the page acts on).
"""

import io
import os
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    import numpy as np
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from PIL import Image

    from api import live_scan
    from api.auth import get_current_user
    from services import cv_crop

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


def _jpeg(size=(240, 320), colour=(120, 120, 120)):
    buffer = io.BytesIO()
    Image.new("RGB", size, colour).save(buffer, "JPEG")
    return buffer.getvalue()


class _Detection:
    def __init__(self, square):
        self.square = square
        self.card_present = True
        # A real, axis-aligned quad so the detection chain accepts it.
        self.corners = np.asarray([[0.2, 0.2], [0.8, 0.2], [0.8, 0.8], [0.2, 0.8]], dtype=np.float32)

    def dewarp(self, frame):
        return self.square


class _Detector:
    def __init__(self, detection):
        self.detection = detection

    def detect(self, frame):
        return self.detection


class _Embedder:
    """Upright squares are red on top, turned ones blue on top."""

    def embed(self, image):
        red, _green, blue = image.getpixel((1, 1))
        return np.asarray([1.0 if red > blue else 2.0], dtype=np.float32)


class _Catalog:
    """Records whose score follows the embedding; ``turned_better`` flips it."""

    def __init__(self, turned_better=True):
        self.turned_better = turned_better

    def search_records(self, embedding, top_k=1):
        turned = float(embedding[0]) == 2.0
        best = 0.9 if turned == self.turned_better else 0.6
        tag = "turned" if turned else "upright"
        return [
            {
                "id": f"{tag}-{i}",
                "name": f"Card {tag} {i}",
                "score": best - 0.1 * i,
                "metadata": {"set": "ME02: Phantasmal Flames", "collector_number": f"0{i}/094"},
            }
            for i in range(top_k)
        ]


def _engine(turned_better=True, detection=True):
    square = Image.new("RGB", (448, 448), (0, 0, 255))
    square.paste((255, 0, 0), (0, 0, 448, 224))  # red top: upright
    detector = _Detector(_Detection(square) if detection else types.SimpleNamespace(card_present=False, corners=None))
    return cv_crop._Engine(
        detector=detector,
        embedder=_Embedder(),
        catalog=_Catalog(turned_better),
        rotate_180=lambda image: image.transpose(Image.Transpose.ROTATE_180),
        catalog_key="milo1/tcgplayer/pokemon",
        catalog_version=75,
    )


@unittest.skipUnless(DEPS_AVAILABLE, "Live scan dependencies are not installed")
class IdentifyFunctionTests(unittest.TestCase):
    def _identify(self, engine, top_k=3):
        with patch.object(cv_crop, "_load_engine", return_value=engine), patch.object(
            cv_crop, "_to_bgr", side_effect=lambda frame: frame
        ):
            return cv_crop.identify_with_collectorvision(Image.new("RGB", (300, 400)), top_k=top_k)

    def test_both_catalogues_also_answer_separately_by_language(self):
        engine = _engine(turned_better=True)
        engine.catalogs = {"pokemon": _Catalog(True), "pokemon-japan": _Catalog(True)}
        result = self._identify(engine)
        self.assertEqual(sorted(result.by_language), ["en", "ja"])
        self.assertEqual([m.lang for m in result.by_language["ja"]], ["ja"] * 3)
        self.assertEqual(result.by_language["en"][0].id, "turned-0", "the chosen half turn's search")
        with patch.object(cv_crop, "_load_engine", return_value=engine), patch.object(
            cv_crop, "_to_bgr", side_effect=lambda frame: frame
        ):
            asked = cv_crop.identify_with_collectorvision(Image.new("RGB", (300, 400)), languages=["en"])
        self.assertIsNone(asked.by_language, "a language asked for needs no split")

    def test_one_catalogue_has_no_split(self):
        self.assertIsNone(self._identify(_engine()).by_language)

    def test_the_stronger_half_turn_wins(self):
        turned = self._identify(_engine(turned_better=True))
        self.assertEqual(turned.turned_cw, 180)
        self.assertEqual(turned.matches[0].id, "turned-0")
        upright = self._identify(_engine(turned_better=False))
        self.assertEqual(upright.turned_cw, 0)
        self.assertEqual(upright.matches[0].id, "upright-0")

    def test_matches_carry_set_and_printed_number_best_first(self):
        result = self._identify(_engine(), top_k=3)
        self.assertEqual(len(result.matches), 3)
        first = result.matches[0].as_dict()
        self.assertEqual(first["set"], "ME02: Phantasmal Flames")
        self.assertEqual(first["number"], "00/094")
        scores = [m.score for m in result.matches]
        self.assertEqual(scores, sorted(scores, reverse=True))

    def test_no_card_is_none(self):
        self.assertIsNone(self._identify(_engine(detection=False)))

    def test_no_engine_is_none(self):
        self.assertIsNone(self._identify(None))

    def test_an_embedder_error_is_none_not_an_exception(self):
        engine = _engine()
        engine.embedder.embed = lambda image: (_ for _ in ()).throw(RuntimeError("boom"))
        with self.assertLogs("services.cv_crop", level="WARNING"):
            self.assertIsNone(self._identify(engine))

    def test_non_finite_scores_are_dropped(self):
        self.assertIsNone(cv_crop._match({"score": float("nan")}).score)
        self.assertIsNone(cv_crop._match("not a record").id)


@unittest.skipUnless(DEPS_AVAILABLE, "Live scan dependencies are not installed")
class IdentifyRouteTests(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        app = FastAPI()
        app.include_router(live_scan.router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: types.SimpleNamespace(id=7)
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.temp_dir.cleanup()

    def _enabled(self):
        return patch.dict(os.environ, {"LIVE_SCAN_ENABLED": "true", "LIVE_SCAN_DIR": self.temp_dir.name})

    def _post(self, data=None, content_type="image/jpeg"):
        return self.client.post(
            "/api/live-scan/identify",
            content=_jpeg() if data is None else data,
            headers={"Content-Type": content_type},
        )

    def _with_engine(self, engine):
        return patch.object(cv_crop, "_load_engine", return_value=engine), patch.object(
            cv_crop, "_to_bgr", side_effect=lambda frame: frame
        )

    def test_disabled_instance_answers_404(self):
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": ""}):
            self.assertEqual(self._post().status_code, 404)

    def test_status_is_hidden_on_a_disabled_instance(self):
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": ""}):
            self.assertEqual(self.client.get("/api/live-scan/status").status_code, 404)

    def test_status_offers_live_scan_and_the_languages_it_can_name(self):
        from services import cv_catalog

        cases = [
            # installed, synced languages, cached catalogues -> named languages
            (True, ["en", "ja"], ["pokemon", "pokemon-japan"], ["en", "ja"]),
            (True, ["en", "de"], ["pokemon", "pokemon-japan"], ["en"]),
            (True, ["en", "ja"], ["pokemon"], ["en"]),
            (True, ["de"], ["pokemon"], []),
            (False, ["en"], ["pokemon"], []),
        ]
        for installed, synced, cached, named in cases:
            with self._enabled(), patch.object(
                live_scan, "_identity_installed", return_value=installed
            ), patch.object(cv_catalog, "configured_languages", return_value=synced), patch.object(
                cv_catalog, "installed_games", return_value=cached
            ), patch.object(cv_crop, "_engine", None), patch.object(cv_crop, "_load_engine") as load:
                response = self.client.get("/api/live-scan/status")
            self.assertEqual(response.status_code, 200, response.text)
            body = response.json()
            self.assertEqual(body["live_scan"], True)
            self.assertEqual(body["identity_languages"], named, (synced, cached))
            self.assertEqual(body["identity"], bool(named))
            self.assertEqual(response.headers.get("cache-control"), "no-store")
            load.assert_not_called()

    def _preview(self, proposal, content_type="image/jpeg"):
        with self._enabled(), patch.object(cv_crop, "_load_engine", return_value=object()), patch.object(
            cv_crop, "propose_with_collectorvision", return_value=proposal
        ):
            return self.client.post(
                "/api/live-scan/preview-crop", content=_jpeg(), headers={"Content-Type": content_type}
            )

    def test_preview_crop_returns_the_corrected_card(self):
        crop = Image.new("RGB", (630, 880), (10, 200, 10))
        proposal = types.SimpleNamespace(image=crop, turned_cw=180)
        response = self._preview(proposal)
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["content-type"], "image/jpeg")
        self.assertEqual(response.headers["x-crop-source"], "collectorvision")
        self.assertEqual(response.headers["x-crop-turned"], "180")
        self.assertEqual(response.headers["cache-control"], "no-store")
        thumb = Image.open(io.BytesIO(response.content))
        self.assertEqual(max(thumb.size), live_scan.PREVIEW_CROP_LONG_EDGE)
        self.assertEqual(os.listdir(self.temp_dir.name), [], "nothing is stored")

    def test_preview_crop_without_a_card_is_204(self):
        self.assertEqual(self._preview(None).status_code, 204)

    def test_preview_crop_refuses_a_non_image_and_hides_when_disabled(self):
        self.assertEqual(self._preview(None, content_type="text/plain").status_code, 415)
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": ""}):
            response = self.client.post("/api/live-scan/preview-crop", content=_jpeg(), headers={"Content-Type": "image/jpeg"})
        self.assertEqual(response.status_code, 404)

    def test_identify_searches_only_the_session_language(self):
        load, bgr = self._with_engine(_engine())
        seen = []
        real = cv_crop.identify_with_collectorvision

        def spy(image, top_k=cv_crop.IDENTIFY_TOP_K, languages=None):
            seen.append(languages)
            return real(image, top_k, languages)

        with self._enabled(), load, bgr, patch.object(cv_crop, "identify_with_collectorvision", side_effect=spy):
            for query in ("?lang=ja", "?lang=mixed", ""):
                self.client.post(
                    f"/api/live-scan/identify{query}", content=_jpeg(), headers={"Content-Type": "image/jpeg"}
                )
        self.assertEqual(seen, [["ja"], None, None])

    def test_identified_card_is_returned_and_nothing_is_stored(self):
        load, bgr = self._with_engine(_engine())
        with self._enabled(), load, bgr:
            response = self._post()
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["status"], "ok")
        self.assertEqual(body["matches"][0]["id"], "turned-0")
        self.assertEqual(body["turned"], 180)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(list(Path(self.temp_dir.name).rglob("*")), [])

    def test_no_card_and_no_engine_are_distinct_states(self):
        load, bgr = self._with_engine(_engine(detection=False))
        with self._enabled(), load, bgr:
            self.assertEqual(self._post().json()["status"], "no-card")
        load, bgr = self._with_engine(None)
        with self._enabled(), load, bgr:
            self.assertEqual(self._post().json()["status"], "unavailable")

    def test_only_images_are_accepted(self):
        with self._enabled():
            self.assertEqual(self._post(b"x", "text/plain").status_code, 415)
            self.assertEqual(self._post(b"not an image").status_code, 422)
            self.assertEqual(self._post(b"").status_code, 400)

    def test_oversized_bodies_and_images_are_refused(self):
        with self._enabled():
            too_big = b"\xff" * (live_scan.MAX_IDENTIFY_BYTES + 1)
            self.assertEqual(self._post(too_big).status_code, 413)
            with patch.object(live_scan, "MAX_IDENTIFY_PIXELS", 100):
                self.assertEqual(self._post().status_code, 413)

    def test_a_large_crop_is_downscaled_before_identification(self):
        seen = {}

        def fake_identify(image, top_k=3):
            seen["size"] = image.size
            return None

        load, bgr = self._with_engine(_engine())
        with self._enabled(), load, bgr, patch.object(cv_crop, "identify_with_collectorvision", side_effect=fake_identify):
            self._post(_jpeg(size=(1500, 2000)))
        self.assertEqual(max(seen["size"]), live_scan.IDENTIFY_MAX_EDGE)

    def test_a_second_request_while_one_runs_is_refused_not_queued(self):
        acquired = live_scan._busy.acquire()
        self.assertTrue(acquired)
        try:
            with self._enabled():
                response = self._post()
        finally:
            live_scan._busy.release()
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.headers.get("retry-after"), "1")

    # ── optional card mapping for duplicate levels (cards=1) ─────────────
    def _sessions(self):
        closed = []
        created = []

        class Session:
            def close(self):
                closed.append(self)

        def factory():
            session = Session()
            created.append(session)
            return session

        return factory, created, closed

    def test_without_the_flag_matches_have_no_card_and_no_mapping_runs(self):
        load, bgr = self._with_engine(_engine())
        with self._enabled(), load, bgr, \
                patch.object(live_scan, "SessionLocal", side_effect=AssertionError("no session")), \
                patch.object(live_scan.owned_cards, "map_match", side_effect=AssertionError("no mapping")):
            response = self._post()
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertTrue(body["matches"])
        for match in body["matches"]:
            self.assertNotIn("card", match)

    def test_the_flag_adds_the_mapped_card_for_the_matches_the_page_names(self):
        load, bgr = self._with_engine(_engine())
        factory, created, closed = self._sessions()
        order = []
        gate_free = []
        mapped = []

        def fake_match(db, match):
            mapped.append((db, match["id"]))
            acquired = live_scan._busy.acquire(blocking=False)
            gate_free.append(acquired)
            if acquired:
                live_scan._busy.release()
            if match["id"] != "turned-0":
                return None
            return types.SimpleNamespace(
                id="sv03-137_en", playable_fingerprint="fp-inkay", dex_ids=[686],
            )

        with self._enabled(), load, bgr, \
                patch("api.live_scan.SessionLocal", side_effect=lambda: (order.append("open"), factory())[1]), \
                patch.object(live_scan.owned_cards, "map_match", side_effect=fake_match):
            response = self.client.post(
                "/api/live-scan/identify?cards=1", content=_jpeg(), headers={"Content-Type": "image/jpeg"},
            )
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["matches"][0]["card"], {
            "id": "sv03-137_en", "playable_fingerprint": "fp-inkay", "dex_ids": [686],
        })
        self.assertNotIn("card", body["matches"][1])
        self.assertNotIn("card", body["matches"][2])
        # Only the two matches naming uses are mapped.
        self.assertEqual([mid for _db, mid in mapped], ["turned-0", "turned-1"])
        self.assertEqual(gate_free, [True, True])
        self.assertEqual(len(created), 1)
        self.assertEqual(closed, created)
        self.assertEqual(order, ["open"])

    def test_the_flag_maps_each_language_list_too(self):
        engine = _engine()
        engine.catalogs = {"pokemon": _Catalog(True), "pokemon-japan": _Catalog(True)}
        load, bgr = self._with_engine(engine)
        factory, created, closed = self._sessions()

        def fake_match(db, match):
            if match["id"] != "turned-0":
                return None
            return types.SimpleNamespace(
                id="sv03-137_en", playable_fingerprint="fp-inkay", dex_ids=[686],
            )

        with self._enabled(), load, bgr, \
                patch.object(live_scan, "SessionLocal", factory), \
                patch.object(live_scan.owned_cards, "map_match", side_effect=fake_match):
            response = self.client.post(
                "/api/live-scan/identify?cards=1", content=_jpeg(), headers={"Content-Type": "image/jpeg"},
            )
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["matches"][0]["card"]["id"], "sv03-137_en")
        self.assertEqual(body["byLanguage"]["en"][0]["card"]["id"], "sv03-137_en")
        self.assertEqual(body["byLanguage"]["ja"][0]["card"]["id"], "sv03-137_en")
        self.assertNotIn("card", body["byLanguage"]["en"][1])
        self.assertEqual(len(created), 1)
        self.assertEqual(closed, created)

    def test_an_unmapped_match_simply_has_no_card(self):
        load, bgr = self._with_engine(_engine())
        factory, created, closed = self._sessions()
        with self._enabled(), load, bgr, \
                patch.object(live_scan, "SessionLocal", factory), \
                patch.object(live_scan.owned_cards, "map_match", return_value=None):
            response = self.client.post(
                "/api/live-scan/identify?cards=1", content=_jpeg(), headers={"Content-Type": "image/jpeg"},
            )
        self.assertEqual(response.status_code, 200, response.text)
        for match in response.json()["matches"]:
            self.assertNotIn("card", match)
        self.assertEqual(closed, created)

    def test_a_mapping_error_never_fails_identification_and_closes_the_session(self):
        load, bgr = self._with_engine(_engine())
        factory, created, closed = self._sessions()
        with self._enabled(), load, bgr, \
                patch.object(live_scan, "SessionLocal", factory), \
                patch.object(live_scan.owned_cards, "map_match", side_effect=RuntimeError("private detail")):
            with self.assertLogs("api.live_scan", level="WARNING") as logs:
                response = self.client.post(
                    "/api/live-scan/identify?cards=1", content=_jpeg(), headers={"Content-Type": "image/jpeg"},
                )
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertTrue(body["matches"])
        for match in body["matches"]:
            self.assertNotIn("card", match)
        self.assertEqual(closed, created)
        output = "\n".join(logs.output)
        self.assertIn("RuntimeError", output)
        self.assertNotIn("private detail", output)

    def test_mapping_runs_only_after_identification(self):
        load, bgr = self._with_engine(_engine())
        order = []
        real_identify = cv_crop.identify_with_collectorvision

        def identify_spy(*args, **kwargs):
            order.append("identify")
            return real_identify(*args, **kwargs)

        class Session:
            def close(self):
                order.append("close")

        def fake_match(db, match):
            order.append("map")
            return None

        with self._enabled(), load, bgr, \
                patch.object(cv_crop, "identify_with_collectorvision", side_effect=identify_spy), \
                patch.object(live_scan, "SessionLocal", side_effect=lambda: (order.append("open"), Session())[1]), \
                patch.object(live_scan.owned_cards, "map_match", side_effect=fake_match):
            response = self.client.post(
                "/api/live-scan/identify?cards=1", content=_jpeg(), headers={"Content-Type": "image/jpeg"},
            )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(order[:2], ["identify", "open"])
        self.assertEqual(order[-1], "close")
        self.assertIn("map", order)


if __name__ == "__main__":
    unittest.main()
