"""Daily price history from markets other than the original Cardmarket columns.

``price_history`` keeps the Cardmarket figures it always had. Every other market
is an entry in ``PRICE_HISTORY_SOURCES`` that turns a card into quotes, so adding
one needs neither a schema change nor a change to the recorder or the API.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable, Iterable

from services.price_utils import is_valid_price

TCGPLAYER_FINISH_FIELDS = (
    ("Normal", "price_tcg_normal_market"),
    ("Holo", "price_tcg_holo_market"),
    ("Reverse Holo", "price_tcg_reverse_market"),
    ("First Edition", "price_tcg_first_edition_market"),
)


@dataclass(frozen=True)
class HistoryQuote:
    """One price as its market states it, with that day's rate to EUR."""

    amount: float
    currency: str
    eur_rate: float
    # Empty when the market does not tell finishes apart.
    finish: str = ""


@dataclass(frozen=True)
class PriceHistorySource:
    key: str
    quotes: Callable[[Any], Iterable[HistoryQuote]]


def _tcgplayer_quotes(card) -> Iterable[HistoryQuote]:
    for finish, field in TCGPLAYER_FINISH_FIELDS:
        yield HistoryQuote(getattr(card, field, None), "USD", getattr(card, "price_tcg_usd_to_eur", None), finish)


PRICE_HISTORY_SOURCES: tuple[PriceHistorySource, ...] = (
    PriceHistorySource("tcgplayer", _tcgplayer_quotes),
)


def history_quote_rows(cards: Iterable[Any], recorded_on, sources=None) -> list[dict]:
    """Rows for ``price_history_quotes``, leaving out prices that cannot be used."""
    return [
        {
            "card_id": card.id,
            "date": recorded_on,
            "source": source.key,
            "finish": quote.finish,
            "amount": float(quote.amount),
            "currency": quote.currency,
            "eur_rate": float(quote.eur_rate),
        }
        for card in cards
        for source in (PRICE_HISTORY_SOURCES if sources is None else sources)
        for quote in source.quotes(card)
        if is_valid_price(quote.amount) and is_valid_price(quote.eur_rate)
    ]


def price_history_with_quotes(history: Iterable[Any], quotes: Iterable[Any]) -> list[dict]:
    """One entry per day, oldest first, including days that only have quotes."""
    fields = ("id", "card_id", "date", "price_low", "price_mid", "price_high", "price_market", "price_trend")
    days = {row.date: {**{field: getattr(row, field) for field in fields}, "quotes": []} for row in history}
    for quote in quotes:
        day = days.setdefault(quote.date, {"card_id": quote.card_id, "date": quote.date, "quotes": []})
        day["quotes"].append({
            field: getattr(quote, field) for field in ("source", "finish", "amount", "currency", "eur_rate")
        })
    return [days[date] for date in sorted(days)]
