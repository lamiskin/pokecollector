import datetime
import unittest
from unittest.mock import patch

try:
    from fastapi import HTTPException
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from api.binders import add_binder_cards_to_wishlist, add_binder_entry_to_wishlist
    from api.cards import migrate_custom_card
    from api.wishlist import add_open_wish, add_to_wishlist, get_open_wishes, remove_open_wish, update_open_wish, update_wishlist_item
    from database import Base
    from models import Binder, BinderCard, Card, CollectionCardPhoto, CollectionItem, CustomCardMatch, OpenWish, User, WishlistItem
    from schemas import OpenWishSet, WishlistItemCreate, WishlistItemUpdate
    from services.binder_wishes import forget_card, reassign_card
    API_TEST_DEPS_AVAILABLE = True
except ModuleNotFoundError:
    HTTPException = Exception
    API_TEST_DEPS_AVAILABLE = False


@unittest.skipUnless(API_TEST_DEPS_AVAILABLE, "FastAPI/SQLAlchemy are not installed in this lightweight test environment")
class WishlistApiTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(engine)
        Session = sessionmaker(bind=engine)
        self.db = Session()
        self.user = User(username="ash", hashed_password="x", role="trainer", is_active=True)
        self.card = Card(
            id="sv1-1_en",
            tcg_card_id="sv1-1",
            name="Sprigatito",
            set_id="sv1",
            number="1",
            lang="en",
            variants_normal=True,
        )
        self.other_card = Card(
            id="sv1-2_en",
            tcg_card_id="sv1-2",
            name="Floragato",
            set_id="sv1",
            number="2",
            lang="en",
            variants_normal=True,
        )
        self.db.add_all([self.user, self.card, self.other_card])
        self.db.commit()
        self.db.refresh(self.user)

    def tearDown(self):
        self.db.close()

    def test_add_existing_wishlist_item_increments_quantity(self):
        first = add_to_wishlist(
            WishlistItemCreate(card_id=self.card.id, quantity=3, price_alert_above=10),
            current_user=self.user,
            db=self.db,
        )
        second = add_to_wishlist(
            WishlistItemCreate(card_id=self.card.id, quantity=2, price_alert_below=5),
            current_user=self.user,
            db=self.db,
        )

        self.assertEqual(first.id, second.id)
        self.assertEqual(second.quantity, 5)
        self.assertEqual(second.price_alert_above, 10)
        self.assertEqual(second.price_alert_below, 5)
        self.assertEqual(self.db.query(WishlistItem).count(), 1)

    def test_update_wishlist_quantity_and_clear_alert(self):
        item = WishlistItem(
            card_id=self.card.id,
            user_id=self.user.id,
            quantity=4,
            price_alert_above=10,
            created_at=datetime.datetime.utcnow(),
        )
        self.db.add(item)
        self.db.commit()
        self.db.refresh(item)

        updated = update_wishlist_item(
            item.id,
            WishlistItemUpdate(quantity=2, price_alert_above=None),
            current_user=self.user,
            db=self.db,
        )

        self.assertEqual(updated.quantity, 2)
        self.assertIsNone(updated.price_alert_above)

    def test_add_existing_wishlist_item_rejects_quantity_overflow(self):
        item = WishlistItem(
            card_id=self.card.id,
            user_id=self.user.id,
            quantity=99,
            created_at=datetime.datetime.utcnow(),
        )
        self.db.add(item)
        self.db.commit()

        with self.assertRaises(HTTPException):
            add_to_wishlist(
                WishlistItemCreate(card_id=self.card.id, quantity=1),
                current_user=self.user,
                db=self.db,
            )

    def test_wishlist_binder_adds_quantity_deltas_after_owned_and_wished_copies(self):
        binder = Binder(name="Deck", user_id=self.user.id, binder_type="wishlist")
        self.db.add(binder)
        self.db.commit()
        self.db.refresh(binder)
        self.db.add_all([
            BinderCard(binder_id=binder.id, card_id=self.card.id, required_quantity=4),
            BinderCard(binder_id=binder.id, card_id=self.other_card.id, required_quantity=2),
            CollectionItem(card_id=self.card.id, user_id=self.user.id, quantity=1, condition="NM", variant="Normal", lang="en"),
            WishlistItem(card_id=self.card.id, user_id=self.user.id, quantity=1, created_at=datetime.datetime.utcnow()),
        ])
        self.db.commit()

        result = add_binder_cards_to_wishlist(binder.id, current_user=self.user, db=self.db)

        self.assertEqual(result["added"], 2)
        self.assertEqual(result["added_copies"], 4)
        self.assertEqual(result["missing_copies"], 5)
        self.assertEqual(result["wishlist_copies"], 1)
        wished = {
            item.card_id: item.quantity
            for item in self.db.query(WishlistItem).filter(WishlistItem.user_id == self.user.id).all()
        }
        self.assertEqual(wished[self.card.id], 3)
        self.assertEqual(wished[self.other_card.id], 2)

    def test_collection_binder_entry_add_to_wishlist_uses_requested_quantity(self):
        binder = Binder(name="Collection Binder", user_id=self.user.id, binder_type="collection")
        self.db.add(binder)
        self.db.commit()
        self.db.refresh(binder)
        entry = BinderCard(binder_id=binder.id, card_id=self.card.id, required_quantity=1)
        self.db.add(entry)
        self.db.commit()
        self.db.refresh(entry)

        first = add_binder_entry_to_wishlist(binder.id, entry.id, quantity=3, current_user=self.user, db=self.db)
        second = add_binder_entry_to_wishlist(binder.id, entry.id, quantity=2, current_user=self.user, db=self.db)

        self.assertEqual(first["added_copies"], 3)
        self.assertEqual(second["added_copies"], 2)
        wishlist_item = self.db.query(WishlistItem).filter(
            WishlistItem.card_id == self.card.id,
            WishlistItem.user_id == self.user.id,
        ).one()
        self.assertEqual(wishlist_item.quantity, 5)

    def test_custom_card_migration_merges_wishlist_and_binder_quantities(self):
        custom_card = Card(
            id="custom-test",
            name="Custom Sprigatito",
            lang="en",
            is_custom=True,
            custom_owner_id=self.user.id,
            variants_normal=True,
        )
        binder = Binder(name="Deck", user_id=self.user.id, binder_type="wishlist")
        self.db.add_all([custom_card, binder])
        self.db.commit()
        self.db.refresh(binder)
        match = CustomCardMatch(custom_card_id=custom_card.id, api_card_id="sv1-1", status="pending")
        self.db.add_all([
            match,
            BinderCard(binder_id=binder.id, card_id=custom_card.id, required_quantity=3),
            BinderCard(binder_id=binder.id, card_id=self.card.id, required_quantity=2),
            WishlistItem(card_id=custom_card.id, user_id=self.user.id, quantity=4, created_at=datetime.datetime.utcnow()),
            WishlistItem(card_id=self.card.id, user_id=self.user.id, quantity=2, created_at=datetime.datetime.utcnow()),
            CollectionCardPhoto(
                card_id=custom_card.id,
                user_id=self.user.id,
                data=b"manual-card-photo",
                content_type="image/jpeg",
            ),
        ])
        self.db.commit()
        self.db.refresh(match)

        parsed_card = {
            "id": self.card.id,
            "tcg_card_id": "sv1-1",
            "name": "Sprigatito",
            "set_id": "sv1",
            "number": "1",
            "lang": "en",
            "variants_normal": True,
        }
        with patch("api.cards.pokemon_api.get_card", return_value={"id": "sv1-1", "name": "Sprigatito"}), \
             patch("api.cards.pokemon_api.parse_card_for_db", return_value=parsed_card), \
             patch("api.cards.apply_cross_language_fallbacks", side_effect=lambda _db, parsed: parsed):
            result = migrate_custom_card(match.id, db=self.db, current_user=self.user)

        self.assertEqual(result["status"], "migrated")
        wishlist_item = self.db.query(WishlistItem).filter(
            WishlistItem.card_id == self.card.id,
            WishlistItem.user_id == self.user.id,
        ).one()
        self.assertEqual(wishlist_item.quantity, 6)
        binder_entries = self.db.query(BinderCard).filter(
            BinderCard.binder_id == binder.id,
            BinderCard.card_id == self.card.id,
        ).all()
        self.assertEqual(len(binder_entries), 1)
        self.assertEqual(binder_entries[0].required_quantity, 5)
        migrated_photo = self.db.query(CollectionCardPhoto).filter(
            CollectionCardPhoto.card_id == self.card.id,
            CollectionCardPhoto.user_id == self.user.id,
        ).one()
        self.assertEqual(migrated_photo.data, b"manual-card-photo")
        self.assertIsNone(self.db.query(Card).filter(Card.id == custom_card.id).first())

    def test_custom_card_migration_keeps_an_existing_official_card_photo(self):
        custom_card = Card(
            id="custom-photo-conflict",
            name="Custom Sprigatito",
            lang="en",
            is_custom=True,
            custom_owner_id=self.user.id,
            variants_normal=True,
        )
        self.db.add(custom_card)
        self.db.commit()
        match = CustomCardMatch(custom_card_id=custom_card.id, api_card_id="sv1-1", status="pending")
        self.db.add_all([
            match,
            CollectionCardPhoto(
                card_id=custom_card.id,
                user_id=self.user.id,
                data=b"manual-card-photo",
                content_type="image/jpeg",
            ),
            CollectionCardPhoto(
                card_id=self.card.id,
                user_id=self.user.id,
                data=b"existing-official-photo",
                content_type="image/jpeg",
            ),
        ])
        self.db.commit()
        self.db.refresh(match)

        parsed_card = {
            "id": self.card.id,
            "tcg_card_id": "sv1-1",
            "name": "Sprigatito",
            "set_id": "sv1",
            "number": "1",
            "lang": "en",
            "variants_normal": True,
        }
        with patch("api.cards.pokemon_api.get_card", return_value={"id": "sv1-1", "name": "Sprigatito"}), \
             patch("api.cards.pokemon_api.parse_card_for_db", return_value=parsed_card), \
             patch("api.cards.apply_cross_language_fallbacks", side_effect=lambda _db, parsed: parsed):
            result = migrate_custom_card(match.id, db=self.db, current_user=self.user)

        self.assertEqual(result["status"], "migrated")
        photos = self.db.query(CollectionCardPhoto).filter(
            CollectionCardPhoto.user_id == self.user.id
        ).all()
        self.assertEqual(len(photos), 1)
        self.assertEqual(photos[0].card_id, self.card.id)
        self.assertEqual(photos[0].data, b"existing-official-photo")
        self.assertIsNone(self.db.query(Card).filter(Card.id == custom_card.id).first())


    def _want(self, user=None, **target):
        return add_open_wish(OpenWishSet(**target), current_user=user or self.user, db=self.db)["id"]

    def _open(self, user=None):
        return get_open_wishes(current_user=user or self.user, db=self.db)

    def _own(self, card_id, user=None, **card):
        if not self.db.get(Card, card_id):
            self.db.add(Card(id=card_id, lang="en", **card))
            self.db.flush()
        item = CollectionItem(card_id=card_id, user_id=(user or self.user).id, quantity=1, variant="Normal", condition="NM")
        self.db.add(item)
        self.db.commit()
        return item.id

    def _other_user(self):
        other = User(username="misty", hashed_password="x", role="trainer", is_active=True)
        self.db.add(other)
        self.db.commit()
        return other

    def test_open_wish_lists_the_owned_copies_that_fit(self):
        plain = self._own("sv2-1_en", name="Snorlax", dex_ids=[143], set_id="sv2")
        special = self._own("sv2-2_en", name="Snorlax ex", suffix="ex", dex_ids=[143], set_id="sv2")
        other = self._other_user()
        self._own("sv2-1_en", user=other)
        wish = self._want(dex_id=143, rule="normal")
        rows = self._open()
        self.assertEqual([(r["id"], r["name"], r["rule"], r["match_count"]) for r in rows], [(wish, "Snorlax", "normal", 1)])
        self.assertEqual(rows[0]["matches"], [{"collection_item_id": plain}])
        self.assertNotIn("page", rows[0])
        # Changing the preset keeps the entry and changes what fits.
        update_open_wish(wish, OpenWishSet(dex_id=143, rule="special"), current_user=self.user, db=self.db)
        self.assertEqual([(r["id"], r["matches"]) for r in self._open()], [(wish, [{"collection_item_id": special}])])
        # It is not an ordinary wishlist card, and nobody else sees it.
        self.assertEqual(self.db.query(WishlistItem).count(), 0)
        self.assertEqual(self._open(other), [])

    def test_a_copy_kept_in_a_binder_still_counts_for_an_open_wish(self):
        item = self._own(self.card.id)
        binder = Binder(name="Example", user_id=self.user.id, binder_type="collection")
        self.db.add(binder)
        self.db.flush()
        self.db.add(BinderCard(binder_id=binder.id, card_id=self.card.id, collection_item_id=item, required_quantity=1))
        self.db.commit()
        self._want(card_id=self.other_card.id, alternate_card_ids=[self.card.id])
        self.assertEqual(self._open()[0]["matches"], [{"collection_item_id": item}])

    def test_wanting_the_same_thing_twice_keeps_one_open_wish(self):
        first = self._want(card_id=self.card.id, rule="name")
        self.assertEqual(self._want(card_id=self.card.id, rule="name"), first)
        second = self._want(card_id=self.card.id, rule="name", variant="Holo")
        self.assertNotEqual(first, second)
        update_open_wish(second, OpenWishSet(card_id=self.card.id, rule="name"), current_user=self.user, db=self.db)
        self.assertEqual([row["id"] for row in self._open()], [first])

    def test_an_open_wish_must_accept_more_than_one_card(self):
        for target in ({"card_id": self.card.id}, {}, {"dex_id": 143, "rule": "name"},
                       {"card_id": self.card.id, "alternate_card_ids": [self.card.id]}):
            with self.subTest(target), self.assertRaises(ValueError):
                OpenWishSet(**target)
        with self.assertRaises(HTTPException) as refused:
            self._want(card_id=self.card.id, rule="set")
        self.assertEqual(refused.exception.status_code, 422)
        self.assertEqual(self.db.query(OpenWish).count(), 0)

    def test_open_wishes_belong_to_their_owner(self):
        wish, other = self._want(dex_id=143), self._other_user()
        for attempt in (lambda: remove_open_wish(wish, current_user=other, db=self.db),
                        lambda: update_open_wish(wish, OpenWishSet(dex_id=6), current_user=other, db=self.db)):
            with self.assertRaises(HTTPException) as refused:
                attempt()
            self.assertEqual(refused.exception.status_code, 404)
        self.assertEqual(self._open()[0]["dex_id"], 143)
        remove_open_wish(wish, current_user=self.user, db=self.db)
        self.assertEqual(self._open(), [])

    def test_open_wishes_follow_manual_cards(self):
        for n in (1, 2):
            self.db.add(Card(id=f"custom-{n}", name="Manual", lang="en", is_custom=True, custom_owner_id=self.user.id))
        self.db.commit()
        self._want(card_id="custom-1", alternate_card_ids=["custom-2", self.card.id])
        reassign_card(self.db, "custom-1", self.other_card.id)
        forget_card(self.db, "custom-2")
        self.db.commit()
        row = self._open()[0]
        self.assertEqual((row["card_id"], [c["card_id"] for c in row["alternates"]]), (self.other_card.id, [self.card.id]))


if __name__ == "__main__":
    unittest.main()
