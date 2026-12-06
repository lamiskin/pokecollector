"""Live scan must not starve the database pool or block the event loop.

A phone sending frames quickly once wedged Dev: every in-flight identify,
preview-crop and witness request held its auth session's connection idle in a
transaction while it waited on CollectorVision or read its upload, the pool ran
dry, and the scan queue's background drain then waited for a connection on the
event loop itself, so nothing could finish and hand one back.
"""

import asyncio
import inspect
import threading
import types
import unittest
from unittest.mock import patch

try:
    from fastapi.routing import APIRoute

    from api import images, live_scan, live_scan_crops, live_scan_witness, scan_jobs
    from api.live_scan_common import current_user_released
    from database import release_idle_connection
    from services import card_artwork, scan_queue, scan_storage

    DEPS_AVAILABLE = True
except ModuleNotFoundError:
    DEPS_AVAILABLE = False


class _Session:
    def __init__(self):
        self.closed = 0

    def close(self):
        self.closed += 1


@unittest.skipUnless(DEPS_AVAILABLE, "backend dependencies not installed")
class ReleasedUserTests(unittest.TestCase):
    def test_hands_the_connection_back_and_keeps_the_user(self):
        user = types.SimpleNamespace(id=3, username="trainer")
        session = _Session()

        self.assertIs(current_user_released(user=user, db=session), user)
        self.assertEqual(session.closed, 1)

    def test_slow_async_routes_release_their_connection(self):
        def dependency_calls(router, path):
            route = next(r for r in router.routes if isinstance(r, APIRoute) and r.path.endswith(path))
            return [dep.call for dep in route.dependant.dependencies]

        for router, path in (
            (live_scan.router, "/identify"),
            (live_scan.router, "/preview-crop"),
            (live_scan_witness.router, "/witness"),
        ):
            with self.subTest(path=path):
                self.assertIn(current_user_released, dependency_calls(router, path))


@unittest.skipUnless(DEPS_AVAILABLE, "backend dependencies not installed")
class CropRouteTests(unittest.TestCase):
    """Review asks for every photo's crop at once, and a crop takes seconds."""

    def test_the_lookup_hands_the_connection_back(self):
        session = _Session()
        with patch.object(live_scan_crops, "_owned_job_ids", return_value=frozenset({1})), \
                patch.object(live_scan_crops, "_load_geometry", return_value=("img", None, None)), \
                patch.object(live_scan_crops, "_reference_card_id", return_value="base1-4"):
            lookup = live_scan_crops._crop_lookup(session, 3, "stem", "auto")
        self.assertEqual(lookup.card_id, "base1-4")
        self.assertEqual(session.closed, 1)

    def test_the_catalogue_image_is_read_once_on_a_short_connection(self):
        session = _Session()
        reads = []
        proposal = types.SimpleNamespace(crop=b"jpeg", refine="reference")

        def proposal_for(*_args, load_reference, **_kwargs):
            self.assertEqual(session.closed, 0)
            load_reference()
            self.assertEqual(session.closed, 1)
            return proposal

        lookup = live_scan_crops._CropLookup("img", None, None, "base1-4")
        with patch.object(live_scan_crops, "_proposal_for", side_effect=proposal_for), \
                patch.object(live_scan_crops, "_reference_image", side_effect=lambda db, card: reads.append(card) or "ref"), \
                patch.object(live_scan_crops, "_catalogue_toned", return_value=(b"toned", True)):
            result = live_scan_crops._crop_work(session, "stem", lookup, "auto", "catalogue")
        self.assertEqual(result, (proposal, b"toned", True))
        self.assertEqual(reads, ["base1-4"])

    def test_crops_run_on_their_own_bounded_pool(self):
        self.assertTrue(inspect.iscoroutinefunction(live_scan_crops.proposal_crop))
        self.assertLessEqual(live_scan_crops._crop_executor._max_workers, 4)


class _TxSession:
    """Just enough of a Session to see when a transaction ends."""

    def __init__(self, pending=False):
        self.events = []
        self.new = {"row"} if pending else set()
        self.dirty = set()
        self.deleted = set()

    def in_transaction(self):
        return True

    def commit(self):
        self.events.append("commit")


@unittest.skipUnless(DEPS_AVAILABLE, "backend dependencies not installed")
class ReleaseIdleConnectionTests(unittest.TestCase):
    def test_ends_a_read_only_transaction(self):
        session = _TxSession()
        release_idle_connection(session)
        self.assertEqual(session.events, ["commit"])

    def test_never_commits_pending_changes(self):
        session = _TxSession(pending=True)
        release_idle_connection(session)
        self.assertEqual(session.events, [])

    def test_a_card_image_fetch_holds_no_connection(self):
        session = _TxSession()
        session.query = lambda *_a: types.SimpleNamespace(
            filter=lambda *_b: types.SimpleNamespace(first=lambda: None)
        )
        session.add = lambda _entry: session.events.append("add")

        class Client:
            def get(self, url):
                session.events.append("fetch")
                return types.SimpleNamespace(raise_for_status=lambda: None, headers={}, content=b"img")

        card_artwork.get_or_fetch_card_image(session, "key", "https://example.invalid/a.png", client=Client())
        self.assertEqual(session.events[:2], ["commit", "fetch"])


@unittest.skipUnless(DEPS_AVAILABLE, "backend dependencies not installed")
class UploadWorkOffTheLoopTests(unittest.TestCase):
    def test_each_photo_is_processed_on_a_worker_thread(self):
        threads = {}
        sanitized = types.SimpleNamespace(width=10, height=14, rotation_cw=0, content_type="image/jpeg")

        def note(name, value):
            def run(*_args, **_kwargs):
                threads[name] = threading.get_ident()
                return value
            return run

        async def read(_upload, **_kwargs):
            return b"raw"

        async def scenario():
            loop_thread = threading.get_ident()
            added = []
            with patch.object(scan_storage, "read_limited_upload", side_effect=read), \
                    patch.object(scan_storage, "sanitize_image_bytes", side_effect=note("sanitize", sanitized)), \
                    patch.object(scan_storage, "store_sanitized_image", side_effect=note("store", ("1/abc.jpg", 3))), \
                    patch.object(scan_storage, "_write_derivatives", side_effect=note("derive", None)):
                created = await scan_storage._store_uploads(
                    types.SimpleNamespace(add=added.append),
                    types.SimpleNamespace(id=1),
                    5,
                    ["upload"],
                    start_position=0,
                    batch_modes=[False],
                    rotations=None,
                    capture_geometry=None,
                    now=None,
                )
            return loop_thread, created, added

        loop_thread, created, added = asyncio.run(scenario())
        self.assertEqual(len(created), 1)
        self.assertEqual(added, created)
        self.assertEqual(set(threads), {"sanitize", "store", "derive"})
        self.assertNotIn(loop_thread, threads.values())


@unittest.skipUnless(DEPS_AVAILABLE, "backend dependencies not installed")
class RequestDrainWorkerTests(unittest.TestCase):
    """A scan's recognition runs off the request loop, on its own loop."""

    def test_a_kick_drains_on_another_thread_and_loop(self):
        seen = {}
        done = threading.Event()

        async def drain(*, max_items):
            seen["thread"] = threading.get_ident()
            seen["loop"] = asyncio.get_running_loop()
            seen["max_items"] = max_items
            done.set()
            return 0

        async def request():
            with patch.object(scan_jobs, "drain_scan_queue", new=drain):
                scan_jobs._kick_drain(max_items=2)
                self.assertTrue(await asyncio.to_thread(done.wait, 5))
            return threading.get_ident(), asyncio.get_running_loop()

        request_thread, request_loop = asyncio.run(request())
        self.assertEqual(seen["max_items"], 2)
        self.assertNotEqual(seen["thread"], request_thread)
        self.assertIsNot(seen["loop"], request_loop)

    def test_a_failing_drain_is_logged_not_raised(self):
        async def drain(*, max_items):
            raise RuntimeError("boom")

        with self.assertLogs(scan_jobs.logger, level="ERROR"):
            scan_jobs._run_drain(drain, 1)


@unittest.skipUnless(DEPS_AVAILABLE, "backend dependencies not installed")
class ImageRouteSessionScopeTests(unittest.TestCase):
    def test_image_sessions_close_before_the_bytes_are_sent(self):
        routes = [r for r in images.router.routes if isinstance(r, APIRoute)]
        self.assertTrue(routes)
        for route in routes:
            with self.subTest(path=route.path):
                db_deps = [d for d in route.dependant.dependencies if d.call is images.get_db]
                self.assertTrue(db_deps)
                self.assertTrue(all(d.scope == "function" for d in db_deps))


@unittest.skipUnless(DEPS_AVAILABLE, "backend dependencies not installed")
class DrainOffTheLoopTests(unittest.TestCase):
    def test_claiming_runs_on_a_worker_thread(self):
        seen = []

        def claim():
            seen.append(threading.get_ident())
            return None

        async def drain():
            loop_thread = threading.get_ident()
            with patch.object(scan_queue, "_recover_and_claim", side_effect=claim):
                processed = await scan_queue.drain_scan_queue(max_items=3)
            return loop_thread, processed

        loop_thread, processed = asyncio.run(drain())

        self.assertEqual(processed, 0)
        self.assertEqual(len(seen), 1)
        self.assertNotEqual(seen[0], loop_thread)

    def test_a_slow_claim_does_not_freeze_other_requests(self):
        release = threading.Event()

        def claim():
            release.wait(timeout=5)
            return None

        async def scenario():
            with patch.object(scan_queue, "_recover_and_claim", side_effect=claim):
                drain = asyncio.create_task(scan_queue.drain_scan_queue(max_items=1))
                await asyncio.sleep(0.05)
                # The loop still serves other work while the claim waits.
                ticked = await asyncio.wait_for(asyncio.sleep(0, result=True), timeout=1)
                release.set()
                await drain
            return ticked

        self.assertTrue(asyncio.run(scenario()))


if __name__ == "__main__":
    unittest.main()
