"""Organise my cards endpoints: overview, preview, start, ticks and finish."""
from __future__ import annotations

import json

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy.orm import Session

from api.auth import get_current_user
from database import get_db
from models import User
from schemas import (
    SortOrganiseFinishRequest,
    SortOrganiseRequest,
    SortOrganiseTickUpdate,
)
from services.binder_allocations import lock_user_card_allocations
from services.sort_moves import SortMoveError, apply_tick
from services.sort_organise import (
    list_view,
    new_organise_state,
    organise_sections,
    organise_source_binders,
    parse_state_row,
    plan_organise,
    state_row,
    state_setup,
    store_state_row,
    tick_answer,
    validate_organise_request,
)
from services.sort_rules import rules_from_options
from services.sort_setup import (
    load_saved_sort_setup,
    normalize_sort_setup,
    require_valid_sort_setup,
    setup_problem,
)

router = APIRouter()


def _planning_setup(db: Session, user_id: int) -> dict:
    setup = require_valid_sort_setup(db, user_id)
    return {**setup, "rules": rules_from_options(setup)}


def _open_state(db: Session, user: User, *, populate: bool) -> tuple:
    row = state_row(db, user.id, populate=populate)
    return row, parse_state_row(row)


def _missing_state():
    return HTTPException(
        status_code=409,
        detail={
            "code": "organise_not_started",
            "message": "There is no open organise list.",
        },
    )


def _stale_rev(state: dict):
    return HTTPException(
        status_code=409,
        detail={
            "code": "stale_rev",
            "rev": state.get("rev"),
            "message": "The list changed. Refresh and try again.",
        },
    )


@router.get("")
def get_organise(
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    saved = load_saved_sort_setup(db, current_user.id)
    setup_ready = saved is not None and setup_problem(db, current_user.id, saved) is None
    base_setup = saved if saved is not None else normalize_sort_setup({})
    rules = rules_from_options(base_setup)
    row = state_row(db, current_user.id)
    state = parse_state_row(row)
    open_view = None
    if state is not None and state.get("status") == "open":
        open_view = list_view(db, current_user, state)
    return {
        "setup_ready": setup_ready,
        "binders": organise_source_binders(db, current_user, base_setup),
        "sections": organise_sections(db, current_user, rules),
        "open": open_view,
    }


@router.post("/preview")
def preview_organise(
    body: SortOrganiseRequest,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    setup = _planning_setup(db, current_user.id)
    payload = validate_organise_request(db, current_user, setup, body)
    result = plan_organise(db, current_user, setup, payload)
    return result["preview"]


@router.post("/start")
def start_organise(
    body: SortOrganiseRequest,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    try:
        with db.no_autoflush:
            lock_user_card_allocations(db, current_user.id)
        row, existing = _open_state(db, current_user, populate=True)
        if existing is not None and existing.get("status") == "open":
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "organise_open_exists",
                    "message": "An organise list is already open. Finish it first.",
                },
            )
        setup = _planning_setup(db, current_user.id)
        payload = validate_organise_request(db, current_user, setup, body)
        result = plan_organise(db, current_user, setup, payload)
        state = new_organise_state(setup, result)
        store_state_row(db, current_user.id, row, state)
        db.commit()
        return list_view(db, current_user, state)
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise


@router.post("/ticks")
def tick_organise(
    body: SortOrganiseTickUpdate,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    try:
        with db.no_autoflush:
            lock_user_card_allocations(db, current_user.id)
        row, state = _open_state(db, current_user, populate=True)
        if state is None or state.get("status") != "open":
            raise _missing_state()
        if body.rev != state.get("rev"):
            raise _stale_rev(state)
        plan = state.get("plan") if isinstance(state.get("plan"), dict) else {}
        tasks = plan.get("tasks") if isinstance(plan.get("tasks"), list) else []
        task = next(
            (entry for entry in tasks if str(entry.get("id")) == str(body.task_id)),
            None,
        )
        if task is None:
            raise HTTPException(
                status_code=404,
                detail={
                    "code": "organise_task_missing",
                    "message": "That task is not in this list.",
                },
            )
        updated, changed = apply_tick(
            db, current_user.id, None, state, state_setup(state), task, bool(body.on),
        )
        if changed:
            updated["rev"] = int(state.get("rev", 0)) + 1
            row.value = json.dumps(updated, separators=(",", ":"))
            db.flush()
            db.commit()
            current_state = updated
        else:
            db.rollback()
            current_state = state
        return tick_answer(db, current_user, current_state)
    except SortMoveError as error:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail={"code": error.code, "message": error.message},
        ) from error
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise


@router.post("/finish")
def finish_organise(
    body: SortOrganiseFinishRequest,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    try:
        with db.no_autoflush:
            lock_user_card_allocations(db, current_user.id)
        row, state = _open_state(db, current_user, populate=True)
        if state is None or state.get("status") != "open":
            raise _missing_state()
        if body.rev != state.get("rev"):
            raise _stale_rev(state)
        db.delete(row)
        db.commit()
        return {"status": "finished"}
    except HTTPException:
        db.rollback()
        raise
    except Exception:
        db.rollback()
        raise
