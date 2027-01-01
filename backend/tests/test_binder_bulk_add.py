"""Bulk binder entry adds: validation, allocation rules and transaction safety."""

import unittest
from unittest.mock import patch

try:
    from fastapi import HTTPException
    from fastapi.testclient import TestClient
    from pydantic import ValidationError
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    import main as backend_main
    import api.binders as binders_api
    from api.auth import get_current_user
    from api.binders import add_collection_item_to_binder, bulk_add_binder_entries
    from database import Base, get_db
    from models import Binder, BinderCard, Card, CollectionItem, User
    from schemas import BinderBulkAddRequest

    API_TEST_DEPS_AVAILABLE = True
except ModuleNotFoundError:
    HTTPException = Exception
    API_TEST_DEPS_AVAILABLE = False


@unittest.skipUnless(API_TEST_DEPS_AVAILABLE, "FastAPI/SQLAlchemy are not installed in this lightweight test environment")
class BinderBulkAddTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self.db = self.Session()
        self.user = User(username="bulk-owner", hashed_password="x", is_active=True)
        self.other = User(username="bulk-other", hashed_password="x", is_active=True)
        self.cards = [
            Card(id=f"bulk-{index}_en", tcg_card_id=f"bulk-{index}", name=f"Bulk Card {index}", lang="en")
            for index in range(1, 6)
        ]
        self.private_card = Card(
            id="bulk-private_en", name="Private custom", lang="en",
            is_custom=True, custom_owner_id=None, is_shared_template=False,
        )
        self.template_card = Card(
            id="bulk-template_en", name="Shared template", lang="en",
            is_custom=True, is_shared_template=True,
        )
        self.db.add_all([self.user, self.other, *self.cards, self.private_card, self.template_card])
        self.db.commit()
        self.private_card.custom_owner_id = self.other.id
        self.template_card.custom_owner_id = self.other.id
        self.db.commit()
        self.db.refresh(self.user)
        self.db.refresh(self.other)

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def _binder(self, binder_type="collection", owner=None, name="Binder"):
        binder = Binder(name=name, user_id=(owner or self.user).id, binder_type=binder_type)
        self.db.add(binder)
        self.db.commit()
        self.db.refresh(binder)
        return binder

    def _own(self, card_id, quantity=1, variant="Normal", owner=None):
        item = CollectionItem(
            card_id=card_id, user_id=(owner or self.user).id, quantity=quantity,
            variant=variant, condition="NM", lang="en",
        )
        self.db.add(item)
        self.db.commit()
        self.db.refresh(item)
        return item

    def _add(self, binder, items):
        return bulk_add_binder_entries(
            binder.id,
            BinderBulkAddRequest(items=items),
            current_user=self.user,
            db=self.db,
        )

    def _entries(self, binder):
        return self.db.query(BinderCard).filter(BinderCard.binder_id == binder.id).all()

    def test_real_limiter_allows_158_items_in_one_request(self):
        cards = [
            Card(id=f"many-{index}_en", tcg_card_id=f"many-{index}", name=f"Many {index}", lang="en")
            for index in range(158)
        ]
        self.db.add_all(cards)
        self.db.flush()
        items = [
            CollectionItem(
                card_id=card.id, user_id=self.user.id, quantity=1, variant="Normal",
                condition="NM", lang="en",
            )
            for card in cards
        ]
        self.db.add_all(items)
        self.db.flush()
        binder = self._binder()
        payload = {"items": [{"collection_item_id": item.id, "quantity": 1} for item in items]}
        self.db.commit()

        backend_main.app.state.limiter._storage.reset()
        self.addCleanup(backend_main.app.state.limiter._storage.reset)

        def override_get_db():
            db = self.Session()
            try:
                yield db
            finally:
                db.close()

        backend_main.app.dependency_overrides[get_db] = override_get_db
        backend_main.app.dependency_overrides[get_current_user] = lambda: self.user
        self.addCleanup(backend_main.app.dependency_overrides.pop, get_db, None)
        self.addCleanup(backend_main.app.dependency_overrides.pop, get_current_user, None)

        client = TestClient(backend_main.app, client=("198.51.100.30", 50000))
        self.addCleanup(client.close)
        response = client.post(f"/api/binders/{binder.id}/entries/bulk-add", json=payload)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"added": 158, "updated": 0, "failed": []})
        self.assertEqual(len(self._entries(binder)), 158)

    def test_collection_bulk_add_fails_missing_foreign_and_hidden_while_others_commit(self):
        valid_a = self._own(self.cards[0].id)
        valid_b = self._own(self.cards[1].id)
        foreign = self._own(self.cards[2].id, owner=self.other)
        hidden = self._own(self.private_card.id)
        binder = self._binder()

        result = self._add(binder, [
            {"collection_item_id": valid_a.id, "quantity": 1},
            {"collection_item_id": 999999, "quantity": 1},
            {"collection_item_id": foreign.id, "quantity": 1},
            {"collection_item_id": hidden.id, "quantity": 1},
            {"collection_item_id": valid_b.id, "quantity": 1},
        ])

        self.assertEqual(result.added, 2)
        self.assertEqual(result.updated, 0)
        self.assertEqual([failure.index for failure in result.failed], [1, 2, 3])
        self.assertTrue(all(failure.detail == "Collection item not found" for failure in result.failed))
        committed = {entry.collection_item_id for entry in self._entries(binder)}
        self.assertEqual(committed, {valid_a.id, valid_b.id})

    def test_collection_bulk_add_counts_allocations_elsewhere_including_real_deck(self):
        item = self._own(self.cards[0].id, quantity=3)
        other_binder = self._binder(name="Other collection")
        self.db.add(BinderCard(
            binder_id=other_binder.id, card_id=item.card_id,
            collection_item_id=item.id, required_quantity=1,
        ))
        real_deck = self._binder("physical_deck", name="Real Deck")
        self.db.add(BinderCard(
            binder_id=real_deck.id, card_id=item.card_id,
            collection_item_id=item.id, required_quantity=1,
        ))
        spare = self._own(self.cards[1].id)
        target = self._binder(name="Target")
        self.db.commit()

        result = self._add(target, [
            {"collection_item_id": item.id, "quantity": 2},
            {"collection_item_id": spare.id, "quantity": 1},
        ])

        self.assertEqual(result.added, 1)
        self.assertEqual(result.updated, 0)
        self.assertEqual(len(result.failed), 1)
        self.assertEqual(result.failed[0].index, 0)
        self.assertEqual(
            result.failed[0].detail,
            "Only 1 unallocated copy remain for this collection item",
        )
        self.assertEqual([entry.collection_item_id for entry in self._entries(target)], [spare.id])

    def test_collection_bulk_add_increments_existing_entry_and_adds_new(self):
        first = self._own(self.cards[0].id, quantity=5)
        second = self._own(self.cards[1].id)
        binder = self._binder()
        existing = BinderCard(
            binder_id=binder.id, card_id=first.card_id,
            collection_item_id=first.id, required_quantity=2,
        )
        self.db.add(existing)
        self.db.commit()

        result = self._add(binder, [
            {"collection_item_id": first.id, "quantity": 3},
            {"collection_item_id": second.id, "quantity": 1},
        ])

        self.assertEqual((result.added, result.updated, result.failed), (1, 1, []))
        self.db.refresh(existing)
        self.assertEqual(existing.required_quantity, 5)
        self.assertEqual(
            sum(entry.required_quantity for entry in self._entries(binder)), 6,
        )

    def test_collection_bulk_add_fails_only_the_entry_that_would_exceed_99(self):
        almost_full = self._own(self.cards[0].id, quantity=200)
        other = self._own(self.cards[1].id)
        binder = self._binder()
        existing = BinderCard(
            binder_id=binder.id, card_id=almost_full.card_id,
            collection_item_id=almost_full.id, required_quantity=98,
        )
        self.db.add(existing)
        self.db.commit()

        result = self._add(binder, [
            {"collection_item_id": almost_full.id, "quantity": 2},
            {"collection_item_id": other.id, "quantity": 1},
        ])

        self.assertEqual(result.added, 1)
        self.assertEqual(result.updated, 0)
        self.assertEqual(len(result.failed), 1)
        self.assertEqual(result.failed[0].index, 0)
        self.assertEqual(result.failed[0].detail, "Required quantity must be between 1 and 99")
        self.db.refresh(existing)
        self.assertEqual(existing.required_quantity, 98)

    def test_single_collection_item_route_shares_the_increment_rule(self):
        item = self._own(self.cards[0].id, quantity=3)
        binder = self._binder()
        added = add_collection_item_to_binder(binder.id, item.id, quantity=2, current_user=self.user, db=self.db)
        self.assertEqual(added["required_quantity"], 2)
        self.assertEqual(added["available_quantity"], 1)
        updated = add_collection_item_to_binder(binder.id, item.id, quantity=1, current_user=self.user, db=self.db)
        self.assertEqual(updated["required_quantity"], 3)
        self.assertEqual(updated["available_quantity"], 0)
        with self.assertRaises(HTTPException) as caught:
            add_collection_item_to_binder(binder.id, item.id, quantity=1, current_user=self.user, db=self.db)
        self.assertEqual(caught.exception.status_code, 409)
        self.db.rollback()

    def test_planned_bulk_add_sets_quantity_and_matches_normalized_finishes(self):
        binder = self._binder("wishlist", name="Wishlist")
        existing_normal = BinderCard(
            binder_id=binder.id, card_id=self.cards[0].id,
            required_quantity=5, required_variant="Normal",
        )
        existing_any = BinderCard(
            binder_id=binder.id, card_id=self.cards[2].id,
            required_quantity=4, required_variant=None,
        )
        self.db.add_all([existing_normal, existing_any])
        self.db.commit()

        result = self._add(binder, [
            {"card_id": self.cards[0].id, "quantity": 2, "variant": "Normal"},
            {"card_id": self.cards[1].id, "quantity": 3, "variant": "Holo"},
            {"card_id": self.cards[1].id, "quantity": 1, "variant": "Normal"},
            {"card_id": self.cards[2].id, "quantity": 1},
        ])

        self.assertEqual(result.added, 2)
        self.assertEqual(result.updated, 2)
        self.assertEqual(result.failed, [])
        self.db.refresh(existing_normal)
        self.db.refresh(existing_any)
        self.assertEqual(existing_normal.required_quantity, 2)
        self.assertEqual(existing_any.required_quantity, 1)
        entries = {
            (entry.card_id, entry.required_variant): entry
            for entry in self._entries(binder)
        }
        self.assertEqual(entries[(self.cards[1].id, "Holo")].required_quantity, 3)
        self.assertEqual(entries[(self.cards[1].id, "Normal")].required_quantity, 1)
        self.assertTrue(all(entry.collection_item_id is None for entry in entries.values()))

    def test_planned_bulk_add_fails_missing_hidden_and_shared_template_while_others_commit(self):
        binder = self._binder("wishlist", name="Wishlist")

        result = self._add(binder, [
            {"card_id": self.cards[0].id, "quantity": 1},
            {"card_id": "missing-card", "quantity": 1},
            {"card_id": self.private_card.id, "quantity": 1},
            {"card_id": self.template_card.id, "quantity": 1},
        ])

        self.assertEqual((result.added, result.updated), (1, 0))
        self.assertEqual([failure.index for failure in result.failed], [1, 2, 3])
        self.assertEqual(result.failed[0].detail, "Card not found")
        self.assertEqual(result.failed[1].detail, "Card not found")
        self.assertEqual(result.failed[2].detail, "Copy this shared template before adding it.")
        self.assertEqual([entry.card_id for entry in self._entries(binder)], [self.cards[0].id])

    def test_planned_bulk_add_does_not_create_missing_cards_or_call_ensure(self):
        binder = self._binder("wishlist", name="Wishlist")
        with patch.object(binders_api, "ensure_card_exists", side_effect=AssertionError("must not be called")):
            result = self._add(binder, [
                {"card_id": self.cards[0].id, "quantity": 1},
                {"card_id": "not-in-database", "quantity": 1},
            ])
        self.assertEqual(result.added, 1)
        self.assertEqual([failure.index for failure in result.failed], [1])
        self.assertIsNone(self.db.query(Card).filter(Card.id == "not-in-database").first())

    def test_whole_request_rejects_kind_mismatch_decks_foreign_and_missing_binder(self):
        item = self._own(self.cards[0].id)
        collection_binder = self._binder("collection")
        wishlist_binder = self._binder("wishlist", name="Wishlist")
        deck = self._binder("deck", name="Planned Deck")
        real_deck = self._binder("physical_deck", name="Real Deck")
        foreign_binder = self._binder(owner=self.other, name="Foreign")

        with self.assertRaises(HTTPException) as caught:
            self._add(collection_binder, [{"card_id": self.cards[0].id, "quantity": 1}])
        self.assertEqual(caught.exception.status_code, 400)
        with self.assertRaises(HTTPException) as caught:
            self._add(wishlist_binder, [{"collection_item_id": item.id, "quantity": 1}])
        self.assertEqual(caught.exception.status_code, 400)
        for binder in (deck, real_deck):
            with self.assertRaises(HTTPException) as caught:
                self._add(binder, [{"card_id": self.cards[0].id, "quantity": 1}])
            self.assertEqual(caught.exception.status_code, 400)
        with self.assertRaises(HTTPException) as caught:
            self._add(foreign_binder, [{"card_id": self.cards[0].id, "quantity": 1}])
        self.assertEqual(caught.exception.status_code, 404)
        with self.assertRaises(HTTPException) as caught:
            bulk_add_binder_entries(
                999999, BinderBulkAddRequest(items=[{"card_id": self.cards[0].id, "quantity": 1}]),
                current_user=self.user, db=self.db,
            )
        self.assertEqual(caught.exception.status_code, 404)
        self.assertEqual(self._entries(collection_binder), [])
        self.assertEqual(self._entries(wishlist_binder), [])

    def test_schema_rejects_duplicates_bad_quantities_and_wrong_id_shapes(self):
        valid_collection = {"collection_item_id": 1, "quantity": 1}
        cases = [
            [],
            [valid_collection] * 501,
            [{"collection_item_id": 1, "quantity": 1}, {"collection_item_id": 1, "quantity": 2}],
            [
                {"card_id": "a", "quantity": 1, "variant": "Normal"},
                {"card_id": "a", "quantity": 2, "variant": "Normal"},
            ],
            [
                {"card_id": "a", "quantity": 1, "variant": ""},
                {"card_id": "a", "quantity": 2, "variant": "Normal"},
            ],
            [{"card_id": "a", "quantity": 1, "variant": "Foil"}],
            [{"collection_item_id": 1, "quantity": 1, "variant": "Normal"}],
            [{"collection_item_id": 1, "card_id": "a", "quantity": 1}],
            [{"quantity": 1}],
            [{"collection_item_id": 1, "quantity": 0}],
            [{"collection_item_id": 1, "quantity": 100}],
            [{"collection_item_id": 1, "quantity": 1.5}],
            [{"collection_item_id": 1, "quantity": "1"}],
            [{"collection_item_id": 1, "quantity": True}],
        ]
        for items in cases:
            with self.subTest(items=items[:2]):
                with self.assertRaises(ValidationError):
                    BinderBulkAddRequest(items=items)

    def test_route_returns_422_for_duplicate_items(self):
        item = self._own(self.cards[0].id, quantity=2)
        binder = self._binder()
        payload = {"items": [
            {"collection_item_id": item.id, "quantity": 1},
            {"collection_item_id": item.id, "quantity": 1},
        ]}
        backend_main.app.state.limiter._storage.reset()
        self.addCleanup(backend_main.app.state.limiter._storage.reset)

        def override_get_db():
            db = self.Session()
            try:
                yield db
            finally:
                db.close()

        backend_main.app.dependency_overrides[get_db] = override_get_db
        backend_main.app.dependency_overrides[get_current_user] = lambda: self.user
        self.addCleanup(backend_main.app.dependency_overrides.pop, get_db, None)
        self.addCleanup(backend_main.app.dependency_overrides.pop, get_current_user, None)

        client = TestClient(backend_main.app, client=("198.51.100.31", 50000))
        self.addCleanup(client.close)
        response = client.post(f"/api/binders/{binder.id}/entries/bulk-add", json=payload)

        self.assertEqual(response.status_code, 422)
        self.assertEqual(self._entries(binder), [])

    def test_unexpected_error_rolls_back_every_item(self):
        first = self._own(self.cards[0].id)
        second = self._own(self.cards[1].id)
        binder = self._binder()
        original = binders_api._collection_binder_entry_quantity
        calls = {"count": 0}

        def fail_on_second(*args, **kwargs):
            calls["count"] += 1
            if calls["count"] == 2:
                raise RuntimeError("synthetic failure")
            return original(*args, **kwargs)

        with patch.object(binders_api, "_collection_binder_entry_quantity", side_effect=fail_on_second):
            with self.assertRaises(HTTPException) as caught:
                self._add(binder, [
                    {"collection_item_id": first.id, "quantity": 1},
                    {"collection_item_id": second.id, "quantity": 1},
                ])

        self.assertEqual(caught.exception.status_code, 500)
        self.assertEqual(self._entries(binder), [])


if __name__ == "__main__":
    unittest.main()
