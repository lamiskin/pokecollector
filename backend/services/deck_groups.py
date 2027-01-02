"""Read-only planning against equivalent prints; ownership is never a reservation."""
from sqlalchemy.orm import joinedload
from models import Card, CollectionItem
from services.binder_allocations import collection_binder_allocation_counts
from services.collection_csv import normalize_collection_variant


def equivalent_requirement(entry):
    return getattr(entry, 'requirement_mode', 'exact') == 'equivalent'


def matches_requirement(entry, item):
    card = entry.card
    target = item.card
    if entry.required_variant and normalize_collection_variant(item.variant) != entry.required_variant:
        return False
    if not equivalent_requirement(entry):
        return item.card_id == entry.card_id
    return bool(card and target and not card.is_custom and not target.is_custom
                and card.playable_fingerprint and card.playable_fingerprint == target.playable_fingerprint
                and card.lang == target.lang and item.lang == card.lang)


def requirement_order(entry):
    # Protect exact-print demand before flexible groups; then exact finishes.
    return (equivalent_requirement(entry), entry.required_variant is None, entry.id or 0)


def deck_stock(db, deck, lock=False):
    entries = list(deck.entries)
    ids = {e.card_id for e in entries}
    fingerprints = {e.card.playable_fingerprint for e in entries
                    if equivalent_requirement(e) and e.card and e.card.playable_fingerprint}
    query = db.query(CollectionItem).join(Card).options(
        joinedload(CollectionItem.card).joinedload(Card.set_ref),
    ).filter(CollectionItem.user_id == deck.user_id, CollectionItem.quantity > 0,
             (Card.id.in_(ids) | Card.playable_fingerprint.in_(fingerprints))).order_by(CollectionItem.id)
    if lock:
        query = query.with_for_update(of=CollectionItem)
    rows = query.all()
    usage = collection_binder_allocation_counts(db, deck.user_id, [r.id for r in rows])
    for allocated in deck.allocations:
        usage[allocated.collection_item_id] = max(0, usage.get(allocated.collection_item_id, 0) - allocated.required_quantity)
    free = {r.id: max(0, r.quantity - usage.get(r.id, 0)) for r in rows}
    return rows, free


def _match_stock(entries, rows, stock):
    """Keep earlier requirements fulfilled while rerouting flexible copies.

    Alternating paths prevent a generic exact-print requirement from consuming
    the only matching finish when another owned finish can satisfy it instead.
    No inventory or allocation rows are changed.
    """
    from collections import deque
    assigned = {entry.id: {} for entry in entries}
    matches = {entry.id: [row.id for row in rows if matches_requirement(entry, row)] for entry in entries}
    for entry in entries:
        needed = entry.required_quantity
        while needed:
            root = ('entry', entry.id)
            parents = {root: None}
            queue = deque([root])
            end = None
            while queue and end is None:
                kind, identifier = node = queue.popleft()
                if kind == 'entry':
                    for item_id in matches[identifier]:
                        target = ('item', item_id)
                        if target not in parents:
                            parents[target] = node
                            if stock[item_id] > 0:
                                end = target
                                break
                            queue.append(target)
                else:
                    for previous in entries:
                        target = ('entry', previous.id)
                        if assigned[previous.id].get(identifier, 0) > 0 and target not in parents:
                            parents[target] = node
                            queue.append(target)
            if end is None:
                break
            take = min(needed, stock[end[1]])
            node = end
            path = []
            while node != root:
                parent = parents[node]
                assert parent is not None
                path.append((parent, node))
                if parent[0] == 'item':
                    take = min(take, assigned[node[1]][parent[1]])
                node = parent
            for parent, node in path:
                if parent[0] == 'entry':
                    allocation = assigned[parent[1]]
                    allocation[node[1]] = allocation.get(node[1], 0) + take
                else:
                    assigned[node[1]][parent[1]] -= take
            stock[end[1]] -= take
            needed -= take
    return assigned


def planned_deck_quantities(db, deck):
    rows, free = deck_stock(db, deck)
    entries = sorted(deck.entries, key=requirement_order)
    owned = _match_stock(entries, rows, {r.id: r.quantity for r in rows})
    available = _match_stock(entries, rows, free)
    return {entry.id: {
        'owned_quantity': sum(owned[entry.id].values()),
        'available_quantity': sum(available[entry.id].values()),
        'available_prints': [{'collection_item_id': row.id, 'card_id': row.card_id,
                              'quantity': available[entry.id][row.id],
                              'variant': normalize_collection_variant(row.variant),
                              'condition': row.condition, 'lang': row.lang, 'card': row.card}
                             for row in rows if available[entry.id].get(row.id, 0) > 0],
    } for entry in entries}


def conversion_options(db, deck):
    from schemas import CardWithSet
    rows, free = deck_stock(db, deck)
    planned = planned_deck_quantities(db, deck)
    return {'entries': [
        {'entry_id': e.id, 'card_id': e.card_id, 'required_quantity': e.required_quantity,
         'requirement_mode': e.requirement_mode,
         'suggested': [{'collection_item_id': p['collection_item_id'], 'quantity': p['quantity']}
                       for p in planned[e.id]['available_prints']],
         'prints': [{'collection_item_id': r.id, 'card_id': r.card_id, 'available_quantity': free[r.id],
                     'variant': normalize_collection_variant(r.variant), 'condition': r.condition, 'lang': r.lang,
                     'card': CardWithSet.model_validate(r.card).model_dump(mode='json')}
                    for r in rows if free[r.id] and matches_requirement(e, r)]}
        for e in sorted(deck.entries, key=requirement_order)]}


def apply_conversion_selection(db, deck, selection):
    from collections import defaultdict
    from fastapi import HTTPException
    from models import BinderCard
    entries = {e.id: e for e in deck.entries}
    selected_ids = [s.entry_id for s in selection.entries]
    def reject():
        db.rollback()
        raise HTTPException(status_code=409, detail='Availability or requirements changed. Review the prints again.')
    if len(set(selected_ids)) != len(selected_ids) or set(selected_ids) != set(entries):
        reject()
    rows, free = deck_stock(db, deck, lock=True)
    items = {r.id: r for r in rows}
    chosen = []
    totals = defaultdict(int)
    for selected in selection.entries:
        entry = entries[selected.entry_id]
        if sum(p.quantity for p in selected.prints) != entry.required_quantity:
            reject()
        seen = set()
        for pick in selected.prints:
            item = items.get(pick.collection_item_id)
            if item is None or item.id in seen or not matches_requirement(entry, item) or pick.quantity > free[item.id]:
                reject()
            seen.add(item.id)
            free[item.id] -= pick.quantity
            key = (item.card_id, normalize_collection_variant(item.variant))
            totals[key] += pick.quantity
            chosen.append((key, item.id, pick.quantity))
    if any(n > 99 for n in totals.values()):
        reject()
    # Validation completes before changing any requirement or reservation.
    for row in list(deck.binder_cards):
        db.delete(row)
    db.flush()
    for (card_id, variant), quantity in totals.items():
        db.add(BinderCard(binder_id=deck.id, card_id=card_id, required_variant=variant,
                          requirement_mode='exact', required_quantity=quantity))
    allocations = defaultdict(int)
    for (card_id, variant), item_id, quantity in chosen:
        allocations[(card_id, variant, item_id)] += quantity
    for (card_id, variant, item_id), quantity in allocations.items():
        db.add(BinderCard(binder_id=deck.id, card_id=card_id, required_variant=variant,
                          collection_item_id=item_id, required_quantity=quantity))
    db.flush()
