"""A start whose database changes failed must not count as a finished upgrade."""

import asyncio
import os
import unittest
import uuid
from unittest.mock import Mock, patch

try:
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from sqlalchemy import create_engine, text
    from sqlalchemy.engine import make_url
    from sqlalchemy.orm import sessionmaker

    import database
    import main
    from api.auth import get_current_user
    from api.settings import router

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


@unittest.skipUnless(DEPS_AVAILABLE, "Backend dependencies are not installed")
class UnfinishedUpgradeTests(unittest.TestCase):
    def test_version_is_recorded_only_when_every_change_succeeded(self):
        async def start():
            async with main.lifespan(main.app):
                pass

        for failed in ([], ["ALTER TABLE cards"]):
            with self.subTest(failed=failed), \
                    patch.object(database, "failed_migrations", failed), \
                    patch("database.init_db"), \
                    patch("database.SessionLocal", return_value=Mock()), \
                    patch("services.startup_checks.validate_update_prerequisites"), \
                    patch("services.pre_upgrade_backup.maybe_create_pre_upgrade_backup"), \
                    patch("services.auth_admin.initialize_admin_accounts"), \
                    patch("services.public_profile.migrate_public_profile_handles",
                          return_value={"migrated": 0, "disabled": 0}), \
                    patch("services.debug_logging.configure_debug_logging"), \
                    patch("services.scheduler.start_scheduler") as started, \
                    patch("services.scheduler.stop_scheduler"), \
                    patch("services.pre_upgrade_backup.record_successful_app_version") as record:
                asyncio.run(start())
                started.assert_called_once()
                self.assertEqual(record.called, not failed)

    def test_only_admins_see_the_number_of_failed_changes(self):
        app = FastAPI()
        app.include_router(router, prefix="/api/settings")
        for role, status in (("admin", 200), ("trainer", 403)):
            with self.subTest(role=role), patch("api.settings.failed_migrations", ["a", "b"]):
                app.dependency_overrides[get_current_user] = lambda: Mock(id=1, role=role)
                response = TestClient(app).get("/api/settings/upgrade-status")
                self.assertEqual(response.status_code, status)
                if status == 200:
                    self.assertEqual(response.json(), {"failed_changes": 2})


@unittest.skipUnless(
    DEPS_AVAILABLE and os.environ.get("MONEY_POSTGRES_TEST") == "1",
    "requires an isolated PostgreSQL test server",
)
class FailedMigrationPostgresTests(unittest.TestCase):
    def setUp(self):
        url = make_url(os.environ["DATABASE_URL"])
        self.name = f"upgrade_{uuid.uuid4().hex}"
        self.server = create_engine(url, isolation_level="AUTOCOMMIT")
        with self.server.connect() as connection:
            connection.execute(text(f"CREATE DATABASE {self.name}"))
        self.engine = create_engine(url.set(database=self.name))

    def tearDown(self):
        self.engine.dispose()
        with self.server.connect() as connection:
            connection.execute(text(f"DROP DATABASE {self.name}"))
        self.server.dispose()

    def test_a_failed_change_is_reported_until_it_succeeds(self):
        with self.engine.begin() as connection:
            # Its indexes need columns this table does not have.
            connection.execute(text("CREATE TABLE card_image_overrides (id INTEGER)"))
        with patch.object(database, "engine", self.engine), \
                patch.object(database, "SessionLocal", sessionmaker(bind=self.engine, autoflush=False)):
            with self.assertLogs("database", "ERROR") as logs:
                database.init_db(enable_oidc_schema=False)
            self.assertTrue(any("card_image_overrides" in change for change in database.failed_migrations))
            self.assertIn("this upgrade is not complete", "\n".join(logs.output))
            with self.engine.begin() as connection:
                connection.execute(text("DROP TABLE card_image_overrides"))
            database.init_db(enable_oidc_schema=False)
            self.assertEqual(database.failed_migrations, [])


if __name__ == "__main__":
    unittest.main()
