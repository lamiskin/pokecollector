"""Tests for Live scan's "already own it" check (services/owned_cards.py).

Mapping a CollectorVision match to exactly one app card, the three ownership
levels in both scopes, and the /api/live-scan/owned route. SQLite in memory;
nothing touches the network.
"""

import os
import types
import unittest
from unittest.mock import patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from database import Base, get_db
    from models import Binder, BinderCard, Card, CollectionItem, Set
    from services import owned_cards

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


def _seed(db):
    db.add_all([
        Set(id="sv03_en", tcg_set_id="sv03", name="Obsidian Flames", lang="en"),
        Set(id="swsh7_en", tcg_set_id="swsh7", name="Evolving Skies", lang="en"),
        Set(id="xy2_en", tcg_set_id="xy2", name="Flashfire", lang="en"),
        Set(id="sv04_en", tcg_set_id="sv04", name="Paradox Rift", lang="en"),
        Set(id="SV8a_ja", tcg_set_id="SV8a", name="テラスタルフェスex", lang="ja"),
        Set(id="M1S_ja", tcg_set_id="M1S", name="メガシンフォニア", lang="ja"),
        # Printed totals for the set-size fallback: 151 and Expedition share 165.
        Set(id="sv03.5_en", tcg_set_id="sv03.5", name="151", printed_total=165, lang="en"),
        Set(id="ecard1_en", tcg_set_id="ecard1", name="Expedition Base Set", printed_total=165, lang="en"),
        Set(id="2023sv_en", tcg_set_id="2023sv", name="McDonald's Collection 2023", printed_total=15, lang="en"),
    ])
    db.add_all([
        Card(id="sv03-137_en", tcg_card_id="sv03-137", name="Inkay", set_id="sv03", number="137", lang="en",
             dex_ids=[686], playable_fingerprint="fp-inkay"),
        Card(id="sv03-138_en", tcg_card_id="sv03-138", name="Malamar", set_id="sv03", number="138", lang="en",
             dex_ids=[687], playable_fingerprint="fp-malamar"),
        Card(id="swsh7-26_en", tcg_card_id="swsh7-26", name="Tentacool", set_id="swsh7", number="26", lang="en",
             dex_ids=[72], playable_fingerprint="fp-tentacool"),
        Card(id="xy2-83_en", tcg_card_id="xy2-83", name="Miltank", set_id="xy2", number="83", lang="en",
             dex_ids=[241], playable_fingerprint="fp-miltank"),
        # Inkay again: a reprint with the same card text, and another Inkay card.
        Card(id="sv04-90_en", tcg_card_id="sv04-90", name="Inkay", set_id="sv04", number="90", lang="en",
             dex_ids=[686], playable_fingerprint="fp-inkay"),
        Card(id="sv04-91_en", tcg_card_id="sv04-91", name="Inkay", set_id="sv04", number="91", lang="en",
             dex_ids=[686], playable_fingerprint="fp-inkay-other"),
        Card(id="SV8a-117_ja", tcg_card_id="SV8a-117", name="サーフゴーex", set_id="SV8a", number="117", lang="ja",
             dex_ids=[], playable_fingerprint="fp-gholdengo-ja"),
        Card(id="M1S-018_ja", tcg_card_id="M1S-018", name="メガユキノオーex", set_id="M1S", number="018", lang="ja",
             dex_ids=[], playable_fingerprint="fp-abomasnow-ja"),
        Card(id="sv03.5-010_en", tcg_card_id="sv03.5-010", name="Caterpie", set_id="sv03.5", number="010", lang="en",
             dex_ids=[10], playable_fingerprint="fp-caterpie"),
        Card(id="ecard1-10_en", tcg_card_id="ecard1-10", name="Blastoise", set_id="ecard1", number="10", lang="en",
             dex_ids=[9], playable_fingerprint="fp-blastoise"),
        Card(id="2023sv-5_en", tcg_card_id="2023sv-5", name="Mimikyu", set_id="2023sv", number="5", lang="en",
             dex_ids=[778], playable_fingerprint="fp-mimikyu"),
    ])
    db.commit()


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class NormalisationTests(unittest.TestCase):
    def test_set_codes_compare_without_zero_padding(self):
        self.assertEqual(owned_cards.set_code("SV03"), owned_cards.set_code("sv03"))
        self.assertEqual(owned_cards.set_code("SWSH07"), owned_cards.set_code("swsh7"))
        self.assertEqual(owned_cards.set_code("m1S"), owned_cards.set_code("M1S"))
        self.assertEqual(owned_cards.set_code("sv03.5"), "sv3.5")

    def test_number_cores(self):
        self.assertEqual(owned_cards.number_core("137/197"), "137")
        self.assertEqual(owned_cards.number_core("018/063"), "18")
        self.assertEqual(owned_cards.number_core("TG01"), "tg1")
        self.assertEqual(owned_cards.number_core(""), "")

    def test_catalogue_set_strings(self):
        self.assertEqual(owned_cards.split_cv_set("SV03: Obsidian Flames"), ("SV03", "Obsidian Flames"))
        self.assertEqual(owned_cards.split_cv_set("XY - Flashfire"), (None, "Flashfire"))
        self.assertEqual(owned_cards.split_cv_set("Base Set"), (None, "Base Set"))
        self.assertEqual(owned_cards.cv_name_base("Ambipom - 079/094"), "ambipom")


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class OwnedCardsTests(unittest.TestCase):
    def setUp(self):
        owned_cards.clear_caches()
        self.engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self.db = self.Session()
        _seed(self.db)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()
        owned_cards.clear_caches()

    def own(self, card_id, quantity=1, user_id=1):
        item = CollectionItem(card_id=card_id, user_id=user_id, quantity=quantity, condition="NM", variant="Normal")
        self.db.add(item)
        self.db.commit()
        return item

    def file(self, item, binder):
        self.db.add(BinderCard(binder_id=binder.id, card_id=item.card_id, collection_item_id=item.id, required_quantity=1))
        self.db.commit()

    # ── mapping ──────────────────────────────────────────────────────────
    def test_english_maps_by_set_code_number_and_name(self):
        card = owned_cards.map_match(self.db, {"name": "Inkay", "set": "SV03: Obsidian Flames", "number": "137/197", "lang": "en"})
        self.assertEqual(card.id, "sv03-137_en")
        card = owned_cards.map_match(self.db, {"name": "Tentacool", "set": "SWSH07: Evolving Skies", "number": "026/203"})
        self.assertEqual(card.id, "swsh7-26_en")

    def test_english_maps_by_set_name_when_there_is_no_code(self):
        card = owned_cards.map_match(self.db, {"name": "Miltank", "set": "XY - Flashfire", "number": "83/106", "lang": "en"})
        self.assertEqual(card.id, "xy2-83_en")

    def test_a_different_name_at_that_number_maps_to_nothing(self):
        self.assertIsNone(owned_cards.map_match(
            self.db, {"name": "Charizard", "set": "SV03: Obsidian Flames", "number": "137/197", "lang": "en"}))

    def test_japanese_maps_by_set_code_and_number_only(self):
        card = owned_cards.map_match(self.db, {"name": "Gholdengo ex - 117/187", "set": "SV8a: Terastal Fest ex", "number": "117/187", "lang": "ja"})
        self.assertEqual(card.id, "SV8a-117_ja")
        card = owned_cards.map_match(self.db, {"name": "Mega Abomasnow ex - 018/063", "set": "m1S: Mega Symphonia", "number": "018/063", "lang": "ja"})
        self.assertEqual(card.id, "M1S-018_ja")

    def test_an_unknown_english_set_maps_by_printed_set_size_and_name(self):
        # "SV: Scarlet & Violet 151" is the app's "151"; Expedition also has 165
        # cards, but no Caterpie at 10.
        card = owned_cards.map_match(self.db, {"name": "Caterpie - 010/165", "set": "SV: Scarlet & Violet 151", "number": "010/165", "lang": "en"})
        self.assertEqual(card.id, "sv03.5-010_en")
        # A Deck Exclusives reprint keeps the original set's number and size.
        card = owned_cards.map_match(self.db, {"name": "Blastoise (Non-Holo)", "set": "Deck Exclusives", "number": "10/165", "lang": "en"})
        self.assertEqual(card.id, "ecard1-10_en")

    def test_the_set_size_fallback_needs_the_name_and_a_real_set_size(self):
        self.assertIsNone(owned_cards.map_match(
            self.db, {"name": "Weedle", "set": "Deck Exclusives", "number": "010/165", "lang": "en"}))
        self.assertIsNone(owned_cards.map_match(
            self.db, {"name": "Caterpie", "set": "Deck Exclusives", "number": "010", "lang": "en"}))
        # McDonald's sets restart at 1 every year: 5/15 says nothing about the year.
        self.assertIsNone(owned_cards.map_match(
            self.db, {"name": "Mimikyu", "set": "McDonald's Promos 2026", "number": "005/015", "lang": "en"}))
        # Japanese has no name check, so it never falls back.
        self.assertIsNone(owned_cards.map_match(
            self.db, {"name": "Caterpie", "set": "Deck Exclusives", "number": "010/165", "lang": "ja"}))

    def test_names_match_without_accents_or_the_word_basic_on_energy(self):
        self.assertTrue(owned_cards._same_name("Basic Fighting Energy - 006", "Fighting Energy"))
        self.assertTrue(owned_cards._same_name("Basic Fighting Energy", "Basic Fighting Energy"))
        self.assertTrue(owned_cards._same_name("Poke Pad", "Poké Pad"))
        self.assertFalse(owned_cards._same_name("Basic Fire Energy", "Fighting Energy"))
        self.assertFalse(owned_cards._same_name("Basic Energy Retrieval", "Energy Retrieval"))

    def test_a_known_set_never_falls_back_to_set_size(self):
        # Obsidian Flames resolves by code; Caterpie is not in it, so nothing.
        self.assertIsNone(owned_cards.map_match(
            self.db, {"name": "Caterpie", "set": "SV03: Obsidian Flames", "number": "010/165", "lang": "en"}))

    def test_a_japanese_answer_never_maps_to_an_english_card(self):
        self.assertIsNone(owned_cards.map_match(
            self.db, {"name": "Inkay", "set": "SV03: Obsidian Flames", "number": "137/197", "lang": "ja"}))

    def test_an_unknown_set_maps_to_nothing(self):
        self.assertIsNone(owned_cards.map_match(
            self.db, {"name": "Rocket's Crobat ex", "set": "MC: Start Deck 100 Battle Collection", "number": "440/742", "lang": "ja"}))

    # ── levels ───────────────────────────────────────────────────────────
    def check(self, match, levels=("exact", "reprint", "species"), **kwargs):
        return owned_cards.check(self.db, 1, match, levels=levels, **kwargs)

    INKAY = {"name": "Inkay", "set": "SV03: Obsidian Flames", "number": "137/197", "lang": "en"}

    def test_nothing_owned(self):
        result = self.check(self.INKAY)
        self.assertEqual(result["card"]["id"], "sv03-137_en")
        self.assertIsNone(result["level"])
        self.assertEqual(result["exact"]["count"], 0)

    def test_exact_printing_counts_copies(self):
        self.own("sv03-137_en", quantity=2)
        self.own("sv03-137_en", quantity=1)
        result = self.check(self.INKAY)
        self.assertEqual(result["level"], "exact")
        self.assertEqual(result["exact"]["count"], 3)

    def test_another_printing_of_the_same_card(self):
        self.own("sv04-90_en")
        result = self.check(self.INKAY)
        self.assertEqual(result["level"], "reprint")
        self.assertEqual(result["reprint"], {"count": 1, "set": "Paradox Rift", "number": "90"})

    def test_same_pokemon_in_a_different_card(self):
        self.own("sv04-91_en")
        result = self.check(self.INKAY)
        self.assertEqual(result["level"], "species")
        self.assertEqual(result["species"]["count"], 1)
        self.assertEqual(result["reprint"]["count"], 0)

    def test_only_the_chosen_levels_are_checked(self):
        self.own("sv04-91_en")
        result = self.check(self.INKAY, levels=("exact",))
        self.assertIsNone(result["level"])
        self.assertNotIn("species", result)
        self.assertEqual(self.check(self.INKAY, levels=()), {"card": None, "level": None})

    def test_the_closest_level_wins(self):
        self.own("sv03-137_en")
        self.own("sv04-90_en")
        self.own("sv04-91_en")
        result = self.check(self.INKAY)
        self.assertEqual(result["level"], "exact")
        self.assertEqual((result["reprint"]["count"], result["species"]["count"]), (1, 2))

    def test_species_needs_dex_ids(self):
        self.own("M1S-018_ja")
        result = self.check({"name": "Gholdengo ex", "set": "SV8a: Terastal Fest ex", "number": "117/187", "lang": "ja"})
        self.assertIsNone(result["level"])
        self.assertEqual(result["species"]["count"], 0)

    def test_another_collectors_cards_never_count(self):
        self.own("sv03-137_en", user_id=2)
        self.assertIsNone(self.check(self.INKAY)["level"])

    # ── scope: chosen lists ──────────────────────────────────────────────
    def test_lists_scope_counts_only_copies_filed_there(self):
        trade = Binder(name="Trade binder", user_id=1)
        other = Binder(name="Main", user_id=1)
        theirs = Binder(name="Theirs", user_id=2)
        self.db.add_all([trade, other, theirs])
        self.db.commit()
        filed = self.own("sv03-137_en")
        self.file(filed, trade)
        self.own("sv04-90_en")  # owned, but in no chosen list
        result = self.check(self.INKAY, scope="lists", binder_ids=[trade.id])
        self.assertEqual(result["level"], "exact")
        self.assertEqual(result["exact"], {"count": 1, "lists": ["Trade binder"]})
        self.assertEqual(result["reprint"]["count"], 0)
        self.assertIsNone(self.check(self.INKAY, scope="lists", binder_ids=[other.id])["level"])
        self.assertIsNone(self.check(self.INKAY, scope="lists", binder_ids=[theirs.id])["level"])
        self.assertIsNone(self.check(self.INKAY, scope="lists", binder_ids=[])["level"])

    def test_a_planned_entry_is_not_an_owned_copy(self):
        wish = Binder(name="Want list", user_id=1)
        self.db.add(wish)
        self.db.commit()
        self.db.add(BinderCard(binder_id=wish.id, card_id="sv03-137_en", collection_item_id=None, required_quantity=1))
        self.db.commit()
        self.assertIsNone(self.check(self.INKAY, scope="lists", binder_ids=[wish.id])["level"])


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class OwnedRouteTests(unittest.TestCase):
    def setUp(self):
        from api import live_scan
        from api.auth import get_current_user

        owned_cards.clear_caches()
        self.engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        Session = sessionmaker(bind=self.engine)
        with Session() as db:
            _seed(db)
            db.add(CollectionItem(card_id="sv03-137_en", user_id=7, quantity=2, condition="NM", variant="Normal"))
            db.commit()

        def session():
            db = Session()
            try:
                yield db
            finally:
                db.close()

        app = FastAPI()
        app.include_router(live_scan.router, prefix="/api/live-scan")
        app.dependency_overrides[get_current_user] = lambda: types.SimpleNamespace(id=7)
        app.dependency_overrides[get_db] = session
        self.client = TestClient(app)

    def tearDown(self):
        self.client.close()
        self.engine.dispose()
        owned_cards.clear_caches()

    def post(self, body):
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": "true"}):
            return self.client.post("/api/live-scan/owned", json=body)

    def test_the_caller_owns_the_captured_card(self):
        response = self.post({
            "match": {"id": "1", "name": "Inkay", "set": "SV03: Obsidian Flames", "number": "137/197", "lang": "en"},
            "levels": ["exact"],
        })
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["level"], "exact")
        self.assertEqual(response.json()["exact"]["count"], 2)
        self.assertEqual(response.headers.get("cache-control"), "no-store")

    def test_bad_input_is_refused(self):
        for body in (
            {"match": {"name": "Inkay"}, "levels": ["everything"]},
            {"match": {"name": "Inkay", "lang": "de"}, "levels": ["exact"]},
            {"match": {"name": "Inkay"}, "levels": ["exact"], "scope": "friends"},
        ):
            self.assertEqual(self.post(body).status_code, 422, body)

    def test_hidden_on_a_disabled_instance(self):
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": ""}):
            response = self.client.post("/api/live-scan/owned", json={"match": {}, "levels": ["exact"]})
        self.assertEqual(response.status_code, 404)


if __name__ == "__main__":
    unittest.main()


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class QueueCardsRouteTests(unittest.TestCase):
    """/queue-cards: the scanner's top pick for each unreviewed, recognised scan."""

    def setUp(self):
        OwnedRouteTests.setUp(self)  # same app, client and database (caller id 7)
        from models import ScanJob, ScanJobItem
        import datetime

        Session = sessionmaker(bind=self.engine)
        pick = lambda name, number, card_id=None: [{
            "id": card_id or f"{name}-{number}", "name": name, "number": number, "set": "Set", "lang": "en",
        }]
        with Session() as db:
            expires = datetime.datetime(2099, 1, 1)
            for job_id, uid in ((1, 7), (2, 8)):
                db.add(ScanJob(id=job_id, user_id=uid, status="done", expires_at=expires))
            db.flush()
            rows = [
                (1, 1, 7, "done", False, pick("Inkay", "137", card_id="sv03-137_en")),
                (2, 1, 7, "done", True, pick("Tentacool", "26")),   # reviewed
                (3, 1, 7, "pending", False, None),                   # not recognised yet
                (4, 1, 7, "done", False, []),                        # no candidates
                (5, 2, 8, "done", False, pick("Golbat", "50")),     # someone else's
            ]
            for item_id, job_id, uid, status, resolved, matches in rows:
                db.add(ScanJobItem(id=item_id, job_id=job_id, user_id=uid, position=item_id, status=status,
                                   resolved=resolved, matches=matches, byte_size=1))
            db.commit()

    def tearDown(self):
        OwnedRouteTests.tearDown(self)

    def test_only_the_callers_unreviewed_recognised_scans(self):
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": "true"}):
            response = self.client.get("/api/live-scan/queue-cards")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["cards"], [
            {
                "item": 1, "job": 1, "card": "sv03-137_en", "name": "Inkay", "number": "137", "set": "Set", "lang": "en",
                "playable_fingerprint": "fp-inkay", "dex_ids": [686],
            },
        ])
        self.assertEqual(response.headers.get("cache-control"), "no-store")

    def test_queue_cards_hidden_on_a_disabled_instance(self):
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": ""}):
            self.assertEqual(self.client.get("/api/live-scan/queue-cards").status_code, 404)
