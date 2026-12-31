"""Classify a card into a binder section and its evolution family.

Pure functions over card fields and the bundled static data; no database
queries. Family data comes from backend/data/evolution_lines.json (generated
from PokeAPI CSV data). Japanese fallback names come from species_names_ja.json.
"""
from __future__ import annotations

import json
import re
import unicodedata
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from services.card_mechanics import is_normal_card
from services.deck_analysis import _POKEMON_TYPE_ALIASES
from services.pokedex import load_pokedex, pokedex_by_id
from services.pokedex_forms import (
    _aliases_by_dex,
    _normalize,
    classify_pokedex_entries,
)
from services.sort_rules import DEFAULT_RULES, SortRules, special_kind

SECTIONS = (
    "grass", "fire", "water", "lightning", "psychic", "fighting",
    "darkness", "metal", "dragon", "colorless", "ex", "supporters",
    "items", "tools", "stadiums", "energy", "character", "special",
)
SECTION_SET = frozenset(SECTIONS)

_DATA_DIR = Path(__file__).resolve().parent.parent / "data"

_POKEMON_TYPES = {"pokemon"}
_ENERGY_TYPES = {"energy", "energie", "energia"}
_TRAINER_TYPES = {"trainer", "dresseur"}

_TRAINER_SECTIONS = {
    "supporter": "supporters", "unterstutzerkarte": "supporters",
    "stadium": "stadiums", "stadionkarte": "stadiums", "stade": "stadiums",
    "tool": "tools", "pokemon-ausrustung": "tools", "outil": "tools",
    "item": "items", "itemkarte": "items", "objet": "items",
    "technical machine": "items", "technische maschine": "items",
    "machine technique": "items", "rocket's secret machine": "items",
}

_TYPE_TO_SECTION = {
    "Grass": "grass", "Fire": "fire", "Water": "water",
    "Lightning": "lightning", "Psychic": "psychic", "Fairy": "psychic",
    "Fighting": "fighting", "Darkness": "darkness", "Metal": "metal",
    "Dragon": "dragon", "Colorless": "colorless",
}


@dataclass(frozen=True)
class CardPlacementFacts:
    section: str | None
    line_id: str | None = None
    member_key: str | None = None
    reason: str | None = None
    special_kind: str | None = None


def _normalize_text(value) -> str:
    raw = str(value or "").strip().casefold().replace("\u2019", "'")
    return "".join(
        character for character in unicodedata.normalize("NFKD", raw)
        if not unicodedata.combining(character)
    ).strip()


def _data_path(name: str) -> Path:
    return _DATA_DIR / name


@lru_cache(maxsize=1)
def load_evolution_lines() -> tuple[dict, ...]:
    return tuple(json.loads(_data_path("evolution_lines.json").read_text(encoding="utf-8")))


@lru_cache(maxsize=1)
def evolution_lines_by_id() -> dict[str, dict]:
    return {str(line["id"]): line for line in load_evolution_lines()}


@lru_cache(maxsize=1)
def _line_id_by_member_key() -> dict[str, str]:
    index = {}
    for line in load_evolution_lines():
        line_id = str(line["id"])
        for member in line.get("members", []):
            index[str(member[0])] = line_id
        for key in line.get("optional", []):
            index[str(key)] = line_id
    return index


@lru_cache(maxsize=1)
def load_species_names_ja() -> dict[str, str]:
    return json.loads(_data_path("species_names_ja.json").read_text(encoding="utf-8"))


def validate_evolution_lines(lines, expected_species=None) -> dict:
    """Raise ValueError when the family data repeats or misses a species."""
    seen: dict[str, str] = {}
    line_ids: set[str] = set()
    for line in lines:
        line_id = str(line.get("id", ""))
        if not line_id or line_id in line_ids:
            raise ValueError(f"Invalid or duplicate line id: {line_id!r}")
        line_ids.add(line_id)
        if line.get("section") not in SECTION_SET:
            raise ValueError(f"Unknown section in line {line_id}: {line.get('section')!r}")
        members = line.get("members") or []
        if not members:
            raise ValueError(f"Line {line_id} has no members")
        for member in members:
            if not isinstance(member, (list, tuple)) or len(member) != 2:
                raise ValueError(f"Malformed member in line {line_id}: {member!r}")
            key = str(member[0])
            if key in seen:
                raise ValueError(f"Duplicate species key: {key}")
            seen[key] = line_id
        for key in line.get("optional", []):
            key = str(key)
            if key in seen:
                raise ValueError(f"Duplicate species key: {key}")
            seen[key] = line_id
    expected = {
        str(dex_id) for dex_id in
        (pokedex_by_id().keys() if expected_species is None else expected_species)
    }
    missing = sorted(expected - set(seen), key=lambda value: int(value))
    if missing:
        raise ValueError(f"Missing species keys: {missing[:10]}")
    return {
        "lines": len(line_ids),
        "species": len(expected),
        "optional_lines": sum(1 for line in lines if line.get("optional")),
    }


def _reduce_member_key(key: str) -> str:
    if ":" in key:
        base, form = key.split(":", 1)
        if form.startswith("mega"):
            return base
    return key


def _line_for_entry_key(entry_key: str) -> tuple[dict | None, str | None]:
    if not entry_key:
        return None, None
    key = _reduce_member_key(str(entry_key))
    index = _line_id_by_member_key()
    line_id = index.get(key)
    if line_id is None and ":" in key:
        # Unknown form data (for example an upstream form mismatch): use the
        # base family line, which is the same evolution line.
        base = key.split(":", 1)[0]
        if base in index:
            key = base
            line_id = index[base]
    if line_id is None:
        return None, None
    return evolution_lines_by_id().get(line_id), key


@lru_cache(maxsize=1)
def _name_alias_index() -> tuple[tuple[str, int], ...]:
    rows = []
    for dex_id, aliases in _aliases_by_dex().items():
        for alias in aliases:
            if alias:
                rows.append((alias, int(dex_id)))
    rows.sort(key=lambda row: (-len(row[0]), row[1]))
    return tuple(rows)


@lru_cache(maxsize=1)
def _japanese_name_index() -> tuple[tuple[str, int], ...]:
    rows = []
    for dex_id, name in load_species_names_ja().items():
        if name:
            rows.append((unicodedata.normalize("NFKC", name), int(dex_id)))
    rows.sort(key=lambda row: (-len(row[0]), row[1]))
    return tuple(rows)


def _entry_key_for_dex_ids(name, dex_ids, tcg_card_id) -> str | None:
    entries = classify_pokedex_entries(
        name, dex_ids, tcg_card_id=tcg_card_id, is_pokemon=True,
    )
    return entries[0] if entries else None


def _match_name_entry_key(name, tcg_card_id) -> str | None:
    normalized = _normalize(name)
    if normalized:
        padded = f" {normalized} "
        for alias, dex_id in _name_alias_index():
            if f" {alias} " in padded:
                entry_key = _entry_key_for_dex_ids(name, [dex_id], tcg_card_id)
                if entry_key:
                    return entry_key
    raw = unicodedata.normalize("NFKC", str(name or ""))
    if raw:
        for ja_name, dex_id in _japanese_name_index():
            if ja_name in raw:
                entry_key = _entry_key_for_dex_ids(name, [dex_id], tcg_card_id)
                if entry_key:
                    return entry_key
    return None


def _section_from_types(types) -> str | None:
    if not isinstance(types, (list, tuple)):
        return None
    for raw in types:
        if not str(raw or "").strip():
            continue
        key = _normalize_text(raw)
        canonical = _POKEMON_TYPE_ALIASES.get(key)
        if canonical and canonical in _TYPE_TO_SECTION:
            return _TYPE_TO_SECTION[canonical]
    return None


def _trainer_section(trainer_type) -> str | None:
    if trainer_type is None:
        return None
    value = _normalize_text(trainer_type)
    return _TRAINER_SECTIONS.get(value)


def classify(card) -> CardPlacementFacts:
    """Return the section and family facts for one card, without queries."""
    supertype = _normalize_text(getattr(card, "supertype", None))
    if supertype in _ENERGY_TYPES:
        return CardPlacementFacts("energy")
    if supertype in _TRAINER_TYPES:
        section = _trainer_section(getattr(card, "trainer_type", None))
        if section:
            return CardPlacementFacts(section)
        return CardPlacementFacts(None, reason="trainer_kind")
    if supertype and supertype not in _POKEMON_TYPES:
        # An unrecognised supertype cannot safely be placed.
        return CardPlacementFacts(None, reason="unknown")

    name = getattr(card, "name", None)
    if not is_normal_card(card):
        return CardPlacementFacts("ex")

    tcg_card_id = getattr(card, "tcg_card_id", None)
    dex_ids = getattr(card, "dex_ids", None)
    entry_key = _entry_key_for_dex_ids(name, dex_ids, tcg_card_id)
    if entry_key:
        line, member_key = _line_for_entry_key(entry_key)
        if line is not None:
            return CardPlacementFacts(line["section"], str(line["id"]), member_key)

    matched_key = _match_name_entry_key(name, tcg_card_id)
    if matched_key:
        line, member_key = _line_for_entry_key(matched_key)
        if line is not None:
            return CardPlacementFacts(
                line["section"], str(line["id"]), member_key, reason="name",
            )

    section = _section_from_types(getattr(card, "types", None))
    if section:
        return CardPlacementFacts(section)
    return CardPlacementFacts(None, reason="unknown")


@lru_cache(maxsize=1)
def _japanese_species_prefixes() -> tuple[str, ...]:
    names = {
        unicodedata.normalize("NFKC", name)
        for name in load_species_names_ja().values()
        if name
    }
    return tuple(sorted(names, key=len, reverse=True))


def owner_name(name) -> str | None:
    """The owner part of a card name such as "Hop's Zacian" or ホップのザシアン.

    Handles English ``'s`` names and Japanese ``の`` names. German and French
    owner names are not supported.
    """
    text = (
        unicodedata.normalize("NFKC", str(name or ""))
        .replace("\u2019", "'")
        .strip()
    )
    if not text:
        return None
    match = re.match(r"^(.+?)'s\s+(.+)$", text)
    if match:
        owner = match.group(1).strip()
        rest = match.group(2).strip()
        if owner and _match_name_entry_key(rest, None):
            return owner
    prefixes = _japanese_species_prefixes()
    for index, character in enumerate(text):
        if character != "の" or index == 0:
            continue
        after = text[index + 1:]
        if any(after.startswith(species) for species in prefixes):
            before = text[:index].strip()
            if before:
                return before
    return None


def card_facts(card, rules: SortRules = DEFAULT_RULES, *, special=False) -> CardPlacementFacts:
    """Section and family facts under the sort rules; never rewrites a mark."""
    if special and rules.special_on:
        return CardPlacementFacts(
            "special",
            special_kind=special_kind(card, rules) or "holo",
        )
    kind = special_kind(card, rules)
    if kind:
        return CardPlacementFacts("special", special_kind=kind)
    supertype = _normalize_text(getattr(card, "supertype", None))
    if supertype in _ENERGY_TYPES:
        return CardPlacementFacts("energy")
    if supertype in _TRAINER_TYPES:
        section = _trainer_section(getattr(card, "trainer_type", None))
        if section:
            return CardPlacementFacts(section)
        return CardPlacementFacts(None, reason="trainer_kind")
    if supertype and supertype not in _POKEMON_TYPES:
        return CardPlacementFacts(None, reason="unknown")
    if not is_normal_card(card):
        return CardPlacementFacts("ex")
    name = getattr(card, "name", None)
    if rules.character and owner_name(name):
        return CardPlacementFacts("character")
    tcg_card_id = getattr(card, "tcg_card_id", None)
    dex_ids = getattr(card, "dex_ids", None)
    entry_key = _entry_key_for_dex_ids(name, dex_ids, tcg_card_id)
    line = None
    member_key = None
    reason = None
    if entry_key:
        line, member_key = _line_for_entry_key(entry_key)
    if line is None:
        matched_key = _match_name_entry_key(name, tcg_card_id)
        if matched_key:
            line, member_key = _line_for_entry_key(matched_key)
            if line is not None:
                reason = "name"
    if line is not None:
        section = _section_from_types(getattr(card, "types", None))
        if section is None:
            return CardPlacementFacts(
                None, str(line["id"]), member_key, reason="colour",
            )
        return CardPlacementFacts(section, str(line["id"]), member_key, reason=reason)
    section = _section_from_types(getattr(card, "types", None))
    if section:
        return CardPlacementFacts(section)
    return CardPlacementFacts(None, reason="unknown")


def plain_species_name(member_key: str | None, lang: str | None = "en") -> str | None:
    """The plain species name for a member key, used to choose its pocket card."""
    if not member_key:
        return None
    base = str(member_key).split(":", 1)[0]
    try:
        dex_id = int(base)
    except (TypeError, ValueError):
        return None
    if lang in {"ja", "jp"}:
        return load_species_names_ja().get(str(dex_id))
    entry = pokedex_by_id().get(dex_id)
    if not entry:
        return None
    if lang == "de":
        return entry.get("name_de") or entry.get("name_en")
    return entry.get("name_en")
