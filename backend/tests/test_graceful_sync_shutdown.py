"""Cooperative shutdown behavior for background price syncs."""

import datetime
import importlib.util
import os
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import textwrap
import threading
import time
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

try:
    from sqlalchemy import create_engine, text
    from sqlalchemy.orm import sessionmaker

    from database import Base
    from models import (
        Card,
        CollectionItem,
        PriceHistory,
        PriceHistoryQuote,
        SyncLog,
        User,
    )
    import services.scheduler as scheduler_module
    import services.sync_service as sync_service
    import services.suruga_ya_pricing as suruga_ya_pricing
    from services.stop_signal import (
        ORPHANED_PRICE_SYNC_MESSAGE,
        SHUTDOWN_STOP_MESSAGE,
        clear_stop,
        install_signal_handlers,
        is_stop_requested,
        request_stop,
        restore_signal_handlers,
        wait_for_stop,
    )

    DEPS = True
except ModuleNotFoundError:
    DEPS = False

UVICORN_AVAILABLE = DEPS and importlib.util.find_spec("uvicorn") is not None
POSTGRES_TEST_URL = os.getenv("TEST_POSTGRES_URL", "")


def _candidate(price: float):
    return suruga_ya_pricing.SurugaYaCandidate(
        title="Test",
        rarity_marker=None,
        is_holo=False,
        number="1",
        total=None,
        release_date=None,
        price_low=price,
        price_high=price,
        marketplace_price=None,
        in_stock=True,
        product_url="https://example.com/1",
    )


@unittest.skipUnless(DEPS, "Backend dependencies are not installed")
class PriceSyncShutdownTests(unittest.TestCase):
    def setUp(self):
        clear_stop()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        db_path = os.path.join(self.tmp.name, "price-sync.sqlite3")
        self.engine = create_engine(f"sqlite:///{db_path}")
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        self.user = User(username="collector", hashed_password="x", role="admin")
        self.db.add(self.user)
        self.db.flush()
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        clear_stop()
        self.db.close()
        self.engine.dispose()

    def add_tracked_cards(self, count: int):
        cards = []
        for index in range(count):
            card = Card(
                id=f"card-{index:02d}_en",
                tcg_card_id=f"card-{index:02d}",
                name=f"Card {index}",
                lang="en",
            )
            cards.append(card)
            self.db.add(card)
        self.db.flush()
        for card in cards:
            self.db.add(
                CollectionItem(
                    user_id=self.user.id,
                    card_id=card.id,
                    quantity=1,
                    variant="Normal",
                    lang="en",
                )
            )
        self.db.commit()
        return cards

    def card_payload(self, tcg_id: str, lang: str = "en"):
        index = int(tcg_id.split("-")[1])
        price = 10.0 + index
        return {
            "id": tcg_id,
            "localId": str(index),
            "name": f"Card {index}",
            "pricing": {
                "cardmarket": {
                    "avg": price,
                    "low": price - 1,
                    "avg30": price + 1,
                    "trend": price,
                }
            },
        }

    def fake_get_card(self, tcg_id: str, lang: str = "en"):
        return self.card_payload(tcg_id, lang)

    def test_stop_part_way_saves_completed_cards_and_marks_interrupted(self):
        self.add_tracked_cards(5)
        fetched = []

        def get_card(tcg_id, lang="en"):
            fetched.append(tcg_id)
            payload = self.card_payload(tcg_id, lang)
            if tcg_id == "card-02":
                request_stop()
            return payload

        with patch.object(sync_service.pokemon_api, "get_card", side_effect=get_card), \
                patch.object(sync_service, "check_wishlist_alerts") as alerts, \
                patch.object(sync_service, "take_portfolio_snapshot") as snapshot:
            result = sync_service.perform_price_sync(self.db)

        self.assertEqual(fetched, ["card-00", "card-01", "card-02"])
        self.assertEqual(result["status"], "interrupted")
        self.assertEqual(result["cards_updated"], 3)
        alerts.assert_called_once()
        self.assertEqual(set(alerts.call_args.args[1]), {"card-00_en", "card-01_en", "card-02_en"})
        snapshot.assert_not_called()

        with self.Session() as other:
            prices = {
                card.id: card.price_market
                for card in other.query(Card).order_by(Card.id).all()
            }
            self.assertAlmostEqual(prices["card-00_en"], 10.0)
            self.assertAlmostEqual(prices["card-01_en"], 11.0)
            self.assertAlmostEqual(prices["card-02_en"], 12.0)
            self.assertIsNone(prices["card-03_en"])
            self.assertIsNone(prices["card-04_en"])
            self.assertEqual(other.query(PriceHistory).count(), 3)
            log = other.query(SyncLog).one()
            self.assertEqual(log.sync_type, "price")
            self.assertEqual(log.status, "error")
            self.assertEqual(log.cards_updated, 3)
            self.assertEqual(log.error_message, SHUTDOWN_STOP_MESSAGE)
            self.assertIsNotNone(log.finished_at)

    def test_sync_started_after_stop_does_no_card_work(self):
        self.add_tracked_cards(3)
        request_stop()
        with patch.object(sync_service.pokemon_api, "get_card") as get_card, \
                patch.object(sync_service, "take_portfolio_snapshot") as snapshot, \
                patch.object(sync_service, "check_wishlist_alerts"):
            result = sync_service.perform_price_sync(self.db)

        get_card.assert_not_called()
        snapshot.assert_not_called()
        self.assertEqual(result["status"], "interrupted")
        self.assertEqual(result["cards_updated"], 0)
        with self.Session() as other:
            self.assertEqual(other.query(PriceHistory).count(), 0)
            log = other.query(SyncLog).one()
            self.assertEqual(log.status, "error")
            self.assertEqual(log.cards_updated, 0)
            self.assertEqual(log.error_message, SHUTDOWN_STOP_MESSAGE)

    def test_batch_commit_is_visible_from_second_session_before_run_ends(self):
        self.add_tracked_cards(25)
        seen = {}

        def get_card(tcg_id, lang="en"):
            if tcg_id == "card-20":
                with self.Session() as other:
                    seen["history"] = other.query(PriceHistory).count()
                    seen["price"] = other.query(Card).filter_by(id="card-00_en").one().price_market
                    seen["log_status"] = other.query(SyncLog).one().status
            return self.card_payload(tcg_id, lang)

        with patch.object(sync_service.pokemon_api, "get_card", side_effect=get_card), \
                patch.object(sync_service, "check_wishlist_alerts"), \
                patch.object(sync_service, "take_portfolio_snapshot"):
            result = sync_service.perform_price_sync(self.db)

        self.assertEqual(seen["history"], sync_service.PRICE_SYNC_BATCH_SIZE)
        self.assertAlmostEqual(seen["price"], 10.0)
        self.assertEqual(seen["log_status"], "running")
        self.assertEqual(result["status"], "success")
        self.assertEqual(result["cards_updated"], 25)
        with self.Session() as other:
            self.assertEqual(other.query(PriceHistory).count(), 25)

    def test_later_failure_keeps_committed_batches_and_reports_truthful_count(self):
        self.add_tracked_cards(45)
        real_record = sync_service.record_price_history_batch
        calls = []

        def record(db, cards, **kwargs):
            calls.append(len(cards))
            if len(calls) == 2:
                raise RuntimeError("later batch failed")
            return real_record(db, cards, **kwargs)

        with patch.object(sync_service.pokemon_api, "get_card", side_effect=self.fake_get_card), \
                patch.object(sync_service, "record_price_history_batch", side_effect=record), \
                patch.object(sync_service, "take_portfolio_snapshot"):
            with self.assertRaisesRegex(RuntimeError, "later batch failed"):
                sync_service.perform_price_sync(self.db)

        self.assertEqual(calls[0], 20)
        with self.Session() as other:
            self.assertEqual(other.query(PriceHistory).count(), 20)
            saved = other.query(Card).filter_by(id="card-00_en").one()
            unsaved = other.query(Card).filter_by(id="card-20_en").one()
            self.assertAlmostEqual(saved.price_market, 10.0)
            self.assertIsNone(unsaved.price_market)
            log = other.query(SyncLog).one()
            self.assertEqual(log.status, "error")
            self.assertEqual(log.cards_updated, 20)
            self.assertEqual(log.error_message, "Sync failed. See the server log.")

    def test_one_failing_card_does_not_lose_its_neighbours(self):
        self.add_tracked_cards(5)
        real_upsert = sync_service.upsert_card

        def flaky_upsert(db, card_data, **kwargs):
            if card_data["id"] == "card-02_en":
                card = db.query(Card).filter_by(id="card-02_en").one()
                card.price_market = 999.0
                db.flush()
                raise RuntimeError("one card database error")
            return real_upsert(db, card_data, **kwargs)

        with patch.object(sync_service.pokemon_api, "get_card", side_effect=self.fake_get_card), \
                patch.object(sync_service, "upsert_card", side_effect=flaky_upsert), \
                patch.object(sync_service, "check_wishlist_alerts"), \
                patch.object(sync_service, "take_portfolio_snapshot"):
            result = sync_service.perform_price_sync(self.db)

        self.assertEqual(result["status"], "success")
        self.assertEqual(result["cards_updated"], 4)
        with self.Session() as other:
            prices = {
                card.id: card.price_market
                for card in other.query(Card).order_by(Card.id).all()
            }
            self.assertAlmostEqual(prices["card-00_en"], 10.0)
            self.assertAlmostEqual(prices["card-01_en"], 11.0)
            self.assertIsNone(prices["card-02_en"])
            self.assertAlmostEqual(prices["card-03_en"], 13.0)
            self.assertAlmostEqual(prices["card-04_en"], 14.0)
            self.assertEqual(other.query(PriceHistory).count(), 4)
            log = other.query(SyncLog).one()
            self.assertEqual(log.status, "success")
            self.assertEqual(log.cards_updated, 4)

    def test_no_tcgdex_data_records_attempt_timestamp_and_keeps_count(self):
        self.add_tracked_cards(2)

        def get_card(tcg_id, lang="en"):
            if tcg_id == "card-01":
                return None
            return self.card_payload(tcg_id, lang)

        with patch.object(sync_service.pokemon_api, "get_card", side_effect=get_card), \
                patch.object(sync_service, "check_wishlist_alerts"), \
                patch.object(sync_service, "take_portfolio_snapshot"):
            result = sync_service.perform_price_sync(self.db)

        self.assertEqual(result["status"], "success")
        self.assertEqual(result["cards_updated"], 1)
        with self.Session() as other:
            first = other.query(Card).filter_by(id="card-00_en").one()
            second = other.query(Card).filter_by(id="card-01_en").one()
            self.assertAlmostEqual(first.price_market, 10.0)
            self.assertIsNone(second.price_market)
            self.assertIsNotNone(second.last_price_sync_attempt_at)

    def test_normal_run_alerts_snapshot_once_and_history_is_not_duplicated(self):
        self.add_tracked_cards(3)
        with patch.object(sync_service.pokemon_api, "get_card", side_effect=self.fake_get_card):
            with patch.object(sync_service, "check_wishlist_alerts") as alerts, \
                    patch.object(sync_service, "take_portfolio_snapshot") as snapshot:
                first = sync_service.perform_price_sync(self.db)
            self.assertEqual(first["status"], "success")
            self.assertEqual(first["cards_updated"], 3)
            alerts.assert_called_once()
            snapshot.assert_called_once()
            self.assertEqual(
                set(alerts.call_args.args[1]),
                {"card-00_en", "card-01_en", "card-02_en"},
            )

            with patch.object(sync_service, "check_wishlist_alerts") as alerts_again, \
                    patch.object(sync_service, "take_portfolio_snapshot") as snapshot_again:
                second = sync_service.perform_price_sync(self.db)
            self.assertEqual(second["status"], "success")
            self.assertEqual(second["cards_updated"], 3)
            alerts_again.assert_called_once()
            snapshot_again.assert_called_once()

        with self.Session() as other:
            self.assertEqual(other.query(PriceHistory).count(), 3)
            log = other.query(SyncLog).order_by(SyncLog.id.desc()).first()
            self.assertEqual(log.status, "success")
            self.assertEqual(log.cards_updated, 3)

    def test_exchange_rate_lookup_runs_before_card_writes(self):
        self.add_tracked_cards(2)
        events = []
        real_upsert = sync_service.upsert_card

        def get_card(tcg_id, lang="en"):
            payload = self.card_payload(tcg_id, lang)
            if tcg_id == "card-01":
                payload["pricing"]["tcgplayer"] = {
                    "unit": "USD",
                    "normal": {"marketPrice": 5.0},
                }
            return payload

        def record_rate(*args, **kwargs):
            events.append("rate")
            return {"rate": 0.9}

        def record_upsert(db, card_data, **kwargs):
            events.append("upsert")
            return real_upsert(db, card_data, **kwargs)

        with patch.object(sync_service.pokemon_api, "get_card", side_effect=get_card), \
                patch("services.exchange_rates.get_exchange_rate", side_effect=record_rate), \
                patch.object(sync_service, "upsert_card", side_effect=record_upsert), \
                patch.object(sync_service, "check_wishlist_alerts"), \
                patch.object(sync_service, "take_portfolio_snapshot"):
            result = sync_service.perform_price_sync(self.db)

        self.assertEqual(result["status"], "success")
        self.assertEqual(events[0], "rate")
        self.assertEqual(events.count("rate"), 1)
        self.assertIn("upsert", events)
        with self.Session() as other:
            card = other.query(Card).filter_by(id="card-01_en").one()
            self.assertAlmostEqual(card.price_tcg_usd_to_eur, 0.9)

    def test_existing_card_is_reread_after_downloads(self):
        self.add_tracked_cards(2)
        download_started = threading.Event()
        release_download = threading.Event()
        outcome = {}

        def get_card(tcg_id, lang="en"):
            if tcg_id == "card-01":
                download_started.set()
                if not release_download.wait(timeout=10):
                    raise TimeoutError("timed out waiting to release download")
            return self.card_payload(tcg_id, lang)

        def run_sync():
            db = self.Session()
            try:
                outcome["result"] = sync_service.perform_price_sync(db)
            except Exception as exc:
                outcome["error"] = exc
            finally:
                db.close()

        observed = {}
        with patch.object(sync_service.pokemon_api, "get_card", side_effect=get_card), \
                patch.object(sync_service, "check_wishlist_alerts"), \
                patch.object(sync_service, "take_portfolio_snapshot"):
            worker = threading.Thread(target=run_sync, daemon=True)
            worker.start()
            try:
                self.assertTrue(download_started.wait(timeout=5))
                with self.Session() as other:
                    other.execute(
                        text(
                            "UPDATE cards SET price_tcg_normal_market = 42.5 "
                            "WHERE id = 'card-00_en'"
                        )
                    )
                    other.commit()
                    observed["price"] = (
                        other.query(Card).filter_by(id="card-00_en").one().price_tcg_normal_market
                    )
            finally:
                release_download.set()
                worker.join(timeout=10)

        self.assertFalse(worker.is_alive())
        self.assertNotIn("error", outcome, outcome.get("error"))
        self.assertEqual(observed["price"], 42.5)
        with self.Session() as other:
            card = other.query(Card).filter_by(id="card-00_en").one()
            self.assertEqual(card.price_tcg_normal_market, 42.5)


@unittest.skipUnless(DEPS, "Backend dependencies are not installed")
class JpPriceSyncShutdownTests(unittest.TestCase):
    def setUp(self):
        clear_stop()
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        db_path = os.path.join(self.tmp.name, "jp-price-sync.sqlite3")
        self.engine = create_engine(f"sqlite:///{db_path}")
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        user = User(username="collector", hashed_password="x", role="admin")
        self.db.add(user)
        self.db.flush()
        cards = [
            Card(id="ja-1", tcg_card_id="ja-1", name="First", lang="ja", number="1"),
            Card(id="ja-2", tcg_card_id="ja-2", name="Second", lang="ja", number="2"),
        ]
        self.db.add_all(cards)
        self.db.flush()
        self.db.add_all(
            [
                CollectionItem(user_id=user.id, card_id=card.id, quantity=1, variant="Normal", lang="ja")
                for card in cards
            ]
        )
        self.db.commit()
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        clear_stop()
        self.db.close()
        self.engine.dispose()

    def test_stop_during_delay_returns_without_waiting_it_out(self):
        found = _candidate(1000.0)
        real_wait = wait_for_stop
        waited = []

        def interrupt_wait(timeout):
            waited.append(timeout)
            request_stop()
            return real_wait(timeout)

        with patch.object(suruga_ya_pricing, "fetch_candidates", return_value=[found]) as fetch, \
                patch.object(suruga_ya_pricing, "select_best_match", return_value=found), \
                patch.object(suruga_ya_pricing, "fetch_jpy_to_eur_rate", return_value=0.005), \
                patch.object(suruga_ya_pricing, "REQUEST_DELAY_SECONDS", 5.0), \
                patch.object(suruga_ya_pricing, "wait_for_stop", side_effect=interrupt_wait):
            started = time.monotonic()
            result = suruga_ya_pricing.sync_jp_prices_for_collection(self.db)
            elapsed = time.monotonic() - started

        self.assertLess(elapsed, 1.0)
        self.assertEqual(waited, [5.0])
        self.assertEqual(fetch.call_count, 1)
        self.assertTrue(result["interrupted"])
        self.assertEqual(result["attempted"], 1)
        self.assertEqual(result["updated"], 1)
        with self.Session() as other:
            first = other.query(Card).filter_by(id="ja-1").one()
            second = other.query(Card).filter_by(id="ja-2").one()
            self.assertIsNotNone(first.price_jpy_updated_at)
            self.assertIsNone(second.price_jpy_updated_at)
            self.assertEqual(other.query(PriceHistoryQuote).count(), 1)

    def test_stop_already_requested_does_no_card_work(self):
        request_stop()
        with patch.object(suruga_ya_pricing, "fetch_candidates") as fetch, \
                patch.object(suruga_ya_pricing, "fetch_jpy_to_eur_rate") as rate:
            result = suruga_ya_pricing.sync_jp_prices_for_collection(self.db)

        fetch.assert_not_called()
        rate.assert_not_called()
        self.assertTrue(result["interrupted"])
        self.assertEqual(result["attempted"], 0)
        self.assertEqual(result["updated"], 0)

    def test_run_jp_price_sync_marks_interrupted_log(self):
        with patch("database.SessionLocal", return_value=self.db), \
                patch.object(
                    suruga_ya_pricing,
                    "sync_jp_prices_for_collection",
                    return_value={
                        "attempted": 2,
                        "updated": 1,
                        "no_match": 0,
                        "failed": 1,
                        "interrupted": True,
                    },
                ):
            scheduler_module.run_jp_price_sync()

        log = self.db.query(SyncLog).one()
        self.assertEqual(log.sync_type, "jp_price")
        self.assertEqual(log.status, "error")
        self.assertEqual(log.cards_updated, 1)
        self.assertEqual(log.error_message, SHUTDOWN_STOP_MESSAGE)
        self.assertIsNotNone(log.finished_at)


@unittest.skipUnless(DEPS, "Backend dependencies are not installed")
class StartupCleanupTests(unittest.TestCase):
    def setUp(self):
        clear_stop()
        self.engine = create_engine("sqlite:///:memory:")
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        clear_stop()
        self.db.close()
        self.engine.dispose()

    def test_marks_running_price_and_jp_price_rows_only(self):
        now = datetime.datetime.utcnow()
        rows = [
            SyncLog(sync_type="price", status="running", started_at=now),
            SyncLog(sync_type="jp_price", status="running", started_at=now),
            SyncLog(sync_type="full", status="running", started_at=now),
            SyncLog(sync_type="price", status="success", started_at=now, finished_at=now),
            SyncLog(sync_type="jp_price", status="error", started_at=now, finished_at=now),
        ]
        self.db.add_all(rows)
        self.db.commit()

        marked = scheduler_module.mark_orphaned_price_sync_rows_failed(self.db)

        self.assertEqual(marked, 2)
        self.db.expire_all()
        by_type_and_status = self.db.query(SyncLog).all()
        for row in by_type_and_status:
            if row.sync_type in ("price", "jp_price") and row.status == "error" and row.error_message:
                self.assertIn(ORPHANED_PRICE_SYNC_MESSAGE, row.error_message)
                self.assertIsNotNone(row.finished_at)
        full_row = self.db.query(SyncLog).filter_by(sync_type="full").one()
        self.assertEqual(full_row.status, "running")
        self.assertEqual(
            self.db.query(SyncLog).filter_by(sync_type="price", status="success").count(), 1
        )
        untouched_errors = self.db.query(SyncLog).filter_by(
            sync_type="jp_price", status="error"
        ).all()
        self.assertEqual(len(untouched_errors), 2)
        self.assertEqual(
            sorted(row.error_message is None for row in untouched_errors),
            [False, True],
        )

    def test_start_scheduler_clears_stop_and_cleans_rows_before_start(self):
        now = datetime.datetime.utcnow()
        self.db.add(SyncLog(sync_type="price", status="running", started_at=now))
        self.db.commit()
        request_stop()
        observed = {}

        Session = self.Session

        class FakeScheduler:
            running = False

            def __init__(self):
                self.started = False

            def add_job(self, *args, **kwargs):
                pass

            def start(self):
                self.started = True
                with Session() as db:
                    observed["status_during_start"] = db.query(SyncLog).one().status

        fake = FakeScheduler()
        with patch("database.SessionLocal", self.Session), \
                patch.object(scheduler_module, "scheduler", fake), \
                patch.object(scheduler_module, "_get_full_sync_interval_days", return_value=5), \
                patch.object(scheduler_module, "_get_price_sync_interval_minutes", return_value=30), \
                patch.object(scheduler_module, "_get_artwork_sweep_interval_hours", return_value=6), \
                patch.object(scheduler_module, "_get_artwork_sweep_batch_size", return_value=40), \
                patch("services.pokedex_backfill.startup_pokedex_backfill_enabled", return_value=False), \
                patch("services.pokedex_backfill.pokedex_metadata_backfill_completed", return_value=True), \
                patch("services.pokedex_backfill.missing_pokedex_metadata_count", return_value=0), \
                patch("services.cv_catalog.library_installed", return_value=False):
            scheduler_module.start_scheduler()

        self.assertTrue(fake.started)
        self.assertFalse(is_stop_requested())
        self.assertEqual(observed["status_during_start"], "error")

    def test_signal_hook_skips_off_main_thread(self):
        results = []

        def install_off_main():
            results.append(install_signal_handlers())

        thread = threading.Thread(target=install_off_main)
        thread.start()
        thread.join()

        self.assertEqual(results, [[]])


@unittest.skipUnless(
    DEPS and POSTGRES_TEST_URL.startswith("postgresql"),
    "TEST_POSTGRES_URL is required for PostgreSQL coverage",
)
class PriceSyncPostgresTests(unittest.TestCase):
    def setUp(self):
        clear_stop()
        self.schema = f"graceful_sync_test_{uuid.uuid4().hex}"
        self.admin_engine = create_engine(POSTGRES_TEST_URL, isolation_level="AUTOCOMMIT")
        with self.admin_engine.connect() as conn:
            conn.execute(text(f'CREATE SCHEMA "{self.schema}"'))
        self.engine = create_engine(
            POSTGRES_TEST_URL,
            connect_args={"options": f"-csearch_path={self.schema}"},
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine, autoflush=False)
        self.db = self.Session()
        self.user = User(username="collector", hashed_password="x", role="admin")
        self.db.add(self.user)
        self.db.flush()
        self.addCleanup(self._cleanup)

    def _cleanup(self):
        clear_stop()
        try:
            self.db.close()
        except Exception:
            pass
        self.engine.dispose()
        with self.admin_engine.connect() as conn:
            conn.execute(text(f'DROP SCHEMA IF EXISTS "{self.schema}" CASCADE'))
        self.admin_engine.dispose()

    def add_tracked_cards(self, count):
        cards = []
        for index in range(count):
            card = Card(
                id=f"card-{index:02d}_en",
                tcg_card_id=f"card-{index:02d}",
                name=f"Card {index}",
                lang="en",
            )
            cards.append(card)
            self.db.add(card)
        self.db.flush()
        for card in cards:
            self.db.add(
                CollectionItem(
                    user_id=self.user.id,
                    card_id=card.id,
                    quantity=1,
                    variant="Normal",
                    lang="en",
                )
            )
        self.db.commit()

    def card_payload(self, tcg_id, lang="en"):
        index = int(tcg_id.split("-")[1])
        price = 10.0 + index
        return {
            "id": tcg_id,
            "localId": str(index),
            "name": f"Card {index}",
            "pricing": {
                "cardmarket": {
                    "avg": price,
                    "low": price - 1,
                    "avg30": price + 1,
                    "trend": price,
                }
            },
        }

    def fake_get_card(self, tcg_id, lang="en"):
        return self.card_payload(tcg_id, lang)

    def test_download_does_not_hold_earlier_card_row_lock(self):
        self.add_tracked_cards(3)
        download_started = threading.Event()
        release_download = threading.Event()
        outcome = {}

        def get_card(tcg_id, lang="en"):
            if tcg_id == "card-01":
                download_started.set()
                if not release_download.wait(timeout=10):
                    raise TimeoutError("timed out waiting to release download")
            return self.card_payload(tcg_id, lang)

        def run_sync():
            db = self.Session()
            try:
                outcome["result"] = sync_service.perform_price_sync(db)
            except Exception as exc:
                outcome["error"] = exc
            finally:
                db.close()

        observed = {}
        with patch.object(sync_service.pokemon_api, "get_card", side_effect=get_card), \
                patch.object(sync_service, "check_wishlist_alerts"), \
                patch.object(sync_service, "take_portfolio_snapshot"):
            worker = threading.Thread(target=run_sync, daemon=True)
            worker.start()
            try:
                self.assertTrue(download_started.wait(timeout=5))
                other = self.Session()
                try:
                    other.execute(text("SET LOCAL lock_timeout = '500ms'"))
                    other.execute(
                        text(
                            "UPDATE cards SET name = :name, price_tcg_normal_market = :price "
                            "WHERE id = :card_id"
                        ),
                        {
                            "name": "Edited during download",
                            "price": 42.5,
                            "card_id": "card-00_en",
                        },
                    )
                    other.commit()
                    updated = other.query(Card).filter_by(id="card-00_en").one()
                    observed["name"] = updated.name
                    observed["price"] = updated.price_tcg_normal_market
                finally:
                    other.close()
            finally:
                release_download.set()
                worker.join(timeout=10)

        self.assertFalse(worker.is_alive())
        self.assertNotIn("error", outcome, outcome.get("error"))
        self.assertEqual(observed["name"], "Edited during download")
        self.assertEqual(observed["price"], 42.5)
        self.assertEqual(outcome["result"]["status"], "success")
        with self.Session() as other:
            card = other.query(Card).filter_by(id="card-00_en").one()
            self.assertEqual(card.price_tcg_normal_market, 42.5)

    def test_failing_card_inside_batch_does_not_lose_neighbours(self):
        self.add_tracked_cards(5)
        real_upsert = sync_service.upsert_card

        def flaky_upsert(db, card_data, **kwargs):
            if card_data["id"] == "card-02_en":
                card = db.query(Card).filter_by(id="card-02_en").one()
                card.price_market = 999.0
                db.flush()
                raise RuntimeError("one card database error")
            return real_upsert(db, card_data, **kwargs)

        with patch.object(sync_service.pokemon_api, "get_card", side_effect=self.fake_get_card), \
                patch.object(sync_service, "upsert_card", side_effect=flaky_upsert), \
                patch.object(sync_service, "check_wishlist_alerts"), \
                patch.object(sync_service, "take_portfolio_snapshot"):
            result = sync_service.perform_price_sync(self.db)

        self.assertEqual(result["status"], "success")
        self.assertEqual(result["cards_updated"], 4)
        with self.Session() as other:
            prices = {
                card.id: card.price_market
                for card in other.query(Card).order_by(Card.id).all()
            }
            self.assertAlmostEqual(prices["card-00_en"], 10.0)
            self.assertAlmostEqual(prices["card-01_en"], 11.0)
            self.assertIsNone(prices["card-02_en"])
            self.assertAlmostEqual(prices["card-03_en"], 13.0)
            self.assertAlmostEqual(prices["card-04_en"], 14.0)
            self.assertEqual(other.query(PriceHistory).count(), 4)
            log = other.query(SyncLog).one()
            self.assertEqual(log.status, "success")
            self.assertEqual(log.cards_updated, 4)

    def test_stop_part_way_keeps_downloaded_cards(self):
        self.add_tracked_cards(5)
        fetched = []

        def get_card(tcg_id, lang="en"):
            fetched.append(tcg_id)
            payload = self.card_payload(tcg_id, lang)
            if tcg_id == "card-02":
                request_stop()
            return payload

        with patch.object(sync_service.pokemon_api, "get_card", side_effect=get_card), \
                patch.object(sync_service, "check_wishlist_alerts") as alerts, \
                patch.object(sync_service, "take_portfolio_snapshot") as snapshot:
            result = sync_service.perform_price_sync(self.db)

        self.assertEqual(fetched, ["card-00", "card-01", "card-02"])
        self.assertEqual(result["status"], "interrupted")
        self.assertEqual(result["cards_updated"], 3)
        alerts.assert_called_once()
        self.assertEqual(
            set(alerts.call_args.args[1]),
            {"card-00_en", "card-01_en", "card-02_en"},
        )
        snapshot.assert_not_called()
        with self.Session() as other:
            prices = {
                card.id: card.price_market
                for card in other.query(Card).order_by(Card.id).all()
            }
            self.assertAlmostEqual(prices["card-00_en"], 10.0)
            self.assertAlmostEqual(prices["card-01_en"], 11.0)
            self.assertAlmostEqual(prices["card-02_en"], 12.0)
            self.assertIsNone(prices["card-03_en"])
            self.assertIsNone(prices["card-04_en"])
            self.assertEqual(other.query(PriceHistory).count(), 3)
            log = other.query(SyncLog).one()
            self.assertEqual(log.status, "error")
            self.assertEqual(log.cards_updated, 3)
            self.assertEqual(log.error_message, SHUTDOWN_STOP_MESSAGE)


PROCESS_APP = textwrap.dedent(
    """
    import os
    import sqlite3
    import time
    from contextlib import asynccontextmanager

    from fastapi import BackgroundTasks, FastAPI

    from services.stop_signal import (
        clear_stop,
        install_signal_handlers,
        is_stop_requested,
        restore_signal_handlers,
    )

    DB_PATH = os.environ["TEST_DB"]
    USE_HOOK = os.environ.get("USE_HOOK", "1") == "1"


    def _db():
        con = sqlite3.connect(DB_PATH)
        return con


    def init_db():
        with _db() as con:
            con.execute("CREATE TABLE IF NOT EXISTS progress (n INTEGER PRIMARY KEY)")
            con.execute("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)")


    def set_meta(key, value):
        with _db() as con:
            con.execute("INSERT OR REPLACE INTO meta VALUES (?, ?)", (key, value))


    def slow_sync():
        for n in range(100):
            if is_stop_requested():
                set_meta("stopped", "1")
                return
            with _db() as con:
                con.execute("INSERT INTO progress(n) VALUES (?)", (n,))
            time.sleep(0.2)
        set_meta("finished", "1")


    @asynccontextmanager
    async def lifespan(app):
        init_db()
        clear_stop()
        installed = install_signal_handlers() if USE_HOOK else []
        try:
            yield
        finally:
            restore_signal_handlers(installed)
            set_meta("shutdown", "1")


    app = FastAPI(lifespan=lifespan)


    @app.get("/health")
    def health():
        return {"ok": True}


    @app.post("/start")
    def start(background_tasks: BackgroundTasks):
        background_tasks.add_task(slow_sync)
        return {"started": True}
    """
)


@unittest.skipUnless(UVICORN_AVAILABLE, "uvicorn is not installed")
class ProcessShutdownTests(unittest.TestCase):
    def _free_port(self):
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            return sock.getsockname()[1]

    def _read_progress(self, db_path):
        if not os.path.exists(db_path):
            return 0
        try:
            with sqlite3.connect(db_path) as con:
                return con.execute("SELECT COUNT(*) FROM progress").fetchone()[0]
        except sqlite3.Error:
            return 0

    def _read_meta(self, db_path):
        try:
            with sqlite3.connect(db_path) as con:
                return dict(con.execute("SELECT key, value FROM meta").fetchall())
        except sqlite3.Error:
            return {}

    def _start_app(self, use_hook: bool):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        script_path = Path(tmp.name) / "app.py"
        script_path.write_text(PROCESS_APP, encoding="utf-8")
        db_path = os.path.join(tmp.name, "progress.sqlite3")
        log_path = os.path.join(tmp.name, "uvicorn.log")
        port = self._free_port()
        backend_dir = Path(__file__).resolve().parents[1]
        env = os.environ.copy()
        env["PYTHONPATH"] = str(backend_dir) + os.pathsep + env.get("PYTHONPATH", "")
        env["TEST_DB"] = db_path
        env["USE_HOOK"] = "1" if use_hook else "0"
        log_file = open(log_path, "wb")
        self.addCleanup(log_file.close)
        proc = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "uvicorn",
                "app:app",
                "--host",
                "127.0.0.1",
                "--port",
                str(port),
                "--log-level",
                "warning",
            ],
            cwd=tmp.name,
            env=env,
            stdout=log_file,
            stderr=subprocess.STDOUT,
        )

        import httpx

        deadline = time.monotonic() + 10
        ready = False
        while time.monotonic() < deadline:
            if proc.poll() is not None:
                break
            try:
                response = httpx.get(f"http://127.0.0.1:{port}/health", timeout=0.5)
                if response.status_code == 200:
                    ready = True
                    break
            except httpx.HTTPError:
                time.sleep(0.05)
        if not ready:
            log_file.flush()
            output = Path(log_path).read_text(encoding="utf-8", errors="replace")
            proc.kill()
            proc.wait(timeout=5)
            self.fail(f"uvicorn did not start:\n{output}")

        response = httpx.post(f"http://127.0.0.1:{port}/start", timeout=2)
        self.assertEqual(response.status_code, 200)
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and self._read_progress(db_path) < 1:
            time.sleep(0.05)
        self.assertGreaterEqual(self._read_progress(db_path), 1)
        return proc, port, db_path, log_path

    def test_sigterm_stops_background_task_promptly_and_saves_work(self):
        proc, port, db_path, log_path = self._start_app(use_hook=True)
        try:
            proc.send_signal(signal.SIGTERM)
            started = time.monotonic()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.fail("uvicorn did not exit within 5s after SIGTERM")
            elapsed = time.monotonic() - started
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)

        progress = self._read_progress(db_path)
        meta = self._read_meta(db_path)
        self.assertLess(elapsed, 5)
        self.assertGreater(progress, 0)
        self.assertLess(progress, 100)
        self.assertEqual(meta.get("stopped"), "1")
        self.assertEqual(meta.get("shutdown"), "1")
        self.assertIsNone(meta.get("finished"))

    def test_without_signal_hook_uvicorn_waits_for_background_task(self):
        proc, port, db_path, log_path = self._start_app(use_hook=False)
        try:
            proc.send_signal(signal.SIGTERM)
            time.sleep(1.2)
            self.assertIsNone(
                proc.poll(),
                "uvicorn exited promptly without the stop hook; the test would not catch a regression",
            )
            self.assertLess(self._read_progress(db_path), 100)
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)


if __name__ == "__main__":
    unittest.main()
