"""Step 1 place finder and loader tests using placeholder data only."""
import unittest
from pathlib import Path
from types import SimpleNamespace

try:
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from database import Base
    from models import Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem, User
    from services.binder_places import (
        find_places, load_binder_world, pocket_groups, room, shape_category, unit_key,
    )
    from services.card_sections import evolution_lines_by_id

    PLACES_TEST_DEPS = True
except ModuleNotFoundError:
    PLACES_TEST_DEPS = False


def binder(binder_id, pages=40, columns=4, rows=3, marks=None, protected=False):
    return {
        "id": binder_id,
        "protected": protected,
        "layout": {"page_count": pages, "rows": rows, "columns": columns},
        "pages": dict(marks or {}),
    }


def world(binders=None, placements=None, wishes=None):
    return {
        "binders": list(binders or []),
        "placements": list(placements or []),
        "wishes": list(wishes or []),
    }


def new_card(card_id, member_key=None, name=None, location=None):
    return {
        "id": card_id,
        "name": name or card_id,
        "member_key": str(member_key) if member_key is not None else None,
        "is_new": location is None,
        "location": location,
    }


def owned_card(card_id, member_key, location, name=None):
    return {
        "id": card_id,
        "name": name or card_id,
        "member_key": str(member_key) if member_key is not None else None,
        "is_new": False,
        "location": location,
    }


def pocket(binder_id, page, slot):
    return {"kind": "pocket", "binder_id": binder_id, "page": page, "slot": slot}


def single_unit(unit_id, section, card, position=0, member_key=None):
    return {
        "id": unit_id,
        "position": position,
        "section": section,
        "lang": "en",
        "line": None,
        "member_key": member_key or card.get("member_key") or card["id"],
        "cards": [card],
    }


def family_unit(line_id, cards, position=0, wanted=(), section=None, lang="en"):
    line = evolution_lines_by_id()[line_id]
    return {
        "id": unit_key(line_id, lang),
        "position": position,
        "section": section or line["section"],
        "lang": lang,
        "line": line,
        "cards": list(cards),
        "wanted": list(wanted),
    }


def placement(binder_id, page, slot, card_id, section, shape, member_key=None):
    return {
        "binder_id": binder_id, "page": page, "slot": slot,
        "card_id": card_id, "section": section, "shape": shape,
        "member_key": member_key,
    }


@unittest.skipUnless(PLACES_TEST_DEPS, "Backend dependencies are not installed in this lightweight test environment")
class SortPlaceGeometryTests(unittest.TestCase):
    def test_page_shapes_4_wide_and_3_wide(self):
        self.assertEqual(len(pocket_groups(3, 4)), 4)
        self.assertEqual(len(pocket_groups(2, 4)), 6)
        self.assertEqual(len(pocket_groups(1, 4)), 12)
        pairs_3 = pocket_groups(2, 3)
        self.assertEqual(pairs_3, [(1, 2), (4, 5), (7, 8)])
        self.assertEqual(len(pairs_3), 3)
        for group in pairs_3:
            self.assertNotEqual(set(group), {3, 4})
        eevee = pocket_groups(9, 3)
        self.assertEqual(eevee, [(1, 4, 7, 2, 5, 8, 3, 6, 9)])
        self.assertEqual(set(eevee[0]), set(range(1, 10)))
        self.assertEqual(shape_category(1), "single")
        self.assertEqual(shape_category(2), "pair")
        self.assertEqual(shape_category(3), "column")
        self.assertEqual(shape_category(9), "column")


@unittest.skipUnless(PLACES_TEST_DEPS, "Backend dependencies are not installed in this lightweight test environment")
class SortFinderTests(unittest.TestCase):
    def test_unmarked_page_is_never_a_place_until_marked(self):
        layout_world = world([binder(1, pages=20, columns=3, rows=3)])
        unit = single_unit("card:new-item", "items", new_card("new-item"))
        result = find_places(layout_world, [unit])[unit["id"]]
        self.assertTrue(result["full"])
        self.assertIsNone(result["place"])
        self.assertEqual(result["spare"], {"binder_id": 1, "page": 1})
        marked_world = world([binder(1, pages=20, columns=3, rows=3, marks={1: "items"})])
        result = find_places(marked_world, [unit])[unit["id"]]
        self.assertFalse(result["full"])
        self.assertEqual(result["place"]["binder_id"], 1)
        self.assertEqual(result["place"]["page"], 1)
        self.assertEqual(result["place"]["slots"], [1])
        self.assertEqual(result["place"]["moves"], [])

    def test_occupied_and_other_family_wished_pockets_are_skipped(self):
        occupied = world(
            [binder(1, pages=40, columns=4, rows=3, marks={1: "items"})],
            placements=[placement(1, 1, 1, "other-card", "items", 1)],
        )
        unit = single_unit("card:new-item", "items", new_card("new-item"))
        result = find_places(occupied, [unit])[unit["id"]]
        self.assertEqual(result["place"]["slots"], [2])
        freed = world([binder(1, pages=40, columns=4, rows=3, marks={1: "items"})])
        result = find_places(freed, [unit])[unit["id"]]
        self.assertEqual(result["place"]["slots"], [1])

        wished = world(
            [binder(1, pages=40, columns=4, rows=3, marks={1: "items"})],
            wishes=[{
                "binder_id": 1, "page": 1, "slot": 1, "section": "items", "shape": 1,
                "unit_key": "line:other:en", "member_key": "other-member",
            }],
        )
        result = find_places(wished, [unit])[unit["id"]]
        self.assertEqual(result["place"]["slots"], [2])
        own_wish = world(
            [binder(1, pages=40, columns=4, rows=3, marks={1: "items"})],
            wishes=[{
                "binder_id": 1, "page": 1, "slot": 1, "section": "items", "shape": 1,
                "unit_key": unit["id"], "member_key": unit["member_key"],
            }],
        )
        result = find_places(own_wish, [unit])[unit["id"]]
        self.assertEqual(result["place"]["slots"], [1])
        result = find_places(world([binder(1, pages=40, columns=4, rows=3, marks={1: "items"})]), [unit])[unit["id"]]
        self.assertEqual(result["place"]["slots"], [1])

    def test_protected_relative_blocks_without_moves_and_unprotected_moves(self):
        existing = owned_card("old-ratio", "20", pocket(1, 1, 5), name="Placeholder Raticate")
        cards = [new_card("new-rat", "19", name="Placeholder Rattata"), existing]
        unit = family_unit("19", cards)
        base_layout = [
            binder(1, pages=40, columns=4, rows=3,
                   marks={1: "colorless", 2: "colorless"}, protected=True),
        ]
        placements = [placement(1, 1, 5, "old-ratio", "colorless", 2, "20")]
        protected = find_places(world(base_layout, placements=placements), [unit])[unit["id"]]
        self.assertIsNone(protected["place"])
        self.assertEqual(protected["blocked_by"][0]["card_id"], "old-ratio")
        self.assertEqual(protected["blocked_by"][0]["reason"], "protected")
        self.assertNotIn("old-ratio", str(protected["place"]))

        unprotected_world = world(
            [binder(1, pages=40, columns=4, rows=3, marks={1: "colorless", 2: "colorless"})],
            placements=placements,
        )
        unprotected = find_places(unprotected_world, [unit])[unit["id"]]
        self.assertIsNotNone(unprotected["place"])
        self.assertEqual(unprotected["place"]["binder_id"], 1)
        self.assertIn("old-ratio", [move["card_id"] for move in unprotected["place"]["moves"]])

        unmarked_world = world(
            [binder(1, pages=40, columns=4, rows=3, marks={2: "colorless"})],
            placements=placements,
        )
        unmarked = find_places(unmarked_world, [unit])[unit["id"]]
        self.assertIsNone(unmarked["place"])
        self.assertEqual(unmarked["blocked_by"][0]["reason"], "unmarked")

    def test_protected_binder_with_no_relative_still_accepts_new_cards(self):
        protected_world = world([
            binder(1, pages=20, columns=3, rows=3, marks={1: "items"}, protected=True),
        ])
        unit = single_unit("card:new-item", "items", new_card("new-item"))
        result = find_places(protected_world, [unit])[unit["id"]]
        self.assertEqual(result["place"]["slots"], [1])

    def test_family_already_in_place_needs_zero_moves_even_on_mixed_page(self):
        cards = [
            owned_card("f4", "4", pocket(1, 1, 1), name="Placeholder Base"),
            owned_card("f5", "5", pocket(1, 1, 5), name="Placeholder Stage 1"),
            owned_card("f6", "6", pocket(1, 1, 9), name="Placeholder Stage 2"),
        ]
        unit = family_unit("4", cards)
        placements = [
            placement(1, 1, 1, "f4", "fire", 3, "4"),
            placement(1, 1, 5, "f5", "fire", 3, "5"),
            placement(1, 1, 9, "f6", "fire", 3, "6"),
            placement(1, 1, 2, "other", "fire", 1),
        ]
        page_world = world(
            [binder(1, pages=40, columns=4, rows=3, marks={1: "fire", 2: "fire"})],
            placements=placements,
        )
        result = find_places(page_world, [unit])[unit["id"]]
        self.assertEqual(result["place"]["binder_id"], 1)
        self.assertEqual(result["place"]["page"], 1)
        self.assertEqual(result["place"]["slots"], [1, 5, 9])
        self.assertEqual(result["place"]["moves"], [])
        self.assertFalse(result["full"])

    def test_eevee_nine_fit_one_empty_3x3_page_and_page_with_card_refused(self):
        line = evolution_lines_by_id()["133"]
        cards = [
            new_card(f"eevee-{index}", member[0], name=f"Placeholder {member[0]}")
            for index, member in enumerate(line["members"])
        ]
        self.assertEqual(len(cards), 9)
        unit = family_unit("133", cards)
        empty = world([binder(1, pages=20, columns=3, rows=3, marks={1: "colorless"})])
        result = find_places(empty, [unit])[unit["id"]]
        self.assertFalse(result["full"])
        self.assertEqual(result["place"]["page"], 1)
        self.assertEqual(set(result["place"]["slots"]), set(range(1, 10)))

        occupied = world(
            [binder(1, pages=20, columns=3, rows=3, marks={1: "colorless"})],
            placements=[placement(1, 1, 1, "other", "colorless", 1)],
        )
        refused = find_places(occupied, [unit])[unit["id"]]
        self.assertTrue(refused["full"])
        self.assertIsNone(refused["place"])

    def test_spare_page_has_no_cards_and_no_wishes(self):
        unit = single_unit("card:new-item", "items", new_card("new-item"))
        base = [binder(1, pages=20, columns=3, rows=3)]
        result = find_places(world(base), [unit])[unit["id"]]
        self.assertEqual(result["spare"], {"binder_id": 1, "page": 1})
        with_wish = world(
            base,
            wishes=[{
                "binder_id": 1, "page": 1, "slot": 1, "section": "items", "shape": 1,
                "unit_key": "line:other:en", "member_key": "other-member",
            }],
        )
        result = find_places(with_wish, [unit])[unit["id"]]
        self.assertEqual(result["spare"], {"binder_id": 1, "page": 2})
        only_one_page = world(
            [binder(1, pages=1, columns=3, rows=3)],
            wishes=[{
                "binder_id": 1, "page": 1, "slot": 1, "section": "items", "shape": 1,
                "unit_key": "line:other:en", "member_key": "other-member",
            }],
        )
        result = find_places(only_one_page, [unit])[unit["id"]]
        self.assertIsNone(result["spare"])
        two_binders = world([
            binder(1, pages=20, columns=3, rows=3),
            binder(2, pages=20, columns=3, rows=3, marks={1: "items", 2: "items"}),
        ])
        result = find_places(two_binders, [unit])[unit["id"]]
        self.assertEqual(result["spare"], {"binder_id": 2, "page": 3})

    def test_family_already_in_place_beats_empty_page_even_for_same_shape(self):
        cards = [
            new_card("f4", "4", name="Placeholder Base"),
            new_card("f5", "5", name="Placeholder Stage 1"),
            new_card("f6", "6", name="Placeholder Stage 2"),
        ]
        unit = family_unit("4", cards)
        page_world = world([
            binder(1, pages=40, columns=4, rows=3, marks={1: "fire", 2: "fire"}),
        ])
        result = find_places(page_world, [unit])[unit["id"]]
        self.assertEqual(result["place"]["page"], 1)
        self.assertEqual(result["place"]["slots"], [1, 5, 9])

    def test_deterministic_order_and_two_real_binder_shapes(self):
        units = [
            single_unit("card:b", "items", new_card("b"), position=1),
            single_unit("card:a", "items", new_card("a"), position=0),
        ]
        layout_world = world([
            binder(1, pages=20, columns=3, rows=3, marks={1: "items"}),
            binder(2, pages=40, columns=4, rows=3, marks={1: "items"}),
        ])
        first = find_places(layout_world, units)
        second = find_places(layout_world, list(reversed(units)))
        self.assertEqual(first, second)
        # Position order gives card:a the first slot in binder 1, then card:b.
        self.assertEqual(first["card:a"]["place"]["binder_id"], 1)
        self.assertEqual(first["card:a"]["place"]["slots"], [1])
        self.assertEqual(first["card:b"]["place"]["binder_id"], 1)
        self.assertEqual(first["card:b"]["place"]["slots"], [2])
        self.assertEqual(room(layout_world, "items"), 7)
        self.assertEqual(room(world([binder(1, pages=40, columns=4, rows=3, marks={1: "items"})]), "items"), 4)


@unittest.skipUnless(PLACES_TEST_DEPS, "Backend dependencies are not installed in this lightweight test environment")
class SortLoaderTests(unittest.TestCase):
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
        self.user = User(username="place-owner", hashed_password="x", is_active=True)
        self.card = Card(
            id="placeholder-4_en", tcg_card_id="placeholder-4",
            name="Placeholder Base", supertype="Pokémon", types=["Fire"],
            dex_ids=[4], lang="en", is_custom=False,
        )
        self.db.add_all([self.user, self.card])
        self.db.flush()
        self.binder = Binder(
            name="Placeholder Binder", user_id=self.user.id, binder_type="collection",
            layout_pages=20, layout_rows=3, layout_columns=3,
            page_sections={"1": "fire"}, sort_protected=False,
        )
        self.item = CollectionItem(
            user_id=self.user.id, card_id=self.card.id, quantity=1,
            variant="Normal", condition="NM",
        )
        self.db.add_all([self.binder, self.item])
        self.db.flush()
        self.entry = BinderCard(
            binder_id=self.binder.id, card_id=self.card.id,
            collection_item_id=self.item.id, required_quantity=1,
        )
        self.db.add(self.entry)
        self.db.flush()
        self.db.add(BinderPlacement(
            id="44444444-4444-4444-8444-444444444444",
            binder_id=self.binder.id, binder_card_id=self.entry.id, page=1, slot=5,
        ))
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def test_loader_builds_world_in_fixed_queries_and_finder_never_writes(self):
        statements = []

        def count(conn, cursor, statement, parameters, context, executemany):
            statements.append(statement)

        user_id = self.user.id
        event.listen(self.engine, "before_cursor_execute", count)
        try:
            loaded = load_binder_world(self.db, user_id)
        finally:
            event.remove(self.engine, "before_cursor_execute", count)
        self.assertLessEqual(len(statements), 4)
        self.assertEqual(len(loaded["binders"]), 1)
        self.assertEqual(loaded["binders"][0]["pages"], {"1": "fire"})
        self.assertEqual(len(loaded["placements"]), 1)
        self.assertEqual(loaded["placements"][0]["section"], "fire")
        self.assertEqual(loaded["placements"][0]["unit_key"], unit_key("4", "en"))

        counts_before = {
            model.__tablename__: self.db.query(model).count()
            for model in (Binder, BinderCard, BinderPlacement, BinderWish, CollectionItem, Card)
        }
        self.db.expunge_all()
        unit = single_unit("card:new-item", "items", new_card("new-item"))
        result = find_places(loaded, [unit])
        self.assertTrue(result[unit["id"]]["full"])
        room(loaded, "fire")
        self.assertEqual(len(self.db.new), 0)
        self.assertEqual(len(self.db.dirty), 0)
        self.assertEqual(len(self.db.deleted), 0)
        counts_after = {
            model.__tablename__: self.db.query(model).count()
            for model in (Binder, BinderCard, BinderPlacement, BinderWish, CollectionItem, Card)
        }
        self.assertEqual(counts_after, counts_before)


if __name__ == "__main__":
    unittest.main()
