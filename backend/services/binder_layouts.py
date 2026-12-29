"""Physical pockets overlay reserved binder quantities; the tray is a subtraction.

All writes take the existing user-allocation lock first. Revisions combine a
monotonic layout counter and the membership/inventory snapshot, so gallery edits
also invalidate pending moves and undo without requiring a second inventory model.
"""
import datetime
import hashlib
import json
import uuid
from collections import Counter, defaultdict

from fastapi import HTTPException
from sqlalchemy import or_
from sqlalchemy.orm import joinedload

from models import Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionCardPhoto, CollectionItem, User, WishlistItem
from services.binder_allocations import (
    collection_binder_allocation_counts, lock_user_card_allocations, stored_binder_quantity,
)
from services.binder_wishes import binder_wishes, can_want_set, restore_wish, wish_matches, wish_payloads, wish_values
from services.display_language import get_tcgdex_display_language
from services.product_sources import product_sources_by_collection_item


def owned_binder(db, user_id, binder_id, *, write=False):
    if write:
        lock_user_card_allocations(db, user_id)
    query = db.query(Binder).filter(Binder.id == binder_id, Binder.user_id == user_id)
    if write:
        query = query.populate_existing().with_for_update(of=Binder)
    binder = query.first()
    if not binder:
        raise HTTPException(404, "Binder not found")
    if (binder.binder_type or "collection") != "collection":
        raise HTTPException(409, "Physical layouts are available only for collection binders")
    return binder


def layout_metadata(binder):
    return ({"page_count": binder.layout_pages, "rows": binder.layout_rows, "columns": binder.layout_columns,
             "first_page_single": bool(binder.layout_first_page_single)}
            if binder.layout_pages is not None else None)


def _entries(db, binder):
    return db.query(BinderCard).options(
        joinedload(BinderCard.card), joinedload(BinderCard.collection_item),
    ).filter(BinderCard.binder_id == binder.id).order_by(BinderCard.id).populate_existing().all()


def _placements(db, binder):
    return db.query(BinderPlacement).filter(BinderPlacement.binder_id == binder.id).order_by(
        BinderPlacement.page, BinderPlacement.slot,
    ).populate_existing().all()


def _placement_dict(p, entries):
    return {"id": p.id, "binder_card_id": p.binder_card_id,
            "card_id": entries[p.binder_card_id].card_id, "page": p.page, "slot": p.slot}


def _snapshot(db, binder, entries, placements):
    by_id = {entry.id: entry for entry in entries}
    return {
        "layout": layout_metadata(binder),
        "placements": [_placement_dict(p, by_id) for p in placements],
        "wishes": [wish_values(wish) for wish in binder_wishes(db, binder.id)],
        "memberships": [{"id": e.id, "card_id": e.card_id, "collection_item_id": e.collection_item_id,
                         "quantity": stored_binder_quantity(e.required_quantity),
                         "owned_quantity": e.collection_item.quantity if e.collection_item else None,
                         "owned_card_id": e.collection_item.card_id if e.collection_item else None,
                         "owned_user_id": e.collection_item.user_id if e.collection_item else None}
                        for e in entries],
    }


def _revision(binder, snapshot):
    value = {"counter": binder.layout_revision or 0, **snapshot}
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _owner_scan_photo_card_ids(db, user_id, card_ids):
    """Owner photo presence per card, selecting only the key to avoid loading bytes."""
    values = [card_id for card_id in card_ids if card_id]
    if not values:
        return set()
    with_photos = set()
    for start in range(0, len(values), 500):
        rows = db.query(CollectionCardPhoto.card_id).filter(
            CollectionCardPhoto.user_id == user_id,
            CollectionCardPhoto.card_id.in_(values[start:start + 500]),
        ).all()
        with_photos.update(row[0] for row in rows)
    return with_photos


def layout_state(db, binder, *, public=False):
    entries = _entries(db, binder)
    placements = _placements(db, binder)
    counts = Counter(p.binder_card_id for p in placements)
    by_id = {entry.id: entry for entry in entries}
    scan_photos = (set() if public
                   else _owner_scan_photo_card_ids(db, binder.user_id, [entry.card_id for entry in entries]))
    payload = {"binder_id": binder.id, "layout": layout_metadata(binder),
               "placements": [_placement_dict(p, by_id) for p in placements], "entries": []}
    # The tray lists entries in the order the cards joined the binder (a scan
    # dates its entry by when it was scanned), so placing the top unplaced
    # card each time fills pockets in scanning order. The revision keeps its
    # id order, so this ordering never invalidates a pending undo.
    for entry in sorted(entries, key=lambda e: (e.added_at is None, e.added_at or datetime.datetime.min, e.id)):
        card, item = entry.card, entry.collection_item
        resolved = bool(item and item.user_id == binder.user_id and item.card_id == entry.card_id)
        quantity = stored_binder_quantity(entry.required_quantity)
        row = {"binder_card_id": entry.id, "card_id": entry.card_id,
               "name": card.name if card else entry.card_id,
               "quantity": quantity, "unplaced_quantity": quantity - counts[entry.id],
               # Catalogue identity only (already visible in public image URLs); the
               # pocket needs it to resolve the same foil/effect map as elsewhere.
               "tcg_card_id": card.tcg_card_id if card else None,
               "lang": card.lang if card else None, "unresolved": not resolved}
        if public:
            # Never serialize collection ids, conditions, purchase data, scan
            # photos, or raw private/custom image URLs into the shared surface.
            from services.public_profile import _public_card_image_url
            image = _public_card_image_url(entry.card_id)
            row.update(images_small=image, images_large=image)
        else:
            row.update(images_small=card.images_small if card else None,
                       images_large=card.images_large if card else None,
                       collection_item_id=item.id if resolved else None,
                       # Private only: what the owner still owns, so the workspace can
                       # offer "remove this copy from the collection too".
                       owned_quantity=int(item.quantity or 0) if resolved else None,
                       variant=item.variant if resolved else None,
                       condition=item.condition if resolved else None,
                       has_scan_photo=entry.card_id in scan_photos)
        payload["entries"].append(row)
    payload["wishes"] = _wish_rows(db, binder, public)
    payload["placed_count"] = len(placements)
    payload["unplaced_count"] = sum(e["unplaced_quantity"] for e in payload["entries"])
    if not public:
        revision = _revision(binder, _snapshot(db, binder, entries, placements))
        payload.update(revision=revision, can_undo=bool(binder.layout_undo and binder.layout_undo.get("expected") == revision))
    return payload


def _wish_rows(db, binder, public):
    if public and not binder.show_wishes:
        return []
    wishes = binder_wishes(db, binder.id)
    if public:
        # Manual cards stay private, as they do on the public wishlist.
        return wish_payloads(db, wishes, public=True)
    if not wishes:
        return []
    language = get_tcgdex_display_language(db, binder.user_id)
    matches = wish_matches(db, binder.user_id, wishes)
    return [{**row, "matches": matches[row["id"]]} for row in wish_payloads(db, wishes, language=language)]


def _check_revision(binder, snapshot, expected):
    if expected != _revision(binder, snapshot):
        raise HTTPException(409, "The binder changed. Refresh its locations and review the move before trying again.")


def _start_write(db, user_id, binder_id, expected):
    binder = owned_binder(db, user_id, binder_id, write=True)
    entries, placements = _entries(db, binder), _placements(db, binder)
    before = _snapshot(db, binder, entries, placements)
    _check_revision(binder, before, expected)
    return binder, entries, placements, before


def _finish(db, binder, before, *, membership=None, wishlist_item_id=None):
    """Save one write and its undo token.

    `membership` names the one binder copy the write added or removed, so undo
    can reverse that as well as replaying the placements. `wishlist_item_id` is
    the wishlist row a new wish created.
    """
    binder.layout_revision = (binder.layout_revision or 0) + 1
    binder.updated_at = datetime.datetime.utcnow()
    db.flush()
    # PostgreSQL also advances the counter for direct membership/placement
    # writes. Read the final trigger-updated value before issuing an undo token.
    db.refresh(binder)
    payload = layout_state(db, binder)
    binder.layout_undo = {"before": before, "expected": payload["revision"],
                          **({"membership": membership} if membership else {}),
                          **({"wishlist_item_id": wishlist_item_id} if wishlist_item_id else {})}
    payload["can_undo"] = True
    db.commit()
    return payload


def _new_layout(request):
    return ({"page_count": request.page_count, "rows": request.rows, "columns": request.columns,
             "first_page_single": bool(request.first_page_single)}
            if request.page_count is not None else None)


def _affected(binder, placements, layout):
    geometry_changed = layout and (layout["rows"] != binder.layout_rows or layout["columns"] != binder.layout_columns)
    # Changing geometry returns every placed copy to the tray, even if its old
    # numeric slot would fit. Interpreting it under a new grid would renumber it.
    return [p for p in placements if not layout or geometry_changed or p.page > layout["page_count"]]


def _affected_wishes(db, binder, layout):
    geometry_changed = layout and (layout["rows"] != binder.layout_rows or layout["columns"] != binder.layout_columns)
    return [wish for wish in binder_wishes(db, binder.id)
            if not layout or geometry_changed or wish.page > layout["page_count"]]


def preview_layout(db, binder, request):
    entries, placements = _entries(db, binder), _placements(db, binder)
    by_id = {e.id: e for e in entries}
    layout = _new_layout(request)
    affected = [{**_placement_dict(p, by_id), "name": by_id[p.binder_card_id].card.name}
                for p in _affected(binder, placements, layout)]
    return {"revision": _revision(binder, _snapshot(db, binder, entries, placements)), "layout": layout, "affected": affected,
            "affected_wishes": wish_payloads(db, _affected_wishes(db, binder, layout))}


def configure_layout(db, user_id, binder_id, request):
    binder, entries, placements, before = _start_write(db, user_id, binder_id, request.expected_revision)
    layout = _new_layout(request)
    affected = _affected(binder, placements, layout)
    if sorted(request.confirmed_unplace_ids) != sorted(p.id for p in affected):
        raise HTTPException(409, "Review the layout preview and confirm the exact copies returning to Not placed.")
    wishes = _affected_wishes(db, binder, layout)
    if sorted(request.confirmed_wish_ids) != sorted(wish.id for wish in wishes):
        raise HTTPException(409, "Review the layout preview and confirm the wanted cards that will be cleared.")
    for row in (*affected, *wishes):
        db.delete(row)
    binder.layout_pages = layout["page_count"] if layout else None
    binder.layout_rows = layout["rows"] if layout else None
    binder.layout_columns = layout["columns"] if layout else None
    binder.layout_first_page_single = layout["first_page_single"] if layout else False
    return _finish(db, binder, before)


def move_copy(db, user_id, binder_id, request):
    binder, entries, placements, before = _start_write(db, user_id, binder_id, request.expected_revision)
    if binder.layout_pages is None:
        raise HTTPException(409, "Enable a physical layout before placing copies")
    by_id = {e.id: e for e in entries}
    entry = by_id.get(request.binder_card_id)
    if not entry:
        raise HTTPException(404, "Binder entry not found")
    item = entry.collection_item
    if not item or item.user_id != user_id or item.card_id != entry.card_id:
        raise HTTPException(409, "Resolve this legacy entry: remove it from the binder, then add an exact owned collection item before placing it.")
    allocated = collection_binder_allocation_counts(db, user_id, [item.id]).get(item.id, 0)
    if allocated > int(item.quantity or 0):
        raise HTTPException(409, "This collection row is overallocated. Resolve its binder/deck quantities before placing copies.")
    source = next((p for p in placements if p.id == request.placement_id), None)
    if request.placement_id and (not source or source.binder_card_id != entry.id):
        raise HTTPException(409, "The selected copy moved or was removed. Refresh its location.")
    if source is None and sum(p.binder_card_id == entry.id for p in placements) >= stored_binder_quantity(entry.required_quantity):
        raise HTTPException(409, "No unplaced copy of this entry is available")
    returning = request.page is None and request.slot is None
    if (request.page is None) != (request.slot is None):
        raise HTTPException(422, "Page and slot must both be supplied, or both be null for Not placed")
    if returning:
        if not source:
            raise HTTPException(422, "Select a placed copy to return to Not placed")
        db.delete(source)
        return _finish(db, binder, before)
    if request.page is None or request.slot is None:
        raise HTTPException(422, "Choose a destination page and slot")
    if not (1 <= request.page <= binder.layout_pages and 1 <= request.slot <= binder.layout_rows * binder.layout_columns):
        raise HTTPException(422, "Destination is outside this binder's layout")
    occupant = next((p for p in placements if p.page == request.page and p.slot == request.slot), None)
    if source is not None and occupant is source:
        return layout_state(db, binder)
    if occupant and not request.confirm_occupied:
        raise HTTPException(409, "Confirm the occupied destination before swapping or returning its copy to Not placed")
    source_position = (source.page, source.slot) if source else None
    source_id = source.id if source else str(uuid.uuid4())
    displaced = (occupant.id, occupant.binder_card_id) if occupant else None
    # Delete+flush before recreating the two touched rows so swaps also work on
    # databases with immediate unique constraints. UUID identities remain stable.
    for p in (source, occupant):
        if p is not None:
            db.delete(p)
    _drop_wish(db, binder, request)
    db.flush()
    db.add(BinderPlacement(id=source_id, binder_id=binder.id, binder_card_id=entry.id,
                           page=request.page, slot=request.slot))
    if displaced and source_position:
        db.add(BinderPlacement(id=displaced[0], binder_id=binder.id, binder_card_id=displaced[1],
                               page=source_position[0], slot=source_position[1]))
    return _finish(db, binder, before)


def fill_slot(db, user_id, binder_id, request):
    """Add one free owned copy to the binder and place it in an empty slot, atomically."""
    binder, entries, placements, before = _start_write(db, user_id, binder_id, request.expected_revision)
    if binder.layout_pages is None:
        raise HTTPException(409, "Enable a physical layout before placing copies")
    if not (request.page <= binder.layout_pages and request.slot <= binder.layout_rows * binder.layout_columns):
        raise HTTPException(422, "Destination is outside this binder's layout")
    if any(p.page == request.page and p.slot == request.slot for p in placements):
        raise HTTPException(409, "This slot is no longer empty. Nothing was changed.")
    item = db.query(CollectionItem).filter(
        CollectionItem.id == request.collection_item_id, CollectionItem.user_id == user_id,
    ).with_for_update(of=CollectionItem).first()
    if not item:
        raise HTTPException(404, "Collection item not found")
    if not _has_free_copy(db, user_id, item):
        raise HTTPException(409, "Every copy of this card is already in a binder or deck. Nothing was changed.")
    entry = next((e for e in entries if e.collection_item_id == item.id), None)
    if entry:
        quantity = stored_binder_quantity(entry.required_quantity)
        if quantity >= 99:
            raise HTTPException(422, "Required quantity must be between 1 and 99")
        entry.required_quantity = quantity + 1
    else:
        entry = BinderCard(binder_id=binder.id, card_id=item.card_id, collection_item_id=item.id,
                           required_quantity=1, added_at=datetime.datetime.utcnow())
        db.add(entry)
    _drop_wish(db, binder, request)
    db.flush()
    db.add(BinderPlacement(id=str(uuid.uuid4()), binder_id=binder.id, binder_card_id=entry.id,
                           page=request.page, slot=request.slot))
    return _finish(db, binder, before, membership={"change": "added", "binder_card_id": entry.id})


def _drop_wish(db, binder, request):
    """A slot stops waiting once a card goes in; undo brings the wish back."""
    wish = next((w for w in binder_wishes(db, binder.id) if (w.page, w.slot) == (request.page, request.slot)), None)
    if wish:
        db.delete(wish)
    return wish


def set_wish(db, user_id, binder_id, request):
    """Save or replace what one empty slot is waiting for."""
    binder, _entries_, placements, before = _start_write(db, user_id, binder_id, request.expected_revision)
    if binder.layout_pages is None:
        raise HTTPException(409, "Enable a physical layout before adding wanted cards")
    if not (request.page <= binder.layout_pages and request.slot <= binder.layout_rows * binder.layout_columns):
        raise HTTPException(422, "Destination is outside this binder's layout")
    if any(p.page == request.page and p.slot == request.slot for p in placements):
        raise HTTPException(409, "This slot is no longer empty. Nothing was changed.")
    if request.rule == "set" and not can_want_set(db.get(Card, request.card_id)):
        raise HTTPException(422, "This card has no Pokémon or set to match")
    _drop_wish(db, binder, request)
    db.flush()
    db.add(BinderWish(id=str(uuid.uuid4()), binder_id=binder.id, page=request.page, slot=request.slot,
                      card_id=request.card_id, dex_id=request.dex_id,
                      alternate_card_ids=request.alternate_card_ids or None, rule=request.rule,
                      variant=request.variant, condition=request.condition))
    listed = None
    # A choice of cards is one thing to look for, so none of them is listed.
    if request.card_id and not request.alternate_card_ids and not request.rule and not db.query(WishlistItem.id).filter(
            WishlistItem.user_id == user_id, WishlistItem.card_id == request.card_id).first():
        # A wanted card is also an ordinary wishlist card, so price alerts work.
        listed = WishlistItem(user_id=user_id, card_id=request.card_id, quantity=1,
                              created_at=datetime.datetime.utcnow())
        db.add(listed)
    db.flush()
    return _finish(db, binder, before, wishlist_item_id=listed.id if listed else None)


def clear_wish(db, user_id, binder_id, request):
    binder, _entries_, _placements_, before = _start_write(db, user_id, binder_id, request.expected_revision)
    if not _drop_wish(db, binder, request):
        raise HTTPException(404, "This slot has no wanted card")
    return _finish(db, binder, before)


def _has_free_copy(db, user_id, item):
    used = collection_binder_allocation_counts(db, user_id, [item.id]).get(item.id, 0)
    return used < int(item.quantity or 0)


def remove_owned_collection_copies(db, user_id, removals, *, remaining_allocations, allocation_error):
    """Reduce or delete owned collection rows for removed binder copies.

    `removals` pairs a locked-or-fresh CollectionItem with the positive number of
    owned copies leaving it. `remaining_allocations` maps item ids to the physical
    list allocations that remain after the selected binder copies are gone.
    Nothing is committed here; callers roll back on any refusal.
    """
    totals = defaultdict(int)
    for item, quantity in removals:
        totals[item.id] += int(quantity)
    if not totals:
        return
    items = db.query(CollectionItem).filter(
        CollectionItem.user_id == user_id, CollectionItem.id.in_(list(totals)),
    ).order_by(CollectionItem.id).with_for_update(of=CollectionItem).all()
    if len(items) != len(totals):
        raise HTTPException(409, "A selected collection row is no longer available. Nothing was changed.")
    user = db.get(User, user_id)
    sources = product_sources_by_collection_item(db, user, list(totals))
    for item in items:
        remaining = int(item.quantity or 0) - totals[item.id]
        if remaining < 0:
            raise HTTPException(409, "This collection row has no copies left to remove. Nothing was changed.")
        if remaining < int(remaining_allocations.get(item.id, 0) or 0):
            raise HTTPException(409, allocation_error)
        active_linked = sum(int(source.get("active_quantity") or 0)
                            for source in sources.get(item.id, []))
        if remaining < active_linked:
            raise HTTPException(409, "This collection copy is linked to a product. Sell or unlink it in the collection first. Nothing was changed.")
        if remaining == 0:
            card_id = item.card_id
            db.delete(item)
            db.flush()
            remaining_row = db.query(CollectionItem.id).filter(
                CollectionItem.user_id == user_id, CollectionItem.card_id == card_id,
            ).first()
            if not remaining_row:
                db.query(CollectionCardPhoto).filter(
                    CollectionCardPhoto.user_id == user_id, CollectionCardPhoto.card_id == card_id,
                ).delete(synchronize_session=False)
        else:
            item.quantity = remaining


def remove_copy(db, user_id, binder_id, request):
    """Remove one explicitly chosen copy from the binder, optionally with its owned copy.

    Leaving the binder can be undone. Deleting the owned copy cannot, so that
    clears the pending undo token instead of replacing it.
    """
    if request.expected_revision is not None:
        binder, entries, placements, before = _start_write(db, user_id, binder_id, request.expected_revision)
    else:
        # Safe without a layout revision: the request names an exact entry and,
        # optionally, an exact placement, so a moved copy still 409s, a deleted one
        # 404s, and the quantity decrement reads the locked current value. It cannot
        # overwrite another move. The binder workspace keeps sending the revision.
        binder = owned_binder(db, user_id, binder_id, write=True)
        entries, placements = _entries(db, binder), _placements(db, binder)
        before = _snapshot(db, binder, entries, placements)
    if binder.layout_pages is None:
        raise HTTPException(409, "Enable a physical layout before removing copies")
    entry = next((e for e in entries if e.id == request.binder_card_id), None)
    if not entry:
        raise HTTPException(404, "Binder entry not found")
    source = None
    if request.placement_id:
        source = next((p for p in placements if p.id == request.placement_id), None)
        if not source or source.binder_card_id != entry.id:
            raise HTTPException(409, "The selected copy moved or was removed. Refresh its location.")
    elif sum(p.binder_card_id == entry.id for p in placements) >= stored_binder_quantity(entry.required_quantity):
        raise HTTPException(409, "No unplaced copy of this entry is available")
    item = entry.collection_item
    resolved = bool(item and item.user_id == user_id and item.card_id == entry.card_id)
    quantity = stored_binder_quantity(entry.required_quantity)
    if request.remove_owned_copy and not resolved:
        raise HTTPException(409, "Resolve this legacy entry: remove it from the binder, then add an exact owned collection item before placing it.")
    membership = {"change": "removed", "binder_card_id": entry.id, "card_id": entry.card_id,
                  "collection_item_id": entry.collection_item_id, "required_variant": entry.required_variant,
                  "added_at": entry.added_at.isoformat() if entry.added_at else None}
    if source is not None:
        db.delete(source)
        db.flush()
    if quantity <= 1:
        db.delete(entry)
        db.flush()
    else:
        entry.required_quantity = quantity - 1
    if not request.remove_owned_copy:
        return _finish(db, binder, before, membership=membership)
    # Sessions do not autoflush: save the decrement before recounting allocations.
    db.flush()
    remaining_allocations = collection_binder_allocation_counts(db, user_id, [item.id]).get(item.id, 0)
    remove_owned_collection_copies(
        db, user_id, [(item, 1)], remaining_allocations={item.id: remaining_allocations},
        allocation_error="This binder reserves more copies than the collection row holds. Reduce the binder quantity first. Nothing was changed.",
    )
    binder.layout_undo = None
    binder.layout_revision = (binder.layout_revision or 0) + 1
    binder.updated_at = datetime.datetime.utcnow()
    db.flush()
    db.refresh(binder)
    payload = layout_state(db, binder)
    db.commit()
    return payload


def undo_layout(db, user_id, binder_id, expected_revision):
    binder, entries, placements, current = _start_write(db, user_id, binder_id, expected_revision)
    undo = binder.layout_undo
    if not undo or undo.get("expected") != expected_revision:
        raise HTTPException(409, "Undo is no longer available because the binder changed. Nothing was overwritten.")
    before = undo["before"]
    layout = before["layout"]
    for row in (*placements, *binder_wishes(db, binder.id)):
        db.delete(row)
    db.flush()
    if undo.get("wishlist_item_id"):
        # Take back the wishlist card the wish added, unless it was edited since.
        db.query(WishlistItem).filter(
            WishlistItem.id == undo["wishlist_item_id"], WishlistItem.user_id == user_id, WishlistItem.quantity == 1,
            WishlistItem.price_alert_above.is_(None), WishlistItem.price_alert_below.is_(None),
        ).delete(synchronize_session=False)
    if undo.get("membership"):
        _reverse_membership(db, user_id, binder, entries, undo["membership"])
    binder.layout_pages = layout["page_count"] if layout else None
    binder.layout_rows = layout["rows"] if layout else None
    binder.layout_columns = layout["columns"] if layout else None
    binder.layout_first_page_single = layout.get("first_page_single", False) if layout else False
    for p in before["placements"]:
        db.add(BinderPlacement(id=p["id"], binder_id=binder.id, binder_card_id=p["binder_card_id"], page=p["page"], slot=p["slot"]))
    for wish in before.get("wishes", []):
        # A manual card can be deleted between the write and its undo.
        restore_wish(db, binder.id, wish)
    binder.layout_revision = (binder.layout_revision or 0) + 1
    binder.layout_undo = None
    db.commit()
    return layout_state(db, binder)


def _reverse_membership(db, user_id, binder, entries, change):
    """Take back the one copy a write added to, or removed from, this binder."""
    entry = next((e for e in entries if e.id == change["binder_card_id"]), None)
    quantity = stored_binder_quantity(entry.required_quantity) if entry else 0
    if change["change"] == "added":
        if quantity > 1:
            entry.required_quantity = quantity - 1
        elif entry:
            db.delete(entry)
        db.flush()
        return
    if change["collection_item_id"] is not None:
        # The revision covers this binder only: the freed copy may since have
        # been sold, corrected or put in another binder or deck.
        item = db.query(CollectionItem).filter(
            CollectionItem.id == change["collection_item_id"], CollectionItem.user_id == user_id,
            CollectionItem.card_id == change["card_id"],
        ).with_for_update(of=CollectionItem).first()
        if not item or not _has_free_copy(db, user_id, item):
            raise HTTPException(409, "The removed copy is no longer free, so it cannot be put back. Nothing was changed.")
    if entry:
        entry.required_quantity = quantity + 1
    else:
        # The original id keeps the saved placements and card links valid.
        added_at = change["added_at"]
        db.add(BinderCard(id=change["binder_card_id"], binder_id=binder.id, card_id=change["card_id"],
                          collection_item_id=change["collection_item_id"], required_quantity=1,
                          required_variant=change["required_variant"],
                          added_at=datetime.datetime.fromisoformat(added_at) if added_at else None))
    db.flush()


def release_placements(db, entry_ids, *, retained_quantity=0):
    """Free the slots of these entries, keeping the first `retained_quantity`."""
    rows = _entry_placements(db, entry_ids)[retained_quantity:]
    for row in rows:
        db.delete(row)
    if rows:
        db.flush()


def _entry_placements(db, entry_ids):
    return db.query(BinderPlacement).filter(BinderPlacement.binder_card_id.in_(list(entry_ids))).order_by(
        BinderPlacement.binder_id, BinderPlacement.page, BinderPlacement.slot,
    ).all()


def confirm_unplaced(db, entry_ids, *, token=None, retained_quantity=0, release=True):
    """Free the slots an action needs, once the owner confirmed those exact slots.

    Without a matching token the refusal lists the slots and carries the token
    to repeat the request with. It is a digest of the exact copies, so a binder
    that changed in between asks again. A quantity reduction gives up the last
    slots. Pass `release=False` to only check, then call `release_placements`.
    """
    rows = _entry_placements(db, entry_ids)[retained_quantity:] if entry_ids else []
    if not rows:
        return
    expected = hashlib.sha256("|".join(sorted(f"{p.id}:{p.page}:{p.slot}" for p in rows)).encode()).hexdigest()
    if token != expected:
        names = dict(db.query(Binder.id, Binder.name).filter(Binder.id.in_({p.binder_id for p in rows})).all())
        raise HTTPException(409, {
            "code": "placed_copies",
            "message": "Some of these cards are in binder slots. Confirm taking them out first. Nothing was changed.",
            "release_token": expected, "count": len(rows),
            "locations": [{"binder_name": names[p.binder_id], "page": p.page, "slot": p.slot} for p in rows[:5]],
        })
    if release:
        release_placements(db, entry_ids, retained_quantity=retained_quantity)


def release_traded_copies(db, user_id, leaving, *, token=None):
    """Take copies out of binders so they can be traded, once the owner agreed.

    `leaving` maps collection item ids to the copies going out. Free copies go
    first, then unplaced binder copies, then the last slots. Like
    `confirm_unplaced`, a refusal lists the copies and carries the token to
    repeat the request with. Copies held by Real Decks are never taken: nothing
    is released then, and the caller's own allocation check refuses the trade.
    The caller holds the user allocation lock and commits.
    """
    if not leaving:
        return
    db.flush()
    items = db.query(CollectionItem).options(joinedload(CollectionItem.card)).filter(
        CollectionItem.id.in_(list(leaving)), CollectionItem.user_id == user_id,
    ).order_by(CollectionItem.id).with_for_update(of=CollectionItem).all()
    allocated = collection_binder_allocation_counts(db, user_id, list(leaving))
    chosen = []
    for item in items:
        remaining = int(item.quantity or 0) - leaving[item.id]
        needed = allocated.get(item.id, 0) - remaining
        if remaining < 0 or needed <= 0:
            continue
        waiting, placed = [], []
        for entry, binder_name in db.query(BinderCard, Binder.name).join(Binder, Binder.id == BinderCard.binder_id).filter(
            Binder.user_id == user_id, BinderCard.collection_item_id == item.id,
            or_(Binder.binder_type == "collection", Binder.binder_type.is_(None)),
        ).order_by(Binder.name, BinderCard.id).all():
            rows = _entry_placements(db, [entry.id])
            placed.extend((item, entry, binder_name, row) for row in rows)
            waiting.extend([(item, entry, binder_name, None)] * max(stored_binder_quantity(entry.required_quantity) - len(rows), 0))
        copies = waiting + placed[::-1]
        if len(copies) < needed:
            return
        chosen.extend(copies[:needed])
    if not chosen:
        return
    expected = hashlib.sha256("|".join(sorted(
        f"{entry.id}:{row.id}:{row.page}:{row.slot}" if row else f"{entry.id}:tray" for _item, entry, _name, row in chosen
    )).encode()).hexdigest()
    if token != expected:
        raise HTTPException(409, {
            "code": "trade_binder_copies",
            "message": "Some of these cards are in your binders. Confirm taking them out first. Nothing was changed.",
            "release_token": expected, "count": len(chosen),
            "locations": [{"name": item.card.name if item.card else item.card_id, "binder_name": name,
                           "page": row.page if row else None, "slot": row.slot if row else None}
                          for item, _entry, name, row in chosen[:5]],
        })
    for _item, _entry, _name, row in chosen:
        if row:
            db.delete(row)
    db.flush()
    for entry, count in Counter(entry for _item, entry, _name, _row in chosen).items():
        quantity = stored_binder_quantity(entry.required_quantity)
        if count >= quantity:
            db.delete(entry)
        else:
            entry.required_quantity = quantity - count
    db.flush()


def require_unplaced(db, entry_ids, *, retained_quantity=0):
    """Refuse outright while copies are placed, for actions with no confirmation step."""
    if not entry_ids:
        return
    rows = db.query(BinderPlacement).filter(BinderPlacement.binder_card_id.in_(list(entry_ids))).order_by(
        BinderPlacement.binder_id, BinderPlacement.page, BinderPlacement.slot,
    ).all()
    if len(rows) <= retained_quantity:
        return
    names = dict(db.query(Binder.id, Binder.name).filter(Binder.id.in_({p.binder_id for p in rows})).all())
    locations = "; ".join(f"{names[p.binder_id]}, page {p.page}, slot {p.slot}" for p in rows)
    raise HTTPException(409, f"Placed copies would be affected: {locations}. Return the chosen copies to Not placed in the binder workspace first, then retry. Nothing was changed.")


def card_locations(db, user_id, card_id, *, collection_item_id=None, public=False):
    query = db.query(BinderCard, Binder).join(Binder, Binder.id == BinderCard.binder_id).filter(
        Binder.user_id == user_id, BinderCard.card_id == card_id,
        (Binder.binder_type == "collection") | Binder.binder_type.is_(None),
    )
    if collection_item_id is not None:
        query = query.filter(BinderCard.collection_item_id == collection_item_id)
    if public:
        query = query.filter(Binder.is_public.is_(True), Binder.binder_type == "collection")
    memberships = query.order_by(Binder.id, BinderCard.id).all()
    ids = [entry.id for entry, _binder in memberships]
    placements = db.query(BinderPlacement).filter(BinderPlacement.binder_card_id.in_(ids)).order_by(
        BinderPlacement.page, BinderPlacement.slot,
    ).all() if ids else []
    result = []
    for entry, binder in memberships:
        common = {"binder_id": binder.id, "binder_name": binder.name, "binder_card_id": entry.id, "card_id": entry.card_id}
        occupied = [p for p in placements if p.binder_card_id == entry.id]
        for p in occupied:
            result.append({**common, "placement_id": p.id, "page": p.page, "slot": p.slot, "quantity": 1})
        unplaced = stored_binder_quantity(entry.required_quantity) - len(occupied)
        if unplaced:
            result.append({**common, "placement_id": None, "page": None, "slot": None, "quantity": unplaced})
    if public:
        return {"locations": result}
    item_query = db.query(CollectionItem.id, CollectionItem.quantity).filter(
        CollectionItem.user_id == user_id, CollectionItem.card_id == card_id,
    )
    if collection_item_id is not None:
        item_query = item_query.filter(CollectionItem.id == collection_item_id)
    owned_rows = item_query.all()
    allocated = collection_binder_allocation_counts(db, user_id, [item_id for item_id, _quantity in owned_rows])
    loose_copies = sum(
        max(int(quantity or 0) - int(allocated.get(item_id, 0)), 0)
        for item_id, quantity in owned_rows
    )
    return {"locations": result, "loose_copies": loose_copies}
