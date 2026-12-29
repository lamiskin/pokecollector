"""Shared card identity helpers.

The "same card" rule is language plus name, ignoring case, surrounding space
and curly apostrophes. Binder wishes and sort new cards both use it.
"""
from __future__ import annotations


def same_name_key(value) -> str:
    return str(value or "").replace("\u2019", "'").strip().casefold()


def same_name_values(lang, name, other_lang, other_name) -> bool:
    return lang == other_lang and same_name_key(name) == same_name_key(other_name)


def same_name(card, other) -> bool:
    """Whether two card-like objects are the same card by language and name."""
    return same_name_values(
        getattr(card, "lang", None),
        getattr(card, "name", None),
        getattr(other, "lang", None),
        getattr(other, "name", None),
    )
