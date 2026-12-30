"""Restoring a pre-sort-schema backup upgrades the schema before the next request."""
import asyncio
import io
import os
import shutil
import subprocess
import tempfile
import unittest
import uuid
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

try:
    import psycopg2
    from psycopg2 import sql
    from fastapi import UploadFile
    from sqlalchemy import create_engine, inspect
    from sqlalchemy.orm import sessionmaker

    from api import backup as backup_api
    from database import Base
    from services.binder_layout_schema import migrate_binder_layout_schema
    from services.postgres_cli import parse_database_url

    PG_DEPS = True
except ModuleNotFoundError:
    PG_DEPS = False

ENABLED = (
    PG_DEPS
    and os.getenv("BINDER_LAYOUTS_POSTGRES_TEST") == "1"
    and os.getenv("DATABASE_URL", "").startswith(("postgresql://", "postgres://"))
    and shutil.which("pg_dump") is not None
    and shutil.which("psql") is not None
)


def _connect(params):
    return psycopg2.connect(
        user=params["user"], password=params["password"],
        host=params["host"], port=params["port"], dbname=params["dbname"],
    )


@unittest.skipUnless(ENABLED, "requires an isolated PostgreSQL test database with pg_dump and psql")
class RestoreUpgradesOldSchemaTests(unittest.TestCase):
    def setUp(self):
        base = parse_database_url(os.environ["DATABASE_URL"])
        self.database_name = f"sort_restore_{uuid.uuid4().hex}"
        self.params = {**base, "dbname": self.database_name}
        admin = _connect({**base, "dbname": "postgres"})
        admin.autocommit = True
        with admin.cursor() as cursor:
            cursor.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(self.database_name)))
        admin.close()
        self.url = (
            f"postgresql://{self.params['user']}:{self.params['password']}@"
            f"{self.params['host']}:{self.params['port']}/{self.database_name}"
        )
        engine = create_engine(self.url)
        Base.metadata.create_all(engine)
        migrate_binder_layout_schema(engine)
        with engine.begin() as conn:
            conn.exec_driver_sql("ALTER TABLE binders DROP COLUMN page_sections")
            conn.exec_driver_sql("ALTER TABLE binders DROP COLUMN sort_protected")
            conn.exec_driver_sql("ALTER TABLE scan_jobs DROP COLUMN sort_state")
        engine.dispose()
        self.temp_dir = tempfile.TemporaryDirectory()
        dump_path = Path(self.temp_dir.name) / "old.sql"
        env = os.environ.copy()
        env["PGPASSWORD"] = self.params["password"]
        result = subprocess.run(
            [
                "pg_dump", "-h", self.params["host"], "-p", str(self.params["port"]),
                "-U", self.params["user"], "-d", self.database_name,
                "--clean", "--if-exists", "-f", str(dump_path),
            ],
            env=env, capture_output=True, text=True, timeout=120,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.dump_bytes = dump_path.read_bytes()

    def tearDown(self):
        admin = _connect({
            **parse_database_url(os.environ["DATABASE_URL"]),
            "dbname": "postgres",
        })
        admin.autocommit = True
        with admin.cursor() as cursor:
            cursor.execute(
                "SELECT pg_terminate_backend(pid) FROM pg_stat_activity "
                "WHERE datname = %s AND pid <> pg_backend_pid()",
                (self.database_name,),
            )
            cursor.execute(sql.SQL("DROP DATABASE IF EXISTS {}").format(sql.Identifier(self.database_name)))
        admin.close()
        self.temp_dir.cleanup()

    def test_restoring_pre_feature_dump_restores_sort_columns(self):
        engine = create_engine(self.url)
        Session = sessionmaker(bind=engine, autoflush=False)
        upload = UploadFile(file=io.BytesIO(self.dump_bytes), filename="old.sql")
        import database
        from services import digital_sets

        called = []

        def spy(name, owner, attribute):
            original = getattr(owner, attribute)

            def wrapper(*args, **kwargs):
                called.append(name)
                return original(*args, **kwargs)

            return patch.object(owner, attribute, side_effect=wrapper)

        with patch.object(backup_api, "DATABASE_URL", self.url), patch.object(
            backup_api, "BACKUP_DIR", self.temp_dir.name,
        ), patch.object(backup_api, "get_db_params", return_value=self.params), patch.object(
            backup_api, "_clear_idempotency_keys", return_value=None,
        ), spy("schema", database, "_run_migrations"), spy(
            "card_ids", database, "migrate_card_ids"
        ), spy("variants", database, "harden_collection_variant_constraints"), spy(
            "legacy_binder", database, "migrate_legacy_collection_binder_entries"
        ), spy("custom_owner", database, "migrate_custom_card_ownership"), spy(
            "admin_settings", database, "migrate_admin_user_settings"
        ), spy("digital", digital_sets, "refresh_digital_catalogue_flags"), Session() as db:
            result = asyncio.run(backup_api.restore_backup(
                file=upload, current_user=SimpleNamespace(role="admin"), db=db,
            ))
        self.assertEqual(result["message"], "Database restored successfully")
        self.assertIn("schema", called)
        self.assertIn("card_ids", called)
        self.assertIn("variants", called)
        self.assertIn("legacy_binder", called)
        self.assertIn("custom_owner", called)
        self.assertIn("admin_settings", called)
        self.assertIn("digital", called)
        columns = {col["name"] for col in inspect(engine).get_columns("binders")}
        self.assertIn("page_sections", columns)
        self.assertIn("sort_protected", columns)
        scan_columns = {col["name"] for col in inspect(engine).get_columns("scan_jobs")}
        self.assertIn("sort_state", scan_columns)
        engine.dispose()


if __name__ == "__main__":
    unittest.main()
