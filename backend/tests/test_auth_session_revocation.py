"""Changing a password signs out the account's other sessions."""

import os
import unittest

os.environ.setdefault("JWT_SECRET_KEY", "unit-test-session-revocation-key")

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import router
    from database import Base, get_db
    from models import User
    from services.auth import create_access_token, create_user_token, hash_password

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "FastAPI dependencies are not installed")
class SessionRevocationTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine(
            "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool,
        )
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()
        self.addCleanup(self.db.close)
        self.admin = User(username="admin", hashed_password=hash_password("old"), role="admin", is_active=True)
        self.trainer = User(
            username="misty", hashed_password=hash_password("old"), role="trainer", is_active=True,
        )
        self.db.add_all([self.admin, self.trainer])
        self.db.commit()
        app = FastAPI()
        app.include_router(router, prefix="/api/auth")
        app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(app)

    def request(self, method, path, token, **kwargs):
        return self.client.request(
            method, f"/api/auth{path}", headers={"Authorization": f"Bearer {token}"}, **kwargs,
        )

    def status(self, token):
        return self.request("GET", "/me", token).status_code

    def assert_only_new_session_survives(self, response, old):
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.status(old), 401)
        self.assertEqual(self.status(response.json()["access_token"]), 200)

    def test_changing_your_password_keeps_only_this_session(self):
        old = create_user_token(self.trainer)
        self.assertEqual(self.status(old), 200)
        response = self.request("PUT", "/me/password", old, json={"current_password": "old", "new_password": "new-password"})
        self.assert_only_new_session_survives(response, old)

    def test_a_forced_change_keeps_only_this_session(self):
        self.trainer.must_change_password = True
        self.db.commit()
        old = create_user_token(self.trainer)
        response = self.request("PUT", "/me/force-password", old, json={"new_password": "new-password"})
        self.assert_only_new_session_survives(response, old)

    def test_an_admin_reset_signs_that_user_out_and_shares_no_token(self):
        old, admin = create_user_token(self.trainer), create_user_token(self.admin)
        response = self.request("PUT", f"/users/{self.trainer.id}", admin, json={"password": "new-password"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertNotIn("access_token", response.json())
        self.assertEqual(self.status(old), 401)
        self.assertEqual(self.status(admin), 200)

    def test_an_admin_reset_asks_for_a_new_password_unless_told_otherwise(self):
        admin = create_user_token(self.admin)
        for sent, expected in (({}, True), ({"must_change_password": False}, False), ({"must_change_password": True}, True)):
            with self.subTest(sent=sent):
                response = self.request(
                    "PUT", f"/users/{self.trainer.id}", admin, json={"password": "new-password", **sent},
                )
                self.assertEqual(response.status_code, 200, response.text)
                self.db.refresh(self.trainer)
                self.assertEqual(self.trainer.must_change_password, expected)

    def test_an_admin_changing_their_own_password_stays_signed_in(self):
        old = create_user_token(self.admin)
        response = self.request("PUT", f"/users/{self.admin.id}", old, json={"password": "new-password"})
        self.assert_only_new_session_survives(response, old)
        self.db.refresh(self.admin)
        self.assertFalse(self.admin.must_change_password)

    def test_a_session_from_before_the_upgrade_lasts_until_the_password_changes(self):
        legacy = create_access_token({"sub": str(self.trainer.id), "role": "trainer"})
        self.assertEqual(self.status(legacy), 200)
        response = self.request("PUT", "/me/password", legacy, json={"current_password": "old", "new_password": "new-password"})
        self.assert_only_new_session_survives(response, legacy)

    def test_other_account_edits_do_not_sign_anyone_out(self):
        old, admin = create_user_token(self.trainer), create_user_token(self.admin)
        self.assertEqual(self.request("PUT", f"/users/{self.trainer.id}", admin, json={"avatar_id": 7}).status_code, 200)
        self.assertEqual(self.status(old), 200)


if __name__ == "__main__":
    unittest.main()
