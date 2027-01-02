"""Tick and untick the frozen sort plan: one copy move primitive, wishes, undo.

A tick moves real cards between binders in one transaction. The primitive
`move_one_copy` lowers or deletes the source allocation and its placement,
flushes, then raises or creates the target allocation and placement. Every
touched state is snapshotted before and after each move so an untick can
restore exact row ids, added_at timestamps and placements.
"""
from __future__ import annotations

import copy
import datetime
import uuid
from collections import defaultdict

from sqlalchemy import String, cast, func, or_

from models import Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem, ScanJobItem
from services.binder_allocations import collection_binder_allocation_counts, stored_binder_quantity
from services.binder_places import (
    ORDERED_MARK, line_outside_ordered, normalize_ordered,
)
from services.card_sections import (
    card_facts,
    evolution_lines_by_id,
    fossil_line_for_member_key,
    fossil_names_for_line,
    is_fossil_member_key,
    plain_species_name,
)
from services.binder_wishes import wish_payloads
from services.display_language import get_tcgdex_display_language
from services.sort_rules import DEFAULT_RULES, effective_mark, rules_of
from services.sort_wanted import wish_matches_task_card


class SortMoveError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message


def _iso(value):
    return value.isoformat() if value is not None else None


def _parse_dt(value):
    if not value:
        return None
    try:
        return datetime.datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None


def _utcnow():
    return datetime.datetime.utcnow()


def _row_snapshot(row):
    return {
        "id": row.id,
        "binder_id": row.binder_id,
        "card_id": row.card_id,
        "collection_item_id": row.collection_item_id,
        "required_quantity": stored_binder_quantity(row.required_quantity),
        "required_variant": row.required_variant,
        "added_at": _iso(row.added_at),
    }


def _placement_snapshot(placement):
    return {
        "id": placement.id,
        "binder_id": placement.binder_id,
        "binder_card_id": placement.binder_card_id,
        "page": int(placement.page),
        "slot": int(placement.slot),
    }


def snapshot_allocation(db, binder_id: int, item_id: int) -> list[dict]:
    """Every allocation row and placement of one collection item in one binder."""
    rows = (
        db.query(BinderCard)
        .filter(
            BinderCard.binder_id == int(binder_id),
            BinderCard.collection_item_id == int(item_id),
        )
        .order_by(BinderCard.id.asc())
        .all()
    )
    result = []
    for row in rows:
        placements = (
            db.query(BinderPlacement)
            .filter(BinderPlacement.binder_card_id == row.id)
            .order_by(
                BinderPlacement.page.asc(),
                BinderPlacement.slot.asc(),
                BinderPlacement.id.asc(),
            )
            .all()
        )
        entry = _row_snapshot(row)
        entry["placements"] = [_placement_snapshot(placement) for placement in placements]
        result.append(entry)
    return result


def _current_allocation_rows(db, binder_id: int, item_id: int):
    return (
        db.query(BinderCard)
        .filter(
            BinderCard.binder_id == int(binder_id),
            BinderCard.collection_item_id == int(item_id),
        )
        .order_by(BinderCard.id.asc())
        .all()
    )


def _prepare_restore_state(db, state: dict) -> tuple[dict, dict]:
    """Delete rows that the snapshot replaces, without inserting yet."""
    binder_id = int(state["binder_id"])
    item_id = int(state["item_id"])
    snapshot_by_id = {int(row["id"]): row for row in (state.get("rows") or [])}
    current_rows = _current_allocation_rows(db, binder_id, item_id)
    current_by_id = {int(row.id): row for row in current_rows}
    for row_id, row in current_by_id.items():
        if row_id in snapshot_by_id:
            continue
        placements = db.query(BinderPlacement).filter(BinderPlacement.binder_card_id == row.id).all()
        for placement in placements:
            db.delete(placement)
        db.flush()
        db.delete(row)
        db.flush()
    return snapshot_by_id, {
        row_id: row for row_id, row in current_by_id.items() if row_id in snapshot_by_id
    }


def _apply_restore_state(db, state: dict, snapshot_by_id: dict, kept_rows: dict) -> None:
    binder_id = int(state["binder_id"])
    item_id = int(state["item_id"])
    current_rows = _current_allocation_rows(db, binder_id, item_id)
    current_by_id = {int(row.id): row for row in current_rows}
    for row_id, snap in snapshot_by_id.items():
        row = current_by_id.get(row_id)
        if row is not None:
            row.binder_id = int(snap["binder_id"])
            row.card_id = snap["card_id"]
            row.collection_item_id = snap.get("collection_item_id")
            row.required_quantity = int(snap["required_quantity"])
            row.required_variant = snap.get("required_variant")
            row.added_at = _parse_dt(snap.get("added_at"))
        else:
            db.add(BinderCard(
                id=row_id,
                binder_id=int(snap["binder_id"]),
                card_id=snap["card_id"],
                collection_item_id=snap.get("collection_item_id"),
                required_quantity=int(snap["required_quantity"]),
                required_variant=snap.get("required_variant"),
                added_at=_parse_dt(snap.get("added_at")),
            ))
    db.flush()

    current_placements = (
        db.query(BinderPlacement)
        .filter(BinderPlacement.binder_card_id.in_(list(snapshot_by_id.keys()) or [-1]))
        .all()
    )
    wanted_placements = {}
    for row_id, snap in snapshot_by_id.items():
        for placement in snap.get("placements") or []:
            wanted_placements[str(placement["id"])] = {
                **placement,
                "binder_id": int(placement["binder_id"]),
                "binder_card_id": int(placement["binder_card_id"]),
                "page": int(placement["page"]),
                "slot": int(placement["slot"]),
            }
    for placement in current_placements:
        if str(placement.id) not in wanted_placements:
            db.delete(placement)
    db.flush()
    existing_placement_ids = {str(p.id) for p in current_placements if str(p.id) in wanted_placements}
    for placement_id, wanted in wanted_placements.items():
        if placement_id in existing_placement_ids:
            continue
        db.add(BinderPlacement(
            id=placement_id,
            binder_id=wanted["binder_id"],
            binder_card_id=wanted["binder_card_id"],
            page=wanted["page"],
            slot=wanted["slot"],
        ))
    db.flush()


def restore_allocation(db, binder_id: int, item_id: int, snapshot: list[dict]) -> None:
    """Restore one item's allocation rows and placements in one binder exactly.

    Rows that were deleted are recreated with their original id and added_at;
    rows created by the tick are deleted. Placements are restored with their
    original ids, deleting and flushing removed placements before inserts so
    the (binder, page, slot) unique constraint holds immediately.
    """
    state = {"binder_id": binder_id, "item_id": item_id, "rows": snapshot}
    snapshot_by_id, kept_rows = _prepare_restore_state(db, state)
    _apply_restore_state(db, state, snapshot_by_id, kept_rows)


def restore_allocation_states(db, states: list[dict]) -> None:
    """Restore several binder/item snapshots without cross-binder id clashes."""
    prepared = []
    for state in states:
        prepared.append((state, *_prepare_restore_state(db, state)))
    for state, snapshot_by_id, kept_rows in prepared:
        _apply_restore_state(db, state, snapshot_by_id, kept_rows)


def _capture_states(db, keys) -> list[dict]:
    result = []
    seen = set()
    for binder_id, item_id in keys:
        if binder_id is None or item_id is None:
            continue
        key = (int(binder_id), int(item_id))
        if key in seen:
            continue
        seen.add(key)
        result.append({
            "binder_id": key[0],
            "item_id": key[1],
            "rows": snapshot_allocation(db, key[0], key[1]),
        })
    return result


def _state_map(states) -> dict:
    return {
        (int(entry["binder_id"]), int(entry["item_id"])): entry["rows"]
        for entry in (states or [])
    }


def _location(kind, binder_id=None, row=None, placement=None):
    location = {"kind": kind}
    if binder_id is not None:
        location["binder_id"] = int(binder_id)
    if row is not None:
        row_id = row["id"] if isinstance(row, dict) else row.id
        location["binder_card_id"] = int(row_id)
    if placement is not None:
        p_id = placement["id"] if isinstance(placement, dict) else placement.id
        p_page = placement["page"] if isinstance(placement, dict) else placement.page
        p_slot = placement["slot"] if isinstance(placement, dict) else placement.slot
        location["placement_id"] = p_id
        location["page"] = int(p_page)
        location["slot"] = int(p_slot)
    return location


def _unplaced_count(db, row) -> tuple[int, int]:
    quantity = stored_binder_quantity(row.required_quantity)
    placed = int(
        db.query(func.count(BinderPlacement.id))
        .filter(BinderPlacement.binder_card_id == row.id)
        .scalar()
        or 0
    )
    return placed, quantity


def move_one_copy(db, item_id: int, from_location: dict, to_location: dict) -> dict:
    """Move one physical copy between two locations inside the caller's transaction.

    Returns a JSON-serializable record with exact before/after locations and
    allocation snapshots for every binder/item pair the move touched.
    """
    item_id = int(item_id)
    item = (
        db.query(CollectionItem)
        .filter(CollectionItem.id == item_id)
        .populate_existing()
        .first()
    )
    if item is None:
        raise SortMoveError("collection_item_missing", "The physical copy no longer exists.")

    from_location = dict(from_location or {})
    to_location = dict(to_location or {})
    source_kind = str(from_location.get("kind") or "none")
    target_kind = str(to_location.get("kind") or "none")
    source_binder_id = from_location.get("binder_id") if source_kind != "none" else None
    target_binder_id = to_location.get("binder_id") if target_kind != "none" else None
    if target_kind == "none":
        raise SortMoveError("target_missing", "Choose where the copy should go.")

    keys = []
    if source_binder_id is not None:
        keys.append((int(source_binder_id), item_id))
    if target_binder_id is not None:
        keys.append((int(target_binder_id), item_id))
    before_states = _capture_states(db, keys)

    source_row_before = None
    source_placement_before = None
    source_added_at = None
    if source_kind != "none":
        if source_binder_id is None:
            raise SortMoveError("source_missing", "The card is no longer where the plan expects it.")
        rows = (
            db.query(BinderCard)
            .filter(
                BinderCard.binder_id == int(source_binder_id),
                BinderCard.collection_item_id == item_id,
            )
            .order_by(BinderCard.id.asc())
            .all()
        )
        expected_row_id = from_location.get("binder_card_id")
        if expected_row_id is not None:
            row = next((r for r in rows if int(r.id) == int(expected_row_id)), None)
        else:
            row = rows[0] if rows else None
        if row is None:
            raise SortMoveError("source_missing", "The card is no longer where the plan expects it.")
        source_row_before = _row_snapshot(row)
        source_added_at = row.added_at
        if source_kind == "pocket":
            placement_id = from_location.get("placement_id")
            if placement_id is not None:
                placement = (
                    db.query(BinderPlacement)
                    .filter(
                        BinderPlacement.id == str(placement_id),
                        BinderPlacement.binder_id == int(source_binder_id),
                        BinderPlacement.binder_card_id == row.id,
                    )
                    .first()
                )
            else:
                page = from_location.get("page")
                slot = from_location.get("slot")
                placement = (
                    db.query(BinderPlacement)
                    .filter(
                        BinderPlacement.binder_id == int(source_binder_id),
                        BinderPlacement.binder_card_id == row.id,
                        BinderPlacement.page == int(page),
                        BinderPlacement.slot == int(slot),
                    )
                    .first()
                )
            if placement is None:
                raise SortMoveError("source_missing", "The card is no longer in that pocket.")
            if from_location.get("page") is not None and int(placement.page) != int(from_location["page"]):
                raise SortMoveError("source_missing", "The card is no longer in that pocket.")
            if from_location.get("slot") is not None and int(placement.slot) != int(from_location["slot"]):
                raise SortMoveError("source_missing", "The card is no longer in that pocket.")
            source_placement_before = _placement_snapshot(placement)
            db.delete(placement)
            db.flush()
        elif source_kind in {"box", "not_placed", "hold"}:
            placed, quantity = _unplaced_count(db, row)
            if placed >= quantity:
                raise SortMoveError("source_missing", "No unplaced copy is available in that list.")
        else:
            raise SortMoveError("source_missing", "This card cannot be moved from where it is.")
        quantity = stored_binder_quantity(row.required_quantity)
        if quantity <= 1:
            db.delete(row)
            db.flush()
        else:
            row.required_quantity = quantity - 1
            db.flush()

    if target_binder_id is None:
        raise SortMoveError("target_missing", "Choose a binder for the card.")
    target_rows = (
        db.query(BinderCard)
        .filter(
            BinderCard.binder_id == int(target_binder_id),
            BinderCard.collection_item_id == item_id,
        )
        .order_by(BinderCard.id.asc())
        .all()
    )
    target_row = target_rows[0] if target_rows else None
    if target_row is not None:
        quantity = stored_binder_quantity(target_row.required_quantity)
        if quantity >= 99:
            raise SortMoveError("copy_cap", "A list cannot hold more than 99 copies of one card.")
        target_row.required_quantity = quantity + 1
        db.flush()
    else:
        target_row = BinderCard(
            binder_id=int(target_binder_id),
            card_id=item.card_id,
            collection_item_id=item.id,
            required_quantity=1,
            required_variant=None,
            added_at=source_added_at or _utcnow(),
        )
        db.add(target_row)
        db.flush()

    target_placement = None
    if target_kind == "pocket":
        if to_location.get("page") is None or to_location.get("slot") is None:
            raise SortMoveError("target_missing", "The destination pocket is missing.")
        page = int(to_location["page"])
        slot = int(to_location["slot"])
        occupant = (
            db.query(BinderPlacement)
            .filter(
                BinderPlacement.binder_id == int(target_binder_id),
                BinderPlacement.page == page,
                BinderPlacement.slot == slot,
            )
            .first()
        )
        if occupant is not None:
            raise SortMoveError("pocket_taken", "That pocket is no longer empty. Nothing was changed.")
        target_placement = BinderPlacement(
            id=str(uuid.uuid4()),
            binder_id=int(target_binder_id),
            binder_card_id=target_row.id,
            page=page,
            slot=slot,
        )
        db.add(target_placement)
        db.flush()
    elif target_kind in {"box", "not_placed", "hold"}:
        pass
    else:
        raise SortMoveError("target_missing", "Unsupported destination for a card.")

    after_states = _capture_states(db, keys)
    if source_row_before is not None:
        from_loc = _location(
            source_kind, source_binder_id,
            row=source_row_before,
            placement=source_placement_before,
        )
    else:
        from_loc = {"kind": "none"}
    to_loc = _location(
        target_kind, target_binder_id,
        row=target_row,
        placement=_placement_snapshot(target_placement) if target_placement is not None else None,
    )
    return {
        "item_id": item_id,
        "card_id": item.card_id,
        "from": from_loc,
        "to": to_loc,
        "before_states": before_states,
        "after_states": after_states,
    }


def _wish_snapshot(wish) -> dict:
    return {
        "id": wish.id,
        "binder_id": wish.binder_id,
        "page": int(wish.page),
        "slot": int(wish.slot),
        "card_id": wish.card_id,
        "dex_id": wish.dex_id,
        "alternate_card_ids": list(wish.alternate_card_ids) if wish.alternate_card_ids else None,
        "rule": wish.rule,
        "variant": wish.variant,
        "condition": wish.condition,
    }


def _add_wish_from_snapshot(db, snapshot):
    db.add(BinderWish(
        id=snapshot["id"],
        binder_id=snapshot["binder_id"],
        page=snapshot["page"],
        slot=snapshot["slot"],
        card_id=snapshot.get("card_id"),
        dex_id=snapshot.get("dex_id"),
        alternate_card_ids=snapshot.get("alternate_card_ids"),
        rule=snapshot.get("rule"),
        variant=snapshot.get("variant"),
        condition=snapshot.get("condition"),
    ))


def _live_wish(db, binder_id, page, slot):
    return (
        db.query(BinderWish)
        .filter(
            BinderWish.binder_id == int(binder_id),
            BinderWish.page == int(page),
            BinderWish.slot == int(slot),
        )
        .first()
    )


def _special_pages_for_user(db, user_id: int, rules=DEFAULT_RULES) -> set[tuple[int, int]]:
    if not rules.special_on:
        return set()
    binders = (
        db.query(Binder)
        .filter(
            Binder.user_id == user_id,
            or_(Binder.binder_type == "collection", Binder.binder_type.is_(None)),
        )
        .all()
    )
    pages: set[tuple[int, int]] = set()
    for binder in binders:
        marks = binder.page_sections if isinstance(binder.page_sections, dict) else {}
        for raw_page, mark in marks.items():
            if mark is None or effective_mark(mark, rules) != "special":
                continue
            try:
                pages.add((int(binder.id), int(raw_page)))
            except (TypeError, ValueError):
                continue
    return pages


def _ordered_context_for_user(db, user_id: int):
    """(ordered page keys, ordered dex ranges) across the owner's binders."""
    binders = (
        db.query(Binder)
        .filter(
            Binder.user_id == user_id,
            or_(Binder.binder_type == "collection", Binder.binder_type.is_(None)),
        )
        .order_by(Binder.id)
        .all()
    )
    pages = set()
    ranges = []
    for binder in binders:
        marks = binder.page_sections if isinstance(binder.page_sections, dict) else {}
        for raw_page, mark in marks.items():
            if mark != ORDERED_MARK:
                continue
            try:
                pages.add((int(binder.id), int(raw_page)))
            except (TypeError, ValueError):
                continue
        info = normalize_ordered(marks, int(binder.layout_pages or 0))
        if info is not None:
            low, high = int(info["dex"][0]), int(info["dex"][1])
            if (low, high) not in ranges:
                ranges.append((low, high))
    return pages, ranges


def _whole_family_qualifies(line_id, ranges) -> bool:
    if not ranges or line_id is None:
        return False
    line = evolution_lines_by_id().get(str(line_id))
    return line_outside_ordered(line, ranges)


def _owned_member_keys(
    db, user_id: int, line_id, rules=DEFAULT_RULES, special_pages=None,
) -> set[str]:
    rows = (
        db.query(Card, CollectionItem.id, CollectionItem.quantity)
        .join(CollectionItem, CollectionItem.card_id == Card.id)
        .filter(CollectionItem.user_id == user_id, CollectionItem.quantity > 0)
        .all()
    )
    if special_pages is None:
        special_pages = _special_pages_for_user(db, user_id, rules)
    special_counts = defaultdict(int)
    ordered_counts = defaultdict(int)
    whole_family = False
    if getattr(rules, "whole_families", False):
        ordered_pages, ranges = _ordered_context_for_user(db, user_id)
        whole_family = _whole_family_qualifies(line_id, ranges)
    else:
        ordered_pages = set()
    if (special_pages or ordered_pages) and rows:
        item_ids = [int(row[1]) for row in rows]
        placements = (
            db.query(BinderCard.collection_item_id, BinderPlacement.binder_id, BinderPlacement.page)
            .join(BinderPlacement, BinderPlacement.binder_card_id == BinderCard.id)
            .filter(BinderCard.collection_item_id.in_(item_ids))
            .all()
        )
        for collection_item_id, binder_id, page in placements:
            try:
                key = (int(binder_id), int(page))
            except (TypeError, ValueError):
                continue
            if key in special_pages:
                special_counts[int(collection_item_id)] += 1
            if whole_family and key in ordered_pages:
                ordered_counts[int(collection_item_id)] += 1
    keys = set()
    for card, collection_item_id, quantity in rows:
        quantity = int(quantity or 0)
        item_id = int(collection_item_id)
        if quantity > 0:
            if special_counts.get(item_id, 0) >= quantity:
                continue
            if whole_family and special_counts.get(item_id, 0) + ordered_counts.get(item_id, 0) >= quantity:
                continue
        facts = card_facts(card, rules)
        if facts.line_id is not None and str(facts.line_id) == str(line_id) and facts.member_key is not None:
            keys.add(str(facts.member_key))
    return keys


def _fossil_catalogue_cards(db, member_key: str, lang: str, rules=DEFAULT_RULES):
    """Catalogue cards for one species-specific fossil member in one language."""
    line_id = fossil_line_for_member_key(member_key)
    names = fossil_names_for_line(line_id) if line_id is not None else ()
    if not names:
        return []
    cards = (
        db.query(Card)
        .filter(
            Card.lang == lang,
            Card.is_custom.is_(False),
            func.lower(Card.name).in_([name.casefold() for name in names]),
        )
        .order_by(Card.id.asc())
        .limit(200)
        .all()
    )
    matched = []
    for card in cards:
        facts = card_facts(card, rules)
        if (
            facts.fossil
            and facts.member_key is not None
            and str(facts.member_key) == str(member_key)
        ):
            matched.append(card)
    return matched


def _catalogue_card_for_member(db, member_key: str, line_id, lang: str, rules=DEFAULT_RULES):
    """Find one catalogue card for a regional member with a bounded SQL filter."""
    if is_fossil_member_key(member_key):
        cards = _fossil_catalogue_cards(db, str(member_key), lang, rules)
        return cards[0] if cards else None
    base = str(member_key).split(":", 1)[0]
    filters = []
    if base.isdigit():
        # dex_ids is a JSON list on both SQLite and PostgreSQL; cast is portable
        # and still narrows the catalogue to rows mentioning this species.
        filters.append(cast(Card.dex_ids, String).like(f"%{base}%"))
    species = plain_species_name(member_key, lang)
    if species:
        filters.append(Card.name.ilike(f"%{species}%"))
    if not filters:
        return None
    cards = (
        db.query(Card)
        .filter(
            Card.lang == lang,
            Card.is_custom.is_(False),
            or_(*filters),
        )
        .order_by(Card.id.asc())
        .limit(500)
        .all()
    )
    for card in cards:
        facts = card_facts(card, rules)
        if (
            facts.line_id is not None
            and str(facts.line_id) == str(line_id)
            and facts.member_key is not None
            and str(facts.member_key) == str(member_key)
        ):
            return card
    return None


def _wish_for_member(db, member_key: str, line_id, lang: str, rules=DEFAULT_RULES) -> dict | None:
    if is_fossil_member_key(member_key):
        cards = _fossil_catalogue_cards(db, str(member_key), lang, rules)
        if not cards:
            return None
        return {
            "card_id": cards[0].id,
            "alternate_card_ids": [card.id for card in cards[1:]] or None,
            "dex_id": None,
            "rule": "name",
        }
    if ":" in str(member_key):
        card = _catalogue_card_for_member(db, str(member_key), line_id, lang, rules)
        if card is None:
            return None
        return {"card_id": card.id, "dex_id": None, "rule": "name"}
    base = str(member_key).split(":", 1)[0]
    if not base.isdigit():
        return None
    return {"card_id": None, "dex_id": int(base), "rule": "normal"}


def _task_card_dict(task):
    for key in ("card", "copy"):
        value = task.get(key)
        if isinstance(value, dict):
            return value
    return {}


def _task_member_key_for_slot(task, slot=None):
    unit = task.get("unit") if isinstance(task.get("unit"), dict) else {}
    member_slots = unit.get("member_slots") if isinstance(unit.get("member_slots"), dict) else {}
    if slot is not None and member_slots:
        for member_key, raw_slot in member_slots.items():
            try:
                if int(raw_slot) == int(slot):
                    return str(member_key)
            except (TypeError, ValueError):
                continue
    for key in ("member_key",):
        if task.get(key) is not None:
            return str(task.get(key))
    card = _task_card_dict(task)
    if card.get("member_key") is not None:
        return str(card.get("member_key"))
    if task.get("card_id") is not None and len(member_slots) <= 1:
        return str(task.get("card_id"))
    return None


def _task_unit_identity(task):
    unit = task.get("unit") if isinstance(task.get("unit"), dict) else {}
    card = _task_card_dict(task)
    line_id = unit.get("line_id") if unit.get("line_id") is not None else task.get("line_id")
    if line_id is None:
        line_id = card.get("line_id")
    lang = unit.get("lang") or task.get("lang") or card.get("lang") or "en"
    return (str(line_id) if line_id is not None else None), lang


def _card_wish_matches_member(db, wish, member_key, rules=DEFAULT_RULES):
    card = db.query(Card).filter(Card.id == str(wish.card_id)).first()
    if card is None or bool(card.is_custom):
        return False
    facts = card_facts(card, rules)
    return facts.member_key is not None and str(facts.member_key) == str(member_key)


def wish_matches_task_member(db, wish, task, slot=None, rules=DEFAULT_RULES):
    """Whether this pocket wish is for the member this task places there."""
    if wish is None:
        return True
    member_key = _task_member_key_for_slot(task, slot)
    if not member_key:
        return False
    if wish.card_id is not None and str(wish.card_id) in {str(member_key), str(_task_card_dict(task).get("card_id") or "")}:
        return True
    line_id, lang = _task_unit_identity(task)
    key = str(member_key)
    if is_fossil_member_key(key):
        ids = [] if wish.card_id is None else [wish.card_id]
        ids.extend(wish.alternate_card_ids or [])
        for card_id in ids:
            card = db.query(Card).filter(Card.id == str(card_id)).first()
            if card is None or bool(card.is_custom):
                continue
            facts = card_facts(card, rules)
            if (
                facts.fossil
                and facts.member_key is not None
                and str(facts.member_key) == key
            ):
                return True
        return False
    if ":" in key:
        target = _wish_for_member(db, key, line_id, lang, rules)
        if target is None or not target.get("card_id"):
            return False
        target_id = str(target["card_id"])
        accepted = [] if wish.card_id is None else [str(wish.card_id)]
        accepted.extend(str(item_id) for item_id in (wish.alternate_card_ids or []))
        return target_id in accepted
    base = key.split(":", 1)[0]
    if not base.isdigit():
        return False
    if wish.card_id is not None:
        return _card_wish_matches_member(db, wish, key, rules)
    return (
        wish.dex_id is not None
        and int(wish.dex_id) == int(base)
        and (wish.rule in (None, "normal"))
    )


def wish_creation_enabled(task: dict) -> bool:
    """Whether ticking this task creates wishes (same rule as apply_tick)."""
    return str(task.get("kind") or "") == "put" or task.get("make_wishes") is True


def unit_wish_candidates(
    db, user_id: int, task: dict, rules=DEFAULT_RULES,
    *, placement_overrides=None, wish_overrides=None, owned_keys=None,
) -> list[BinderWish]:
    """The wishes this task would create now, as unsaved BinderWish rows.

    One shared rule for both creating wishes on tick and showing planned
    wanted pockets on the spread and preview. Overrides let a dry plan
    simulation see slots freed or filled by earlier tasks.
    """
    unit = task.get("unit")
    if not isinstance(unit, dict) or not unit.get("is_family"):
        return []
    line_id = unit.get("line_id")
    lang = unit.get("lang") or "en"
    binder_id = unit.get("binder_id")
    page = unit.get("page")
    member_slots = unit.get("member_slots") or {}
    present = {str(key) for key in (unit.get("present_members") or [])}
    if line_id is None or binder_id is None or page is None or not member_slots:
        return []
    special_pages = _special_pages_for_user(db, user_id, rules)
    owned = (
        {str(key) for key in owned_keys}
        if owned_keys is not None
        else _owned_member_keys(db, user_id, line_id, rules, special_pages=special_pages)
    )
    candidates = []
    for member_key, raw_slot in sorted(member_slots.items(), key=lambda pair: (int(pair[1]), str(pair[0]))):
        key = str(member_key)
        if key in present or key in owned:
            continue
        slot = int(raw_slot)
        slot_key = (int(binder_id), int(page), slot)
        if placement_overrides is not None and slot_key in placement_overrides:
            has_placement = bool(placement_overrides[slot_key])
        else:
            has_placement = (
                db.query(BinderPlacement)
                .filter(
                    BinderPlacement.binder_id == int(binder_id),
                    BinderPlacement.page == int(page),
                    BinderPlacement.slot == slot,
                )
                .first()
            ) is not None
        if has_placement:
            continue
        if wish_overrides is not None and slot_key in wish_overrides:
            has_wish = bool(wish_overrides[slot_key])
        else:
            has_wish = _live_wish(db, binder_id, page, slot) is not None
        if has_wish:
            continue
        target = _wish_for_member(db, key, line_id, lang, rules)
        if target is None:
            continue
        candidates.append(BinderWish(
            id=None,
            binder_id=int(binder_id),
            page=int(page),
            slot=slot,
            card_id=target.get("card_id"),
            dex_id=target.get("dex_id"),
            alternate_card_ids=target.get("alternate_card_ids"),
            rule=target.get("rule"),
            variant=None,
            condition=None,
        ))
    return candidates


def task_wish_payloads(
    db, user_id: int, task: dict, rules=DEFAULT_RULES,
    *, placement_overrides=None, wish_overrides=None, owned_keys=None,
) -> list[dict]:
    """Planned wanted pockets for display, with the same card payload as wishes."""
    if not wish_creation_enabled(task):
        return []
    candidates = unit_wish_candidates(
        db, user_id, task, rules,
        placement_overrides=placement_overrides,
        wish_overrides=wish_overrides,
        owned_keys=owned_keys,
    )
    if not candidates:
        return []
    language = get_tcgdex_display_language(db, user_id)
    rows = wish_payloads(db, candidates, language=language)
    by_slot = {(int(wish.page), int(wish.slot)): wish for wish in candidates}
    result = []
    for row in rows:
        try:
            key = (int(row.get("page")), int(row.get("slot")))
        except (TypeError, ValueError):
            continue
        candidate = by_slot.get(key)
        if candidate is None:
            continue
        result.append({
            **row,
            "binder_id": int(candidate.binder_id),
            "planned": True,
        })
    return result


def planned_wishes_for_tasks(db, user_id: int, tasks, rules=DEFAULT_RULES) -> None:
    """Attach planned wanted pockets to tasks, simulating earlier task effects.

    A slot filled or emptied by an earlier task in the same plan changes
    whether a later family task creates a wish there, and moving a copy onto
    a Special page changes whether that family member counts as owned. The dry
    run mirrors both effects in task order instead of reading the untouched
    database for every task.
    """
    placement_overrides = {}
    wish_overrides = {}
    special_pages = _special_pages_for_user(db, user_id, rules)

    items = {}
    owned_counts = {}
    item_by_attrs = {}
    item_rows = (
        db.query(
            Card, CollectionItem.id, CollectionItem.quantity,
            CollectionItem.variant, CollectionItem.condition, CollectionItem.lang,
        )
        .join(CollectionItem, CollectionItem.card_id == Card.id)
        .filter(CollectionItem.user_id == user_id, CollectionItem.quantity > 0)
        .all()
    )
    item_ids = [int(row[1]) for row in item_rows]
    item_special_counts = defaultdict(int)
    item_ordered_counts = defaultdict(int)
    ordered_pages = set()
    ordered_ranges = []
    if getattr(rules, "whole_families", False):
        ordered_pages, ordered_ranges = _ordered_context_for_user(db, user_id)
    if item_ids:
        placement_rows = (
            db.query(BinderCard.collection_item_id, BinderPlacement.binder_id, BinderPlacement.page)
            .join(BinderPlacement, BinderPlacement.binder_card_id == BinderCard.id)
            .filter(BinderCard.collection_item_id.in_(item_ids))
            .all()
        )
        for collection_item_id, binder_id, page in placement_rows:
            key = (int(binder_id), int(page))
            if key in special_pages:
                item_special_counts[int(collection_item_id)] += 1
            if ordered_pages and key in ordered_pages:
                item_ordered_counts[int(collection_item_id)] += 1
    def item_available(item):
        return item["special"] + item.get("ordered", 0) < item["quantity"]

    for card, collection_item_id, quantity, variant, condition, lang in item_rows:
        facts = card_facts(card, rules)
        if facts.line_id is None or facts.member_key is None:
            continue
        item_id = int(collection_item_id)
        ordered_count = (
            item_ordered_counts.get(item_id, 0)
            if _whole_family_qualifies(facts.line_id, ordered_ranges)
            else 0
        )
        item = {
            "key": (str(facts.line_id), str(facts.member_key)),
            "quantity": int(quantity or 0),
            "special": item_special_counts.get(item_id, 0),
            "ordered": ordered_count,
        }
        items[item_id] = item
        attrs = (str(card.id), variant, condition, lang)
        item_by_attrs.setdefault(attrs, []).append(item_id)
        if not item_available(item):
            continue
        owned_counts[item["key"]] = owned_counts.get(item["key"], 0) + 1

    def adjust_special(item_id, delta):
        item = items.get(int(item_id)) if item_id is not None else None
        if item is None or not delta:
            return
        before = item_available(item)
        item["special"] = max(0, item["special"] + delta)
        after = item_available(item)
        if before != after:
            owned_counts[item["key"]] = max(
                0, owned_counts.get(item["key"], 0) + (1 if after else -1),
            )

    def find_item_id(card):
        card = card if isinstance(card, dict) else {}
        attrs = (
            str(card.get("card_id") or card.get("id") or ""),
            card.get("variant"), card.get("condition"), card.get("lang") or "en",
        )
        matches = item_by_attrs.get(attrs) or []
        return matches[0] if matches else None

    def pocket_key(location):
        if not isinstance(location, dict) or location.get("kind") != "pocket":
            return None
        try:
            return (int(location["binder_id"]), int(location["page"]), int(location["slot"]))
        except (KeyError, TypeError, ValueError):
            return None

    def location_is_special(location, section=None):
        if section == "special":
            return True
        if not isinstance(location, dict) or location.get("kind") != "pocket":
            return False
        try:
            return (int(location["binder_id"]), int(location["page"])) in special_pages
        except (KeyError, TypeError, ValueError):
            return False

    def apply_move(item_id, source_location, dest_location, dest_section=None):
        if item_id is None:
            return
        source_special = location_is_special(source_location)
        dest_special = location_is_special(dest_location, dest_section)
        if source_special and not dest_special:
            adjust_special(item_id, -1)
        elif dest_special and not source_special:
            adjust_special(item_id, 1)

    for task in tasks or []:
        if not isinstance(task, dict):
            continue
        kind = str(task.get("kind") or "")
        target_key = pocket_key(task.get("to"))
        if kind == "move":
            copy = task.get("copy") if isinstance(task.get("copy"), dict) else {}
            item_id = copy.get("item_id")
            source_key = pocket_key(task.get("from"))
            if source_key is not None:
                placement_overrides[source_key] = False
            if target_key is not None:
                placement_overrides[target_key] = True
            apply_move(item_id, task.get("from"), task.get("to"), task.get("section"))
        elif kind == "swap":
            old_copy = task.get("copy") if isinstance(task.get("copy"), dict) else {}
            old_item_id = old_copy.get("item_id")
            if old_item_id is None:
                old_item_id = find_item_id(old_copy)
            source_key = pocket_key(task.get("from"))
            if source_key is not None:
                placement_overrides[source_key] = False
            if target_key is not None:
                placement_overrides[target_key] = True
            apply_move(old_item_id, task.get("from"), task.get("old_to"), None)
            card = task.get("card") if isinstance(task.get("card"), dict) else {}
            new_item_id = find_item_id(card)
            apply_move(new_item_id, {"kind": "not_placed"}, task.get("to"), task.get("section"))
        elif kind == "put":
            card = task.get("card") if isinstance(task.get("card"), dict) else {}
            new_item_id = find_item_id(card)
            apply_move(new_item_id, {"kind": "not_placed"}, task.get("to"), task.get("section"))
            if target_key is not None:
                placement_overrides[target_key] = True
        elif kind == "box":
            card = task.get("card") if isinstance(task.get("card"), dict) else {}
            new_item_id = find_item_id(card)
            apply_move(new_item_id, task.get("from") or {"kind": "not_placed"}, task.get("to"), None)
        if target_key is not None:
            wish_overrides[target_key] = False
        unit = task.get("unit") if isinstance(task.get("unit"), dict) else {}
        line_key = str(unit.get("line_id")) if unit.get("line_id") is not None else None
        owned_keys = {
            member_key
            for (line_id, member_key), count in owned_counts.items()
            if line_id == line_key and count > 0
        } if line_key is not None else set()
        payloads = task_wish_payloads(
            db, user_id, task, rules,
            placement_overrides=placement_overrides,
            wish_overrides=wish_overrides,
            owned_keys=owned_keys,
        )
        task["planned_wishes"] = payloads
        for wish in payloads:
            try:
                key = (int(wish["binder_id"]), int(wish["page"]), int(wish["slot"]))
            except (KeyError, TypeError, ValueError):
                continue
            wish_overrides[key] = True


def create_unit_wishes(db, user_id: int, task: dict, rules=DEFAULT_RULES) -> list[dict]:
    """Create wishes for missing members in the empty pockets of a placed family."""
    created = []
    for candidate in unit_wish_candidates(db, user_id, task, rules):
        wish = BinderWish(
            id=str(uuid.uuid4()),
            binder_id=candidate.binder_id,
            page=candidate.page,
            slot=candidate.slot,
            card_id=candidate.card_id,
            dex_id=candidate.dex_id,
            alternate_card_ids=candidate.alternate_card_ids,
            rule=candidate.rule,
            variant=candidate.variant,
            condition=candidate.condition,
        )
        db.add(wish)
        db.flush()
        created.append(_wish_snapshot(wish))
    return created


# ── validation helpers ────────────────────────────────────────────────────

def _conflict(code, message):
    raise SortMoveError(code, message)


def _binder_or_conflict(binders_by_id, binder_id, message):
    try:
        binder = binders_by_id.get(int(binder_id))
    except (TypeError, ValueError):
        binder = None
    if binder is None:
        _conflict("sort_source_missing", message)
    return binder


def _check_source_binder(binder):
    if bool(binder.sort_protected):
        _conflict("sort_protected", "That binder is protected, so its cards cannot be moved.")
    if (binder.binder_type or "collection") not in {"collection"}:
        _conflict("sort_source_missing", "That source list is not a collection binder.")


def _live_unplaced_in_binder(db, item_id, binder_id, kind="hold"):
    rows = (
        db.query(BinderCard)
        .filter(
            BinderCard.binder_id == int(binder_id),
            BinderCard.collection_item_id == int(item_id),
        )
        .order_by(BinderCard.id.asc())
        .all()
    )
    if not rows:
        _conflict("sort_not_in_binder", "The card is no longer in the starting binder.")
    row = rows[0]
    placed, quantity = _unplaced_count(db, row)
    if placed >= quantity:
        _conflict("sort_not_in_binder", "The card has no unplaced copy in the starting binder.")
    return _location(kind, binder_id, row=row, placement=None)


def _page_is_ordered(binder, page):
    marks = binder.page_sections if isinstance(binder.page_sections, dict) else {}
    mark = marks.get(str(page))
    if mark is None:
        mark = marks.get(page)
    return mark == "ordered"


def _live_copy_location(db, item_id, expected, binders_by_id, user_id=None, *, allow_ordered=False):
    expected = dict(expected or {})
    kind = str(expected.get("kind") or "none")
    if kind == "none":
        item = (
            db.query(CollectionItem)
            .filter(CollectionItem.id == int(item_id))
            .populate_existing()
            .first()
        )
        if item is None:
            _conflict("sort_location_changed", "The old copy no longer exists.")
        if user_id is not None:
            allocated = collection_binder_allocation_counts(
                db, user_id, [int(item_id)],
            ).get(int(item_id), 0)
            if int(item.quantity or 0) - int(allocated) < 1:
                _conflict(
                    "sort_location_changed",
                    "The copy is no longer loose. Nothing was changed.",
                )
        return {"kind": "none"}
    binder_id = expected.get("binder_id")
    binder = _binder_or_conflict(
        binders_by_id, binder_id, "The card is no longer where the plan expects it.",
    )
    _check_source_binder(binder)
    rows = (
        db.query(BinderCard)
        .filter(
            BinderCard.binder_id == int(binder_id),
            BinderCard.collection_item_id == int(item_id),
        )
        .order_by(BinderCard.id.asc())
        .all()
    )
    if kind == "pocket":
        placement = None
        placement_id = expected.get("placement_id")
        if placement_id is not None:
            placement = (
                db.query(BinderPlacement)
                .filter(
                    BinderPlacement.id == str(placement_id),
                    BinderPlacement.binder_id == int(binder_id),
                )
                .first()
            )
        else:
            page = expected.get("page")
            slot = expected.get("slot")
            if page is not None and slot is not None:
                placement = (
                    db.query(BinderPlacement)
                    .filter(
                        BinderPlacement.binder_id == int(binder_id),
                        BinderPlacement.page == int(page),
                        BinderPlacement.slot == int(slot),
                    )
                    .first()
                )
        if placement is None:
            _conflict("sort_location_changed", "The card is no longer where the plan expects it.")
        if expected.get("page") is not None and int(placement.page) != int(expected["page"]):
            _conflict("sort_location_changed", "The card is no longer where the plan expects it.")
        if expected.get("slot") is not None and int(placement.slot) != int(expected["slot"]):
            _conflict("sort_location_changed", "The card is no longer where the plan expects it.")
        row = next((r for r in rows if int(r.id) == int(placement.binder_card_id)), None)
        if row is None:
            _conflict("sort_location_changed", "The card is no longer where the plan expects it.")
        if expected.get("binder_card_id") is not None and int(row.id) != int(expected["binder_card_id"]):
            _conflict("sort_location_changed", "The card is no longer where the plan expects it.")
        if _page_is_ordered(binder, placement.page) and not allow_ordered:
            _conflict("sort_ordered", "Cards in an ordered section cannot be moved out.")
        return _location("pocket", binder_id, row=row, placement=placement)
    if kind in {"box", "not_placed"}:
        if not rows:
            _conflict("sort_location_changed", "The card is no longer where the plan expects it.")
        expected_row_id = expected.get("binder_card_id")
        row = (
            next((r for r in rows if int(r.id) == int(expected_row_id)), None)
            if expected_row_id is not None
            else rows[0]
        )
        if row is None:
            _conflict("sort_location_changed", "The card is no longer where the plan expects it.")
        placed, quantity = _unplaced_count(db, row)
        if placed >= quantity:
            _conflict("sort_location_changed", "The card is no longer where the plan expects it.")
        return _location(kind, binder_id, row=row, placement=None)
    _conflict("sort_location_changed", "The card is no longer where the plan expects it.")


def _target_location(db, to_location, binders_by_id, *, allow_occupied_by=None, required_section=None, rules=DEFAULT_RULES):
    to_location = dict(to_location or {})
    kind = str(to_location.get("kind") or "none")
    binder_id = to_location.get("binder_id")
    binder = _binder_or_conflict(
        binders_by_id, binder_id, "The destination binder no longer exists.",
    )
    if kind == "pocket":
        page = to_location.get("page")
        slot = to_location.get("slot")
        if page is None or slot is None:
            _conflict("sort_target_missing", "The destination pocket is missing.")
        page, slot = int(page), int(slot)
        if not (binder.layout_pages and binder.layout_rows and binder.layout_columns):
            _conflict("sort_target_missing", "The destination binder no longer has pages.")
        if page < 1 or page > int(binder.layout_pages):
            _conflict("sort_target_missing", "The destination page no longer exists.")
        if slot < 1 or slot > int(binder.layout_rows) * int(binder.layout_columns):
            _conflict("sort_target_missing", "The destination pocket no longer exists.")
        marks = binder.page_sections if isinstance(binder.page_sections, dict) else {}
        marked = marks.get(str(page)) if marks.get(str(page)) is not None else marks.get(page)
        if marked == "ordered" and required_section != "ordered":
            _conflict(
                "sort_page_unmarked",
                "That page is no longer marked for this section. Nothing was changed.",
            )
        if required_section is not None:
            if effective_mark(marked, rules) != required_section:
                _conflict(
                    "sort_page_unmarked",
                    "That page is no longer marked for this section. Nothing was changed.",
                )
        occupant = (
            db.query(BinderPlacement)
            .filter(
                BinderPlacement.binder_id == int(binder_id),
                BinderPlacement.page == page,
                BinderPlacement.slot == slot,
            )
            .first()
        )
        if occupant is not None and occupant is not allow_occupied_by:
            if (
                allow_occupied_by is None
                or str(occupant.id) != str(getattr(allow_occupied_by, "id", allow_occupied_by))
            ):
                _conflict("pocket_taken", "That pocket is no longer empty. Nothing was changed.")
        return {"kind": "pocket", "binder_id": int(binder_id), "page": page, "slot": slot}
    if kind in {"box", "not_placed", "hold"}:
        if (binder.binder_type or "collection") != "collection":
            _conflict("sort_target_missing", "The destination list is not a collection binder.")
        return {"kind": kind, "binder_id": int(binder_id)}
    _conflict("sort_target_missing", "Unsupported destination for a card.")


def _task_item_ids(db, user_id, job_id, task, plan):
    """The collection item ids a task may touch."""
    ids = set()
    copy_info = task.get("copy") if isinstance(task.get("copy"), dict) else None
    if copy_info and copy_info.get("item_id") is not None:
        ids.add(int(copy_info["item_id"]))
    card_info = task.get("card") if isinstance(task.get("card"), dict) else None
    if card_info and card_info.get("copy_id") and card_info.get("item_id") is not None:
        ids.add(int(card_info["item_id"]))
    item_id = task.get("item_id")
    if item_id is not None and job_id is not None:
        scan_item = (
            db.query(ScanJobItem)
            .filter(ScanJobItem.id == int(item_id), ScanJobItem.job_id == int(job_id))
            .first()
        )
        if scan_item is not None:
            outcome = scan_item.review_outcome if isinstance(scan_item.review_outcome, dict) else {}
            undo = outcome.get("undo") if isinstance(outcome.get("undo"), dict) else {}
            collection = undo.get("collection") if isinstance(undo.get("collection"), dict) else {}
            if collection.get("item_id") is not None:
                ids.add(int(collection["item_id"]))
    # A swap or move task may name an old copy whose allocation is in another binder.
    for source in (task.get("from"), task.get("old_to"), task.get("to")):
        if isinstance(source, dict) and source.get("binder_card_id") is not None:
            row = db.query(BinderCard).filter(BinderCard.id == int(source["binder_card_id"])).first()
            if row is not None and row.collection_item_id is not None:
                ids.add(int(row.collection_item_id))
    return ids


def _task_binder_ids(task, setup, plan):
    ids = set()
    for location in (task.get("from"), task.get("to"), task.get("old_to")):
        if isinstance(location, dict) and location.get("binder_id") is not None:
            ids.add(int(location["binder_id"]))
    copy_info = task.get("copy") if isinstance(task.get("copy"), dict) else None
    if copy_info and isinstance(copy_info.get("location"), dict):
        location = copy_info["location"]
        if location.get("binder_id") is not None:
            ids.add(int(location["binder_id"]))
    card_info = task.get("card") if isinstance(task.get("card"), dict) else None
    if card_info and card_info.get("copy_id") and isinstance(card_info.get("location"), dict):
        location = card_info["location"]
        if location.get("binder_id") is not None:
            ids.add(int(location["binder_id"]))
    for key in ("holdBinderId", "boxBinderId"):
        if plan.get(key) is not None:
            ids.add(int(plan[key]))
        if setup.get(key) is not None:
            ids.add(int(setup[key]))
    return {binder_id for binder_id in ids if binder_id > 0}


def _lock_task(db, user_id, job_id, task, setup, plan):
    binder_ids = sorted(_task_binder_ids(task, setup, plan))
    binders = []
    if binder_ids:
        binders = (
            db.query(Binder)
            .filter(Binder.id.in_(binder_ids), Binder.user_id == user_id)
            .order_by(Binder.id.asc())
            .with_for_update(of=Binder)
            .populate_existing()
            .all()
        )
    binders_by_id = {int(binder.id): binder for binder in binders}
    item_ids = sorted(_task_item_ids(db, user_id, job_id, task, plan))
    items = []
    if item_ids:
        items = (
            db.query(CollectionItem)
            .filter(CollectionItem.id.in_(item_ids), CollectionItem.user_id == user_id)
            .order_by(CollectionItem.id.asc())
            .with_for_update(of=CollectionItem)
            .populate_existing()
            .all()
        )
    return binders_by_id, {int(item.id): item for item in items}


def _unit_wishes_present(task):
    unit = task.get("unit")
    if isinstance(unit, dict) and unit.get("is_family"):
        return True
    return False


def _tick_instructions(db, user_id, job_id, task, setup, plan, binders_by_id, items_by_id, rules=None):
    kind = str(task.get("kind") or "")
    rules = rules if rules is not None else rules_of(setup)
    hold_binder_id = plan.get("holdBinderId")
    if hold_binder_id is None:
        hold_binder_id = setup.get("holdBinderId")
    hold_binder = _binder_or_conflict(
        binders_by_id, hold_binder_id, "The starting binder no longer exists.",
    )
    _check_source_binder(hold_binder)

    def new_item_location():
        item_id = task.get("item_id")
        if item_id is None:
            _conflict("sort_task_missing", "This task has no scanned card.")
        if job_id is None:
            _conflict("sort_task_missing", "This task is not part of a scan.")
        scan_item = (
            db.query(ScanJobItem)
            .filter(ScanJobItem.id == int(item_id), ScanJobItem.job_id == int(job_id))
            .first()
        )
        outcome = scan_item.review_outcome if scan_item is not None and isinstance(scan_item.review_outcome, dict) else {}
        undo = outcome.get("undo") if isinstance(outcome.get("undo"), dict) else {}
        collection = undo.get("collection") if isinstance(undo.get("collection"), dict) else {}
        collection_item_id = collection.get("item_id")
        if collection_item_id is None or int(collection_item_id) not in items_by_id:
            _conflict("sort_not_in_binder", "The card is no longer in the starting binder.")
        if outcome.get("result") != "added":
            _conflict("sort_not_in_binder", "The card is not actually in the starting binder.")
        item = items_by_id[int(collection_item_id)]
        if item.card_id != task.get("card_id"):
            _conflict("sort_not_in_binder", "The card in the starting binder is not this card.")
        source = _live_unplaced_in_binder(db, item.id, int(hold_binder_id), kind="hold")
        return int(collection_item_id), source

    if kind == "put":
        item_id, source = new_item_location()
        target = _target_location(
            db, task.get("to"), binders_by_id,
            required_section=None if task.get("wanted") else task.get("section"),
            rules=rules,
        )
        return [{"item_id": item_id, "from": source, "to": target}]
    if kind == "box":
        item_id, source = new_item_location()
        target = _target_location(db, task.get("to"), binders_by_id)
        return [{"item_id": item_id, "from": source, "to": target}]
    if kind == "move":
        copy_info = task.get("copy") if isinstance(task.get("copy"), dict) else {}
        item_id = copy_info.get("item_id")
        if item_id is None:
            _conflict("sort_task_missing", "This task has no owned copy.")
        expected_from = task.get("from") or copy_info.get("location") or {}
        source = _live_copy_location(
            db, int(item_id), expected_from, binders_by_id, user_id=user_id,
        )
        target = _target_location(
            db, task.get("to"), binders_by_id,
            required_section=None if task.get("wanted") else task.get("section"),
            rules=rules,
        )
        return [{"item_id": int(item_id), "from": source, "to": target}]
    if kind == "swap":
        copy_info = task.get("copy") if isinstance(task.get("copy"), dict) else {}
        old_item_id = copy_info.get("item_id")
        if old_item_id is None:
            _conflict("sort_task_missing", "This swap has no old copy.")
        if job_id is None and task.get("item_id") is None:
            card_info = task.get("card") if isinstance(task.get("card"), dict) else {}
            if not card_info.get("copy_id") or card_info.get("item_id") is None:
                _conflict("sort_task_missing", "This swap has no incoming copy.")
            new_item_id = int(card_info["item_id"])
            new_source = _live_copy_location(
                db, new_item_id, card_info.get("location") or {},
                binders_by_id, user_id=user_id,
            )
        else:
            new_item_id, new_source = new_item_location()
        expected_from = task.get("from") or copy_info.get("location") or {}
        old_from = dict(expected_from)
        if str(old_from.get("kind") or "none") == "none":
            old_item = items_by_id.get(int(old_item_id))
            if old_item is None:
                _conflict("sort_location_changed", "The old copy no longer exists.")
            allocated = collection_binder_allocation_counts(db, user_id, [int(old_item_id)]).get(int(old_item_id), 0)
            if int(old_item.quantity or 0) - allocated < 1:
                _conflict("sort_location_changed", "The old copy is no longer loose.")
            old_source = {"kind": "none"}
            old_move = {
                "item_id": int(old_item_id),
                "from": old_source,
                "to": {"kind": "hold", "binder_id": int(hold_binder_id)},
            }
        else:
            allow_ordered = bool(
                isinstance(task.get("ordered"), dict)
                and task["ordered"].get("upgrade")
            )
            old_source = _live_copy_location(
                db, int(old_item_id), old_from, binders_by_id, user_id=user_id,
                allow_ordered=allow_ordered,
            )
            old_move = {
                "item_id": int(old_item_id),
                "from": old_source,
                "to": {"kind": "hold", "binder_id": int(hold_binder_id)},
            }
        target_plan = task.get("to") or {}
        old_kind = old_source.get("kind")
        old_pocket = None
        if old_kind == "pocket":
            try:
                old_pocket = (
                    int(old_source["binder_id"]),
                    int(old_source["page"]),
                    int(old_source["slot"]),
                )
            except (KeyError, TypeError, ValueError):
                old_pocket = None
        planned_pocket = None
        if target_plan.get("kind") == "pocket":
            try:
                planned_pocket = (
                    int(target_plan["binder_id"]),
                    int(target_plan["page"]),
                    int(target_plan["slot"]),
                )
            except (KeyError, TypeError, ValueError):
                planned_pocket = None
        if old_kind == "pocket" and old_pocket is not None and planned_pocket == old_pocket:
            # The slot is occupied by the old copy until the first move frees it.
            target = {
                "kind": "pocket",
                "binder_id": old_pocket[0],
                "page": old_pocket[1],
                "slot": old_pocket[2],
            }
            binder = binders_by_id.get(int(target["binder_id"]))
            if binder is None:
                _conflict("sort_target_missing", "The destination binder no longer exists.")
            if not (binder.layout_pages and binder.layout_rows and binder.layout_columns):
                _conflict("sort_target_missing", "The destination binder no longer has pages.")
            if not (1 <= target["page"] <= int(binder.layout_pages)) or not (
                1 <= target["slot"] <= int(binder.layout_rows) * int(binder.layout_columns)
            ):
                _conflict("sort_target_missing", "The destination pocket no longer exists.")
        elif target_plan.get("kind") == "pocket":
            target = _target_location(
                db, target_plan, binders_by_id, required_section=task.get("section"),
                rules=rules,
            )
        elif old_kind in {"box", "not_placed"} and target_plan.get("kind") == old_kind:
            target = {
                "kind": old_kind,
                "binder_id": int(old_source["binder_id"]),
            }
            _binder_or_conflict(
                binders_by_id, target["binder_id"], "The destination binder no longer exists.",
            )
        else:
            target = _target_location(
                db, target_plan, binders_by_id, required_section=task.get("section"),
                rules=rules,
            )
        new_move = {"item_id": int(new_item_id), "from": new_source, "to": target}
        return [old_move, new_move]
    _conflict("sort_task_missing", "This sort task cannot be moved.")


def _tick_touch_keys(tick_record):
    pairs = set()
    card_pairs = set()
    for move in tick_record.get("moves") or []:
        for states in (move.get("before_states"), move.get("after_states")):
            for entry in states or []:
                pairs.add((int(entry["binder_id"]), int(entry["item_id"])))
        for location in (move.get("from"), move.get("to")):
            if isinstance(location, dict) and location.get("binder_id") is not None:
                card_pairs.add((int(location["binder_id"]), str(move.get("card_id"))))
    return pairs, card_pairs


def _later_tick_touched(ticks, task_id, tick_record, binder_id, item_id):
    if not isinstance(ticks, dict):
        return False
    ids = list(ticks.keys())
    if task_id not in ids:
        return False
    index = ids.index(task_id)
    current_pairs, current_cards = _tick_touch_keys(tick_record)
    pair = (int(binder_id), int(item_id))
    current_cards_here = {card for binder, card in current_cards if binder == int(binder_id)}
    for other_id in ids[index + 1:]:
        other = ticks.get(other_id)
        if not isinstance(other, dict):
            continue
        other_pairs, other_cards = _tick_touch_keys(other)
        if pair in current_pairs and pair in other_pairs:
            return True
        if any(binder == int(binder_id) and card in current_cards_here for binder, card in other_cards):
            return True
    return False


def _validate_untick(db, tick_record, ticks=None, task_id=None):
    moves = tick_record.get("moves")
    if not isinstance(moves, list) or not moves:
        _conflict("sort_tick_missing", "This tick has no move record.")
    # Every touched binder/item must still be exactly as the tick left it.
    final_after = {}
    for move in moves:
        final_after.update(_state_map(move.get("after_states")))
    for (binder_id, item_id), rows in final_after.items():
        live = snapshot_allocation(db, binder_id, item_id)
        if live != rows:
            if _later_tick_touched(ticks, task_id, tick_record, binder_id, item_id):
                _conflict(
                    "sort_location_changed",
                    "A later tick changed another copy of this card. Untick the later tick first; nothing was changed.",
                )
            _conflict(
                "sort_location_changed",
                "A card has moved since you ticked it. Untick is not available; nothing was changed.",
            )
    # Simulate the old slots becoming free while reversing the moves in order.
    affected_binders = set()
    for move in moves:
        for states in (move.get("before_states"), move.get("after_states")):
            for entry in states or []:
                affected_binders.add(int(entry["binder_id"]))
    occupancy = {}
    if affected_binders:
        for placement in (
            db.query(BinderPlacement)
            .filter(BinderPlacement.binder_id.in_(sorted(affected_binders)))
            .all()
        ):
            occupancy[(int(placement.binder_id), int(placement.page), int(placement.slot))] = str(placement.id)
    for move in reversed(moves):
        for entry in move.get("after_states") or []:
            for row in entry.get("rows") or []:
                for placement in row.get("placements") or []:
                    occupancy.pop(
                        (int(placement["binder_id"]), int(placement["page"]), int(placement["slot"])),
                        None,
                    )
        for entry in move.get("before_states") or []:
            for row in entry.get("rows") or []:
                for placement in row.get("placements") or []:
                    key = (int(placement["binder_id"]), int(placement["page"]), int(placement["slot"]))
                    existing = occupancy.get(key)
                    if existing is not None and existing != str(placement["id"]):
                        _conflict(
                            "old_location_taken",
                            "The old place for a card is no longer free. Nothing was changed.",
                        )
                    occupancy[key] = str(placement["id"])
    # Dropped wishes must be restorable to their exact slot.
    for snapshot in tick_record.get("dropped_wishes") or []:
        existing = _live_wish(db, snapshot["binder_id"], snapshot["page"], snapshot["slot"])
        if existing is not None:
            live = _wish_snapshot(existing)
            if live != snapshot:
                _conflict(
                    "wish_conflict",
                    "A pocket this sort changed now has another wish. Nothing was changed.",
                )


def _reverse_tick(db, tick_record):
    moves = tick_record.get("moves") or []
    for move in reversed(moves):
        restore_allocation_states(db, list(move.get("before_states") or []))
    created = tick_record.get("created_wishes") or []
    for snapshot in created:
        wish = db.query(BinderWish).filter(BinderWish.id == snapshot["id"]).first()
        if wish is not None and _wish_snapshot(wish) == snapshot:
            db.delete(wish)
    db.flush()
    for snapshot in tick_record.get("dropped_wishes") or []:
        existing = _live_wish(db, snapshot["binder_id"], snapshot["page"], snapshot["slot"])
        if existing is None:
            _add_wish_from_snapshot(db, snapshot)
    db.flush()


def _bump_touched_binders(db, binders_by_id, binder_ids):
    for binder_id in sorted({int(value) for value in (binder_ids or set())}):
        binder = binders_by_id.get(int(binder_id))
        if binder is None:
            continue
        binder.layout_revision = int(binder.layout_revision or 0) + 1
        binder.layout_undo = None
        binder.updated_at = _utcnow()
    db.flush()


def _touched_binders_from_moves(moves, extra=()):
    touched = set(int(value) for value in (extra or []) if value is not None)
    for move in moves or []:
        for location in (move.get("from"), move.get("to")):
            if isinstance(location, dict) and location.get("binder_id") is not None:
                touched.add(int(location["binder_id"]))
        for states in (move.get("before_states"), move.get("after_states")):
            for entry in states or []:
                touched.add(int(entry["binder_id"]))
    return touched


def apply_tick(db, user_id: int, job_id: int | None, state: dict, setup: dict, task: dict, on: bool) -> tuple[dict, bool]:
    """Apply one tick or untick inside the caller's locked transaction.

    The caller takes the user allocation lock and job row lock first. This
    function locks binders by id, then collection rows, checks everything
    under those locks, and returns (new_state, changed).
    """
    rules = rules_of(setup)
    updated = copy.deepcopy(state)
    plan = updated.get("plan") if isinstance(updated.get("plan"), dict) else {}
    ticks = dict(updated.get("ticks") or {})
    task_id = str(task.get("id"))
    if on and task_id in ticks:
        return updated, False
    if not on and task_id not in ticks:
        return updated, False

    binders_by_id, items_by_id = _lock_task(db, user_id, job_id, task, setup, plan)

    if on:
        instructions = _tick_instructions(
            db, user_id, job_id, task, setup, plan, binders_by_id, items_by_id,
            rules=rules,
        )
        # A pocket wish may only be dropped for the member this task places.
        for instruction in instructions:
            target = instruction.get("to") or {}
            if target.get("kind") == "pocket":
                wish = _live_wish(db, target["binder_id"], target["page"], target["slot"])
                if task.get("wanted"):
                    if wish is None or not wish_matches_task_card(db, wish, task, rules):
                        _conflict(
                            "wish_conflict",
                            "That pocket no longer has the wish this card fills. Nothing was changed.",
                        )
                elif wish is not None and not wish_matches_task_member(
                    db, wish, task, slot=target.get("slot"), rules=rules,
                ):
                    _conflict(
                        "wish_conflict",
                        "That pocket now has a different wish. Nothing was changed.",
                    )
        moves = []
        dropped_wishes = []
        for instruction in instructions:
            target = instruction.get("to") or {}
            if target.get("kind") == "pocket":
                wish = _live_wish(db, target["binder_id"], target["page"], target["slot"])
                if wish is not None:
                    dropped_wishes.append(_wish_snapshot(wish))
                    db.delete(wish)
                    db.flush()
            record = move_one_copy(
                db, instruction["item_id"], instruction["from"], instruction["to"],
            )
            moves.append(record)
        created_wishes = []
        if str(task.get("kind") or "") == "put" or task.get("make_wishes") is True:
            created_wishes = create_unit_wishes(db, user_id, task, rules)
        touched = _touched_binders_from_moves(moves, extra=(plan.get("holdBinderId"), plan.get("boxBinderId")))
        _bump_touched_binders(db, binders_by_id, touched)
        now = _utcnow()
        ticks[task_id] = {
            "task_id": task_id,
            "kind": task.get("kind"),
            "on": True,
            "at": now.isoformat(),
            "before": [
                {"item_id": move["item_id"], "card_id": move["card_id"], "location": move["from"]}
                for move in moves
            ],
            "after": [
                {"item_id": move["item_id"], "card_id": move["card_id"], "location": move["to"]}
                for move in moves
            ],
            "locations": [
                {
                    "item_id": move["item_id"], "card_id": move["card_id"],
                    "from": move["from"], "to": move["to"],
                }
                for move in moves
            ],
            "moves": moves,
            "dropped_wishes": dropped_wishes,
            "created_wishes": created_wishes,
            "touched_binders": sorted(touched),
        }
        updated["ticks"] = ticks
        return updated, True

    tick_record = ticks[task_id]
    _validate_untick(db, tick_record, ticks=ticks, task_id=task_id)
    _reverse_tick(db, tick_record)
    touched = {int(value) for value in (tick_record.get("touched_binders") or [])}
    for move in tick_record.get("moves") or []:
        for location in (move.get("from"), move.get("to")):
            if isinstance(location, dict) and location.get("binder_id") is not None:
                touched.add(int(location["binder_id"]))
    _bump_touched_binders(db, binders_by_id, touched)
    ticks.pop(task_id, None)
    updated["ticks"] = ticks
    return updated, True
