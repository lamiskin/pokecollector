"""Regressions and contract tests for the sort sweep fixes.

Each test drives the real sort API and production services. The focused tests
below correspond to the seed 9 bug, bugs 3/4/5/8/12, finish changes after
filing, photos added after the list exists, legacy frozen plans, the answers
payload, and the all-or-nothing bulk tick endpoint.
"""
import copy
import datetime
import os
import tempfile
import threading
import unittest
from unittest.mock import AsyncMock, patch

from tests import test_sort_invariants as inv

try:
    from fastapi.testclient import TestClient
    from models import (
        BinderCard, BinderPlacement, CollectionItem, ScanJob, ScanJobItem, User,
    )
    from services.sort_plan import order_plan_tasks

    DEPS = inv.INVARIANT_DEPS
except ModuleNotFoundError:
    DEPS = False


@unittest.skipUnless(DEPS, "backend test dependencies are not installed")
class SortSweepFixTests(inv.SortInvariantCases):
    requires_postgres = False

    def binder_pages(self, binder_id):
        self.db.expire_all()
        return dict(self.db.get(inv.Binder, binder_id).page_sections or {})

    # ── seed 9 / bug 4 ───────────────────────────────────────────────────

    def test_box_ticked_card_does_not_block_changing_another_card_to_box(self):
        red = self.add_binder("Red", pages=1, sections={"1": "water"})
        a = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        b = self.add_card("Tauros", types=["Colorless"], dex_ids=[128])
        self.place_owned(b, red, 1, 1, condition="LP")
        job, items = self.make_job([a, b])
        ka, kb = [str(item.id) for item in items]
        view = self.begin(job)
        view = self.choose(job, view, {kb: {"decision": "keep"}})
        view = self.file_pile(job, view)
        view = self.plan(job).json()
        self.assertTrue(any(task["kind"] == "box" for task in view["plan"]["tasks"]))
        box_task = next(task for task in view["plan"]["tasks"] if task["kind"] == "box" and task.get("item_id") == items[0].id)
        view = self.tick(job, box_task["id"], True, view["rev"])
        answer = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {kb: {"decision": "keep_both"}}},
        )
        self.assertEqual(answer.status_code, 200, answer.text)
        changed = answer.json()
        self.assertTrue(
            any(task.get("item_id") == items[1].id for task in changed["plan"]["tasks"]),
            "the changed card was not given a box task",
        )
        self.assertEqual(
            changed["ticks"][box_task["id"]]["on"], True,
            "the ticked box card was disturbed",
        )

    def test_accept_spare_after_plan_marks_page_and_places_card(self):
        red = self.add_binder("Red", pages=2, sections={"1": "fire"})
        for n in range(2, 13):
            self.place_owned(
                self.add_card(f"Filler {n}", types=["Fire"], dex_ids=[300 + n * 20]),
                red, 1, n,
            )
        a = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        b = self.add_card("Tauros", types=["Colorless"], dex_ids=[128])
        job, items = self.make_job([a, b])
        ka, kb = [str(item.id) for item in items]
        view = self.begin(job)
        view = self.choose(job, view, {kb: {"accept_spare": False}})
        view = self.file_pile(job, view)
        view = self.plan(job).json()
        # A planned pocket is filled in the binder workspace.
        self.place_owned(
            self.add_card("Intruder", types=["Fire"], dex_ids=[900]),
            red, 1, 1,
        )
        view = self.reload(job)
        unit = next(
            task["unit_key"] for task in view["plan"]["tasks"]
            if task.get("item_id") == items[0].id
        )
        view = self.plan(job, unit=unit).json()
        spare_question = next(
            question for question in view["questions"]
            if question["type"] == "spare"
        )
        self.assertEqual(spare_question["item_ids"], [items[0].id])
        answer = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {ka: {"accept_spare": True}}},
        )
        self.assertEqual(answer.status_code, 200, answer.text)
        changed = answer.json()
        self.assertEqual(self.binder_pages(red.id).get("2"), "fire")
        task = next(
            task for task in changed["plan"]["tasks"]
            if task.get("item_id") == items[0].id
        )
        self.assertEqual(
            (task["to"]["kind"], task["to"]["binder_id"], task["to"]["page"]),
            ("pocket", red.id, 2),
        )
        self.assertEqual(
            [question for question in changed["questions"] if question["type"] == "spare"],
            [],
        )

    def test_box_ticked_card_can_accept_spare_after_replan(self):
        red = self.add_binder("Red", pages=2, sections={"1": "fire"})
        for n in range(2, 13):
            self.place_owned(
                self.add_card(f"Filler {n}", types=["Fire"], dex_ids=[300 + n * 20]),
                red, 1, n,
            )
        a = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        b = self.add_card("Tauros", types=["Colorless"], dex_ids=[128])
        job, items = self.make_job([a, b])
        ka, kb = [str(item.id) for item in items]
        view = self.begin(job)
        view = self.choose(job, view, {kb: {"accept_spare": False}})
        view = self.file_pile(job, view)
        view = self.plan(job).json()
        view = self.tick(job, f"box:{items[1].id}", True, view["rev"])
        self.place_owned(
            self.add_card("Intruder", types=["Fire"], dex_ids=[900]),
            red, 1, 1,
        )
        view = self.reload(job)
        unit = next(
            task["unit_key"] for task in view["plan"]["tasks"]
            if task.get("item_id") == items[0].id
        )
        view = self.plan(job, unit=unit).json()
        answer = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {ka: {"accept_spare": True}}},
        )
        self.assertEqual(answer.status_code, 200, answer.text)
        changed = answer.json()
        self.assertEqual(self.binder_pages(red.id).get("2"), "fire")
        task = next(
            task for task in changed["plan"]["tasks"]
            if task.get("item_id") == items[0].id
        )
        self.assertEqual(task["to"]["kind"], "pocket")

    # ── bug 3 ────────────────────────────────────────────────────────────

    def test_plan_task_into_freed_pocket_waits_for_moving_task(self):
        red = self.add_binder("Red", pages=2, sections={"1": "fire", "2": "fire"})
        self.place_owned(
            self.add_card("Charmander", types=["Fire"], dex_ids=[4]),
            red, 1, 1,
        )
        for n in range(2, 13):
            self.place_owned(
                self.add_card(f"Filler {n}", types=["Fire"], dex_ids=[300 + n * 20]),
                red, 1, n,
            )
        meleon = self.add_card("Charmeleon", types=["Fire"], dex_ids=[5])
        tork = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        job, _items = self.make_job([meleon, tork])
        view = self.begin(job)
        view = self.file_pile(job, view)
        view = self.plan(job).json()
        tasks = view["plan"]["tasks"]
        move_task = next(
            task for task in tasks
            if task["kind"] == "move" and (task.get("from") or {}).get("kind") == "pocket"
        )
        source = (
            move_task["from"]["binder_id"],
            move_task["from"]["page"],
            move_task["from"]["slot"],
        )
        into = next(
            task for task in tasks
            if task is not move_task
            and (task.get("to") or {}).get("kind") == "pocket"
            and (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"]) == source
        )
        self.assertIn(move_task["id"], into.get("after") or [])
        ids = [str(task["id"]) for task in tasks]
        self.assertLess(ids.index(str(move_task["id"])), ids.index(str(into["id"])))
        self.assertEqual(
            [str(task["id"]) for task in order_plan_tasks(copy.deepcopy(tasks))],
            ids,
        )

    # ── bug 5 ────────────────────────────────────────────────────────────

    def test_answer_change_that_would_drop_card_is_refused_atomically(self):
        self.add_binder("Red", pages=1, sections={"1": "fire", "2": "colorless"})
        a = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        job, items = self.make_job([a])
        key = str(items[0].id)
        view = self.file_pile(job, self.begin(job))
        view = self.plan(job).json()
        self.assertTrue(any(task.get("item_id") == items[0].id for task in view["plan"]["tasks"]))
        before = self.physical_snapshot()
        answer = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": view["rev"], "choices": {key: {"variant": "Holo"}}},
        )
        self.assertEqual(answer.status_code, 409, answer.text)
        detail = answer.json()["detail"]
        self.assertEqual(detail["code"], "sort_answer_needs_question")
        self.assertEqual(detail["item_id"], items[0].id)
        self.assertIn("holo", detail["question_types"])
        self.assertEqual(self.physical_snapshot(), before)
        reloaded = self.reload(job)
        self.assertEqual(reloaded["rev"], view["rev"])
        self.assertEqual(reloaded["plan"]["tasks"], view["plan"]["tasks"])
        self.assertEqual(reloaded["choices"].get(key), view["choices"].get(key))

    # ── bug 8 / bug 12 ───────────────────────────────────────────────────

    def test_changing_the_card_for_an_item_clears_old_answers(self):
        red = self.add_binder("Red", pages=4, sections={
            "1": "fire", "2": "supporters", "3": "items", "4": "water",
        })
        first = self.add_card("Wrong Mon", types=["Fire"], dex_ids=[4])
        right = self.add_card("Right Mon", types=["Water"], dex_ids=[7])
        self.place_owned(first, red, 1, 1, condition="LP")
        self.place_owned(right, red, 4, 1, condition="LP")
        job, items = self.make_job([first])
        items[0].matches = items[0].matches + [
            {"id": right.id, "tcg_card_id": right.tcg_card_id, "name": right.name},
        ]
        self.db.commit()
        key = str(items[0].id)
        view = self.begin(job)
        view = self.choose(job, view, {key: {"decision": "keep"}})
        fixed = self.choose(job, view, {key: {"card_id": right.id}})
        self.assertEqual(fixed["choices"][key], {"card_id": right.id})
        self.assertEqual(fixed["verdicts"][key]["verdict"], "swap")
        self.assertEqual(fixed["questions"], [])

    def test_duplicate_winner_answers_reconcile_without_stale_winners(self):
        self.add_binder("Red", pages=1, sections={"1": "fire", "2": "water"})
        a, b, c = [
            self.add_card("Twin", types=["Fire"], dex_ids=[4], rarity="Rare")
            for _ in range(3)
        ]
        x = self.add_card("Elsewhere", types=["Water"], dex_ids=[7])
        job, items = self.make_job([a, b, c])
        items[0].matches = items[0].matches + [
            {"id": x.id, "tcg_card_id": x.tcg_card_id, "name": x.name},
        ]
        self.db.commit()
        ia, ib, ic = [item.id for item in items]

        def dup_question(view):
            return next(
                question for question in view["questions"]
                if question["type"] == "duplicate"
            )

        view = self.begin(job)
        self.assertTrue(dup_question(view)["blocking"])
        view = self.choose(job, view, {str(ia): {"duplicate_winner": ib}})
        self.assertFalse(dup_question(view)["blocking"])
        view = self.choose(job, view, {str(ia): {"card_id": x.id}})
        view = self.choose(job, view, {str(ib): {"duplicate_winner": ic}})
        view = self.choose(job, view, {str(ia): {"card_id": a.id}})
        question = dup_question(view)
        self.assertFalse(question["blocking"])
        winners = {
            choice.get("duplicate_winner")
            for choice in view["choices"].values()
            if isinstance(choice, dict) and choice.get("duplicate_winner") is not None
        }
        self.assertEqual(len(winners), 1)
        for winner in (ia, ib):
            changed = self.choose(job, view, {str(ia): {"duplicate_winner": winner}})
            question = dup_question(changed)
            self.assertFalse(question["blocking"])
            winner_record = next(
                record for record in changed["verdicts"].values()
                if record.get("item_id") == winner
            )
            self.assertNotEqual(winner_record.get("reason"), "duplicate")
            self.assertNotEqual(winner_record.get("reason"), "duplicate_other")
            self._assert_duplicate_question_invariants(0, "winner", changed)
            # Leave the next iteration a clean single winner on item A.
            view = self.choose(job, changed, {str(ia): {"duplicate_winner": winner}})

    # ── finish change after filing ───────────────────────────────────────

    def test_finish_change_updates_the_filed_collection_copy(self):
        red = self.add_binder("Red", pages=1, sections={"1": "fire"})
        card = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        job, items = self.make_job([card])
        key = str(items[0].id)
        view = self.file_pile(job, self.begin(job))
        view = self.plan(job).json()
        item = self.db.get(ScanJobItem, items[0].id)
        undo = item.review_outcome["undo"]
        row_id = undo["collection"]["item_id"]
        changed = self.choose(job, view, {key: {"variant": "Reverse Holo"}})
        self.assertEqual(changed["verdicts"][key]["variant"], "Reverse Holo")
        self.db.expire_all()
        row = self.db.get(CollectionItem, row_id)
        self.assertEqual(row.variant, "Reverse Holo")
        self.assertEqual(row.quantity, 1)
        refreshed = self.db.get(ScanJobItem, items[0].id)
        self.assertEqual(refreshed.review_outcome["variant"], "Reverse Holo")
        self.assertEqual(refreshed.review_outcome["undo"]["collection"]["variant"], "Reverse Holo")

    def test_finish_change_splits_a_merged_row_and_moves_its_allocation(self):
        red = self.add_binder("Red", pages=1, sections={"1": "fire"})
        card = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        existing_item, _existing_entry = self.place_owned(
            card, self.box, variant="Normal", condition="NM", quantity=1,
        )
        job, items = self.make_job([card])
        key = str(items[0].id)
        view = self.file_pile(job, self.begin(job))
        self.db.expire_all()
        merged = self.db.get(CollectionItem, existing_item.id)
        self.assertEqual(merged.quantity, 2)
        view = self.plan(job).json()
        changed = self.choose(job, view, {key: {"variant": "Reverse Holo"}})
        self.assertEqual(changed["verdicts"][key]["variant"], "Reverse Holo")
        self.db.expire_all()
        old_row = self.db.get(CollectionItem, existing_item.id)
        self.assertEqual((old_row.quantity, old_row.variant, old_row.condition), (1, "Normal", "NM"))
        item = self.db.get(ScanJobItem, items[0].id)
        recorded = item.review_outcome["undo"]["collection"]
        new_row = self.db.get(CollectionItem, recorded["item_id"])
        new_row_id = new_row.id
        self.assertNotEqual(new_row.id, old_row.id)
        self.assertEqual((new_row.quantity, new_row.variant, new_row.condition), (1, "Reverse Holo", "NM"))
        self.assertEqual(recorded["variant"], "Reverse Holo")
        binder_undo = item.review_outcome["undo"]["binder"]
        self.assertIsNotNone(binder_undo)
        new_binder_card = self.db.get(BinderCard, binder_undo["binder_card_id"])
        self.assertEqual(new_binder_card.collection_item_id, new_row.id)
        self.assertEqual(new_binder_card.binder_id, self.hold.id)
        self.assertEqual(new_binder_card.required_quantity, 1)
        self.assertEqual(
            self.db.query(BinderCard).filter(
                BinderCard.binder_id == self.hold.id,
                BinderCard.collection_item_id == old_row.id,
            ).count(),
            0,
        )
        # The scan's recorded undo still reverses the split row cleanly.
        reopen = self.client.post(
            f"/api/cards/recognize/jobs/{job.id}/items/{items[0].id}/reopen",
            json={},
        )
        self.assertEqual(reopen.status_code, 200, reopen.text)
        self.db.expire_all()
        self.assertEqual(self.db.get(CollectionItem, existing_item.id).quantity, 1)
        self.assertIsNone(self.db.get(CollectionItem, new_row_id))

    # ── suspected: photos added after list / closing ─────────────────────

    def test_append_photo_after_plan_is_rejected_clearly(self):
        from tests.test_scan_jobs_api import _jpeg_bytes

        self.add_binder("Red", pages=1, sections={"1": "fire"})
        card = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        late = self.add_card("Late", types=["Fire"], dex_ids=[58])
        job, _items = self.make_job([card])
        view = self.file_pile(job, self.begin(job))
        self.assertEqual(self.plan(job).status_code, 200)
        with patch("api.recognize.get_gemini_key", return_value="secret-key"), \
                patch("api.scan_jobs.drain_scan_queue", new=AsyncMock(return_value=0)):
            response = self.client.post(
                f"/api/cards/recognize/jobs/{job.id}/items",
                files=[("files", ("late.jpg", _jpeg_bytes(), "image/jpeg"))],
            )
        self.assertEqual(response.status_code, 409, response.text)
        self.assertEqual(response.json()["detail"]["code"], "sort_plan_frozen")
        self.assertEqual(
            self.db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).count(), 1,
        )
        self.assertIsNotNone(self.db.get(inv.Card, late.id))

    def test_closed_sort_with_unresolved_item_stays_listed(self):
        self.add_binder("Red", pages=1, sections={"1": "fire"})
        card = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        late = self.add_card("Late", types=["Fire"], dex_ids=[58])
        job, items = self.make_job([card])
        view = self.file_pile(job, self.begin(job))
        self.assertEqual(self.plan(job).status_code, 200)
        now = datetime.datetime.utcnow()
        self.db.add(ScanJobItem(
            job_id=job.id, user_id=self.user.id, position=1, status="done",
            byte_size=100,
            matches=[{"id": late.id, "tcg_card_id": late.tcg_card_id, "name": late.name}],
            recognized={"_agreement": {"agrees": True, "cardId": late.id}},
            capture_defaults={"variant": "Normal", "condition": "NM"},
        ))
        self.db.commit()
        closed = self.client.post(f"/api/sort/jobs/{job.id}/close", json={})
        self.assertEqual(closed.status_code, 200, closed.text)
        listed = self.client.get("/api/sort/jobs").json()["jobs"]
        row = next(entry for entry in listed if entry["id"] == job.id)
        self.assertEqual(row["unresolved"], 1)
        self.assertEqual(row["sort_status"], "closed")

    # ── legacy frozen plans ──────────────────────────────────────────────

    def test_legacy_frozen_plan_loads_ticks_and_untick(self):
        red = self.add_binder("Red", pages=1, sections={"1": "fire"})
        card = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        job, _items = self.make_job([card])
        self.file_pile(job, self.begin(job))
        planned = self.plan(job).json()
        self.assertTrue(planned["plan"]["tasks"])
        # Remove the newer `after` key to match frozen plans made before it.
        self.db.expire_all()
        row = self.db.get(ScanJob, job.id)
        legacy_state = copy.deepcopy(row.sort_state)
        for task in legacy_state["plan"]["tasks"]:
            task.pop("after", None)
        row.sort_state = legacy_state
        self.db.commit()
        before = self.physical_snapshot()
        loaded = self.reload(job)
        self.assertTrue(all("after" not in task for task in loaded["plan"]["tasks"]))
        task = loaded["plan"]["tasks"][0]
        ticked = self.tick(job, task["id"], True, loaded["rev"])
        self.assertIn(task["id"], ticked["ticks"])
        unticked = self.tick(job, task["id"], False, ticked["rev"])
        self.assertNotIn(task["id"], unticked["ticks"])
        self.assertEqual(self.physical_snapshot(), before)

    # ── answers payload and editing ──────────────────────────────────────

    def test_answers_lists_edits_and_locks_ticked_cards(self):
        red = self.add_binder("Red", pages=1, sections={"1": "fire"})
        card = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        job, items = self.make_job([card])
        key = str(items[0].id)
        view = self.file_pile(job, self.begin(job))
        before_plan = view["answers"]
        self.assertEqual(len(before_plan), 1)
        entry = before_plan[0]
        self.assertEqual(entry["item_id"], items[0].id)
        self.assertFalse(entry["locked"])
        self.assertTrue(entry["editable"])
        self.assertEqual(entry["verdict"], "new")
        view = self.plan(job).json()
        entry = view["answers"][0]
        self.assertTrue(entry["editable"])
        self.assertFalse(entry["ticked"])
        task = next(task for task in view["plan"]["tasks"] if task.get("item_id") == items[0].id)
        ticked = self.tick(job, task["id"], True, view["rev"])
        locked_entry = ticked["answers"][0]
        self.assertTrue(locked_entry["ticked"])
        self.assertTrue(locked_entry["locked"])
        self.assertFalse(locked_entry["editable"])
        refused = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": ticked["rev"], "choices": {key: {"variant": "Reverse Holo"}}},
        )
        self.assertEqual(refused.status_code, 409, refused.text)
        self.assertEqual(refused.json()["detail"]["code"], "sort_answer_ticked")
        unticked = self.tick(job, task["id"], False, ticked["rev"])
        self.assertTrue(unticked["answers"][0]["editable"])
        changed = self.choose(job, unticked, {key: {"variant": "Reverse Holo"}})
        edited = changed["answers"][0]
        self.assertEqual(edited["variant"], "Reverse Holo")
        self.assertEqual(edited["variant_choice"], "Reverse Holo")
        self.assertEqual(edited["choice"]["variant"], "Reverse Holo")

    def test_answers_report_whether_after_the_ordered_pages_is_available(self):
        ordered = self.add_binder("Ordered", pages=3, sections={
            "1": "ordered", "2": "ordered", "3": "fire",
            "_ordered": {"dex": [1, 10], "label": "Kanto"},
        })
        occupant = self.add_card("Ordered Occupant", types=["Fire"], dex_ids=[4])
        self.place_owned(occupant, ordered, page=1, slot=4)
        card = self.add_card("Charmander", types=["Fire"], dex_ids=[4])
        job, items = self.make_job([card])
        key = str(items[0].id)
        view = self.begin(job)
        row = next(
            row for question in view["questions"]
            if question.get("type") == "ordered_slot"
            for row in question.get("rows") or []
            if row.get("item_id") == items[0].id
        )
        entry = next(entry for entry in view["answers"] if entry["item_id"] == items[0].id)
        self.assertEqual(entry["ordered_after_available"], row["after"] is not None)
        self.assertTrue(entry["ordered_after_available"])
        changed = self.choose(job, view, {key: {"ordered_action": "hold"}})
        held = next(entry for entry in changed["answers"] if entry["item_id"] == items[0].id)
        self.assertEqual(held["ordered_action"], "hold")
        self.assertTrue(held["ordered_after_available"])

    # ── slow ticks on a frozen plan ──────────────────────────────────────

    def test_frozen_tick_does_not_recompute_the_preview_plan(self):
        import api.sort_cards as sort_cards_module

        red = self.add_binder("Red", pages=1, sections={"1": "fire"})
        card = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        job, _items = self.make_job([card])
        view = self.file_pile(job, self.begin(job))
        view = self.plan(job).json()
        task = next(task for task in view["plan"]["tasks"] if task.get("item_id"))
        with patch.object(
            sort_cards_module, "build_plan",
            side_effect=AssertionError("frozen tick rebuilt the preview plan"),
        ):
            ticked = self.tick(job, task["id"], True, view["rev"])
        self.assertIn(task["id"], ticked["ticks"])
        self.assertEqual(len(ticked["answers"]), 1)
        self.assertTrue(ticked["answers"][0]["ticked"])

    # ── all-or-nothing bulk tick endpoint ────────────────────────────────

    def _two_task_plan(self):
        red = self.add_binder("Red", pages=1, sections={"1": "fire"})
        a = self.add_card("Torkoal", types=["Fire"], dex_ids=[324])
        b = self.add_card("Heatmor", types=["Fire"], dex_ids=[631])
        job, items = self.make_job([a, b])
        view = self.file_pile(job, self.begin(job))
        view = self.plan(job).json()
        tasks = [task for task in view["plan"]["tasks"] if (task.get("to") or {}).get("kind") == "pocket"]
        self.assertEqual(len(tasks), 2)
        return red, job, items, view, tasks

    def _bulk(self, job, rev, task_ids, on=True):
        return self.client.post(
            f"/api/sort/jobs/{job.id}/ticks/bulk",
            json={"rev": rev, "task_ids": task_ids, "on": on},
        )

    def test_bulk_tick_saves_and_untick_restores_a_spread(self):
        _red, job, _items, view, tasks = self._two_task_plan()
        before = self.physical_snapshot()
        response = self._bulk(job, view["rev"], [task["id"] for task in tasks])
        self.assertEqual(response.status_code, 200, response.text)
        saved = response.json()
        self.assertEqual(saved["rev"], view["rev"] + 1)
        self.assertEqual(set(saved["ticks"]), {task["id"] for task in tasks})
        after = self.physical_snapshot()
        self.assertEqual(after["collections_total"], before["collections_total"])
        self.assertEqual(after["allocated_total"], before["allocated_total"])
        restore = self._bulk(job, saved["rev"], [task["id"] for task in tasks], on=False)
        self.assertEqual(restore.status_code, 200, restore.text)
        restored = restore.json()
        self.assertEqual(restored["ticks"], {})
        self.assertEqual(self.physical_snapshot(), before)

    def test_bulk_tick_is_all_or_nothing_when_a_later_task_fails(self):
        red, job, _items, view, tasks = self._two_task_plan()
        first, second = tasks[0], tasks[1]
        target = second["to"]
        self.place_owned(
            self.add_card("Intruder", types=["Fire"], dex_ids=[900]),
            red, target["page"], target["slot"],
        )
        before = self.physical_snapshot()
        response = self._bulk(job, view["rev"], [first["id"], second["id"]])
        self.assertEqual(response.status_code, 409, response.text)
        detail = response.json()["detail"]
        self.assertEqual(detail.get("task_id"), second["id"])
        self.assertTrue(detail.get("code"))
        self.assertEqual(self.physical_snapshot(), before)
        reloaded = self.reload(job)
        self.assertEqual(reloaded["ticks"], {})
        self.assertEqual(reloaded["rev"], view["rev"])

    def test_bulk_tick_validation_ownership_and_stale_rev(self):
        _red, job, _items, view, tasks = self._two_task_plan()
        duplicate = self._bulk(job, view["rev"], [tasks[0]["id"], tasks[0]["id"]])
        self.assertEqual(duplicate.status_code, 422, duplicate.text)
        self.assertEqual(duplicate.json()["detail"]["code"], "sort_task_duplicate")
        missing = self._bulk(job, view["rev"], ["missing-task"])
        self.assertEqual(missing.status_code, 404, missing.text)
        self.assertEqual(missing.json()["detail"]["code"], "sort_task_missing")
        empty = self._bulk(job, view["rev"], [])
        self.assertEqual(empty.status_code, 422, empty.text)
        stale = self._bulk(job, view["rev"] + 1, [tasks[0]["id"]])
        self.assertEqual(stale.status_code, 409, stale.text)
        self.assertEqual(stale.json()["detail"]["code"], "stale_rev")

        other = User(
            username=f"sweep-other-{os.urandom(4).hex()}", hashed_password="x",
            is_active=True,
        )
        self.db.add(other)
        self.db.commit()
        self.app.dependency_overrides[inv.get_current_user] = lambda: other
        try:
            foreign = self._bulk(job, view["rev"], [tasks[0]["id"]])
        finally:
            self.app.dependency_overrides[inv.get_current_user] = lambda: self.user
        self.assertEqual(foreign.status_code, 404, foreign.text)


@unittest.skipUnless(DEPS, "backend test dependencies are not installed")
class SortSweepFixPostgresTests(SortSweepFixTests):
    requires_postgres = True

    def test_pg_bulk_tick_only_one_of_two_devices_wins_same_rev(self):
        if not inv.USE_POSTGRES:
            self.skipTest("requires the PostgreSQL invariant database")
        _red, job, _items, view, tasks = self._two_task_plan()
        barrier = threading.Barrier(2)

        def tick_once(index):
            client = TestClient(self.app)
            try:
                barrier.wait(timeout=15)
                response = client.post(
                    f"/api/sort/jobs/{job.id}/ticks/bulk",
                    json={"rev": view["rev"], "task_ids": [tasks[index]["id"]], "on": True},
                )
                return response.status_code, response.json()
            finally:
                client.close()

        import concurrent.futures

        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(tick_once, range(2)))
        statuses = sorted(status for status, _body in results)
        self.assertEqual(statuses, [200, 409], results)
        loser = next(body for status, body in results if status == 409)
        self.assertEqual(loser["detail"]["code"], "stale_rev")
        self.db.expire_all()
        row = self.db.get(ScanJob, job.id)
        state = row.sort_state
        self.assertEqual(len(state["ticks"]), 1)


if __name__ == "__main__":
    unittest.main()
