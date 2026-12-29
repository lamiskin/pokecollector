"""Live scan's card facts for the set-aside rules (services/card_facts.py).

``/owned`` with ``facts`` maps a capture even when no ownership level is asked,
and ``/card-facts`` returns the price and artist fields of the cards the caller
may see. SQLite in memory; nothing touches the network or the Dev database.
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

    from api import live_scan
    from api.auth import get_current_user
    from database import Base, get_db
    from models import Card, CollectionItem, Set
    from services import owned_cards

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


def _seed(db):
    db.add(Set(id="sv03_en", tcg_set_id="sv03", name="Obsidian Flames", lang="en"))
    db.add(Card(
        id="sv03-137_en", tcg_card_id="sv03-137", name="Inkay", set_id="sv03", number="137", lang="en",
        rarity="Common", artist="Ken Sugimori", dex_ids=[686], playable_fingerprint="fp-inkay",
        price_market=0.5, price_trend=1.2, price_tcg_normal_market=0.9, price_tcg_usd_to_eur=0.92,
        variants_normal=True, variants_holo=False,
    ))
    db.add_all([
        Card(id="custom-mine", tcg_card_id="custom-mine", name="Mine", lang="en", is_custom=True,
             custom_owner_id=7, price_market=3.0),
        Card(id="custom-theirs", tcg_card_id="custom-theirs", name="Theirs", lang="en", is_custom=True,
             custom_owner_id=8, price_market=4.0),
        Card(id="custom-shared", tcg_card_id="custom-shared", name="Shared", lang="en", is_custom=True,
             custom_owner_id=8, is_shared_template=True, price_market=5.0),
    ])
    db.commit()


INKAY = {"name": "Inkay", "set": "SV03: Obsidian Flames", "number": "137/197", "lang": "en"}


@unittest.skipUnless(DEPS_AVAILABLE, "backend test dependencies are not installed")
class CardFactsRouteTests(unittest.TestCase):
    def setUp(self):
        owned_cards.clear_caches()
        self.engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        Base.metadata.create_all(self.engine)
        Session = sessionmaker(bind=self.engine)
        with Session() as db:
            _seed(db)
            db.add(CollectionItem(card_id="sv03-137_en", user_id=7, quantity=1, condition="NM", variant="Normal"))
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
        self.env = patch.dict(os.environ, {"LIVE_SCAN_ENABLED": "true"})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.client.close()
        self.engine.dispose()
        owned_cards.clear_caches()

    def owned(self, body):
        return self.client.post("/api/live-scan/owned", json=body)

    def card_facts(self, card_ids):
        return self.client.post("/api/live-scan/card-facts", json={"card_ids": card_ids})

    # ── /owned with facts ────────────────────────────────────────────────
    def test_facts_map_the_card_with_no_levels_asked(self):
        response = self.owned({"match": INKAY, "levels": [], "facts": True})
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertIsNone(body["level"])
        self.assertNotIn("exact", body)
        self.assertEqual(body["card"]["id"], "sv03-137_en")
        facts = body["facts"]
        self.assertEqual(facts["id"], "sv03-137_en")
        self.assertEqual(facts["artist"], "Ken Sugimori")
        self.assertEqual(facts["rarity"], "Common")
        self.assertEqual(facts["lang"], "en")
        self.assertEqual(facts["price_market"], 0.5)
        self.assertEqual(facts["price_tcg_normal_market"], 0.9)
        self.assertEqual(facts["price_tcg_usd_to_eur"], 0.92)
        self.assertEqual(facts["variants_normal"], True)
        self.assertEqual(facts["playable_fingerprint"], "fp-inkay")
        self.assertEqual(facts["dex_ids"], [686])
        self.assertIsNone(facts["price_source"])
        self.assertEqual(response.headers.get("cache-control"), "no-store")

    def test_facts_with_levels_keep_the_ownership_answer(self):
        body = self.owned({"match": INKAY, "levels": ["exact"], "facts": True}).json()
        self.assertEqual(body["level"], "exact")
        self.assertEqual(body["exact"]["count"], 1)
        self.assertEqual(body["facts"]["price_trend"], 1.2)

    def test_facts_are_null_when_the_match_is_unmapped(self):
        unknown = {"name": "Charizard", "set": "SV03: Obsidian Flames", "number": "137/197", "lang": "en"}
        body = self.owned({"match": unknown, "levels": [], "facts": True}).json()
        self.assertEqual(body, {"card": None, "level": None, "facts": None})

    def test_no_facts_and_no_levels_answers_as_before(self):
        body = self.owned({"match": INKAY, "levels": []}).json()
        self.assertEqual(body, {"card": None, "level": None})

    # ── /owned with the scanner's card id ────────────────────────────────
    def test_card_id_is_used_instead_of_mapping_the_match(self):
        # The scanner's match carries a set name the CV mapping would not know.
        scanner = {"id": "sv03-137_en", "name": "Inkay", "set": "Obsidian Flames", "number": "137", "lang": "en"}
        body = self.owned({"match": scanner, "levels": ["exact"], "facts": True, "card_id": "sv03-137_en"}).json()
        self.assertEqual(body["card"]["id"], "sv03-137_en")
        self.assertEqual(body["level"], "exact")
        self.assertEqual(body["facts"]["artist"], "Ken Sugimori")

    def test_card_id_of_a_card_the_caller_may_not_see_is_unmapped(self):
        body = self.owned({"match": INKAY, "levels": [], "facts": True, "card_id": "custom-theirs"}).json()
        self.assertEqual(body, {"card": None, "level": None, "facts": None})

    def test_unknown_card_id_does_not_fall_back_to_the_match(self):
        body = self.owned({"match": INKAY, "levels": [], "facts": True, "card_id": "no-such-card"}).json()
        self.assertEqual(body, {"card": None, "level": None, "facts": None})

    def test_own_custom_card_id_is_answered(self):
        body = self.owned({"match": {"name": "Mine", "lang": "en"}, "levels": [], "facts": True, "card_id": "custom-mine"}).json()
        self.assertEqual(body["card"]["id"], "custom-mine")
        self.assertEqual(body["facts"]["price_market"], 3.0)

    # ── /card-facts ──────────────────────────────────────────────────────
    def test_card_facts_returns_only_the_cards_the_caller_may_see(self):
        response = self.card_facts(["sv03-137_en", "custom-mine", "custom-theirs", "custom-shared", "no-such-card"])
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers.get("cache-control"), "no-store")
        facts = response.json()["facts"]
        self.assertEqual(set(facts), {"sv03-137_en", "custom-mine", "custom-shared"})
        self.assertEqual(facts["sv03-137_en"]["price_market"], 0.5)
        self.assertEqual(facts["sv03-137_en"]["playable_fingerprint"], "fp-inkay")
        self.assertEqual(facts["sv03-137_en"]["dex_ids"], [686])
        self.assertEqual(facts["custom-shared"]["price_market"], 5.0)

    def test_card_facts_with_no_ids_is_empty(self):
        self.assertEqual(self.card_facts([]).json(), {"facts": {}})

    def test_card_facts_refuses_more_than_200_ids(self):
        self.assertEqual(self.card_facts([f"id-{n}" for n in range(200)]).status_code, 200)
        self.assertEqual(self.card_facts([f"id-{n}" for n in range(201)]).status_code, 422)

    def test_card_facts_refuses_an_overlong_id(self):
        self.assertEqual(self.card_facts(["x" * 65]).status_code, 422)

    def test_card_facts_hidden_on_a_disabled_instance(self):
        with patch.dict(os.environ, {"LIVE_SCAN_ENABLED": ""}):
            response = self.card_facts(["sv03-137_en"])
        self.assertEqual(response.status_code, 404)


if __name__ == "__main__":
    unittest.main()
