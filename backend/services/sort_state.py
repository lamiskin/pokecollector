"""The saved sort state on a scan job, and the rules for changing it."""
from __future__ import annotations

import copy

SORT_STATE_VERSION = 1


def new_sort_state() -> dict:
    return {
        "v": SORT_STATE_VERSION,
        "status": "open",
        "rev": 1,
        "choices": {},
        "plan": None,
        "ticks": {},
    }


def normalize_sort_state(raw) -> dict | None:
    if not isinstance(raw, dict):
        return None
    if raw.get("v") != SORT_STATE_VERSION:
        return None
    status = raw.get("status")
    if status not in {"open", "closed"}:
        return None
    rev = raw.get("rev")
    if isinstance(rev, bool) or not isinstance(rev, int) or rev < 0:
        return None
    choices = raw.get("choices")
    ticks = raw.get("ticks")
    return {
        "v": SORT_STATE_VERSION,
        "status": status,
        "rev": rev,
        "choices": copy.deepcopy(choices) if isinstance(choices, dict) else {},
        "plan": copy.deepcopy(raw.get("plan")),
        "ticks": copy.deepcopy(ticks) if isinstance(ticks, dict) else {},
    }


def merge_choices(state: dict, changes: dict) -> dict:
    """Merge answers into a copy of state; a null value removes that key."""
    updated = copy.deepcopy(state)
    choices = updated.setdefault("choices", {})
    if not isinstance(choices, dict):
        choices = updated["choices"] = {}
    for key, value in changes.items():
        key = str(key)
        if value is None:
            choices.pop(key, None)
        else:
            choices[key] = copy.deepcopy(value)
    updated["rev"] = int(updated.get("rev", 0)) + 1
    return updated
