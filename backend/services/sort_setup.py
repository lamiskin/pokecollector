"""Sort new cards: the saved setup and the binder checks it must pass.

The setup is stored per collector. The starting binder and Singles box must be
different, unprotected collection binders with no marked pages, and that is
re-checked whenever a sort uses them: a binder may have been deleted or marked
since the setup was saved.
"""
from __future__ import annotations

import json

from fastapi import HTTPException
from sqlalchemy.orm import Session

from models import Binder, UserSetting
from services.binder_wishes import CONDITION_ORDER
from services.collection_variants import CANONICAL_VARIANT_SET
from services.sort_rules import normalize_options

SORT_SETUP_KEY = "sort_cards_setup"
ROOM_VALUES = (4, 8, 12)
DEFAULT_CONDITION = "NM"
DEFAULT_ROOM = 4


def _binder_id(value) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, str):
        text = value.strip()
        if text.isdigit() and int(text) > 0:
            return int(text)
    return None


def _variant(value) -> str | None:
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text or text.casefold() == "mixed":
        return None
    return text if text in CANONICAL_VARIANT_SET else None


def _condition(value) -> str:
    if isinstance(value, str) and value.strip() in CONDITION_ORDER:
        return value.strip()
    return DEFAULT_CONDITION


def _room(value) -> int:
    if isinstance(value, bool):
        return DEFAULT_ROOM
    if isinstance(value, int) and value in ROOM_VALUES:
        return value
    if isinstance(value, str) and value.strip().isdigit():
        number = int(value.strip())
        if number in ROOM_VALUES:
            return number
    return DEFAULT_ROOM


def normalize_sort_setup(raw) -> dict:
    """Only known values, bounded; anything else falls back to the default."""
    source = raw if isinstance(raw, dict) else {}
    options = normalize_options(source)
    return {
        "holdBinderId": _binder_id(source.get("holdBinderId")),
        "boxBinderId": _binder_id(source.get("boxBinderId")),
        "variant": _variant(source.get("variant")),
        "condition": _condition(source.get("condition")),
        "room": _room(source.get("room")),
        "special": options["special"],
        "character": options["character"],
        "regional": options["regional"],
        "wholeFamilies": options["wholeFamilies"],
    }


def setup_row(db: Session, user_id: int) -> UserSetting | None:
    return (
        db.query(UserSetting)
        .filter(UserSetting.user_id == user_id, UserSetting.key == SORT_SETUP_KEY)
        .first()
    )


def load_saved_sort_setup(db: Session, user_id: int) -> dict | None:
    row = setup_row(db, user_id)
    if row is None:
        return None
    try:
        return normalize_sort_setup(json.loads(row.value))
    except (TypeError, ValueError):
        return None


def save_sort_setup(db: Session, user_id: int, setup: dict) -> dict:
    normalized = normalize_sort_setup(setup)
    value = json.dumps(normalized, separators=(",", ":"))
    row = setup_row(db, user_id)
    if row is None:
        db.add(UserSetting(user_id=user_id, key=SORT_SETUP_KEY, value=value))
    else:
        row.value = value
    db.commit()
    return normalized


def save_sort_options(db: Session, user_id: int, options) -> dict:
    """Save only the special/character/regional options, creating the setup if needed."""
    setup = load_saved_sort_setup(db, user_id) or normalize_sort_setup({})
    normalized = normalize_options(options)
    setup["special"] = normalized["special"]
    setup["character"] = normalized["character"]
    setup["regional"] = normalized["regional"]
    setup["wholeFamilies"] = normalized["wholeFamilies"]
    return save_sort_setup(db, user_id, setup)


def _is_collection_binder(binder: Binder) -> bool:
    return (binder.binder_type or "collection") == "collection"


def setup_problem(db: Session, user_id: int, setup: dict) -> tuple[str, str] | None:
    """Why this setup cannot be used, or None when both binders are valid."""
    hold_id = setup.get("holdBinderId")
    box_id = setup.get("boxBinderId")
    if hold_id is None or box_id is None:
        return "missing_binder", "Choose a starting binder and a Singles box."
    if int(hold_id) == int(box_id):
        return "same_binder", "The starting binder and Singles box must be different."
    for label, binder_id in (("starting binder", hold_id), ("Singles box", box_id)):
        binder = (
            db.query(Binder)
            .filter(Binder.id == int(binder_id), Binder.user_id == user_id)
            .first()
        )
        if binder is None:
            return "binder_missing", f"The {label} no longer exists."
        if not _is_collection_binder(binder):
            return "binder_type", f"The {label} is not a collection binder."
        if bool(binder.sort_protected):
            return "binder_protected", f"The {label} is protected."
        if binder.page_sections:
            return "binder_marked", f"The {label} has marked pages."
    return None


def require_valid_sort_setup(db: Session, user_id: int) -> dict:
    """The saved setup, re-checked against the binders as they are now."""
    setup = load_saved_sort_setup(db, user_id)
    if setup is None:
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_setup_missing", "message": "Set up which binder new cards go into first."},
        )
    problem = setup_problem(db, user_id, setup)
    if problem is not None:
        code, message = problem
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_setup_invalid", "reason": code, "message": message},
        )
    return setup
