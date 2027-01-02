"""Find where new cards and families belong on marked binder pages.

The finder (`find_places`) is pure over plain data with no database session.
`load_binder_world` builds that input for one owner in a fixed number of
queries. `room` counts the free whole-family places left in a section.

Unit shape (pockets needed):
  1 = any pocket, 2 = side by side, 3 = one column, 4+ = ceil(n/3)
  neighbouring columns filled top to bottom. Slots run left to right across a
  page, so a column is c, c+columns, c+2*columns.
"""
from __future__ import annotations

import math
from collections import defaultdict

from services.card_sections import (
    SECTIONS,
    CardPlacementFacts,
    card_facts,
    evolution_lines_by_id,
    is_fossil_member_key,
    plain_species_name,
)
from services.sort_rules import DEFAULT_RULES, TYPE_SECTIONS, effective_mark

EMPTY = "empty"
MIXED = "mixed"
SINGLE = "single"
PAIR = "pair"
COLUMN = "column"

ORDERED_MARK = "ordered"
ORDERED_DEX_MIN = 1
ORDERED_DEX_MAX = 1025
ORDERED_LABEL_MAX = 40


def _ordered_payload(raw):
    """Validate the `_ordered` payload (range and label) on its own."""
    if not isinstance(raw, dict):
        return None
    dex = raw.get("dex")
    if not isinstance(dex, (list, tuple)) or len(dex) != 2:
        return None
    raw_from, raw_to = dex
    if isinstance(raw_from, bool) or isinstance(raw_to, bool):
        return None
    if not isinstance(raw_from, int) or not isinstance(raw_to, int):
        return None
    if not (ORDERED_DEX_MIN <= raw_from <= raw_to <= ORDERED_DEX_MAX):
        return None
    label = raw.get("label")
    label = label.strip()[:ORDERED_LABEL_MAX] if isinstance(label, str) else ""
    return {"dex": [raw_from, raw_to], "label": label}


def normalize_ordered(raw, page_count):
    """Read the ordered-section payload from a binder's page_sections map.

    `raw` is the whole page-sections mapping: flat `"ordered"` marks decide
    which pages are ordered, `_ordered` only carries the dex range and label.
    Invalid or missing input returns None; extra entries are ignored.
    """
    if not isinstance(raw, dict):
        return None
    try:
        page_count = int(page_count)
    except (TypeError, ValueError):
        return None
    if page_count < 1:
        return None
    pages = []
    for raw_page, mark in raw.items():
        if raw_page == "_ordered" or mark != ORDERED_MARK:
            continue
        try:
            page = int(raw_page)
        except (TypeError, ValueError):
            continue
        if not 1 <= page <= page_count:
            continue
        pages.append(page)
    pages = sorted(set(pages))
    if not pages:
        return None
    payload = _ordered_payload(raw.get("_ordered"))
    if payload is None:
        return None
    return {"pages": pages, "dex": payload["dex"], "label": payload["label"]}


def ordered_pages(binder: dict) -> list[int]:
    """Pages marked ordered on a world binder (flat marks are the truth)."""
    return sorted(
        page for page, mark in _effective_marks(binder).items()
        if mark == ORDERED_MARK
    )


def ordered_section(binder: dict) -> dict | None:
    """The binder's ordered section: flat pages plus its validated range."""
    pages = ordered_pages(binder)
    if not pages:
        return None
    info = binder.get("ordered")
    payload = _ordered_payload(info) if isinstance(info, dict) else None
    if payload is None:
        return None
    parts = _layout_parts(binder.get("layout"))
    page_count = parts[0] if parts else 0
    pages = [page for page in pages if 1 <= page <= page_count]
    if not pages:
        return None
    return {"pages": pages, "dex": payload["dex"], "label": payload["label"]}


def ordered_ranges(world: dict) -> list[tuple[int, int]]:
    """Dex ranges of every ordered section in this world, binder id order."""
    ranges = []
    for binder in sorted(
        (item for item in (world.get("binders", []) or []) if isinstance(item, dict)),
        key=lambda item: int(item.get("id", 0)),
    ):
        info = ordered_section(binder)
        if info is None:
            continue
        try:
            low, high = int(info["dex"][0]), int(info["dex"][1])
        except (KeyError, TypeError, ValueError, IndexError):
            continue
        if (low, high) not in ranges:
            ranges.append((low, high))
    return ranges


def dex_in_ordered(dex, ranges) -> bool:
    if isinstance(dex, bool) or not isinstance(dex, int):
        return False
    return any(low <= dex <= high for low, high in (ranges or ()))


def line_outside_ordered(line: dict | None, ranges) -> bool:
    """Whether this evolution line has any species outside the ordered ranges."""
    if not isinstance(line, dict) or not ranges:
        return False
    seen = False
    for member in line.get("members") or []:
        if not isinstance(member, (list, tuple)) or not member:
            continue
        base = str(member[0]).split(":", 1)[0]
        if not base.isdigit():
            continue
        seen = True
        if not dex_in_ordered(int(base), ranges):
            return True
    return False if seen else False


def ordered_slot_for_dex(binder: dict, dex):
    """The pocket for one dex number in a binder's ordered section, or None."""
    section = ordered_section(binder)
    if section is None:
        return None
    if isinstance(dex, bool) or not isinstance(dex, int):
        return None
    from_dex, to_dex = section["dex"]
    if not from_dex <= dex <= to_dex:
        return None
    parts = _layout_parts(binder.get("layout"))
    if not parts:
        return None
    _page_count, rows, columns = parts
    per_page = rows * columns
    pages = section["pages"]
    start = dex - from_dex
    if start >= len(pages) * per_page:
        return None
    return {
        "binder_id": int(binder["id"]),
        "page": pages[start // per_page],
        "slot": start % per_page + 1,
        "dex": dex,
        "label": section["label"],
        "pages": list(pages),
    }


def _card_dex_number(card: dict):
    member_key = card.get("member_key")
    if member_key is not None:
        base = str(member_key).split(":", 1)[0]
        if base.isdigit():
            return int(base)
    dex = card.get("dex")
    if isinstance(dex, int) and not isinstance(dex, bool):
        return dex
    dex_ids = card.get("dex_ids")
    if isinstance(dex_ids, (list, tuple)) and dex_ids:
        try:
            value = int(dex_ids[0])
        except (TypeError, ValueError):
            return None
        return value
    return None


def _placement_same_card(occupant: dict, card: dict) -> bool:
    new_id = card.get("id") if card.get("id") is not None else card.get("card_id")
    if occupant.get("card_id") is not None and new_id is not None:
        if str(occupant.get("card_id")) == str(new_id):
            return True
    from services.card_match import same_name_values

    return bool(same_name_values(
        occupant.get("lang"), occupant.get("name"),
        card.get("lang"), card.get("name"),
    ))


def _card_compare_fields(card: dict) -> dict:
    return {
        "rarity": card.get("rarity"),
        "variant": card.get("variant"),
        "condition": card.get("condition"),
    }


def _slot_maps(world: dict):
    placements_by_page = defaultdict(dict)
    wishes_by_page = defaultdict(dict)
    for record in world.get("placements", []) or []:
        try:
            placements_by_page[(int(record["binder_id"]), int(record["page"]))][int(record["slot"])] = record
        except (KeyError, TypeError, ValueError):
            continue
    for record in world.get("wishes", []) or []:
        try:
            wishes_by_page[(int(record["binder_id"]), int(record["page"]))][int(record["slot"])] = record
        except (KeyError, TypeError, ValueError):
            continue
    return placements_by_page, wishes_by_page


def _after_ordered_slot(
    binder: dict, ordered_pages_list, section, placements_by_page,
    wishes_by_page, claimed, binder_id,
):
    parts = _layout_parts(binder.get("layout"))
    if not parts:
        return None
    page_count, rows, columns = parts
    total = rows * columns
    marks = _effective_marks(binder)
    last = max(ordered_pages_list)
    for page in range(last + 1, page_count + 1):
        if marks.get(page) != section:
            continue
        for slot in range(1, total + 1):
            if (binder_id, page, slot) in claimed:
                continue
            if slot in placements_by_page.get((binder_id, page), {}):
                continue
            if slot in wishes_by_page.get((binder_id, page), {}):
                continue
            return {"page": page, "slot": slot}
    return None


def _ordered_taken(world, binder, info, base, occupant, section, action, claimed,
                   placements_by_page, wishes_by_page):
    if action not in {"hold", "after", "skip"}:
        return {"status": "ask", **base, "occupant": dict(occupant or {})}
    if action == "skip":
        return {"status": "skip", **base, "occupant": dict(occupant or {})}
    if action == "after":
        after = _after_ordered_slot(
            binder, info["pages"], section, placements_by_page,
            wishes_by_page, claimed, int(binder["id"]),
        )
        if after is not None:
            return {
                "status": "after",
                "binder_id": int(binder["id"]),
                "page": after["page"],
                "slot": after["slot"],
                "dex": base["dex"],
                "label": base["label"],
                "pages": base["pages"],
                "occupant": None,
            }
    return {"status": "hold", **base, "occupant": dict(occupant or {})}


def ordered_card_target(world: dict, card: dict, *, action=None, claimed=None) -> dict:
    """Resolve the ordered-section outcome for one new card.

    `card` carries id/card_id, name, lang, member_key (or dex/dex_ids),
    section, rarity, variant and condition. `action` is the collector's B4
    answer: hold, after or skip (None while unanswered). `claimed` holds
    pockets already reserved by earlier cards in the same view.
    """
    section = card.get("section")
    if section not in TYPE_SECTIONS:
        return {"status": "none"}
    dex = _card_dex_number(card)
    if dex is None:
        return {"status": "none"}
    claimed = set(claimed or ())
    placements_by_page, wishes_by_page = _slot_maps(world)
    binders = sorted(
        (binder for binder in (world.get("binders", []) or []) if isinstance(binder, dict)),
        key=lambda binder: int(binder.get("id", 0)),
    )
    for binder in binders:
        info = ordered_section(binder)
        if info is None:
            continue
        from_dex, to_dex = info["dex"]
        if not from_dex <= dex <= to_dex:
            continue
        parts = _layout_parts(binder.get("layout"))
        if not parts:
            return {"status": "none"}
        _page_count, rows, columns = parts
        per_page = rows * columns
        pages = info["pages"]
        start = dex - from_dex
        binder_id = int(binder["id"])
        if start >= len(pages) * per_page:
            base = {
                "binder_id": binder_id, "page": None, "slot": None,
                "dex": dex, "label": info["label"], "pages": list(pages),
            }
            return _ordered_taken(
                world, binder, info, base, None, section, action, claimed,
                placements_by_page, wishes_by_page,
            )
        page = pages[start // per_page]
        slot = start % per_page + 1
        base = {
            "binder_id": binder_id, "page": page, "slot": slot,
            "dex": dex, "label": info["label"], "pages": list(pages),
        }
        if (binder_id, page, slot) in claimed:
            return _ordered_taken(
                world, binder, info, base, {"card_id": None}, section, action, claimed,
                placements_by_page, wishes_by_page,
            )
        occupant = placements_by_page.get((binder_id, page), {}).get(slot)
        wish = wishes_by_page.get((binder_id, page), {}).get(slot)
        if occupant is None and wish is not None:
            wish_member = wish.get("member_key")
            card_member = card.get("member_key")
            if wish_member is not None and (
                card_member is None or str(wish_member) != str(card_member)
            ):
                occupant = {"card_id": None, "name": None, "wish": True}
        if occupant is None:
            return {"status": "place", **base, "occupant": None}
        if _placement_same_card(occupant, card):
            from services.sort_compare import compare_new_to_owned

            result = compare_new_to_owned(
                _card_compare_fields(card), _card_compare_fields(occupant),
            )
            if result == "swap":
                return {"status": "upgrade", **base, "occupant": dict(occupant)}
            # Same card in the ordered pocket, not better. An explicit
            # "Put the new one in" still replaces it; never automatic.
            return {
                "status": "ordered_same", **base,
                "occupant": dict(occupant), "upgrade": False,
            }
        return _ordered_taken(
            world, binder, info, base, occupant, section, action, claimed,
            placements_by_page, wishes_by_page,
        )
    return {"status": "none"}


def unit_key(line_id, lang, card_id=None):
    """The key of what must sit together: a family per language, else one card."""
    if line_id:
        return f"line:{line_id}:{lang or ''}"
    return f"card:{card_id}"


def shape_category(shape: int) -> str:
    if shape <= 1:
        return SINGLE
    if shape == 2:
        return PAIR
    return COLUMN


def pockets_for_line(line: dict, owned=(), new=(), wanted=(), *, complete=False) -> list[str]:
    """Member pockets a line reserves, in line order."""
    members = [str(member[0]) for member in line.get("members", [])]
    optional = [str(key) for key in line.get("optional", [])]
    owned_set, new_set, wanted_set = set(owned), set(new), set(wanted)
    if complete or len(members) <= 3:
        selected = list(members)
    else:
        selected = [
            key for key in members
            if key in owned_set or key in new_set or key in wanted_set
        ]
    selected.extend(key for key in optional if key in owned_set or key in new_set)
    return selected


def pocket_groups(shape: int, columns: int, rows: int = 3) -> list[tuple[int, ...]]:
    """Every valid slot group for a unit of `shape` pockets on one page."""
    total = rows * columns
    if shape <= 1:
        return [(slot,) for slot in range(1, total + 1)]
    if shape == 2:
        groups = []
        for row in range(rows):
            base = row * columns
            offset = 1
            while offset + 1 <= columns:
                groups.append((base + offset, base + offset + 1))
                offset += 2
        return groups
    columns_needed = math.ceil(shape / rows)
    if columns_needed > columns:
        return []
    groups = []
    for start_column in range(1, columns - columns_needed + 2):
        slots = tuple(
            start_column + (index // rows) + columns * (index % rows)
            for index in range(shape)
        )
        groups.append(slots)
    return groups


def _normalize_page_map(pages) -> dict[int, str]:
    result = {}
    if not isinstance(pages, dict):
        return result
    for raw_page, section in pages.items():
        try:
            page = int(raw_page)
        except (TypeError, ValueError):
            continue
        if section is not None and str(section) != "":
            result[page] = str(section)
    return result


def _layout_parts(layout):
    if not isinstance(layout, dict):
        return None
    try:
        page_count = int(layout["page_count"])
        rows = int(layout.get("rows", 3))
        columns = int(layout.get("columns", 3))
    except (KeyError, TypeError, ValueError):
        return None
    if page_count < 1 or rows < 1 or columns < 1:
        return None
    return page_count, rows, columns


def _effective_marks(binder: dict) -> dict[int, str]:
    parts = _layout_parts(binder.get("layout"))
    if not parts:
        return {}
    page_count, _rows, _columns = parts
    return {
        page: section
        for page, section in _normalize_page_map(binder.get("pages")).items()
        if 1 <= page <= page_count
    }


def _location_kind(location) -> str:
    if not isinstance(location, dict):
        return "none"
    return str(location.get("kind") or "none")


def _location_reason(location, binders_by_id) -> str | None:
    """Why an existing card's location may not be moved, or None if movable."""
    if not isinstance(location, dict):
        return None
    kind = _location_kind(location)
    if kind in {"box", "not_placed", "none"}:
        return None
    if kind == "real_deck":
        return "real_deck"
    if kind == "pocket":
        binder = binders_by_id.get(int(location.get("binder_id", -1)))
        if not binder:
            return "unmarked"
        if binder.get("box"):
            return None
        parts = _layout_parts(binder.get("layout"))
        if not parts:
            return "unmarked"
        page = int(location.get("page", 0))
        marks = _effective_marks(binder)
        if marks.get(page) == ORDERED_MARK:
            return "ordered"
        if binder.get("protected"):
            return "protected"
        if page in marks:
            return None
        return "unmarked"
    return "unmovable"


def _location_movable(location, binders_by_id) -> bool:
    return _location_reason(location, binders_by_id) is None


def _is_plain_name(card: dict, member_key: str, lang) -> bool:
    species = plain_species_name(member_key, lang)
    if not species:
        return False

    def key(value):
        return " ".join(str(value or "").replace("\u2019", "'").strip().casefold().split())

    return key(card.get("name")) == key(species)


def _single_task(task_id, unit, card):
    card_id = str(card.get("id", ""))
    if unit.get("_extra"):
        member_key = f"card:{card_id}"
    else:
        member_key = unit.get("member_key") or card.get("member_key") or card_id
    return {
        "id": task_id,
        "position": unit.get("position", 0),
        "section": unit.get("section"),
        "lang": unit.get("lang"),
        "line_id": str(unit.get("line_id")) if unit.get("line_id") is not None else None,
        "shape": 1,
        "members": [(str(member_key), card)],
        "member_keys": [str(member_key)],
        "cards": [card],
        "blocking_cards": list(unit.get("cards") or [card]),
        "family_unit_key": None,
        "is_family": False,
    }


def _unit_tasks(unit: dict) -> list[dict]:
    unit_id = str(unit["id"])
    unit = {**unit, "_extra": False}
    section = unit.get("section")
    lang = unit.get("lang")
    cards = list(unit.get("cards") or [])
    line = unit.get("line")
    if line is None and unit.get("line_id"):
        line = evolution_lines_by_id().get(str(unit["line_id"]))
    if line:
        owned = {str(key) for key in (unit.get("owned_members") or [])}
        owned.update(
            str(card["member_key"]) for card in cards
            if not card.get("is_new") and card.get("member_key") is not None
        )
        new = {
            str(card["member_key"]) for card in cards
            if card.get("is_new") and card.get("member_key") is not None
        }
        wanted = {str(key) for key in (unit.get("wanted") or [])}
        selected = pockets_for_line(
            line, owned, new, wanted, complete=bool(unit.get("whole_family")),
        )
        if not selected and cards:
            selected = list(dict.fromkeys(
                str(card["member_key"]) for card in cards
                if card.get("member_key") is not None
            ))
        by_member = defaultdict(list)
        for card in cards:
            if card.get("member_key") is not None:
                by_member[str(card["member_key"])].append(card)
        pocket_cards = {}
        extras = []
        for member_key in selected:
            member_cards = by_member.get(member_key, [])
            if not member_cards:
                pocket_cards[member_key] = None
                continue
            ordered = sorted(member_cards, key=lambda card: (
                0 if _location_kind(card.get("location")) == "pocket" else 1,
                0 if _is_plain_name(card, member_key, lang) else 1,
                str(card.get("id", "")),
            ))
            pocket_cards[member_key] = ordered[0]
            extras.extend(ordered[1:])
        selected_set = set(selected)
        for card in cards:
            member_key = card.get("member_key")
            if member_key is None or str(member_key) not in selected_set:
                extras.append(card)
        tasks = [{
            "id": unit_id,
            "position": unit.get("position", 0),
            "section": section,
            "lang": lang,
            "line_id": str(line.get("id")) if line.get("id") is not None else None,
            "shape": max(1, len(selected)),
            "members": [(key, pocket_cards.get(key)) for key in selected],
            "member_keys": selected,
            "cards": cards,
            "blocking_cards": cards,
            "family_unit_key": unit_id,
            "is_family": True,
        }]
        for card in sorted(extras, key=lambda item: str(item.get("id", ""))):
            extra_unit = {**unit, "_extra": True}
            if is_fossil_member_key(card.get("member_key")):
                extra_unit = {**extra_unit, "section": "items", "line_id": None, "line": None}
            tasks.append(_single_task(f"{unit_id}#single:{card.get('id')}", extra_unit, card))
        return tasks

    if not cards:
        return []
    card = cards[0]
    member_key = unit.get("member_key") or card.get("member_key") or card.get("id")
    task_unit = {**unit, "member_key": member_key}
    tasks = [_single_task(unit_id, task_unit, card)]
    for extra in sorted(cards[1:], key=lambda item: str(item.get("id", ""))):
        extra_unit = {**unit, "_extra": True}
        tasks.append(_single_task(f"{unit_id}#single:{extra.get('id')}", extra_unit, extra))
    return tasks


def _build_state(world: dict):
    binders_by_id = {int(b["id"]): b for b in world.get("binders", [])}
    placements_by_page = defaultdict(dict)
    for record in world.get("placements", []) or []:
        binder_id = int(record["binder_id"])
        binder = binders_by_id.get(binder_id)
        parts = _layout_parts(binder.get("layout")) if binder else None
        if not parts:
            continue
        page = int(record["page"])
        if not 1 <= page <= parts[0]:
            continue
        placements_by_page[(binder_id, page)][int(record["slot"])] = record
    wishes_by_page = defaultdict(dict)
    for record in world.get("wishes", []) or []:
        binder_id = int(record["binder_id"])
        binder = binders_by_id.get(binder_id)
        parts = _layout_parts(binder.get("layout")) if binder else None
        if not parts:
            continue
        page = int(record["page"])
        if not 1 <= page <= parts[0]:
            continue
        wishes_by_page[(binder_id, page)][int(record["slot"])] = record
    existing_shapes = defaultdict(list)
    for (binder_id, page), slots in placements_by_page.items():
        for record in slots.values():
            if record.get("section") is not None and record.get("shape") is not None:
                existing_shapes[(binder_id, page)].append(
                    shape_category(int(record["shape"]))
                )
    for (binder_id, page), slots in wishes_by_page.items():
        for record in slots.values():
            if record.get("section") is not None and record.get("shape") is not None:
                existing_shapes[(binder_id, page)].append(
                    shape_category(int(record["shape"]))
                )
    state = {
        "binders_by_id": binders_by_id,
        "placements_by_page": placements_by_page,
        "wishes_by_page": wishes_by_page,
        "existing_shapes": existing_shapes,
        "promised_slots": set(),
        "promised_pages": set(),
        "promised_shapes": defaultdict(list),
    }

    def page_size(binder_id: int, page: int) -> str:
        shapes = set(existing_shapes.get((binder_id, page), ()))
        shapes.update(state["promised_shapes"].get((binder_id, page), ()))
        if not shapes:
            return EMPTY
        if len(shapes) == 1:
            return next(iter(shapes))
        return MIXED

    def empty_for_claim(binder_id: int, page: int) -> bool:
        return (
            not placements_by_page.get((binder_id, page))
            and not wishes_by_page.get((binder_id, page))
            and (binder_id, page) not in state["promised_pages"]
            and page_size(binder_id, page) == EMPTY
        )

    state["page_size"] = page_size
    state["empty_for_claim"] = empty_for_claim
    return state


def _binder_has_section(binder: dict, section) -> bool:
    if section is None:
        return False
    return section in _effective_marks(binder).values()


def _wish_matches(wish: dict, task: dict, member_key: str) -> bool:
    if wish.get("member_key") is None:
        return False
    if str(wish["member_key"]) != str(member_key):
        return False
    if wish.get("section") is not None and task.get("section") is not None:
        if str(wish["section"]) != str(task["section"]):
            return False
    family_line = wish.get("family_line")
    if family_line is not None:
        # A wish for a species (no card) is language-neutral in the app.
        return bool(task.get("family_unit_key")) and (
            task.get("line_id") is not None
            and str(family_line) == str(task.get("line_id"))
        )
    wish_unit = wish.get("unit_key")
    if wish_unit:
        if task.get("family_unit_key"):
            return str(wish_unit) == str(task["family_unit_key"])
        return str(wish_unit) == str(task["id"])
    return True


def _placement_matches_location(placement: dict, location) -> bool:
    """Whether a world placement is the exact physical copy a card names."""
    if not isinstance(location, dict) or _location_kind(location) != "pocket":
        return False
    for key in ("binder_id", "page", "slot"):
        try:
            if int(placement.get(key, -1)) != int(location.get(key, -1)):
                return False
        except (TypeError, ValueError):
            return False
    for key in ("placement_id", "binder_card_id"):
        placed = placement.get(key)
        named = location.get(key)
        if placed is not None and named is not None and str(placed) != str(named):
            return False
    return True


def _spare_page(state, section, exclude_pages=None) -> dict | None:
    if not section:
        return None
    exclude_pages = exclude_pages or set()
    binders_by_id = state["binders_by_id"]
    candidates = []
    for binder_id, binder in binders_by_id.items():
        parts = _layout_parts(binder.get("layout"))
        if not parts or binder.get("protected"):
            continue
        if binder.get("box") or binder.get("hold"):
            continue
        page_count = parts[0]
        marks = _effective_marks(binder)
        has_section = any(value == section for value in marks.values())
        has_any_mark = bool(marks)
        rank = 0 if has_section else 1 if has_any_mark else 2
        for page in range(1, page_count + 1):
            if (binder_id, page) in exclude_pages:
                continue
            if marks.get(page) is not None:
                continue
            if state["placements_by_page"].get((binder_id, page)):
                continue
            if state["wishes_by_page"].get((binder_id, page)):
                continue
            candidates.append((rank, binder_id, page))
    if not candidates:
        return None
    _rank, binder_id, page = min(candidates)
    return {"binder_id": binder_id, "page": page}


def _moves_have_cycle(moves, placements):
    """Whether these moves need each other's pockets in a loop."""
    deps = {}
    for index, move in enumerate(moves):
        placement = placements.get(move.get("slot"))
        if placement is None:
            continue
        for other_index, other in enumerate(moves):
            if other_index == index:
                continue
            if _placement_matches_location(placement, other.get("from")):
                deps[index] = other_index
                break
    visiting = set()
    done = set()

    def cycle(node):
        if node in done:
            return False
        if node in visiting:
            return True
        visiting.add(node)
        nxt = deps.get(node)
        if nxt is not None and cycle(nxt):
            return True
        visiting.discard(node)
        done.add(node)
        return False

    return any(cycle(node) for node in deps)


def _candidate_groups(task, state):
    """Yield (binder_id, page, group, moves, key) for every valid place."""
    binders_by_id = state["binders_by_id"]
    shape = task["shape"]
    category = shape_category(shape)
    members = task["members"]
    promised = state["promised_slots"]
    for binder_id, binder in binders_by_id.items():
        parts = _layout_parts(binder.get("layout"))
        if not parts:
            continue
        page_count, rows, columns = parts
        marks = _effective_marks(binder)
        if task.get("section") == ORDERED_MARK:
            continue
        marked_pages = [
            page for page in range(1, page_count + 1)
            if marks.get(page) == task["section"] and marks.get(page) != ORDERED_MARK
        ]
        if not marked_pages:
            continue
        empty_pages = [
            page for page in marked_pages if state["empty_for_claim"](binder_id, page)
        ]
        if empty_pages:
            if category == COLUMN:
                chosen_empty = empty_pages[0]
            elif category == PAIR:
                chosen_empty = empty_pages[len(empty_pages) // 2]
            else:
                chosen_empty = empty_pages[-1]
            allowed_pages = [
                page for page in marked_pages if page not in empty_pages
            ] + [chosen_empty]
        else:
            allowed_pages = marked_pages
        has_section_rank = 0 if _binder_has_section(binder, task["section"]) else 1
        for page in allowed_pages:
            groups = pocket_groups(shape, columns, rows)
            placements = state["placements_by_page"].get((binder_id, page), {})
            wishes = state["wishes_by_page"].get((binder_id, page), {})
            for group in groups:
                if len(group) != shape:
                    continue
                if any((binder_id, page, slot) in promised for slot in group):
                    continue
                moves = []
                valid = True
                assigned = {
                    str(member_key): slot
                    for (member_key, _card), slot in zip(members, group)
                }
                for (member_key, card), slot in zip(members, group):
                    placement = placements.get(slot)
                    if placement is not None:
                        # An occupied pocket is free only for this member's own
                        # copy, or for another card of the same unit that will
                        # move out of this pocket to its own slot.
                        owner = None
                        for (other_key, other_card) in members:
                            if other_card is None or other_card.get("is_new"):
                                continue
                            other_location = other_card.get("location")
                            if _location_kind(other_location) != "pocket":
                                continue
                            if not _placement_matches_location(placement, other_location):
                                continue
                            if str(placement.get("card_id")) != str(other_card.get("id")):
                                continue
                            if _location_reason(other_location, binders_by_id) is not None:
                                continue
                            owner = (str(other_key), other_card, other_location)
                            break
                        if owner is None:
                            valid = False
                            break
                        owner_key, _owner_card, _owner_location = owner
                        owner_slot = assigned.get(owner_key)
                        if (
                            owner_key != str(member_key)
                            and (owner_slot is None or owner_slot == slot)
                        ):
                            valid = False
                            break
                    wish = wishes.get(slot)
                    if wish is not None and not _wish_matches(wish, task, member_key):
                        valid = False
                        break
                    if card is not None and not card.get("is_new"):
                        location = card.get("location")
                        already_there = (
                            _location_kind(location) == "pocket"
                            and int(location.get("binder_id", -1)) == binder_id
                            and int(location.get("page", -1)) == page
                            and int(location.get("slot", -1)) == slot
                        )
                        if not already_there:
                            moves.append({
                                "card_id": card.get("id"),
                                "member_key": member_key,
                                "from": location,
                                "page": page,
                                "slot": slot,
                            })
                if not valid:
                    continue
                # Protected binders may take new cards, but existing copies are
                # never moved into them.
                if moves and binder.get("protected"):
                    continue
                if _moves_have_cycle(moves, placements):
                    continue
                page_size = state["page_size"](binder_id, page)
                if page_size == category:
                    size_rank = 0
                elif page_size == EMPTY:
                    size_rank = 1
                else:
                    size_rank = 2
                key = (
                    len(moves), size_rank, has_section_rank,
                    binder_id, page, group[0],
                )
                yield binder_id, page, group, moves, key


def find_places(world: dict, units: list[dict]) -> dict:
    """Find a place for each unit; pure, deterministic, and never writes."""
    state = _build_state(world)
    binders_by_id = state["binders_by_id"]
    ordered_units = sorted(
        units,
        key=lambda unit: (
            unit.get("position") if unit.get("position") is not None else 0,
            str(unit.get("id", "")),
        ),
    )
    tasks = []
    for unit in ordered_units:
        tasks.extend(_unit_tasks(unit))

    results = {}
    claimed_spares = set()
    for task in tasks:
        section = task.get("section")
        spare = _spare_page(state, section, exclude_pages=claimed_spares)

        blocking = []
        for card in task.get("blocking_cards") or []:
            location = card.get("location")
            if location is None:
                continue
            reason = _location_reason(location, binders_by_id)
            if reason is not None:
                blocking.append({
                    "card_id": card.get("id"),
                    "location": location,
                    "reason": reason,
                })
        if blocking:
            results[task["id"]] = {
                "place": None, "full": False, "blocked_by": blocking,
                "spare": spare,
            }
            continue

        best = None
        for binder_id, page, group, moves, key in _candidate_groups(task, state):
            if best is None or key < best[0]:
                best = (key, binder_id, page, group, moves)
        if best is None:
            if spare is not None:
                claimed_spares.add((int(spare["binder_id"]), int(spare["page"])))
            results[task["id"]] = {
                "place": None, "full": True, "blocked_by": None,
                "spare": spare,
            }
            continue
        _key, binder_id, page, group, moves = best
        for slot in group:
            state["promised_slots"].add((binder_id, page, slot))
        state["promised_pages"].add((binder_id, page))
        state["promised_shapes"][(binder_id, page)].append(
            shape_category(task["shape"])
        )
        member_slots = {
            str(member_key): slot
            for (member_key, _card), slot in zip(task.get("members") or [], group)
        }
        results[task["id"]] = {
            "place": {
                "binder_id": binder_id,
                "page": page,
                "slots": list(group),
                "moves": moves,
                "member_slots": member_slots,
            },
            "full": False,
            "blocked_by": None,
            "spare": spare,
        }
    return results


def _room_for_state(state: dict, section: str) -> int:
    binders_by_id = state["binders_by_id"]
    total = 0
    for binder_id, binder in binders_by_id.items():
        parts = _layout_parts(binder.get("layout"))
        if not parts:
            continue
        page_count, rows, columns = parts
        marks = _effective_marks(binder)
        for page in range(1, page_count + 1):
            if marks.get(page) != section:
                continue
            occupied = set(state["placements_by_page"].get((binder_id, page), {}))
            occupied.update(state["wishes_by_page"].get((binder_id, page), {}))
            size = state["page_size"](binder_id, page)
            if size == SINGLE:
                # A page of single cards gives no whole-family place.
                continue
            if size == PAIR:
                groups = pocket_groups(2, columns, rows)
            else:
                groups = pocket_groups(3, columns, rows)
            for group in groups:
                if not any(slot in occupied for slot in group):
                    total += 1
    return total


def room(world: dict, section: str) -> int:
    """Free whole-family places in a section: free columns plus free pairs on pair pages."""
    return _room_for_state(_build_state(world), section)


def room_overview(world: dict, sections) -> dict:
    """Room count and the next spare page for each requested section."""
    state = _build_state(world)
    return {
        str(section): {
            "room": _room_for_state(state, section),
            "spare": _spare_page(state, section),
        }
        for section in sections
    }


# ---------------------------------------------------------------------------
# Database loader: builds the finder input for one owner in a fixed query count.
# ---------------------------------------------------------------------------

def load_binder_world(
    db, user_id: int, *, box_binder_id: int | None = None,
    hold_binder_id: int | None = None, rules=DEFAULT_RULES,
) -> dict:
    """Build the finder's plain-data input for the owner's collection binders."""
    from sqlalchemy import or_
    from sqlalchemy.orm import aliased

    from models import Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem

    binders = (
        db.query(Binder)
        .filter(
            Binder.user_id == user_id,
            or_(Binder.binder_type == "collection", Binder.binder_type.is_(None)),
        )
        .order_by(Binder.id)
        .all()
    )
    world_binders = []
    pages_by_binder = {}
    for binder in binders:
        raw_pages = binder.page_sections if isinstance(binder.page_sections, dict) else {}
        effective_pages = {}
        by_page = {}
        for raw_page, section in raw_pages.items():
            if section is None:
                continue
            try:
                page = int(raw_page)
            except (TypeError, ValueError):
                continue
            mark = effective_mark(section, rules)
            effective_pages[raw_page] = mark
            by_page[page] = mark
        pages_by_binder[int(binder.id)] = by_page
        layout = (
            {
                "page_count": binder.layout_pages,
                "rows": binder.layout_rows,
                "columns": binder.layout_columns,
            }
            if binder.layout_pages and binder.layout_rows and binder.layout_columns
            else None
        )
        world_binders.append({
            "id": binder.id,
            "box": box_binder_id is not None and int(binder.id) == int(box_binder_id),
            "hold": hold_binder_id is not None and int(binder.id) == int(hold_binder_id),
            "protected": bool(binder.sort_protected),
            "show_wishes": binder.show_wishes is not False,
            "layout": layout,
            "pages": effective_pages,
            "ordered": normalize_ordered(
                raw_pages, layout["page_count"] if layout else 0,
            ),
        })
    binder_ids = [binder.id for binder in binders]
    special_page_set = set()
    if rules.special_on:
        for binder in world_binders:
            for raw_page, mark in (binder.get("pages") or {}).items():
                if mark == "special":
                    try:
                        special_page_set.add((int(binder["id"]), int(raw_page)))
                    except (TypeError, ValueError):
                        continue

    placement_rows = []
    if binder_ids:
        placement_rows = (
            db.query(
                BinderPlacement.id, BinderPlacement.binder_card_id,
                BinderPlacement.binder_id, BinderPlacement.page, BinderPlacement.slot,
                BinderCard.collection_item_id, BinderCard.card_id,
                Card.name, Card.supertype, Card.trainer_type, Card.types,
                Card.dex_ids, Card.pokedex_entry_ids, Card.suffix, Card.stage,
                Card.tcg_card_id, Card.rarity, Card.lang, Card.is_custom,
                CollectionItem.variant, CollectionItem.condition,
            )
            .join(BinderCard, BinderCard.id == BinderPlacement.binder_card_id)
            .join(Card, Card.id == BinderCard.card_id)
            .outerjoin(CollectionItem, CollectionItem.id == BinderCard.collection_item_id)
            .filter(BinderPlacement.binder_id.in_(binder_ids))
            .all()
        )
    wish_rows = []
    if binder_ids:
        wish_card = aliased(Card)
        wish_rows = (
            db.query(
                BinderWish.binder_id, BinderWish.page, BinderWish.slot,
                BinderWish.card_id, BinderWish.dex_id,
                wish_card.name, wish_card.supertype, wish_card.trainer_type,
                wish_card.types, wish_card.dex_ids, wish_card.pokedex_entry_ids,
                wish_card.suffix, wish_card.stage, wish_card.tcg_card_id,
                wish_card.rarity, wish_card.lang, wish_card.is_custom,
            )
            .outerjoin(wish_card, wish_card.id == BinderWish.card_id)
            .filter(BinderWish.binder_id.in_(binder_ids))
            .all()
        )

    owned_rows = (
        db.query(
            Card.name, Card.supertype, Card.trainer_type, Card.types,
            Card.dex_ids, Card.pokedex_entry_ids, Card.suffix, Card.stage,
            Card.tcg_card_id, Card.rarity, Card.lang, Card.is_custom,
            CollectionItem.id, CollectionItem.quantity,
        )
        .join(CollectionItem, CollectionItem.card_id == Card.id)
        .filter(CollectionItem.user_id == user_id, CollectionItem.quantity > 0)
        .all()
    )

    class _Fields:
        def __init__(self, row):
            (
                self.name, self.supertype, self.trainer_type, self.types,
                self.dex_ids, self.pokedex_entry_ids, self.suffix, self.stage,
                self.tcg_card_id, self.rarity, self.lang, self.is_custom,
            ) = row
            self.id = None

    special_owned_counts = defaultdict(int)
    if special_page_set:
        for row in placement_rows:
            collection_item_id = row[5]
            if collection_item_id is None:
                continue
            try:
                key = (int(row[2]), int(row[3]))
            except (TypeError, ValueError):
                continue
            if key in special_page_set:
                special_owned_counts[int(collection_item_id)] += 1

    whole_ranges = ordered_ranges({"binders": world_binders})

    def whole_family_line(facts):
        if not rules.whole_families or not facts.line_id:
            return None
        line = evolution_lines_by_id().get(str(facts.line_id))
        if line is None or not line_outside_ordered(line, whole_ranges):
            return None
        return line

    ordered_items = set()
    ordered_counts = defaultdict(int)
    for row in placement_rows:
        try:
            binder_id = int(row[2])
            page = int(row[3])
        except (TypeError, ValueError):
            continue
        if pages_by_binder.get(binder_id, {}).get(page) != ORDERED_MARK:
            continue
        if row[5] is not None:
            item_id = int(row[5])
            ordered_items.add(item_id)
            ordered_counts[item_id] += 1

    owned_rows_marked = []
    family_keys = set()
    for row in owned_rows:
        card = _Fields(row[:12])
        item_id, quantity = row[12], row[13]
        if int(quantity or 0) > 0 and special_owned_counts.get(int(item_id), 0) >= int(quantity):
            continue
        facts = card_facts(card, rules)
        line_whole = whole_family_line(facts)
        fully_ordered = bool(
            line_whole is not None
            and int(quantity or 0) > 0
            and ordered_counts.get(int(item_id), 0) >= int(quantity)
        )
        owned_rows_marked.append((card, item_id, quantity, facts, line_whole, fully_ordered))
        if (
            not facts.fossil
            and facts.line_id
            and facts.section in TYPE_SECTIONS
            and (not fully_ordered)
            and (line_whole is not None or int(item_id) not in ordered_items)
        ):
            family_keys.add((str(facts.line_id), str(card.lang or "")))

    owned_by_unit = defaultdict(set)
    owned_lines_by_lang = defaultdict(set)
    for card, _item_id, _quantity, facts, _line_whole, fully_ordered in owned_rows_marked:
        if fully_ordered:
            continue
        if facts.fossil and (str(facts.line_id), str(card.lang or "")) not in family_keys:
            facts = CardPlacementFacts("items")
        if facts.line_id and facts.member_key:
            owned_by_unit[(facts.line_id, card.lang)].add(str(facts.member_key))
            owned_lines_by_lang[card.lang].add(facts.line_id)

    def shape_and_unit(facts, lang, member_key, card_id=None):
        if facts.line_id:
            line = evolution_lines_by_id().get(str(facts.line_id))
            if line:
                owned = owned_by_unit.get((str(facts.line_id), lang), set())
                complete = whole_family_line(facts) is not None
                selected = pockets_for_line(
                    line, owned=owned, new=set(),
                    wanted={str(member_key)} if member_key else set(),
                    complete=complete,
                )
                return unit_key(facts.line_id, lang), max(1, len(selected))
        return unit_key(None, lang, card_id), 1

    placements = []
    for row in placement_rows:
        (
            placement_id, binder_card_id, binder_id, page, slot,
            collection_item_id, card_id,
        ) = row[:7]
        card = _Fields(row[7:19])
        card.id = card_id
        page_mark = pages_by_binder.get(int(binder_id), {}).get(int(page))
        on_special_page = rules.special_on and page_mark == "special"
        facts = card_facts(card, rules, special=on_special_page)
        if facts.fossil and (str(facts.line_id), str(card.lang or "")) not in family_keys:
            facts = CardPlacementFacts("items")
        section = facts.section
        unit, shape = shape_and_unit(facts, card.lang, facts.member_key, card_id)
        placements.append({
            "binder_id": binder_id, "page": page, "slot": slot,
            "placement_id": placement_id, "binder_card_id": binder_card_id,
            "collection_item_id": collection_item_id,
            "card_id": card_id, "section": section, "shape": shape,
            "unit_key": unit, "member_key": facts.member_key,
            "name": card.name, "lang": card.lang,
            "rarity": card.rarity, "variant": row[19], "condition": row[20],
        })

    wishes = []
    for row in wish_rows:
        binder_id, page, slot, card_id, dex_id = row[:5]
        card_fields = row[5:]
        neutral_family = card_id is None
        page_mark = pages_by_binder.get(int(binder_id), {}).get(int(page))
        section = page_mark
        if card_id is not None and card_fields[0] is not None:
            card = _Fields(card_fields)
            card.id = card_id
            facts = card_facts(card, rules)
            if facts.fossil and (str(facts.line_id), str(card.lang or "")) not in family_keys:
                facts = CardPlacementFacts("items")
            lang = card.lang
            member_key = facts.member_key
            line = evolution_lines_by_id().get(str(facts.line_id)) if facts.line_id else None
        else:
            lang = "en"
            member_key = str(dex_id) if dex_id is not None else None
            line = None
            if member_key:
                from services.card_sections import _line_for_entry_key
                line, member_key = _line_for_entry_key(member_key)
            facts = None
        family_line = None
        if line:
            if neutral_family:
                # A species wish accepts any language, so count the family's
                # owned members whichever language they are in.
                family_line = str(line["id"])
                owned = set()
                for (owned_line, _lang), members in owned_by_unit.items():
                    if str(owned_line) == family_line:
                        owned.update(members)
            else:
                owned = owned_by_unit.get((str(line["id"]), lang), set())
            complete = bool(
                rules.whole_families
                and line_outside_ordered(line, whole_ranges)
            )
            selected = pockets_for_line(
                line, owned=owned, new=set(),
                wanted={str(member_key)} if member_key else set(),
                complete=complete,
            )
            shape = max(1, len(selected))
            unit = unit_key(line["id"], lang)
        else:
            shape = 1
            unit = unit_key(None, lang, member_key or card_id)
        wish = {
            "binder_id": binder_id, "page": page, "slot": slot,
            "section": section, "shape": shape, "unit_key": unit,
            "member_key": member_key,
        }
        if family_line is not None:
            wish["family_line"] = family_line
            wish["lang"] = None
        wishes.append(wish)

    return {
        "binders": world_binders,
        "placements": placements,
        "wishes": wishes,
    }
