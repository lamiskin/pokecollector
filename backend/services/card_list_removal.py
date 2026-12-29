"""Atomic removal of entries from one owned Card List, never the collection."""
import datetime

from fastapi import HTTPException
from sqlalchemy.orm import Session

from models import Binder, BinderCard, CollectionItem
from services.bulk_removal_errors import batch_detail, unavailable_blockers
from services.binder_allocations import (
    collection_binder_allocation_counts,
    lock_user_card_allocations,
    trim_deck_allocations,
)
from services.binder_layouts import confirm_unplaced, remove_owned_collection_copies


def remove_card_list_entries(db: Session, user_id: int, list_id: int, item_ids: list[int], *, deck: bool,
                             release_placed: str | None = None, remove_owned_copies: bool = False):
    try:
        lock_user_card_allocations(db, user_id)
        target = db.query(Binder).filter(
            Binder.id == list_id, Binder.user_id == user_id,
        ).with_for_update(of=Binder).first()
        allowed = ('deck', 'physical_deck') if deck else ('collection', 'wishlist')
        if not target or (target.binder_type or 'collection') not in allowed:
            raise HTTPException(404, batch_detail('card_list_unavailable',
                'Deck not found' if deck else 'Binder not found',
                unavailable_blockers(item_ids, [], 'list_entry', list_id=list_id)))
        if remove_owned_copies and (deck or (target.binder_type or 'collection') != 'collection'):
            raise HTTPException(409, batch_detail('collection_removal_unavailable',
                'Copies can be deleted from the collection only when removing them from a collection binder. Nothing was removed.',
                [{'code': 'not_a_collection_binder', 'resource': 'list', 'item_id': list_id,
                  'action': 'remove_from_request'}]))
        query = db.query(BinderCard).filter(
            BinderCard.binder_id == list_id, BinderCard.id.in_(item_ids),
        )
        if deck:
            query = query.filter(BinderCard.collection_item_id.is_(None))
        entries = query.order_by(BinderCard.id).with_for_update(of=BinderCard).all()
        if len(entries) != len(item_ids):
            raise HTTPException(404, batch_detail('list_entries_unavailable',
                'One or more entries were not found in this list. Nothing was removed.',
                unavailable_blockers(item_ids, [entry.id for entry in entries], 'list_entry', list_id=list_id)))
        items_by_id = {}
        if remove_owned_copies:
            requested_item_ids = sorted({entry.collection_item_id for entry in entries
                                         if entry.collection_item_id is not None})
            items = (db.query(CollectionItem).filter(
                CollectionItem.user_id == user_id, CollectionItem.id.in_(requested_item_ids),
            ).order_by(CollectionItem.id).with_for_update(of=CollectionItem).all()
                if requested_item_ids else [])
            items_by_id = {item.id: item for item in items}
            unresolved = [entry for entry in entries
                          if entry.collection_item_id is None
                          or entry.collection_item_id not in items_by_id
                          or items_by_id[entry.collection_item_id].card_id != entry.card_id]
            if unresolved:
                raise HTTPException(409, batch_detail('collection_copies_unavailable',
                    'Some selected entries do not name an owned collection copy. Nothing was removed.',
                    [{'code': 'list_entry_not_owned', 'resource': 'list_entry',
                      'item_id': entry.id, 'action': 'remove_from_request'} for entry in unresolved]))
        confirm_unplaced(db, [entry.id for entry in entries], token=release_placed)
        copies = sum(max(int(entry.required_quantity or 1), 1) for entry in entries)
        requirements = {(entry.card_id, entry.required_variant) for entry in entries}
        removed_by_item = {}
        allocated_before = {}
        if remove_owned_copies:
            for entry in entries:
                quantity = max(int(entry.required_quantity or 1), 1)
                removed_by_item[entry.collection_item_id] = removed_by_item.get(entry.collection_item_id, 0) + quantity
            allocated_before = collection_binder_allocation_counts(db, user_id, list(removed_by_item))
        for entry in entries:
            db.delete(entry)
        db.flush()
        if remove_owned_copies:
            remaining_allocations = {
                item_id: max(int(allocated_before.get(item_id, 0)) - quantity, 0)
                for item_id, quantity in removed_by_item.items()
            }
            remove_owned_collection_copies(
                db, user_id, [(items_by_id[item_id], quantity) for item_id, quantity in removed_by_item.items()],
                remaining_allocations=remaining_allocations,
                allocation_error='Some copies are still assigned to other binders or decks. Nothing was removed.',
            )
        if target.binder_type == 'physical_deck':
            for card_id, variant in sorted(requirements, key=lambda pair: (pair[0], pair[1] or '')):
                remaining = sum(max(int(quantity or 1), 1) for quantity, in db.query(BinderCard.required_quantity).filter(
                    BinderCard.binder_id == list_id, BinderCard.card_id == card_id,
                    BinderCard.collection_item_id.is_(None),
                    BinderCard.required_variant == variant,
                ).all())
                trim_deck_allocations(db, list_id, card_id, remaining, variant)
        target.updated_at = datetime.datetime.utcnow()
        db.commit()
        return {'removed_ids': item_ids, 'removed_entries': len(item_ids), 'removed_copies': copies}
    except Exception:
        db.rollback()
        raise
