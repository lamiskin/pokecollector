"""What empty binder slots are waiting for, and which free copies would fit."""
from sqlalchemy.orm import joinedload

from models import Binder, BinderPlacement, BinderCard, BinderWish, CollectionItem
from services.binder_allocations import collection_binder_allocation_counts, stored_binder_quantity
from services.pokedex import normalize_dex_ids, pokedex_by_id

CONDITION_ORDER = ("Mint", "NM", "LP", "MP", "HP")


def binder_wishes(db, binder_id):
    return db.query(BinderWish).filter(BinderWish.binder_id == binder_id).order_by(
        BinderWish.page, BinderWish.slot,
    ).populate_existing().all()


def wish_values(wish):
    """The stored row, as kept in revisions and undo tokens."""
    return {key: getattr(wish, key) for key in ("id", "page", "slot", "card_id", "dex_id", "variant", "condition")}


def clear_wishes(db, binder_id):
    db.query(BinderWish).filter(BinderWish.binder_id == binder_id).delete(synchronize_session="fetch")


def wish_accepts(wish, item):
    """Whether an owned collection row satisfies a wish."""
    card = item.card
    if card is None:
        return False
    if wish.card_id is not None:
        if item.card_id != wish.card_id:
            return False
    elif card.is_custom or wish.dex_id not in normalize_dex_ids(card.dex_ids):
        return False
    if wish.variant and (item.variant or "Normal") != wish.variant:
        return False
    if wish.condition:
        condition = item.condition or "NM"
        if condition not in CONDITION_ORDER or CONDITION_ORDER.index(condition) > CONDITION_ORDER.index(wish.condition):
            return False
    return True


def species_name(dex_id, language="en"):
    entry = pokedex_by_id().get(dex_id) or {}
    return entry.get(f"name_{language}") or entry.get("name_en") or f"#{dex_id}"


def wish_payload(wish, *, language="en", public=False):
    card = wish.card
    row = {**wish_values(wish), "name": card.name if card else species_name(wish.dex_id, language)}
    if card:
        if public:
            from services.public_profile import _public_card_image_url
            small = large = _public_card_image_url(card.id)
        else:
            small, large = card.images_small, card.images_large
        row.update(images_small=small, images_large=large, tcg_card_id=card.tcg_card_id,
                   lang=card.lang, number=card.number)
    return row


def _free_items(db, user_id):
    """Collection rows with a copy outside every binder and deck."""
    used = collection_binder_allocation_counts(db, user_id)
    items = db.query(CollectionItem).options(joinedload(CollectionItem.card)).filter(
        CollectionItem.user_id == user_id,
    ).order_by(CollectionItem.id).all()
    return [item for item in items if used.get(item.id, 0) < int(item.quantity or 0)]


def _unplaced_entries(db, binder_id):
    """This binder's entries that still have a copy in Not placed."""
    placed = {}
    for (entry_id,) in db.query(BinderPlacement.binder_card_id).filter(BinderPlacement.binder_id == binder_id):
        placed[entry_id] = placed.get(entry_id, 0) + 1
    entries = db.query(BinderCard).options(
        joinedload(BinderCard.collection_item).joinedload(CollectionItem.card),
    ).filter(BinderCard.binder_id == binder_id, BinderCard.collection_item_id.isnot(None)).order_by(BinderCard.id).all()
    return [entry for entry in entries
            if entry.collection_item and stored_binder_quantity(entry.required_quantity) > placed.get(entry.id, 0)]


def wish_matches(db, user_id, wishes):
    """Copies that could go into each wished slot, by wish id.

    A match is either already in that binder's Not placed list or free in the
    collection. One copy can match several wishes; placing it settles that.
    """
    if not wishes:
        return {}
    free = _free_items(db, user_id)
    waiting = {binder_id: _unplaced_entries(db, binder_id) for binder_id in {wish.binder_id for wish in wishes}}
    return {wish.id: [
        *({"binder_card_id": entry.id, "collection_item_id": entry.collection_item_id}
          for entry in waiting[wish.binder_id] if wish_accepts(wish, entry.collection_item)),
        *({"binder_card_id": None, "collection_item_id": item.id} for item in free if wish_accepts(wish, item)),
    ] for wish in wishes}


def user_wishes(db, user_id, *, language="en"):
    """Every wished slot across the owner's binders, for the Wishlist page."""
    rows = db.query(BinderWish, Binder.name).join(Binder, Binder.id == BinderWish.binder_id).options(
        joinedload(BinderWish.card),
    ).filter(Binder.user_id == user_id).order_by(Binder.name, Binder.id, BinderWish.page, BinderWish.slot).all()
    matches = wish_matches(db, user_id, [wish for wish, _name in rows])
    return [{**wish_payload(wish, language=language), "binder_id": wish.binder_id, "binder_name": name,
             "matches": matches[wish.id], "match_count": len(matches[wish.id])} for wish, name in rows]


def reassign_card(db, old_card_id, new_card_id):
    db.query(BinderWish).filter(BinderWish.card_id == old_card_id).update(
        {"card_id": new_card_id}, synchronize_session=False)
