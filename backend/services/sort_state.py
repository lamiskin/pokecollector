"""The saved sort state on a scan job, and the rules for changing it."""
from __future__ import annotations

import copy

from services.sort_rules import DEFAULT_RULES, SortRules, rules_to_state

SORT_STATE_VERSION = 1


def new_sort_state(rules=None) -> dict:
    selected = rules if isinstance(rules, SortRules) else DEFAULT_RULES
    return {
        "v": SORT_STATE_VERSION,
        "status": "open",
        "rev": 1,
        "choices": {},
        "plan": None,
        "ticks": {},
        "rules": rules_to_state(selected),
    }


def normalize_sort_state(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    if raw.get("v") != SORT_STATE_VERSION:
        return None
    status = raw.get("status")
    if status not in {"open", "closed", "stopped"}:
        return None
    rev = raw.get("rev")
    if isinstance(rev, bool) or not isinstance(rev, int) or rev < 0:
        return None
    choices = raw.get("choices")
    ticks = raw.get("ticks")
    rules = raw.get("rules")
    normalized = {
        "v": SORT_STATE_VERSION,
        "status": status,
        "rev": rev,
        "choices": copy.deepcopy(choices) if isinstance(choices, dict) else {},
        "plan": copy.deepcopy(raw.get("plan")),
        "ticks": copy.deepcopy(ticks) if isinstance(ticks, dict) else {},
        "rules": copy.deepcopy(rules) if isinstance(rules, dict) else None,
    }
    if "source" in raw:
        normalized["source"] = copy.deepcopy(raw.get("source"))
    if "left" in raw:
        normalized["left"] = copy.deepcopy(
            raw.get("left") if isinstance(raw.get("left"), list) else []
        )
    if isinstance(raw.get("frozen_view"), dict):
        frozen = raw.get("frozen_view")
        normalized["frozen_view"] = {
            "verdicts": copy.deepcopy(frozen.get("verdicts") if isinstance(frozen.get("verdicts"), dict) else {}),
            "questions": copy.deepcopy(frozen.get("questions") if isinstance(frozen.get("questions"), list) else []),
            "places": copy.deepcopy(frozen.get("places") if isinstance(frozen.get("places"), dict) else {}),
        }
    return normalized


def merge_choice_value(current, value):
    """Merge one item's answers; a changed card discards answers for the old card.

    Choosing another card (or correcting the card of an answer that did not
    store a card_id) makes every earlier finish, decision, copy and section
    answer refer to a card the collector is no longer looking at, so only the
    fields in the new answer survive.
    """
    if not isinstance(value, dict):
        return copy.deepcopy(value)
    if not isinstance(current, dict):
        return copy.deepcopy(value)
    incoming_card = value.get("card_id")
    if isinstance(incoming_card, str) and incoming_card:
        current_card = current.get("card_id")
        if not isinstance(current_card, str) or current_card != incoming_card:
            return copy.deepcopy(value)
    merged = copy.deepcopy(current)
    for field, fieldValue in value.items():
        fieldKey = str(field)
        if fieldValue is None:
            merged.pop(fieldKey, None)
        else:
            merged[fieldKey] = copy.deepcopy(fieldValue)
    return merged


def merge_choices(state: dict, changes: dict) -> dict:
    """Merge answers into a copy of state; a null value removes that key.

    Per-item answer objects merge field by field, so a later answer (a
    decision, a copy or a section) keeps the finish and condition already
    answered for the same card. A card change clears the earlier answers.
    """
    updated = copy.deepcopy(state)
    choices = updated.setdefault("choices", {})
    if not isinstance(choices, dict):
        choices = updated["choices"] = {}
    for key, value in changes.items():
        key = str(key)
        if value is None:
            choices.pop(key, None)
            continue
        choices[key] = merge_choice_value(choices.get(key), value)
    updated["rev"] = int(updated.get("rev", 0)) + 1
    return updated
