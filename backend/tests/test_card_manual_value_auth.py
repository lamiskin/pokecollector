"""The manual fallback value is stored on the shared card row.

Setting it changes the card's value for every user, so only an admin may.
"""

import os
import unittest
from unittest.mock import patch

os.environ.setdefault("JWT_SECRET_KEY", "unit-test-manual-value-key")

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, true
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    API_TEST_DEPS_AVAILABLE = True
except ModuleNotFoundError:  # pragma: no cover - lightweight environments
    API_TEST_DEPS_AVAILABLE = False


@unittest.skipUnless(API_TEST_DEPS_AVAILABLE, "FastAPI/httpx are not installed")
class ManualValueAuthorizationTests(unittest.TestCase):
    def setUp(self):
        from api.auth import get_current_user
        from api.cards import router as cards_router
        from database import Base, get_db
        from models import Card, User

        engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()
        self.admin = User(username="admin", hashed_password="x", role="admin")
        self.trainer = User(username="trainer", hashed_password="x", role="trainer")
        self.card = Card(id="vs1-041_ja", tcg_card_id="vs1-041", name="Synthetic", lang="ja")
        self.db.add_all([self.admin, self.trainer, self.card])
        self.db.commit()

        self.app = FastAPI()
        self.app.include_router(cards_router, prefix="/api/cards")
        self.app.dependency_overrides[get_db] = lambda: self.db
        self.get_current_user = get_current_user
        self._set_user(self.trainer)
        self.client = TestClient(self.app)
        # Catalogue visibility depends on sync-language settings this test does
        # not exercise; every card is visible here.
        self.visibility = patch("api.cards.visible_card_filter", lambda *args, **kwargs: true())
        self.visibility.start()

    def tearDown(self):
        self.visibility.stop()
        self.db.close()

    def _set_user(self, user):
        self.app.dependency_overrides[self.get_current_user] = lambda: user

    def test_trainer_cannot_set_the_shared_manual_value(self):
        response = self.client.put(
            "/api/cards/vs1-041_ja/manual-value", json={"manual_value_override": 999.0}
        )
        self.assertEqual(response.status_code, 403)
        self.db.refresh(self.card)
        self.assertIsNone(self.card.manual_value_override)

    def test_trainer_cannot_clear_an_existing_manual_value(self):
        self.card.manual_value_override = 12.5
        self.db.commit()
        response = self.client.put(
            "/api/cards/vs1-041_ja/manual-value", json={"manual_value_override": None}
        )
        self.assertEqual(response.status_code, 403)
        self.db.refresh(self.card)
        self.assertEqual(self.card.manual_value_override, 12.5)

    def test_admin_can_set_and_clear_the_manual_value(self):
        self._set_user(self.admin)
        response = self.client.put(
            "/api/cards/vs1-041_ja/manual-value", json={"manual_value_override": 12.5}
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["manual_value_override"], 12.5)

        response = self.client.put(
            "/api/cards/vs1-041_ja/manual-value", json={"manual_value_override": None}
        )
        self.assertEqual(response.status_code, 200)
        self.db.refresh(self.card)
        self.assertIsNone(self.card.manual_value_override)


if __name__ == "__main__":
    unittest.main()
