"""Wanted-pocket priority for sorting new cards.

A scanned card that fits a binding wish (``BinderWish``) fills that pocket
before ordinary section/family filing. Matching uses the same rules as the
wishlist and binder layout: variant, minimum condition, alternates and the
name/set/normal/special presets. Only binders whose ``show_wishes`` is on are
considered. The global wishlist (cards and open wishes outside binders) is
reported separately when no wanted pocket takes the card.
"""
from __future__ import annotations

from types import SimpleNamespace

from sqlalchemy import or_
from sqlalchemy.orm import joinedload

from models import Binder, BinderWish, Card, OpenWish, WishlistItem
from services.binder_wishes import wish_accepts


def load_wanted_pockets(db, user_id: int) -> list[dict]:
    """Wanted binder pockets for one owner, in binder/page/slot order."""
    rows = (
        db.query(BinderWish, Binder)
        .join(Binder, Binder.id == BinderWish.binder_id)
        .options(joinedload(BinderWish.card))
        .filter(
            Binder.user_id == user_id,
            or_(Binder.binder_type == "collection", Binder.binder_type.is_(None)),
        )
        .order_by(Binder.id.asc(), BinderWish.page.asc(), BinderWish.slot.asc())
        .all()
    )
    pockets = []
    for wish, binder in rows:
        if binder.show_wishes is False:
            continue
        pockets.append({
            "id": wish.id,
            "binder_id": int(binder.id),
            "page": int(wish.page),
            "slot": int(wish.slot),
            "wish": wish,
        })
    return pockets


def load_cards_by_id(db, card_ids) -> dict[str, Card]:
    ids = sorted({str(value) for value in (card_ids or ()) if value is not None})
    found = {}
    for start in range(0, len(ids), 500):
        for card in db.query(Card).filter(Card.id.in_(ids[start:start + 500])).all():
            found[str(card.id)] = card
    return found


def wish_accepts_card(wish, card, variant, condition) -> bool:
    """Whether a scanned card copy satisfies one wish row."""
    if wish is None or card is None:
        return False
    item = SimpleNamespace(
        card=card,
        card_id=card.id,
        variant=variant or "Normal",
        condition=condition or "NM",
    )
    return bool(wish_accepts(wish, item))


def wish_matches_task_card(db, wish, task: dict, rules=None) -> bool:
    """Whether a live wish still accepts the card a frozen task places."""
    if wish is None:
        return False
    card_snapshot = task.get("card") if isinstance(task.get("card"), dict) else {}
    card_id = card_snapshot.get("card_id")
    if card_id is None and task.get("card_id") is not None:
        card_id = task.get("card_id")
    if card_id is None:
        return False
    card = db.query(Card).filter(Card.id == str(card_id)).first()
    if card is None:
        return False
    return wish_accepts_card(
        wish, card, card_snapshot.get("variant"), card_snapshot.get("condition"),
    )


def load_global_wishlist(db, user_id: int) -> dict:
    """The owner's wishlist cards and open wishes outside binders."""
    card_ids = {
        str(card_id)
        for (card_id,) in (
            db.query(WishlistItem.card_id)
            .filter(WishlistItem.user_id == user_id)
            .all()
        )
        if card_id is not None
    }
    open_wishes = (
        db.query(OpenWish)
        .options(joinedload(OpenWish.card))
        .filter(OpenWish.user_id == user_id)
        .order_by(OpenWish.created_at.desc(), OpenWish.id.asc())
        .all()
    )
    return {"card_ids": card_ids, "open_wishes": open_wishes}


def global_wishlist_accepts(index: dict, card, variant, condition) -> bool:
    if not isinstance(index, dict) or card is None:
        return False
    if str(card.id) in (index.get("card_ids") or set()):
        return True
    for wish in index.get("open_wishes") or ():
        if wish_accepts_card(wish, card, variant, condition):
            return True
    return False
