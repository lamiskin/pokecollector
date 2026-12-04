"""Tests for CollectorVision catalogue choice, seeding, updates and the swap.

``services/cv_catalog.py`` decides which catalogues follow the synced card
languages, seeds an empty cache from the image, and updates them from the feed;
``cv_crop`` searches several catalogues at once and swaps to updated ones; the
scheduler records each run. Nothing here touches the network or a database.
"""

import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    import numpy as np

    from services import cv_catalog, cv_crop

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


class _Catalog:
    """Fixed records whose score is ``base - 0.1 * i``."""

    def __init__(self, name, base, version=1, model="milo1:emb@sha256:abc"):
        self.name, self.base, self.version, self.embedding_model = name, base, version, model
        self.catalog_key = f"milo1/tcgplayer/{name}"

    def search_records(self, embedding, top_k=1):
        return [
            {"id": f"{self.name}-{i}", "name": f"{self.name} {i}", "score": self.base - 0.1 * i,
             "metadata": {"set": self.name, "collector_number": f"{i}"}}
            for i in range(top_k)
        ]


@unittest.skipUnless(DEPS_AVAILABLE, "CollectorVision test dependencies are not installed")
class CatalogueChoiceTests(unittest.TestCase):
    def test_languages_pick_catalogues_in_a_stable_order(self):
        self.assertEqual(cv_catalog.games_for_languages(["ja", "en", "de"]), ["pokemon", "pokemon-japan"])
        self.assertEqual(cv_catalog.games_for_languages(["de", "fr"]), [])
        self.assertEqual(cv_catalog.games_to_load(["ja"]), ["pokemon-japan"])

    def test_without_a_catalogue_language_english_still_loads_for_proposals(self):
        self.assertEqual(cv_catalog.games_to_load(["de"]), ["pokemon"])
        # ... but German is not reported as nameable.
        self.assertEqual(cv_catalog.identity_languages(["pokemon"], ["de"]), [])

    def test_only_synced_languages_with_a_loaded_catalogue_are_nameable(self):
        self.assertEqual(cv_catalog.identity_languages(["pokemon", "pokemon-japan"], ["en", "ja"]), ["en", "ja"])
        self.assertEqual(cv_catalog.identity_languages(["pokemon"], ["en", "ja"]), ["en"])
        self.assertEqual(cv_catalog.identity_languages(["pokemon", "pokemon-japan"], ["ja"]), ["ja"])

    def test_unreadable_languages_mean_english(self):
        with patch("database.SessionLocal", side_effect=RuntimeError("no db")):
            self.assertEqual(cv_catalog.configured_languages(), ["en"])

    def test_update_interval(self):
        for raw, expected in (("", 24), ("6", 6), ("0", 1), ("x", 24)):
            with patch.dict("os.environ", {cv_catalog.UPDATE_INTERVAL_ENV: raw}):
                self.assertEqual(cv_catalog.update_interval_hours(), expected)


@unittest.skipUnless(DEPS_AVAILABLE, "CollectorVision test dependencies are not installed")
class CacheTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.seed = self.root / "seed"
        snap = self.seed / "catalog-v2" / "snapshots" / "milo1--tcgplayer--pokemon" / "metadata" / "version-75"
        snap.mkdir(parents=True)
        (snap / "records.jsonl.gz").write_bytes(b"seed")
        (self.seed / "models").mkdir()
        (self.seed / "models" / "m.onnx").write_bytes(b"weights")

    def tearDown(self):
        self.temp.cleanup()

    def test_an_empty_cache_is_seeded_from_the_image(self):
        cache = self.root / "cache"
        self.assertTrue(cv_catalog.ensure_seeded(cache, self.seed))
        self.assertTrue((cache / "models" / "m.onnx").is_file())
        self.assertEqual(cv_catalog.installed_games(cache), ["pokemon"])

    def test_a_cache_with_snapshots_is_never_overwritten(self):
        cache = self.root / "cache"
        newer = cache / "catalog-v2" / "feed.json"
        newer.parent.mkdir(parents=True)
        newer.write_text("newer")
        self.assertFalse(cv_catalog.ensure_seeded(cache, self.seed))
        self.assertEqual(newer.read_text(), "newer")
        self.assertFalse((cache / "models").exists())

    def test_no_seed_means_no_copy(self):
        self.assertFalse(cv_catalog.ensure_seeded(self.root / "cache", self.root / "missing"))

    def test_installed_games_reads_snapshot_names_only(self):
        snapshots = self.root / "c" / "catalog-v2" / "snapshots"
        for name in ("milo1--tcgplayer--pokemon-japan", "milo1--tcgplayer--yugioh"):
            (snapshots / name).mkdir(parents=True)
        self.assertEqual(cv_catalog.installed_games(self.root / "c"), ["pokemon-japan"])
        self.assertEqual(cv_catalog.installed_games(self.root / "nothing"), [])


@unittest.skipUnless(DEPS_AVAILABLE, "CollectorVision test dependencies are not installed")
class UpdateTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.cache = Path(self.temp.name)

    def tearDown(self):
        self.temp.cleanup()

    def test_each_catalogue_is_brought_to_the_feed_version(self):
        installed = {"pokemon": 75, "pokemon-japan": None}
        weights = []
        result = cv_catalog.update_catalogues(
            ["pokemon", "pokemon-japan"],
            cache=self.cache,
            install=lambda game, cache: types.SimpleNamespace(version={"pokemon": 79, "pokemon-japan": 35}[game]),
            installed_version=lambda game, cache: installed[game],
            resolve_weights=weights.append,
        )
        self.assertTrue(result["ok"])
        self.assertEqual(result["games"], {"pokemon": {"from": 75, "to": 79}, "pokemon-japan": {"from": None, "to": 35}})
        self.assertEqual(len(weights), 2, "each snapshot's embedder is fetched if missing")
        self.assertEqual(cv_catalog.describe(result), "pokemon 75→79; pokemon-japan –→35")

    def test_one_failure_is_recorded_and_does_not_stop_the_others(self):
        def install(game, cache):
            if game == "pokemon":
                raise OSError("feed unreachable")
            return types.SimpleNamespace(version=35)

        result = cv_catalog.update_catalogues(
            ["pokemon", "pokemon-japan"], cache=self.cache, install=install,
            installed_version=lambda game, cache: 75 if game == "pokemon" else 30,
            resolve_weights=lambda catalog: None,
        )
        self.assertFalse(result["ok"])
        self.assertIn("OSError: feed unreachable", result["games"]["pokemon"]["error"])
        self.assertEqual(result["games"]["pokemon-japan"], {"from": 30, "to": 35})
        self.assertIn("pokemon 75 failed", cv_catalog.describe(result))

    def test_missing_weights_fail_the_update(self):
        def no_weights(catalog):
            raise RuntimeError("model download failed")

        result = cv_catalog.update_catalogues(
            ["pokemon"], cache=self.cache, install=lambda game, cache: types.SimpleNamespace(version=79),
            installed_version=lambda game, cache: 75, resolve_weights=no_weights,
        )
        self.assertFalse(result["ok"])


@unittest.skipUnless(DEPS_AVAILABLE, "CollectorVision test dependencies are not installed")
class EngineTests(unittest.TestCase):
    def _engine(self, catalogs):
        primary = next(iter(catalogs.values()))
        return cv_crop._Engine(
            detector=object(), embedder="embedder-1", catalog=primary, rotate_180=lambda image: image,
            catalog_key=primary.catalog_key, catalog_version=primary.version, catalogs=catalogs,
            embedding_model=primary.embedding_model,
        )

    def test_search_merges_catalogues_by_score_and_says_which_language(self):
        engine = self._engine({"pokemon": _Catalog("pokemon", 0.7), "pokemon-japan": _Catalog("pokemon-japan", 0.9)})
        hits = cv_crop._search(engine, np.zeros(1), 3)
        self.assertEqual([hit["id"] for hit in hits], ["pokemon-japan-0", "pokemon-japan-1", "pokemon-0"])
        self.assertEqual([cv_crop._match(hit).lang for hit in hits], ["ja", "ja", "en"])

    def test_search_can_be_limited_to_one_language(self):
        engine = self._engine({"pokemon": _Catalog("pokemon", 0.7), "pokemon-japan": _Catalog("pokemon-japan", 0.9)})
        hits = cv_crop._search(engine, np.zeros(1), 2, ["pokemon"])
        self.assertEqual([hit["id"] for hit in hits], ["pokemon-0", "pokemon-1"])
        # A language with no loaded catalogue falls back to all of them.
        self.assertEqual(len(cv_crop._search(engine, np.zeros(1), 2, ["pokemon-korea"])), 2)

    def test_an_engine_built_before_catalogues_were_plural_still_searches(self):
        engine = cv_crop._Engine(detector=object(), embedder=None, catalog=_Catalog("pokemon", 0.8), rotate_180=None)
        self.assertEqual(cv_crop._search(engine, np.zeros(1), 1)[0]["id"], "pokemon-0")
        self.assertEqual(cv_crop.catalog_versions(engine), {"pokemon": 1})

    def test_refresh_swaps_to_the_new_catalogues_and_keeps_the_embedder(self):
        old = self._engine({"pokemon": _Catalog("pokemon", 0.7, version=75)})
        new = {"pokemon": _Catalog("pokemon", 0.7, version=79), "pokemon-japan": _Catalog("pokemon-japan", 0.7, version=35)}
        with patch.object(cv_crop, "_engine", old), patch.object(cv_crop, "_load_library", return_value=object()), patch.object(
            cv_crop, "_load_catalogs", return_value=new
        ), patch.object(cv_crop, "_resolve_embedder") as resolve:
            result = cv_crop.refresh_catalogues()
            swapped = cv_crop._engine
        self.assertEqual(result, {"refreshed": True, "versions": {"pokemon": 79, "pokemon-japan": 35}})
        self.assertEqual(swapped.catalog_version, 79)
        self.assertEqual(swapped.embedder, "embedder-1")
        resolve.assert_not_called()

    def test_refresh_builds_a_new_embedder_when_the_catalogue_needs_one(self):
        old = self._engine({"pokemon": _Catalog("pokemon", 0.7, version=75)})
        new = {"pokemon": _Catalog("pokemon", 0.7, version=80, model="milo1:emb2@sha256:def")}
        with patch.object(cv_crop, "_engine", old), patch.object(cv_crop, "_load_library", return_value=object()), patch.object(
            cv_crop, "_load_catalogs", return_value=new
        ), patch.object(cv_crop, "_resolve_embedder", return_value=("embedder-2", Path("/m2"))):
            cv_crop.refresh_catalogues()
            swapped = cv_crop._engine
        self.assertEqual((swapped.embedder, swapped.embedding_model), ("embedder-2", "milo1:emb2@sha256:def"))

    def test_refresh_leaves_an_unloaded_engine_alone(self):
        with patch.object(cv_crop, "_engine", None):
            self.assertEqual(cv_crop.refresh_catalogues(), {"refreshed": False, "reason": "not-loaded"})

    def test_a_catalogue_with_a_different_embedder_is_skipped(self):
        catalogs = {"pokemon": _Catalog("pokemon", 0.7), "pokemon-japan": _Catalog("pokemon-japan", 0.7, model="other")}
        cvg = types.SimpleNamespace(Catalog=types.SimpleNamespace(load=lambda game, offline: catalogs[game]))
        self.assertEqual(list(cv_crop._load_catalogs(cvg, ["pokemon", "pokemon-japan"])), ["pokemon"])

    def test_a_missing_catalogue_is_skipped(self):
        def load(game, offline):
            if game == "pokemon-japan":
                raise FileNotFoundError("not cached")
            return _Catalog(game, 0.7)

        cvg = types.SimpleNamespace(Catalog=types.SimpleNamespace(load=load))
        self.assertEqual(list(cv_crop._load_catalogs(cvg, ["pokemon", "pokemon-japan"])), ["pokemon"])


@unittest.skipUnless(DEPS_AVAILABLE, "CollectorVision test dependencies are not installed")
class ScheduledJobTests(unittest.TestCase):
    def _run(self, result, refreshed=None):
        from services import scheduler

        added = []
        session = types.SimpleNamespace(add=added.append, commit=lambda: None, close=lambda: None)
        with patch.object(cv_catalog, "library_installed", return_value=True), patch(
            "database.SessionLocal", return_value=session
        ), patch.object(cv_catalog, "update_catalogues", return_value=result), patch.object(
            cv_crop, "refresh_catalogues", return_value=refreshed or {"refreshed": True}
        ) as refresh:
            scheduler.run_cv_catalog_update_job()
        return added[0], refresh

    def test_a_successful_update_is_logged_and_swapped_in(self):
        log, refresh = self._run({"ok": True, "games": {"pokemon": {"from": 75, "to": 79}, "pokemon-japan": {"from": 35, "to": 35}}})
        self.assertEqual((log.sync_type, log.status, log.cards_updated), ("cv_catalog", "success", 1))
        self.assertEqual(log.error_message, "pokemon 75→79; pokemon-japan 35→35")
        self.assertIsNotNone(log.finished_at)
        refresh.assert_called_once()

    def test_a_failed_update_is_logged_and_not_swapped(self):
        log, refresh = self._run({"ok": False, "games": {"pokemon": {"from": 75, "error": "OSError: down"}}})
        self.assertEqual(log.status, "error")
        self.assertIn("failed", log.error_message)
        refresh.assert_not_called()

    def test_nothing_runs_without_the_library(self):
        from services import scheduler

        with patch.object(cv_catalog, "library_installed", return_value=False), patch(
            "database.SessionLocal"
        ) as session:
            self.assertIsNone(scheduler.run_cv_catalog_update_job())
        session.assert_not_called()


if __name__ == "__main__":
    unittest.main()
