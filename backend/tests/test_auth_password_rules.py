"""New passwords are checked, and a required change is enforced by the server."""

import os
import unittest
from unittest.mock import patch

os.environ.setdefault("JWT_SECRET_KEY", "unit-test-password-rules-key")

try:
    from fastapi import Depends, FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine
    from sqlalchemy.orm import sessionmaker
    from sqlalchemy.pool import StaticPool

    from api.auth import get_current_user, router
    from database import Base, get_db
    from models import User
    from services.auth import create_user_token, hash_password

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "FastAPI dependencies are not installed")
class PasswordRuleTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine(
            "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool,
        )
        Base.metadata.create_all(engine)
        self.db = sessionmaker(bind=engine)()
        self.addCleanup(self.db.close)
        self.admin = User(username="admin", hashed_password=hash_password("old"), role="admin", is_active=True)
        self.trainer = User(username="misty", hashed_password=hash_password("old"), role="trainer", is_active=True)
        self.db.add_all([self.admin, self.trainer])
        self.db.commit()
        self.multi_user = patch("api.auth.get_setting", return_value="true").start()
        self.addCleanup(patch.stopall)
        app = FastAPI()
        app.include_router(router, prefix="/api/auth")
        app.dependency_overrides[get_db] = lambda: self.db

        @app.get("/api/private")
        def private(user: User = Depends(get_current_user)):
            return {"id": user.id}

        self.client = TestClient(app)

    def request(self, method, path, user, **kwargs):
        headers = {"Authorization": f"Bearer {create_user_token(user)}"}
        return self.client.request(method, f"/api{path}", headers=headers, **kwargs)

    def test_unusable_new_passwords_are_refused_everywhere(self):
        # 25 three-byte characters are 75 bytes, more than bcrypt accepts.
        for password in ("", "short", "x" * 73, "\u20ac" * 25):
            routes = [
                ("PUT", "/auth/me/password", self.trainer, {"current_password": "old", "new_password": password}),
                ("PUT", f"/auth/users/{self.trainer.id}", self.admin, {"password": password}),
                ("POST", "/auth/users", self.admin, {"username": "brock", "password": password}),
            ]
            for method, path, user, body in routes:
                with self.subTest(path=path, length=len(password)):
                    self.assertEqual(self.request(method, path, user, json=body).status_code, 400)
            self.trainer.must_change_password = True
            self.db.commit()
            with self.subTest(path="force", length=len(password)):
                response = self.request("PUT", "/auth/me/force-password", self.trainer, json={"new_password": password})
                self.assertEqual(response.status_code, 400)
            self.trainer.must_change_password = False
            self.db.commit()
        self.assertEqual(self.db.query(User).count(), 2)

    def test_a_short_password_from_before_still_signs_in(self):
        response = self.client.post("/api/auth/login", data={"username": "misty", "password": "old"})
        self.assertEqual(response.status_code, 200, response.text)

    def test_only_known_roles_are_stored(self):
        create = {"username": "brock", "password": "long-enough", "role": "emperor"}
        self.assertEqual(self.request("POST", "/auth/users", self.admin, json=create).status_code, 400)
        edit = self.request("PUT", f"/auth/users/{self.trainer.id}", self.admin, json={"role": "emperor"})
        self.assertEqual(edit.status_code, 400)
        create["role"] = "trainer"
        self.assertEqual(self.request("POST", "/auth/users", self.admin, json=create).status_code, 200)

    def test_a_required_change_blocks_everything_else_until_it_is_done(self):
        self.trainer.must_change_password = True
        self.db.commit()
        refused = self.request("GET", "/private", self.trainer)
        self.assertEqual(refused.status_code, 403)
        self.assertEqual(refused.json()["detail"]["code"], "password_change_required")
        self.assertTrue(self.request("GET", "/auth/me", self.trainer).json()["must_change_password"])
        changed = self.request("PUT", "/auth/me/force-password", self.trainer, json={"new_password": "long-enough"})
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(self.request("GET", "/private", self.trainer).status_code, 200)

    def test_single_user_mode_never_asks(self):
        self.multi_user.return_value = "false"
        self.admin.must_change_password = True
        self.db.commit()
        self.assertEqual(self.client.get("/api/private").status_code, 200)


if __name__ == "__main__":
    unittest.main()
