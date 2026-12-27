"""Migrating a custom card must not silently lose its artwork, history or prices."""

import datetime
import unittest
from unittest.mock import patch

try:
    from sqlalchemy import create_engine, event
    from sqlalchemy.orm import sessionmaker

    from api.cards import migrate_custom_card
    from database import Base
    from models import (
        Card, CustomCardMatch, ProductCard, ProductLedgerEntry, ProductPurchase,
        ScanJob, ScanJobItem, Trade, TradeItem, User,
    )

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "FastAPI/SQLAlchemy are not installed")
class CustomCardMigrationArtworkTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine("sqlite:///:memory:")
        # Enforce ON DELETE SET NULL as PostgreSQL does.
        event.listen(engine, "connect", lambda conn, _record: conn.execute("PRAGMA foreign_keys=ON"))
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()
        self.user = User(username="migrate-art-owner", hashed_password="x", is_active=True)
        self.db.add(self.user)
        self.db.commit()
        self.db.refresh(self.user)

    def tearDown(self):
        self.db.close()

    def _api_card(self, images_small=None, images_large=None):
        card = Card(
            id="sv9-1_en",
            tcg_card_id="sv9-1",
            name="Sprigatito",
            set_id="sv9",
            number="1",
            lang="en",
            images_small=images_small,
            images_large=images_large,
        )
        self.db.add(card)
        self.db.commit()
        return card

    def _custom_card(self, images_small=None, images_large=None):
        card = Card(
            id="custom-manual",
            name="Manual Sprigatito",
            lang="en",
            is_custom=True,
            custom_owner_id=self.user.id,
            images_small=images_small,
            images_large=images_large,
        )
        self.db.add(card)
        self.db.commit()
        return card

    def _migrate(self, api_card, custom_card, **api_fields):
        match = CustomCardMatch(
            custom_card_id=custom_card.id,
            api_card_id=api_card.tcg_card_id,
            status="pending",
        )
        self.db.add(match)
        self.db.commit()
        self.db.refresh(match)

        parsed = {
            "id": api_card.id,
            "tcg_card_id": api_card.tcg_card_id,
            "name": "Sprigatito",
            "set_id": "sv9",
            "number": "1",
            "lang": "en",
            "images_small": api_card.images_small,
            "images_large": api_card.images_large,
            **api_fields,
        }
        with patch("api.cards.pokemon_api.get_card", return_value={"id": "sv9-1", "name": "Sprigatito"}), \
             patch("api.cards.pokemon_api.parse_card_for_db", return_value=parsed), \
             patch("api.cards.apply_cross_language_fallbacks", side_effect=lambda _db, value: value):
            result = migrate_custom_card(match.id, db=self.db, current_user=self.user)

        self.assertEqual(result["status"], "migrated")
        self.db.expire_all()
        return self.db.get(Card, api_card.id)

    def test_keeps_manual_artwork_when_the_api_card_has_none(self):
        api_card = self._api_card()
        custom_card = self._custom_card(
            images_small="https://8.8.8.8/scan.jpg",
            images_large="https://8.8.8.8/scan.jpg",
        )

        migrated = self._migrate(api_card, custom_card)

        self.assertEqual(migrated.custom_image_url, "https://8.8.8.8/scan.jpg")
        # The fallback must not masquerade as real TCGdex artwork.
        self.assertIsNone(migrated.images_small)
        self.assertIsNone(migrated.images_large)
        self.assertIsNone(self.db.get(Card, custom_card.id))

    def test_leaves_the_api_cards_own_artwork_untouched(self):
        api_card = self._api_card(
            images_small="https://api.example/sv9-1/low.webp",
            images_large="https://api.example/sv9-1/high.webp",
        )
        custom_card = self._custom_card(
            images_small="https://8.8.8.8/scan.jpg",
            images_large="https://8.8.8.8/scan.jpg",
        )

        migrated = self._migrate(api_card, custom_card)

        self.assertIsNone(migrated.custom_image_url)
        self.assertEqual(migrated.images_small, "https://api.example/sv9-1/low.webp")
        self.assertEqual(migrated.images_large, "https://api.example/sv9-1/high.webp")

    def test_does_not_replace_an_existing_manual_fallback(self):
        api_card = self._api_card()
        api_card.custom_image_url = "https://8.8.8.8/older-fallback.jpg"
        self.db.commit()
        custom_card = self._custom_card(
            images_small="https://8.8.8.8/scan.jpg",
            images_large="https://8.8.8.8/scan.jpg",
        )

        migrated = self._migrate(api_card, custom_card)

        self.assertEqual(migrated.custom_image_url, "https://8.8.8.8/older-fallback.jpg")

    def test_skips_manual_art_that_is_not_public_https(self):
        api_card = self._api_card()
        custom_card = self._custom_card(
            images_small="http://8.8.8.8/scan.jpg",
            images_large="http://8.8.8.8/scan.jpg",
        )

        migrated = self._migrate(api_card, custom_card)

        self.assertIsNone(migrated.custom_image_url)

    def test_skips_when_the_custom_card_had_no_image(self):
        api_card = self._api_card()
        custom_card = self._custom_card()

        migrated = self._migrate(api_card, custom_card)

        self.assertIsNone(migrated.custom_image_url)


    def test_product_trade_and_scan_history_follow_the_card(self):
        api_card = self._api_card()
        custom_card = self._custom_card()
        today = datetime.date(2026, 1, 2)
        product = ProductPurchase(
            user_id=self.user.id, product_name="Box", purchase_price=1, purchase_date=today,
        )
        trade = Trade(user_id=self.user.id, trade_date=today)
        job = ScanJob(user_id=self.user.id, expires_at=datetime.datetime(2026, 1, 3))
        self.db.add_all([product, trade, job])
        self.db.flush()
        rows = [
            ProductCard(product_id=product.id, user_id=self.user.id, card_id=custom_card.id),
            ProductLedgerEntry(
                product_id=product.id, user_id=self.user.id, card_id=custom_card.id, amount=1, event_date=today,
            ),
            TradeItem(trade_id=trade.id, user_id=self.user.id, direction="incoming", card_id=custom_card.id),
            ScanJobItem(
                job_id=job.id, user_id=self.user.id, position=0, byte_size=1, confirmed_card_id=custom_card.id,
            ),
        ]
        self.db.add_all(rows)
        self.db.commit()

        self._migrate(api_card, custom_card)

        self.assertEqual([row.card_id for row in rows[:3]], [api_card.id] * 3)
        self.assertEqual(rows[3].confirmed_card_id, api_card.id)

    def test_keeps_the_stored_price_when_the_api_sends_none(self):
        api_card = self._api_card()
        api_card.price_trend = 7.0
        api_card.price_low = 3.0
        self.db.commit()

        migrated = self._migrate(api_card, self._custom_card(), price_trend=None, price_low=4.0)

        self.assertEqual(migrated.price_trend, 7.0)
        self.assertEqual(migrated.price_low, 4.0)


if __name__ == "__main__":
    unittest.main()
