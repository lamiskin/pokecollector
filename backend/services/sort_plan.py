"""Freeze the sort plan: filing checks, boxing, places, moves and re-planning."""
from __future__ import annotations

import copy
import datetime
from collections import defaultdict

from fastapi import HTTPException
from sqlalchemy import or_

from models import Binder, BinderCard, BinderWish, Card, ScanJobItem
from services.binder_allocations import stored_binder_quantity
from services.binder_places import (
    ORDERED_MARK, dex_in_ordered, find_places, line_outside_ordered,
    load_binder_world, ordered_card_target, ordered_ranges, ordered_section,
)
from services.card_sections import evolution_lines_by_id, is_fossil_member_key
from services.sort_copies import (
    facts_for_copies, load_owned_copies, special_pages, without_job_scanned_copies,
)
from services.sort_moves import (
    planned_wishes_for_tasks, task_wish_payloads, wish_matches_task_member,
)
from services.sort_rules import TYPE_SECTIONS, effective_mark, rules_of
from services.sort_wanted import (
    load_cards_by_id, load_wanted_pockets, wish_accepts_card, wish_matches_task_card,
)


def _plan_error(code, message, **extra):
    raise HTTPException(
        status_code=409,
        detail={"code": code, "message": message, **extra},
    )


def _world_page_mark(context, binder_id, page):
    world = context.get("world") or context.get("world_state") or {}
    for binder in world.get("binders", []) or []:
        try:
            if int(binder.get("id", -1)) != int(binder_id):
                continue
        except (TypeError, ValueError):
            continue
        pages = binder.get("pages") or {}
        raw = pages.get(str(page), pages.get(page))
        return raw
    return None


def _binder_world_info(context, binder_id):
    world = context.get("world") or context.get("world_state") or {}
    for binder in world.get("binders", []) or []:
        try:
            if int(binder.get("id", -1)) == int(binder_id):
                return binder
        except (TypeError, ValueError):
            continue
    return None


def _whole_family_line(context, line_id):
    """The family line when the whole-family setting applies to it, else None."""
    if not line_id:
        return None
    setup = context.get("setup") if isinstance(context.get("setup"), dict) else {}
    rules = rules_of(setup)
    if not getattr(rules, "whole_families", False):
        return None
    line = evolution_lines_by_id().get(str(line_id))
    if line is None:
        return None
    world = context.get("world") or context.get("world_state") or {}
    if not line_outside_ordered(line, ordered_ranges(world)):
        return None
    return line


def _has_ordered_copy(context, line_id, lang, member_key):
    if not line_id or member_key is None:
        return False
    facts_by_copy = context.get("facts_by_copy") or {}
    copies = context.get("all_copies") or context.get("copies") or ()
    for copy_item in copies:
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        if location.get("reason") != "ordered":
            continue
        facts = facts_by_copy.get(copy_item.get("copy_id"))
        if facts is None or facts.line_id is None:
            continue
        if str(facts.line_id) != str(line_id):
            continue
        if copy_item.get("lang") != lang:
            continue
        if str(facts.member_key) != str(member_key):
            continue
        return True
    return False


def _whole_family_starts_unit(context, line_id, lang, member_keys):
    """Whether a spare/outside copy starts the family set outside ordered pages."""
    if _whole_family_line(context, line_id) is None:
        return False
    world = context.get("world") or context.get("world_state") or {}
    ranges = ordered_ranges(world)
    for member_key in member_keys:
        text = str(member_key or "")
        base = text.split(":", 1)[0]
        if base.isdigit() and not dex_in_ordered(int(base), ranges):
            return True
        if _has_ordered_copy(context, line_id, lang, text):
            return True
    return False


def _record_pseudo_task(record):
    card_id = record.get("card_id")
    member_key = record.get("member_key")
    line_id = record.get("line_id")
    lang = record.get("lang") or "en"
    key = str(member_key or card_id or "")
    unit = None
    if line_id is not None:
        unit = {
            "line_id": line_id,
            "lang": lang,
            "is_family": True,
            "member_slots": {key: 1},
            "present_members": [key],
        }
    return {
        "id": record.get("unit_key") or f"card:{card_id}",
        "card_id": card_id,
        "card": _card_snapshot(record),
        "member_key": key,
        "line_id": line_id,
        "section": record.get("section"),
        "unit": unit,
    }


def _normal_wish_handled(context, record, pocket, page_mark):
    """A wish the ordinary marked-page planner already handles stays there."""
    if record.get("verdict") not in {"new", "keep_both"}:
        return False
    if page_mark is None or record.get("section") is None:
        return False
    if str(page_mark) != str(record.get("section")):
        return False
    db = context.get("db")
    if db is None:
        return False
    rules = rules_of(context.get("setup") if isinstance(context.get("setup"), dict) else {})
    return bool(wish_matches_task_member(
        db, pocket.get("wish"), _record_pseudo_task(record),
        slot=pocket.get("slot"), rules=rules,
    ))


def _pocket_occupied(world_state, key):
    binder_id, page, slot = key
    for placement in world_state.get("placements", []) or []:
        try:
            if (
                int(placement.get("binder_id", -1)) == binder_id
                and int(placement.get("page", -1)) == page
                and int(placement.get("slot", -1)) == slot
            ):
                return True
        except (TypeError, ValueError):
            continue
    return False


def _wanted_assignment(record, context, world_state):
    item_id = record.get("item_id")
    if item_id is None:
        return None
    card_id = record.get("card_id")
    cards = context.get("wanted_cards") or {}
    card = cards.get(str(card_id)) if card_id is not None else None
    if card is None:
        return None
    card_snapshot = record.get("card") if isinstance(record.get("card"), dict) else {}
    variant = record.get("variant") or card_snapshot.get("variant")
    condition = record.get("condition") or card_snapshot.get("condition")
    claimed = context.setdefault("wanted_claimed", set())
    for pocket in context.get("wanted_pockets") or []:
        key = (int(pocket["binder_id"]), int(pocket["page"]), int(pocket["slot"]))
        if key in claimed:
            continue
        binder = _binder_world_info(context, pocket["binder_id"])
        if binder is None:
            continue
        if not binder.get("show_wishes", True):
            continue
        if context.get("organise") and binder.get("protected"):
            continue
        layout = binder.get("layout") if isinstance(binder.get("layout"), dict) else None
        if not layout:
            continue
        try:
            page_count = int(layout.get("page_count"))
            rows = int(layout.get("rows", 3))
            columns = int(layout.get("columns", 3))
        except (TypeError, ValueError):
            continue
        page = key[1]
        slot = key[2]
        if not (1 <= page <= page_count):
            continue
        if not (1 <= slot <= rows * columns):
            continue
        page_mark = _world_page_mark(context, key[0], page)
        if page_mark == ORDERED_MARK:
            continue
        if not wish_accepts_card(pocket.get("wish"), card, variant, condition):
            continue
        if _pocket_occupied(world_state, key):
            continue
        if _normal_wish_handled(context, record, pocket, page_mark):
            continue
        return pocket
    return None


def _create_wanted_task(record, pocket, context, world_state):
    item_id = record.get("item_id")
    key = (int(pocket["binder_id"]), int(pocket["page"]), int(pocket["slot"]))
    unit_key_value = f"wanted:{item_id}"
    page_mark = _world_page_mark(context, key[0], key[1])
    section = page_mark if page_mark is not None else record.get("section")
    member_key = str(record.get("member_key") or record.get("card_id"))
    task = {
        "id": f"put:{item_id}",
        "unit_key": unit_key_value,
        "kind": "put",
        "item_id": item_id,
        "card_id": record.get("card_id"),
        "card": _card_snapshot(record),
        "to": {
            "kind": "pocket",
            "binder_id": key[0],
            "page": key[1],
            "slot": key[2],
        },
        "section": section,
        "shape": 1,
        "reason": None,
        "member_key": member_key,
        "wanted": True,
    }
    context.setdefault("wanted_claimed", set()).add(key)
    world_state["wishes"] = [
        wish for wish in (world_state.get("wishes") or [])
        if not (
            int(wish.get("binder_id", -1)) == key[0]
            and int(wish.get("page", -1)) == key[1]
            and int(wish.get("slot", -1)) == key[2]
        )
    ]
    _add_placement(
        world_state,
        binder_id=key[0], page=key[1], slot=key[2],
        card_id=record.get("card_id"), section=section, shape=1,
        unit_key_value=unit_key_value, member_key=member_key,
        name=record.get("name"), lang=record.get("lang") or "en",
        placement_id=f"planned-{unit_key_value}",
    )
    return task


def _wanted_tasks_for_records(records, context, world_state):
    tasks = []
    for record in sorted(
        records,
        key=lambda entry: (
            entry.get("position") or 0,
            str(entry.get("item_id")),
        ),
    ):
        if not isinstance(record, dict) or record.get("item_id") is None:
            continue
        if record.get("question"):
            continue
        pocket = _wanted_assignment(record, context, world_state)
        if pocket is None:
            continue
        tasks.append(_create_wanted_task(record, pocket, context, world_state))
    return tasks


def validate_filed_items(db, user, job, setup, only_item_ids=None):
    """Every non-skipped scan is added to the starting binder before planning."""
    items = (
        db.query(ScanJobItem)
        .filter(ScanJobItem.job_id == job.id)
        .order_by(ScanJobItem.position.asc(), ScanJobItem.id.asc())
        .all()
    )
    if only_item_ids is not None:
        items = [item for item in items if int(item.id) in {int(value) for value in only_item_ids}]
    hold_id = setup.get("holdBinderId")
    hold_allocations = {}
    if hold_id is not None:
        for collection_item_id, required_quantity in (
            db.query(BinderCard.collection_item_id, BinderCard.required_quantity)
            .join(Binder, Binder.id == BinderCard.binder_id)
            .filter(
                Binder.user_id == user.id,
                BinderCard.binder_id == int(hold_id),
                BinderCard.collection_item_id.isnot(None),
            )
            .all()
        ):
            hold_allocations[int(collection_item_id)] = (
                hold_allocations.get(int(collection_item_id), 0)
                + stored_binder_quantity(required_quantity)
            )
    unresolved = []
    not_in_hold = []
    for item in items:
        outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
        result = outcome.get("result")
        if result == "dismissed":
            continue
        if not item.resolved:
            unresolved.append(item.id)
            continue
        if result != "added":
            not_in_hold.append(item.id)
            continue
        undo = outcome.get("undo") if isinstance(outcome.get("undo"), dict) else {}
        collection = undo.get("collection") if isinstance(undo.get("collection"), dict) else {}
        collection_item_id = collection.get("item_id")
        if collection_item_id is None or hold_allocations.get(int(collection_item_id), 0) < 1:
            not_in_hold.append(item.id)
    if unresolved:
        _plan_error(
            "sort_not_filed",
            "Put every card away before planning the sort.",
            item_ids=unresolved,
        )
    if not_in_hold:
        _plan_error(
            "sort_not_in_hold",
            "A card is not actually in the starting binder. Put it there before continuing.",
            item_ids=not_in_hold,
        )


def spare_markings(view, setup=None, *, require_answers=True):
    """Pages accepted for a full section; rejects an unanswered spare question.

    During an answer change ``require_answers=False`` leaves a still-unanswered
    spare question alone while applying the pages the collector did accept.
    """
    setup = setup or {}
    hold_id = setup.get("holdBinderId")
    box_id = setup.get("boxBinderId")
    choices = view.get("choices") if isinstance(view.get("choices"), dict) else {}
    places = view.get("places") if isinstance(view.get("places"), dict) else {}
    verdicts = view.get("verdicts") if isinstance(view.get("verdicts"), dict) else {}
    by_unit = defaultdict(list)
    for record in verdicts.values():
        if record.get("wanted") is True:
            continue
        if record.get("verdict") in {"new", "keep_both"} and record.get("section") is not None:
            by_unit[record.get("unit_key")].append(record)
    marks = []
    seen = set()
    unanswered = []
    for unit_key_value, records in by_unit.items():
        result = places.get(unit_key_value) or {}
        if not result.get("full") or not result.get("spare"):
            continue
        answers = []
        for record in records:
            choice = choices.get(str(record.get("item_id")))
            if isinstance(choice, dict) and isinstance(choice.get("accept_spare"), bool):
                answers.append(choice["accept_spare"])
        if result.get("duplicate_spare") or result.get("lone"):
            # An acceptance from before the layout/answer changed is outdated.
            continue
        if not answers:
            if require_answers:
                unanswered.append(unit_key_value)
            continue
        if not any(answers):
            continue
        spare = result["spare"]
        if (
            (hold_id is not None and int(spare["binder_id"]) == int(hold_id))
            or (box_id is not None and int(spare["binder_id"]) == int(box_id))
        ):
            _plan_error(
                "sort_spare_not_allowed",
                "The starting binder and Singles box cannot be used as a spare page.",
            )
        mark_key = (
            int(spare["binder_id"]), int(spare["page"]),
            str(records[0].get("section")),
        )
        if mark_key in seen:
            _plan_error(
                "sort_spare_duplicate",
                "Two sections cannot use the same spare page. Nothing was changed.",
            )
        seen.add(mark_key)
        marks.append({
            "binder_id": mark_key[0],
            "page": mark_key[1],
            "section": mark_key[2],
            "unit_key": unit_key_value,
        })
    if unanswered:
        _plan_error(
            "sort_spare_unanswered",
            "Choose whether to use a spare page or keep the cards in the box.",
            unit_keys=sorted(unanswered),
        )
    return marks


def mark_spare_pages(db, user, marks, setup=None):
    """Mark the accepted spare pages on unprotected collection binders."""
    if not marks:
        return
    setup = setup or {}
    excluded_ids = {
        int(value) for value in (setup.get("holdBinderId"), setup.get("boxBinderId"))
        if value is not None
    }
    binder_ids = sorted({int(mark["binder_id"]) for mark in marks})
    binders = (
        db.query(Binder)
        .filter(Binder.id.in_(binder_ids), Binder.user_id == user.id)
        .order_by(Binder.id)
        .with_for_update(of=Binder)
        .populate_existing()
        .all()
    )
    by_id = {binder.id: binder for binder in binders}
    for mark in marks:
        if int(mark["binder_id"]) in excluded_ids:
            _plan_error(
                "sort_spare_not_allowed",
                "The starting binder and Singles box cannot be used as a spare page.",
            )
        binder = by_id.get(int(mark["binder_id"]))
        if binder is None:
            continue
        if (binder.binder_type or "collection") != "collection" or binder.sort_protected:
            continue
        if not (binder.layout_pages and binder.layout_rows and binder.layout_columns):
            continue
        page = int(mark["page"])
        if not 1 <= page <= int(binder.layout_pages):
            continue
        marks_map = dict(binder.page_sections or {})
        if marks_map.get(str(page)) is not None:
            continue
        marks_map[str(page)] = mark["section"]
        binder.page_sections = marks_map
    db.flush()


def _copy_snapshot(copy_item):
    return {
        "copy_id": copy_item.get("copy_id"),
        "item_id": copy_item.get("item_id"),
        "card_id": copy_item.get("card_id"),
        "name": copy_item.get("name"),
        "lang": copy_item.get("lang"),
        "variant": copy_item.get("variant"),
        "condition": copy_item.get("condition"),
        "rarity": copy_item.get("rarity"),
        "images_small": copy_item.get("images_small"),
        "images_large": copy_item.get("images_large"),
        "has_scan_photo": bool(copy_item.get("has_scan_photo")),
        "movable": bool(copy_item.get("movable")),
        "location": copy.deepcopy(copy_item.get("location") or {"kind": "none"}),
    }


def _card_snapshot(record):
    return {
        "id": record.get("card_id"),
        "card_id": record.get("card_id"),
        "tcg_card_id": record.get("tcg_card_id"),
        "item_id": record.get("item_id"),
        "position": record.get("position"),
        "name": record.get("name"),
        "lang": record.get("lang"),
        "rarity": record.get("rarity"),
        "variant": record.get("variant"),
        "condition": record.get("condition"),
        "section": record.get("section"),
        "member_key": record.get("member_key"),
        "line_id": record.get("line_id"),
        "images_small": record.get("images_small"),
        "images_large": record.get("images_large"),
    }


def _swap_old_copy(record, copies_by_id):
    """The owned copy a swap record replaces, from the planner's live copies."""
    chosen_id = record.get("chosen_copy")
    if chosen_id:
        old_copy = copies_by_id.get(chosen_id)
        if old_copy is not None:
            return old_copy
    for candidate in record.get("copies") or []:
        if not candidate.get("movable"):
            continue
        old_copy = copies_by_id.get(candidate.get("copy_id"))
        if old_copy is not None:
            return old_copy
    return None


def folded_swap_records(verdicts, copies_by_id):
    """Swap records whose new card takes the slot of a family being filed.

    A family unit files every member, including a member answered as swap whose
    old copy sits in the Singles box or another binder. The incoming copy takes
    that member's family slot and the old copy goes straight to the starting
    binder, so the old copy is never moved into the pocket first. Returns
    ``{item_id: {"record", "old_copy", "unit_key"}}`` for those records.
    """
    if not isinstance(verdicts, dict) or not copies_by_id:
        return {}
    plain_units = defaultdict(list)
    for record in verdicts.values():
        if not isinstance(record, dict):
            continue
        if record.get("verdict") not in {"new", "keep_both"}:
            continue
        if record.get("section") is None or record.get("ordered") is not None:
            continue
        key = str(record.get("unit_key") or "")
        if key:
            plain_units[key].append(record)
    folded = {}
    for record in verdicts.values():
        if not isinstance(record, dict) or record.get("verdict") != "swap":
            continue
        if not record.get("line_id") or record.get("section") is None:
            continue
        key = str(record.get("unit_key") or "")
        unit_records = plain_units.get(key) or []
        if not unit_records:
            continue
        member_key = str(record.get("member_key") or record.get("card_id"))
        if any(
            str(other.get("member_key") or other.get("card_id")) == member_key
            for other in unit_records
        ):
            continue
        old_copy = _swap_old_copy(record, copies_by_id)
        if old_copy is None:
            continue
        location = old_copy.get("location") or {}
        if location.get("reason") == "ordered":
            continue
        folded[str(record.get("item_id"))] = {
            "record": record,
            "old_copy": old_copy,
            "unit_key": key,
        }
    return folded


def _plan_context(db, user, setup, view, extra_page_marks=None):
    rules = rules_of(setup)
    copies = without_job_scanned_copies(load_owned_copies(
        db, user.id,
        start_binder_id=setup.get("holdBinderId"),
        box_binder_id=setup.get("boxBinderId"),
    ), view, setup)
    copies_by_id = {copy_item["copy_id"]: copy_item for copy_item in copies}
    world = load_binder_world(
        db, user.id,
        box_binder_id=setup.get("boxBinderId"),
        hold_binder_id=setup.get("holdBinderId"),
        rules=rules,
    )
    for mark in extra_page_marks or []:
        if not isinstance(mark, dict):
            continue
        try:
            binder_id = int(mark["binder_id"])
            page = int(mark["page"])
        except (KeyError, TypeError, ValueError):
            continue
        for binder in world.get("binders", []):
            if int(binder.get("id", -1)) != binder_id:
                continue
            pages_map = dict(binder.get("pages") or {})
            pages_map[str(page)] = effective_mark(mark.get("section"), rules)
            binder["pages"] = pages_map
            break
    facts_by_copy = facts_for_copies(
        db, copies, rules, special_pages(world, rules),
    )
    marks_by_binder = {}
    for binder in world.get("binders", []):
        marks_by_binder[int(binder["id"])] = {
            int(page) for page in (binder.get("pages") or {})
            if binder.get("pages", {}).get(page) is not None
        }
    folded_swaps = folded_swap_records(view.get("verdicts") or {}, copies_by_id)
    folded_by_unit = defaultdict(list)
    replaced_copy_ids = set()
    for entry in folded_swaps.values():
        folded_by_unit[entry["unit_key"]].append(
            (entry["record"], entry["old_copy"])
        )
        replaced_copy_ids.add(str(entry["old_copy"].get("copy_id")))
    wanted_pockets = load_wanted_pockets(db, user.id)
    card_ids = {
        copy_item.get("card_id") for copy_item in copies
        if copy_item.get("card_id") is not None
    }
    card_ids.update(
        record.get("card_id")
        for record in (view.get("verdicts") or {}).values()
        if isinstance(record, dict) and record.get("card_id") is not None
    )
    card_ids.update(
        pocket["wish"].card_id
        for pocket in wanted_pockets
        if pocket.get("wish") is not None and pocket["wish"].card_id is not None
    )
    return {
        "copies": copies,
        "all_copies": copies,
        "copies_by_id": copies_by_id,
        "all_copies_by_id": copies_by_id,
        "facts_by_copy": facts_by_copy,
        "world": world,
        "world_state": copy.deepcopy(world),
        "marks_by_binder": marks_by_binder,
        "view": view,
        "choices": view.get("choices") if isinstance(view.get("choices"), dict) else {},
        "setup": setup,
        "box_id": setup.get("boxBinderId"),
        "hold_id": setup.get("holdBinderId"),
        "folded_swaps": folded_swaps,
        "folded_swaps_by_unit": dict(folded_by_unit),
        "replaced_copy_ids": replaced_copy_ids,
        "db": db,
        "wanted_pockets": wanted_pockets,
        "wanted_cards": load_cards_by_id(db, card_ids),
        "wanted_claimed": set(),
    }


def _relative_kept(copy_item, marks_by_binder, box_id):
    location = copy_item.get("location") or {}
    kind = location.get("kind")
    if kind == "box":
        return True
    if box_id is not None and location.get("binder_id") is not None:
        try:
            if int(location.get("binder_id")) == int(box_id):
                return True
        except (TypeError, ValueError):
            pass
    if kind == "pocket" and location.get("binder_id") is not None:
        try:
            binder_id = int(location.get("binder_id"))
            page = int(location.get("page", 0))
        except (TypeError, ValueError):
            return False
        return page in marks_by_binder.get(binder_id, set())
    return False


def _select_relatives(context, line_id, lang, new_member_keys, line):
    copies = context["copies"]
    facts_by_copy = context["facts_by_copy"]
    box_id = context["box_id"]
    if not line_id:
        return []
    order = {}
    for index, entry in enumerate(line.get("members", []) if line else []):
        order[str(entry[0])] = index
    for index, key in enumerate(line.get("optional", []) if line else []):
        order.setdefault(str(key), len(order) + index)
    replaced_copy_ids = context.get("replaced_copy_ids") or ()
    by_member = defaultdict(list)
    for copy_item in copies:
        if str(copy_item.get("copy_id")) in replaced_copy_ids:
            continue
        location = copy_item.get("location") or {}
        if location.get("reason") == "ordered":
            continue
        facts = facts_by_copy.get(copy_item["copy_id"])
        if facts is None or facts.line_id is None:
            continue
        if str(facts.line_id) != str(line_id):
            continue
        if copy_item.get("lang") != lang:
            continue
        member_key = str(facts.member_key) if facts.member_key is not None else None
        if not member_key or member_key in new_member_keys:
            continue
        by_member[member_key].append((copy_item, facts))

    def rank(pair):
        copy_item, _facts = pair
        location = copy_item.get("location") or {}
        kind = location.get("kind")
        kept = _relative_kept(copy_item, context["marks_by_binder"], box_id)
        kind_rank = 0 if kind == "box" else 1 if (kind == "pocket" and kept) else 2 if kind in {"not_placed", "none"} else 3
        return (
            0 if copy_item.get("movable") else 1,
            kind_rank,
            str(copy_item.get("copy_id")),
        )

    selected = []
    for member_key in sorted(by_member, key=lambda key: (order.get(key, 999), key)):
        selected.append(sorted(by_member[member_key], key=rank)[0])
    return selected


def _build_unit(records, context):
    first = records[0]
    unit_key_value = str(first.get("unit_key"))
    section = first.get("section")
    lang = first.get("lang") or "en"
    line_id = first.get("line_id")
    line = evolution_lines_by_id().get(str(line_id)) if line_id else None
    new_member_keys = {
        str(record["member_key"])
        for record in records
        if record.get("member_key") is not None
    }
    selected = _select_relatives(context, line_id, lang, new_member_keys, line)
    cards = []
    for record in records:
        cards.append({
            "id": record.get("card_id"),
            "name": record.get("name"),
            "lang": lang,
            "member_key": record.get("member_key") if record.get("member_key") is not None else record.get("card_id"),
            "is_new": True,
            "location": None,
            "section": section,
            "line_id": str(line_id) if line_id is not None else None,
        })
    for copy_item, facts in selected:
        cards.append({
            "id": copy_item.get("card_id"),
            "name": copy_item.get("name"),
            "lang": copy_item.get("lang"),
            "member_key": str(facts.member_key),
            "is_new": False,
            "location": copy.deepcopy(copy_item.get("location") or {"kind": "none"}),
            "_copy": copy_item,
            "_facts": facts,
            "section": facts.section,
            "line_id": str(facts.line_id) if facts.line_id is not None else None,
        })
    unit = {
        "id": unit_key_value,
        "position": min(record.get("position") or 0 for record in records),
        "section": section,
        "lang": lang,
        "line": line,
        "line_id": str(line_id) if line_id is not None else None,
        "cards": cards,
        "wanted": [],
        "whole_family": bool(line and _whole_family_line(context, line.get("id"))),
    }
    if not line:
        unit["member_key"] = first.get("member_key") or first.get("card_id")
    return unit, selected


def _remove_placement(world_state, location):
    if not isinstance(location, dict):
        return
    kind = location.get("kind")
    if kind != "pocket":
        placement_id = location.get("placement_id")
        binder_card_id = location.get("binder_card_id")
        if placement_id is None and binder_card_id is None:
            return
        world_state["placements"] = [
            placement for placement in world_state.get("placements", [])
            if not (
                (placement_id is not None and str(placement.get("placement_id")) == str(placement_id))
                or (binder_card_id is not None and str(placement.get("binder_card_id")) == str(binder_card_id))
            )
        ]
        return
    try:
        binder_id = int(location.get("binder_id"))
        page = int(location.get("page"))
        slot = int(location.get("slot"))
    except (TypeError, ValueError):
        return
    world_state["placements"] = [
        placement for placement in world_state.get("placements", [])
        if not (
            int(placement.get("binder_id")) == binder_id
            and int(placement.get("page")) == page
            and int(placement.get("slot")) == slot
        )
    ]


def _add_placement(world_state, *, binder_id, page, slot, card_id, section, shape,
                   unit_key_value, member_key, name, lang, placement_id):
    world_state.setdefault("placements", []).append({
        "binder_id": int(binder_id),
        "page": int(page),
        "slot": int(slot),
        "placement_id": placement_id,
        "binder_card_id": None,
        "card_id": card_id,
        "section": section,
        "shape": shape,
        "unit_key": unit_key_value,
        "member_key": member_key,
        "name": name,
        "lang": lang,
    })


def _unit_shape(place):
    return max(1, len(place.get("slots") or []))


def _box_task(record, unit_key_value, reason, setup):
    return {
        "id": f"box:{record['item_id']}",
        "unit_key": unit_key_value,
        "kind": "box",
        "item_id": record["item_id"],
        "card_id": record.get("card_id"),
        "card": _card_snapshot(record),
        "to": {"kind": "box", "binder_id": setup.get("boxBinderId")},
        "section": record.get("section"),
        "shape": 1,
        "reason": reason,
    }


def _place_choice_for_unit(records, choices):
    answers = []
    for record in records:
        choice = choices.get(str(record.get("item_id")))
        if isinstance(choice, dict) and isinstance(choice.get("accept_spare"), bool):
            answers.append(choice["accept_spare"])
    if any(answers):
        return "accepted"
    if answers:
        return "declined"
    return None


def _member_has_kept(context, line_id, lang, member_key):
    if not line_id or not member_key:
        return False
    replaced_copy_ids = context.get("replaced_copy_ids") or ()
    ignore_ordered = _whole_family_line(context, line_id) is not None
    copies = context["copies"]
    for copy_item in copies:
        if str(copy_item.get("copy_id")) in replaced_copy_ids:
            continue
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        if ignore_ordered and location.get("reason") == "ordered":
            continue
        facts = context["facts_by_copy"].get(copy_item.get("copy_id"))
        if facts is None or facts.line_id is None:
            continue
        if str(facts.line_id) != str(line_id) or copy_item.get("lang") != lang:
            continue
        if str(facts.member_key) != str(member_key):
            continue
        if _relative_kept(copy_item, context["marks_by_binder"], context["box_id"]):
            return True
    return False


def _second_version_tasks(record, unit_key_value, context, world_state):
    """A second printing of a member that already has a kept pocket: a single."""
    lang = record.get("lang") or "en"
    member_key = str(record.get("member_key") or record.get("card_id"))
    unit = {
        "id": f"{unit_key_value}#kept:{record['item_id']}",
        "position": record.get("position") or 0,
        "section": record.get("section"),
        "lang": lang,
        "line": None,
        "line_id": None,
        "member_key": member_key,
        "cards": [{
            "id": record.get("card_id"), "name": record.get("name"), "lang": lang,
            "member_key": member_key, "is_new": True, "location": None,
            "section": record.get("section"), "line_id": record.get("line_id"),
        }],
        "wanted": [],
    }
    result = find_places(world_state, [unit]).get(unit["id"]) or {
        "place": None, "full": True, "blocked_by": None, "spare": None,
    }
    place = result.get("place")
    if result.get("blocked_by"):
        return [_box_task(record, unit_key_value, "blocked", context["setup"])]
    if place is None:
        return [_box_task(record, unit_key_value, "full", context["setup"])]
    slots = [int(slot) for slot in (place.get("slots") or [])]
    member_slots = {str(key): int(slot) for key, slot in (place.get("member_slots") or {}).items()}
    slot = member_slots.get(member_key)
    if slot is None and slots:
        slot = slots[0]
    if slot is None:
        return [_box_task(record, unit_key_value, "full", context["setup"])]
    _add_placement(
        world_state,
        binder_id=place["binder_id"], page=place["page"], slot=int(slot),
        card_id=record.get("card_id"), section=record.get("section"), shape=1,
        unit_key_value=unit_key_value, member_key=member_key,
        name=record.get("name"), lang=lang,
        placement_id=f"planned-single:{unit_key_value}:{record['item_id']}",
    )
    return [{
        "id": f"put:{record['item_id']}",
        "unit_key": unit_key_value,
        "kind": "put",
        "item_id": record["item_id"],
        "card_id": record.get("card_id"),
        "card": _card_snapshot(record),
        "to": {
            "kind": "pocket", "binder_id": place["binder_id"],
            "page": place["page"], "slot": int(slot),
        },
        "section": record.get("section"),
        "shape": 1,
        "reason": None,
        "member_key": member_key,
        "unit": {
            "line_id": record.get("line_id"), "lang": lang, "is_family": False,
            "member_slots": {member_key: int(slot)}, "slots": [int(slot)],
            "binder_id": int(place["binder_id"]), "page": int(place["page"]),
            "shape": 1, "present_members": [member_key],
        },
    }]


def _ordered_record_card(record):
    return {
        "id": record.get("card_id"),
        "card_id": record.get("card_id"),
        "name": record.get("name"),
        "lang": record.get("lang") or "en",
        "member_key": record.get("member_key"),
        "section": record.get("section"),
        "rarity": record.get("rarity"),
        "variant": record.get("variant"),
        "condition": record.get("condition"),
    }


def _ordered_action(record, context):
    choices = context.get("choices") if isinstance(context.get("choices"), dict) else {}
    item_id = record.get("item_id")
    if item_id is None:
        return None
    choice = choices.get(str(item_id))
    if not isinstance(choice, dict):
        return None
    action = choice.get("ordered_action")
    return action if action in {"hold", "after", "skip"} else None


def _copy_at_pocket(copies, binder_id, page, slot):
    for copy_item in copies or ():
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        if location.get("kind") != "pocket":
            continue
        try:
            if (
                int(location.get("binder_id", -1)) == int(binder_id)
                and int(location.get("page", -1)) == int(page)
                and int(location.get("slot", -1)) == int(slot)
            ):
                return copy_item
        except (TypeError, ValueError):
            continue
    return None


def _record_organise_left(record, context, reason):
    copies_by_id = context.get("copies_by_id") if isinstance(context.get("copies_by_id"), dict) else {}
    copy_item = copies_by_id.get(str(record.get("item_id")))
    if copy_item is None:
        all_copies_by_id = context.get("all_copies_by_id") if isinstance(context.get("all_copies_by_id"), dict) else {}
        copy_item = all_copies_by_id.get(str(record.get("item_id")))
    if copy_item is None:
        copy_item = {
            "copy_id": record.get("item_id"),
            "card_id": record.get("card_id"),
            "name": record.get("name"),
            "images_small": record.get("images_small"),
            "images_large": record.get("images_large"),
            "location": record.get("location") or {"kind": "none"},
        }
    context.setdefault("organise_left", []).append({
        "reason": reason,
        "copy_id": copy_item.get("copy_id"),
        "card_id": copy_item.get("card_id"),
        "name": copy_item.get("name"),
        "images_small": copy_item.get("images_small"),
        "images_large": copy_item.get("images_large"),
        "location": copy.deepcopy(copy_item.get("location") or {"kind": "none"}),
    })


def _ordered_tasks_for_record(record, status, unit_key_value, context, world_state):
    kind = status.get("status")
    organise = bool(context.get("organise"))
    item_id = record.get("item_id")
    member_key = str(record.get("member_key") or record.get("card_id") or "")
    if kind in {"hold", "ask"}:
        if organise:
            _record_organise_left(record, context, "ordered")
        return []
    if kind == "upgrade":
        if organise:
            offer_ids = context.get("ordered_offer_ids") if isinstance(context.get("ordered_offer_ids"), set) else set()
            chosen_ids = context.get("ordered_chosen_ids") if isinstance(context.get("ordered_chosen_ids"), set) else set()
            if str(item_id) not in offer_ids or str(item_id) not in chosen_ids:
                _record_organise_left(record, context, "ordered")
                return []
            occupant = status.get("occupant") or {}
            copy_item = _copy_at_pocket(
                context.get("all_copies") or context.get("copies") or [],
                status.get("binder_id"), status.get("page"), status.get("slot"),
            )
            if copy_item is None:
                _record_organise_left(record, context, "ordered")
                return []
            swap_record = {**record, "chosen_copy": copy_item.get("copy_id")}
            tasks = _swap_task(
                swap_record, context, world_state,
                unit_key_override=unit_key_value,
            )
            for task in tasks:
                if task.get("kind") == "swap":
                    task["ordered"] = {
                        "dex": status.get("dex"),
                        "label": status.get("label"),
                        "upgrade": True,
                    }
            return tasks
        occupant = status.get("occupant") or {}
        copy_item = _copy_at_pocket(
            context.get("copies") or [],
            status.get("binder_id"), status.get("page"), status.get("slot"),
        )
        if copy_item is None:
            return []
        swap_record = {**record, "chosen_copy": copy_item.get("copy_id")}
        tasks = _swap_task(
            swap_record, context, world_state,
            unit_key_override=unit_key_value,
        )
        for task in tasks:
            if task.get("kind") == "swap":
                task["ordered"] = {
                    "dex": status.get("dex"),
                    "label": status.get("label"),
                    "upgrade": True,
                }
        return tasks
    if kind not in {"place", "after"}:
        return []
    section = "ordered" if kind == "place" else record.get("section")
    task = {
        "id": f"put:{item_id}",
        "unit_key": unit_key_value,
        "kind": "put",
        "item_id": item_id,
        "card_id": record.get("card_id"),
        "card": _card_snapshot(record),
        "to": {
            "kind": "pocket",
            "binder_id": int(status["binder_id"]),
            "page": int(status["page"]),
            "slot": int(status["slot"]),
        },
        "section": section,
        "shape": 1,
        "reason": None,
        "member_key": member_key,
        "ordered": {
            "dex": status.get("dex"),
            "label": status.get("label"),
        },
    }
    _add_placement(
        world_state,
        binder_id=status["binder_id"], page=status["page"], slot=status["slot"],
        card_id=record.get("card_id"), section=record.get("section"), shape=1,
        unit_key_value=unit_key_value, member_key=member_key,
        name=record.get("name"), lang=record.get("lang") or "en",
        placement_id=f"planned-ordered:{unit_key_value}:{item_id}",
    )
    return [task]


def _unit_tasks_plain(records, unit_key_value, context, world_state):
    unit, selected = _build_unit(records, context)
    line = unit.get("line")
    lang = unit.get("lang") or "en"
    repeat_records = [
        record for record in records
        if line and _member_has_kept(context, line.get("id"), lang, record.get("member_key"))
    ]
    if repeat_records:
        tasks = []
        remaining = [record for record in records if record not in repeat_records]
        if remaining:
            tasks.extend(_unit_tasks(remaining, unit_key_value, context, world_state))
        for record in repeat_records:
            tasks.extend(_second_version_tasks(record, unit_key_value, context, world_state))
        return tasks
    # A swapped old copy still sits in its pocket until the swap tick, but the
    # family may take that pocket for the incoming copy.
    folded_for_unit = (context.get("folded_swaps_by_unit") or {}).get(str(unit_key_value)) or []
    swapped_pockets = set()
    for _swap_record, old_copy in folded_for_unit:
        location = old_copy.get("location") or {}
        if location.get("kind") != "pocket":
            continue
        try:
            swapped_pockets.add((
                int(location["binder_id"]),
                int(location["page"]),
                int(location["slot"]),
            ))
        except (KeyError, TypeError, ValueError):
            continue
    removed_placements = []
    if swapped_pockets:
        kept_placements = []
        for placement in world_state.get("placements", []):
            try:
                key = (
                    int(placement.get("binder_id")),
                    int(placement.get("page")),
                    int(placement.get("slot")),
                )
            except (TypeError, ValueError):
                key = None
            if key in swapped_pockets:
                removed_placements.append(placement)
            else:
                kept_placements.append(placement)
        world_state["placements"] = kept_placements
    results = find_places(world_state, [unit])
    result = results.get(unit["id"]) or {
        "place": None, "full": True, "blocked_by": None, "spare": None,
    }
    multi_member = bool(line and len(line.get("members", [])) > 1)
    new_member_keys = {
        str(record["member_key"])
        for record in records
        if record.get("member_key") is not None
    }
    relative_in_pile = len(new_member_keys) > 1
    relative_kept = any(
        _relative_kept(copy_item, context["marks_by_binder"], context["box_id"])
        for copy_item, _facts in selected
    )
    whole_starts = bool(line) and _whole_family_starts_unit(
        context, line.get("id"), unit.get("lang") or "en", new_member_keys,
    )
    place = result.get("place")
    blocked = bool(result.get("blocked_by"))
    full = bool(result.get("full"))
    spare = result.get("spare")
    boxed_reason = None
    if blocked:
        boxed_reason = "blocked"
    elif multi_member and not (relative_in_pile or relative_kept or whole_starts):
        boxed_reason = "lone"
    elif place is None:
        decision = (
            None if result.get("duplicate_spare")
            else _place_choice_for_unit(records, context["choices"])
        )
        boxed_reason = "declined" if decision == "declined" and spare else "full"
    folded_swaps = context.get("folded_swaps") or {}
    if boxed_reason:
        if removed_placements:
            world_state.setdefault("placements", []).extend(removed_placements)
        boxed_tasks = []
        for record in records:
            if str(record.get("item_id")) in folded_swaps:
                boxed_tasks.extend(_swap_task(
                    record, context, world_state,
                    unit_key_override=unit_key_value,
                ))
            else:
                boxed_tasks.append(
                    _box_task(record, unit_key_value, boxed_reason, context["setup"])
                )
        return boxed_tasks

    shape = _unit_shape(place)
    member_slots = {
        str(key): int(slot)
        for key, slot in (place.get("member_slots") or {}).items()
    }
    slots = [int(slot) for slot in (place.get("slots") or [])]
    if not member_slots:
        member_key = str(records[0].get("member_key") or records[0].get("card_id"))
        member_slots = {member_key: slots[0]} if slots else {}
    moves = list(place.get("moves") or [])
    present_members = sorted({
        str(card.get("member_key"))
        for card in (unit.get("cards") or [])
        if card.get("member_key") is not None
    })
    unit_meta = {
        "line_id": str(line.get("id")) if line and line.get("id") is not None else unit.get("line_id"),
        "lang": unit.get("lang"),
        "is_family": bool(line),
        "member_slots": {str(key): int(value) for key, value in member_slots.items()},
        "slots": list(slots),
        "binder_id": int(place["binder_id"]),
        "page": int(place["page"]),
        "shape": int(shape),
        "present_members": present_members,
    }
    tasks = []
    new_slot_for_member = {}
    for record in records:
        member_key = str(record.get("member_key") or record.get("card_id"))
        extra_result = results.get(f"{unit_key_value}#single:{record.get('card_id')}") or {}
        extra_place = extra_result.get("place") if extra_result.get("place") is not None else None
        spare_fossil = bool(extra_place is not None and is_fossil_member_key(record.get("member_key")))
        task_section = "items" if spare_fossil else unit.get("section")
        task_member_key = str(record.get("card_id")) if spare_fossil else member_key
        rec_slots = [int(slot) for slot in ((extra_place or place).get("slots") or [])]
        rec_member_slots = {
            str(key): int(slot)
            for key, slot in ((extra_place or place).get("member_slots") or {}).items()
        }
        rec_place = extra_place or place
        slot = rec_member_slots.get(member_key)
        if slot is None and rec_slots:
            slot = next((entry for entry in rec_slots if entry not in new_slot_for_member.values()), rec_slots[0])
        folded_entry = folded_swaps.get(str(record.get("item_id")))
        if slot is None:
            if folded_entry is not None:
                tasks.extend(_swap_task(
                    record, context, world_state,
                    unit_key_override=unit_key_value,
                ))
            else:
                tasks.append(_box_task(record, unit_key_value, "full", context["setup"]))
            continue
        new_slot_for_member[member_key] = slot
        if extra_place is not None:
            _add_placement(
                world_state,
                binder_id=rec_place["binder_id"], page=rec_place["page"], slot=int(slot),
                card_id=record.get("card_id"), section=task_section, shape=1,
                unit_key_value=unit_key_value, member_key=task_member_key,
                name=record.get("name"), lang=unit.get("lang"),
                placement_id=f"planned-extra:{unit_key_value}:{record['item_id']}:{slot}",
            )
        task_meta = unit_meta
        if extra_place is not None:
            task_meta = {
                **unit_meta,
                "is_family": False,
                "member_slots": {task_member_key: int(slot)},
                "slots": [int(slot)],
                "binder_id": int(rec_place["binder_id"]),
                "page": int(rec_place["page"]),
                "shape": 1,
            }
        if folded_entry is not None:
            old_copy = folded_entry["old_copy"]
            tasks.append({
                "id": f"swap:{record['item_id']}",
                "unit_key": unit_key_value,
                "kind": "swap",
                "item_id": record["item_id"],
                "card_id": record.get("card_id"),
                "card": _card_snapshot(record),
                "copy": _copy_snapshot(old_copy),
                "from": copy.deepcopy(old_copy.get("location") or {"kind": "none"}),
                "old_to": {"kind": "hold", "binder_id": context["hold_id"]},
                "to": {
                    "kind": "pocket",
                    "binder_id": rec_place["binder_id"],
                    "page": rec_place["page"],
                    "slot": slot,
                },
                "section": task_section,
                "shape": 1 if extra_place is not None else shape,
                "reason": None,
                "member_key": task_member_key,
                "unit": task_meta,
                "make_wishes": bool(task_meta.get("is_family")),
            })
            continue
        tasks.append({
            "id": f"put:{record['item_id']}",
            "unit_key": unit_key_value,
            "kind": "put",
            "item_id": record["item_id"],
            "card_id": record.get("card_id"),
            "card": _card_snapshot(record),
            "to": {
                "kind": "pocket",
                "binder_id": rec_place["binder_id"],
                "page": rec_place["page"],
                "slot": slot,
            },
            "section": task_section,
            "shape": 1 if extra_place is not None else shape,
            "reason": None,
            "member_key": task_member_key,
            "unit": task_meta,
        })
    selected_by_member = {
        str(facts.member_key): (copy_item, facts)
        for copy_item, facts in selected
    }
    moved_members = set()
    for move in moves:
        member_key = str(move.get("member_key"))
        pair = selected_by_member.get(member_key)
        if pair is None:
            pair = next(
                (
                    entry for entry in selected
                    if str(entry[0].get("card_id")) == str(move.get("card_id"))
                ),
                None,
            )
        if pair is None:
            continue
        copy_item, facts = pair
        moved_members.add(member_key)
        target_slot = int(move.get("slot"))
        tasks.append({
            "id": f"move:{unit_key_value}:{copy_item['copy_id']}",
            "unit_key": unit_key_value,
            "kind": "move",
            "item_id": None,
            "card_id": copy_item.get("card_id"),
            "card": _copy_snapshot(copy_item),
            "copy": _copy_snapshot(copy_item),
            "from": copy.deepcopy(copy_item.get("location") or {"kind": "none"}),
            "to": {
                "kind": "pocket",
                "binder_id": place["binder_id"],
                "page": place["page"],
                "slot": target_slot,
            },
            "section": unit.get("section"),
            "shape": shape,
            "reason": None,
            "member_key": member_key,
            "unit": unit_meta,
        })
    # Simulate the placement for the next unit in this plan.
    for move in moves:
        _remove_placement(world_state, move.get("from"))
    reverse_slots = {}
    for key, slot in member_slots.items():
        reverse_slots[slot] = key
    for slot in slots:
        member_key = reverse_slots.get(slot)
        new_record = next(
            (
                record for record in records
                if str(record.get("member_key") or record.get("card_id")) == str(member_key)
            ),
            None,
        )
        if new_record is not None:
            _add_placement(
                world_state,
                binder_id=place["binder_id"], page=place["page"], slot=slot,
                card_id=new_record.get("card_id"), section=unit.get("section"),
                shape=shape, unit_key_value=unit_key_value, member_key=member_key,
                name=new_record.get("name"), lang=unit.get("lang"),
                placement_id=f"planned:{unit_key_value}:{slot}",
            )
            continue
        pair = selected_by_member.get(str(member_key))
        if pair is not None:
            copy_item, _facts = pair
            location = copy_item.get("location") or {}
            already_there = (
                location.get("kind") == "pocket"
                and int(location.get("binder_id", -1)) == int(place["binder_id"])
                and int(location.get("page", -1)) == int(place["page"])
                and int(location.get("slot", -1)) == slot
            )
            if not already_there and str(member_key) in moved_members:
                _add_placement(
                    world_state,
                    binder_id=place["binder_id"], page=place["page"], slot=slot,
                    card_id=copy_item.get("card_id"), section=unit.get("section"),
                    shape=shape, unit_key_value=unit_key_value, member_key=member_key,
                    name=copy_item.get("name"), lang=unit.get("lang"),
                    placement_id=f"planned-move:{unit_key_value}:{slot}",
                )
            continue
        # Keep a missing member's pocket reserved for this family.
        _add_placement(
            world_state,
            binder_id=place["binder_id"], page=place["page"], slot=slot,
            card_id=f"__reserved__:{unit_key_value}:{member_key}",
            section=unit.get("section"), shape=shape,
            unit_key_value=unit_key_value, member_key=member_key,
            name="Reserved", lang=unit.get("lang"),
            placement_id=f"planned-reserved:{unit_key_value}:{slot}",
        )
    return tasks


def _unit_tasks(records, unit_key_value, context, world_state):
    """Ordered slots first, then wanted pockets, then ordinary unit tasks."""
    records = list(records)
    seen_ids = {str(record.get("item_id")) for record in records}
    folded = (context.get("folded_swaps_by_unit") or {}).get(str(unit_key_value)) or []
    folded_ids = set()
    for swap_record, _old_copy in folded:
        item_key = str(swap_record.get("item_id"))
        folded_ids.add(item_key)
        if item_key not in seen_ids:
            records.append(swap_record)
            seen_ids.add(item_key)
    ordered_tasks = []
    wanted_tasks = []
    remaining = []
    for record in records:
        if str(record.get("item_id")) in folded_ids:
            if record.get("question"):
                remaining.append(record)
                continue
            pocket = _wanted_assignment(record, context, world_state)
            if pocket is not None:
                wanted_tasks.append(_create_wanted_task(
                    record, pocket, context, world_state,
                ))
            else:
                remaining.append(record)
            continue
        card = _ordered_record_card(record)
        action = _ordered_action(record, context)
        status = ordered_card_target(world_state, card, action=action)
        if status.get("status") in {"place", "after", "upgrade", "hold", "ask"}:
            ordered_tasks.extend(_ordered_tasks_for_record(
                record, status, unit_key_value, context, world_state,
            ))
            continue
        if record.get("question"):
            remaining.append(record)
            continue
        pocket = _wanted_assignment(record, context, world_state)
        if pocket is not None:
            wanted_tasks.append(_create_wanted_task(
                record, pocket, context, world_state,
            ))
        else:
            remaining.append(record)
    if not remaining:
        return ordered_tasks + wanted_tasks
    return ordered_tasks + wanted_tasks + _unit_tasks_plain(
        remaining, unit_key_value, context, world_state,
    )


def _swap_task(record, context, world_state, unit_key_override=None):
    key = unit_key_override or f"swap:{record['item_id']}"
    old_copy = None
    chosen_id = record.get("chosen_copy")
    if chosen_id:
        old_copy = context["copies_by_id"].get(chosen_id)
        if old_copy is None and isinstance(context.get("all_copies_by_id"), dict):
            old_copy = context["all_copies_by_id"].get(chosen_id)
    if old_copy is None:
        for candidate in record.get("copies") or []:
            if not candidate.get("movable"):
                continue
            old_copy = context["copies_by_id"].get(candidate.get("copy_id")) or candidate
            break
    if old_copy is None:
        return [_box_task(record, key, "swap_copy_missing", context["setup"])]
    location = copy.deepcopy(old_copy.get("location") or {"kind": "none"})
    kind = location.get("kind")
    shape = 1
    task = {
        "id": f"swap:{record['item_id']}",
        "unit_key": key,
        "kind": "swap",
        "item_id": record["item_id"],
        "card_id": record.get("card_id"),
        "card": _card_snapshot(record),
        "copy": _copy_snapshot(old_copy),
        "from": location,
        "old_to": {"kind": "hold", "binder_id": context["hold_id"]},
        "section": record.get("section"),
        "shape": 1,
        "reason": None,
        "member_key": str(record.get("member_key") or record.get("card_id")),
    }
    if kind == "pocket":
        task["to"] = {
            "kind": "pocket",
            "binder_id": location.get("binder_id"),
            "page": location.get("page"),
            "slot": location.get("slot"),
            "placement_id": location.get("placement_id"),
            "binder_card_id": location.get("binder_card_id"),
        }
        if location.get("reason") == "ordered":
            info = None
            for binder in (context.get("world") or {}).get("binders", []) or []:
                if int(binder.get("id", -1)) == int(location.get("binder_id", -1)):
                    info = ordered_section(binder)
                    break
            task["ordered"] = {
                "label": info.get("label") if isinstance(info, dict) else None,
                "upgrade": True,
            }
        return [task]
    if kind in {"box", "not_placed"}:
        task["to"] = copy.deepcopy(location)
        task["to"]["kind"] = kind
        return [task]
    # Old copy in no binder: old goes to the starting binder and the new card
    # is placed like a new card.
    unit, selected = _build_unit([record], context)
    result = find_places(world_state, [unit]).get(unit["id"]) or {}
    line = unit.get("line")
    multi_member = bool(line and len(line.get("members", [])) > 1)
    relative_kept = any(
        _relative_kept(copy_item, context["marks_by_binder"], context["box_id"])
        for copy_item, _facts in selected
    )
    member_key = str(record.get("member_key") or record.get("card_id"))
    whole_starts = bool(line) and _whole_family_starts_unit(
        context, line.get("id"), unit.get("lang") or "en", {member_key},
    )
    place = result.get("place")
    blocked = bool(result.get("blocked_by"))
    if blocked:
        task["to"] = {"kind": "box", "binder_id": context["box_id"]}
        task["reason"] = "blocked"
    elif multi_member and not (relative_kept or whole_starts):
        task["to"] = {"kind": "box", "binder_id": context["box_id"]}
        task["reason"] = "lone"
    elif place is None or place.get("moves"):
        task["to"] = {"kind": "box", "binder_id": context["box_id"]}
        task["reason"] = "full"
    else:
        shape = _unit_shape(place)
        task["shape"] = shape
        member_key = str(record.get("member_key") or record.get("card_id"))
        slots = [int(slot) for slot in (place.get("slots") or [])]
        slot = (place.get("member_slots") or {}).get(member_key)
        if slot is None and slots:
            slot = slots[0]
        if slot is None:
            task["to"] = {"kind": "box", "binder_id": context["box_id"]}
            task["reason"] = "full"
        else:
            task["to"] = {
                "kind": "pocket",
                "binder_id": place["binder_id"],
                "page": place["page"],
                "slot": int(slot),
            }
            task["unit"] = {
                "line_id": str(line["id"]) if line and line.get("id") is not None else unit.get("line_id"),
                "lang": unit.get("lang"),
                "is_family": bool(line),
                "member_slots": {str(member_key): int(slot)},
                "slots": [int(slot)],
                "binder_id": int(place["binder_id"]),
                "page": int(place["page"]),
                "shape": int(shape),
                "present_members": [str(member_key)],
            }
            _add_placement(
                world_state,
                binder_id=place["binder_id"], page=place["page"], slot=int(slot),
                card_id=record.get("card_id"), section=unit.get("section"),
                shape=shape, unit_key_value=key, member_key=member_key,
                name=record.get("name"), lang=unit.get("lang"),
                placement_id=f"planned:{key}:{slot}",
            )
    return [task]


def _pocket_key(location):
    if not isinstance(location, dict) or location.get("kind") != "pocket":
        return None
    try:
        return (int(location["binder_id"]), int(location["page"]), int(location["slot"]))
    except (KeyError, TypeError, ValueError):
        return None


def _assign_after_tasks(tasks):
    """Tasks that wait for another task to empty their target pocket.

    Mirrors Organise: a task targeting a pocket currently occupied by a copy
    another task moves out carries that mover's id in ``after`` so the spread
    board orders and blocks ticks in physical order.
    """
    source_tasks = defaultdict(list)
    for task in tasks:
        if not isinstance(task, dict):
            continue
        key = _pocket_key(task.get("from"))
        if key is not None:
            source_tasks[key].append(str(task.get("id")))
    for task in tasks:
        if not isinstance(task, dict):
            continue
        key = _pocket_key(task.get("to"))
        blockers = []
        if key is not None:
            task_id = str(task.get("id"))
            blockers = sorted({
                source_id for source_id in source_tasks.get(key, [])
                if source_id != task_id
            })
        if blockers:
            task["after"] = blockers
        else:
            task.pop("after", None)


def _finalize_plan_tasks(tasks):
    _repoint_swaps_at_moved_pockets(tasks)
    _assign_after_tasks(tasks)
    return order_plan_tasks(tasks)


def _task_copy_id(task):
    copy_snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
    return copy_snapshot.get("copy_id")


def _repoint_swaps_at_moved_pockets(tasks):
    """A swap of a copy a family move relocates follows the moved copy."""
    moved_by_copy = {}
    for task in tasks:
        if task.get("kind") != "move":
            continue
        copy_id = _task_copy_id(task)
        if copy_id:
            moved_by_copy[str(copy_id)] = task
    if not moved_by_copy:
        return
    for task in tasks:
        if task.get("kind") != "swap":
            continue
        copy_id = _task_copy_id(task)
        move = moved_by_copy.get(str(copy_id)) if copy_id else None
        if move is None:
            continue
        destination = copy.deepcopy(move.get("to") or {})
        task["from"] = copy.deepcopy(destination)
        task["to"] = copy.deepcopy(destination)
        if isinstance(task.get("copy"), dict):
            task["copy"]["location"] = copy.deepcopy(destination)


def order_plan_tasks(tasks):
    """Base order: binder, page, pocket; moves freeing a pocket come first."""
    _repoint_swaps_at_moved_pockets(tasks)
    def sort_key(task):
        to = task.get("to") or {}
        try:
            binder_id = int(to.get("binder_id")) if to.get("binder_id") is not None else 10**9
        except (TypeError, ValueError):
            binder_id = 10**9
        try:
            page = int(to.get("page")) if to.get("page") is not None else 0
        except (TypeError, ValueError):
            page = 0
        try:
            slot = int(to.get("slot")) if to.get("slot") is not None else 0
        except (TypeError, ValueError):
            slot = 0
        kind_rank = 0 if task.get("kind") == "move" else 1
        return (binder_id, page, slot, kind_rank, str(task.get("id", "")))

    remaining = sorted(tasks, key=sort_key)
    freeing = defaultdict(list)
    placed_at = defaultdict(list)
    moved_by_copy = defaultdict(list)
    for task in remaining:
        kind = task.get("kind")
        if kind not in {"move", "swap"}:
            continue
        source = task.get("from") or {}
        key = _pocket_key(source)
        if key is not None:
            freeing[key].append(task.get("id"))
        destination_key = _pocket_key(task.get("to"))
        if destination_key is not None:
            placed_at[destination_key].append(task.get("id"))
        if kind != "move":
            continue
        copy_id = _task_copy_id(task)
        if copy_id:
            moved_by_copy[str(copy_id)].append(task.get("id"))

    def dependencies(task):
        deps = []
        to = task.get("to") or {}
        key = _pocket_key(to)
        if key is not None:
            deps.extend(move_id for move_id in freeing.get(key, []) if move_id != task.get("id"))
        if task.get("kind") == "swap":
            source_key = _pocket_key(task.get("from"))
            if source_key is not None:
                deps.extend(move_id for move_id in placed_at.get(source_key, []) if move_id != task.get("id"))
            copy_id = _task_copy_id(task)
            if copy_id:
                deps.extend(move_id for move_id in moved_by_copy.get(str(copy_id), []) if move_id != task.get("id"))
        return deps

    ordered = []
    placed = set()
    while remaining:
        index = next(
            (
                position for position, task in enumerate(remaining)
                if all(dependency in placed for dependency in dependencies(task))
            ),
            0,
        )
        task = remaining.pop(index)
        ordered.append(task)
        placed.add(task.get("id"))
    return ordered


def _unit_record_groups(view, only_unit_key=None):
    verdicts = view.get("verdicts") if isinstance(view.get("verdicts"), dict) else {}
    groups = defaultdict(list)
    for record in verdicts.values():
        if record.get("verdict") not in {"new", "keep_both"}:
            continue
        if record.get("section") is None:
            continue
        key = str(record.get("unit_key"))
        if only_unit_key is not None and key != only_unit_key:
            continue
        groups[key].append(record)
    return dict(groups)


def _swap_records(view, only_unit_key=None):
    verdicts = view.get("verdicts") if isinstance(view.get("verdicts"), dict) else {}
    records = []
    for record in verdicts.values():
        if record.get("verdict") != "swap":
            continue
        key = f"swap:{record['item_id']}"
        if only_unit_key is not None and only_unit_key != key:
            continue
        records.append(record)
    return sorted(records, key=lambda record: (record.get("position") or 0, str(record.get("item_id"))))


def _swap_is_ordered(record, context):
    old_copy = _swap_old_copy(record, context.get("copies_by_id") or {})
    if old_copy is None and isinstance(context.get("all_copies_by_id"), dict):
        old_copy = _swap_old_copy(record, context["all_copies_by_id"])
    if old_copy is None:
        return False
    location = old_copy.get("location") if isinstance(old_copy.get("location"), dict) else {}
    return location.get("reason") == "ordered"


def _reserve_other_tasks(world_state, tasks, ticked_ids=None):
    ticked_ids = {str(key) for key in (ticked_ids or ())}

    def reserve(binder_id, page, slot, *, section, shape, unit_key, placement_id, card_id):
        try:
            binder_id, page, slot = int(binder_id), int(page), int(slot)
        except (TypeError, ValueError):
            return
        exists = any(
            int(placement.get("binder_id")) == binder_id
            and int(placement.get("page")) == page
            and int(placement.get("slot")) == slot
            for placement in world_state.get("placements", [])
        )
        if exists:
            return
        _add_placement(
            world_state,
            binder_id=binder_id, page=page, slot=slot,
            card_id=card_id,
            section=section,
            shape=max(1, int(shape or 1)),
            unit_key_value=unit_key, member_key=None,
            name="Reserved", lang="en",
            placement_id=placement_id,
        )

    for task in tasks:
        task_id = str(task.get("id"))
        to = task.get("to") or {}
        if to.get("kind") == "pocket":
            reserve(
                to.get("binder_id"), to.get("page"), to.get("slot"),
                section=task.get("section"), shape=task.get("shape"),
                unit_key=task.get("unit_key"),
                placement_id=f"planned-reserved:{task.get('id')}",
                card_id=f"__reserved__:{task.get('id')}",
            )
        unit = task.get("unit") if isinstance(task.get("unit"), dict) else None
        if unit is None or task_id in ticked_ids:
            continue
        for slot in unit.get("slots") or []:
            reserve(
                unit.get("binder_id"), unit.get("page"), slot,
                section=task.get("section"), shape=1,
                unit_key=task.get("unit_key"),
                placement_id=f"planned-reserved-unit:{task_id}:{slot}",
                card_id=f"__reserved-unit__:{task_id}:{slot}",
            )


def build_plan(db, user, setup, view, only_unit_key=None, existing_plan=None, extra_page_marks=None):
    context = _plan_context(db, user, setup, view, extra_page_marks=extra_page_marks)
    world_state = context["world_state"]
    tasks = []
    if only_unit_key is not None and existing_plan is not None:
        other_tasks = [
            task for task in existing_plan.get("tasks", [])
            if task.get("unit_key") != only_unit_key
        ]
        _reserve_other_tasks(
            world_state, other_tasks,
            ticked_ids=set((view.get("ticks") or {}).keys()),
        )
        units = _unit_record_groups(view, only_unit_key=only_unit_key)
        swap_records = _swap_records(view, only_unit_key=only_unit_key)
        if only_unit_key.startswith("swap:") and not swap_records:
            item_id = only_unit_key.split(":", 1)[1]
            for record in (view.get("verdicts") or {}).values():
                if str(record.get("item_id")) == str(item_id) and record.get("verdict") == "swap":
                    swap_records = [record]
                    break
    else:
        units = _unit_record_groups(view)
        swap_records = _swap_records(view)

    ordered_units = sorted(
        units.items(),
        key=lambda pair: (
            min(record.get("position") or 0 for record in pair[1]),
            pair[0],
        ),
    )
    for unit_key_value, records in ordered_units:
        records = sorted(records, key=lambda record: (record.get("position") or 0, str(record.get("item_id"))))
        tasks.extend(_unit_tasks(records, unit_key_value, context, world_state))

    built_unit_keys = {str(key) for key in units}
    folded_swaps = context.get("folded_swaps") or {}
    swap_records = sorted(swap_records, key=lambda record: (record.get("position") or 0, str(record.get("item_id"))))
    for record in swap_records:
        folded = folded_swaps.get(str(record.get("item_id")))
        if folded is not None and str(folded.get("unit_key")) in built_unit_keys:
            continue
        if not _swap_is_ordered(record, context):
            pocket = _wanted_assignment(record, context, world_state)
            if pocket is not None:
                tasks.append(_create_wanted_task(
                    record, pocket, context, world_state,
                ))
                continue
        key = only_unit_key if (only_unit_key and only_unit_key.startswith("swap:")) else None
        tasks.extend(_swap_task(record, context, world_state, unit_key_override=key))

    handled_items = {
        str(task.get("item_id")) for task in tasks
        if isinstance(task, dict) and task.get("item_id") is not None
    }
    staying_records = []
    for record in (view.get("verdicts") or {}).values():
        if not isinstance(record, dict) or record.get("item_id") is None:
            continue
        if str(record.get("item_id")) in handled_items:
            continue
        if record.get("question"):
            continue
        if record.get("verdict") not in {"same", "keep", "stay"}:
            continue
        staying_records.append(record)
    tasks.extend(_wanted_tasks_for_records(staying_records, context, world_state))

    planned_tasks = _finalize_plan_tasks(tasks)
    planned_wishes_for_tasks(db, user.id, planned_tasks, rules_of(setup))
    return {
        "v": 1,
        "frozen_at": datetime.datetime.utcnow().isoformat(),
        "holdBinderId": setup.get("holdBinderId"),
        "boxBinderId": setup.get("boxBinderId"),
        "tasks": planned_tasks,
    }


def ordered_upgrade_item_ids(db, user, setup, view, item_ids):
    """Items among item_ids whose keep_both answer upgrades an ordered pocket.

    Runs the real planner on a hypothetical copy of the view with those items
    answering keep_both, so the question wording follows the same rule that
    creates the swap task.
    """
    wanted = {str(item_id) for item_id in item_ids or ()}
    if not wanted:
        return set()
    verdicts = view.get("verdicts") if isinstance(view.get("verdicts"), dict) else {}
    hypothetical = copy.deepcopy(verdicts)
    has_record = False
    for item_id in wanted:
        record = hypothetical.get(item_id)
        if not isinstance(record, dict):
            continue
        has_record = True
        if record.get("verdict") != "keep_both":
            record["verdict"] = "keep_both"
    if not has_record:
        return set()
    dry_view = {
        "verdicts": hypothetical,
        "choices": copy.deepcopy(view.get("choices") or {}),
        "ticks": copy.deepcopy(view.get("ticks") or {}),
        "plan": copy.deepcopy(view.get("plan")),
    }
    dry_plan = build_plan(db, user, setup, dry_view)
    result = set()
    for task in dry_plan.get("tasks") or []:
        if not isinstance(task, dict):
            continue
        item_id = str(task.get("item_id"))
        if item_id not in wanted or task.get("kind") != "swap":
            continue
        ordered = task.get("ordered") if isinstance(task.get("ordered"), dict) else {}
        if ordered.get("upgrade") is True:
            result.add(item_id)
    return result


def replan_unit(db, user, setup, view, plan, unit_key):
    tasks = plan.get("tasks") if isinstance(plan.get("tasks"), list) else []
    if not any(task.get("unit_key") == unit_key for task in tasks):
        _plan_error("sort_unknown_unit", "That unit is not part of the frozen sort plan.")
    context = _plan_context(db, user, setup, view)
    world_state = context["world_state"]
    other_tasks = [task for task in tasks if task.get("unit_key") != unit_key]
    old_unit_tasks = [task for task in tasks if task.get("unit_key") == unit_key]
    old_move_copies = {
        str(_task_copy_id(task)) for task in old_unit_tasks
        if task.get("kind") == "move" and _task_copy_id(task)
    }
    reserve_tasks = [
        task for task in other_tasks
        if not (task.get("kind") == "swap" and str(_task_copy_id(task)) in old_move_copies)
    ]
    _reserve_other_tasks(
        world_state, reserve_tasks,
        ticked_ids=set((view.get("ticks") or {}).keys()),
    )
    new_tasks = []
    if str(unit_key).startswith("wanted:"):
        item_id = str(unit_key).split(":", 1)[1]
        record = next(
            (
                entry for entry in (view.get("verdicts") or {}).values()
                if isinstance(entry, dict) and str(entry.get("item_id")) == item_id
            ),
            None,
        )
        if record is not None and not record.get("question"):
            pocket = _wanted_assignment(record, context, world_state)
            if pocket is not None:
                new_tasks.append(_create_wanted_task(
                    record, pocket, context, world_state,
                ))
    elif str(unit_key).startswith("swap:"):
        item_id = str(unit_key).split(":", 1)[1]
        record = next(
            (
                entry for entry in (view.get("verdicts") or {}).values()
                if str(entry.get("item_id")) == item_id
            ),
            None,
        )
        if record is not None:
            wanted_task = None
            if not _swap_is_ordered(record, context):
                pocket = _wanted_assignment(record, context, world_state)
                if pocket is not None:
                    wanted_task = _create_wanted_task(
                        record, pocket, context, world_state,
                    )
            if wanted_task is not None:
                new_tasks.append(wanted_task)
            else:
                new_tasks.extend(_swap_task(record, context, world_state, unit_key_override=unit_key))
    else:
        records = _unit_record_groups(view, only_unit_key=unit_key).get(unit_key) or []
        if records:
            records = sorted(records, key=lambda record: (record.get("position") or 0, str(record.get("item_id"))))
            new_tasks.extend(_unit_tasks(records, unit_key, context, world_state))
    new_move_copies = {
        str(_task_copy_id(task)) for task in new_tasks
        if task.get("kind") == "move" and _task_copy_id(task)
    }
    new_moves_by_copy = {
        str(_task_copy_id(task)): task for task in new_tasks
        if task.get("kind") == "move" and _task_copy_id(task)
    }
    new_task_ids = {str(task.get("id")) for task in new_tasks}
    linked_copy_ids = old_move_copies | new_move_copies
    final_other = []
    for task in other_tasks:
        if str(task.get("id")) in new_task_ids:
            continue
        if task.get("kind") != "swap" or str(_task_copy_id(task)) not in linked_copy_ids:
            final_other.append(task)
            continue
        move = new_moves_by_copy.get(str(_task_copy_id(task)))
        if move is not None:
            updated_swap = copy.deepcopy(task)
            destination = copy.deepcopy(move.get("to") or {})
            updated_swap["from"] = copy.deepcopy(destination)
            updated_swap["to"] = copy.deepcopy(destination)
            if isinstance(updated_swap.get("copy"), dict):
                updated_swap["copy"]["location"] = copy.deepcopy(destination)
            final_other.append(updated_swap)
            continue
        record = next(
            (
                entry for entry in (view.get("verdicts") or {}).values()
                if str(entry.get("item_id")) == str(task.get("item_id"))
            ),
            None,
        )
        if record is not None:
            rebuilt = _swap_task(record, context, world_state, unit_key_override=task.get("unit_key"))
            final_other.extend(rebuilt)
        else:
            final_other.append(task)
    updated_plan = copy.deepcopy(plan)
    updated_plan["tasks"] = _finalize_plan_tasks(final_other + new_tasks)
    updated_plan["updated_at"] = datetime.datetime.utcnow().isoformat()
    return updated_plan


def rebuild_plan_after_answers(db, user, setup, view, plan, ticks, changed_item_ids=None,
                               extra_page_marks=None):
    """Rebuild the plan after changing answers, keeping ticked units exact.

    Ticked tasks and every task in a unit that has a ticked task are kept as
    they were; the remaining records are planned again against the live world
    (which already contains the ticked moves). Changed cards that would touch a
    ticked unit, copy or place are refused with a reason.
    """
    old_tasks = [
        copy.deepcopy(task) for task in (plan.get("tasks") or [])
        if isinstance(task, dict)
    ]
    ticked_ids = {str(key) for key in (ticks or {})}
    ticked_tasks = [task for task in old_tasks if str(task.get("id")) in ticked_ids]
    protected_units = {
        str(task.get("unit_key")) for task in ticked_tasks if task.get("unit_key")
    }
    protected_items = {
        int(task["item_id"]) for task in ticked_tasks
        if task.get("item_id") is not None
    }
    kept_tasks = [
        task for task in old_tasks
        if str(task.get("id")) in ticked_ids
        or (task.get("unit_key") and str(task.get("unit_key")) in protected_units)
    ]
    # A frozen plan made before family swaps were folded keeps its linked swap
    # task next to a kept family move of the same old copy.
    kept_task_ids = {str(task.get("id")) for task in kept_tasks}
    kept_move_copies = {
        str(_task_copy_id(task)) for task in kept_tasks
        if task.get("kind") == "move" and _task_copy_id(task)
    }
    if kept_move_copies:
        for task in old_tasks:
            if str(task.get("id")) in kept_task_ids or task.get("kind") != "swap":
                continue
            copy_id = _task_copy_id(task)
            if copy_id and str(copy_id) in kept_move_copies:
                kept_tasks.append(task)
                kept_task_ids.add(str(task.get("id")))

    plan_view = copy.deepcopy(view)
    verdicts = plan_view.get("verdicts")
    if isinstance(verdicts, dict):
        for key in list(verdicts):
            record = verdicts[key]
            if not isinstance(record, dict):
                continue
            unit_key = str(record.get("unit_key") or "")
            item_id = record.get("item_id")
            if (unit_key and unit_key in protected_units) or (
                item_id is not None and int(item_id) in protected_items
            ):
                verdicts.pop(key, None)

    context = _plan_context(db, user, setup, plan_view, extra_page_marks=extra_page_marks)
    world_state = context["world_state"]
    # Reserve every kept task, including a family unit's unoccupied slots
    # around a card already ticked, so the rest of the plan stays put.
    _reserve_other_tasks(world_state, kept_tasks)

    new_tasks = []
    units = _unit_record_groups(plan_view)
    ordered_units = sorted(
        units.items(),
        key=lambda pair: (
            min(record.get("position") or 0 for record in pair[1]),
            pair[0],
        ),
    )
    for unit_key_value, records in ordered_units:
        records = sorted(
            records,
            key=lambda record: (record.get("position") or 0, str(record.get("item_id"))),
        )
        new_tasks.extend(_unit_tasks(records, unit_key_value, context, world_state))
    folded_swaps = context.get("folded_swaps") or {}
    swap_records = sorted(
        _swap_records(plan_view),
        key=lambda record: (record.get("position") or 0, str(record.get("item_id"))),
    )
    for record in swap_records:
        folded = folded_swaps.get(str(record.get("item_id")))
        if folded is not None and str(folded.get("unit_key")) in {str(key) for key in units}:
            continue
        if not _swap_is_ordered(record, context):
            pocket = _wanted_assignment(record, context, world_state)
            if pocket is not None:
                new_tasks.append(_create_wanted_task(
                    record, pocket, context, world_state,
                ))
                continue
        new_tasks.extend(_swap_task(record, context, world_state))

    handled_items = {
        str(task.get("item_id"))
        for task in (kept_tasks + new_tasks)
        if isinstance(task, dict) and task.get("item_id") is not None
    }
    staying_records = []
    for record in (plan_view.get("verdicts") or {}).values():
        if not isinstance(record, dict) or record.get("item_id") is None:
            continue
        if str(record.get("item_id")) in handled_items:
            continue
        if record.get("question"):
            continue
        if record.get("verdict") not in {"same", "keep", "stay"}:
            continue
        staying_records.append(record)
    new_tasks.extend(_wanted_tasks_for_records(staying_records, context, world_state))

    new_tasks = order_plan_tasks(new_tasks)
    planned_wishes_for_tasks(db, user.id, new_tasks, rules_of(setup))

    if changed_item_ids:
        changed = {int(value) for value in changed_item_ids}
        changed_units = set()
        for record in (view.get("verdicts") or {}).values():
            if not isinstance(record, dict) or record.get("item_id") is None:
                continue
            if int(record.get("item_id")) in changed and record.get("unit_key"):
                changed_units.add(str(record.get("unit_key")))
        ticked_copies = {
            str(task.get("copy", {}).get("copy_id"))
            for task in ticked_tasks
            if isinstance(task.get("copy"), dict) and task["copy"].get("copy_id")
        }
        ticked_locations = set()
        for task in ticked_tasks:
            for side in ("from", "to"):
                key = _location_key(task.get(side))
                if key:
                    ticked_locations.add(key)
        for task in new_tasks:
            item_id = task.get("item_id")
            unit_key = str(task.get("unit_key") or "")
            if not (
                (item_id is not None and int(item_id) in changed)
                or unit_key in changed_units
            ):
                continue
            copy_id = None
            if isinstance(task.get("copy"), dict):
                copy_id = task["copy"].get("copy_id")
            if copy_id and str(copy_id) in ticked_copies:
                _plan_error(
                    "sort_answer_blocked",
                    "That change would move a copy already moved by a ticked card. Untick it first.",
                )
            to_key = _location_key(task.get("to"))
            if to_key and to_key in ticked_locations:
                _plan_error(
                    "sort_answer_blocked",
                    "That change needs a place already used by a ticked card. Untick it first.",
                )

    updated_plan = copy.deepcopy(plan)
    updated_plan["tasks"] = _finalize_plan_tasks(kept_tasks + new_tasks)
    updated_plan["updated_at"] = datetime.datetime.utcnow().isoformat()
    return updated_plan


def _location_key(location):
    """A single pocket place; the box and starting binder hold many cards."""
    if not isinstance(location, dict) or location.get("kind") != "pocket":
        return None
    try:
        return (
            "pocket", int(location.get("binder_id")),
            int(location.get("page")), int(location.get("slot")),
        )
    except (TypeError, ValueError):
        return None


def _location_matches(live, expected):
    if not isinstance(live, dict) or not isinstance(expected, dict):
        return False
    for key in ("kind", "binder_id", "page", "slot", "placement_id", "binder_card_id"):
        live_value = live.get(key)
        expected_value = expected.get(key)
        if expected_value is None and live_value is None:
            continue
        if key in {"binder_id", "page", "slot"} and expected_value is not None and live_value is not None:
            try:
                if int(live_value) != int(expected_value):
                    return False
                continue
            except (TypeError, ValueError):
                return False
        if key == "kind":
            if str(live_value or "") != str(expected_value or ""):
                return False
            continue
        if expected_value is not None and str(live_value) != str(expected_value):
            return False
    return True


def annotate_plan(db, user, setup, plan, job_id=None, ticks=None):
    """Return the frozen plan with a live `changed` flag on each task."""
    if not isinstance(plan, dict):
        return plan
    annotated = copy.deepcopy(plan)
    tasks = annotated.get("tasks")
    if not isinstance(tasks, list):
        return annotated
    rules = rules_of(setup)
    world = load_binder_world(
        db, user.id,
        box_binder_id=setup.get("boxBinderId"),
        hold_binder_id=setup.get("holdBinderId"),
        rules=rules,
    )
    binders_by_id = {int(binder["id"]): binder for binder in world.get("binders", [])}
    marks_by_binder = {}
    for binder in world.get("binders", []):
        marks_by_binder[int(binder["id"])] = {
            int(page) for page in (binder.get("pages") or {})
            if binder.get("pages", {}).get(page) is not None
        }
    placements_by_slot = {}
    for placement in world.get("placements", []):
        try:
            placements_by_slot[(
                int(placement["binder_id"]), int(placement["page"]), int(placement["slot"]),
            )] = placement
        except (KeyError, TypeError, ValueError):
            continue
    copies = without_job_scanned_copies(load_owned_copies(
        db, user.id,
        start_binder_id=setup.get("holdBinderId"),
        box_binder_id=setup.get("boxBinderId"),
    ), {"ticks": ticks or {}, "plan": plan}, setup)
    copies_by_id = {copy_item["copy_id"]: copy_item for copy_item in copies}
    items_by_id = {}
    if job_id is not None:
        items = db.query(ScanJobItem).filter(ScanJobItem.job_id == job_id).all()
        items_by_id = {item.id: item for item in items}
    wish_binder_ids = sorted({
        int((task.get("to") or {}).get("binder_id"))
        for task in tasks
        if isinstance(task.get("to"), dict) and (task.get("to") or {}).get("binder_id") is not None
    })
    wishes_by_slot = {}
    if wish_binder_ids:
        for wish in db.query(BinderWish).filter(BinderWish.binder_id.in_(wish_binder_ids)).all():
            wishes_by_slot[(int(wish.binder_id), int(wish.page), int(wish.slot))] = wish
    freeing_slots = set()
    exact_swap_slots = set()
    move_destinations_by_copy = defaultdict(set)
    for task in tasks:
        if task.get("kind") == "move":
            source = task.get("from") or {}
            if source.get("kind") == "pocket":
                try:
                    freeing_slots.add((
                        int(source["binder_id"]), int(source["page"]), int(source["slot"]),
                    ))
                except (KeyError, TypeError, ValueError):
                    pass
            copy_id = _task_copy_id(task)
            destination_key = _pocket_key(task.get("to"))
            if copy_id and destination_key is not None:
                move_destinations_by_copy[str(copy_id)].add(destination_key)
        if task.get("kind") == "swap":
            source = task.get("from") or {}
            to = task.get("to") or {}
            if source.get("kind") == "pocket":
                try:
                    freeing_slots.add((
                        int(source["binder_id"]), int(source["page"]), int(source["slot"]),
                    ))
                except (KeyError, TypeError, ValueError):
                    pass
            if source.get("kind") == "pocket" and to.get("kind") == "pocket":
                try:
                    if (
                        int(source["binder_id"]) == int(to["binder_id"])
                        and int(source["page"]) == int(to["page"])
                        and int(source["slot"]) == int(to["slot"])
                    ):
                        exact_swap_slots.add((
                            int(to["binder_id"]), int(to["page"]), int(to["slot"]),
                        ))
                except (KeyError, TypeError, ValueError):
                    pass

    for task in tasks:
        changed = False
        reason = None
        item_id = task.get("item_id")
        if item_id is not None and job_id is not None:
            item = items_by_id.get(item_id)
            if item is None or not item.resolved:
                changed = True
                reason = reason or "card"
        copy_snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else None
        if task.get("kind") in {"move", "swap"} and copy_snapshot is not None:
            live_copy = copies_by_id.get(copy_snapshot.get("copy_id"))
            if live_copy is None or not _location_matches(live_copy.get("location"), task.get("from")):
                pending_destinations = move_destinations_by_copy.get(str(copy_snapshot.get("copy_id")), set())
                pending_match = (
                    task.get("kind") == "swap"
                    and _pocket_key(task.get("from")) in pending_destinations
                )
                if not pending_match:
                    changed = True
                    reason = reason or "card"
        card_snapshot = task.get("card") if isinstance(task.get("card"), dict) else None
        if (
            task.get("kind") == "swap"
            and task.get("item_id") is None
            and card_snapshot is not None
            and card_snapshot.get("copy_id")
        ):
            live_new = copies_by_id.get(str(card_snapshot.get("copy_id")))
            if live_new is None or not _location_matches(
                live_new.get("location"), card_snapshot.get("location") or {},
            ):
                changed = True
                reason = reason or "card"
        to = task.get("to") or {}
        to_kind = to.get("kind")
        if to_kind == "pocket":
            try:
                binder_id = int(to["binder_id"])
                page = int(to["page"])
                slot = int(to["slot"])
            except (KeyError, TypeError, ValueError):
                changed = True
                reason = reason or "pocket"
                binder_id = page = slot = None
            if binder_id is not None:
                binder = binders_by_id.get(binder_id)
                if (
                    binder is None
                    or not (binder.get("layout"))
                    or int(binder["layout"].get("page_count", 0)) < page
                ):
                    changed = True
                    reason = reason or "pocket"
                else:
                    occupant = placements_by_slot.get((binder_id, page, slot))
                    slot_key = (binder_id, page, slot)
                    swap_copy_id = str(copy_snapshot.get("copy_id")) if copy_snapshot else None
                    pending_move_here = bool(
                        task.get("kind") == "swap"
                        and swap_copy_id
                        and slot_key in move_destinations_by_copy.get(swap_copy_id, set())
                    )
                    swap_in_place = task.get("kind") == "swap" and (
                        slot_key in exact_swap_slots or pending_move_here
                    )
                    if (
                        task.get("section") is not None
                        and not task.get("wanted")
                        and page not in marks_by_binder.get(binder_id, set())
                        and not swap_in_place
                    ):
                        changed = True
                        reason = reason or "pocket"
                    elif task.get("kind") == "swap" and slot_key in exact_swap_slots:
                        expected = task.get("from") or {}
                        occupant_matches = bool(
                            occupant is not None
                            and copy_snapshot is not None
                            and str(occupant.get("card_id")) == str(copy_snapshot.get("card_id"))
                            and (
                                expected.get("placement_id") is None
                                or str(occupant.get("placement_id")) == str(expected.get("placement_id"))
                            )
                            and (
                                expected.get("binder_card_id") is None
                                or str(occupant.get("binder_card_id")) == str(expected.get("binder_card_id"))
                            )
                        )
                        moved_here = pending_move_here and (occupant is None or slot_key in freeing_slots)
                        if not (occupant_matches or moved_here):
                            changed = True
                            reason = reason or "pocket"
                    elif occupant is not None and slot_key not in freeing_slots:
                        if not pending_move_here:
                            changed = True
                            reason = reason or "pocket"
                wish = wishes_by_slot.get((binder_id, page, slot)) if binder is not None else None
                if task.get("wanted"):
                    if wish is None or not wish_matches_task_card(db, wish, task, rules):
                        changed = True
                        reason = reason or "wish"
                elif wish is not None and not wish_matches_task_member(
                    db, wish, task, slot=slot, rules=rules,
                ):
                    changed = True
                    reason = reason or "wish"
        elif to_kind == "box":
            box_id = to.get("binder_id")
            binder = binders_by_id.get(int(box_id)) if box_id is not None else None
            if binder is None or binder.get("protected") or not _layout_or_collection_box(db, user, box_id):
                changed = True
                reason = reason or "pocket"
        elif to_kind == "hold":
            hold_id = to.get("binder_id")
            binder = binders_by_id.get(int(hold_id)) if hold_id is not None else None
            if binder is None:
                changed = True
                reason = reason or "pocket"
        elif to_kind == "not_placed":
            binder = binders_by_id.get(int(to.get("binder_id"))) if to.get("binder_id") is not None else None
            if binder is None:
                changed = True
                reason = reason or "pocket"
        task["changed"] = changed
        task["changed_reason"] = reason
    for task in tasks:
        if "planned_wishes" not in task:
            task["planned_wishes"] = task_wish_payloads(db, user.id, task, rules)
    return annotated


def _layout_or_collection_box(db, user, binder_id):
    binder = (
        db.query(Binder)
        .filter(Binder.id == int(binder_id), Binder.user_id == user.id)
        .first()
    )
    if binder is None:
        return False
    return (binder.binder_type or "collection") == "collection" and not bool(binder.sort_protected)
