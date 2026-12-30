"""Pure comparison rules for sorting a new card against the copies you own.

Inputs are plain mappings (or objects) with ``rarity``, ``variant`` and
``condition``. No database session, no writes. The final placement tasks live
in a later step; this module only answers "is the new card better, same,
worse, or does the collector need to decide?".
"""
from __future__ import annotations

from services.binder_wishes import CONDITION_ORDER
from services.collection_variants import CANONICAL_VARIANTS
from services.rarities import canonical_rarity, rarity_rank

FINISH_ORDER = {"Normal": 0, "Reverse Holo": 1, "Holo": 2}
FIRST_EDITION = "First Edition"


def _field(copy, key, default=None):
    if isinstance(copy, dict):
        return copy.get(key, default)
    return getattr(copy, key, default)


def _relation(new, old, direction):
    """+1 new is better, -1 new is worse, 0 equal, None unclear."""
    if direction > 0:
        return 1
    if direction < 0:
        return -1
    return 0


def _rarity_relation(new, old):
    new_rank = rarity_rank(new)
    old_rank = rarity_rank(old)
    if new_rank is not None and old_rank is not None:
        return _relation(new_rank, old_rank, new_rank - old_rank)
    if new_rank is None and old_rank is None:
        new_name = canonical_rarity(new)
        old_name = canonical_rarity(old)
        if new_name == old_name:
            return 0
        return None
    # One side has a rarity we cannot rank; equal or different are both unclear.
    return None


def _finish_relation(new, old):
    new = str(new) if new is not None else None
    old = str(old) if old is not None else None
    if new == old:
        return 0
    if new == FIRST_EDITION or old == FIRST_EDITION:
        return None
    if new in FINISH_ORDER and old in FINISH_ORDER:
        return _relation(new, old, FINISH_ORDER[new] - FINISH_ORDER[old])
    return None


def _condition_relation(new, old):
    if new == old:
        return 0
    if new in CONDITION_ORDER and old in CONDITION_ORDER:
        new_index = CONDITION_ORDER.index(new)
        old_index = CONDITION_ORDER.index(old)
        # Earlier in CONDITION_ORDER is better (Mint better than NM, etc.).
        return _relation(new, old, old_index - new_index)
    return None


def compare_new_to_owned(new_copy, owned_copy) -> str:
    """Compare one new copy with one owned copy: swap, keep, same or ask.

    Rarity comes first, then finish (Holo > Reverse Holo > Normal), then
    condition. A better rarity/finish wins even with a lesser finish, but a
    worse condition still asks. Identical copies are the same.
    """
    rarity = _rarity_relation(_field(new_copy, "rarity"), _field(owned_copy, "rarity"))
    finish = _finish_relation(_field(new_copy, "variant"), _field(owned_copy, "variant"))
    condition = _condition_relation(_field(new_copy, "condition"), _field(owned_copy, "condition"))
    if rarity is None:
        return "ask"
    if rarity != 0:
        if condition is None:
            return "ask"
        if rarity > 0:
            return "ask" if condition < 0 else "swap"
        return "keep"
    if finish is None:
        return "ask"
    if finish != 0:
        if condition is None:
            return "ask"
        if finish > 0:
            return "ask" if condition < 0 else "swap"
        return "keep"
    if condition is None:
        return "ask"
    if condition > 0:
        return "swap"
    if condition < 0:
        return "keep"
    return "same"


def _copy_movable(copy) -> bool:
    if isinstance(copy, dict):
        if "movable" in copy:
            return bool(copy["movable"])
        location = copy.get("location")
        if isinstance(location, dict):
            return str(location.get("kind") or "none") in {"pocket", "not_placed", "none"}
    return True


def verdict_for_copies(new_copy, owned_copies) -> dict:
    """The verdict for a new copy against every copy that counts as yours.

    Returns ``{"verdict", "question", "copy", "copies"}`` where verdict is one
    of ``new``, ``swap``, ``keep``, ``same``, ``ask`` or ``stay``; question is
    ``None`` or the kind of question the collector needs to answer.
    """
    owned = [copy for copy in (owned_copies or []) if copy is not None]
    if not owned:
        return {"verdict": "new", "question": None, "copy": None, "copies": []}
    movable = [copy for copy in owned if _copy_movable(copy)]
    if len(movable) > 1:
        return {
            "verdict": "ask",
            "question": "choose_copy",
            "copy": None,
            "copies": movable,
        }
    if len(movable) == 1:
        result = compare_new_to_owned(new_copy, movable[0])
        question = "compare" if result == "ask" else None
        return {
            "verdict": result,
            "question": question,
            "copy": movable[0],
            "copies": owned,
        }
    # Every copy is protected or in a Real Deck: never a swap.
    comparisons = [compare_new_to_owned(new_copy, copy) for copy in owned]
    if any(result in {"swap", "ask"} for result in comparisons):
        return {
            "verdict": "ask",
            "question": "keep_both",
            "copy": None,
            "copies": owned,
        }
    if any(result == "keep" for result in comparisons):
        return {"verdict": "keep", "question": None, "copy": None, "copies": owned}
    return {"verdict": "same", "question": None, "copy": None, "copies": owned}


def better_new_copy(first, second) -> str:
    """Which of two new copies continues: ``first``, ``second`` or ``ask``."""
    result = compare_new_to_owned(first, second)
    if result in {"swap", "same"}:
        return "first"
    if result == "keep":
        return "second"
    return "ask"


def available_finishes(card) -> list[str]:
    """Finishes the catalogue says this card exists in, in stable order."""
    flags = (
        ("variants_normal", "Normal"),
        ("variants_reverse", "Reverse Holo"),
        ("variants_holo", "Holo"),
        ("variants_first_edition", FIRST_EDITION),
    )
    found = []
    for attr, name in flags:
        if getattr(card, attr, None) is True and name in CANONICAL_VARIANTS:
            found.append(name)
    return found


def finish_verdicts(new_copy, owned_copies, finishes) -> dict:
    """Verdict for each finish the new card might be in."""
    result = {}
    for finish in finishes:
        candidate = dict(new_copy) if isinstance(new_copy, dict) else {
            "rarity": _field(new_copy, "rarity"),
            "variant": finish,
            "condition": _field(new_copy, "condition"),
        }
        candidate["variant"] = finish
        result[finish] = verdict_for_copies(candidate, owned_copies)["verdict"]
    return result


def needs_finish_question(new_copy, owned_copies, finishes) -> bool:
    """Ask only when the card exists in several finishes and verdicts differ."""
    unique = list(dict.fromkeys(finishes or []))
    if len(unique) <= 1:
        return False
    verdicts = finish_verdicts(new_copy, owned_copies, unique)
    return len(set(verdicts.values())) > 1
