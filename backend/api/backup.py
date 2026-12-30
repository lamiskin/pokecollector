import datetime
import logging
import os
import subprocess
import tempfile
from pathlib import Path

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse
from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from api.auth import get_current_user
from database import get_db
from models import ImageCache, User
from services.postgres_cli import parse_database_url

router = APIRouter()
logger = logging.getLogger(__name__)

BACKUP_DIR = "/app/backups"
DATABASE_URL = os.getenv("DATABASE_URL", "")
RESTORE_CHUNK_SIZE = 1024 * 1024
# Last line of every export of selected groups, so a restore can refuse it.
EXPORT_MARKER = b"-- PokeCollector export: cannot be restored"
EXPORT_RESTORE_ERROR = (
    "This file is an export. Exports cannot be used to restore; "
    "only full backups can. Nothing was changed."
)
BACKUP_GROUPS = {
    "collection": [
        "collection",
        "wishlist",
        "wishlist_open_wishes",
        "binders",
        "binder_cards",
        "binder_placements",
        "binder_wishes",
        "printing_detail_tags",
        "collection_printing_detail_tags",
    ],
    "users": ["users", "user_settings", "settings", "printing_detail_tags"],
    "cards": ["cards", "sets", "price_history", "price_history_quotes", "custom_card_matches"],
    "products": [
        "product_purchases",
        "product_cards",
        "product_ledger_entries",
        "portfolio_snapshots",
        "printing_detail_tags",
        "product_card_printing_detail_tags",
        "product_ledger_printing_detail_tags",
    ],
    "system": ["sync_log"],
    "images": ["image_cache"],
}


class _TemporaryFileResponse(FileResponse):
    """Send a file and delete it, also when the download is interrupted."""

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            Path(self.path).unlink(missing_ok=True)


def get_db_params():
    """Parse DATABASE_URL into pg params."""
    return parse_database_url(DATABASE_URL)


def _upgrade_restored_schema(params: dict | None = None) -> None:
    """Run every startup schema upgrade on a restored dump."""
    from sqlalchemy import create_engine, inspect
    from sqlalchemy.engine import URL
    from sqlalchemy.orm import sessionmaker

    import database
    from models import Setting
    from services.auth_policy import load_auth_policy
    from services.binder_layout_schema import migrate_binder_layout_schema
    from services.digital_sets import refresh_digital_catalogue_flags

    params = params or get_db_params()
    if not params:
        return
    engine = create_engine(URL.create(
        "postgresql+psycopg2",
        username=params.get("user") or None,
        password=params.get("password") or None,
        host=params.get("host") or None,
        port=int(params["port"]) if params.get("port") else None,
        database=params.get("dbname") or None,
    ))
    old_session_factory = database.SessionLocal
    database.SessionLocal = sessionmaker(bind=engine, autocommit=False, autoflush=False)
    try:
        with engine.connect() as conn:
            database._run_migrations(conn)
        tables = set(inspect(engine).get_table_names())
        enable_oidc_schema = load_auth_policy().oidc is not None
        if enable_oidc_schema and "users" in tables:
            database.migrate_oidc_auth_schema(engine)
            database.migrate_oidc_transaction_schema(engine)
        if "binders" in tables:
            migrate_binder_layout_schema(engine)
        if "cards" in tables:
            try:
                database.migrate_card_ids()
            except Exception:
                logger.exception("Restored card id migration failed")
        if "collection" in tables:
            database.harden_collection_variant_constraints(engine)
        if {"binders", "binder_cards", "collection"} <= tables:
            try:
                database.migrate_legacy_collection_binder_entries()
            except Exception:
                logger.exception("Restored binder entry migration failed")
        if {"cards", "users"} <= tables:
            try:
                database.migrate_custom_card_ownership()
            except Exception:
                logger.exception("Restored custom card ownership migration failed")
        db = database.SessionLocal()
        try:
            if "settings" in tables:
                for key, value in database.DEFAULT_SETTINGS.items():
                    existing = db.query(Setting).filter(Setting.key == key).first()
                    if not existing:
                        if key == "tcgdex_sync_languages":
                            value = database._normalize_tcgdex_sync_languages(
                                os.environ.get("TCGDEX_SYNC_LANGUAGES", value)
                            )
                        db.add(Setting(key=key, value=str(value)))
                db.commit()
            if {"sets", "cards"} <= tables:
                try:
                    refresh_digital_catalogue_flags(db)
                    db.commit()
                except Exception:
                    db.rollback()
                    logger.warning("Restored digital catalogue flag refresh failed", exc_info=True)
            if {"settings", "users"} <= tables:
                try:
                    database.migrate_admin_user_settings(db)
                except Exception:
                    db.rollback()
                    logger.exception("Restored user settings migration failed")
        except Exception:
            db.rollback()
            logger.exception("Restored default settings migration failed")
        finally:
            db.close()
    finally:
        database.SessionLocal = old_session_factory
        engine.dispose()


@router.get("/download")
def download_backup(
    include: str = Query(
        default="full",
        description="Comma-separated: full,collection,users,cards,products,images",
    ),
    current_user: User = Depends(get_current_user),
):
    """Create and download a PostgreSQL dump."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    os.makedirs(BACKUP_DIR, exist_ok=True)
    params = get_db_params()
    if not params:
        raise HTTPException(status_code=500, detail="Database URL not configured")

    groups = [group.strip() for group in include.split(",") if group.strip()]
    timestamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
    is_export = "full" not in groups
    kind = "export" if is_export else "backup"
    filename = f"pokemon_tcg_{kind}_{timestamp}.sql"

    env = os.environ.copy()
    env["PGPASSWORD"] = params["password"]

    cmd = [
        "pg_dump",
        "-h", params["host"],
        "-p", params["port"],
        "-U", params["user"],
        "-d", params["dbname"],
        "--clean",
        "--if-exists",
    ]

    if not is_export:
        if "images" not in groups:
            # Keep the cache schema and its owned sequence, but omit the large cache rows.
            cmd.extend(["--exclude-table-data", "image_cache"])
    else:
        tables = []
        for group in groups:
            if group in BACKUP_GROUPS:
                tables.extend(BACKUP_GROUPS[group])
        tables = list(dict.fromkeys(tables))
        if not tables:
            raise HTTPException(status_code=400, detail="No valid backup groups selected")
        for table in tables:
            cmd.extend(["-t", table])

    # The dump holds password hashes and keys: mkstemp makes it owner-only, and
    # it is deleted once sent or as soon as anything fails.
    descriptor, filepath = tempfile.mkstemp(prefix="download_", suffix=".sql", dir=BACKUP_DIR)
    os.close(descriptor)
    cmd.extend(["-f", filepath])
    response = None

    try:
        result = subprocess.run(
            cmd,
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )

        if result.returncode != 0:
            logger.error("pg_dump failed: %s", result.stderr)
            raise HTTPException(status_code=500, detail="The backup could not be created. See the server log.")

        if is_export:
            with open(filepath, "ab") as export_file:
                export_file.write(b"\n" + EXPORT_MARKER + b"\n")

        response = _TemporaryFileResponse(
            filepath,
            media_type="application/sql",
            filename=filename,
            headers={"Content-Disposition": f"attachment; filename={filename}"},
        )
        return response

    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=500, detail="Backup timed out")
    except FileNotFoundError:
        raise HTTPException(status_code=500, detail="pg_dump not found")
    finally:
        if response is None:
            Path(filepath).unlink(missing_ok=True)


def _is_export(path: Path) -> bool:
    with open(path, "rb") as dump:
        dump.seek(0, os.SEEK_END)
        dump.seek(max(0, dump.tell() - 256))
        return dump.read().rstrip().endswith(EXPORT_MARKER)


def _clear_idempotency_keys() -> None:
    """Best-effort: drop every stored Idempotency-Key result after a restore.

    An older dump leaves newer keys whose business rows no longer exist, and
    replaying one would silently drop the add. A visible duplicate is safer.
    """
    try:
        from database import SessionLocal
        from models import IdempotencyKey

        with SessionLocal() as db:
            db.query(IdempotencyKey).delete(synchronize_session=False)
            db.commit()
    except Exception:
        logger.warning("Could not clear idempotency keys after restore", exc_info=True)


@router.post("/restore")
async def restore_backup(
    file: UploadFile = File(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Restore database from a SQL dump file."""
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")
    params = get_db_params()
    if not params:
        raise HTTPException(status_code=500, detail="Database URL not configured")

    if not (file.filename or "").lower().endswith(".sql"):
        raise HTTPException(status_code=400, detail="Only .sql files are accepted")

    restore_path: Path | None = None
    try:
        restore_dir = Path(BACKUP_DIR)
        restore_dir.mkdir(parents=True, exist_ok=True)
        restore_fd, raw_restore_path = tempfile.mkstemp(
            prefix="restore_",
            suffix=".sql",
            dir=restore_dir,
        )
        restore_path = Path(raw_restore_path)
        uploaded_bytes = 0
        with os.fdopen(restore_fd, "wb") as destination:
            while chunk := await file.read(RESTORE_CHUNK_SIZE):
                destination.write(chunk)
                uploaded_bytes += len(chunk)
        if uploaded_bytes == 0:
            raise HTTPException(status_code=400, detail="Backup file is empty")
        if _is_export(restore_path):
            raise HTTPException(status_code=400, detail=EXPORT_RESTORE_ERROR)

        env = os.environ.copy()
        env["PGPASSWORD"] = params["password"]
        # Signing in left this request's own transaction open with a read lock on
        # ``users``. The dump has to drop that table, so end the transaction first
        # or psql waits for this request until it times out.
        db.close()
        # In a worker thread, so other requests can finish and release theirs.
        result = await run_in_threadpool(
            subprocess.run,
            [
                "psql",
                "-h", params["host"],
                "-p", params["port"],
                "-U", params["user"],
                "-d", params["dbname"],
                "--no-psqlrc",
                "-v", "ON_ERROR_STOP=1",
                "--single-transaction",
                "-f", str(restore_path),
            ],
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )

        if result.returncode != 0:
            # Other stderr lines can quote rows of the backup.
            logger.error("psql restore failed: %s", "; ".join(
                line for line in result.stderr.splitlines() if "ERROR:" in line or "FATAL:" in line
            ))
            detail = "Restore failed and nothing was changed. See the server log."
            if "other objects depend on" in result.stderr:
                # Exports made before the marker existed usually fail this way.
                detail = (
                    "Restore failed and nothing was changed. If this file is an export, "
                    "it cannot be used to restore; only full backups can."
                )
            raise HTTPException(status_code=500, detail=detail)

        await run_in_threadpool(_upgrade_restored_schema, params)
        await run_in_threadpool(_clear_idempotency_keys)
        return {"message": "Database restored successfully"}

    except subprocess.TimeoutExpired:
        raise HTTPException(status_code=500, detail="Restore timed out")
    except FileNotFoundError:
        raise HTTPException(status_code=500, detail="psql not found")
    finally:
        if restore_path is not None:
            try:
                restore_path.unlink(missing_ok=True)
            except OSError:
                logger.warning("Could not remove temporary restore file %s", restore_path, exc_info=True)


def _image_cache_byte_size(db: Session) -> int | None:
    """Sum the cached blob sizes in SQL, without loading the blobs.

    PostgreSQL needs ``octet_length`` for ``bytea``; SQLite (tests) only knows
    ``length``. An unavailable size must not fail the clear operation.
    """
    dialect = getattr(getattr(db.get_bind(), "dialect", None), "name", None)
    size_expression = "octet_length(data)" if dialect == "postgresql" else "length(data)"
    try:
        total = db.execute(
            text(f"SELECT coalesce(sum({size_expression}), 0) FROM image_cache")
        ).scalar()
        return int(total or 0)
    except Exception:
        logger.warning("Could not measure the image cache size", exc_info=True)
        db.rollback()
        return None


@router.post("/clear-image-cache")
def clear_image_cache(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Delete the shared server image cache, not uploads or device downloads.

    Cached card images live in the ``image_cache`` table, not on disk, so the
    endpoint deletes those rows and reports how many were removed and, where
    the backend can measure it, how much space they occupied. Any files left
    under the legacy ``/app/images`` directory are removed as well.
    """
    if current_user.role != "admin":
        raise HTTPException(status_code=403, detail="Admin access required")

    bytes_freed = _image_cache_byte_size(db)
    try:
        deleted_count = db.query(ImageCache).delete(synchronize_session=False)
        db.commit()
    except SQLAlchemyError:
        db.rollback()
        logger.exception("Could not delete the server image cache")
        raise HTTPException(status_code=500, detail="Could not delete server image cache") from None

    import shutil
    images_dir = "/app/images"
    if os.path.exists(images_dir):
        shutil.rmtree(images_dir)
        os.makedirs(images_dir, exist_ok=True)

    if bytes_freed is None:
        message = f"Cleared {deleted_count} cached image(s)"
    else:
        message = f"Cleared {deleted_count} cached image(s), freed {bytes_freed} bytes"
    logger.info(message)
    # ``deleted`` is the fork's original key and ``deleted_count`` upstream's;
    # both are returned so existing clients and tests keep working.
    return {
        "deleted": deleted_count,
        "deleted_count": deleted_count,
        "bytes_freed": bytes_freed,
        "message": message,
    }
