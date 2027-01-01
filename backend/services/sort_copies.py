"""Every owned copy of a card, listed by where the physical copy is.

A copy in the starting binder does not count as yours for sorting: filing the
new card there must not make it look like an existing copy. Hidden copies in a
protected binder or a Real Deck still count as yours, but are never movable.
"""
from __future__ import annotations

from collections import defaultdict

from sqlalchemy import or_

from services.binder_allocations import stored_binder_quantity
from services.card_match import same_name_values
from services.card_sections import card_facts
from services.sort_rules import DEFAULT_RULES, pool

MOVABLE_KINDS = frozenset({"pocket", "not_placed", "none", "box"})


def _location_for(binder, placement, binder_card_id, box_binder_id=None):
    binder_type = binder.binder_type or "collection"
    if binder_type == "physical_deck":
        kind = "real_deck"
    elif box_binder_id is not None and int(binder.id) == int(box_binder_id):
        kind = "box"
    elif bool(binder.sort_protected):
        kind = "protected"
    elif placement is not None:
        kind = "pocket"
    else:
        kind = "not_placed"
    location = {
        "kind": kind,
        "binder_id": binder.id,
        "binder_name": binder.name,
        "binder_card_id": binder_card_id,
    }
    if placement is not None:
        location["placement_id"] = placement.id
        location["page"] = placement.page
        location["slot"] = placement.slot
        marks = binder.page_sections if isinstance(binder.page_sections, dict) else {}
        mark = marks.get(str(placement.page))
        if mark is None:
            mark = marks.get(placement.page)
        if mark == "ordered":
            location["reason"] = "ordered"
    return location


def load_owned_copies(
    db, user_id: int, *, start_binder_id: int | None = None,
    box_binder_id: int | None = None,
) -> list[dict]:
    """All owned copies of the user's cards, one record per physical copy.

    Copies allocated to ``start_binder_id`` are left out entirely; they still
    count against the collection row so they are not reported as loose. Copies
    in ``box_binder_id`` are located as the Singles box. Four queries
    regardless of how many collection rows the user has.
    """
    from models import (
        Binder, BinderCard, BinderPlacement, Card, CollectionCardPhoto,
        CollectionItem,
    )

    item_rows = (
        db.query(
            CollectionItem.id, CollectionItem.card_id, CollectionItem.quantity,
            CollectionItem.variant, CollectionItem.condition,
            Card.name, Card.lang, Card.rarity,
            Card.images_small, Card.images_large,
            CollectionCardPhoto.id.isnot(None).label("has_scan_photo"),
        )
        .join(Card, Card.id == CollectionItem.card_id)
        .outerjoin(
            CollectionCardPhoto,
            (CollectionCardPhoto.user_id == user_id)
            & (CollectionCardPhoto.card_id == CollectionItem.card_id),
        )
        .filter(CollectionItem.user_id == user_id, CollectionItem.quantity > 0)
        .order_by(CollectionItem.id)
        .all()
    )
    allocation_rows = (
        db.query(
            BinderCard.id, BinderCard.collection_item_id, BinderCard.required_quantity,
            Binder.id, Binder.name, Binder.binder_type, Binder.sort_protected,
            Binder.page_sections,
        )
        .join(Binder, Binder.id == BinderCard.binder_id)
        .filter(
            Binder.user_id == user_id,
            BinderCard.collection_item_id.isnot(None),
            or_(Binder.binder_type.in_(("collection", "physical_deck")), Binder.binder_type.is_(None)),
        )
        .order_by(Binder.id, BinderCard.id)
        .all()
    )
    placement_rows = (
        db.query(
            BinderPlacement.id, BinderPlacement.binder_card_id,
            BinderPlacement.page, BinderPlacement.slot,
        )
        .join(BinderCard, BinderCard.id == BinderPlacement.binder_card_id)
        .join(Binder, Binder.id == BinderCard.binder_id)
        .filter(
            Binder.user_id == user_id,
            BinderCard.collection_item_id.isnot(None),
            or_(Binder.binder_type.in_(("collection", "physical_deck")), Binder.binder_type.is_(None)),
        )
        .order_by(BinderPlacement.page, BinderPlacement.slot, BinderPlacement.id)
        .all()
    )

    placements_by_entry = defaultdict(list)
    for placement in placement_rows:
        placements_by_entry[placement.binder_card_id].append(placement)
    allocations_by_item = defaultdict(list)
    for row in allocation_rows:
        allocations_by_item[row.collection_item_id].append(row)

    class _Binder:
        def __init__(self, binder_id, name, binder_type, sort_protected, page_sections=None):
            self.id = binder_id
            self.name = name
            self.binder_type = binder_type
            self.sort_protected = sort_protected
            self.page_sections = page_sections

    copies: list[dict] = []
    for item in item_rows:
        quantity = int(item.quantity or 0)
        base = {
            "item_id": item.id,
            "card_id": item.card_id,
            "name": item.name,
            "lang": item.lang,
            "rarity": item.rarity,
            "variant": item.variant or "Normal",
            "condition": item.condition or "NM",
            "images_small": item.images_small,
            "images_large": item.images_large,
            "has_scan_photo": bool(item.has_scan_photo),
        }
        allocated_total = 0
        for allocation in allocations_by_item.get(item.id, []):
            (
                binder_card_id, _collection_item_id, required_quantity,
                binder_id, binder_name, binder_type, sort_protected, page_sections,
            ) = allocation
            quantity_for_entry = stored_binder_quantity(required_quantity)
            allocated_total += quantity_for_entry
            if start_binder_id is not None and int(binder_id) == int(start_binder_id):
                continue
            binder = _Binder(binder_id, binder_name, binder_type, sort_protected, page_sections)
            entry_placements = placements_by_entry.get(binder_card_id, [])
            for index, placement in enumerate(entry_placements):
                if index >= quantity_for_entry:
                    break
                location = _location_for(
                    binder, placement, binder_card_id,
                    box_binder_id=box_binder_id,
                )
                copies.append({
                    **base,
                    "copy_id": f"placement:{placement.id}",
                    "location": location,
                    "movable": (
                        location["kind"] in MOVABLE_KINDS
                        and location.get("reason") != "ordered"
                    ),
                })
            placed = min(len(entry_placements), quantity_for_entry)
            for index in range(max(quantity_for_entry - placed, 0)):
                location = _location_for(
                    binder, None, binder_card_id,
                    box_binder_id=box_binder_id,
                )
                copies.append({
                    **base,
                    "copy_id": f"binder-card:{binder_card_id}:unplaced:{index + 1}",
                    "location": location,
                    "movable": (
                        location["kind"] in MOVABLE_KINDS
                        and location.get("reason") != "ordered"
                    ),
                })
        loose = max(quantity - allocated_total, 0)
        for index in range(loose):
            copies.append({
                **base,
                "copy_id": f"item:{item.id}:loose:{index + 1}",
                "location": {"kind": "none"},
                "movable": True,
            })
    return copies


def special_pages(world: dict, rules=DEFAULT_RULES) -> set[tuple[int, int]]:
    """Pages whose effective mark is Special while the Special rules are on."""
    if not rules.special_on:
        return set()
    pages: set[tuple[int, int]] = set()
    for binder in world.get("binders", []) or []:
        try:
            binder_id = int(binder.get("id"))
        except (TypeError, ValueError):
            continue
        for raw_page, mark in (binder.get("pages") or {}).items():
            if mark != "special":
                continue
            try:
                pages.add((binder_id, int(raw_page)))
            except (TypeError, ValueError):
                continue
    return pages


def facts_for_copies(db, copies, rules=DEFAULT_RULES, special_pages=()) -> dict:
    """Card facts for every owned copy, from one card query."""
    from models import Card

    special_set = set()
    for entry in special_pages or ():
        try:
            special_set.add((int(entry[0]), int(entry[1])))
        except (TypeError, ValueError, IndexError):
            continue
    card_ids = {
        str(copy.get("card_id")) for copy in copies or ()
        if copy.get("card_id") is not None
    }
    cards = {}
    if card_ids:
        cards = {
            str(card.id): card
            for card in db.query(Card).filter(Card.id.in_(sorted(card_ids))).all()
        }
    result = {}
    for copy in copies or ():
        card = cards.get(str(copy.get("card_id")))
        if card is None:
            result[copy.get("copy_id")] = None
            continue
        location = copy.get("location") if isinstance(copy.get("location"), dict) else {}
        on_special_page = False
        if location.get("binder_id") is not None and location.get("page") is not None:
            try:
                on_special_page = (
                    int(location["binder_id"]), int(location["page"])
                ) in special_set
            except (TypeError, ValueError):
                on_special_page = False
        result[copy.get("copy_id")] = card_facts(
            card, rules, special=on_special_page,
        )
    return result


def copies_for_card(copies: list[dict], card, facts, facts_by_copy: dict) -> list[dict]:
    """Copies of the same card in the same pool, wherever they are kept."""
    new_pool = pool(facts)
    section = getattr(facts, "section", None)
    card_id = str(getattr(card, "id", ""))
    lang = getattr(card, "lang", None)
    name = getattr(card, "name", None)
    matches = []
    for copy in copies or ():
        copy_facts = (facts_by_copy or {}).get(copy.get("copy_id"))
        if pool(copy_facts) != new_pool:
            continue
        if new_pool == "special-printing" or section == "supporters":
            same_identity = str(copy.get("card_id")) == card_id
        else:
            same_identity = same_name_values(
                copy.get("lang"), copy.get("name"), lang, name,
            )
        if same_identity:
            matches.append(copy)
    return matches


def _same_copy_location(copy_location: dict, destination: dict) -> bool:
    left = copy_location if isinstance(copy_location, dict) else {}
    right = destination if isinstance(destination, dict) else {}
    if left.get("binder_id") is not None and right.get("binder_id") is not None:
        if int(left["binder_id"]) != int(right["binder_id"]):
            return False
    for key in ("page", "slot"):
        if left.get(key) is not None and right.get(key) is not None:
            if int(left[key]) != int(right[key]):
                return False
    if left.get("placement_id") and right.get("placement_id"):
        return str(left["placement_id"]) == str(right["placement_id"])
    if left.get("binder_card_id") and right.get("binder_card_id"):
        # The same collection row can hold both an old copy and the scanned
        # copy; a moved copy's location page/slot still separates them.
        if left.get("page") is None and right.get("page") is None:
            return (
                left.get("kind") == right.get("kind")
                or (left.get("kind") in {"box", "not_placed"} and right.get("kind") in {"box", "not_placed"})
            )
    return True


def _moved_scanned_copy_destinations(state: dict | None, setup: dict | None) -> list[dict]:
    """Destination locations of this job's scanned copies that have left the hold."""
    if not isinstance(state, dict):
        return []
    ticks = state.get("ticks") if isinstance(state.get("ticks"), dict) else {}
    if not ticks:
        return []
    plan = state.get("plan") if isinstance(state.get("plan"), dict) else {}
    setup = setup if isinstance(setup, dict) else {}
    hold_id = plan.get("holdBinderId") or setup.get("holdBinderId")
    try:
        hold_id = int(hold_id) if hold_id is not None else None
    except (TypeError, ValueError):
        hold_id = None
    destinations = []
    for task_id in sorted(ticks, key=str):
        record = ticks.get(task_id)
        if not isinstance(record, dict):
            continue
        for move in record.get("moves") or []:
            if not isinstance(move, dict):
                continue
            source = move.get("from") if isinstance(move.get("from"), dict) else {}
            source_binder = source.get("binder_id")
            try:
                source_binder = int(source_binder) if source_binder is not None else None
            except (TypeError, ValueError):
                source_binder = None
            from_hold = source.get("kind") == "hold" or (
                hold_id is not None and source_binder == hold_id
            )
            target = move.get("to") if isinstance(move.get("to"), dict) else {}
            if not from_hold or not target:
                continue
            destinations.append({
                "item_id": move.get("item_id"),
                "card_id": move.get("card_id"),
                "location": target,
            })
    return destinations


def without_job_scanned_copies(copies: list[dict], state: dict | None, setup: dict | None) -> list[dict]:
    """Drop the physical copies this scan job brought into the collection.

    They count as owned in the collection, but not as somebody else to compare
    a pile's own card against. Per physical location, so a collection row that
    merged scan copies with an existing owned quantity keeps the owned ones.
    """
    destinations = _moved_scanned_copy_destinations(state, setup)
    if not destinations:
        return list(copies or [])
    remaining = list(destinations)
    kept = []
    for copy in copies or []:
        match_index = next((
            index for index, entry in enumerate(remaining)
            if str(entry.get("item_id")) == str(copy.get("item_id"))
            and _same_copy_location(copy.get("location"), entry.get("location"))
        ), None)
        if match_index is not None:
            remaining.pop(match_index)
            continue
        kept.append(copy)
    return kept


def find_copy(copies: list[dict], copy_id: str | None) -> dict | None:
    if not copy_id:
        return None
    return next((copy for copy in copies if copy.get("copy_id") == copy_id), None)
