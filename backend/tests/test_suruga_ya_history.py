import unittest
from unittest.mock import patch

try:
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker

    from database import Base
    from models import Card, CollectionItem, PriceHistoryQuote, User
    from services import suruga_ya_pricing
    from services.sync_service import record_price_history_batch

    DEPS = True
except ModuleNotFoundError:
    DEPS = False


@unittest.skipUnless(DEPS, "backend dependencies not installed in this lightweight test environment")
class SurugaYaHistoryTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(self.engine)
        self.db = sessionmaker(bind=self.engine, autoflush=False)()
        user = User(username="collector", hashed_password="x", role="admin")
        self.card = Card(id="ja-1", name="Test", lang="ja", number="1")
        self.db.add_all([user, self.card])
        self.db.flush()
        self.db.add(CollectionItem(user_id=user.id, card_id="ja-1", quantity=1, variant="Normal"))
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def sync(self, **prices):
        found = suruga_ya_pricing.SurugaYaCandidate(**{
            "title": "Test", "rarity_marker": None, "is_holo": False, "number": "1", "total": None,
            "release_date": None, "price_low": None, "price_high": None, "marketplace_price": None,
            "in_stock": True, "product_url": "https://example.com/1", **prices,
        })
        with patch.object(suruga_ya_pricing, "fetch_candidates", return_value=[found]), \
                patch.object(suruga_ya_pricing, "select_best_match", return_value=found), \
                patch.object(suruga_ya_pricing, "fetch_jpy_to_eur_rate", return_value=0.005), \
                patch.object(suruga_ya_pricing, "wait_for_stop", return_value=False):
            return suruga_ya_pricing.sync_jp_prices_for_collection(self.db)

    def quotes(self):
        return self.db.query(PriceHistoryQuote).all()

    def test_a_check_records_the_yen_price(self):
        self.assertEqual(self.sync(price_low=1000, price_high=1400, is_holo=True)["updated"], 1)
        quote, = self.quotes()
        self.assertEqual((quote.source, quote.finish, quote.amount, quote.currency), ("suruga_ya", "Holo", 1200, "JPY"))
        self.assertAlmostEqual(quote.eur_rate, 0.005)

    def test_a_second_check_on_one_day_does_not_fail_or_duplicate(self):
        self.sync(price_low=1000)
        self.assertEqual(self.sync(price_low=2000)["failed"], 0)
        self.assertEqual([quote.amount for quote in self.quotes()], [1000])

    def test_a_listing_without_a_price_records_nothing(self):
        self.assertEqual(self.sync()["updated"], 1)
        self.assertEqual(self.quotes(), [])

    def test_the_daily_sync_does_not_repeat_the_stored_yen_price(self):
        self.sync(price_low=1000)
        self.db.query(PriceHistoryQuote).delete()
        record_price_history_batch(self.db, [self.card])
        self.assertEqual(self.quotes(), [])


if __name__ == "__main__":
    unittest.main()
