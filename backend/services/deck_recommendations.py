"""Read-only proposals: reserve exact plan demand before offering equivalent prints."""
from collections import defaultdict

from sqlalchemy.orm import joinedload

from models import Card, CollectionItem
from schemas import CardWithSet
from services.binder_allocations import collection_binder_allocation_counts
from services.collection_csv import normalize_collection_variant


def deck_recommendations(db, deck):
    entries = sorted(deck.entries, key=lambda entry: (entry.required_variant is None, entry.id))
    fingerprints = {entry.card.playable_fingerprint for entry in entries
                    if entry.card and not entry.card.is_custom and entry.card.playable_fingerprint}
    card_ids = {entry.card_id for entry in entries}
    rows = db.query(CollectionItem).join(Card).options(
        joinedload(CollectionItem.card).joinedload(Card.set_ref),
    ).filter(CollectionItem.user_id == deck.user_id, CollectionItem.quantity > 0,
             (Card.id.in_(card_ids) | Card.playable_fingerprint.in_(fingerprints))).order_by(CollectionItem.id).all()
    usage = collection_binder_allocation_counts(db, deck.user_id, [row.id for row in rows])
    stock = defaultdict(int)
    cards = {}
    for row in rows:
        cards[row.card_id] = row.card
        stock[(row.card_id, normalize_collection_variant(row.variant))] += max(row.quantity - usage.get(row.id, 0), 0)

    from services.deck_groups import planned_deck_quantities, equivalent_requirement
    planned = planned_deck_quantities(db, deck)
    shortages = {}
    for entry in entries:
        shortages[entry.id] = entry.required_quantity - planned[entry.id]['available_quantity']
        for used in planned[entry.id]['available_prints']:
            stock[(used['card_id'], used['variant'])] -= used['quantity']

    capacity = defaultdict(lambda: 99)
    for entry in entries:
        if entry.required_variant and not equivalent_requirement(entry):
            capacity[(entry.card_id, entry.required_variant)] -= entry.required_quantity
    recommendations = []
    for entry in entries:
        source = entry.card
        need = shortages[entry.id]
        if equivalent_requirement(entry) or not need or not source or source.is_custom or not source.playable_fingerprint:
            continue
        replacements = []
        for (card_id, variant), available in sorted(stock.items()):
            target = cards[card_id]
            if (not available or card_id == entry.card_id or target.is_custom
                    or target.lang != source.lang or target.playable_fingerprint != source.playable_fingerprint
                    or (entry.required_variant and variant != entry.required_variant)):
                continue
            take = min(need, available, max(capacity[(card_id, variant)], 0))
            if take:
                capacity[(card_id, variant)] -= take
                replacements.append({'card_id': card_id, 'variant': variant, 'quantity': take})
                stock[(card_id, variant)] -= take
                need -= take
            if not need:
                break
        if replacements:
            recommendations.append({
                'entry_id': entry.id, 'card_id': entry.card_id, 'variant': entry.required_variant,
                'required_quantity': entry.required_quantity, 'missing_quantity': shortages[entry.id],
                'replacements': replacements,
            })
    return {
        'recommendations': recommendations,
        'cards': {card_id: CardWithSet.model_validate(card).model_dump(mode='json')
                  for card_id, card in cards.items()
                  if any(row['card_id'] == card_id for rec in recommendations for row in rec['replacements'])},
    }
