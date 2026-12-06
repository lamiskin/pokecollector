"""Does the collector already own the card a live CollectorVision answer names?

Live scan's optional "already own it" cue (docs/FORK_LIVE_CAPTURE_PLAN.md). Two
steps, both conservative, because a false "you own this" sends a card to the
wrong physical pile:

1. **Map** a CollectorVision match (a TCGplayer printing: name, set, collector
   number, language) to exactly one app card. The set is found by its code
   ("SV03: Obsidian Flames" → ``sv03``), or for English by its name ("XY -
   Flashfire", "Base Set"); then the card by collector number, and for English
   also by name. Japanese set and card names in the app are Japanese while the
   catalogue's are English, so Japanese cards match on set code and number
   only. An English set the app does not know by code or name (the catalogue's
   "SV: Scarlet & Violet 151" for the app's "151", or "Deck Exclusives" and
   "Battle Academy 2024", which reprint a set's cards under the set's numbers) is
   found by its printed set size instead: the set whose printed total is the
   number's ``/total`` and which has a card of that name at that number
   (``_by_printed_total``). Anything other than exactly one card maps to nothing.
2. **Check** ownership at the levels the collector chose, in the scope chosen
   (the whole collection, or copies filed in chosen lists or binders):

   * ``exact``: this printing, any finish or condition (copies owned);
   * ``reprint``: another printing of the same card (same playable text,
     ``playable_fingerprint``);
   * ``species``: another card of the same Pokémon (shared ``dex_ids``; many
     Japanese cards have none, so this level mostly works for English).

   The first chosen level that holds is the answer.

Mappings and per-collector ownership indexes are cached briefly: a live session
asks once per capture, and a collection does not change mid-session often
enough to matter for a cue.
"""

from __future__ import annotations

import re
import threading
import time
import unicodedata
from dataclasses import dataclass, field
from typing import Any, Iterable

from sqlalchemy.orm import Session

from models import Binder, BinderCard, Card, CollectionItem, Set
from services.card_facts import card_facts

LEVELS = ("exact", "reprint", "species")
SCOPES = ("collection", "lists")
INDEX_TTL_S = 30.0
SETS_TTL_S = 600.0
MAPPING_CACHE_SIZE = 2048


# ── text normalisation ───────────────────────────────────────────────────

def _norm(text: Any) -> str:
    """Lowercase letters and digits only, accents dropped ("Poké Pad" → ``poke pad``)."""
    folded = unicodedata.normalize("NFKD", str(text or "")).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", " ", folded.lower()).strip()


def set_code(code: Any) -> str:
    """``SV03`` → ``sv3``, ``SWSH07`` → ``swsh7``, ``M1S`` → ``m1s``.

    TCGdex pads some set ids (``sv03``) and not others (``swsh7``); the
    catalogue pads differently. Dropping zero padding after letters makes both
    sides comparable.
    """
    lowered = str(code or "").strip().lower()
    return re.sub(r"(?<=[a-z])0+(?=\d)", "", lowered)


def number_core(number: Any) -> str:
    """``137/197`` → ``137``, ``007`` → ``7``, ``TG01`` → ``tg1``, ``SV-P`` kept."""
    head = str(number or "").split("/")[0].strip().lower()
    match = re.fullmatch(r"([a-z]*)0*(\d+)([a-z]*)", head)
    if match:
        return f"{match.group(1)}{int(match.group(2))}{match.group(3)}"
    return head


def split_cv_set(text: Any) -> tuple[str | None, str | None]:
    """``"SV03: Obsidian Flames"`` → (``SV03``, ``Obsidian Flames``);
    ``"XY - Flashfire"`` → (None, ``Flashfire``); ``"Base Set"`` → (None, ``Base Set``)."""
    raw = str(text or "").strip()
    if not raw:
        return None, None
    if ": " in raw:
        code, name = raw.split(": ", 1)
        return code.strip() or None, name.strip() or None
    if " - " in raw:
        return None, raw.split(" - ", 1)[1].strip() or None
    return None, raw


def cv_name_base(name: Any) -> str:
    """``"Mega Abomasnow ex - 018/063"`` → ``mega abomasnow ex``; brackets dropped."""
    base = str(name or "").split(" - ")[0]
    base = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", base)
    return _norm(base)


def _plain_energy(name: str) -> str:
    """``basic fighting energy`` → ``fighting energy``: the catalogue says "Basic", the app often not."""
    return re.sub(r"^basic (\w+ energy)$", r"\1", name)


def _same_name(cv_name: Any, card_name: Any) -> bool:
    ours, theirs = _plain_energy(cv_name_base(cv_name)), _plain_energy(_norm(card_name))
    if not ours or not theirs:
        return False
    return ours == theirs or ours.startswith(theirs + " ") or theirs.startswith(ours + " ")


# ── mapping a CollectorVision match to an app card ──────────────────────

_sets_cache: dict[str, tuple[float, list[tuple[str, str, str | None, int | None]]]] = {}
_mapping_cache: dict[tuple, str | None] = {}
_cache_lock = threading.Lock()


def _sets_for(db: Session, lang: str) -> list[tuple[str, str, str | None, int | None]]:
    """``(tcg_set_id, normalised code, normalised name, printed total)`` for one language."""
    now = time.monotonic()
    with _cache_lock:
        cached = _sets_cache.get(lang)
        if cached and now - cached[0] < SETS_TTL_S:
            return cached[1]
    rows = db.query(Set.tcg_set_id, Set.id, Set.name, Set.printed_total).filter(Set.lang == lang).all()
    sets = []
    for tcg_set_id, set_id, name, printed_total in rows:
        raw_id = tcg_set_id or (str(set_id).rsplit("_", 1)[0] if set_id else None)
        if raw_id:
            sets.append((raw_id, set_code(raw_id), _norm(name) or None, printed_total or None))
    with _cache_lock:
        _sets_cache[lang] = (now, sets)
    return sets


def map_match(db: Session, match: dict[str, Any]) -> Card | None:
    """The one app card this CollectorVision match names, or ``None``."""
    lang = str(match.get("lang") or "en").strip().lower()
    core = number_core(match.get("number"))
    if not core:
        return None
    key = (lang, str(match.get("set") or ""), core, cv_name_base(match.get("name")))
    with _cache_lock:
        if key in _mapping_cache:
            card_id = _mapping_cache[key]
            return db.get(Card, card_id) if card_id else None

    code, set_name = split_cv_set(match.get("set"))
    wanted_code = set_code(code) if code else None
    wanted_name = _norm(set_name) if set_name else None
    sets = _sets_for(db, lang)
    set_ids = [
        raw_id for raw_id, normalised, name, _total in sets
        if (wanted_code and normalised == wanted_code)
        or (lang == "en" and wanted_name and name == wanted_name)
    ]
    found: Card | None = None
    if set_ids:
        found = _unique_card(db, match, lang, set_ids, core)
    elif lang == "en":
        found = _by_printed_total(db, match, sets, core)
    with _cache_lock:
        if len(_mapping_cache) >= MAPPING_CACHE_SIZE:
            _mapping_cache.clear()
        _mapping_cache[key] = found.id if found else None
    return found


# A set this small (McDonald's collections, ~15 cards) is renumbered from 1
# every year, so its number and size say little about which year's card it is.
MIN_PRINTED_TOTAL_FALLBACK = 30


def _unique_card(db: Session, match: dict[str, Any], lang: str, set_ids: list[str], core: str) -> Card | None:
    """The one card in these sets at this number (and, in English, with this name)."""
    cards = (
        db.query(Card)
        .filter(Card.lang == lang, Card.set_id.in_(set_ids))
        .filter((Card.is_custom.is_(False)) | (Card.is_custom.is_(None)))
        .all()
    )
    hits = [card for card in cards if number_core(card.number) == core]
    if lang == "en":
        hits = [card for card in hits if _same_name(match.get("name"), card.name)]
    unique = {card.id: card for card in hits}
    return next(iter(unique.values())) if len(unique) == 1 else None


def _printed_total(number: Any) -> int | None:
    """``056/132`` → 132; ``None`` without a numeric ``/total``."""
    parts = str(number or "").split("/")
    if len(parts) != 2:
        return None
    tail = parts[1].strip()
    return int(tail) if tail.isdigit() and int(tail) > 0 else None


def _by_printed_total(db: Session, match: dict[str, Any], sets, core: str) -> Card | None:
    """An English card whose catalogue set the app does not know, found by set size.

    The catalogue files some printings under sets the app has no counterpart
    for, or names differently: Scarlet & Violet 151 (app: "151"), and Deck
    Exclusives, Battle Academy and Professor Program reprints, which keep the
    original set's number and size (``056/132`` is Mega Evolution's Alakazam).
    The card must be the only one of that name at that number across every set
    with that printed total; the name check is what makes this safe, since many
    sets share a size.
    """
    total = _printed_total(match.get("number"))
    if total is None or total < MIN_PRINTED_TOTAL_FALLBACK:
        return None
    set_ids = [raw_id for raw_id, _code, _name, printed in sets if printed == total]
    if not set_ids:
        return None
    return _unique_card(db, match, "en", set_ids, core)


# ── ownership ───────────────────────────────────────────────────────────

@dataclass
class OwnershipIndex:
    """What one collector owns in one scope, ready for the three levels."""

    quantity: dict[str, int] = field(default_factory=dict)
    lists: dict[str, set[str]] = field(default_factory=dict)
    fingerprint: dict[str, str] = field(default_factory=dict)
    dex: dict[str, frozenset] = field(default_factory=dict)
    place: dict[str, tuple[str | None, str | None]] = field(default_factory=dict)


_index_cache: dict[tuple, tuple[float, OwnershipIndex]] = {}


def _dex_ids(raw: Any) -> frozenset:
    if not isinstance(raw, (list, tuple)):
        return frozenset()
    return frozenset(value for value in raw if isinstance(value, int) and not isinstance(value, bool))


def build_index(db: Session, user_id: int, scope: str = "collection", binder_ids: Iterable[int] = ()) -> OwnershipIndex:
    index = OwnershipIndex()
    if scope == "lists":
        ids = sorted({int(value) for value in binder_ids})
        if not ids:
            return index
        rows = (
            db.query(BinderCard.card_id, BinderCard.required_quantity, Binder.name)
            .join(Binder, Binder.id == BinderCard.binder_id)
            .filter(Binder.user_id == user_id, Binder.id.in_(ids), BinderCard.collection_item_id.isnot(None))
            .all()
        )
        for card_id, quantity, name in rows:
            if not card_id:
                continue
            index.quantity[card_id] = index.quantity.get(card_id, 0) + max(1, int(quantity or 1))
            index.lists.setdefault(card_id, set()).add(name)
    else:
        rows = (
            db.query(CollectionItem.card_id, CollectionItem.quantity)
            .filter(CollectionItem.user_id == user_id, CollectionItem.card_id.isnot(None))
            .all()
        )
        for card_id, quantity in rows:
            index.quantity[card_id] = index.quantity.get(card_id, 0) + max(1, int(quantity or 1))
    if index.quantity:
        cards = (
            db.query(Card.id, Card.playable_fingerprint, Card.dex_ids, Card.set_id, Card.number, Card.lang)
            .filter(Card.id.in_(list(index.quantity)))
            .all()
        )
        set_names = {}
        set_keys = {(set_id, lang) for _id, _fp, _dex, set_id, _number, lang in cards if set_id}
        if set_keys:
            for tcg_set_id, lang, name in db.query(Set.tcg_set_id, Set.lang, Set.name).filter(
                Set.tcg_set_id.in_([key[0] for key in set_keys])
            ):
                set_names[(tcg_set_id, lang)] = name
        for card_id, fingerprint, dex_ids, set_id, number, lang in cards:
            if fingerprint:
                index.fingerprint[card_id] = fingerprint
            index.dex[card_id] = _dex_ids(dex_ids)
            index.place[card_id] = (set_names.get((set_id, lang)) or set_id, number)
    return index


def ownership_index(db: Session, user_id: int, scope: str = "collection", binder_ids: Iterable[int] = ()) -> OwnershipIndex:
    key = (user_id, scope, tuple(sorted({int(value) for value in binder_ids})) if scope == "lists" else ())
    now = time.monotonic()
    with _cache_lock:
        cached = _index_cache.get(key)
        if cached and now - cached[0] < INDEX_TTL_S:
            return cached[1]
    index = build_index(db, user_id, scope, key[2])
    with _cache_lock:
        _index_cache[key] = (now, index)
    return index


def ownership(card: Card, index: OwnershipIndex, levels: Iterable[str]) -> dict[str, Any]:
    """The levels that hold for ``card``, and the first chosen one that does."""
    chosen = [level for level in LEVELS if level in set(levels)]
    result: dict[str, Any] = {"level": None}
    if "exact" in chosen:
        result["exact"] = {
            "count": index.quantity.get(card.id, 0),
            "lists": sorted(index.lists.get(card.id, ())),
        }
    if "reprint" in chosen:
        fingerprint = card.playable_fingerprint
        others = [
            card_id for card_id, owned in index.fingerprint.items()
            if fingerprint and owned == fingerprint and card_id != card.id
        ]
        example = sorted(others)[0] if others else None
        place = index.place.get(example, (None, None)) if example else (None, None)
        result["reprint"] = {
            "count": sum(index.quantity.get(card_id, 0) for card_id in others),
            "set": place[0],
            "number": place[1],
        }
    if "species" in chosen:
        dex = _dex_ids(card.dex_ids)
        others = [
            card_id for card_id, owned in index.dex.items()
            if dex and card_id != card.id and owned & dex
        ]
        result["species"] = {"count": len(others)}
    for level in chosen:
        if result[level]["count"] > 0:
            result["level"] = level
            break
    return result


def check(
    db: Session,
    user_id: int,
    match: dict[str, Any],
    *,
    levels: Iterable[str],
    scope: str = "collection",
    binder_ids: Iterable[int] = (),
    facts: bool = False,
    card: Card | None = None,
    by_id: bool = False,
) -> dict[str, Any]:
    """The whole answer for one captured card; ``card`` is None when unmapped.

    ``facts`` also maps the card when no level is asked, so the set-aside rules
    get its prices and artist; ``facts`` is then the card's facts (None when
    unmapped) and ``level`` stays None.

    ``by_id`` means the caller already resolved the card (``card``, or None
    when that id is unknown or not visible) and ``match`` is not mapped.
    """
    levels = [level for level in LEVELS if level in set(levels)]
    if not levels and not facts:
        return {"card": None, "level": None}
    if not by_id:
        card = map_match(db, match)
    if card is None:
        return {"card": None, "level": None, **({"facts": None} if facts else {})}
    answer: dict[str, Any] = {
        "card": {"id": card.id, "name": card.name, "set": card.set_id, "number": card.number, "lang": card.lang},
        "level": None,
    }
    if levels:
        index = ownership_index(db, user_id, scope if scope in SCOPES else "collection", binder_ids)
        answer = {**answer, **ownership(card, index, levels)}
    if facts:
        answer["facts"] = card_facts(card)
    return answer


def clear_caches() -> None:
    """Test hook: drop cached sets, mappings and indexes."""
    with _cache_lock:
        _sets_cache.clear()
        _mapping_cache.clear()
        _index_cache.clear()
