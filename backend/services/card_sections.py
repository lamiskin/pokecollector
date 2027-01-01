"""Classify a card into a binder section and its evolution family.

Pure functions over card fields and the bundled static data; no database
queries. Family data comes from backend/data/evolution_lines.json (generated
from PokeAPI CSV data). Japanese fallback names come from species_names_ja.json.
"""
from __future__ import annotations

import json
import re
import unicodedata
from collections import defaultdict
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
from services.sort_rules import DEFAULT_RULES, TYPE_SECTIONS, SortRules, special_kind

SECTIONS = (
    "grass", "fire", "water", "lightning", "psychic", "fighting",
    "darkness", "metal", "dragon", "colorless", "ex", "supporters",
    "items", "tools", "stadiums", "energy", "character", "regional",
    "special",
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
    fossil: bool = False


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
def _fossil_data():
    by_name: dict[str, tuple[str, str]] = {}
    names_by_line: dict[str, tuple[str, ...]] = {}
    line_by_member: dict[str, str] = {}
    for line in load_evolution_lines():
        fossil = line.get("fossil") if isinstance(line.get("fossil"), dict) else None
        if not fossil:
            continue
        line_id = str(line["id"])
        member = str(fossil.get("member") or f"fossil:{line_id}")
        names = tuple(
            str(name).strip() for name in (fossil.get("names") or [])
            if str(name).strip()
        )
        names_by_line[line_id] = names
        line_by_member[member] = line_id
        for name in names:
            by_name[_normalize_text(name)] = (line_id, member)
    return by_name, names_by_line, line_by_member


def fossil_member_for_name(name) -> tuple[str, str] | None:
    """(line_id, member_key) for a species-specific fossil Item name."""
    normalized = _normalize_text(name)
    if not normalized:
        return None
    return _fossil_data()[0].get(normalized)


def is_fossil_member_key(member_key) -> bool:
    return member_key is not None and str(member_key) in _fossil_data()[2]


def is_fossil_facts(facts) -> bool:
    return bool(getattr(facts, "fossil", False))


def fossil_line_for_member_key(member_key) -> str | None:
    if member_key is None:
        return None
    return _fossil_data()[2].get(str(member_key))


def fossil_names_for_line(line_id) -> tuple[str, ...]:
    return _fossil_data()[1].get(str(line_id), ())


def is_fossil_line(line_id) -> bool:
    return str(line_id) in _fossil_data()[1]


def family_pokemon_keys(records) -> set[tuple[str, str]]:
    """(line_id, lang) families that have an ordinary owned Pokémon."""
    keys: set[tuple[str, str]] = set()
    for record in records or ():
        facts = record.get("facts")
        if facts is None or is_fossil_facts(facts):
            continue
        line_id = getattr(facts, "line_id", None)
        if not line_id or getattr(facts, "section", None) not in TYPE_SECTIONS:
            continue
        if record.get("ordered"):
            continue
        keys.add((str(line_id), str(record.get("lang") or "")))
    return keys


def resolve_fossil_members(records, family_keys) -> dict:
    """One fossil joins each family that has a Pokémon; the rest are Items."""
    grouped = defaultdict(list)
    for record in records or ():
        facts = record.get("facts")
        if not is_fossil_facts(facts):
            continue
        key = (str(facts.line_id), str(record.get("lang") or ""))
        grouped[key].append(record)
    resolved = {}
    for key, group in grouped.items():
        if key not in family_keys:
            for record in group:
                resolved[record["id"]] = CardPlacementFacts("items")
            continue
        chosen = min(group, key=lambda record: (record.get("rank") or (), str(record.get("id"))))
        for record in group:
            resolved[record["id"]] = record["facts"] if record is chosen else CardPlacementFacts("items")
    return resolved


@lru_cache(maxsize=1)
def load_species_names_ja() -> dict[str, str]:
    return json.loads(_data_path("species_names_ja.json").read_text(encoding="utf-8"))


def validate_evolution_lines(lines, expected_species=None) -> dict:
    """Raise ValueError when the family data repeats or misses a species."""
    seen: dict[str, str] = {}
    _fossil_names_seen: set[str] = set()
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
        fossil = line.get("fossil")
        if fossil is not None:
            if not isinstance(fossil, dict):
                raise ValueError(f"Malformed fossil in line {line_id}: {fossil!r}")
            member = str(fossil.get("member") or "")
            member_keys = {str(entry[0]) for entry in members}
            if not member or member not in member_keys:
                raise ValueError(f"Unknown fossil member in line {line_id}: {fossil!r}")
            names = fossil.get("names")
            if (
                not isinstance(names, (list, tuple)) or not names
                or any(not isinstance(name, str) or not name.strip() for name in names)
            ):
                raise ValueError(f"Malformed fossil names in line {line_id}: {names!r}")
            for name in names:
                normalized = _normalize_text(name)
                if normalized in _fossil_names_seen:
                    raise ValueError(f"Duplicate fossil name: {name}")
                _fossil_names_seen.add(normalized)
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
    return card_facts(card)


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


def is_regional_name(name) -> bool:
    """True when a Pokémon species name starts with a regional form word."""
    text = (
        unicodedata.normalize("NFKC", str(name or ""))
        .replace("\u2019", "'")
        .strip()
    )
    if not text:
        return False
    parts = [text]
    match = re.match(r"^.+?'s\s+(.+)$", text)
    if match:
        parts.append(match.group(1).strip())
    for index, character in enumerate(text):
        if character == "\u306e" and index > 0:
            parts.append(text[index + 1:].strip())
    english_prefixes = ("alolan ", "galarian ", "hisuian ", "paldean ")
    japanese_prefixes = (
        "\u30a2\u30ed\u30fc\u30e9", "\u30ac\u30e9\u30eb",
        "\u30d2\u30b9\u30a4", "\u30d1\u30eb\u30c7\u30a2",
    )
    for part in parts:
        if not part:
            continue
        folded = part.casefold()
        if any(folded.startswith(prefix) for prefix in english_prefixes):
            return True
        if any(part.startswith(prefix) for prefix in japanese_prefixes):
            return True
    return False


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
            if section == "items":
                fossil = fossil_member_for_name(getattr(card, "name", None))
                if fossil is not None:
                    line_id, member_key = fossil
                    return CardPlacementFacts(
                        "items", line_id=line_id, member_key=member_key,
                        reason="fossil", fossil=True,
                    )
            return CardPlacementFacts(section)
        return CardPlacementFacts(None, reason="trainer_kind")
    if supertype and supertype not in _POKEMON_TYPES:
        return CardPlacementFacts(None, reason="unknown")
    if not is_normal_card(card):
        return CardPlacementFacts("ex")
    name = getattr(card, "name", None)
    if rules.character and owner_name(name):
        return CardPlacementFacts("character")
    if rules.regional and is_regional_name(name):
        return CardPlacementFacts("regional")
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
    if is_fossil_member_key(member_key):
        line_id = fossil_line_for_member_key(member_key)
        names = fossil_names_for_line(line_id)
        return names[0] if names else None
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
