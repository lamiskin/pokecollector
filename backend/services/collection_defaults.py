"""Owner-scoped "what did I record last" defaults for a card.

The catalogue does not always publish which finishes a printing is available
in, but the collector's own collection rows record the condition, variant,
printing-detail tags and language they chose before for that card. These helpers
expose the most recently created row as a *suggestion* only: nothing here
writes, re-validates inventory, or claims the catalogue has that finish.

Missing historical values stay missing. A row that never recorded a condition,
variant or language is reported with ``null`` for that field so the caller can
apply its own fallback; substituting ``NM``/``Normal``/``en`` here would present
a default as "previously recorded".
"""

from __future__ import annotations

from sqlalchemy import or_
from sqlalchemy.orm import Session

from models import Card, CollectionItem
from services.card_visibility import visible_custom_card_filter
from services.collection_variants import CANONICAL_VARIANTS, CANONICAL_VARIANT_SET

DEFAULTS_BATCH_MAX = 50
"""Maximum card ids accepted by the batch endpoint."""

SUGGESTION_SOURCE = "most_recent_row"
"""How the selected row was chosen (newest ``added_at``, then newest ``id``)."""

ROW_PROVENANCE_UNKNOWN = "unknown"
"""No collection column records a row's origin or human verification yet."""


def _recorded_text(value) -> str | None:
    """Return the recorded string, or ``None`` when nothing was recorded."""
    text = str(value).strip() if value is not None else ""
    return text or None


def _recorded_variant(value) -> str | None:
    """Return a canonical variant spelling, or ``None``; never coerce a value.

    Blank legacy input is reported as missing rather than Normal. A stored value
    outside the canonical set is also reported as missing instead of being
    rewritten into a finish the row never claimed.
    """
    text = _recorded_text(value)
    return text if text in CANONICAL_VARIANT_SET else None


def _distinct_recorded(values) -> set[str]:
    return {text for text in (_recorded_text(value) for value in values) if text}


def _conflicts(card_rows: list[CollectionItem]) -> dict:
    """Report where the caller's own history disagrees, field by field.

    Each list holds the distinct recorded values, in canonical variant order for
    variants and alphabetically otherwise. A list is empty when the rows agree
    (or only one value was ever recorded); two or more entries mean the history
    contradicts itself and the caller should ask instead of inheriting the
    newest row's value.
    """
    variants = _distinct_recorded(row.variant for row in card_rows)
    conditions = _distinct_recorded(row.condition for row in card_rows)
    languages = _distinct_recorded(row.lang for row in card_rows)

    def _disagreement(values: set[str], order=None) -> list[str]:
        if len(values) < 2:
            return []
        return [value for value in order if value in values] if order else sorted(values)

    return {
        "variants": _disagreement(variants, order=CANONICAL_VARIANTS),
        "conditions": _disagreement(conditions),
        "languages": _disagreement(languages),
    }


def suggestion_for_row(item: CollectionItem, card_rows: list[CollectionItem]) -> dict:
    """Describe one collection row as scan defaults (read-only).

    ``card_rows`` is every row this caller has for the same card (including
    ``item``); it supplies ``total_owned`` and the conflict summary.

    ``row_created_at`` is the collection row's creation timestamp
    (``CollectionItem.added_at``). It is not the last acquisition date and not a
    verification time: re-adding copies merges into an existing row without
    touching the timestamp.
    """
    total_owned = sum(int(row.quantity or 0) for row in card_rows)
    return {
        "condition": _recorded_text(item.condition),
        "variant": _recorded_variant(item.variant),
        "printing_details": [tag.name for tag in item.printing_detail_tags],
        "lang": _recorded_text(item.lang),
        "source": SUGGESTION_SOURCE,
        "source_row_id": item.id,
        "row_quantity": item.quantity,
        "total_owned": total_owned,
        "row_created_at": item.added_at.isoformat() if item.added_at else None,
        "provenance": ROW_PROVENANCE_UNKNOWN,
        "conflicts": _conflicts(card_rows),
    }


def known_card_ids(db: Session, user_id: int, card_ids: list[str]) -> list[str]:
    """Return ids that exist as cards this user may name, in input order.

    A card is known when the row exists and, for a custom card, is the user's own
    or a shared template. Catalogue cards are not filtered by configured sync
    language: the caller names an explicit id (for example a scan result), and
    404 stays reserved for ids with no card at all. No collection data is read
    here, so this reveals nothing about other collectors' rows.
    """
    unique_ids = list(dict.fromkeys(card_id for card_id in card_ids if card_id))
    if not unique_ids:
        return []
    found = {
        card_id
        for (card_id,) in db.query(Card.id).filter(
            Card.id.in_(unique_ids),
            or_(Card.is_custom.isnot(True), visible_custom_card_filter(user_id)),
        ).all()
    }
    return [card_id for card_id in unique_ids if card_id in found]


def collection_defaults_for_cards(
    db: Session,
    user_id: int,
    card_ids: list[str],
) -> dict[str, dict]:
    """Return per-card suggestion payloads keyed by card id, in input order.

    Ordering rule: ``added_at`` descending with the newest ``id`` first on ties.
    Rows without an ``added_at`` (legacy imports) sort after dated rows rather
    than masquerading as the newest. Cards with no rows still get an entry with
    ``suggestion: null`` and ``considered: 0``; unknown cards are the caller's
    concern (see :func:`known_card_ids`).
    """
    unique_ids = list(dict.fromkeys(card_id for card_id in card_ids if card_id))
    if not unique_ids:
        return {}

    rows = (
        db.query(CollectionItem)
        .filter(
            CollectionItem.user_id == user_id,
            CollectionItem.card_id.in_(unique_ids),
        )
        # ``is_(None)`` sorts false (dated) before true (undated) on every
        # supported backend, so undated legacy rows are never "most recent".
        .order_by(
            CollectionItem.added_at.is_(None),
            CollectionItem.added_at.desc(),
            CollectionItem.id.desc(),
        )
        .all()
    )

    rows_by_card: dict[str, list[CollectionItem]] = {}
    for row in rows:
        if row.card_id is None:
            continue
        rows_by_card.setdefault(row.card_id, []).append(row)

    result: dict[str, dict] = {}
    for card_id in unique_ids:
        card_rows = rows_by_card.get(card_id, [])
        result[card_id] = {
            "card_id": card_id,
            "suggestion": suggestion_for_row(card_rows[0], card_rows) if card_rows else None,
            "considered": len(card_rows),
        }
    return result
