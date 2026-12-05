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

    from api import live_scan, live_scan_crops, live_scan_witness
    from api.live_scan_common import current_user_released
    from services import scan_queue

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
