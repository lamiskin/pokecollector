"""What binder slots and the wishlist are waiting for, and which copies would fit."""
import datetime
import uuid

from fastapi import HTTPException
from sqlalchemy.orm import joinedload

from models import Binder, BinderPlacement, BinderCard, BinderWish, Card, CollectionItem, OpenWish
from services.binder_allocations import collection_binder_allocation_counts, stored_binder_quantity
from services.card_facts import PRICE_FIELDS
from services.card_mechanics import is_normal_card
from services.pokedex import normalize_dex_ids, pokedex_by_id

CONDITION_ORDER = ("Mint", "NM", "LP", "MP", "HP")


def binder_wishes(db, binder_id):
    return db.query(BinderWish).filter(BinderWish.binder_id == binder_id).order_by(
        BinderWish.page, BinderWish.slot,
    ).populate_existing().all()


def wish_values(wish):
    """The stored row, as kept in revisions and undo tokens."""
    place = ("page", "slot") if isinstance(wish, BinderWish) else ()
    row = {key: getattr(wish, key) for key in ("id", *place, "card_id", "dex_id", "variant", "condition")}
    # Only when set, so revisions and undo tokens of other wishes stay valid.
    if wish.alternate_card_ids:
        row["alternate_card_ids"] = list(wish.alternate_card_ids)
    if wish.rule:
        row["rule"] = wish.rule
    return row


def accepted_card_ids(wish):
    """The cards a wish names, the shown one first; empty for a species."""
    return [wish.card_id, *(wish.alternate_card_ids or [])] if wish.card_id is not None else []


def _set_accepted(wish, card_ids):
    card_ids = list(dict.fromkeys(card_ids))
    wish.card_id, wish.alternate_card_ids = card_ids[0], card_ids[1:] or None


def _cards(db, card_ids):
    """Load cards with their sets in bulk, by id."""
    ids, found = list(dict.fromkeys(card_ids)), {}
    for start in range(0, len(ids), 500):
        for card in db.query(Card).options(joinedload(Card.set_ref)).filter(Card.id.in_(ids[start:start + 500])):
            found[card.id] = card
    return found


def restore_wish(db, binder_id, values):
    """Put a saved wish back, without the manual cards deleted since."""
    wish = BinderWish(binder_id=binder_id, **values)
    if wish.card_id is not None:
        known = _cards(db, accepted_card_ids(wish))
        left = [card_id for card_id in accepted_card_ids(wish) if card_id in known]
        if not left:
            return
        _set_accepted(wish, left)
    db.add(wish)


def clear_wishes(db, binder_id):
    db.query(BinderWish).filter(BinderWish.binder_id == binder_id).delete(synchronize_session="fetch")


def _same_name(card, other):
    def key(value):
        return (value or "").replace("\u2019", "'").strip().casefold()
    return card.lang == other.lang and key(card.name) == key(other.name)


def _main_species(card):
    return next(iter(normalize_dex_ids(card.dex_ids)), None)


def can_want_set(card):
    """Whether "this Pokémon, from this set" means anything for a card."""
    return bool(card and not card.is_custom and card.set_id and _main_species(card))


def _follows_rule(wish, card):
    """Whether a card other than the shown one satisfies a card wish's rule."""
    shown = wish.card
    if not wish.rule or shown is None or card.is_custom:
        return False
    if wish.rule == "name":
        return _same_name(card, shown)
    return can_want_set(shown) and (card.set_id, card.lang) == (shown.set_id, shown.lang) \
        and _main_species(shown) in normalize_dex_ids(card.dex_ids)


def wish_accepts(wish, item):
    """Whether an owned collection row satisfies a wish."""
    card = item.card
    if card is None:
        return False
    if wish.card_id is not None:
        if item.card_id not in accepted_card_ids(wish) and not _follows_rule(wish, card):
            return False
    elif card.is_custom or wish.dex_id not in normalize_dex_ids(card.dex_ids):
        return False
    elif wish.rule and is_normal_card(card) != (wish.rule == "normal"):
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


def _card_payload(card, public):
    if public:
        from services.public_profile import _public_card_image_url
        small = large = _public_card_image_url(card.id)
    else:
        small, large = card.images_small, card.images_large
    # Prices can hold the owner's own figures, so visitors do not get them.
    private = {} if public else {
        "rarity": card.rarity, "release_date": card.set_ref.release_date if card.set_ref else None,
        "tcgplayer_fallback_allowed": bool(card.tcgplayer_fallback_allowed),
        **{field: getattr(card, field, None) for field in PRICE_FIELDS},
    }
    return {**private, "name": card.name, "images_small": small, "images_large": large, "tcg_card_id": card.tcg_card_id,
            "lang": card.lang, "number": card.number, "set_name": card.set_ref.name if card.set_ref else None,
            "dex_ids": [] if card.is_custom else normalize_dex_ids(card.dex_ids)}


def wish_payloads(db, wishes, *, language="en", public=False):
    """Wishes ready to show. Visitors never see the owner's manual cards."""
    cards = _cards(db, [card_id for wish in wishes for card_id in accepted_card_ids(wish)])
    rows = []
    for wish in wishes:
        row = wish_values(wish)
        row.pop("alternate_card_ids", None)
        if wish.card_id is None:
            rows.append({**row, "name": species_name(wish.dex_id, language)})
            continue
        accepted = [cards[card_id] for card_id in accepted_card_ids(wish)
                    if card_id in cards and not (public and cards[card_id].is_custom)]
        if not accepted:
            continue
        shown, *others = accepted
        row.update(card_id=shown.id, **_card_payload(shown, public))
        if wish.rule == "set":
            row["species_name"] = species_name(_main_species(shown), language)
        if others:
            row["alternates"] = [{"card_id": card.id, **_card_payload(card, public)} for card in others]
        rows.append(row)
    if public:
        for row in rows:
            del row["id"]
    return rows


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
    # Held so that reading each rule's card below does not query one by one.
    shown = _cards(db, [wish.card_id for wish in wishes if wish.rule and wish.card_id])  # noqa: F841
    free = _free_items(db, user_id)
    waiting = {binder_id: _unplaced_entries(db, binder_id) for binder_id in {wish.binder_id for wish in wishes}}
    return {wish.id: [
        *({"binder_card_id": entry.id, "collection_item_id": entry.collection_item_id}
          for entry in waiting[wish.binder_id] if wish_accepts(wish, entry.collection_item)),
        *({"binder_card_id": None, "collection_item_id": item.id} for item in free if wish_accepts(wish, item)),
    ] for wish in wishes}


def user_wishes(db, user_id, *, language="en"):
    """Every wished slot across the owner's binders, for the Wishlist page."""
    rows = db.query(BinderWish, Binder.name).join(Binder, Binder.id == BinderWish.binder_id).filter(Binder.user_id == user_id).order_by(Binder.name, Binder.id, BinderWish.page, BinderWish.slot).all()
    wishes = [wish for wish, _name in rows]
    names = {wish.id: (wish.binder_id, name) for wish, name in rows}
    matches = wish_matches(db, user_id, wishes)
    return [{**row, "binder_id": names[row["id"]][0], "binder_name": names[row["id"]][1],
             "matches": matches[row["id"]], "match_count": len(matches[row["id"]])}
            for row in wish_payloads(db, wishes, language=language)]


def open_wishes(db, user_id, *, language="en"):
    """What the owner wants outside any binder, newest first.

    A match is any owned copy that fits, wherever it is kept: unlike a slot,
    such a wish is about having the card, not about where it goes.
    """
    wishes = db.query(OpenWish).filter(OpenWish.user_id == user_id).order_by(
        OpenWish.created_at.desc(), OpenWish.id).all()
    if not wishes:
        return []
    # Held so that reading each rule's card below does not query one by one.
    shown = _cards(db, [wish.card_id for wish in wishes if wish.rule and wish.card_id])  # noqa: F841
    items = db.query(CollectionItem).options(joinedload(CollectionItem.card)).filter(
        CollectionItem.user_id == user_id, CollectionItem.quantity > 0).order_by(CollectionItem.id).all()
    by_id = {wish.id: wish for wish in wishes}
    rows = []
    for row in wish_payloads(db, wishes, language=language):
        wish = by_id[row["id"]]
        matches = [{"collection_item_id": item.id} for item in items if wish_accepts(wish, item)]
        rows.append({**row, "created_at": wish.created_at, "matches": matches, "match_count": len(matches)})
    return rows


def save_open_wish(db, user_id, request, wish=None):
    """Add or replace a wish. Asking twice for the same thing keeps one."""
    if request.rule == "set" and not can_want_set(db.get(Card, request.card_id)):
        raise HTTPException(422, "This card has no Pokémon or set to match")
    values = {"card_id": request.card_id, "dex_id": request.dex_id, "rule": request.rule,
              "alternate_card_ids": request.alternate_card_ids or None,
              "variant": request.variant, "condition": request.condition}
    same = next((other for other in db.query(OpenWish).filter(OpenWish.user_id == user_id)
                 if other is not wish and all(getattr(other, key) == value for key, value in values.items())), None)
    if same:
        if wish:
            db.delete(wish)
        return same
    if wish is None:
        wish = OpenWish(id=str(uuid.uuid4()), user_id=user_id, created_at=datetime.datetime.utcnow())
        db.add(wish)
    for key, value in values.items():
        setattr(wish, key, value)
    return wish


def _wishes_naming(db, card_id):
    """Wishes in or outside binders that name this card, shown or as an alternative."""
    return [wish for model in (BinderWish, OpenWish) for wish in db.query(model).filter(
        (model.card_id == card_id) | model.alternate_card_ids.isnot(None),
    ) if card_id in accepted_card_ids(wish)]


def reassign_card(db, old_card_id, new_card_id):
    for wish in _wishes_naming(db, old_card_id):
        _set_accepted(wish, [new_card_id if card_id == old_card_id else card_id for card_id in accepted_card_ids(wish)])


def forget_card(db, card_id):
    """Before a manual card is deleted: a wish keeps its other cards, if any."""
    for wish in _wishes_naming(db, card_id):
        left = [other for other in accepted_card_ids(wish) if other != card_id]
        if left:
            _set_accepted(wish, left)
        else:
            db.delete(wish)
    db.flush()
