"""Unusable amounts stored before validation are cleared at start-up."""

import os
import unittest
import uuid

try:
    from sqlalchemy import create_engine, text
    from sqlalchemy.engine import make_url
    from sqlalchemy.orm import Session

    import database
    import models

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False

ENABLED = DEPS_AVAILABLE and os.environ.get("MONEY_POSTGRES_TEST") == "1"


@unittest.skipUnless(ENABLED, "requires an isolated PostgreSQL test server")
class MoneyRepairTests(unittest.TestCase):
    def setUp(self):
        url = make_url(os.environ["DATABASE_URL"])
        self.name = f"money_{uuid.uuid4().hex}"
        self.server = create_engine(url, isolation_level="AUTOCOMMIT")
        with self.server.connect() as connection:
            connection.execute(text(f"CREATE DATABASE {self.name}"))
        self.engine = create_engine(url.set(database=self.name))
        database.Base.metadata.create_all(self.engine)

    def tearDown(self):
        self.engine.dispose()
        with self.server.connect() as connection:
            connection.execute(text(f"DROP DATABASE {self.name}"))
        self.server.dispose()

    def test_only_unusable_amounts_are_cleared(self):
        amounts = {"nan": "NaN", "inf": "Infinity", "neginf": "-Infinity", "neg": "-1", "zero": "0", "ok": "12.5"}
        with Session(self.engine) as db:
            for key, amount in amounts.items():
                db.add(models.Card(id=key, name="x", manual_value_override=float(amount)))
                db.flush()
                db.add(models.CollectionItem(card_id=key, quantity=1, variant="Normal", purchase_price=float(amount)))
            db.commit()
        with self.engine.connect() as connection:
            database._run_migrations(connection)
        expected = {"nan": None, "inf": None, "neginf": None, "neg": None, "zero": 0.0, "ok": 12.5}
        with self.engine.connect() as connection:
            for query in ("SELECT id, manual_value_override FROM cards", "SELECT card_id, purchase_price FROM collection"):
                with self.subTest(query=query):
                    self.assertEqual({row[0]: row[1] for row in connection.execute(text(query))}, expected)


if __name__ == "__main__":
    unittest.main()
