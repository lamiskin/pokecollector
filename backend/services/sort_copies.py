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
        def __init__(self, binder_id, name, binder_type, sort_protected):
            self.id = binder_id
            self.name = name
            self.binder_type = binder_type
            self.sort_protected = sort_protected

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
                binder_id, binder_name, binder_type, sort_protected,
            ) = allocation
            quantity_for_entry = stored_binder_quantity(required_quantity)
            allocated_total += quantity_for_entry
            if start_binder_id is not None and int(binder_id) == int(start_binder_id):
                continue
            binder = _Binder(binder_id, binder_name, binder_type, sort_protected)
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
                    "movable": location["kind"] in MOVABLE_KINDS,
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
                    "movable": location["kind"] in MOVABLE_KINDS,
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


def copies_for_card(copies: list[dict], card, section: str | None = None) -> list[dict]:
    """Copies of the same card (printing for Supporters), wherever they are kept."""
    from services.card_sections import classify

    resolved_section = section if section is not None else (
        classify(card).section if card is not None else None
    )
    if card is not None and resolved_section == "supporters":
        card_id = str(getattr(card, "id", ""))
        return [copy for copy in copies if str(copy.get("card_id")) == card_id]
    lang = getattr(card, "lang", None)
    name = getattr(card, "name", None)
    return [
        copy for copy in copies
        if same_name_values(copy.get("lang"), copy.get("name"), lang, name)
    ]


def find_copy(copies: list[dict], copy_id: str | None) -> dict | None:
    if not copy_id:
        return None
    return next((copy for copy in copies if copy.get("copy_id") == copy_id), None)
