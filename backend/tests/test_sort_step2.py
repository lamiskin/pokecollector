"""Step 2 sort new cards: setup, owned copies, comparison, verdicts and state.

Placeholder data only; SQLite in memory; nothing touches the network or an
instance database.
"""
import datetime
import json
import types
import unittest

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user
    from api.scan_jobs import _job_payload
    from api.settings import DEDICATED_ENDPOINT_KEYS, _get_user_settings, _refuse_dedicated_setting
    from api.sort_cards import router as sort_router
    from database import Base, get_db
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
        ScanJob, ScanJobItem, User, UserSetting,
    )
    from services import binder_wishes
    from services.binder_places import (
        find_places, load_binder_world, room,
    )
    from services.card_match import same_name
    from services.card_sections import evolution_lines_by_id
    from services.sort_compare import (
        available_finishes, better_new_copy, compare_new_to_owned,
        finish_verdicts, needs_finish_question, verdict_for_copies,
    )
    from services.sort_copies import load_owned_copies
    from services.sort_setup import normalize_sort_setup
    from services.sort_state import merge_choices, new_sort_state, normalize_sort_state

    STEP2_DEPS = True
except ModuleNotFoundError:
    STEP2_DEPS = False


def _card_fields(card_id="placeholder-1_en", name="Placeholder Card", **overrides):
    fields = {
        "id": card_id,
        "tcg_card_id": card_id.rsplit("_", 1)[0],
        "name": name,
        "supertype": "Pokémon",
        "trainer_type": None,
        "types": ["Fire"],
        "dex_ids": [4],
        "pokedex_entry_ids": None,
        "suffix": None,
        "stage": None,
        "lang": "en",
        "is_custom": False,
        "rarity": "Rare",
    }
    fields.update(overrides)
    return fields


def _new_facts(rarity="Rare", variant="Normal", condition="NM"):
    return {"rarity": rarity, "variant": variant, "condition": condition}


def _owned_facts(rarity="Rare", variant="Normal", condition="NM", movable=True, copy_id="copy-1"):
    return {
        "rarity": rarity, "variant": variant, "condition": condition,
        "movable": movable, "copy_id": copy_id,
    }


@unittest.skipUnless(STEP2_DEPS, "backend test dependencies are not installed")
class SortCompareTests(unittest.TestCase):
    def test_better_and_worse_verdicts_and_mixed(self):
        new = _new_facts("Rare", "Holo", "NM")
        self.assertEqual(compare_new_to_owned(new, _owned_facts("Rare", "Normal", "NM")), "swap")
        self.assertEqual(compare_new_to_owned(_owned_facts("Rare", "Normal", "NM"), new), "keep")
        self.assertEqual(compare_new_to_owned(new, _new_facts("Rare", "Holo", "NM")), "same")
        self.assertEqual(compare_new_to_owned(new, _owned_facts("Common", "Holo", "NM")), "swap")
        # Better rarity, worse condition: mixed -> ask.
        self.assertEqual(
            compare_new_to_owned(_new_facts("Rare", "Normal", "MP"), _owned_facts("Common", "Normal", "NM")),
            "ask",
        )

    def test_unknown_rarity_differing_and_first_edition_ask(self):
        self.assertEqual(
            compare_new_to_owned(_new_facts("Made Up", "Normal", "NM"), _owned_facts("Rare", "Normal", "NM")),
            "ask",
        )
        self.assertEqual(
            compare_new_to_owned(_new_facts("Rare", "First Edition", "NM"), _owned_facts("Rare", "Holo", "NM")),
            "ask",
        )
        self.assertEqual(
            compare_new_to_owned(_new_facts("Rare", "Holo", "NM"), _owned_facts("Rare", "First Edition", "NM")),
            "ask",
        )
        self.assertEqual(
            compare_new_to_owned(_new_facts("Rare", "First Edition", "NM"), _owned_facts("Rare", "First Edition", "NM")),
            "same",
        )
        self.assertEqual(
            compare_new_to_owned(_new_facts("Rare", "Holo", "Mint"), _owned_facts("Rare", "Normal", "NM")),
            "swap",
        )
        self.assertEqual(
            compare_new_to_owned(_new_facts("Rare", "Normal", "LP"), _owned_facts("Rare", "Normal", "NM")),
            "keep",
        )

    def test_verdict_for_copies_handles_none_several_and_protected(self):
        new = _new_facts("Rare", "Holo", "NM")
        self.assertEqual(verdict_for_copies(new, [])["verdict"], "new")
        one = verdict_for_copies(new, [_owned_facts("Rare", "Normal", "NM")])
        self.assertEqual(one["verdict"], "swap")
        several = verdict_for_copies(
            new,
            [
                _owned_facts("Rare", "Normal", "NM", copy_id="a"),
                _owned_facts("Common", "Normal", "NM", copy_id="b"),
            ],
        )
        self.assertEqual((several["verdict"], several["question"]), ("ask", "choose_copy"))
        self.assertEqual(len(several["copies"]), 2)

        protected = verdict_for_copies(
            new,
            [_owned_facts("Rare", "Normal", "NM", movable=False, copy_id="p")],
        )
        # Protected copy counts as owned but never swaps; better new asks keep both.
        self.assertEqual((protected["verdict"], protected["question"]), ("ask", "keep_both"))
        worse = verdict_for_copies(
            _new_facts("Common", "Normal", "NM"),
            [_owned_facts("Rare", "Holo", "Mint", movable=False)],
        )
        self.assertEqual((worse["verdict"], worse["question"]), ("keep", None))
        real_deck = verdict_for_copies(
            new,
            [_owned_facts("Rare", "Normal", "NM", movable=False)],
        )
        self.assertNotEqual(real_deck["verdict"], "swap")

    def test_finish_question_only_when_several_finishes_give_different_verdicts(self):
        card = types.SimpleNamespace(
            variants_normal=True, variants_reverse=True, variants_holo=False,
            variants_first_edition=False,
        )
        self.assertEqual(available_finishes(card), ["Normal", "Reverse Holo"])
        owned = [_owned_facts("Rare", "Normal", "NM")]
        self.assertTrue(needs_finish_question(_new_facts("Rare"), owned, ["Normal", "Reverse Holo"]))
        self.assertEqual(
            finish_verdicts(_new_facts("Rare"), owned, ["Normal", "Reverse Holo"]),
            {"Normal": "same", "Reverse Holo": "swap"},
        )
        self.assertFalse(needs_finish_question(_new_facts("Rare"), owned, ["Normal"]))
        # Both finishes give the same verdict: no question.
        self.assertFalse(needs_finish_question(_new_facts("Rare"), [], ["Normal", "Reverse Holo"]))
        same_verdict_owned = [_owned_facts("Common", "Normal", "MP")]
        # Both Normal and Reverse Holo are at least as good and better somewhere.
        self.assertEqual(
            finish_verdicts(_new_facts("Rare"), same_verdict_owned, ["Normal", "Reverse Holo"]),
            {"Normal": "swap", "Reverse Holo": "swap"},
        )
        self.assertFalse(needs_finish_question(_new_facts("Rare"), same_verdict_owned, ["Normal", "Reverse Holo"]))

    def test_two_new_copies_better_one_continues_and_unclear_asks(self):
        better = _new_facts("Rare", "Holo", "NM")
        worse = _new_facts("Rare", "Normal", "NM")
        self.assertEqual(better_new_copy(better, worse), "first")
        self.assertEqual(better_new_copy(worse, better), "second")
        self.assertEqual(better_new_copy(better, dict(better)), "first")

    def test_actual_copies_finder_fix_room_counts_pairs_only_and_no_singles(self):
        def binder(binder_id, columns=4, rows=3, marks=None):
            return {
                "id": binder_id,
                "protected": False,
                "layout": {"page_count": 4, "rows": rows, "columns": columns},
                "pages": dict(marks or {}),
            }

        def placement(binder_id, page, slot, card_id, section, shape):
            return {
                "binder_id": binder_id, "page": page, "slot": slot,
                "card_id": card_id, "section": section, "shape": shape,
            }

        # Pair page: occupied slots 1 and 2 leave five free pairs in a 4x3 page.
        pair_world = {
            "binders": [binder(1, marks={1: "items"})],
            "placements": [
                placement(1, 1, 1, "a", "items", 2),
                placement(1, 1, 2, "b", "items", 2),
            ],
            "wishes": [],
        }
        self.assertEqual(room(pair_world, "items"), 5)
        # Single page: no whole-family place at all.
        single_world = {
            "binders": [binder(1, columns=3, marks={1: "items"})],
            "placements": [placement(1, 1, 1, "a", "items", 1)],
            "wishes": [],
        }
        self.assertEqual(room(single_world, "items"), 0)

    def test_actual_copies_finder_does_not_treat_another_copy_as_free(self):
        def binder():
            return {
                "id": 1, "protected": False,
                "layout": {"page_count": 4, "rows": 3, "columns": 4},
                "pages": {"1": "items"},
            }

        def pocket(page, slot, placement_id=None, binder_card_id=None):
            location = {"kind": "pocket", "binder_id": 1, "page": page, "slot": slot}
            if placement_id is not None:
                location["placement_id"] = placement_id
            if binder_card_id is not None:
                location["binder_card_id"] = binder_card_id
            return location

        def world(placements):
            return {"binders": [binder()], "placements": placements, "wishes": []}

        # A new card whose catalogue id matches a copy already in slot 1.
        unit = {
            "id": "card:shared-card", "position": 0, "section": "items",
            "lang": "en", "line": None, "member_key": "shared-card",
            "cards": [{
                "id": "shared-card", "name": "Shared", "member_key": "shared-card",
                "is_new": True, "location": None,
            }],
        }
        placements = [
            {"binder_id": 1, "page": 1, "slot": 1, "card_id": "shared-card",
             "section": "items", "shape": 1, "member_key": "shared-card",
             "placement_id": "other-p", "binder_card_id": 99},
        ]
        result = find_places(world(placements), [unit])[unit["id"]]
        self.assertEqual(result["place"]["slots"], [2])
        self.assertEqual(result["place"]["moves"], [])

        # Same slot coordinates but a different physical copy identity: the
        # unit's own copy is slot 1 according to its location ids, while the
        # placement record with the same card_id is a different physical copy.
        unit2 = {
            "id": "card:shared-card-2",
            "position": 0, "section": "items",
            "lang": "en", "line": None, "member_key": "shared-card",
            "cards": [{
                "id": "shared-card", "name": "Shared", "member_key": "shared-card",
                "is_new": False, "location": pocket(1, 1, placement_id="unit-p", binder_card_id=11),
            }],
        }
        placements2 = [
            {"binder_id": 1, "page": 1, "slot": 1, "card_id": "shared-card",
             "section": "items", "shape": 1, "member_key": "shared-card",
             "placement_id": "other-p", "binder_card_id": 99},
        ]
        result2 = find_places(world(placements2), [unit2])[unit2["id"]]
        self.assertEqual(result2["place"]["slots"], [2])


@unittest.skipUnless(STEP2_DEPS, "backend test dependencies are not installed")
class SortOwnedCopiesTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )

        @event.listens_for(self.engine, "connect")
        def foreign_keys(conn, _record):
            conn.execute("PRAGMA foreign_keys=ON")

        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine, autoflush=False)()
        self.user = User(username="step2-owner", hashed_password="x", is_active=True)
        self.other = User(username="step2-other", hashed_password="x", is_active=True)
        self.db.add_all([self.user, self.other])
        self.db.flush()
        self.card = Card(**_card_fields())
        self.db.add(self.card)
        self.db.flush()
        self.hold = Binder(
            name="Hold", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
        )
        self.red = Binder(
            name="Red", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "fire"},
        )
        self.box = Binder(
            name="Box", user_id=self.user.id, binder_type="collection",
        )
        self.protected = Binder(
            name="Protected", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            sort_protected=True,
        )
        self.deck = Binder(
            name="Real Deck", user_id=self.user.id, binder_type="physical_deck",
        )
        self.db.add_all([self.hold, self.red, self.box, self.protected, self.deck])
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def test_copies_are_listed_by_location_and_starting_binder_is_excluded(self):
        item = CollectionItem(
            user_id=self.user.id, card_id=self.card.id, quantity=6,
            variant="Normal", condition="NM", lang="en",
        )
        self.db.add(item)
        self.db.flush()
        red_entry = BinderCard(
            binder_id=self.red.id, card_id=self.card.id,
            collection_item_id=item.id, required_quantity=2,
        )
        protected_entry = BinderCard(
            binder_id=self.protected.id, card_id=self.card.id,
            collection_item_id=item.id, required_quantity=1,
        )
        deck_entry = BinderCard(
            binder_id=self.deck.id, card_id=self.card.id,
            collection_item_id=item.id, required_quantity=1,
        )
        hold_entry = BinderCard(
            binder_id=self.hold.id, card_id=self.card.id,
            collection_item_id=item.id, required_quantity=1,
        )
        self.db.add_all([red_entry, protected_entry, deck_entry, hold_entry])
        self.db.flush()
        self.db.add(BinderPlacement(
            id="11111111-1111-4111-8111-111111111111",
            binder_id=self.red.id, binder_card_id=red_entry.id, page=1, slot=1,
        ))
        self.db.commit()
        copies = load_owned_copies(self.db, self.user.id, start_binder_id=self.hold.id)
        kinds = sorted(copy["location"]["kind"] for copy in copies)
        self.assertEqual(kinds, ["none", "not_placed", "pocket", "protected", "real_deck"])
        by_kind = {copy["location"]["kind"]: copy for copy in copies}
        self.assertTrue(by_kind["pocket"]["movable"])
        self.assertTrue(by_kind["not_placed"]["movable"])
        self.assertTrue(by_kind["none"]["movable"])
        self.assertFalse(by_kind["protected"]["movable"])
        self.assertFalse(by_kind["real_deck"]["movable"])
        self.assertEqual(by_kind["pocket"]["location"]["binder_name"], "Red")
        self.assertEqual(by_kind["pocket"]["location"]["page"], 1)
        # The starting binder copy is not reported at all.
        self.assertNotIn(self.hold.id, [c["location"].get("binder_id") for c in copies])
        # Without excluding the starting binder, its copy appears too.
        all_copies = load_owned_copies(self.db, self.user.id)
        self.assertEqual(len(all_copies), 6)
        self.assertEqual(
            len([c for c in all_copies if c["location"].get("binder_id") == self.hold.id]), 1
        )

    def test_loader_queries_are_fixed_and_same_name_ignores_case_and_apostrophe(self):
        item = CollectionItem(
            user_id=self.user.id, card_id=self.card.id, quantity=1,
            variant="Normal", condition="NM", lang="en",
        )
        self.db.add(item)
        self.db.commit()
        statements = []

        def count(conn, cursor, statement, parameters, context, executemany):
            statements.append(statement)

        event.listen(self.engine, "before_cursor_execute", count)
        try:
            load_owned_copies(self.db, self.user.id)
            count_after = len(statements)
        finally:
            event.remove(self.engine, "before_cursor_execute", count)
        self.assertLessEqual(count_after, 4)

        curly = types.SimpleNamespace(lang="en", name="Farfetch\u2019d")
        straight = types.SimpleNamespace(lang="en", name="  farfetch'd ")
        self.assertTrue(same_name(curly, straight))
        self.assertFalse(same_name(curly, types.SimpleNamespace(lang="ja", name="Farfetch\u2019d")))
        self.assertFalse(same_name(curly, types.SimpleNamespace(lang="en", name="Farfetch")))
        # The moved helper is the one binder wishes use.
        self.assertIs(binder_wishes._same_name, same_name)
        wish = types.SimpleNamespace(
            rule="name",
            card=types.SimpleNamespace(
                name="Farfetch\u2019d", lang="en", is_custom=False,
                set_id=None, dex_ids=[],
            ),
        )
        self.assertTrue(binder_wishes._follows_rule(
            wish, types.SimpleNamespace(name="farfetch'd", lang="en", is_custom=False, set_id=None, dex_ids=[]),
        ))
        self.assertFalse(binder_wishes._follows_rule(
            wish, types.SimpleNamespace(name="farfetch'd", lang="ja", is_custom=False, set_id=None, dex_ids=[]),
        ))

    def test_verdict_counts_protected_copy_as_owned_but_unprotected_allows_swap(self):
        new = _new_facts("Rare", "Holo", "NM")
        base_copy = {
            "item_id": 1, "card_id": self.card.id, "name": "Placeholder Card",
            "lang": "en", "rarity": "Rare", "variant": "Normal", "condition": "NM",
        }
        protected_copy = {
            **base_copy, "copy_id": "p", "movable": False,
            "location": {"kind": "protected", "binder_id": self.protected.id},
        }
        red_copy = {
            **base_copy, "copy_id": "r", "movable": True,
            "location": {"kind": "pocket", "binder_id": self.red.id, "page": 1, "slot": 1},
        }
        protected_result = verdict_for_copies(new, [protected_copy])
        self.assertEqual(protected_result["verdict"], "ask")
        self.assertEqual(protected_result["question"], "keep_both")
        self.assertNotEqual(protected_result["verdict"], "swap")
        red_result = verdict_for_copies(new, [red_copy])
        self.assertEqual(red_result["verdict"], "swap")
        # English and Japanese versions are different cards; a second English is not new.
        self.assertFalse(same_name(
            types.SimpleNamespace(lang="en", name="Placeholder Card"),
            types.SimpleNamespace(lang="ja", name="Placeholder Card"),
        ))
        self.assertTrue(same_name(
            types.SimpleNamespace(lang="en", name="Placeholder Card"),
            types.SimpleNamespace(lang="en", name="placeholder card"),
        ))

    def test_dex_only_wish_matches_a_japanese_family_and_counts_owned_across_languages(self):
        # Japanese owned Eevee-line member (dex 134) and a Japanese new Eevee (133).
        owned = Card(**_card_fields(
            card_id="placeholder-134_ja", name="Placeholder Water", lang="ja",
            types=["Water"], dex_ids=[134],
        ))
        binder = Binder(
            name="Japanese Fire", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "colorless"},
        )
        self.db.add_all([owned, binder])
        self.db.flush()
        item = CollectionItem(
            user_id=self.user.id, card_id=owned.id, quantity=1,
            variant="Normal", condition="NM", lang="ja",
        )
        self.db.add(item)
        self.db.commit()
        self.db.add(BinderWish(
            id="22222222-2222-4222-8222-222222222222",
            binder_id=binder.id, page=1, slot=1, dex_id=133, rule="normal",
        ))
        self.db.commit()
        loaded = load_binder_world(self.db, self.user.id)
        wish = loaded["wishes"][0]
        self.assertEqual(wish.get("family_line"), "133")
        self.assertIsNone(wish.get("lang"))
        # The family has several members; the Japanese owned one widens the wish.
        self.assertEqual(wish["shape"], 2)

        line = evolution_lines_by_id()["133"]
        unit = {
            "id": "line:133:ja",
            "position": 0,
            "section": line["section"],
            "lang": "ja",
            "line": line,
            "cards": [{
                "id": "placeholder-133_ja", "name": "Placeholder Ja",
                "member_key": "133", "is_new": True, "location": None,
            }],
            "wanted": [],
        }
        result = find_places(loaded, [unit])[unit["id"]]
        # The wish at slot 1 belongs to this family regardless of language.
        self.assertEqual(result["place"]["binder_id"], binder.id)
        self.assertEqual(result["place"]["slots"][0], 1)
        self.assertEqual(result["place"]["moves"], [])

    def test_same_name_helper_is_shared_not_duplicated(self):
        with open(
            __file__.rsplit("/tests/", 1)[0] + "/services/binder_wishes.py",
            encoding="utf-8",
        ) as handle:
            source = handle.read()
        self.assertNotIn("def _same_name", source)


@unittest.skipUnless(STEP2_DEPS, "backend test dependencies are not installed")
class SortSetupAndStateApiTests(unittest.TestCase):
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
        self.user = User(username="api-owner", hashed_password="x", is_active=True)
        self.other = User(username="api-other", hashed_password="x", is_active=True)
        self.db.add_all([self.user, self.other])
        self.db.flush()
        self.card = Card(**_card_fields(
            card_id="fire-4_en", name="Placeholder Fire", rarity="Rare",
            dex_ids=[4], types=["Fire"],
        ))
        self.db.add(self.card)
        self.db.flush()
        self.hold = Binder(
            name="Hold", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
        )
        self.box = Binder(
            name="Singles Box", user_id=self.user.id, binder_type="collection",
        )
        self.red = Binder(
            name="Red", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            page_sections={"1": "fire"},
        )
        self.protected = Binder(
            name="Protected", user_id=self.user.id, binder_type="collection",
            layout_pages=4, layout_rows=3, layout_columns=4,
            sort_protected=True,
        )
        self.deck = Binder(
            name="Deck", user_id=self.user.id, binder_type="physical_deck",
        )
        self.other_binder = Binder(
            name="Other", user_id=self.other.id, binder_type="collection",
        )
        self.db.add_all([self.hold, self.box, self.red, self.protected, self.deck, self.other_binder])
        self.db.commit()
        self.app = FastAPI()
        self.app.include_router(sort_router, prefix="/api/sort")

        def session():
            db = self.Session()
            try:
                yield db
            finally:
                db.close()

        self.app.dependency_overrides[get_db] = session
        self.app.dependency_overrides[get_current_user] = lambda: self.user

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def make_job(self, user=None, card=None, position=0, **overrides):
        now = datetime.datetime.utcnow()
        job = ScanJob(
            user_id=(user or self.user).id, status="done",
            created_at=now, updated_at=now, expires_at=now + datetime.timedelta(days=14),
            **overrides,
        )
        self.db.add(job)
        self.db.flush()
        target = card or self.card
        item = ScanJobItem(
            job_id=job.id, user_id=job.user_id, position=position,
            status="done", byte_size=100, confirmed_card_id=target.id,
            matches=[{"id": target.id, "tcg_card_id": target.tcg_card_id}],
            recognized={"_agreement": {"agrees": True, "cardId": target.id}},
            capture_defaults={"variant": "Normal", "condition": "NM"},
        )
        self.db.add(item)
        self.db.commit()
        self.db.refresh(job)
        return job, item

    def test_setup_normalisation_and_defaults(self):
        empty = normalize_sort_setup({})
        self.assertEqual(empty, {
            "holdBinderId": None, "boxBinderId": None,
            "variant": None, "condition": "NM", "room": 4,
            "special": {
                "enabled": False, "ex": True, "rare": True, "art": True,
                "ace": True, "pikachu": True, "holo": True,
            },
            "character": False,
            "regional": False,
            "wholeFamilies": False,
        })
        normalized = normalize_sort_setup({
            "holdBinderId": "5", "boxBinderId": 6, "variant": "Holo",
            "condition": "LP", "room": "8", "extra": "drop",
        })
        self.assertEqual(normalized, {
            "holdBinderId": 5, "boxBinderId": 6, "variant": "Holo",
            "condition": "LP", "room": 8,
            "special": {
                "enabled": False, "ex": True, "rare": True, "art": True,
                "ace": True, "pikachu": True, "holo": True,
            },
            "character": False,
            "regional": False,
            "wholeFamilies": False,
        })
        bad = normalize_sort_setup({
            "holdBinderId": True, "boxBinderId": "-2", "variant": "Sparkle",
            "condition": "Perfect", "room": 7,
        })
        self.assertEqual(bad, empty)
        for condition in ("Mint", "NM", "LP", "MP", "HP"):
            self.assertEqual(normalize_sort_setup({"condition": condition})["condition"], condition)
        for room in ("", "4", "12", 12):
            self.assertEqual(normalize_sort_setup({"room": room})["room"], 4 if room == "" else int(room))

    def test_setup_api_saves_normalised_per_user_and_validates_binders(self):
        client = TestClient(self.app)
        response = client.get("/api/sort/setup")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["cache-control"], "no-store")
        self.assertEqual(response.json(), normalize_sort_setup({}))
        valid = {
            "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
            "variant": "Normal", "condition": "NM", "room": 8,
        }
        saved = client.put("/api/sort/setup", json={**valid, "extra": "ignored"})
        self.assertEqual(saved.status_code, 200)
        self.assertEqual(saved.headers["cache-control"], "no-store")
        self.assertEqual(saved.json(), {
            "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
            "variant": "Normal", "condition": "NM", "room": 8,
            "special": {
                "enabled": False, "ex": True, "rare": True, "art": True,
                "ace": True, "pikachu": True, "holo": True,
            },
            "character": False,
            "regional": False,
            "wholeFamilies": False,
        })
        self.assertEqual(client.get("/api/sort/setup").json()["room"], 8)
        # Another collector has no saved setup.
        self.app.dependency_overrides[get_current_user] = lambda: self.other
        self.assertEqual(client.get("/api/sort/setup").json(), normalize_sort_setup({}))
        self.app.dependency_overrides[get_current_user] = lambda: self.user
        self.assertEqual(
            client.put("/api/sort/setup", json={**valid, "holdBinderId": self.box.id}).status_code,
            422,
        )
        # Marked, protected, planned/real-deck and another user's binder are refused.
        for binder_id in (self.red.id, self.protected.id, self.deck.id):
            with self.subTest(binder_id=binder_id):
                self.assertEqual(
                    client.put("/api/sort/setup", json={**valid, "boxBinderId": binder_id}).status_code,
                    422,
                )
        self.assertEqual(
            client.put("/api/sort/setup", json={**valid, "holdBinderId": self.other_binder.id}).status_code,
            404,
        )
        self.assertEqual(
            client.put("/api/sort/setup", json={"holdBinderId": self.hold.id}).status_code,
            422,
        )

    def test_setup_key_is_dedicated_and_hidden_from_generic_settings(self):
        self.assertIn("sort_cards_setup", DEDICATED_ENDPOINT_KEYS)
        with self.assertRaises(Exception) as raised:
            _refuse_dedicated_setting("sort_cards_setup")
        self.assertEqual(getattr(raised.exception, "status_code", None), 409)
        self.db.add(UserSetting(user_id=self.user.id, key="sort_cards_setup", value="{}"))
        self.db.commit()
        self.assertNotIn("sort_cards_setup", _get_user_settings(self.db, self.user.id))

    def test_setup_is_rechecked_on_every_use(self):
        client = TestClient(self.app)
        self.db.add(UserSetting(
            user_id=self.user.id, key="sort_cards_setup",
            value=json.dumps({
                "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
                "variant": "Normal", "condition": "NM", "room": 4,
            }),
        ))
        self.db.commit()
        job, _item = self.make_job()
        # Marking the starting binder after saving the setup refuses begin.
        self.hold.page_sections = {"1": "fire"}
        self.db.commit()
        refused = client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(refused.json()["detail"]["code"], "sort_setup_invalid")
        self.db.refresh(job)
        self.assertIsNone(job.sort_state)
        # A missing binder is refused too.
        self.hold.page_sections = None
        self.db.delete(self.box)
        self.db.commit()
        refused = client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(refused.status_code, 409)
        self.assertEqual(refused.json()["detail"]["reason"], "binder_missing")

    def test_begin_get_choices_and_one_open_sort_per_user(self):
        client = TestClient(self.app)
        self.db.add(UserSetting(
            user_id=self.user.id, key="sort_cards_setup",
            value=json.dumps({
                "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
                "variant": "Normal", "condition": "NM", "room": 4,
            }),
        ))
        # A copy already in the starting binder must not count as yours.
        item = CollectionItem(user_id=self.user.id, card_id=self.card.id, quantity=1,
                              variant="Normal", condition="NM", lang="en")
        self.db.add(item)
        self.db.flush()
        self.db.add(BinderCard(
            binder_id=self.hold.id, card_id=self.card.id,
            collection_item_id=item.id, required_quantity=1,
        ))
        job, scan_item = self.make_job()
        other_job, _ = self.make_job(position=0)
        self.db.commit()

        begun = client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(begun.status_code, 200)
        body = begun.json()
        self.assertEqual(body["rev"], 1)
        self.assertEqual(body["status"], "open")
        self.assertEqual(body["plan"], None)
        self.assertEqual(body["ticks"], {})
        self.assertEqual(body["choices"], {})
        self.assertEqual(len(body["items"]), 1)
        self.assertIn("verdicts", body)
        self.assertIn("questions", body)
        self.assertIn("places", body)
        verdict = body["verdicts"][str(scan_item.id)]
        self.assertEqual(verdict["verdict"], "new")
        # A lone family card gets no place promise here: the plan boxes it.
        self.assertIsNone(verdict["place"])
        self.assertEqual(verdict["unit_key"], "line:4:en")
        with self.Session() as db:
            stored = db.get(ScanJob, job.id)
            self.assertEqual(stored.sort_state["v"], 1)
            self.assertEqual(stored.sort_state["status"], "open")
            self.assertEqual(stored.sort_state["rev"], 1)
            self.assertEqual(stored.sort_state["choices"], {})
            self.assertIsNone(stored.sort_state["plan"])
            self.assertEqual(stored.sort_state["ticks"], {})
            self.assertNotIn("sort_state", _job_payload(db, stored))

        # begin is idempotent for the job that is already open.
        again = client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(again.status_code, 200)
        self.assertEqual(again.json()["rev"], 1)

        # A second job refuses with the open job's id.
        conflict = client.post(f"/api/sort/jobs/{other_job.id}/begin")
        self.assertEqual(conflict.status_code, 409)
        self.assertEqual(conflict.json()["detail"]["job_id"], job.id)
        with self.Session() as db:
            self.assertIsNone(db.get(ScanJob, other_job.id).sort_state)

        # GET returns the same view; a job without state is refused.
        fetched = client.get(f"/api/sort/jobs/{job.id}")
        self.assertEqual(fetched.status_code, 200)
        self.assertEqual(fetched.json()["rev"], 1)
        self.assertEqual(fetched.json()["verdicts"][str(scan_item.id)]["verdict"], "new")
        self.assertEqual(client.get(f"/api/sort/jobs/{other_job.id}").status_code, 409)
        self.assertEqual(client.get("/api/sort/jobs/999999").status_code, 404)

        # Choices merge and require the current revision.
        merged = client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": 1, "choices": {str(scan_item.id): {"variant": "Holo"}}},
        )
        self.assertEqual(merged.status_code, 200)
        self.assertEqual(merged.json()["rev"], 2)
        self.assertEqual(merged.json()["choices"][str(scan_item.id)], {"variant": "Holo"})
        merged_again = client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": 2, "choices": {str(scan_item.id): {"condition": "LP"}}},
        )
        self.assertEqual(merged_again.status_code, 200)
        choices = merged_again.json()["choices"]
        self.assertEqual(choices[str(scan_item.id)], {"variant": "Holo", "condition": "LP"})
        stale = client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": 2, "choices": {str(scan_item.id): {"condition": "MP"}}},
        )
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json()["detail"]["code"], "stale_rev")
        cleared = client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": 3, "choices": {str(scan_item.id): {"variant": None}}},
        )
        self.assertEqual(cleared.status_code, 200)
        self.assertNotIn("variant", cleared.json()["choices"][str(scan_item.id)])
        self.assertEqual(cleared.json()["choices"][str(scan_item.id)]["condition"], "LP")

        # Another collector cannot see or change this job.
        self.app.dependency_overrides[get_current_user] = lambda: self.other
        self.assertEqual(client.get(f"/api/sort/jobs/{job.id}").status_code, 404)
        self.assertEqual(client.post(f"/api/sort/jobs/{job.id}/begin").status_code, 404)
        self.assertEqual(
            client.put(
                f"/api/sort/jobs/{job.id}/choices",
                json={"rev": 4, "choices": {}},
            ).status_code,
            404,
        )
        self.app.dependency_overrides[get_current_user] = lambda: self.user

        # Closing the first sort lets another job begin.
        with self.Session() as db:
            stored = db.get(ScanJob, job.id)
            state = normalize_sort_state(stored.sort_state)
            state["status"] = "closed"
            stored.sort_state = state
            db.commit()
        closed_choices = client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": 4, "choices": {}},
        )
        self.assertEqual(closed_choices.status_code, 409)
        self.assertEqual(client.post(f"/api/sort/jobs/{other_job.id}/begin").status_code, 200)

    def test_get_reports_finish_question_copy_question_and_duplicate_stay(self):
        client = TestClient(self.app)
        self.db.add(UserSetting(
            user_id=self.user.id, key="sort_cards_setup",
            value=json.dumps({
                "holdBinderId": self.hold.id, "boxBinderId": self.box.id,
                "variant": None, "condition": "NM", "room": 4,
            }),
        ))
        card = Card(**_card_fields(
            card_id="finish-4_en", name="Finish Card", rarity="Rare",
            dex_ids=[4], types=["Fire"], variants_normal=True,
            variants_reverse=True, variants_holo=False, variants_first_edition=False,
        ))
        self.db.add(card)
        self.db.flush()
        # Owned Normal copy in the red binder: Normal is same, Reverse Holo swaps.
        item = CollectionItem(user_id=self.user.id, card_id=card.id, quantity=1,
                              variant="Normal", condition="NM", lang="en")
        self.db.add(item)
        self.db.flush()
        entry = BinderCard(
            binder_id=self.red.id, card_id=card.id,
            collection_item_id=item.id, required_quantity=1,
        )
        self.db.add(entry)
        self.db.flush()
        self.db.add(BinderPlacement(
            id="33333333-3333-4333-8333-333333333333",
            binder_id=self.red.id, binder_card_id=entry.id, page=1, slot=1,
        ))
        job, scan_item = self.make_job(card=card)
        # capture_defaults lacks variant -> finish is mixed.
        scan_item.capture_defaults = {"condition": "NM"}
        self.db.commit()
        begun = client.post(f"/api/sort/jobs/{job.id}/begin")
        self.assertEqual(begun.status_code, 200)
        body = begun.json()
        verdict = body["verdicts"][str(scan_item.id)]
        self.assertEqual((verdict["verdict"], verdict["question"]), ("ask", "finish"))
        self.assertIn("finish", [q["type"] for q in body["questions"]])
        finish_question = next(q for q in body["questions"] if q["type"] == "finish")
        self.assertEqual(
            {opt["variant"]: opt["verdict"] for opt in finish_question["options"]},
            {"Normal": "same", "Reverse Holo": "swap"},
        )
        # Choosing Normal resolves the finish and gives the plain verdict.
        chosen = client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": 1, "choices": {str(scan_item.id): {"variant": "Normal"}}},
        )
        self.assertEqual(chosen.status_code, 200)
        verdict2 = chosen.json()["verdicts"][str(scan_item.id)]
        self.assertEqual((verdict2["verdict"], verdict2["question"]), ("same", None))

        # Two of the same new card: the better one continues, worse stays.
        with self.Session() as db:
            stored = db.get(ScanJob, job.id)
            state = normalize_sort_state(stored.sort_state)
            state["status"] = "closed"
            stored.sort_state = state
            db.commit()
        job2, item_nm = self.make_job(position=0)
        item_better = ScanJobItem(
            job_id=job2.id, user_id=self.user.id, position=1,
            status="done", byte_size=100, confirmed_card_id=self.card.id,
            matches=[{"id": self.card.id, "tcg_card_id": self.card.tcg_card_id}],
            recognized={"_agreement": {"agrees": True, "cardId": self.card.id}},
            capture_defaults={"variant": "Normal", "condition": "Mint"},
        )
        self.db.add(item_better)
        self.db.commit()
        begun2 = client.post(f"/api/sort/jobs/{job2.id}/begin")
        self.assertEqual(begun2.status_code, 200)
        verdicts2 = begun2.json()["verdicts"]
        self.assertEqual(verdicts2[str(item_nm.id)]["verdict"], "stay")
        self.assertEqual(verdicts2[str(item_better.id)]["verdict"], "new")
        # Only the continuing card is placed.
        places2 = begun2.json()["places"]
        self.assertEqual(len(places2), 1)


if __name__ == "__main__":
    unittest.main()
