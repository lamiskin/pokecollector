"""Organise my cards: plan moves from chosen binders into their cookie sections.

Preview is read-only. Starting saves the frozen task list in one UserSetting
row; each tick is one transaction applied by the shared sort tick code and can
be undone. The planner reuses the sort planner's unit task builder; no copy is
ever deleted and no quantity changes.
"""
from __future__ import annotations

import copy
import json
from collections import defaultdict

from fastapi import HTTPException
from sqlalchemy import or_

from models import Binder, BinderCard, BinderWish, Card, UserSetting
from services.binder_allocations import stored_binder_quantity
from services.binder_places import (
    ORDERED_MARK,
    load_binder_world,
    ordered_card_target,
    pocket_groups,
    pockets_for_line,
    unit_key,
)
from services.card_match import same_name_key
from services.card_sections import (
    SECTIONS,
    CardPlacementFacts,
    card_facts,
    evolution_lines_by_id,
    family_pokemon_keys,
    is_fossil_facts,
    is_fossil_line,
    plain_species_name,
    resolve_fossil_members,
)
from services.family_sections import family_sections
from services.sort_compare import better_new_copy, compare_new_to_owned
from services.sort_copies import facts_for_copies, load_owned_copies, special_pages
from services.sort_moves import planned_wishes_for_tasks, task_wish_payloads
from services.sort_plan import (
    _copy_snapshot, _create_wanted_task, _plan_context, _unit_tasks,
    _wanted_assignment, annotate_plan,
)
from services.sort_rules import (
    TYPE_SECTIONS,
    effective_mark,
    pool,
    rules_from_state,
    rules_of,
    rules_to_state,
)
from services.sort_state import new_sort_state, normalize_sort_state

SORT_ORGANISE_STATE_KEY = "sort_organise_state"
LEFT_REASON_ORDER = (
    "full", "ordered", "blocked", "better", "unknown", "colour", "no_pages", "not_chosen",
)
_TYPE_SECTIONS = frozenset(TYPE_SECTIONS)


def _dedupe(values):
    seen = set()
    result = []
    for value in values:
        if value in seen:
            continue
        seen.add(value)
        result.append(value)
    return result


def _payload(request) -> dict:
    """Normalise a request model or mapping into plain request values."""
    if hasattr(request, "model_dump"):
        data = request.model_dump()
    elif isinstance(request, dict):
        data = dict(request)
    else:
        data = {
            "binder_ids": getattr(request, "binder_ids", []),
            "sections": getattr(request, "sections", []),
            "special_copy_ids": getattr(request, "special_copy_ids", []),
            "answers": getattr(request, "answers", {}),
            "ordered_swaps": getattr(request, "ordered_swaps", {}),
            "add_wishes": getattr(request, "add_wishes", True),
        }
    raw_binder_ids = data.get("binder_ids") or []
    raw_sections = data.get("sections") or []
    raw_copy_ids = data.get("special_copy_ids") or []
    raw_answers = data.get("answers") or {}
    raw_ordered_swaps = data.get("ordered_swaps") or {}
    ordered_swaps = {}
    if isinstance(raw_ordered_swaps, dict):
        for key, value in raw_ordered_swaps.items():
            if not isinstance(key, str) or not isinstance(value, str):
                continue
            if value in {"swap", "keep"}:
                ordered_swaps[key] = value
    add_wishes = data.get("add_wishes", True)
    if not isinstance(add_wishes, bool):
        add_wishes = True
    return {
        "binder_ids": _dedupe(int(value) for value in raw_binder_ids),
        "sections": _dedupe(str(value) for value in raw_sections),
        "special_copy_ids": _dedupe(str(value) for value in raw_copy_ids),
        "answers": {str(key): str(value) for key, value in raw_answers.items()},
        "ordered_swaps": ordered_swaps,
        "add_wishes": add_wishes,
    }


def _collection_binders(db, user_id: int) -> list[Binder]:
    return (
        db.query(Binder)
        .filter(
            Binder.user_id == user_id,
            or_(Binder.binder_type == "collection", Binder.binder_type.is_(None)),
        )
        .order_by(Binder.id)
        .all()
    )


def _sections_from_binders(binders, rules) -> set[str]:
    sections = set()
    for binder in binders:
        if not (binder.layout_pages and binder.layout_rows and binder.layout_columns):
            continue
        marks = binder.page_sections if isinstance(binder.page_sections, dict) else {}
        page_count = int(binder.layout_pages)
        for raw_page, mark in marks.items():
            if mark is None:
                continue
            try:
                page = int(raw_page)
            except (TypeError, ValueError):
                continue
            if not 1 <= page <= page_count:
                continue
            effective = effective_mark(mark, rules)
            if effective and effective != ORDERED_MARK:
                sections.add(str(effective))
    return sections


def organise_source_binders(db, user, setup: dict) -> list[dict]:
    """Unprotected collection binders that are not the starting binder or box."""
    binders = _collection_binders(db, user.id)
    hold_id = setup.get("holdBinderId")
    box_id = setup.get("boxBinderId")
    allowed = []
    for binder in binders:
        if bool(binder.sort_protected):
            continue
        if hold_id is not None and int(binder.id) == int(hold_id):
            continue
        if box_id is not None and int(binder.id) == int(box_id):
            continue
        allowed.append(binder)
    counts = defaultdict(int)
    ids = [binder.id for binder in allowed]
    if ids:
        for binder_id, required_quantity in (
            db.query(BinderCard.binder_id, BinderCard.required_quantity)
            .filter(
                BinderCard.binder_id.in_(ids),
                BinderCard.collection_item_id.isnot(None),
            )
            .all()
        ):
            counts[int(binder_id)] += stored_binder_quantity(required_quantity)
    return [
        {
            "id": binder.id,
            "name": binder.name,
            "color": binder.color,
            "cards": counts.get(int(binder.id), 0),
        }
        for binder in allowed
    ]


def organise_sections(db, user, rules) -> list[dict]:
    """Sections that have at least one reserved page, with their page count."""
    counts = defaultdict(set)
    for binder in _collection_binders(db, user.id):
        if not (binder.layout_pages and binder.layout_rows and binder.layout_columns):
            continue
        marks = binder.page_sections if isinstance(binder.page_sections, dict) else {}
        page_count = int(binder.layout_pages)
        for raw_page, mark in marks.items():
            if mark is None:
                continue
            try:
                page = int(raw_page)
            except (TypeError, ValueError):
                continue
            if not 1 <= page <= page_count:
                continue
            effective = effective_mark(mark, rules)
            if effective and effective != ORDERED_MARK:
                counts[str(effective)].add((int(binder.id), page))
    order = list(SECTIONS) + sorted(section for section in counts if section not in SECTIONS)
    return [
        {"section": section, "pages": len(counts[section])}
        for section in order
        if counts.get(section)
    ]


def validate_organise_request(db, user, setup: dict, request) -> dict:
    """Check the request and return its normalised values; preview writes nothing."""
    payload = _payload(request)
    binder_ids = payload["binder_ids"]
    if not binder_ids:
        raise HTTPException(status_code=422, detail="Choose at least one binder.")
    sections = payload["sections"]
    if not sections:
        raise HTTPException(status_code=422, detail="Choose at least one section.")
    binders_by_id = {}
    if binder_ids:
        for binder in db.query(Binder).filter(Binder.id.in_(binder_ids)).all():
            binders_by_id[int(binder.id)] = binder
    for binder_id in binder_ids:
        binder = binders_by_id.get(int(binder_id))
        if binder is None:
            raise HTTPException(status_code=422, detail="Choose a binder that exists.")
        if binder.user_id != user.id:
            raise HTTPException(status_code=404, detail="Binder not found")
    hold_id = setup.get("holdBinderId")
    box_id = setup.get("boxBinderId")
    for binder_id in binder_ids:
        binder = binders_by_id[int(binder_id)]
        if (binder.binder_type or "collection") != "collection":
            raise HTTPException(status_code=422, detail="That binder cannot be a source binder.")
        if bool(binder.sort_protected):
            raise HTTPException(status_code=422, detail="Protected binders cannot be a source binder.")
        if hold_id is not None and int(binder_id) == int(hold_id):
            raise HTTPException(status_code=422, detail="The starting binder cannot be a source binder.")
        if box_id is not None and int(binder_id) == int(box_id):
            raise HTTPException(status_code=422, detail="The Singles box cannot be a source binder.")
    rules = rules_of(setup)
    sections_with_pages = _sections_from_binders(_collection_binders(db, user.id), rules)
    for section in sections:
        if section not in sections_with_pages:
            raise HTTPException(status_code=422, detail="That section has no reserved pages.")
    for key, value in payload["answers"].items():
        if value not in _TYPE_SECTIONS:
            raise HTTPException(status_code=422, detail="Choose a colour section for the family.")
        if ":" not in key:
            raise HTTPException(status_code=422, detail="Unknown family answer.")
    if payload["special_copy_ids"]:
        copies = load_owned_copies(
            db, user.id,
            start_binder_id=hold_id,
            box_binder_id=box_id,
        )
        known = {copy["copy_id"] for copy in copies}
        for copy_id in payload["special_copy_ids"]:
            if copy_id not in known:
                raise HTTPException(status_code=422, detail="Unknown copy.")
    return payload


def state_row(db, user_id: int, *, populate: bool = False) -> UserSetting | None:
    query = db.query(UserSetting).filter(
        UserSetting.user_id == user_id,
        UserSetting.key == SORT_ORGANISE_STATE_KEY,
    )
    if populate:
        query = query.populate_existing()
    return query.first()


def parse_state_row(row: UserSetting | None) -> dict | None:
    if row is None:
        return None
    try:
        raw = json.loads(row.value)
    except (TypeError, ValueError):
        return None
    return normalize_sort_state(raw)


def store_state_row(db, user_id: int, row: UserSetting | None, state: dict) -> None:
    value = json.dumps(state, separators=(",", ":"))
    if row is None:
        db.add(UserSetting(user_id=user_id, key=SORT_ORGANISE_STATE_KEY, value=value))
    else:
        row.value = value
    db.flush()


def state_setup(state: dict) -> dict:
    """The setup a frozen organise list ticks with: plan binders and its rules."""
    plan = state.get("plan") if isinstance(state.get("plan"), dict) else {}
    return {
        "holdBinderId": plan.get("holdBinderId"),
        "boxBinderId": plan.get("boxBinderId"),
        "rules": rules_from_state(state.get("rules")),
    }


def list_view(db, user, state: dict) -> dict:
    plan = state.get("plan") if isinstance(state.get("plan"), dict) else {"tasks": []}
    annotated = annotate_plan(db, user, state_setup(state), plan, job_id=None)
    tasks = (
        annotated.get("tasks")
        if isinstance(annotated, dict) and isinstance(annotated.get("tasks"), list)
        else []
    )
    ticked = {str(key) for key in (state.get("ticks") or {})}
    for task in tasks:
        if str(task.get("id")) in ticked:
            task["changed"] = False
            task["changed_reason"] = None
    return {
        "status": state.get("status"),
        "rev": state.get("rev"),
        "source": copy.deepcopy(state.get("source")),
        "tasks": tasks,
        "left": copy.deepcopy(
            state.get("left") if isinstance(state.get("left"), list) else []
        ),
        "ticks": [str(key) for key in (state.get("ticks") or {}).keys()],
    }


def tick_answer(db, user, state: dict) -> dict:
    """The small answer for POST /ticks: rev, ticked ids and changed tasks."""
    plan = state.get("plan") if isinstance(state.get("plan"), dict) else {"tasks": []}
    annotated = annotate_plan(db, user, state_setup(state), plan, job_id=None)
    tasks = (
        annotated.get("tasks")
        if isinstance(annotated, dict) and isinstance(annotated.get("tasks"), list)
        else []
    )
    ticked = {str(key) for key in (state.get("ticks") or {})}
    changed = {}
    for task in tasks:
        task_id = str(task.get("id"))
        if task_id in ticked:
            continue
        if task.get("changed"):
            changed[task_id] = task.get("changed_reason") or "changed"
    return {
        "rev": state.get("rev"),
        "ticks": [str(key) for key in (state.get("ticks") or {}).keys()],
        "changed": changed,
    }


# ── planning ────────────────────────────────────────────────────────────────


def _world_pages_by_binder(world: dict) -> dict[int, dict[int, str]]:
    result: dict[int, dict[int, str]] = {}
    for binder in world.get("binders", []) or []:
        try:
            binder_id = int(binder.get("id"))
        except (TypeError, ValueError):
            continue
        layout = binder.get("layout") if isinstance(binder.get("layout"), dict) else None
        page_count = None
        if isinstance(layout, dict):
            try:
                page_count = int(layout.get("page_count"))
            except (TypeError, ValueError):
                page_count = None
        pages = {}
        for raw_page, mark in (binder.get("pages") or {}).items():
            if mark is None:
                continue
            try:
                page = int(raw_page)
            except (TypeError, ValueError):
                continue
            if page_count is not None and not 1 <= page <= page_count:
                continue
            pages[page] = str(mark)
        result[binder_id] = pages
    return result


def _copy_at_ordered_pocket(copies, binder_id, page, slot):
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


def _ordered_offer_card(copy_item: dict, facts, cards_by_id: dict) -> dict:
    card = cards_by_id.get(str(copy_item.get("card_id")))
    card_section = getattr(facts, "section", None) if facts is not None else None
    return {
        "id": copy_item.get("card_id"),
        "card_id": copy_item.get("card_id"),
        "name": copy_item.get("name"),
        "lang": copy_item.get("lang") or "en",
        "member_key": getattr(facts, "member_key", None) if facts is not None else None,
        "dex": None,
        "dex_ids": getattr(card, "dex_ids", None),
        "section": card_section,
        "rarity": copy_item.get("rarity"),
        "variant": copy_item.get("variant"),
        "condition": copy_item.get("condition"),
    }


def _ordered_option_key(candidate: dict):
    copy_item = candidate["copy"]
    return (
        str(copy_item.get("card_id")),
        str(copy_item.get("variant") or "Normal"),
        str(copy_item.get("condition") or "NM"),
    )


def _ordered_candidate_options(candidates: list[dict]) -> list[dict]:
    """Distinguishable better copies for one ordered pocket; exact copies collapse."""
    ordered = sorted(candidates, key=lambda entry: _copy_order_key(entry["copy"]))
    options = []
    by_key = {}
    for candidate in ordered:
        key = _ordered_option_key(candidate)
        option = by_key.get(key)
        if option is None:
            option = {
                "key": key,
                "candidates": [],
                "representative": candidate,
            }
            by_key[key] = option
            options.append(option)
        option["candidates"].append(candidate)
    return options


def _ordered_recommended_option(options: list[dict]):
    """The single strictly better option across distinguishable choices."""
    if len(options) < 2:
        return None
    for option in options:
        fields = _compare_fields(option["representative"]["copy"])
        if all(
            other is option
            or compare_new_to_owned(fields, _compare_fields(other["representative"]["copy"])) == "swap"
            for other in options
        ):
            return option
    return None


def _resolve_ordered_offer_choice(offer_group: dict, ordered_swaps: dict):
    """Choice for one slot group from saved per-copy swap/keep values."""
    options = offer_group["options"]
    swap_options = []
    for option in options:
        if any(
            ordered_swaps.get(str(candidate["copy"]["copy_id"])) == "swap"
            for candidate in option["candidates"]
        ):
            swap_options.append(option)
    if swap_options:
        recommended = offer_group.get("recommended")
        chosen = recommended if recommended in swap_options else swap_options[0]
        return "swap", chosen
    keep = any(
        ordered_swaps.get(str(candidate["copy"]["copy_id"])) == "keep"
        for option in options
        for candidate in option["candidates"]
    )
    if keep:
        return "keep", None
    return None, None


def _pick_ordered_swap_offer(candidates: list[dict]) -> dict:
    options = _ordered_candidate_options(candidates)
    recommended = _ordered_recommended_option(options)
    if recommended is not None:
        return recommended["representative"]
    return options[0]["representative"]


def _copy_order_key(copy_item: dict):
    location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
    kind = location.get("kind")
    binder_id = location.get("binder_id")
    try:
        binder = int(binder_id) if binder_id is not None else 10**9
    except (TypeError, ValueError):
        binder = 10**9
    try:
        page = int(location.get("page")) if location.get("page") is not None else 10**9
    except (TypeError, ValueError):
        page = 10**9
    try:
        slot = int(location.get("slot")) if location.get("slot") is not None else 10**9
    except (TypeError, ValueError):
        slot = 10**9
    kind_rank = 0 if kind == "pocket" else 1
    return (binder, kind_rank, page, slot, str(copy_item.get("copy_id")))


def _comparison_identity(copy_item: dict, facts) -> tuple:
    lang = copy_item.get("lang")
    pool_value = pool(facts)
    section = getattr(facts, "section", None)
    if pool_value == "special-printing" or section == "supporters":
        return (lang, pool_value, str(copy_item.get("card_id")))
    return (lang, pool_value, same_name_key(copy_item.get("name")))


def _compare_fields(copy_item: dict) -> dict:
    return {
        "rarity": copy_item.get("rarity"),
        "variant": copy_item.get("variant"),
        "condition": copy_item.get("condition"),
    }


def _left_entry(copy_item: dict, reason: str) -> dict:
    return {
        "reason": reason,
        "copy_id": copy_item.get("copy_id"),
        "card_id": copy_item.get("card_id"),
        "name": copy_item.get("name"),
        "images_small": copy_item.get("images_small"),
        "images_large": copy_item.get("images_large"),
        "location": copy.deepcopy(copy_item.get("location") or {"kind": "none"}),
    }


def _fossil_family_slot_settled(binder, page, slot, facts) -> bool:
    line_id = getattr(facts, "line_id", None)
    if not line_id or not is_fossil_line(line_id):
        return True
    line = evolution_lines_by_id().get(str(line_id))
    if not isinstance(line, dict):
        return True
    selected = pockets_for_line(line)
    member_key = str(getattr(facts, "member_key", None) or "")
    if member_key in selected:
        index = selected.index(member_key)
    else:
        base = member_key.split(":", 1)[0]
        if base not in selected:
            return False
        index = selected.index(base)
    layout = binder.get("layout") if isinstance(binder, dict) else None
    if not isinstance(layout, dict):
        return True
    try:
        rows = int(layout.get("rows", 3))
        columns = int(layout.get("columns", 3))
    except (TypeError, ValueError):
        return True
    for group in pocket_groups(len(selected), columns, rows):
        if index < len(group) and int(group[index]) == int(slot):
            return True
    return False


def _lowest_dex(line_id, records) -> int:
    numbers = []
    line = evolution_lines_by_id().get(str(line_id)) if line_id is not None else None
    if isinstance(line, dict):
        for entry in line.get("members") or []:
            if not isinstance(entry, (list, tuple)) or not entry:
                continue
            base = str(entry[0]).split(":", 1)[0]
            if base.isdigit():
                numbers.append(int(base))
    if not numbers:
        for record in records:
            base = str(record.get("member_key") or "").split(":", 1)[0]
            if base.isdigit():
                numbers.append(int(base))
    return min(numbers) if numbers else 10**9


def _organise_task(
    copy_item: dict,
    *,
    unit_key_value: str,
    section,
    to: dict,
    shape,
    reason,
    member_key,
    unit=None,
    task_id: str | None = None,
    add_wishes: bool | None = None,
) -> dict:
    snapshot = _copy_snapshot(copy_item)
    task = {
        "id": task_id or f"organise:{copy_item.get('copy_id')}",
        "kind": "move",
        "unit_key": unit_key_value,
        "item_id": None,
        "card_id": copy_item.get("card_id"),
        "card": copy.deepcopy(snapshot),
        "copy": copy.deepcopy(snapshot),
        "from": copy.deepcopy(copy_item.get("location") or {"kind": "none"}),
        "to": copy.deepcopy(to),
        "section": section,
        "shape": int(shape or 1),
        "reason": reason,
        "member_key": member_key,
        "unit": copy.deepcopy(unit) if isinstance(unit, dict) else unit,
    }
    if isinstance(to, dict) and to.get("kind") == "pocket":
        task["make_wishes"] = bool(add_wishes)
    return task


def _pocket_key(location):
    if not isinstance(location, dict) or location.get("kind") != "pocket":
        return None
    try:
        return (int(location["binder_id"]), int(location["page"]), int(location["slot"]))
    except (KeyError, TypeError, ValueError):
        return None


def _from_sort_key(task: dict):
    location = task.get("from") if isinstance(task.get("from"), dict) else {}
    kind = location.get("kind")
    binder_id = location.get("binder_id")
    try:
        binder = int(binder_id) if binder_id is not None else 10**9
    except (TypeError, ValueError):
        binder = 10**9
    try:
        page = int(location.get("page")) if location.get("page") is not None else 10**9
    except (TypeError, ValueError):
        page = 10**9
    try:
        slot = int(location.get("slot")) if location.get("slot") is not None else 10**9
    except (TypeError, ValueError):
        slot = 10**9
    not_placed = 1 if kind in {"not_placed", "none"} else 0
    return (not_placed, binder, page, slot, str(task.get("id", "")))


def _preview_sections(
    db, world, binders_by_id, binders_meta, tasks, chosen_sections, pages_by_binder,
    *, user_id=None, rules=None,
) -> list[dict]:
    """The section grids: arriving, already there and wanted pockets."""
    chosen_set = set(chosen_sections)
    ordered_sections = [section for section in SECTIONS if section in chosen_set]
    ordered_sections.extend(section for section in chosen_sections if section not in SECTIONS)
    ordered_target_pages = {}
    wanted_pages = []
    wanted_section_names = []
    targets = {}
    sources = set()
    planned_wanted = {}
    for task in tasks:
        to = task.get("to") if isinstance(task.get("to"), dict) else {}
        if to.get("kind") == "pocket":
            try:
                key = (int(to["binder_id"]), int(to["page"]), int(to["slot"]))
            except (KeyError, TypeError, ValueError):
                key = None
            if key is not None:
                targets[key] = task
                page_mark = pages_by_binder.get(key[0], {}).get(key[1])
                if task.get("section") == ORDERED_MARK or page_mark == ORDERED_MARK:
                    ordered_target_pages.setdefault(key[0], set()).add(key[1])
                if task.get("wanted") is True:
                    section = task.get("section") or page_mark
                    wanted_pages.append((section, key[0], key[1]))
                    if section is not None and section not in chosen_sections \
                            and section not in wanted_section_names:
                        wanted_section_names.append(section)
            if user_id is not None:
                for wish in task_wish_payloads(db, int(user_id), task, rules):
                    try:
                        wish_key = (
                            int(wish["binder_id"]), int(wish["page"]), int(wish["slot"]),
                        )
                    except (KeyError, TypeError, ValueError):
                        continue
                    planned_wanted.setdefault(wish_key, wish)
        source = task.get("from") if isinstance(task.get("from"), dict) else {}
        if source.get("kind") == "pocket":
            key = _pocket_key(source)
            if key is not None:
                sources.add(key)
    page_entries = []
    page_keys = set()
    page_binder_ids = set()
    for section in ordered_sections:
        for binder_id in sorted(binders_by_id):
            binder = binders_by_id[binder_id]
            layout = binder.get("layout") if isinstance(binder.get("layout"), dict) else None
            if not layout:
                continue
            try:
                rows = int(layout.get("rows", 3))
                columns = int(layout.get("columns", 3))
            except (TypeError, ValueError):
                continue
            pages = pages_by_binder.get(binder_id, {})
            for page in sorted(page for page, mark in pages.items() if mark == section):
                page_entries.append((section, binder_id, page, rows, columns))
                page_keys.add((binder_id, page))
                page_binder_ids.add(binder_id)
    for binder_id in sorted(ordered_target_pages):
        binder = binders_by_id.get(binder_id)
        layout = binder.get("layout") if isinstance(binder, dict) and isinstance(binder.get("layout"), dict) else None
        if not layout:
            continue
        try:
            rows = int(layout.get("rows", 3))
            columns = int(layout.get("columns", 3))
        except (TypeError, ValueError):
            continue
        for page in sorted(ordered_target_pages[binder_id]):
            if (binder_id, page) in page_keys:
                continue
            page_entries.append((ORDERED_MARK, binder_id, page, rows, columns))
            page_keys.add((binder_id, page))
            page_binder_ids.add(binder_id)
    for section, binder_id, page in wanted_pages:
        if (binder_id, page) in page_keys:
            continue
        binder = binders_by_id.get(binder_id)
        layout = binder.get("layout") if isinstance(binder, dict) and isinstance(binder.get("layout"), dict) else None
        if not layout:
            continue
        try:
            rows = int(layout.get("rows", 3))
            columns = int(layout.get("columns", 3))
        except (TypeError, ValueError):
            continue
        page_entries.append((section, binder_id, page, rows, columns))
        page_keys.add((binder_id, page))
        page_binder_ids.add(binder_id)
    wishes_map = {}
    if page_binder_ids:
        for row in (
            db.query(
                BinderWish.binder_id, BinderWish.page, BinderWish.slot,
                BinderWish.card_id, BinderWish.dex_id,
            )
            .filter(BinderWish.binder_id.in_(sorted(page_binder_ids)))
            .all()
        ):
            try:
                key = (int(row[0]), int(row[1]), int(row[2]))
            except (TypeError, ValueError):
                continue
            if (key[0], key[1]) in page_keys:
                wishes_map[key] = row
    placements_by_page = defaultdict(dict)
    card_ids = set()
    for placement in world.get("placements", []) or []:
        try:
            b_id = int(placement["binder_id"])
            page = int(placement["page"])
            slot = int(placement["slot"])
        except (KeyError, TypeError, ValueError):
            continue
        if (b_id, page) not in page_keys:
            continue
        placements_by_page[(b_id, page)][slot] = placement
        if placement.get("card_id"):
            card_ids.add(str(placement["card_id"]))
    for row in wishes_map.values():
        if row[3]:
            card_ids.add(str(row[3]))
    for task in targets.values():
        if task.get("card_id"):
            card_ids.add(str(task["card_id"]))
    card_map = {}
    if card_ids:
        card_map = {
            str(card.id): card
            for card in db.query(Card).filter(Card.id.in_(sorted(card_ids))).all()
        }
    by_section_pages = defaultdict(list)
    for section, binder_id, page, rows, columns in page_entries:
        total = rows * columns
        slots = []
        page_placements = placements_by_page.get((binder_id, page), {})
        for slot in range(1, total + 1):
            key = (binder_id, page, slot)
            if key in targets:
                task = targets[key]
                card = task.get("card") if isinstance(task.get("card"), dict) else {}
                slots.append({
                    "slot": slot,
                    "card_id": task.get("card_id"),
                    "name": card.get("name"),
                    "images_small": card.get("images_small"),
                    "state": "new",
                })
                continue
            placement = page_placements.get(slot)
            if placement is not None and key not in sources:
                card = card_map.get(str(placement.get("card_id")))
                slots.append({
                    "slot": slot,
                    "card_id": placement.get("card_id"),
                    "name": card.name if card is not None else placement.get("name"),
                    "images_small": getattr(card, "images_small", None),
                    "state": "there",
                })
                continue
            wish = wishes_map.get(key)
            if wish is not None:
                card = card_map.get(str(wish[3])) if wish[3] is not None else None
                name = card.name if card is not None else None
                if name is None and wish[4] is not None:
                    name = plain_species_name(str(wish[4]), "en")
                slots.append({
                    "slot": slot,
                    "card_id": wish[3],
                    "name": name,
                    "images_small": getattr(card, "images_small", None),
                    "images_large": getattr(card, "images_large", None),
                    "state": "wanted",
                    "planned": False,
                })
                continue
            wanted = planned_wanted.get(key)
            if wanted is not None:
                slots.append({
                    "slot": slot,
                    "card_id": wanted.get("card_id"),
                    "name": wanted.get("name"),
                    "images_small": wanted.get("images_small"),
                    "images_large": wanted.get("images_large"),
                    "state": "wanted",
                    "planned": True,
                })
        meta = binders_meta.get(binder_id, {})
        by_section_pages[section].append({
            "binder_id": binder_id,
            "binder_name": meta.get("name") or "",
            "page": page,
            "rows": rows,
            "columns": columns,
            "slots": slots,
        })
    section_order = list(ordered_sections)
    for section in wanted_section_names:
        if section not in section_order:
            section_order.append(section)
    if ordered_target_pages and ORDERED_MARK not in section_order:
        section_order.append(ORDERED_MARK)
    payload = []
    for section in section_order:
        pages = by_section_pages.get(section, [])
        cards_count = sum(
            1
            for page in pages
            for slot in page["slots"]
            if slot["state"] in {"new", "there"}
        )
        payload.append({"section": section, "cards": cards_count, "pages": pages})
    return payload


def plan_organise(db, user, setup: dict, request) -> dict:
    """Build the read-only preview and the frozen task list it describes.

    Returns ``{"preview", "tasks", "source", "rules"}``. Nothing is written.
    """
    payload = _payload(request)
    rules = rules_of(setup)
    binder_ids = payload["binder_ids"]
    chosen_binders = set(binder_ids)
    chosen_sections = payload["sections"]
    chosen_set = set(chosen_sections)
    hold_id = setup.get("holdBinderId")
    box_id = setup.get("boxBinderId")

    world = load_binder_world(
        db, user.id,
        box_binder_id=box_id,
        hold_binder_id=hold_id,
        rules=rules,
    )
    copies = load_owned_copies(
        db, user.id,
        start_binder_id=hold_id,
        box_binder_id=box_id,
    )
    copies_by_id = {copy_item["copy_id"]: copy_item for copy_item in copies}
    facts_by_copy = facts_for_copies(db, copies, rules, special_pages(world, rules))
    card_ids = {str(copy["card_id"]) for copy in copies if copy.get("card_id") is not None}
    cards_by_id = {}
    if card_ids:
        cards_by_id = {
            str(card.id): card
            for card in db.query(Card).filter(Card.id.in_(sorted(card_ids))).all()
        }
    binders_by_id = {
        int(binder["id"]): binder for binder in world.get("binders", []) or []
    }
    pages_by_binder = _world_pages_by_binder(world)
    binders_meta = {}
    for binder in _collection_binders(db, user.id):
        binders_meta[int(binder.id)] = {"name": binder.name, "color": binder.color}

    # 2. Ticked holos: ordinary Holo copies in the chosen binders.
    special_ids = [cid for cid in payload["special_copy_ids"] if cid in copies_by_id]
    special_set = set(special_ids)
    holos = []
    if rules.holo:
        for copy_item in copies:
            location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
            binder_id = location.get("binder_id")
            if binder_id is None or int(binder_id) not in chosen_binders:
                continue
            if copy_item.get("variant") != "Holo":
                continue
            base_facts = facts_by_copy.get(copy_item["copy_id"])
            if base_facts is None or getattr(base_facts, "section", None) == "special":
                continue
            holos.append({
                "copy_id": copy_item["copy_id"],
                "card_id": copy_item.get("card_id"),
                "name": copy_item.get("name"),
                "lang": copy_item.get("lang"),
                "variant": copy_item.get("variant"),
                "images_small": copy_item.get("images_small"),
                "special": copy_item["copy_id"] in special_set,
            })
    for copy_id in special_ids:
        copy_item = copies_by_id[copy_id]
        card = cards_by_id.get(str(copy_item.get("card_id")))
        if card is not None:
            facts_by_copy[copy_id] = card_facts(card, rules, special=True)

    # 2b. Fossils: one copy joins a family with an owned ordinary Pokémon.
    fossil_member_records = []
    fossil_records = []
    for copy_item in copies:
        copy_id = copy_item["copy_id"]
        facts = facts_by_copy.get(copy_id)
        if facts is None:
            continue
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        kind = location.get("kind")
        binder_id = location.get("binder_id")
        try:
            binder_key = int(binder_id) if binder_id is not None else None
        except (TypeError, ValueError):
            binder_key = None
        mark = None
        if kind == "pocket" and binder_key is not None:
            try:
                mark = pages_by_binder.get(binder_key, {}).get(int(location.get("page")))
            except (TypeError, ValueError):
                mark = None
        ordered = location.get("reason") == "ordered" or mark == ORDERED_MARK
        lang = copy_item.get("lang") or ""
        fossil_member_records.append({
            "id": copy_id, "facts": facts, "lang": lang, "ordered": ordered,
        })
        if not is_fossil_facts(facts):
            continue
        binder = binders_by_id.get(binder_key) if binder_key is not None else None
        kept_family = (
            kind == "pocket"
            and mark in _TYPE_SECTIONS
            and binder is not None
            and not binder.get("protected")
        )
        fossil_records.append({
            "id": copy_id,
            "facts": facts,
            "lang": lang,
            "rank": (
                0 if kept_family else 1,
                0 if binder_key is not None and binder_key in chosen_binders else 1,
                0 if copy_item.get("movable") else 1,
                _copy_order_key(copy_item),
            ),
        })
    resolved_fossils = resolve_fossil_members(
        fossil_records, family_pokemon_keys(fossil_member_records),
    )
    for copy_id, facts in resolved_fossils.items():
        facts_by_copy[copy_id] = facts

    # 3. Colours: family section from all ordinary copies and reserved type pages.
    members = []
    anchors = []
    for copy_item in copies:
        copy_id = copy_item["copy_id"]
        facts = facts_by_copy.get(copy_id)
        if facts is None or not facts.line_id or facts.section in {"special", "character", "regional"}:
            continue
        if is_fossil_facts(facts):
            continue
        lang = copy_item.get("lang") or ""
        members.append({
            "line_id": str(facts.line_id),
            "lang": lang,
            "member_key": facts.member_key,
            "section": facts.section,
            "name": copy_item.get("name"),
            "card_id": copy_item.get("card_id"),
        })
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        if location.get("kind") not in {"pocket", "protected"}:
            continue
        try:
            binder_id = int(location.get("binder_id"))
            page = int(location.get("page"))
        except (TypeError, ValueError):
            continue
        mark = pages_by_binder.get(binder_id, {}).get(page)
        if mark not in _TYPE_SECTIONS:
            continue
        anchors.append({
            "line_id": str(facts.line_id),
            "lang": lang,
            "section": mark,
            "copy_section": facts.section,
            "binder_id": binder_id,
            "page": page,
        })
    answers = {}
    for key, value in payload["answers"].items():
        if ":" not in key or value not in _TYPE_SECTIONS:
            continue
        line_id, lang = key.rsplit(":", 1)
        answers[(line_id, lang)] = value
    section_map = family_sections(members, anchors, answers)

    final_facts = {}
    for copy_item in copies:
        copy_id = copy_item["copy_id"]
        facts = facts_by_copy.get(copy_id)
        if facts is None:
            final_facts[copy_id] = None
            continue
        if facts.line_id and facts.section not in {"special", "character", "regional"}:
            family = (str(facts.line_id), copy_item.get("lang") or "")
            final_section = section_map.get(family, facts.section)
            final_facts[copy_id] = CardPlacementFacts(
                final_section, facts.line_id, facts.member_key,
                facts.reason, facts.special_kind, facts.fossil,
            )
        else:
            final_facts[copy_id] = facts

    colours = []
    seen_colour_families = set()
    for copy_item in sorted(copies, key=_copy_order_key):
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        binder_id = location.get("binder_id")
        if binder_id is None or int(binder_id) not in chosen_binders:
            continue
        facts = final_facts.get(copy_item["copy_id"])
        if facts is None or not facts.line_id or facts.section is not None:
            continue
        family = (str(facts.line_id), copy_item.get("lang") or "")
        if family in seen_colour_families:
            continue
        seen_colour_families.add(family)
        colours.append({
            "key": f"{family[0]}:{family[1]}",
            "name": copy_item.get("name"),
            "lang": family[1],
        })

    # 4. Settled copies: the Singles box, or the marked page for their section.
    settled_ids = set()
    for copy_item in copies:
        copy_id = copy_item["copy_id"]
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        kind = location.get("kind")
        if kind == "box" or (
            box_id is not None
            and location.get("binder_id") is not None
            and int(location.get("binder_id")) == int(box_id)
        ):
            settled_ids.add(copy_id)
            continue
        if kind != "pocket":
            continue
        try:
            binder_id = int(location.get("binder_id"))
            page = int(location.get("page"))
        except (TypeError, ValueError):
            continue
        binder = binders_by_id.get(binder_id)
        if binder is None or binder.get("protected"):
            continue
        facts = final_facts.get(copy_id)
        section = getattr(facts, "section", None) if facts is not None else None
        if section is not None and pages_by_binder.get(binder_id, {}).get(page) == section:
            if (
                binder_id not in chosen_binders
                or _fossil_family_slot_settled(binder, page, location.get("slot"), facts)
            ):
                settled_ids.add(copy_id)

    # 5. Movers and the cards left where they are.
    sections_with_pages = {
        mark
        for pages in pages_by_binder.values()
        for mark in pages.values()
        if mark
    }
    left_entries = []
    movers = []
    for copy_item in copies:
        copy_id = copy_item["copy_id"]
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        binder_id = location.get("binder_id")
        if binder_id is None or int(binder_id) not in chosen_binders:
            continue
        if not copy_item.get("movable"):
            try:
                page_mark = pages_by_binder.get(int(binder_id), {}).get(int(location.get("page", 0)))
            except (TypeError, ValueError):
                page_mark = None
            reason = (
                "ordered"
                if location.get("reason") == "ordered" or page_mark == ORDERED_MARK
                else "blocked"
            )
            left_entries.append(_left_entry(copy_item, reason))
            continue
        if copy_id in settled_ids:
            continue
        facts = final_facts.get(copy_id)
        section = getattr(facts, "section", None) if facts is not None else None
        if section is None:
            reason = "colour" if (facts is not None and facts.line_id) else "unknown"
            left_entries.append(_left_entry(copy_item, reason))
            continue
        if section not in sections_with_pages:
            left_entries.append(_left_entry(copy_item, "no_pages"))
            continue
        if section not in chosen_set:
            left_entries.append(_left_entry(copy_item, "not_chosen"))
            continue
        movers.append(copy_item)
    # 5b. Better copies of the same card already in an ordered pocket are
    # offered per card. Only the best copy for each ordered pocket is offered;
    # the others stay where they are.
    ordered_candidates = []
    for copy_item in movers:
        facts = final_facts.get(copy_item["copy_id"])
        ordered_card = _ordered_offer_card(copy_item, facts, cards_by_id)
        status = ordered_card_target(world, ordered_card)
        if status.get("status") != "upgrade":
            continue
        occupant = _copy_at_ordered_pocket(
            copies, status.get("binder_id"), status.get("page"), status.get("slot"),
        )
        if occupant is None:
            continue
        ordered_candidates.append({
            "copy": copy_item,
            "occupant": occupant,
            "status": status,
            "slot_key": (
                int(status.get("binder_id")),
                int(status.get("page")),
                int(status.get("slot")),
            ),
        })
    candidates_by_slot = defaultdict(list)
    for candidate in ordered_candidates:
        candidates_by_slot[candidate["slot_key"]].append(candidate)
    offers_by_slot = {}
    for slot_key in sorted(candidates_by_slot):
        options = _ordered_candidate_options(candidates_by_slot[slot_key])
        recommended = _ordered_recommended_option(options)
        offers_by_slot[slot_key] = {
            "slot_key": slot_key,
            "options": options,
            "recommended": recommended,
        }
    offered_ids = {
        option["representative"]["copy"]["copy_id"]
        for group in offers_by_slot.values()
        for option in group["options"]
    }
    non_offered_ordered_ids = {
        str(candidate["copy"]["copy_id"])
        for candidates in candidates_by_slot.values()
        for candidate in candidates
        if candidate["copy"]["copy_id"] not in offered_ids
    }
    movers_by_id = {copy_item["copy_id"]: copy_item for copy_item in movers}
    if non_offered_ordered_ids:
        for copy_id in sorted(non_offered_ordered_ids):
            copy_item = movers_by_id.get(copy_id)
            if copy_item is not None:
                left_entries.append(_left_entry(copy_item, "ordered"))
        movers = [
            copy_item for copy_item in movers
            if copy_item["copy_id"] not in non_offered_ordered_ids
        ]
        movers_by_id = {copy_item["copy_id"]: copy_item for copy_item in movers}
    ordered_offer_choices = {}
    for slot_key, group in offers_by_slot.items():
        choice, chosen_option = _resolve_ordered_offer_choice(group, payload["ordered_swaps"])
        group["choice"] = choice
        group["chosen_option"] = chosen_option
        group["chosen_copy_id"] = (
            chosen_option["representative"]["copy"]["copy_id"]
            if chosen_option is not None else None
        )
        ordered_offer_choices[slot_key] = group

    # 6. Same card: keep the best mover, or send extras to the starting binder.
    groups = defaultdict(list)
    joined_fossil_ids = set()
    for copy_item in copies:
        facts = final_facts.get(copy_item["copy_id"])
        if facts is None:
            continue
        if (
            getattr(facts, "fossil", False)
            and getattr(facts, "section", None) in _TYPE_SECTIONS
        ):
            joined_fossil_ids.add(copy_item["copy_id"])
            continue
        groups[_comparison_identity(copy_item, facts)].append(copy_item)
    kept_ids = set(joined_fossil_ids & set(movers_by_id))
    extra_ids = set()
    for group in groups.values():
        group_movers = [
            copy_item for copy_item in group
            if copy_item["copy_id"] in movers_by_id
        ]
        if not group_movers:
            continue
        group_settled = [
            copy_item for copy_item in group
            if copy_item["copy_id"] in settled_ids
        ]
        if group_settled:
            for mover in sorted(group_movers, key=_copy_order_key):
                if mover["copy_id"] in offered_ids:
                    kept_ids.add(mover["copy_id"])
                    continue
                results = [
                    compare_new_to_owned(_compare_fields(mover), _compare_fields(settled))
                    for settled in group_settled
                ]
                if any(result in {"swap", "ask"} for result in results):
                    left_entries.append(_left_entry(mover, "better"))
                else:
                    extra_ids.add(mover["copy_id"])
            continue
        ordered = sorted(group_movers, key=_copy_order_key)
        group_offered = [
            mover for mover in ordered if mover["copy_id"] in offered_ids
        ]
        if group_offered:
            for mover in group_offered:
                kept_ids.add(mover["copy_id"])
            for mover in ordered:
                if mover["copy_id"] not in offered_ids:
                    extra_ids.add(mover["copy_id"])
            continue
        best = ordered[0]
        for candidate in ordered[1:]:
            decision = better_new_copy(_compare_fields(candidate), _compare_fields(best))
            equal = compare_new_to_owned(_compare_fields(candidate), _compare_fields(best)) == "same"
            if decision == "first" and not equal:
                extra_ids.add(best["copy_id"])
                best = candidate
            else:
                extra_ids.add(candidate["copy_id"])
        kept_ids.add(best["copy_id"])
    kept_movers = [copy_item for copy_item in movers if copy_item["copy_id"] in kept_ids]

    # 7. Place records for the kept movers, grouped by unit key and ordered.
    records_by_unit = defaultdict(list)
    for copy_item in kept_movers:
        copy_id = copy_item["copy_id"]
        facts = final_facts.get(copy_id)
        if facts is None:
            continue
        card = cards_by_id.get(str(copy_item.get("card_id")))
        lang = copy_item.get("lang")
        key_value = (
            unit_key(facts.line_id, lang)
            if facts.line_id
            else unit_key(None, lang, copy_item.get("card_id"))
        )
        record = {
            "item_id": copy_id,
            "position": 0,
            "card_id": copy_item.get("card_id"),
            "name": copy_item.get("name"),
            "lang": lang,
            "rarity": copy_item.get("rarity"),
            "variant": copy_item.get("variant"),
            "condition": copy_item.get("condition"),
            "section": getattr(facts, "section", None),
            "member_key": facts.member_key,
            "line_id": str(facts.line_id) if facts.line_id is not None else None,
            "tcg_card_id": getattr(card, "tcg_card_id", None),
            "images_small": copy_item.get("images_small"),
            "images_large": copy_item.get("images_large"),
            "verdict": "new",
            "question": None,
            "question_id": None,
            "reason": None,
            "unit_key": key_value,
            "copies": [],
            "place": None,
        }
        records_by_unit[key_value].append(record)

    def _unit_order(pair):
        unit_key_value, records = pair
        first = records[0]
        if first.get("line_id") is not None:
            return (
                0,
                _lowest_dex(first.get("line_id"), records),
                first.get("lang") or "",
                unit_key_value,
            )
        return (
            1,
            str(first.get("section") or ""),
            str(first.get("name") or "").casefold(),
            unit_key_value,
        )

    ordered_units = sorted(
        records_by_unit.items(),
        key=lambda pair: (_unit_order(pair),),
    )
    position = 0
    for _unit_key_value, records in ordered_units:
        records.sort(key=lambda record: (str(record.get("name") or ""), str(record.get("item_id"))))
        for record in records:
            record["position"] = position
            position += 1

    # 8. Plan each unit with the shared unit task builder.
    context = _plan_context(db, user, setup, {"choices": {}})
    settled_copies = [
        copy_item for copy_item in copies if copy_item["copy_id"] in settled_ids
    ]
    context["copies"] = settled_copies
    context["copies_by_id"] = {copy_item["copy_id"]: copy_item for copy_item in settled_copies}
    context["facts_by_copy"] = final_facts
    context["world"] = world
    context["world_state"] = copy.deepcopy(world)
    context["marks_by_binder"] = {
        binder_id: set(pages) for binder_id, pages in pages_by_binder.items()
    }
    context["view"] = {"choices": {}}
    context["choices"] = {}
    context["setup"] = setup
    context["box_id"] = box_id
    context["hold_id"] = hold_id
    context["organise"] = True
    context["organise_left"] = []
    context["ordered_swaps"] = payload["ordered_swaps"]
    context["ordered_offer_ids"] = offered_ids
    context["ordered_chosen_ids"] = {
        group["chosen_copy_id"]
        for group in offers_by_slot.values()
        if group.get("choice") == "swap" and group.get("chosen_copy_id")
    }
    context["all_copies"] = copies
    context["all_copies_by_id"] = copies_by_id
    world_state = context["world_state"]
    raw_tasks = []
    records_by_copy = {}
    for unit_key_value, records in ordered_units:
        records_sorted = sorted(
            records, key=lambda record: (record.get("position") or 0, str(record.get("item_id")))
        )
        for record in records_sorted:
            records_by_copy[str(record.get("item_id"))] = record
        raw_tasks.extend(_unit_tasks(records_sorted, unit_key_value, context, world_state))

    # 9. Convert plan tasks into one move task type.
    tasks = []
    relative_move_ids = set()
    for raw in raw_tasks:
        kind = str(raw.get("kind") or "")
        copy_id = str(raw.get("item_id") or "")
        copy_item = copies_by_id.get(copy_id)
        if kind == "move":
            task = copy.deepcopy(raw)
            tasks.append(task)
            relative_move_ids.add(str(task.get("id")))
            continue
        record = records_by_copy.get(copy_id) or {}
        if copy_item is None:
            continue
        if kind == "swap":
            raw_to = raw.get("to") if isinstance(raw.get("to"), dict) else {}
            if raw_to.get("kind") == "pocket":
                target = {
                    "kind": "pocket",
                    "binder_id": raw_to.get("binder_id"),
                    "page": raw_to.get("page"),
                    "slot": raw_to.get("slot"),
                }
            else:
                target = copy.deepcopy(raw_to)
            tasks.append({
                "id": f"organise:{copy_id}",
                "unit_key": str(raw.get("unit_key") or ""),
                "kind": "swap",
                "item_id": None,
                "card_id": raw.get("card_id") or copy_item.get("card_id"),
                "card": _copy_snapshot(copy_item),
                "copy": copy.deepcopy(raw.get("copy") or {}),
                "from": copy.deepcopy(raw.get("from") or {}),
                "to": target,
                "old_to": copy.deepcopy(raw.get("old_to") or {
                    "kind": "hold", "binder_id": hold_id,
                }),
                "section": ORDERED_MARK,
                "shape": 1,
                "reason": None,
                "member_key": (
                    raw.get("member_key")
                    or record.get("member_key")
                    or copy_item.get("card_id")
                ),
                "ordered": copy.deepcopy(raw.get("ordered") or {}),
            })
            continue
        if kind == "put":
            task = _organise_task(
                copy_item,
                unit_key_value=str(raw.get("unit_key")),
                section=raw.get("section"),
                to=raw.get("to") or {},
                shape=raw.get("shape"),
                reason=None,
                member_key=raw.get("member_key") or record.get("member_key") or copy_item.get("card_id"),
                unit=raw.get("unit"),
                task_id=f"organise:{copy_id}",
                add_wishes=payload["add_wishes"],
            )
            if isinstance(raw.get("ordered"), dict):
                task["ordered"] = copy.deepcopy(raw.get("ordered"))
            if raw.get("wanted") is True:
                task["wanted"] = True
            tasks.append(task)
            continue
        if kind == "box":
            box_reason = raw.get("reason")
            if box_reason == "lone":
                tasks.append(_organise_task(
                    copy_item,
                    unit_key_value=str(raw.get("unit_key")),
                    section=raw.get("section"),
                    to={"kind": "box", "binder_id": box_id},
                    shape=1,
                    reason="lone",
                    member_key=record.get("member_key") or copy_item.get("card_id"),
                    unit=None,
                    task_id=f"organise:{copy_id}",
                ))
            else:
                left_entries.append(
                    _left_entry(copy_item, "blocked" if box_reason == "blocked" else "full")
                )
    for copy_id in sorted(extra_ids):
        copy_item = copies_by_id.get(copy_id)
        if copy_item is None:
            continue
        facts = final_facts.get(copy_id)
        if facts is None:
            continue
        lang = copy_item.get("lang")
        key_value = (
            unit_key(facts.line_id, lang)
            if facts.line_id
            else unit_key(None, lang, copy_item.get("card_id"))
        )
        extra_record = {
            "item_id": copy_id,
            "position": 0,
            "card_id": copy_item.get("card_id"),
            "name": copy_item.get("name"),
            "lang": lang,
            "rarity": copy_item.get("rarity"),
            "variant": copy_item.get("variant"),
            "condition": copy_item.get("condition"),
            "section": getattr(facts, "section", None),
            "member_key": facts.member_key,
            "line_id": str(facts.line_id) if facts.line_id is not None else None,
            "unit_key": key_value,
            "verdict": "new",
            "question": None,
        }
        wanted_pocket = _wanted_assignment(extra_record, context, world_state)
        if wanted_pocket is not None:
            raw_wanted = _create_wanted_task(
                extra_record, wanted_pocket, context, world_state,
            )
            task = _organise_task(
                copy_item,
                unit_key_value=str(raw_wanted.get("unit_key")),
                section=raw_wanted.get("section"),
                to=raw_wanted.get("to") or {},
                shape=1,
                reason=None,
                member_key=raw_wanted.get("member_key") or copy_item.get("card_id"),
                unit=None,
                task_id=f"organise:{copy_id}",
                add_wishes=payload["add_wishes"],
            )
            task["wanted"] = True
            tasks.append(task)
            continue
        tasks.append(_organise_task(
            copy_item,
            unit_key_value=key_value,
            section=getattr(facts, "section", None),
            to={"kind": "hold", "binder_id": hold_id},
            shape=1,
            reason="extra",
            member_key=facts.member_key or copy_item.get("card_id"),
            unit=None,
            task_id=f"organise:{copy_id}",
        ))

    left_entries.extend(context.get("organise_left") or [])
    accepted_offer_ids = {
        str(group["chosen_copy_id"])
        for group in offers_by_slot.values()
        if group.get("choice") == "swap" and group.get("chosen_copy_id")
    }
    accepted_old_ids = set()
    for group in offers_by_slot.values():
        chosen_option = group.get("chosen_option")
        if chosen_option is None:
            continue
        chosen_candidate = chosen_option["representative"]
        if str(chosen_candidate["copy"]["copy_id"]) not in accepted_offer_ids:
            continue
        occupant_copy_id = chosen_candidate.get("occupant", {}).get("copy_id")
        if occupant_copy_id is not None:
            accepted_old_ids.add(str(occupant_copy_id))
    if accepted_old_ids:
        left_entries = [
            entry for entry in left_entries
            if str(entry.get("copy_id")) not in accepted_old_ids
        ]

    # 10. after: another task's card currently sits in this task's target pocket.
    source_slots = defaultdict(list)
    for task in tasks:
        key = _pocket_key(task.get("from"))
        if key is not None:
            source_slots[key].append(str(task.get("id")))
    for task in tasks:
        key = _pocket_key(task.get("to"))
        blockers = []
        if key is not None:
            blockers = [
                blocker_id for blocker_id in source_slots.get(key, [])
                if blocker_id != str(task.get("id"))
            ]
        task["after"] = blockers
    tasks.sort(key=_from_sort_key)

    # 11. Every mover is accounted for once and no pocket is targeted twice.
    left_copy_ids = [entry.get("copy_id") for entry in left_entries]
    task_copy_counts = defaultdict(int)
    for task in tasks:
        if task.get("kind") == "swap":
            snapshot = task.get("card") if isinstance(task.get("card"), dict) else {}
        else:
            snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
        copy_id = snapshot.get("copy_id")
        if copy_id in movers_by_id:
            task_copy_counts[str(copy_id)] += 1
    left_counts = defaultdict(int)
    for copy_id in left_copy_ids:
        if copy_id in movers_by_id:
            left_counts[str(copy_id)] += 1
    for copy_id in movers_by_id:
        if task_copy_counts.get(str(copy_id), 0) + left_counts.get(str(copy_id), 0) != 1:
            raise RuntimeError("Organise plan did not account for every mover exactly once.")
    seen_targets = set()
    for task in tasks:
        key = _pocket_key(task.get("to"))
        if key is None:
            continue
        if key in seen_targets:
            raise RuntimeError("Organise plan gave two tasks the same pocket.")
        seen_targets.add(key)

    grouped_left = defaultdict(list)
    for entry in left_entries:
        grouped_left[entry["reason"]].append({
            "card_id": entry.get("card_id"),
            "name": entry.get("name"),
            "images_small": entry.get("images_small"),
            "images_large": entry.get("images_large"),
            "location": copy.deepcopy(entry.get("location")),
        })
    reason_order = list(LEFT_REASON_ORDER) + sorted(
        reason for reason in grouped_left if reason not in LEFT_REASON_ORDER
    )
    left_payload = []
    for reason in reason_order:
        cards = grouped_left.get(reason)
        if not cards:
            continue
        cards.sort(key=lambda card: (
            str(card.get("name") or "").casefold(),
            str(card.get("card_id") or ""),
            json.dumps(card.get("location"), sort_keys=True, default=str),
        ))
        left_payload.append({"reason": reason, "cards": cards})

    counts = {"place": 0, "box": 0, "hold": 0, "left": len(left_entries)}
    for task in tasks:
        to = task.get("to") if isinstance(task.get("to"), dict) else {}
        target_kind = to.get("kind")
        if target_kind == "pocket":
            counts["place"] += 1
        elif target_kind == "box":
            counts["box"] += 1
        elif target_kind == "hold":
            counts["hold"] += 1

    moves_others = []
    for task in tasks:
        if str(task.get("id")) not in relative_move_ids:
            continue
        source = task.get("from") if isinstance(task.get("from"), dict) else {}
        binder_id = source.get("binder_id")
        if binder_id is not None and int(binder_id) in chosen_binders:
            continue
        snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
        moves_others.append({
            "task_id": task.get("id"),
            "copy_id": snapshot.get("copy_id"),
            "card_id": task.get("card_id"),
            "name": snapshot.get("name"),
            "images_small": snapshot.get("images_small"),
            "location": copy.deepcopy(source),
        })

    ordered_offers = []
    for slot_key in sorted(offers_by_slot):
        group = offers_by_slot[slot_key]
        recommended = group.get("recommended")
        chosen_option = group.get("chosen_option")
        primary_option = chosen_option or recommended or group["options"][0]
        candidate = primary_option["representative"]
        copy_id = str(candidate["copy"]["copy_id"])
        source_copy = candidate["copy"]
        occupant_copy = candidate["occupant"]
        status = candidate["status"]
        binder_id = int(status["binder_id"])
        meta = binders_meta.get(binder_id, {})

        def option_payload(option):
            option_candidate = option["representative"]
            option_copy = option_candidate["copy"]
            option_card = cards_by_id.get(str(option_copy.get("card_id")))
            snapshot = _copy_snapshot(option_copy)
            return {
                "copy_id": str(option_copy.get("copy_id")),
                "copy_ids": [
                    str(entry["copy"]["copy_id"]) for entry in option["candidates"]
                ],
                "card_id": option_copy.get("card_id"),
                "name": option_copy.get("name"),
                "lang": option_copy.get("lang"),
                "rarity": option_copy.get("rarity"),
                "variant": option_copy.get("variant"),
                "condition": option_copy.get("condition"),
                "set_id": getattr(option_card, "set_id", None),
                "number": getattr(option_card, "number", None),
                "card": snapshot,
                "from": copy.deepcopy(option_copy.get("location") or {"kind": "none"}),
            }

        option_payloads = [option_payload(option) for option in group["options"]]
        recommended_copy_id = (
            str(recommended["representative"]["copy"]["copy_id"])
            if recommended is not None else None
        )
        chosen_copy_id = group.get("chosen_copy_id")
        ordered_offers.append({
            "copy_id": copy_id,
            "card_id": source_copy.get("card_id"),
            "name": source_copy.get("name"),
            "lang": source_copy.get("lang"),
            "rarity": source_copy.get("rarity"),
            "variant": source_copy.get("variant"),
            "condition": source_copy.get("condition"),
            "card": _copy_snapshot(source_copy),
            "copy": _copy_snapshot(occupant_copy),
            "from": copy.deepcopy(source_copy.get("location") or {"kind": "none"}),
            "to": {
                "kind": "pocket",
                "binder_id": binder_id,
                "page": int(status["page"]),
                "slot": int(status["slot"]),
            },
            "binder_name": meta.get("name") or "",
            "ordered": {
                "dex": status.get("dex"),
                "label": status.get("label"),
            },
            "choice": group.get("choice"),
            "chosen_copy_id": str(chosen_copy_id) if chosen_copy_id else None,
            "recommended_copy_id": recommended_copy_id,
            "options": option_payloads,
        })

    preview = {
        "counts": counts,
        "sections": _preview_sections(
            db, world, binders_by_id, binders_meta, tasks, chosen_sections, pages_by_binder,
            user_id=user.id, rules=rules,
        ),
        "left": left_payload,
        "holos": holos,
        "colours": colours,
        "ordered_offers": ordered_offers,
        "moves_others": moves_others,
    }
    source = {
        "binder_ids": binder_ids,
        "sections": chosen_sections,
        "special_copy_ids": payload["special_copy_ids"],
        "answers": payload["answers"],
        "ordered_swaps": payload["ordered_swaps"],
        "add_wishes": payload["add_wishes"],
    }
    planned_wishes_for_tasks(db, user.id, tasks, rules)
    return {
        "preview": preview,
        "tasks": tasks,
        "source": source,
        "rules": rules_to_state(rules),
    }


def new_organise_state(setup: dict, plan_result: dict) -> dict:
    state = new_sort_state(rules_of(setup))
    state["plan"] = {
        "v": 1,
        "holdBinderId": setup.get("holdBinderId"),
        "boxBinderId": setup.get("boxBinderId"),
        "tasks": plan_result["tasks"],
    }
    state["source"] = plan_result["source"]
    preview = plan_result.get("preview") if isinstance(plan_result.get("preview"), dict) else {}
    kept = plan_result.get("left")
    if not isinstance(kept, list):
        kept = preview.get("left") if isinstance(preview.get("left"), list) else []
    state["left"] = copy.deepcopy(kept)
    return state
