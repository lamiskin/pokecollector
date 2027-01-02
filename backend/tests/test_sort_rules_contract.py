"""Explicit behaviour contracts for the established sorting rules.

These tests spell out what the sorting workflow promises: family graduation
out of the Singles box, missing-member wishes, optional and fossil members,
ordered pages, exact duplicates, swaps, keep-both, protected/unmarked pockets
and full-section spare pages. The seeded invariant suite complements them.
"""
from __future__ import annotations

import copy
import json
import unittest

try:
    from models import (
        Binder, BinderCard, BinderPlacement, BinderWish, CollectionItem, ScanJob,
        UserSetting,
    )
    from tests.test_sort_invariants import SortInvariantCases

    CONTRACT_DEPS = True
except ModuleNotFoundError:
    CONTRACT_DEPS = False


@unittest.skipUnless(CONTRACT_DEPS, "backend test dependencies are not installed")
class SortRulesContractTests(SortInvariantCases):
    requires_postgres = False

    def setUp(self):
        super().setUp()
        self.setup_value = {
            **self.setup_value,
            "special": {"enabled": True, "holo": False},
        }
        self._write_setup()

    def add_card(self, card_id, name, **overrides):
        lang = overrides.get("lang", "en")
        if not str(card_id).endswith(f"_{lang}"):
            card_id = f"{card_id}_{lang}"
        return super().add_card(name, id=card_id, **overrides)

    def _copy_id_for_item(self, item_id):
        self.db.expire_all()
        rows = self.db.query(BinderCard).filter(
            BinderCard.collection_item_id == item_id,
        ).order_by(BinderCard.id).all()
        for row in rows:
            placement = self.db.query(BinderPlacement).filter(
                BinderPlacement.binder_card_id == row.id,
            ).order_by(BinderPlacement.id).first()
            if placement is not None:
                return f"placement:{placement.id}"
        if rows:
            return f"binder-card:{rows[0].id}:unplaced:1"
        return None

    def overview(self):
        response = self.client.get("/api/sort/organise")
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def _finish_organise(self, rev):
        response = self.client.post("/api/sort/organise/finish", json={"rev": rev})
        self.assertEqual(response.status_code, 200, response.text)

    def _start_job(self, cards, captures=None):
        job, _items = self.make_job(cards, captures)
        view = self.begin(job)
        view = self.file_pile(job, view)
        return job, view

    def _plan_ok(self, job, unit=None):
        response = self.plan(job, unit)
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def _tick_all(self, job, plan_view):
        current = plan_view
        for task in plan_view["plan"]["tasks"]:
            current = self.tick(job, task["id"], True, current["rev"])
        return current

    def _untick_all(self, job, plan_view):
        current = plan_view
        for task in reversed(plan_view["plan"]["tasks"]):
            current = self.tick(job, task["id"], False, current["rev"])
        return current

    def _placements_by_slot(self, binder_id, page):
        self.db.expire_all()
        rows = (
            self.db.query(BinderPlacement, BinderCard)
            .join(BinderCard, BinderCard.id == BinderPlacement.binder_card_id)
            .filter(
                BinderPlacement.binder_id == binder_id,
                BinderPlacement.page == page,
            )
            .all()
        )
        return {placement.slot: entry.card_id for placement, entry in rows}

    def _wishes(self):
        self.db.expire_all()
        return list(self.db.query(BinderWish).all())

    def _job_state_snapshot(self, job):
        self.db.expire_all()
        row = self.db.get(ScanJob, job.id)
        marks = {
            binder.id: copy.deepcopy(binder.page_sections)
            for binder in self.db.query(Binder).all()
        }
        return copy.deepcopy(row.sort_state), marks

    def _restore_job_state(self, job, snapshot):
        state, marks = snapshot
        self.db.expire_all()
        row = self.db.get(ScanJob, job.id)
        row.sort_state = copy.deepcopy(state)
        for binder in self.db.query(Binder).all():
            binder.page_sections = copy.deepcopy(marks.get(binder.id))
        self.db.commit()
        self.db.expire_all()

    def _offered_decisions(self, view, record, question=None):
        """Mirror the decide buttons the sort guide renders for one record."""
        copies = record.get("copies") or []
        movable = [entry for entry in copies if entry.get("movable") is True]
        ordered = [
            entry for entry in copies
            if (entry.get("location") or {}).get("reason") == "ordered"
        ]
        answer = (view.get("choices") or {}).get(str(record.get("item_id")), {})
        ordered_upgrade = (
            (question or {}).get("ordered_upgrade") is True
            or (record.get("ordered") or {}).get("upgrade") is True
        )
        qtype = (question or {}).get("type")
        options = []
        if ordered_upgrade:
            options = [
                {"decision": "keep_both", "label": "ordered_swap"},
                {"decision": "keep", "label": "keep_mine"},
            ]
        elif qtype == "choose_copy":
            options = [
                {"decision": "keep_both"}, {"decision": "keep"},
            ]
            for entry in (question or {}).get("options") or []:
                if entry.get("copy_id"):
                    options.append({
                        "decision": "swap", "copy_id": entry["copy_id"],
                    })
        elif qtype == "compare":
            options = []
            if movable or ordered:
                options.append({"decision": "swap"})
            options.extend([{"decision": "keep_both"}, {"decision": "keep"}])
        elif qtype == "keep_both":
            options = [{"decision": "keep_both"}, {"decision": "keep"}]
        else:
            can_swap = (
                len(movable) == 1
                or (len(movable) > 1 and bool(answer.get("copy_id")))
                or bool(ordered)
            )
            options = []
            if can_swap:
                options.append({"decision": "swap"})
            options.extend([{"decision": "keep_both"}, {"decision": "keep"}])
        return options

    def _assert_decision_accepted_and_consistent(self, seed, job, view, record, option):
        snapshot = self._job_state_snapshot(job)
        try:
            choice = {"decision": option["decision"]}
            if option.get("copy_id"):
                choice["copy_id"] = option["copy_id"]
            response = self.client.put(
                f"/api/sort/jobs/{job.id}/choices",
                json={"rev": view["rev"], "choices": {str(record["item_id"]): choice}},
            )
            self.assertEqual(
                response.status_code, 200,
                f"seed {seed}: offered decision {option} rejected: {response.text}",
            )
            answered = response.json()
            planned = self.plan(job)
            self.assertEqual(
                planned.status_code, 200,
                f"seed {seed}: plan after offered decision {option} failed: {planned.text}",
            )
            plan_view = planned.json()
            self._assert_preview_matches_plan_destinations(seed, answered, plan_view, self.setup_value)
            self.assert_plan_view_invariants(seed, f"decision {option}", plan_view, self.setup_value)
            return answered, plan_view
        finally:
            self._restore_job_state(job, snapshot)

    # ── family graduation ────────────────────────────────────────────────

    def test_two_member_family_leaves_singles_box_and_untick_restores_it(self):
        fire = self.add_binder("Fire", 2, {"1": "fire"})
        vulpix = self.add_card("c-vulpix", "Vulpix", dex_ids=[37], types=["Fire"])
        ninetales = self.add_card("c-ninetales", "Ninetales", dex_ids=[38], types=["Fire"])
        vulpix_item, _ = self.place_owned(vulpix, self.box, variant="Normal", condition="NM")
        job, view = self._start_job([ninetales])
        before_plan = self.physical_snapshot()
        self.assertEqual(self._wishes(), [])
        plan_view = self._plan_ok(job)
        tasks = plan_view["plan"]["tasks"]
        self.assertEqual(sorted(task["kind"] for task in tasks), ["move", "put"])
        targets = {
            (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"])
            for task in tasks
        }
        self.assertEqual({target[0] for target in targets}, {fire.id})
        self.assertEqual({target[1] for target in targets}, {1})
        slots = sorted(target[2] for target in targets)
        self.assertEqual(len(set(slots)), 2)
        put_task = next(task for task in tasks if task["kind"] == "put")
        self.assertEqual(put_task["unit"]["member_slots"], {"37": slots[0], "38": slots[1]})
        move_task = next(task for task in tasks if task["kind"] == "move")
        self.assertEqual(move_task["from"]["kind"], "box")
        self.assertEqual(move_task["from"]["binder_id"], self.box.id)
        self.assertEqual(move_task["copy"]["item_id"], vulpix_item.id)
        current = self._tick_all(job, plan_view)
        self.assertEqual(self._wishes(), [])
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderCard).filter(
                BinderCard.binder_id == self.box.id,
                BinderCard.collection_item_id == vulpix_item.id,
            ).count(),
            0,
        )
        placed = self._placements_by_slot(fire.id, 1)
        self.assertEqual({placed[slot] for slot in slots}, {vulpix.id, ninetales.id})
        self._untick_all(job, current)
        self.assertEqual(self.physical_snapshot(), before_plan)

    def test_three_member_family_moves_box_relative_and_wishes_for_missing_member(self):
        grass = self.add_binder("Grass", 2, {"1": "grass"})
        bulbasaur = self.add_card("c-bulba", "Bulbasaur", dex_ids=[1], types=["Grass"])
        ivysaur = self.add_card("c-ivy", "Ivysaur", dex_ids=[2], types=["Grass"])
        ivy_item, _ = self.place_owned(ivysaur, self.box, variant="Normal", condition="NM")
        job, view = self._start_job([bulbasaur])
        before_plan = self.physical_snapshot()
        plan_view = self._plan_ok(job)
        tasks = plan_view["plan"]["tasks"]
        self.assertEqual(sorted(task["kind"] for task in tasks), ["move", "put"])
        put_task = next(task for task in tasks if task["kind"] == "put")
        slots = put_task["unit"]["member_slots"]
        self.assertEqual(set(slots), {"1", "2", "3"})
        self.assertEqual(len(set(slots.values())), 3)
        self.assertEqual(self._wishes(), [])
        current = self._tick_all(job, plan_view)
        wishes = self._wishes()
        self.assertEqual(len(wishes), 1)
        wish = wishes[0]
        self.assertEqual(wish.binder_id, grass.id)
        self.assertEqual(wish.page, 1)
        self.assertEqual(wish.slot, slots["3"])
        self.assertEqual((wish.dex_id, wish.rule, wish.card_id), (3, "normal", None))
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderCard).filter(
                BinderCard.binder_id == self.box.id,
                BinderCard.collection_item_id == ivy_item.id,
            ).count(),
            0,
        )
        # The created wish is what the binder grid's wanted slot reads.
        from services.binder_places import load_binder_world
        from services.sort_rules import rules_of
        world = load_binder_world(
            self.db, self.user.id, box_binder_id=self.box.id,
            hold_binder_id=self.hold.id, rules=rules_of(self.setup_value),
        )
        wanted = [
            entry for entry in world["wishes"]
            if (entry["binder_id"], entry["page"], entry["slot"])
            == (grass.id, 1, slots["3"])
        ]
        self.assertEqual(len(wanted), 1)
        self._untick_all(job, current)
        self.assertEqual(self._wishes(), [])
        self.assertEqual(self.physical_snapshot(), before_plan)

    def test_relative_from_an_earlier_sort_graduates_without_a_wish(self):
        grass = self.add_binder("Grass", 2, {"1": "grass"})
        ivysaur = self.add_card("c-earlier-ivy", "Ivysaur", dex_ids=[2], types=["Grass"])
        job1, view1 = self._start_job([ivysaur])
        plan1 = self._plan_ok(job1)
        only = plan1["plan"]["tasks"][0]
        self.assertEqual((only["kind"], only["reason"]), ("box", "lone"))
        self._tick_all(job1, plan1)
        self.assertEqual(
            self.client.post(f"/api/sort/jobs/{job1.id}/close").status_code, 200,
        )
        self.db.expire_all()
        box_row = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.box.id, BinderCard.card_id == ivysaur.id,
        ).one()
        self.assertEqual(box_row.card_id, ivysaur.id)
        self.assertIsNotNone(box_row.collection_item_id)
        box_row_id = box_row.id
        bulbasaur = self.add_card("c-later-bulba", "Bulbasaur", dex_ids=[1], types=["Grass"])
        job2, _view2 = self._start_job([bulbasaur])
        before_plan = self.physical_snapshot()
        plan2 = self._plan_ok(job2)
        tasks = plan2["plan"]["tasks"]
        self.assertEqual(sorted(task["kind"] for task in tasks), ["move", "put"])
        self.assertTrue(all(task["to"]["binder_id"] == grass.id for task in tasks))
        current = self._tick_all(job2, plan2)
        # The earlier sort left Ivysaur in the box; now it graduates with
        # Bulbasaur and only the still-missing Venusaur gets a wish.
        wishes = self._wishes()
        self.assertEqual(len(wishes), 1)
        put_task = next(task for task in plan2["plan"]["tasks"] if task["kind"] == "put")
        self.assertEqual(wishes[0].slot, put_task["unit"]["member_slots"]["3"])
        self.assertEqual((wishes[0].dex_id, wishes[0].rule), (3, "normal"))
        self.db.expire_all()
        self.assertIsNone(
            self.db.query(BinderCard).filter(BinderCard.id == box_row_id).first()
        )
        self._untick_all(job2, current)
        self.assertEqual(self.physical_snapshot(), before_plan)

    def test_fossil_family_graduates_its_box_relative_and_wishes_for_missing_member(self):
        fighting = self.add_binder("Fighting", 2, {"1": "fighting"})
        fossil = self.add_card(
            "c-fossil-scan", "Antique Jaw Fossil", supertype="Trainer",
            trainer_type="Item", types=None, dex_ids=[], rarity="Common",
        )
        tyrunt = self.add_card("c-tyrunt", "Tyrunt", dex_ids=[696], types=["Fighting"])
        tyrantrum_owned, _ = self.place_owned(tyrunt, self.box, variant="Normal", condition="NM")
        job, _view = self._start_job([fossil])
        before_plan = self.physical_snapshot()
        plan_view = self._plan_ok(job)
        tasks = plan_view["plan"]["tasks"]
        self.assertEqual(sorted(task["kind"] for task in tasks), ["move", "put"])
        put_task = next(task for task in tasks if task["kind"] == "put")
        self.assertEqual(
            set(put_task["unit"]["member_slots"]),
            {"fossil:696", "696", "697"},
        )
        slots = put_task["unit"]["member_slots"]
        current = self._tick_all(job, plan_view)
        wishes = self._wishes()
        self.assertEqual(len(wishes), 1)
        wish = wishes[0]
        self.assertEqual(wish.binder_id, fighting.id)
        self.assertEqual(wish.page, 1)
        self.assertEqual(wish.slot, slots["697"])
        self.assertEqual((wish.dex_id, wish.rule), (697, "normal"))
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderCard).filter(
                BinderCard.binder_id == self.box.id,
                BinderCard.collection_item_id == tyrantrum_owned.id,
            ).count(),
            0,
        )
        self._untick_all(job, current)
        self.assertEqual(self._wishes(), [])
        self.assertEqual(self.physical_snapshot(), before_plan)

    # ── wishes ───────────────────────────────────────────────────────────

    def test_missing_member_wish_is_filled_later_and_existing_wish_is_kept(self):
        grass = self.add_binder("Grass", 2, {"1": "grass", "2": "grass"})
        user_wish = BinderWish(
            id="11111111-1111-4111-8111-111111111111",
            binder_id=grass.id, page=2, slot=12, dex_id=133, rule="normal",
        )
        self.db.add(user_wish)
        self.db.commit()
        bulbasaur = self.add_card("c-wish-bulba", "Bulbasaur", dex_ids=[1], types=["Grass"])
        ivysaur = self.add_card("c-wish-ivy", "Ivysaur", dex_ids=[2], types=["Grass"])
        self.place_owned(ivysaur, self.box, variant="Normal", condition="NM")
        job, _view = self._start_job([bulbasaur])
        plan_view = self._plan_ok(job)
        put_task = next(
            task for task in plan_view["plan"]["tasks"] if task["kind"] == "put"
        )
        reserved_slot = put_task["unit"]["member_slots"]["3"]
        before_first_plan = self.physical_snapshot()
        current = self._tick_all(job, plan_view)
        wishes = {wish.id: wish for wish in self._wishes()}
        self.assertEqual(len(wishes), 2)
        family_wishes = [
            wish for wish in wishes.values()
            if not (wish.page == 2 and wish.slot == 12)
        ]
        self.assertEqual(len(family_wishes), 1)
        family_wish_id = family_wishes[0].id
        self.assertEqual(family_wishes[0].slot, reserved_slot)
        self.assertIn(user_wish.id, wishes)
        self.assertEqual(
            self.client.post(f"/api/sort/jobs/{job.id}/close").status_code, 200,
        )
        # Later scan of the missing member fills the reserved pocket and drops
        # only that pocket's wish.
        venusaur = self.add_card("c-wish-venusaur", "Venusaur", dex_ids=[3], types=["Grass"])
        job2, _view2 = self._start_job([venusaur])
        plan2 = self._plan_ok(job2)
        tasks2 = plan2["plan"]["tasks"]
        self.assertEqual(len(tasks2), 1)
        self.assertEqual(
            (tasks2[0]["to"]["binder_id"], tasks2[0]["to"]["page"], tasks2[0]["to"]["slot"]),
            (grass.id, 1, reserved_slot),
        )
        before_second_plan = self.physical_snapshot()
        ticked = self.tick(job2, tasks2[0]["id"], True, plan2["rev"])
        record = ticked["ticks"][tasks2[0]["id"]]
        self.assertEqual(
            [wish["id"] for wish in record["dropped_wishes"]], [family_wish_id],
        )
        wishes_after = {wish.id: wish for wish in self._wishes()}
        self.assertEqual(list(wishes_after), [user_wish.id])
        placed = self._placements_by_slot(grass.id, 1)
        self.assertEqual(placed[reserved_slot], venusaur.id)
        self._untick_all(job2, ticked)
        self.assertEqual(self.physical_snapshot(), before_second_plan)
        restored = {wish.id for wish in self._wishes()}
        self.assertEqual(restored, {family_wish_id, user_wish.id})
        self.assertNotEqual(before_first_plan, before_second_plan)

    def test_optional_member_is_not_reserved_and_missing_fossil_gets_a_catalogue_wish(self):
        grass = self.add_binder("Grass", 2, {"1": "grass"})
        exeggcute = self.add_card("c-exeggcute", "Exeggcute", dex_ids=[102], types=["Grass"])
        exeggutor = self.add_card("c-exeggutor", "Exeggutor", dex_ids=[103], types=["Grass"])
        self.place_owned(exeggutor, self.box, variant="Normal", condition="NM")
        job, _view = self._start_job([exeggcute])
        plan_view = self._plan_ok(job)
        put_task = next(
            task for task in plan_view["plan"]["tasks"] if task["kind"] == "put"
        )
        self.assertEqual(set(put_task["unit"]["member_slots"]), {"102", "103"})
        current = self._tick_all(job, plan_view)
        self.assertEqual(self._wishes(), [])
        self._untick_all(job, current)

        # Missing fossil member wishes for a matching catalogue card by name.
        self.tearDown()
        self.setUp()
        fighting = self.add_binder("Fighting", 2, {"1": "fighting"})
        catalogue = self.add_card(
            "c-cat-fossil", "Antique Jaw Fossil", supertype="Trainer",
            trainer_type="Item", types=None, dex_ids=[], rarity="Common",
        )
        tyrunt = self.add_card("c-miss-tyrunt", "Tyrunt", dex_ids=[696], types=["Fighting"])
        tyrantrum = self.add_card("c-miss-tyrantrum", "Tyrantrum", dex_ids=[697], types=["Fighting"])
        job2, _view2 = self._start_job([tyrunt, tyrantrum])
        before = self.physical_snapshot()
        plan2 = self._plan_ok(job2)
        put_tasks = [task for task in plan2["plan"]["tasks"] if task["kind"] == "put"]
        self.assertEqual(len(put_tasks), 2)
        slots = put_tasks[0]["unit"]["member_slots"]
        current2 = self._tick_all(job2, plan2)
        wishes = self._wishes()
        self.assertEqual(len(wishes), 1)
        wish = wishes[0]
        self.assertEqual(wish.binder_id, fighting.id)
        self.assertEqual(wish.slot, slots["fossil:696"])
        self.assertEqual(wish.card_id, catalogue.id)
        self.assertIsNone(wish.dex_id)
        self.assertEqual(wish.rule, "name")
        self._untick_all(job2, current2)
        self.assertEqual(self._wishes(), [])
        self.assertEqual(self.physical_snapshot(), before)

    def test_organise_family_graduates_box_relative_and_wishes_for_missing_member(self):
        source = self.add_binder("Source", 2, {})
        target = self.add_binder("Target", 2, {"1": "grass"})
        bulbasaur = self.add_card("c-org-bulba", "Bulbasaur", dex_ids=[1], types=["Grass"])
        ivysaur = self.add_card("c-org-ivy", "Ivysaur", dex_ids=[2], types=["Grass"])
        self.place_owned(bulbasaur, source, page=1, slots=(1,))
        ivy_item, _ = self.place_owned(ivysaur, self.box, variant="Normal", condition="NM")
        before = self.physical_snapshot()
        body = {
            "binder_ids": [source.id], "sections": ["grass"],
            "special_copy_ids": [], "answers": {}, "add_wishes": True,
        }
        preview = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(preview.json()["counts"]["place"], 2)
        started_response = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(started_response.status_code, 200, started_response.text)
        started = started_response.json()
        tasks = started["tasks"]
        self.assertEqual(len(tasks), 2)
        self.assertTrue(all(task["kind"] == "move" for task in tasks))
        self.assertTrue(all(task["to"]["binder_id"] == target.id for task in tasks))
        self.assertEqual({task["to"]["page"] for task in tasks}, {1})
        slots = tasks[0]["unit"]["member_slots"]
        self.assertEqual(set(slots), {"1", "2", "3"})
        rev = started["rev"]
        for task in tasks:
            response = self.client.post(
                "/api/sort/organise/ticks",
                json={"task_id": task["id"], "on": True, "rev": rev},
            )
            self.assertEqual(response.status_code, 200, response.text)
            rev = response.json()["rev"]
        wishes = self._wishes()
        self.assertEqual(len(wishes), 1)
        wish = wishes[0]
        self.assertEqual((wish.binder_id, wish.page, wish.slot), (target.id, 1, slots["3"]))
        self.assertEqual((wish.dex_id, wish.rule), (3, "normal"))
        self.db.expire_all()
        self.assertEqual(
            self.db.query(BinderCard).filter(
                BinderCard.binder_id == self.box.id,
                BinderCard.collection_item_id == ivy_item.id,
            ).count(),
            0,
        )
        placed = self._placements_by_slot(target.id, 1)
        self.assertEqual({placed[slots["1"]], placed[slots["2"]]}, {bulbasaur.id, ivysaur.id})
        for task in reversed(tasks):
            response = self.client.post(
                "/api/sort/organise/ticks",
                json={"task_id": task["id"], "on": False, "rev": rev},
            )
            self.assertEqual(response.status_code, 200, response.text)
            rev = response.json()["rev"]
        self.assertEqual(self._wishes(), [])
        self.assertEqual(self.physical_snapshot(), before)

    def test_organise_places_new_card_in_empty_ordered_slot_and_preview_shows_it(self):
        source = self.add_binder("Source", 2, {})
        target = self.add_binder(
            "Target", 4,
            {
                "1": "ordered", "2": "ordered",
                "4": "grass",
                "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
            },
        )
        bulbasaur = self.add_card("c-ord-org-bulba", "Bulbasaur", dex_ids=[1], types=["Grass"])
        self.place_owned(bulbasaur, source, page=1, slots=(1,))
        body = {
            "binder_ids": [source.id], "sections": ["grass"],
            "special_copy_ids": [], "answers": {}, "add_wishes": True,
        }
        before = self.physical_snapshot()
        preview = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(preview.status_code, 200, preview.text)
        preview_body = preview.json()
        self.assertEqual(preview_body["counts"]["place"], 1)
        ordered = next(
            section for section in preview_body["sections"]
            if section["section"] == "ordered"
        )
        self.assertEqual(
            [(page["binder_id"], page["page"]) for page in ordered["pages"]],
            [(target.id, 1)],
        )
        new_slots = [
            slot for page in ordered["pages"] for slot in page["slots"]
            if slot["state"] == "new"
        ]
        self.assertEqual(
            [(slot["slot"], slot["card_id"]) for slot in new_slots],
            [(1, bulbasaur.id)],
        )
        started = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(started.status_code, 200, started.text)
        tasks = started.json()["tasks"]
        self.assertEqual(len(tasks), 1, tasks)
        task = tasks[0]
        self.assertEqual(task["to"]["kind"], "pocket", task)
        self.assertEqual((task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"]), (target.id, 1, 1))
        self.assertEqual(task["section"], "ordered")
        self.assertEqual(task["ordered"]["label"], "Kanto 1–151")
        rev = started.json()["rev"]
        ticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task["id"], "on": True, "rev": rev},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        rev = ticked.json()["rev"]
        self.db.expire_all()
        placement = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == target.id,
            BinderPlacement.page == 1,
            BinderPlacement.slot == 1,
        ).one()
        self.assertEqual(self.db.get(BinderCard, placement.binder_card_id).card_id, bulbasaur.id)
        unticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task["id"], "on": False, "rev": rev},
        )
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.assertEqual(self.physical_snapshot(), before)

    def test_organise_b2_ordered_swap_is_offered_and_requires_a_choice(self):
        source = self.add_binder("Source", 2, {})
        target = self.add_binder(
            "Target", 4,
            {
                "1": "ordered", "2": "ordered",
                "4": "grass",
                "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
            },
        )
        card = self.add_card("c-ord-org-b2", "Bulbasaur", dex_ids=[1], types=["Grass"])
        occupant_item, ordered_entry = self.place_owned(
            card, target, page=1, slots=(1,), condition="LP",
        )
        source_item, _ = self.place_owned(card, source, page=1, slots=(1,), condition="NM")
        source_copy_id = self._copy_id_for_item(source_item.id)
        ordered_placements = self._placements_by_slot(target.id, 1)
        before = self.physical_snapshot()
        body = {
            "binder_ids": [source.id], "sections": ["grass"],
            "special_copy_ids": [], "answers": {}, "add_wishes": True,
        }
        preview = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(preview.status_code, 200, preview.text)
        preview_body = preview.json()
        self.assertEqual(len(preview_body["ordered_offers"]), 1)
        offer = preview_body["ordered_offers"][0]
        self.assertEqual(offer["copy_id"], source_copy_id)
        self.assertIsNone(offer["choice"])
        self.assertEqual(offer["card"]["condition"], "NM")
        self.assertEqual(offer["copy"]["condition"], "LP")
        self.assertEqual(offer["from"]["binder_id"], source.id)
        self.assertEqual(offer["to"], {
            "kind": "pocket", "binder_id": target.id, "page": 1, "slot": 1,
        })
        self.assertEqual(offer["ordered"]["label"], "Kanto 1–151")
        self.assertEqual(offer["card"]["item_id"], source_item.id)
        self.assertEqual(preview_body["counts"]["place"], 0)
        ordered_left = next(
            group for group in preview_body["left"] if group["reason"] == "ordered"
        )
        self.assertEqual([card["card_id"] for card in ordered_left["cards"]], [card.id])
        self.assertEqual(
            ordered_left["cards"][0]["location"],
            {
                "kind": "pocket", "binder_id": source.id, "binder_name": "Source",
                "binder_card_id": ordered_left["cards"][0]["location"]["binder_card_id"],
                "placement_id": ordered_left["cards"][0]["location"]["placement_id"],
                "page": 1, "slot": 1,
            },
        )

        # Unanswered: starting moves nothing and leaves the card staying.
        unanswered = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(unanswered.status_code, 200, unanswered.text)
        self.assertEqual(unanswered.json()["tasks"], [])
        self._finish_organise(unanswered.json()["rev"])

        # Keep mine: no offer choice triggers a move.
        keep_body = {**body, "ordered_swaps": {source_copy_id: "keep"}}
        kept = self.client.post("/api/sort/organise/preview", json=keep_body)
        self.assertEqual(kept.status_code, 200, kept.text)
        self.assertEqual(kept.json()["ordered_offers"][0]["choice"], "keep")
        self.assertEqual(kept.json()["counts"]["place"], 0)
        kept_started = self.client.post("/api/sort/organise/start", json=keep_body)
        self.assertEqual(kept_started.status_code, 200, kept_started.text)
        self.assertEqual(kept_started.json()["tasks"], [])
        self.assertEqual(self._placements_by_slot(target.id, 1), ordered_placements)
        self._finish_organise(kept_started.json()["rev"])

        # Swap it in: the accepted swap is one task on the tick list and is exact.
        swap_body = {**body, "ordered_swaps": {source_copy_id: "swap"}}
        swap_preview = self.client.post("/api/sort/organise/preview", json=swap_body)
        self.assertEqual(swap_preview.status_code, 200, swap_preview.text)
        swap_preview_body = swap_preview.json()
        self.assertEqual(swap_preview_body["ordered_offers"][0]["choice"], "swap")
        self.assertEqual(swap_preview_body["counts"]["place"], 1)
        ordered_section = next(
            section for section in swap_preview_body["sections"]
            if section["section"] == "ordered"
        )
        ordered_slots = {
            slot["slot"]: slot
            for page in ordered_section["pages"]
            for slot in page["slots"]
        }
        self.assertEqual(ordered_slots[1]["state"], "new")
        self.assertEqual(ordered_slots[1]["card_id"], card.id)
        self.assertEqual(ordered_slots[1]["name"], card.name)
        self.assertFalse(any(
            card["card_id"] == card.id
            for group in swap_preview_body["left"]
            if group["reason"] == "ordered"
            for card in group["cards"]
        ))
        started = self.client.post("/api/sort/organise/start", json=swap_body)
        self.assertEqual(started.status_code, 200, started.text)
        started_body = started.json()
        tasks = started_body["tasks"]
        self.assertEqual(len(tasks), 1, tasks)
        task = tasks[0]
        self.assertEqual(task["id"], f"organise:{source_copy_id}")
        self.assertEqual(task["kind"], "swap")
        self.assertEqual(task["ordered"]["upgrade"], True)
        self.assertEqual(task["ordered"]["label"], "Kanto 1–151")
        self.assertEqual(task["from"]["page"], 1)
        self.assertEqual(task["from"]["slot"], 1)
        self.assertEqual(task["to"]["binder_id"], target.id)
        self.assertEqual(task["to"]["page"], 1)
        self.assertEqual(task["to"]["slot"], 1)
        self.assertEqual(task["card"]["item_id"], source_item.id)
        self.assertEqual(task["copy"]["item_id"], occupant_item.id)
        self.assertEqual(task["old_to"], {"kind": "hold", "binder_id": self.hold.id})
        rev = started_body["rev"]
        ticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task["id"], "on": True, "rev": rev},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        rev = ticked.json()["rev"]
        self.assertIn(task["id"], ticked.json()["ticks"])
        self.db.expire_all()
        placement = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == target.id,
            BinderPlacement.page == 1,
            BinderPlacement.slot == 1,
        ).one()
        placed_entry = self.db.get(BinderCard, placement.binder_card_id)
        self.assertEqual(placed_entry.collection_item_id, source_item.id)
        self.assertEqual(self._binder_allocated_count(self.hold.id, occupant_item.id), 1)
        self.assertEqual(self._placements_by_slot(source.id, 1), {})
        reloaded = self.overview()
        self.assertEqual(
            [(entry["id"], entry["to"]) for entry in reloaded["open"]["tasks"]],
            [(task["id"], task["to"])],
        )
        unticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": task["id"], "on": False, "rev": rev},
        )
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self.assertEqual(self.physical_snapshot(), before)
        self.assertEqual(self._placements_by_slot(target.id, 1), ordered_placements)
        self._finish_organise(unticked.json()["rev"])

    def test_organise_b2_equal_worse_and_exact_duplicates_are_never_offered(self):
        source = self.add_binder("Source", 3, {})
        target = self.add_binder(
            "Target", 4,
            {
                "1": "ordered", "2": "ordered",
                "4": "grass",
                "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
            },
        )
        card = self.add_card("c-ord-org-b2bad", "Bulbasaur", dex_ids=[1], types=["Grass"])
        self.place_owned(card, target, page=1, slots=(1,), condition="LP")
        self.place_owned(card, source, page=1, slots=(1,), condition="LP")
        self.place_owned(card, source, page=1, slots=(2,), condition="MP")
        self.place_owned(card, source, page=2, slots=(1,), condition="LP")
        body = {
            "binder_ids": [source.id], "sections": ["grass"],
            "special_copy_ids": [], "answers": {}, "add_wishes": True,
        }
        preview = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(preview.status_code, 200, preview.text)
        self.assertEqual(preview.json()["ordered_offers"], [])
        started = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(started.status_code, 200, started.text)
        self.assertFalse(any(
            task["kind"] == "swap" for task in started.json()["tasks"]
        ))
        self.assertEqual(self._placements_by_slot(target.id, 1), {1: card.id})
        self._finish_organise(started.json()["rev"])

    def test_organise_b2_two_better_copies_offer_only_the_best_other_stays(self):
        source_a = self.add_binder("Source A", 2, {})
        source_b = self.add_binder("Source B", 2, {})
        target = self.add_binder(
            "Target", 4,
            {
                "1": "ordered", "2": "ordered",
                "4": "grass",
                "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
            },
        )
        card = self.add_card("c-ord-org-b2two", "Bulbasaur", dex_ids=[1], types=["Grass"])
        self.place_owned(card, target, page=1, slots=(1,), condition="MP")
        _, _ = self.place_owned(card, source_a, page=1, slots=(1,), condition="NM")
        best_item, _ = self.place_owned(card, source_b, page=1, slots=(1,), condition="Mint")
        best_copy_id = self._copy_id_for_item(best_item.id)
        better_item, _ = self.place_owned(card, source_a, page=2, slots=(1,), condition="NM")
        better_copy_id = self._copy_id_for_item(better_item.id)
        body = {
            "binder_ids": [source_a.id, source_b.id], "sections": ["grass"],
            "special_copy_ids": [], "answers": {}, "add_wishes": True,
        }
        preview = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(preview.status_code, 200, preview.text)
        preview_body = preview.json()
        self.assertEqual(
            [offer["copy_id"] for offer in preview_body["ordered_offers"]],
            [best_copy_id],
        )
        ordered_left = next(
            group for group in preview_body["left"] if group["reason"] == "ordered"
        )
        left_cards = [
            card_entry for card_entry in ordered_left["cards"]
            if card_entry["card_id"] == card.id
        ]
        self.assertGreaterEqual(len(left_cards), 1)
        # Even if both were answered, only the best one is offered and can move.
        body_with_choices = {
            **body,
            "ordered_swaps": {best_copy_id: "swap", better_copy_id: "swap"},
        }
        accepted = self.client.post("/api/sort/organise/preview", json=body_with_choices)
        self.assertEqual(accepted.status_code, 200, accepted.text)
        self.assertEqual(len(accepted.json()["ordered_offers"]), 1)
        started = self.client.post("/api/sort/organise/start", json=body_with_choices)
        self.assertEqual(started.status_code, 200, started.text)
        tasks = started.json()["tasks"]
        swap_tasks = [task for task in tasks if task["kind"] == "swap"]
        self.assertEqual(len(swap_tasks), 1, tasks)
        self.assertEqual(swap_tasks[0]["card"]["copy_id"], best_copy_id)
        self.assertFalse(any(
            task.get("card", {}).get("copy_id") == better_copy_id
            or task.get("copy", {}).get("copy_id") == better_copy_id
            for task in tasks
        ))
        self.assertEqual(self._placements_by_slot(source_a.id, 2), {1: card.id})
        self.assertEqual(self._placements_by_slot(source_b.id, 1), {1: card.id})
        self._finish_organise(started.json()["rev"])

    def test_organise_saved_list_without_ordered_swap_choices_still_loads(self):
        source = self.add_binder("Source", 2, {})
        target = self.add_binder("Target", 2, {"1": "fire"})
        card = self.add_card("c-old-state", "Old State Card", dex_ids=[4], types=["Fire"])
        self.place_owned(card, source, page=1, slots=(1,))
        body = {
            "binder_ids": [source.id], "sections": ["fire"],
            "special_copy_ids": [], "answers": {}, "add_wishes": True,
        }
        started = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(started.status_code, 200, started.text)
        started_body = started.json()
        self.assertEqual(len(started_body["tasks"]), 1)
        self.db.expire_all()
        row = self.db.query(UserSetting).filter(
            UserSetting.user_id == self.user.id,
            UserSetting.key == "sort_organise_state",
        ).one()
        state = json.loads(row.value)
        state["source"].pop("ordered_swaps", None)
        # A list saved before this change has no ordered-swap fields at all.
        state.get("plan", {}).pop("ordered_offers", None)
        row.value = json.dumps(state, separators=(",", ":"))
        self.db.commit()
        overview = self.overview()
        self.assertIsNotNone(overview["open"])
        self.assertEqual(
            [task["id"] for task in overview["open"]["tasks"]],
            [started_body["tasks"][0]["id"]],
        )
        rev = overview["open"]["rev"]
        ticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": started_body["tasks"][0]["id"], "on": True, "rev": rev},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        rev = ticked.json()["rev"]
        unticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": started_body["tasks"][0]["id"], "on": False, "rev": rev},
        )
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self._finish_organise(unticked.json()["rev"])

    def test_organise_b4_ordered_slot_different_card_is_left_and_never_reflows(self):
        source = self.add_binder("Source", 2, {})
        target = self.add_binder(
            "Target", 4,
            {
                "1": "ordered", "2": "ordered",
                "3": "fire",
                "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
            },
        )
        occupant = self.add_card("c-ord-org-b4-holder", "Holder Mon", dex_ids=[4], types=["Fire"])
        newcomer = self.add_card("c-ord-org-b4-new", "Newcomer Mon", dex_ids=[4], types=["Fire"])
        self.place_owned(occupant, target, page=1, slots=(4,))
        self.place_owned(newcomer, source, page=1, slots=(1,))
        ordered_placements = self._placements_by_slot(target.id, 1)
        body = {
            "binder_ids": [source.id], "sections": ["fire"],
            "special_copy_ids": [], "answers": {}, "add_wishes": True,
        }
        preview = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(preview.status_code, 200, preview.text)
        preview_body = preview.json()
        ordered_left = next(
            group for group in preview_body["left"] if group["reason"] == "ordered"
        )
        self.assertEqual(
            [card["card_id"] for card in ordered_left["cards"]],
            [newcomer.id],
        )
        self.assertEqual(
            ordered_left["cards"][0]["location"]["binder_id"], source.id,
        )
        self.assertEqual(
            (ordered_left["cards"][0]["location"]["kind"],
             ordered_left["cards"][0]["location"]["page"],
             ordered_left["cards"][0]["location"]["slot"]),
            ("pocket", 1, 1),
        )
        self.assertEqual(preview_body["counts"]["place"], 0)
        started = self.client.post("/api/sort/organise/start", json=body)
        self.assertEqual(started.status_code, 200, started.text)
        self.assertEqual(started.json()["tasks"], [])
        self.assertEqual(self._placements_by_slot(target.id, 1), ordered_placements)
        self.assertEqual(self._placements_by_slot(source.id, 1), {1: newcomer.id})

    # ── established rules ────────────────────────────────────────────────

    def test_exact_duplicate_stays_in_extras_without_a_question_or_task(self):
        card = self.add_card("c-exact-dup", "Exact Dup", dex_ids=[4], types=["Fire"])
        self.place_owned(card, self.box, variant="Normal", condition="NM")
        job, view = self._start_job(
            [card], {0: {"variant": "Normal", "condition": "NM"}},
        )
        self.assertEqual(view["questions"], [])
        record = view["verdicts"][str(view["items"][0]["id"])]
        self.assertEqual((record["verdict"], record["reason"]), ("same", "duplicate_owned"))
        plan_view = self._plan_ok(job)
        self.assertEqual(plan_view["plan"]["tasks"], [])
        self.db.expire_all()
        filed_item_id = self._collection_item_id_for_scan_item(view["items"][0]["id"])
        hold_row = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.hold.id,
            BinderCard.collection_item_id == filed_item_id,
        ).one()
        self.assertGreaterEqual(hold_row.required_quantity, 1)

    def test_better_copy_swaps_and_old_copy_goes_to_extras(self):
        fire = self.add_binder("Fire", 2, {"1": "fire"})
        card = self.add_card("c-swap", "Swap Card", dex_ids=[4], types=["Fire"])
        old_item, _ = self.place_owned(
            card, fire, page=1, slots=(1,), variant="Normal", condition="LP",
        )
        job, view = self._start_job(
            [card], {0: {"variant": "Normal", "condition": "NM"}},
        )
        self.assertEqual(view["questions"], [])
        plan_view = self._plan_ok(job)
        swap = next(task for task in plan_view["plan"]["tasks"] if task["kind"] == "swap")
        self.assertEqual(
            (swap["to"]["binder_id"], swap["to"]["page"], swap["to"]["slot"]),
            (fire.id, 1, 1),
        )
        current = self._tick_all(job, plan_view)
        self.db.expire_all()
        new_item_id = self._collection_item_id_for_scan_item(view["items"][0]["id"])
        placement = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == fire.id,
            BinderPlacement.page == 1,
            BinderPlacement.slot == 1,
        ).one()
        placement_row = self.db.get(BinderCard, placement.binder_card_id)
        self.assertEqual(placement_row.collection_item_id, new_item_id)
        hold_entry = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.hold.id,
            BinderCard.collection_item_id == old_item.id,
        ).one()
        self.assertEqual(hold_entry.required_quantity, 1)
        self._untick_all(job, current)

    def test_family_swap_places_new_copy_in_the_family_pocket_in_one_step(self):
        dark = self.add_binder("Darkness", 2, {"1": "darkness"})
        old = self.add_card(
            "c-stunky-old", "Stunky", dex_ids=[434], types=["Darkness"],
            rarity="Common",
        )
        old_item, _ = self.place_owned(old, self.box, condition="LP")
        new = self.add_card(
            "c-stunky-new", "Stunky", dex_ids=[434], types=["Darkness"],
            rarity="Common",
        )
        skuntank = self.add_card(
            "c-skuntank", "Skuntank", dex_ids=[435], types=["Darkness"],
        )
        job, view = self._start_job([new, skuntank])
        stunky_record = view["verdicts"][str(view["items"][0]["id"])]
        self.assertEqual(stunky_record["verdict"], "swap")
        plan_view = self._plan_ok(job)
        tasks = plan_view["plan"]["tasks"]
        swaps = [task for task in tasks if task["kind"] == "swap"]
        puts = [task for task in tasks if task["kind"] == "put"]
        moves = [task for task in tasks if task["kind"] == "move"]
        self.assertEqual(len(swaps), 1, tasks)
        self.assertEqual(len(puts), 1, tasks)
        self.assertEqual(moves, [], tasks)
        swap = swaps[0]
        put = puts[0]
        self.assertEqual(swap["from"]["kind"], "box")
        self.assertEqual(swap["to"]["kind"], "pocket")
        self.assertEqual(swap["to"]["binder_id"], dark.id)
        self.assertEqual(put["to"]["binder_id"], dark.id)
        self.assertNotEqual(
            (swap["to"]["page"], swap["to"]["slot"]),
            (put["to"]["page"], put["to"]["slot"]),
        )
        self.assertEqual(swap["unit_key"], stunky_record["unit_key"])
        self.assertEqual(put["unit_key"], stunky_record["unit_key"])
        self.assert_plan_view_invariants(0, "family swap", plan_view, self.setup_value)
        before = self.physical_snapshot()
        current = self._tick_all(job, plan_view)
        self.db.expire_all()
        placed = self._placements_by_slot(dark.id, swap["to"]["page"])
        new_item_id = self._collection_item_id_for_scan_item(view["items"][0]["id"])
        placed_row = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == dark.id,
            BinderPlacement.page == swap["to"]["page"],
            BinderPlacement.slot == swap["to"]["slot"],
        ).one()
        self.assertEqual(
            self.db.get(BinderCard, placed_row.binder_card_id).collection_item_id,
            new_item_id,
        )
        self.assertIn(new.id, placed.values())
        hold_entry = self.db.query(BinderCard).filter(
            BinderCard.binder_id == self.hold.id,
            BinderCard.collection_item_id == old_item.id,
        ).one()
        self.assertEqual(hold_entry.required_quantity, 1)
        self._untick_all(job, current)
        self.db.expire_all()
        self.assertEqual(self.physical_snapshot(), before)

    def test_keep_both_places_new_copy_and_leaves_protected_copy_untouched(self):
        fire = self.add_binder("Fire", 2, {"1": "fire"})
        protected = self.add_binder("Protected", 2, {"1": "fire"}, protected=True)
        card = self.add_card(
            "c-keep-both", "Keep Both", dex_ids=[], types=["Fire"],
            variants_holo=True,
        )
        self.place_owned(card, protected, page=1, slots=(2,), variant="Normal", condition="NM")
        job, view = self._start_job(
            [card], {0: {"variant": "Holo", "condition": "NM"}},
        )
        record = view["verdicts"][str(view["items"][0]["id"])]
        self.assertEqual((record["verdict"], record["question"]), ("ask", "keep_both"))
        view = self.choose(job, view, {
            str(view["items"][0]["id"]): {"decision": "keep_both"},
        })
        plan_view = self._plan_ok(job)
        put = next(task for task in plan_view["plan"]["tasks"] if task["kind"] == "put")
        self.assertIn(put["to"]["binder_id"], {fire.id, protected.id})
        self.assertNotEqual(
            (put["to"]["binder_id"], put["to"]["page"], put["to"]["slot"]),
            (protected.id, 1, 2),
        )
        self._tick_all(job, plan_view)
        self.db.expire_all()
        protected_placement = self.db.query(BinderPlacement).filter(
            BinderPlacement.binder_id == protected.id,
            BinderPlacement.page == 1,
            BinderPlacement.slot == 2,
        ).one()
        self.assertIsNotNone(protected_placement)

    def test_unmarked_page_allows_only_the_cards_own_pocket_swap(self):
        unmarked = self.add_binder("Unmarked", 2, {})
        card = self.add_card("c-unmarked-swap", "Unmarked Swap", dex_ids=[4], types=["Fire"])
        self.place_owned(card, unmarked, page=1, slots=(3,), variant="Normal", condition="LP")
        job, _view = self._start_job(
            [card], {0: {"variant": "Normal", "condition": "NM"}},
        )
        plan_view = self._plan_ok(job)
        tasks = plan_view["plan"]["tasks"]
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]["kind"], "swap")
        self.assertEqual(
            (tasks[0]["to"]["binder_id"], tasks[0]["to"]["page"], tasks[0]["to"]["slot"]),
            (unmarked.id, 1, 3),
        )
        self._tick_all(job, plan_view)

    def test_full_section_spare_page_accept_and_decline(self):
        fire = self.add_binder("Fire", 2, {"1": "fire"})
        for slot in range(1, 13):
            filler = self.add_card(f"c-fill-{slot}", f"Filler {slot}", dex_ids=[], types=["Fire"])
            self.place_owned(filler, fire, page=1, slots=(slot,))
        new_card = self.add_card("c-fire-new", "New Fire", dex_ids=[324], types=["Fire"])
        job, view = self._start_job([new_card])
        spare_question = next(q for q in view["questions"] if q["type"] == "spare")
        self.assertEqual(
            (spare_question["spare"]["binder_id"], spare_question["spare"]["page"]),
            (fire.id, 2),
        )
        declined = self.choose(job, view, {
            str(spare_question["item_id"]): {"accept_spare": False},
        })
        declined_plan = self._plan_ok(job)
        box_task = next(task for task in declined_plan["plan"]["tasks"] if task["kind"] == "box")
        self.assertEqual(
            (box_task["to"]["binder_id"], box_task["reason"]), (self.box.id, "declined"),
        )
        self._tick_all(job, declined_plan)
        self.assertEqual(
            self.client.post(f"/api/sort/jobs/{job.id}/close").status_code, 200,
        )
        # Accepting marks the spare page and places the card there.
        fire2 = self.add_binder("Fire Two", 2, {"1": "fire"})
        for slot in range(1, 13):
            filler = self.add_card(f"c-fill2-{slot}", f"Filler B {slot}", dex_ids=[], types=["Fire"])
            self.place_owned(filler, fire2, page=1, slots=(slot,))
        new_card2 = self.add_card("c-fire-new2", "New Fire B", dex_ids=[324], types=["Fire"])
        job2, view2 = self._start_job([new_card2])
        spare2 = next(q for q in view2["questions"] if q["type"] == "spare")
        self.choose(job2, view2, {
            str(spare2["item_id"]): {"accept_spare": True},
        })
        accepted_plan = self._plan_ok(job2)
        put = next(task for task in accepted_plan["plan"]["tasks"] if task["kind"] == "put")
        self.assertEqual(
            (put["to"]["binder_id"], put["to"]["page"]),
            (spare2["spare"]["binder_id"], spare2["spare"]["page"]),
        )
        self._tick_all(job2, accepted_plan)
        self.db.expire_all()
        self.assertEqual(
            self.db.get(Binder, spare2["spare"]["binder_id"])
            .page_sections.get(str(spare2["spare"]["page"])),
            "fire",
        )

    def test_ordered_151_places_without_pulling_or_family_wishes(self):
        ordered = self.add_binder(
            "Ordered", 3,
            {
                "1": "ordered", "2": "ordered",
                "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
            },
        )
        bulbasaur = self.add_card("c-ord-bulba", "Bulbasaur", dex_ids=[1], types=["Grass"])
        job, _view = self._start_job([bulbasaur])
        before = self.physical_snapshot()
        plan_view = self._plan_ok(job)
        tasks = plan_view["plan"]["tasks"]
        self.assertEqual(len(tasks), 1)
        self.assertEqual(tasks[0]["kind"], "put")
        self.assertEqual(
            (tasks[0]["to"]["binder_id"], tasks[0]["to"]["page"], tasks[0]["to"]["slot"]),
            (ordered.id, 1, 1),
        )
        self.assertEqual(tasks[0]["ordered"]["label"], "Kanto 1–151")
        current = self._tick_all(job, plan_view)
        self.assertEqual(self._wishes(), [])
        placed = self._placements_by_slot(ordered.id, 1)
        self.assertEqual(placed[1], bulbasaur.id)
        self._untick_all(job, current)
        self.assertEqual(self.physical_snapshot(), before)

    def test_explicit_swap_replaces_same_card_in_ordered_pocket_even_when_worse(self):
        target = self.add_binder(
            "Ordered Target", 4,
            {
                "1": "ordered", "2": "ordered", "3": "fire",
                "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
            },
        )
        card = self.add_card(
            "c-ord-worse", "Charmander", dex_ids=[4], types=["Fire"], rarity="Rare",
        )
        old_item, _ = self.place_owned(
            card, target, page=1, slot=4, variant="Normal", condition="Mint",
        )
        job, _ = self._start_job([card], {0: {"variant": "Normal", "condition": "NM"}})
        view = self.reload(job)
        record = view["verdicts"][str(view["items"][0]["id"])]
        self.assertEqual(record["question"], None)
        self.assertEqual(record["verdict"], "keep")
        ordered_copy = record["copies"][0]
        self.assertEqual(ordered_copy["location"]["reason"], "ordered")
        self.assertFalse(ordered_copy["movable"])
        offered = self._offered_decisions(view, record)
        self.assertEqual(
            [option["decision"] for option in offered],
            ["swap", "keep_both", "keep"],
        )
        before = self.physical_snapshot()

        def check_ordered_swap_tick(answered, plan_view):
            tasks = plan_view["plan"]["tasks"]
            self.assertEqual(len(tasks), 1, tasks)
            task = tasks[0]
            self.assertEqual(task["kind"], "swap")
            self.assertEqual(
                (task["to"]["binder_id"], task["to"]["page"], task["to"]["slot"]),
                (target.id, 1, 4),
            )
            self.assertEqual(task["old_to"]["binder_id"], self.hold.id)
            self.assertIs(task["ordered"].get("upgrade"), True)
            ticked = self.tick(job, task["id"], True, plan_view["rev"])
            self.db.expire_all()
            placed = self.db.query(BinderPlacement).filter(
                BinderPlacement.binder_id == target.id,
                BinderPlacement.page == 1,
                BinderPlacement.slot == 4,
            ).one()
            item_id = answered["verdicts"][str(view["items"][0]["id"])]["chosen_copy"]
            row = self.db.get(BinderCard, placed.binder_card_id)
            self.assertIsNotNone(row)
            self.assertEqual(self._placements_by_slot(target.id, 1)[4], card.id)
            self.assertEqual(
                self.db.query(BinderCard).filter(
                    BinderCard.binder_id == self.hold.id,
                    BinderCard.collection_item_id == old_item.id,
                ).count() >= 1,
                True,
            )
            unticked = self.tick(job, task["id"], False, ticked["rev"])
            self.assertEqual(self.physical_snapshot(), before)

        for option in offered:
            snapshot = self._job_state_snapshot(job)
            try:
                choice = {"decision": option["decision"]}
                response = self.client.put(
                    f"/api/sort/jobs/{job.id}/choices",
                    json={"rev": view["rev"], "choices": {str(record["item_id"]): choice}},
                )
                self.assertEqual(response.status_code, 200, response.text)
                answered = response.json()
                planned = self.plan(job)
                self.assertEqual(planned.status_code, 200, planned.text)
                plan_view = planned.json()
                self._assert_preview_matches_plan_destinations(
                    0, answered, plan_view, self.setup_value,
                )
                self.assert_plan_view_invariants(0, "explicit swap", plan_view, self.setup_value)
                if option["decision"] == "swap":
                    check_ordered_swap_tick(answered, plan_view)
            finally:
                self._restore_job_state(job, snapshot)

    def test_unmovable_copies_never_offer_swap_and_backend_rejects_it(self):
        for name, binder_type in (("Protected", "collection"), ("Real Deck", "physical_deck")):
            with self.subTest(name=name):
                self.tearDown()
                self.setUp()
                if binder_type == "physical_deck":
                    binder = Binder(
                        name=name, user_id=self.user.id, binder_type="physical_deck",
                    )
                    self.db.add(binder)
                    self.db.commit()
                else:
                    binder = self.add_binder(name, 2, {"1": "fire"}, protected=True)
                card = self.add_card(
                    f"c-unmovable-{name.split()[0].lower()}", "Held Card",
                    dex_ids=[4], types=["Fire"], rarity="Rare",
                )
                if binder_type == "physical_deck":
                    self.place_owned(card, binder, variant="Normal", condition="LP")
                else:
                    self.place_owned(
                        card, binder, page=1, slot=1, variant="Normal", condition="LP",
                    )
                job, _ = self._start_job(
                    [card], {0: {"variant": "Normal", "condition": "NM"}},
                )
                view = self.reload(job)
                record = view["verdicts"][str(view["items"][0]["id"])]
                self.assertEqual((record["verdict"], record["question"]), ("ask", "keep_both"))
                question = next(q for q in view["questions"] if q["type"] == "keep_both")
                offered = self._offered_decisions(view, record, question)
                self.assertEqual(
                    [option["decision"] for option in offered],
                    ["keep_both", "keep"],
                )
                self.assertFalse(any(option["decision"] == "swap" for option in offered))
                rejected = self.client.put(
                    f"/api/sort/jobs/{job.id}/choices",
                    json={
                        "rev": view["rev"],
                        "choices": {str(record["item_id"]): {"decision": "swap"}},
                    },
                )
                self.assertEqual(rejected.status_code, 422, rejected.text)
                for option in offered:
                    self._assert_decision_accepted_and_consistent(
                        0, job, view, record, option,
                    )

    # ── competing new copies: printing / finish / condition choices ──────

    def _duplicate_question(self, view):
        questions = [
            question for question in view.get("questions") or []
            if question.get("type") == "duplicate"
        ]
        return questions[0] if questions else None

    def test_two_distinct_printings_ask_and_changing_pick_uses_the_new_winner(self):
        target = self.add_binder("Fire", 2, {"1": "fire"})
        me05 = self.add_card(
            "c-ditto-me05_en", "Ditto", dex_ids=[132], types=["Fire"],
            rarity="Common", set_id="me05", number="043",
        )
        sv10 = self.add_card(
            "c-ditto-sv10_en", "Ditto", dex_ids=[132], types=["Fire"],
            rarity="Common", set_id="sv10", number="091",
        )
        job, items = self.make_job([me05, sv10])
        view = self.begin(job)
        view = self.file_pile(job, view)
        question = self._duplicate_question(view)
        self.assertIsNotNone(question)
        self.assertEqual(len(question["options"]), 2)
        self.assertIs(question["blocking"], True)
        self.assertIsNone(question["recommended_item_id"])
        self.assertEqual(
            {(option["set_id"], option["number"]) for option in question["options"]},
            {("me05", "043"), ("sv10", "091")},
        )
        self.assertEqual(
            sorted(item["item_id"] for item in question["options"]),
            sorted(item.id for item in items),
        )
        self.assertEqual(question["item_id"], items[0].id)
        # Saved decision on one candidate does not skip the pick while pending.
        for item in items:
            record = view["verdicts"][str(item.id)]
            self.assertEqual((record["verdict"], record["question"]), ("ask", "duplicate"))
        first_pick = self.choose(job, view, {
            str(question["item_id"]): {"duplicate_winner": items[1].id},
        })
        question_after = self._duplicate_question(first_pick)
        self.assertEqual(question_after["id"], question["id"])
        self.assertIs(question_after["blocking"], False)
        winner_record = first_pick["verdicts"][str(items[1].id)]
        loser_record = first_pick["verdicts"][str(items[0].id)]
        self.assertEqual(winner_record["card_id"], sv10.id)
        self.assertNotEqual(winner_record["verdict"], "stay")
        self.assertEqual(winner_record["place"]["binder_id"], target.id)
        self.assertEqual(
            (loser_record["verdict"], loser_record["reason"]),
            ("stay", "duplicate_other"),
        )
        snapshot = self._job_state_snapshot(job)
        try:
            plan_view = self._plan_ok(job)
            self.assertEqual(len(plan_view["plan"]["tasks"]), 1)
            self.assertEqual(plan_view["plan"]["tasks"][0]["card_id"], sv10.id)
        finally:
            self._restore_job_state(job, snapshot)

        changed = self.choose(job, first_pick, {
            str(question["item_id"]): {"duplicate_winner": items[0].id},
        })
        changed_question = self._duplicate_question(changed)
        self.assertEqual(changed_question["id"], question["id"])
        self.assertIs(changed_question["blocking"], False)
        changed_winner = changed["verdicts"][str(items[0].id)]
        changed_loser = changed["verdicts"][str(items[1].id)]
        self.assertEqual(changed_winner["card_id"], me05.id)
        self.assertEqual(changed_winner["place"]["binder_id"], target.id)
        self.assertEqual(
            (changed_loser["verdict"], changed_loser["reason"]),
            ("stay", "duplicate_other"),
        )
        snapshot = self._job_state_snapshot(job)
        try:
            changed_plan = self._plan_ok(job)
            self.assertEqual(changed_plan["plan"]["tasks"][0]["card_id"], me05.id)
        finally:
            self._restore_job_state(job, snapshot)

    def test_three_candidates_collapse_exact_duplicates_and_label_losers(self):
        target = self.add_binder("Fire", 2, {"1": "fire"})
        me05 = self.add_card(
            "c-ditto2-me05_en", "Ditto", dex_ids=[132], types=["Fire"],
            rarity="Common", set_id="me05", number="043",
        )
        sv10 = self.add_card(
            "c-ditto2-sv10_en", "Ditto", dex_ids=[132], types=["Fire"],
            rarity="Common", set_id="sv10", number="091",
        )
        job, items = self.make_job([me05, me05, sv10])
        view = self.begin(job)
        view = self.file_pile(job, view)
        question = self._duplicate_question(view)
        self.assertEqual(len(question["options"]), 2)
        me_option = next(option for option in question["options"] if option["set_id"] == "me05")
        sv_option = next(option for option in question["options"] if option["set_id"] == "sv10")
        self.assertEqual(sorted(me_option["item_ids"]), sorted([items[0].id, items[1].id]))
        self.assertEqual(sv_option["item_ids"], [items[2].id])
        self.assertEqual(len(question["item_ids"]), 3)

        picked_sv = self.choose(job, view, {
            str(question["item_id"]): {"duplicate_winner": sv_option["item_id"]},
        })
        for item in items[:2]:
            record = picked_sv["verdicts"][str(item.id)]
            self.assertEqual(
                (record["verdict"], record["reason"]), ("stay", "duplicate_other"),
            )
        self.assertEqual(picked_sv["verdicts"][str(items[2].id)]["place"]["binder_id"], target.id)
        picked_me = self.choose(job, picked_sv, {
            str(question["item_id"]): {"duplicate_winner": me_option["item_id"]},
        })
        self.assertEqual(
            picked_me["verdicts"][str(items[2].id)]["reason"], "duplicate_other",
        )
        me_records = [picked_me["verdicts"][str(item.id)] for item in items[:2]]
        self.assertEqual(sorted(record["verdict"] for record in me_records), ["new", "stay"])
        loser = next(record for record in me_records if record["verdict"] == "stay")
        self.assertEqual(loser["reason"], "duplicate")

    def test_exact_only_pile_copies_never_ask(self):
        me05 = self.add_card(
            "c-ditto3-me05_en", "Ditto", dex_ids=[132], types=["Fire"],
            rarity="Common", set_id="me05", number="043",
        )
        job, items = self.make_job([me05, me05])
        view = self.begin(job)
        view = self.file_pile(job, view)
        self.assertIsNone(self._duplicate_question(view))
        records = [view["verdicts"][str(item.id)] for item in items]
        self.assertEqual(
            sorted((record["verdict"], record["reason"]) for record in records),
            [("new", None), ("stay", "duplicate")],
        )

    def test_strictly_better_candidate_is_recommended_and_does_not_block(self):
        target = self.add_binder("Fire", 2, {"1": "fire"})
        mint_card = self.add_card(
            "c-ditto4-me05_en", "Ditto", dex_ids=[132], types=["Fire"],
            rarity="Common", set_id="me05", number="043",
        )
        worn_card = self.add_card(
            "c-ditto4-sv10_en", "Ditto", dex_ids=[132], types=["Fire"],
            rarity="Common", set_id="sv10", number="091",
        )
        job, items = self.make_job(
            [mint_card, worn_card],
            {0: {"variant": "Normal", "condition": "Mint"},
             1: {"variant": "Normal", "condition": "MP"}},
        )
        view = self.begin(job)
        view = self.file_pile(job, view)
        question = self._duplicate_question(view)
        self.assertEqual(len(question["options"]), 2)
        self.assertIs(question["blocking"], False)
        self.assertEqual(question["recommended_item_id"], items[0].id)
        # No answer needed: the recommended option continues by default.
        default_record = view["verdicts"][str(items[0].id)]
        self.assertEqual(default_record["place"]["binder_id"], target.id)
        self.assertEqual(
            view["verdicts"][str(items[1].id)]["reason"], "duplicate_other",
        )
        snapshot = self._job_state_snapshot(job)
        try:
            plan_view = self._plan_ok(job)
            self.assertEqual(plan_view["plan"]["tasks"][0]["card_id"], mint_card.id)
        finally:
            self._restore_job_state(job, snapshot)

        try:
            picked = self.client.put(
                f"/api/sort/jobs/{job.id}/choices",
                json={
                    "rev": view["rev"],
                    "choices": {
                        str(question["item_id"]): {"duplicate_winner": items[1].id},
                    },
                },
            )
            self.assertEqual(picked.status_code, 200, picked.text)
            picked_view = picked.json()
            self.assertEqual(
                picked_view["verdicts"][str(items[1].id)]["place"]["binder_id"],
                target.id,
            )
            self.assertEqual(
                picked_view["verdicts"][str(items[0].id)]["reason"],
                "duplicate_other",
            )
            picked_question = self._duplicate_question(picked_view)
            # The recommendation stays on the strictly better copy.
            self.assertEqual(picked_question["recommended_item_id"], items[0].id)
            planned_pick = self.plan(job)
            self.assertEqual(planned_pick.status_code, 200, planned_pick.text)
            self.assertEqual(
                planned_pick.json()["plan"]["tasks"][0]["card_id"], worn_card.id,
            )
        finally:
            self._restore_job_state(job, snapshot)

    def test_saved_swap_decision_on_previous_winner_does_not_leak_or_block(self):
        owned_binder = self.add_binder("Fire", 2, {"1": "fire"})
        me05 = self.add_card(
            "c-ditto5-me05_en", "Ditto", dex_ids=[132], types=["Fire"],
            rarity="Common", set_id="me05", number="043",
        )
        sv10 = self.add_card(
            "c-ditto5-sv10_en", "Ditto", dex_ids=[132], types=["Fire"],
            rarity="Common", set_id="sv10", number="091",
        )
        owned_item, _ = self.place_owned(
            me05, owned_binder, page=1, slot=1,
            variant="Normal", condition="Mint",
        )
        job, items = self.make_job(
            [me05, sv10],
            {0: {"variant": "Normal", "condition": "NM"},
             1: {"variant": "Normal", "condition": "NM"}},
        )
        view = self.begin(job)
        view = self.file_pile(job, view)
        question = self._duplicate_question(view)
        self.assertIsNotNone(question)
        saved = self.choose(job, view, {
            str(items[0].id): {"decision": "swap"},
        })
        question_after = self._duplicate_question(saved)
        self.assertIs(question_after["blocking"], True)
        self.assertTrue(all(
            record["question"] == "duplicate"
            for record in saved["verdicts"].values()
        ))
        blocked_plan = self.plan(job)
        self.assertEqual(blocked_plan.status_code, 409, blocked_plan.text)

        picked_sv = self.choose(job, saved, {
            str(question["item_id"]): {"duplicate_winner": items[1].id},
        })
        self.assertIs(self._duplicate_question(picked_sv)["blocking"], False)
        stale_winner = picked_sv["verdicts"][str(items[0].id)]
        self.assertEqual(
            (stale_winner["verdict"], stale_winner["reason"]),
            ("stay", "duplicate_other"),
        )
        snapshot = self._job_state_snapshot(job)
        try:
            plan_sv = self._plan_ok(job)
            self.assertFalse([
                task for task in plan_sv["plan"]["tasks"]
                if task["kind"] == "swap" or task.get("card_id") == me05.id
            ])
        finally:
            self._restore_job_state(job, snapshot)
        self.assertEqual(picked_sv["verdicts"][str(items[1].id)]["verdict"], "keep")
        # Changing the pick back to the previous winner uses its saved decision.
        picked_me = self.choose(job, picked_sv, {
            str(question["item_id"]): {"duplicate_winner": items[0].id},
        })
        me_record = picked_me["verdicts"][str(items[0].id)]
        self.assertEqual(me_record["verdict"], "swap")
        self.assertEqual(me_record["place"]["source"], "swap")
        self.assertEqual(
            picked_me["verdicts"][str(items[1].id)]["reason"], "duplicate_other",
        )
        snapshot = self._job_state_snapshot(job)
        try:
            plan_me = self._plan_ok(job)
            self.assertEqual(len(plan_me["plan"]["tasks"]), 1)
            self.assertEqual(plan_me["plan"]["tasks"][0]["kind"], "swap")
            self.assertEqual(plan_me["plan"]["tasks"][0]["card_id"], me05.id)
        finally:
            self._restore_job_state(job, snapshot)

    def test_family_place_tie_asks_instead_of_silently_picking_a_printing(self):
        grass = self.add_binder("Grass", 2, {"1": "grass"})
        me05 = self.add_card(
            "c-bulba-me05_en", "Bulbasaur", dex_ids=[1], types=["Grass"],
            rarity="Common", set_id="me05", number="001",
        )
        sv10 = self.add_card(
            "c-bulba-sv10_en", "Bulbasaur", dex_ids=[1], types=["Grass"],
            rarity="Common", set_id="sv10", number="002",
        )
        ivysaur = self.add_card(
            "c-ivy-relative_en", "Ivysaur", dex_ids=[2], types=["Grass"],
            rarity="Common",
        )
        self.place_owned(ivysaur, self.box)
        job, items = self.make_job([me05, sv10])
        view = self.begin(job)
        view = self.file_pile(job, view)
        question = self._duplicate_question(view)
        self.assertIsNotNone(question)
        self.assertEqual(len(question["options"]), 2)
        self.assertIs(question["blocking"], True)
        picked = self.choose(job, view, {
            str(question["item_id"]): {"duplicate_winner": items[1].id},
        })
        self.assertEqual(
            picked["verdicts"][str(items[0].id)]["reason"], "duplicate_other",
        )
        plan_view = self._plan_ok(job)
        tasks = plan_view["plan"]["tasks"]
        chosen_tasks = [task for task in tasks if task.get("card_id") == sv10.id]
        self.assertEqual(len(chosen_tasks), 1)
        self.assertEqual(chosen_tasks[0]["to"]["binder_id"], grass.id)
        self.assertFalse([
            task for task in tasks if task.get("card_id") == me05.id
        ])

    def test_organise_ordered_offer_lists_distinguishable_copies_and_honours_pick(self):
        source = self.add_binder("Source", 3, {})
        target = self.add_binder(
            "Target", 4,
            {
                "1": "ordered", "2": "ordered",
                "4": "grass",
                "_ordered": {"dex": [1, 151], "label": "Kanto 1–151"},
            },
        )
        occupant_card = self.add_card(
            "c-ord-multi-occ", "Bulbasaur", dex_ids=[1], types=["Grass"],
            rarity="Common", set_id="me05", number="001",
        )
        self.place_owned(occupant_card, target, page=1, slots=(1,), condition="MP")
        opt_a = self.add_card(
            "c-ord-multi-a", "Bulbasaur", dex_ids=[1], types=["Grass"],
            rarity="Common", set_id="me05", number="001",
        )
        opt_b = self.add_card(
            "c-ord-multi-b", "Bulbasaur", dex_ids=[1], types=["Grass"],
            rarity="Common", set_id="sv10", number="002",
        )
        copy_a_item, _ = self.place_owned(opt_a, source, page=1, slots=(1,), condition="NM")
        copy_b_item, _ = self.place_owned(opt_b, source, page=2, slots=(1,), condition="NM")
        copy_a_id = self._copy_id_for_item(copy_a_item.id)
        copy_b_id = self._copy_id_for_item(copy_b_item.id)
        body = {
            "binder_ids": [source.id], "sections": ["grass"],
            "special_copy_ids": [], "answers": {}, "add_wishes": True,
        }
        preview = self.client.post("/api/sort/organise/preview", json=body)
        self.assertEqual(preview.status_code, 200, preview.text)
        offers = preview.json()["ordered_offers"]
        self.assertEqual(len(offers), 1)
        offer = offers[0]
        self.assertEqual(len(offer["options"]), 2)
        self.assertEqual(
            {option["copy_id"] for option in offer["options"]},
            {copy_a_id, copy_b_id},
        )
        self.assertIsNone(offer["recommended_copy_id"])
        self.assertEqual(
            {(option["set_id"], option["number"]) for option in offer["options"]},
            {("me05", "001"), ("sv10", "002")},
        )
        by_a = self.client.post(
            "/api/sort/organise/preview",
            json={**body, "ordered_swaps": {copy_a_id: "swap"}},
        )
        offer_a = by_a.json()["ordered_offers"][0]
        self.assertEqual(offer_a["choice"], "swap")
        self.assertEqual(offer_a["chosen_copy_id"], copy_a_id)
        started_a = self.client.post(
            "/api/sort/organise/start",
            json={**body, "ordered_swaps": {copy_a_id: "swap"}},
        )
        self.assertEqual(started_a.status_code, 200, started_a.text)
        swap_tasks = [task for task in started_a.json()["tasks"] if task["kind"] == "swap"]
        self.assertEqual(len(swap_tasks), 1)
        self.assertEqual(swap_tasks[0]["card"]["copy_id"], copy_a_id)
        rev = started_a.json()["rev"]
        ticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": swap_tasks[0]["id"], "on": True, "rev": rev},
        )
        self.assertEqual(ticked.status_code, 200, ticked.text)
        self.assertEqual(self._placements_by_slot(target.id, 1)[1], opt_a.id)
        unticked = self.client.post(
            "/api/sort/organise/ticks",
            json={"task_id": swap_tasks[0]["id"], "on": False, "rev": ticked.json()["rev"]},
        )
        self.assertEqual(unticked.status_code, 200, unticked.text)
        self._finish_organise(unticked.json()["rev"])

        # A fresh run choosing the other printing swaps that one in instead.
        started_b = self.client.post(
            "/api/sort/organise/start",
            json={**body, "ordered_swaps": {copy_b_id: "swap"}},
        )
        self.assertEqual(started_b.status_code, 200, started_b.text)
        swap_tasks_b = [
            task for task in started_b.json()["tasks"] if task["kind"] == "swap"
        ]
        self.assertEqual(len(swap_tasks_b), 1)
        self.assertEqual(swap_tasks_b[0]["card"]["copy_id"], copy_b_id)
        self._finish_organise(started_b.json()["rev"])

    def test_special_and_character_sections_route_to_their_marked_pages(self):
        special_binder = self.add_binder("Special", 2, {"1": "special"})
        character_binder = self.add_binder("Character", 2, {"1": "character"})
        self.setup_value = {
            **self.setup_value,
            "special": {"enabled": True}, "character": True,
        }
        self._write_setup()
        special_card = self.add_card(
            "c-special-art", "Art Card", dex_ids=[4], types=["Fire"],
            rarity="Illustration rare",
        )
        character_card = self.add_card(
            "c-character", "Hop's Zacian", dex_ids=[888], types=["Metal"],
            rarity="Rare",
        )
        job, _view = self._start_job([special_card, character_card])
        plan_view = self._plan_ok(job)
        by_card = {task["card_id"]: task for task in plan_view["plan"]["tasks"]}
        self.assertEqual(by_card[special_card.id]["to"]["binder_id"], special_binder.id)
        self.assertEqual(by_card[special_card.id]["section"], "special")
        self.assertEqual(by_card[character_card.id]["to"]["binder_id"], character_binder.id)
        self.assertEqual(by_card[character_card.id]["section"], "character")
        self._tick_all(job, plan_view)


    def test_change_answers_after_list_rebuilds_plan_and_keeps_ticked_moves_exact(self):
        fire = self.add_binder("Fire", 2, {"1": "fire"})
        water = self.add_binder("Water", 2, {"1": "water"})
        one = self.add_card("c-answer-one", "Answer One", dex_ids=[132], types=["Fire"])
        two = self.add_card("c-answer-two", "Answer Two", dex_ids=[778], types=["Fire"])
        job, _view = self._start_job([one, two])
        plan_view = self._plan_ok(job)
        before_physical = self.physical_snapshot()
        by_card = {task["card_id"]: task for task in plan_view["plan"]["tasks"]}
        first_task = by_card[one.id]
        second_task = by_card[two.id]
        self.assertEqual(first_task["to"]["binder_id"], fire.id)
        self.assertEqual(second_task["to"]["binder_id"], fire.id)

        ticked = self.tick(job, first_task["id"], True, plan_view["rev"])
        ticked_task = copy.deepcopy(next(
            task for task in ticked["plan"]["tasks"] if task["id"] == first_task["id"]
        ))
        tick_record = copy.deepcopy(ticked["ticks"][first_task["id"]])
        second_item_id = next(
            int(item["id"]) for item in ticked["items"] if item.get("id") is not None
            and ticked["verdicts"][str(item["id"])]["card_id"] == two.id
        )

        changed_response = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={
                "rev": ticked["rev"],
                "choices": {str(second_item_id): {"variant": "Holo"}},
            },
        )
        self.assertEqual(changed_response.status_code, 200, changed_response.text)
        changed = changed_response.json()
        self.assertEqual(changed["rev"], ticked["rev"] + 1)
        self.assertEqual(changed["verdicts"][str(second_item_id)]["variant"], "Holo")
        new_tasks = {task["id"]: task for task in changed["plan"]["tasks"]}
        self.assertEqual(new_tasks[first_task["id"]], ticked_task)
        self.assertEqual(changed["ticks"][first_task["id"]], tick_record)
        self.assertEqual(new_tasks[second_task["id"]]["card"]["variant"], "Holo")
        self.assertEqual(new_tasks[second_task["id"]]["to"]["binder_id"], fire.id)

        # Changing a decision re-lists too: keeping the card removes its task.
        kept_response = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={
                "rev": changed["rev"],
                "choices": {str(second_item_id): {"decision": "keep"}},
            },
        )
        self.assertEqual(kept_response.status_code, 200, kept_response.text)
        kept = kept_response.json()
        kept_tasks = {task["id"]: task for task in kept["plan"]["tasks"]}
        self.assertEqual(kept_tasks[first_task["id"]], ticked_task)
        self.assertNotIn(second_task["id"], kept_tasks)
        self.assertEqual(kept["verdicts"][str(second_item_id)]["verdict"], "keep")
        self.assertEqual(kept["ticks"][first_task["id"]], tick_record)

        # The ticked move still undoes exactly back to the starting state.
        # The answer change updated the filed copy's finish, so only the
        # allocations, places and quantities match the pre-change snapshot.
        restored = self.tick(job, first_task["id"], False, kept["rev"])
        after = self.physical_snapshot()
        self.assertEqual(after["entries"], before_physical["entries"])
        self.assertEqual(after["placements"], before_physical["placements"])
        self.assertEqual(after["wishes"], before_physical["wishes"])
        self.assertEqual(after["collections_total"], before_physical["collections_total"])
        filed_copy = [row for row in after["items"] if row[1] == two.id]
        self.assertEqual([row[3] for row in filed_copy], ["Holo"])

    def test_ticked_card_and_family_sibling_refuse_answer_changes_with_reason(self):
        self.add_binder("Lock Fire", 2, {"1": "fire"})
        vulpix = self.add_card("c-lock-vulpix", "Lock Vulpix", dex_ids=[37], types=["Fire"])
        ninetales = self.add_card("c-lock-ninetales", "Lock Ninetales", dex_ids=[38], types=["Fire"])
        job, _view = self._start_job([ninetales, vulpix])
        plan_view = self._plan_ok(job)
        item_for = {}
        for item in plan_view["items"]:
            item_id = int(item["id"])
            card_id = plan_view["verdicts"][str(item_id)].get("card_id")
            item_for[card_id] = item_id
        ninetales_item_id = item_for[ninetales.id]
        vulpix_item_id = item_for[vulpix.id]
        ninetales_task = next(
            task for task in plan_view["plan"]["tasks"]
            if task.get("item_id") == ninetales_item_id
        )
        ticked = self.tick(job, ninetales_task["id"], True, plan_view["rev"])
        snapshot = self._job_state_snapshot(job)

        own = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": ticked["rev"], "choices": {str(ninetales_item_id): {"variant": "Holo"}}},
        )
        self.assertEqual(own.status_code, 409, own.text)
        self.assertEqual(own.json()["detail"]["code"], "sort_answer_ticked")
        self.assertIn("already ticked", own.json()["detail"]["message"])
        self.assertEqual(self._job_state_snapshot(job), snapshot)

        family_block = self.client.put(
            f"/api/sort/jobs/{job.id}/choices",
            json={"rev": ticked["rev"], "choices": {str(vulpix_item_id): {"variant": "Holo"}}},
        )
        self.assertEqual(family_block.status_code, 409, family_block.text)
        self.assertEqual(family_block.json()["detail"]["code"], "sort_answer_ticked")
        self.assertIn("family", family_block.json()["detail"]["message"])
        self.assertEqual(self._job_state_snapshot(job), snapshot)
if __name__ == "__main__":
    unittest.main()
