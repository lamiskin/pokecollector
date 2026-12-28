import datetime
import unittest
from types import SimpleNamespace
from unittest.mock import patch

try:
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from api.auth import delete_user
    from api.cards import delete_custom_card, get_price_history, migrate_custom_card
    from database import Base
    from models import Card, CustomCardMatch, PriceHistory, PriceHistoryQuote, Set, User
    from schemas import PriceHistoryResponse
    from services import price_history_sources
    from services.price_history_sources import HistoryQuote, PriceHistorySource
    from services.sync_service import record_price_history_batch

    DEPS = True
except ModuleNotFoundError:
    DEPS = False

DAY_ONE = datetime.date(2026, 1, 1)
DAY_TWO = datetime.date(2026, 1, 2)


@unittest.skipUnless(DEPS, "backend dependencies not installed in this lightweight test environment")
class PriceHistorySourcesTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine, autoflush=False)()
        self.user = User(username="collector", hashed_password="x", role="admin")
        self.db.add_all([self.user, Set(id="sv1_en", tcg_set_id="sv1", name="Test", lang="en")])
        self.card = Card(id="sv1-1_en", tcg_card_id="sv1-1", name="Test", lang="en", set_id="sv1_en")
        self.db.add(self.card)
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def record(self, day):
        record_price_history_batch(self.db, [self.card], recorded_on=day)
        self.db.commit()

    def history(self):
        return [
            PriceHistoryResponse.model_validate(day).model_dump()
            for day in get_price_history("sv1-1_en", db=self.db, current_user=self.user)
        ]

    def test_card_priced_only_by_tcgplayer_has_history(self):
        self.card.price_tcg_holo_market = 15.0
        self.card.price_tcg_usd_to_eur = 0.9
        self.record(DAY_ONE)

        day, = self.history()
        self.assertIsNone(day["price_market"])
        self.assertEqual(day["quotes"], [
            {"source": "tcgplayer", "finish": "Holo", "amount": 15.0, "currency": "USD", "eur_rate": 0.9},
        ])

    def test_both_markets_and_every_finish_are_recorded(self):
        self.card.price_market = 4.0
        self.card.price_tcg_normal_market = 5.0
        self.card.price_tcg_reverse_market = 6.0
        self.card.price_tcg_first_edition_market = 7.0
        self.card.price_tcg_usd_to_eur = 0.9
        self.record(DAY_ONE)

        day, = self.history()
        self.assertEqual(day["price_market"], 4.0)
        self.assertEqual(
            {quote["finish"]: quote["amount"] for quote in day["quotes"]},
            {"Normal": 5.0, "Reverse Holo": 6.0, "First Edition": 7.0},
        )

    def test_a_second_sync_keeps_the_first_price_of_the_day(self):
        self.card.price_tcg_normal_market = 5.0
        self.card.price_tcg_usd_to_eur = 0.9
        self.record(DAY_ONE)
        self.card.price_tcg_normal_market = 8.0
        self.record(DAY_ONE)
        self.record(DAY_TWO)

        self.assertEqual(
            [(day["date"], day["quotes"][0]["amount"]) for day in self.history()],
            [(DAY_ONE, 5.0), (DAY_TWO, 8.0)],
        )

    def test_unusable_prices_and_missing_rates_are_not_recorded(self):
        self.card.price_tcg_normal_market = 0
        self.card.price_tcg_holo_market = float("nan")
        self.card.price_tcg_usd_to_eur = 0.9
        self.record(DAY_ONE)
        self.card.price_tcg_normal_market = 5.0
        self.card.price_tcg_usd_to_eur = None
        self.record(DAY_TWO)

        self.assertEqual(self.db.query(PriceHistoryQuote).count(), 0)
        self.assertEqual(self.db.query(PriceHistory).count(), 2)

    def test_history_recorded_before_quotes_existed_is_unchanged(self):
        self.db.add(PriceHistory(card_id="sv1-1_en", date=DAY_ONE, price_trend=3.0))
        self.db.commit()

        day, = self.history()
        self.assertEqual((day["price_trend"], day["quotes"]), (3.0, []))

    def test_a_new_market_only_needs_a_source_entry(self):
        extra = PriceHistorySource("example", lambda card: [HistoryQuote(1000, "JPY", 0.006)])
        with patch.object(
            price_history_sources, "PRICE_HISTORY_SOURCES",
            (*price_history_sources.PRICE_HISTORY_SOURCES, extra),
        ):
            self.record(DAY_ONE)

        day, = self.history()
        self.assertEqual(day["quotes"], [
            {"source": "example", "finish": "", "amount": 1000.0, "currency": "JPY", "eur_rate": 0.006},
        ])

    def test_a_day_with_only_quotes_is_listed_in_date_order(self):
        quote = SimpleNamespace(
            card_id="c", date=DAY_ONE, source="tcgplayer", finish="Normal", amount=1.0, currency="USD", eur_rate=0.9,
        )
        row = PriceHistory(id=1, card_id="c", date=DAY_TWO, price_market=2.0)
        days = price_history_sources.price_history_with_quotes([row], [quote])
        self.assertEqual([day["date"] for day in days], [DAY_ONE, DAY_TWO])
        self.assertIsNone(PriceHistoryResponse.model_validate(days[0]).id)

    def _custom_card_with_quote(self):
        owner = User(username="owner", hashed_password="x", role="trainer", is_active=True)
        self.db.add(owner)
        self.db.flush()
        card = Card(id="custom-1", name="Manual", lang="en", is_custom=True, custom_owner_id=owner.id)
        self.db.add_all([card, PriceHistoryQuote(
            card_id=card.id, date=DAY_ONE, source="tcgplayer", finish="Normal",
            amount=1.0, currency="USD", eur_rate=0.9,
        )])
        self.db.commit()
        return owner

    def test_deleting_a_custom_card_deletes_its_quotes(self):
        owner = self._custom_card_with_quote()
        delete_custom_card("custom-1", db=self.db, current_user=owner)
        self.assertEqual(self.db.query(PriceHistoryQuote).count(), 0)

    def test_deleting_an_account_deletes_its_custom_cards_quotes(self):
        owner = self._custom_card_with_quote()
        delete_user(owner.id, db=self.db, current_user=self.user)
        self.assertEqual(self.db.query(PriceHistoryQuote).count(), 0)

    def test_migrating_a_custom_card_deletes_its_quotes(self):
        owner = self._custom_card_with_quote()
        match = CustomCardMatch(custom_card_id="custom-1", api_card_id="sv1-1", status="pending")
        self.db.add(match)
        self.db.commit()
        api_card = {"id": "sv1-1", "name": "Test", "set": {"id": "sv1", "name": "Test"}}
        with patch("api.cards.pokemon_api.get_card", return_value=api_card):
            migrate_custom_card(match.id, db=self.db, current_user=owner)
        self.assertIsNone(self.db.get(Card, "custom-1"))
        self.assertEqual(self.db.query(PriceHistoryQuote).count(), 0)

    def test_quotes_do_not_block_restoring_a_backup_that_lacks_them(self):
        # Such a dump drops `cards`, which PostgreSQL refuses while referenced.
        self.assertFalse(PriceHistoryQuote.__table__.foreign_keys)


if __name__ == "__main__":
    unittest.main()
