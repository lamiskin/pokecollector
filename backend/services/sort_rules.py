"""Rules for the sort-feedback sections and special-card pools.

Pure functions only: no database queries. ``card_sections`` may import this
module at module level; this module never imports ``card_sections`` at module
level (only inside the functions that need ``SECTIONS`` or its helpers), so
there is no import cycle.
"""
from __future__ import annotations

from dataclasses import dataclass

from services.card_mechanics import is_normal_card
from services.rarities import canonical_rarity

SPECIAL_KINDS = ("ex", "rare", "art", "ace", "pikachu")
TYPE_SECTIONS = (
    "grass", "fire", "water", "lightning", "psychic", "fighting",
    "darkness", "metal", "dragon", "colorless",
)

_ART_RARITIES = frozenset({"Illustration rare", "Special illustration rare"})
_ACE_RARITIES = frozenset({"ACE SPEC Rare"})
_PIKACHU_RARITIES = frozenset({"Pikachu Rare"})
_RARE_RARITIES = frozenset({
    "Double rare", "Triple Rare", "Ultra Rare", "Shiny Ultra Rare",
    "Secret Rare", "Hyper rare", "Mega Hyper Rare", "Mega Attack Rare",
    "Futuristic Rare", "Black White Rare", "RGB Rare", "Full Art Trainer",
})


@dataclass(frozen=True)
class SortRules:
    special_on: bool = False
    kinds: frozenset = frozenset()
    holo: bool = False
    character: bool = False
    regional: bool = False
    whole_families: bool = False

    def __post_init__(self):
        kinds = frozenset(
            kind for kind in (self.kinds or ()) if kind in SPECIAL_KINDS
        )
        special_on = bool(self.special_on)
        if not special_on:
            kinds = frozenset()
            holo = False
        else:
            holo = bool(self.holo)
        object.__setattr__(self, "special_on", special_on)
        object.__setattr__(self, "kinds", kinds)
        object.__setattr__(self, "holo", holo)
        object.__setattr__(self, "character", bool(self.character))
        object.__setattr__(self, "regional", bool(self.regional))
        object.__setattr__(self, "whole_families", bool(self.whole_families))


DEFAULT_RULES = SortRules()


def _boolean(value, default: bool) -> bool:
    return value if isinstance(value, bool) else default


def normalize_options(raw) -> dict:
    """Only real boolean values count; anything else takes the default."""
    source = raw if isinstance(raw, dict) else {}
    special_raw = source.get("special")
    special_source = special_raw if isinstance(special_raw, dict) else {}
    return {
        "special": {
            "enabled": _boolean(special_source.get("enabled"), False),
            "ex": _boolean(special_source.get("ex"), True),
            "rare": _boolean(special_source.get("rare"), True),
            "art": _boolean(special_source.get("art"), True),
            "ace": _boolean(special_source.get("ace"), True),
            "pikachu": _boolean(special_source.get("pikachu"), True),
            "holo": _boolean(special_source.get("holo"), True),
        },
        "character": _boolean(source.get("character"), False),
        "regional": _boolean(source.get("regional"), False),
        "wholeFamilies": _boolean(source.get("wholeFamilies"), False),
    }


def rules_from_options(options) -> SortRules:
    normalized = normalize_options(options)
    special = normalized["special"]
    enabled = special["enabled"]
    if not enabled:
        return SortRules(
            special_on=False,
            kinds=frozenset(),
            holo=False,
            character=normalized["character"],
            regional=normalized["regional"],
            whole_families=normalized["wholeFamilies"],
        )
    return SortRules(
        special_on=True,
        kinds=frozenset(
            kind for kind in SPECIAL_KINDS if special[kind]
        ),
        holo=special["holo"],
        character=normalized["character"],
        regional=normalized["regional"],
        whole_families=normalized["wholeFamilies"],
    )


def rules_to_state(rules: SortRules) -> dict:
    """JSON-safe state for the open sort's copied rules."""
    return {
        "special_on": bool(rules.special_on),
        "kinds": sorted(rules.kinds),
        "holo": bool(rules.holo),
        "character": bool(rules.character),
        "regional": bool(rules.regional),
        "whole_families": bool(rules.whole_families),
    }


def rules_from_state(raw) -> SortRules:
    """Rebuild rules from their stored state; malformed input is the default."""
    if not isinstance(raw, dict):
        return DEFAULT_RULES
    special_on = raw.get("special_on")
    kinds = raw.get("kinds")
    holo = raw.get("holo")
    character = raw.get("character")
    regional = raw.get("regional", False)
    whole_families = raw.get("whole_families", False)
    if not isinstance(special_on, bool):
        return DEFAULT_RULES
    if not isinstance(holo, bool) or not isinstance(character, bool):
        return DEFAULT_RULES
    if not isinstance(regional, bool) or not isinstance(whole_families, bool):
        return DEFAULT_RULES
    if isinstance(kinds, str) or not isinstance(kinds, (list, tuple)):
        return DEFAULT_RULES
    if not all(isinstance(kind, str) and kind in SPECIAL_KINDS for kind in kinds):
        return DEFAULT_RULES
    return SortRules(
        special_on=special_on,
        kinds=frozenset(kinds),
        holo=holo,
        character=character,
        regional=regional,
        whole_families=whole_families,
    )


def rules_of(setup) -> SortRules:
    if isinstance(setup, dict):
        rules = setup.get("rules")
        if isinstance(rules, SortRules):
            return rules
    return DEFAULT_RULES


def effective_mark(mark, rules: SortRules):
    """A page marked 'ex' is shown as 'special' only while the ex kind is on."""
    if mark == "ex" and "ex" in rules.kinds:
        return "special"
    return mark


def available_sections(rules: SortRules, marked=()) -> list[str]:
    from services.card_sections import SECTIONS

    marked_sections = set(marked or ())
    result = []
    for section in SECTIONS:
        if section == "special" and not (rules.special_on or "special" in marked_sections):
            continue
        if section == "character" and not (rules.character or "character" in marked_sections):
            continue
        if section == "regional" and not (rules.regional or "regional" in marked_sections):
            continue
        if section == "ex" and "ex" in rules.kinds:
            continue
        result.append(section)
    return result


def _is_trainer_or_energy(card) -> bool:
    from services.card_sections import _ENERGY_TYPES, _TRAINER_TYPES, _normalize_text

    supertype = _normalize_text(getattr(card, "supertype", None))
    return supertype in _ENERGY_TYPES or supertype in _TRAINER_TYPES


def special_kind(card, rules: SortRules) -> str | None:
    """The enabled special kind for this card, or None for ordinary cards."""
    rarity = canonical_rarity(getattr(card, "rarity", None))
    kinds = rules.kinds
    if "art" in kinds and rarity in _ART_RARITIES:
        return "art"
    if "ace" in kinds and rarity in _ACE_RARITIES:
        return "ace"
    if "pikachu" in kinds and rarity in _PIKACHU_RARITIES:
        return "pikachu"
    if not _is_trainer_or_energy(card) and not is_normal_card(card):
        # A mechanic card never falls through to "rare".
        return "ex" if "ex" in kinds else None
    if "rare" in kinds and rarity in _RARE_RARITIES:
        return "rare"
    return None


def pool(facts) -> str:
    if getattr(facts, "section", None) == "special":
        if getattr(facts, "special_kind", None) == "ex":
            return "special-name"
        return "special-printing"
    return "ordinary"
