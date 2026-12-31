"""Step 1 sort new cards: API, settings, dataset and classifier tests."""
import datetime
import json
import unittest
from pathlib import Path
from types import SimpleNamespace

try:
    from fastapi import FastAPI, HTTPException
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, event, inspect, text
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.binders import router as binders_router
    from api.cards import router as cards_router
    from api.public import router as public_router
    from api.settings import _get_user_settings, update_settings
    from api.sort_cards import get_sort_binders, patch_sort_binder, router as sort_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        Setting, User,
    )
    from schemas import BinderLayoutUndo, SortBinderPatch
    from services.binder_layout_schema import migrate_binder_layout_schema
    from services.card_sections import (
        classify, evolution_lines_by_id, load_evolution_lines,
        validate_evolution_lines,
    )

    SORT_TEST_DEPS = True
except ModuleNotFoundError:
    SORT_TEST_DEPS = False

FIXTURE_PATH = Path(__file__).resolve().parent / "fixtures" / "sort_disabled_payloads.json"


def _make_card(name, **overrides):
    fields = {
        "name": name,
        "supertype": "Pokémon",
        "trainer_type": None,
        "types": ["Fire"],
        "dex_ids": [6],
        "pokedex_entry_ids": None,
        "tcg_card_id": "placeholder-1",
        "suffix": None,
        "stage": None,
        "lang": "en",
        "is_custom": False,
    }
    fields.update(overrides)
    return SimpleNamespace(**fields)


def _trainer_card(supertype, trainer_type):
    return _make_card(
        "Placeholder Trainer", supertype=supertype, trainer_type=trainer_type,
        types=None, dex_ids=[], tcg_card_id=None,
    )


def _energy_card(supertype):
    return _make_card(
        "Placeholder Energy", supertype=supertype, trainer_type=None,
        types=None, dex_ids=[], tcg_card_id=None,
    )


@unittest.skipUnless(SORT_TEST_DEPS, "Backend dependencies are not installed in this lightweight test environment")
class SortClassifyTests(unittest.TestCase):
    def test_charizard_ex_is_ex_and_unown_v_stays_normal(self):
        charizard = _make_card("Charizard", types=["Fire"], dex_ids=[6])
        facts = classify(charizard)
        self.assertEqual((facts.section, facts.line_id, facts.member_key), ("fire", "4", "6"))

        charizard_ex = _make_card("Charizard ex", types=["Fire"], dex_ids=[6], suffix="ex")
        facts = classify(charizard_ex)
        self.assertEqual((facts.section, facts.line_id), ("ex", None))

        unown_v = _make_card("Unown V", types=["Psychic"], dex_ids=[201])
        facts = classify(unown_v)
        self.assertEqual((facts.section, facts.line_id, facts.member_key), ("psychic", "201", "201"))
        self.assertNotEqual(facts.section, "ex")

    def test_german_french_and_english_trainer_kinds_agree_and_missing_kind_asks(self):
        cases = [
            ("Trainer", ["Supporter", "Unterstützerkarte", "Supporter"], "supporters"),
            ("Trainer", ["Stadium", "Stadionkarte"], "stadiums"),
            ("Dresseur", ["Stade"], "stadiums"),
            ("Trainer", ["Tool", "Pokémon-Ausrüstung"], "tools"),
            ("Dresseur", ["Outil"], "tools"),
            ("Trainer", ["Item", "Itemkarte"], "items"),
            ("Dresseur", ["Objet", "Machine Technique"], "items"),
            ("Trainer", ["Technical Machine", "Technische Maschine"], "items"),
            ("Trainer", ["Rocket's Secret Machine"], "items"),
        ]
        for supertype, kinds, expected in cases:
            for kind in kinds:
                with self.subTest(supertype=supertype, kind=kind):
                    facts = classify(_trainer_card(supertype, kind))
                    self.assertEqual(facts.section, expected)
                    self.assertIsNone(facts.reason)
        # Negative control: a missing kind returns ask, never Items.
        missing = classify(_trainer_card("Trainer", None))
        self.assertIsNone(missing.section)
        self.assertEqual(missing.reason, "trainer_kind")
        unknown = classify(_trainer_card("Dresseur", "Objet inconnu"))
        self.assertIsNone(unknown.section)
        self.assertEqual(unknown.reason, "trainer_kind")

    def test_energy_supertypes_in_english_german_french_and_spanish(self):
        for supertype in ("Energy", "Energie", "Énergie", "Energía"):
            with self.subTest(supertype=supertype):
                facts = classify(_energy_card(supertype))
                self.assertEqual(facts.section, "energy")

    def test_name_fallback_german_english_and_japanese(self):
        for name, expected_line in (
            ("Galarian Meowth", "52:galar"),
            ("Alolan Raichu", "172"),
            ("Raichu", "172"),
            ("Dark Raichu", "172"),
            ("リザードン", "4"),
            ("リザードンex", None),
        ):
            with self.subTest(name=name):
                card = _make_card(name, dex_ids=[], types=None, tcg_card_id=None)
                facts = classify(card)
                if name == "リザードンex":
                    self.assertEqual(facts.section, "ex")
                else:
                    self.assertEqual(facts.line_id, expected_line)
                    self.assertIsNone(facts.section)
                    self.assertEqual(facts.reason, "colour")
        galarian = classify(_make_card("Galarian Meowth", dex_ids=[], types=None, tcg_card_id=None))
        self.assertIsNone(galarian.section)
        self.assertEqual(galarian.reason, "colour")

    def test_type_fallback_and_unknown(self):
        facts = classify(_make_card("Placeholder", dex_ids=[], types=["Fire"], tcg_card_id=None))
        self.assertEqual((facts.section, facts.line_id), ("fire", None))
        unknown = classify(_make_card("Placeholder", dex_ids=[], types=None, tcg_card_id=None))
        self.assertIsNone(unknown.section)
        self.assertEqual(unknown.reason, "unknown")


@unittest.skipUnless(SORT_TEST_DEPS, "Backend dependencies are not installed in this lightweight test environment")
class SortFamilyDataTests(unittest.TestCase):
    def test_data_covers_all_species_once_and_duplicate_fixture_fails(self):
        lines = load_evolution_lines()
        stats = validate_evolution_lines(lines)
        self.assertEqual(stats["species"], 1025)
        self.assertEqual(stats["lines"], 568)
        self.assertEqual(stats["optional_lines"], 12)
        repeated_member = [[lines[0]["members"][0][0], None]]
        duplicate = [
            dict(lines[0]),
            {**lines[1], "members": repeated_member, "optional": []},
        ]
        with self.assertRaises(ValueError):
            validate_evolution_lines(duplicate)

    def test_regional_split_galarian_meowth_and_kantonian_meowth(self):
        by_id = evolution_lines_by_id()
        galar = by_id["52:galar"]
        self.assertEqual(galar["section"], "metal")
        self.assertEqual([member[0] for member in galar["members"]], ["52:galar", "863"])
        kanto = by_id["52"]
        kanto_keys = [member[0] for member in kanto["members"]]
        self.assertIn("53", kanto_keys)
        self.assertNotIn("863", kanto_keys)
        self.assertEqual(kanto["section"], "colorless")
        galarian = classify(_make_card("Galarian Meowth", dex_ids=[52], types=["Metal"], tcg_card_id=None))
        self.assertEqual((galarian.line_id, galarian.section, galarian.member_key), ("52:galar", "metal", "52:galar"))
        perrserker = classify(_make_card("Perrserker", dex_ids=[863], types=["Metal"], tcg_card_id=None))
        self.assertEqual((perrserker.line_id, perrserker.section, perrserker.member_key), ("52:galar", "metal", "863"))
        kantoian = classify(_make_card("Meowth", dex_ids=[52], types=["Colorless"], tcg_card_id=None))
        self.assertEqual((kantoian.line_id, kantoian.section), ("52", "colorless"))


@unittest.skipUnless(SORT_TEST_DEPS, "Backend dependencies are not installed in this lightweight test environment")
class SortApiTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )

        @event.listens_for(self.engine, "connect")
        def foreign_keys(conn, _record):
            conn.execute("PRAGMA foreign_keys=ON")

        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        self.user = User(
            username="sort-owner", hashed_password="x", is_active=True,
            is_profile_public=True, public_handle="sort-owner",
            wishlist_visibility="private",
        )
        self.other = User(username="sort-other", hashed_password="x", is_active=True)
        self.card = Card(
            id="sample-1_en", tcg_card_id="sample-1", name="Sample Fire",
            supertype="Pokémon", types=["Fire"], dex_ids=[4], lang="en",
            images_small="https://example.com/sample.png",
            images_large="https://example.com/sample-large.png",
        )
        self.db.add_all([self.user, self.other, self.card])
        self.db.flush()
        self.binder = Binder(
            name="Red", color="#EE1515", binder_type="collection", user_id=self.user.id,
            layout_pages=4, layout_rows=3, layout_columns=4,
            is_public=True, show_wishes=True,
            created_at=datetime.datetime(2026, 1, 2, 3, 4, 5),
            updated_at=datetime.datetime(2026, 1, 2, 3, 4, 5),
        )
        self.planned = Binder(
            name="Planned", binder_type="wishlist", user_id=self.user.id,
            created_at=datetime.datetime(2026, 1, 2, 3, 4, 6),
            updated_at=datetime.datetime(2026, 1, 2, 3, 4, 6),
        )
        self.no_layout = Binder(
            name="No pages", binder_type="collection", user_id=self.user.id,
            created_at=datetime.datetime(2026, 1, 2, 3, 4, 7),
            updated_at=datetime.datetime(2026, 1, 2, 3, 4, 7),
        )
        self.item = CollectionItem(
            user_id=self.user.id, card_id=self.card.id, quantity=2,
            variant="Normal", condition="NM",
            added_at=datetime.datetime(2026, 1, 2, 3, 4, 5),
        )
        self.db.add_all([self.binder, self.planned, self.no_layout, self.item])
        self.db.flush()
        self.entry = BinderCard(
            binder_id=self.binder.id, card_id=self.card.id,
            collection_item_id=self.item.id, required_quantity=2,
            added_at=datetime.datetime(2026, 1, 2, 3, 4, 5),
        )
        self.db.add(self.entry)
        self.db.flush()
        self.placement = BinderPlacement(
            id="11111111-1111-4111-8111-111111111111",
            binder_id=self.binder.id, binder_card_id=self.entry.id, page=1, slot=1,
        )
        self.wish = BinderWish(
            id="22222222-2222-4222-8222-222222222222",
            binder_id=self.binder.id, page=2, slot=1, card_id=self.card.id,
        )
        self.db.add_all([
            self.placement, self.wish,
            Setting(key="public_profiles_enabled", value="true"),
        ])
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def client(self, user=None):
        app = FastAPI()
        app.include_router(sort_router, prefix="/api/sort")
        app.include_router(binders_router, prefix="/api/binders")
        app.include_router(cards_router, prefix="/api/cards")
        app.include_router(public_router, prefix="/api/public")
        app.dependency_overrides[get_db] = lambda: self.db
        app.dependency_overrides[get_current_user] = lambda: (user or self.user)
        return TestClient(app)

    def test_off_by_default_settings_key_and_boolean_coercion(self):
        self.assertEqual(_get_user_settings(self.db, self.user.id)["sort_cards_enabled"], "false")
        update_settings({"sort_cards_enabled": True}, db=self.db, current_user=self.user)
        self.assertEqual(_get_user_settings(self.db, self.user.id)["sort_cards_enabled"], "true")
        self.assertEqual(_get_user_settings(self.db, self.other.id)["sort_cards_enabled"], "false")
        update_settings({"sort_cards_enabled": "0"}, db=self.db, current_user=self.user)
        self.assertEqual(_get_user_settings(self.db, self.user.id)["sort_cards_enabled"], "false")
        self.assertEqual(self.db.query(Setting).filter(Setting.key == "sort_cards_enabled").count(), 0)

    def test_get_binders_groups_placed_and_wished_counts(self):
        client = self.client()
        response = client.get("/api/sort/binders")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        binders = {binder["id"]: binder for binder in response.json()["binders"]}
        self.assertEqual(set(binders), {self.binder.id, self.no_layout.id})
        main = binders[self.binder.id]
        self.assertEqual(main["name"], "Red")
        self.assertEqual(main["color"], "#EE1515")
        self.assertEqual(main["layout"], {"page_count": 4, "rows": 3, "columns": 4})
        self.assertFalse(main["protected"])
        self.assertEqual(len(main["pages"]), 4)
        by_page = {page["page"]: page for page in main["pages"]}
        self.assertEqual(
            (by_page[1]["section"], by_page[1]["placed"], by_page[1]["wished"]),
            (None, 1, 0),
        )
        self.assertEqual(
            (by_page[2]["section"], by_page[2]["placed"], by_page[2]["wished"]),
            (None, 0, 1),
        )
        self.assertEqual((by_page[3]["placed"], by_page[3]["wished"]), (0, 0))
        no_layout = binders[self.no_layout.id]
        self.assertIsNone(no_layout["layout"])
        self.assertEqual(no_layout["pages"], [])

    def test_patch_merges_pages_and_null_clears(self):
        client = self.client()
        url = f"/api/sort/binders/{self.binder.id}"
        first = client.patch(url, json={"pages": {"1": "items"}})
        self.assertEqual(first.status_code, 200)
        self.assertEqual(first.headers["cache-control"], "no-store")
        second = client.patch(url, json={"pages": {"3": "stadiums"}})
        self.assertEqual(second.status_code, 200)
        pages = {page["page"]: page["section"] for page in second.json()["pages"]}
        # A whole-map overwrite would lose page 1 here.
        self.assertEqual(pages[1], "items")
        self.assertEqual(pages[3], "stadiums")
        self.assertEqual(pages[2], None)
        cleared = client.patch(url, json={"pages": {"1": None}}).json()
        pages = {page["page"]: page["section"] for page in cleared["pages"]}
        self.assertEqual((pages[1], pages[3]), (None, "stadiums"))
        listed = client.get("/api/sort/binders")
        self.assertEqual(listed.status_code, 200)
        self.assertEqual(listed.headers["cache-control"], "no-store")
        binder_ids = [binder["id"] for binder in listed.json()["binders"]]
        self.assertIn(self.binder.id, binder_ids)
        self.assertIn(self.no_layout.id, binder_ids)
        self.assertNotIn(self.planned.id, binder_ids)

    def test_one_bad_page_rejects_all_and_validation_errors(self):
        client = self.client()
        url = f"/api/sort/binders/{self.binder.id}"
        bad = client.patch(url, json={"pages": {"1": "items", "99": "fire"}})
        self.assertEqual(bad.status_code, 422)
        listed = client.get("/api/sort/binders").json()["binders"]
        binder = next(item for item in listed if item["id"] == self.binder.id)
        self.assertIsNone(next(page for page in binder["pages"] if page["page"] == 1)["section"])
        self.assertEqual(client.patch(url, json={"pages": {"1": "unknown"}}).status_code, 422)
        self.assertEqual(client.patch(url, json={"pages": {"0": "items"}}).status_code, 422)
        self.assertEqual(
            client.patch(f"/api/sort/binders/{self.planned.id}", json={"pages": {"1": "items"}}).status_code,
            409,
        )
        self.assertEqual(
            client.patch(f"/api/sort/binders/{self.no_layout.id}", json={"pages": {"1": "items"}}).status_code,
            409,
        )
        protected = client.patch(f"/api/sort/binders/{self.no_layout.id}", json={"protected": True})
        self.assertEqual(protected.status_code, 200)
        self.assertTrue(protected.json()["protected"])

    def test_other_users_binder_is_404_and_owner_succeeds(self):
        url = f"/api/sort/binders/{self.binder.id}"
        self.assertEqual(self.client(self.other).patch(url, json={"pages": {"1": "items"}}).status_code, 404)
        self.assertEqual(self.client().patch(url, json={"pages": {"1": "items"}}).status_code, 200)

    def test_marking_keeps_pending_layout_undo_usable_and_revision_unchanged(self):
        client = self.client()
        layout_url = f"/api/binders/{self.binder.id}/layout"
        state = client.get(layout_url).json()
        moved = client.post(f"/api/binders/{self.binder.id}/placements", json={
            "binder_card_id": self.entry.id, "placement_id": self.placement.id,
            "page": 1, "slot": 5, "expected_revision": state["revision"],
        })
        self.assertEqual(moved.status_code, 200)
        after_move = moved.json()
        self.assertTrue(after_move["can_undo"])
        marked = client.patch(f"/api/sort/binders/{self.binder.id}", json={"pages": {"1": "items"}})
        self.assertEqual(marked.status_code, 200)
        unchanged = client.get(layout_url).json()
        self.assertEqual(unchanged["revision"], after_move["revision"])
        self.assertTrue(unchanged["can_undo"])
        undone = client.post(f"/api/binders/{self.binder.id}/layout/undo", json={
            "expected_revision": after_move["revision"],
        })
        self.assertEqual(undone.status_code, 200)
        self.assertEqual(undone.json()["placements"][0]["slot"], 1)

    def test_shrink_then_undo_restores_marks_beyond_last_page(self):
        client = self.client()
        url = f"/api/sort/binders/{self.binder.id}"
        self.assertEqual(client.patch(url, json={"pages": {"4": "items"}}).status_code, 200)
        layout_url = f"/api/binders/{self.binder.id}/layout"
        state = client.get(layout_url).json()
        shrunk = client.put(layout_url, json={
            "page_count": 2, "columns": 4, "expected_revision": state["revision"],
        })
        self.assertEqual(shrunk.status_code, 200)
        binder = next(
            item for item in client.get("/api/sort/binders").json()["binders"]
            if item["id"] == self.binder.id
        )
        self.assertEqual([page["page"] for page in binder["pages"]], [1, 2])
        self.assertNotIn(4, {page["page"] for page in binder["pages"]})
        # Marks beyond the layout survive in storage but are ignored.
        stored = self.db.query(Binder).filter(Binder.id == self.binder.id).one().page_sections
        self.assertEqual(stored.get("4"), "items")
        undone = client.post(f"{layout_url}/undo", json={
            "expected_revision": shrunk.json()["revision"],
        })
        self.assertEqual(undone.status_code, 200)
        binder = next(
            item for item in client.get("/api/sort/binders").json()["binders"]
            if item["id"] == self.binder.id
        )
        pages = {page["page"]: page["section"] for page in binder["pages"]}
        self.assertEqual(pages[4], "items")

    def test_type_change_clears_marks_and_protection_rename_does_not(self):
        client = self.client()
        rename_binder = Binder(name="Rename me", binder_type="collection", user_id=self.user.id,
                               layout_pages=2, layout_rows=3, layout_columns=3)
        convert_binder = Binder(name="Convert me", binder_type="collection", user_id=self.user.id,
                                layout_pages=2, layout_rows=3, layout_columns=3)
        self.db.add_all([rename_binder, convert_binder])
        self.db.commit()
        for binder in (rename_binder, convert_binder):
            url = f"/api/sort/binders/{binder.id}"
            self.assertEqual(client.patch(url, json={"pages": {"1": "fire"}, "protected": True}).status_code, 200)
        renamed = client.put(f"/api/binders/{rename_binder.id}", json={"name": "Still a binder"})
        self.assertEqual(renamed.status_code, 200)
        self.db.refresh(rename_binder)
        self.assertEqual(rename_binder.page_sections, {"1": "fire"})
        self.assertTrue(rename_binder.sort_protected)
        changed = client.put(f"/api/binders/{convert_binder.id}", json={"binder_type": "wishlist"})
        self.assertEqual(changed.status_code, 200)
        self.db.refresh(convert_binder)
        self.assertIsNone(convert_binder.page_sections)
        self.assertFalse(convert_binder.sort_protected)
        # The convert-to-planned endpoint clears marks too.
        third = Binder(name="Convert endpoint", binder_type="collection", user_id=self.user.id,
                       layout_pages=2, layout_rows=3, layout_columns=3)
        self.db.add(third)
        self.db.commit()
        client.patch(f"/api/sort/binders/{third.id}", json={"pages": {"1": "water"}, "protected": True})
        converted = client.post(f"/api/binders/{third.id}/convert-to-wishlist")
        self.assertEqual(converted.status_code, 200)
        self.db.refresh(third)
        self.assertIsNone(third.page_sections)
        self.assertFalse(third.sort_protected)

    def test_disabled_feature_payloads_match_stored_fixture(self):
        client = self.client()
        actual = collect_payloads(client, self.binder.id)
        fixture = json.loads(FIXTURE_PATH.read_text(encoding="utf-8"))
        self.assertEqual(actual, fixture)
        # No sort keys leak into existing or public payloads.
        serialized = json.dumps(actual)
        for key in ("page_sections", "sort_protected", "sort_state"):
            self.assertNotIn(key, serialized)
        self.assertEqual(actual["layout"]["layout"], {
            "page_count": 4, "rows": 3, "columns": 4, "first_page_single": False,
        })


def collect_payloads(client, binder_id):
    return {
        "binders": client.get("/api/binders/").json(),
        "layout": client.get(f"/api/binders/{binder_id}/layout").json(),
        "public_binder": client.get("/api/public/profiles/sort-owner/binders/" + str(binder_id)).json(),
        "public_layout": client.get(f"/api/public/profiles/sort-owner/binders/{binder_id}/layout").json(),
        "locations": client.get("/api/cards/sample-1_en/locations").json(),
    }


def build_disabled_payloads():
    """Build the fixture payloads from deterministic placeholder data."""
    engine = create_engine(
        "sqlite:///:memory:", connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )

    @event.listens_for(engine, "connect")
    def foreign_keys(conn, _record):
        conn.execute("PRAGMA foreign_keys=ON")

    Base.metadata.create_all(engine)
    db = sessionmaker(bind=engine, autoflush=False)()
    try:
        user = User(
            username="sort-owner", hashed_password="x", is_active=True,
            is_profile_public=True, public_handle="sort-owner", wishlist_visibility="private",
        )
        card = Card(
            id="sample-1_en", tcg_card_id="sample-1", name="Sample Fire",
            supertype="Pokémon", types=["Fire"], dex_ids=[4], lang="en",
            images_small="https://example.com/sample.png",
            images_large="https://example.com/sample-large.png",
        )
        db.add_all([user, card])
        db.flush()
        binder = Binder(
            name="Red", color="#EE1515", binder_type="collection", user_id=user.id,
            layout_pages=4, layout_rows=3, layout_columns=4,
            is_public=True, show_wishes=True,
            created_at=datetime.datetime(2026, 1, 2, 3, 4, 5),
            updated_at=datetime.datetime(2026, 1, 2, 3, 4, 5),
        )
        planned = Binder(
            name="Planned", binder_type="wishlist", user_id=user.id,
            created_at=datetime.datetime(2026, 1, 2, 3, 4, 6),
            updated_at=datetime.datetime(2026, 1, 2, 3, 4, 6),
        )
        no_layout = Binder(
            name="No pages", binder_type="collection", user_id=user.id,
            created_at=datetime.datetime(2026, 1, 2, 3, 4, 7),
            updated_at=datetime.datetime(2026, 1, 2, 3, 4, 7),
        )
        item = CollectionItem(
            user_id=user.id, card_id=card.id, quantity=2,
            variant="Normal", condition="NM",
            added_at=datetime.datetime(2026, 1, 2, 3, 4, 5),
        )
        db.add_all([binder, planned, no_layout, item])
        db.flush()
        entry = BinderCard(
            binder_id=binder.id, card_id=card.id,
            collection_item_id=item.id, required_quantity=2,
            added_at=datetime.datetime(2026, 1, 2, 3, 4, 5),
        )
        db.add(entry)
        db.flush()
        db.add_all([
            BinderPlacement(
                id="11111111-1111-4111-8111-111111111111",
                binder_id=binder.id, binder_card_id=entry.id, page=1, slot=1,
            ),
            BinderWish(
                id="22222222-2222-4222-8222-222222222222",
                binder_id=binder.id, page=2, slot=1, card_id=card.id,
            ),
            Setting(key="public_profiles_enabled", value="true"),
        ])
        db.commit()
        app = FastAPI()
        app.include_router(binders_router, prefix="/api/binders")
        app.include_router(cards_router, prefix="/api/cards")
        app.include_router(public_router, prefix="/api/public")
        app.dependency_overrides[get_db] = lambda: db
        app.dependency_overrides[get_current_user] = lambda: user
        return collect_payloads(TestClient(app), binder.id)
    finally:
        db.close()
        engine.dispose()


@unittest.skipUnless(SORT_TEST_DEPS, "Backend dependencies are not installed in this lightweight test environment")
class SortMigrationSqliteTests(unittest.TestCase):
    def test_legacy_sqlite_schema_adds_columns_twice_and_keeps_marks_and_placements(self):
        engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)

        @event.listens_for(engine, "connect")
        def foreign_keys(conn, _record):
            conn.execute("PRAGMA foreign_keys=ON")

        Base.metadata.create_all(engine)
        db = sessionmaker(bind=engine)()
        with engine.begin() as conn:
            conn.execute(text("ALTER TABLE binders DROP COLUMN page_sections"))
            conn.execute(text("ALTER TABLE binders DROP COLUMN sort_protected"))
        self.assertNotIn("page_sections", {c["name"] for c in inspect(engine).get_columns("binders")})
        migrate_binder_layout_schema(engine)
        columns = {c["name"] for c in inspect(engine).get_columns("binders")}
        self.assertIn("page_sections", columns)
        self.assertIn("sort_protected", columns)
        user = User(username="legacy-owner", hashed_password="x", is_active=True)
        card = Card(id="legacy-1_en", name="Legacy", lang="en")
        db.add_all([user, card])
        db.flush()
        binder = Binder(name="Legacy", user_id=user.id, binder_type="collection",
                        layout_pages=2, layout_rows=3, layout_columns=3,
                        page_sections={"1": "fire"}, sort_protected=True)
        item = CollectionItem(user_id=user.id, card_id=card.id, quantity=1, variant="Normal")
        db.add_all([binder, item])
        db.flush()
        entry = BinderCard(binder_id=binder.id, card_id=card.id, collection_item_id=item.id, required_quantity=1)
        db.add(entry)
        db.flush()
        db.add(BinderPlacement(id="33333333-3333-4333-8333-333333333333",
                               binder_id=binder.id, binder_card_id=entry.id, page=1, slot=1))
        db.commit()
        binder_id = binder.id
        before_marks = db.get(Binder, binder_id).page_sections
        before_protected = db.get(Binder, binder_id).sort_protected
        before_placements = db.query(BinderPlacement.binder_id, BinderPlacement.page, BinderPlacement.slot).all()
        db.close()
        migrate_binder_layout_schema(engine)
        migrate_binder_layout_schema(engine)
        db = sessionmaker(bind=engine)()
        try:
            self.assertEqual(db.get(Binder, binder_id).page_sections, before_marks)
            self.assertEqual(db.get(Binder, binder_id).sort_protected, before_protected)
            self.assertEqual(
                db.query(BinderPlacement.binder_id, BinderPlacement.page, BinderPlacement.slot).all(),
                before_placements,
            )
        finally:
            db.close()
            engine.dispose()

    def test_scan_job_model_has_nullable_sort_state(self):
        from models import ScanJob
        column = ScanJob.__table__.c.sort_state
        self.assertTrue(column.nullable)
        self.assertEqual(ScanJob.__tablename__, "scan_jobs")


if __name__ == "__main__":
    unittest.main()
