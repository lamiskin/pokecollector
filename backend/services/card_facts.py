"""The card fields Live scan's set-aside rules read, as the catalogue serves them.

Live scan's "set aside" cue compares a captured card's price and artist with the
collector's rules, in the browser (frontend/src/utils/setAside.js). It needs the
same price keys the frontend's price helpers (utils/prices.js) read from a card,
so this dict uses the catalogue's own key names rather than a new shape.
"""

from __future__ import annotations

from typing import Any

# Cardmarket EUR and TCGplayer USD prices, Suruga-ya JPY display fields and the
# manual fallback, plus the variant flags the helpers use to pick a finish.
PRICE_FIELDS = (
    "price_market",
    "price_low",
    "price_trend",
    "price_avg1",
    "price_avg7",
    "price_avg30",
    "price_market_holo",
    "price_low_holo",
    "price_trend_holo",
    "price_avg1_holo",
    "price_avg7_holo",
    "price_avg30_holo",
    "price_tcg_normal_market",
    "price_tcg_reverse_market",
    "price_tcg_holo_market",
    "price_tcg_first_edition_market",
    "price_tcg_usd_to_eur",
    "price_source_lang",
    "price_jpy_low",
    "price_jpy_high",
    "price_jpy_marketplace",
    "price_jpy_variant",
    "price_jpy_eur_equivalent",
    "manual_value_override",
    "variants_normal",
    "variants_holo",
)


def card_facts(card: Any) -> dict[str, Any]:
    """The price and identity fields of one catalogue card, for set-aside rules.

    ``price_source`` is not a catalogue column (the server only sets it on
    computed valuations), so it reads as ``None`` here, as it does for any row
    the catalogue serves. ``tcgplayer_fallback_allowed`` is the card's own
    derived permission for the cross-language TCGplayer fallback.
    """
    facts: dict[str, Any] = {
        "id": card.id,
        "name": card.name,
        "artist": card.artist,
        "rarity": card.rarity,
        "lang": card.lang or "en",
        "price_source": getattr(card, "price_source", None),
        "tcgplayer_fallback_allowed": bool(card.tcgplayer_fallback_allowed),
        "playable_fingerprint": card.playable_fingerprint,
        "dex_ids": card.dex_ids,
    }
    for field in PRICE_FIELDS:
        facts[field] = getattr(card, field, None)
    return facts
