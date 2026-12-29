"""Sort new cards: binder marks, setup, verdicts and saved sort state."""
import copy
import datetime

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from api.auth import get_current_user
from database import get_db
from models import Binder, BinderPlacement, BinderWish, Card, ScanJob, ScanJobItem, User
from schemas import SortBinderPatch, SortChoicesUpdate
from services.binder_places import find_places, load_binder_world, unit_key
from services.binder_wishes import CONDITION_ORDER
from services.card_match import same_name_key
from services.card_sections import SECTION_SET, classify, evolution_lines_by_id
from services.collection_variants import CANONICAL_VARIANT_SET
from services.sort_compare import (
    available_finishes,
    better_new_copy,
    finish_verdicts,
    needs_finish_question,
    verdict_for_copies,
)
from services.sort_copies import copies_for_card, find_copy, load_owned_copies
from services.sort_setup import (
    load_saved_sort_setup,
    normalize_sort_setup,
    require_valid_sort_setup,
    save_sort_setup,
    setup_problem,
)
from services.sort_state import merge_choices, new_sort_state, normalize_sort_state

router = APIRouter()


def _is_collection(binder: Binder) -> bool:
    return (binder.binder_type or "collection") == "collection"


def _layout_payload(binder: Binder):
    if not (binder.layout_pages and binder.layout_rows and binder.layout_columns):
        return None
    return {
        "page_count": binder.layout_pages,
        "rows": binder.layout_rows,
        "columns": binder.layout_columns,
    }


def _page_counts(db: Session, user_id: int, binder_ids: list[int]):
    placed = {}
    wished = {}
    if not binder_ids:
        return placed, wished
    for binder_id, page, count in (
        db.query(BinderPlacement.binder_id, BinderPlacement.page, func.count(BinderPlacement.id))
        .join(Binder, Binder.id == BinderPlacement.binder_id)
        .filter(Binder.user_id == user_id, BinderPlacement.binder_id.in_(binder_ids))
        .group_by(BinderPlacement.binder_id, BinderPlacement.page)
        .all()
    ):
        placed[(binder_id, page)] = count
    for binder_id, page, count in (
        db.query(BinderWish.binder_id, BinderWish.page, func.count(BinderWish.id))
        .join(Binder, Binder.id == BinderWish.binder_id)
        .filter(Binder.user_id == user_id, BinderWish.binder_id.in_(binder_ids))
        .group_by(BinderWish.binder_id, BinderWish.page)
        .all()
    ):
        wished[(binder_id, page)] = count
    return placed, wished


def _marks(binder: Binder) -> dict:
    return binder.page_sections if isinstance(binder.page_sections, dict) else {}


def _marked_section(binder: Binder, page: int):
    marks = _marks(binder)
    section = marks.get(str(page))
    if section is None:
        section = marks.get(page)
    return section


def _binder_payload(binder: Binder, placed: dict, wished: dict) -> dict:
    layout = _layout_payload(binder)
    pages = []
    if layout is not None:
        for page in range(1, layout["page_count"] + 1):
            pages.append({
                "page": page,
                "section": _marked_section(binder, page),
                "placed": placed.get((binder.id, page), 0),
                "wished": wished.get((binder.id, page), 0),
            })
    return {
        "id": binder.id,
        "name": binder.name,
        "color": binder.color,
        "layout": layout,
        "protected": bool(binder.sort_protected),
        "pages": pages,
    }


@router.get("/binders")
def get_sort_binders(
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    binders = (
        db.query(Binder)
        .filter(
            Binder.user_id == current_user.id,
            or_(Binder.binder_type == "collection", Binder.binder_type.is_(None)),
        )
        .order_by(Binder.id)
        .all()
    )
    placed, wished = _page_counts(db, current_user.id, [binder.id for binder in binders])
    return {"binders": [_binder_payload(binder, placed, wished) for binder in binders]}


@router.patch("/binders/{binder_id}")
def patch_sort_binder(
    binder_id: int,
    update: SortBinderPatch,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    binder = (
        db.query(Binder)
        .filter(Binder.id == binder_id, Binder.user_id == current_user.id)
        .with_for_update(of=Binder)
        .first()
    )
    if not binder:
        raise HTTPException(status_code=404, detail="Binder not found")
    if not _is_collection(binder):
        raise HTTPException(status_code=409, detail="Only collection binders can be marked")

    page_changes = {}
    if update.pages is not None:
        layout = _layout_payload(binder)
        if layout is None:
            raise HTTPException(status_code=409, detail="Pages are off for this binder")
        for raw_page, raw_section in update.pages.items():
            try:
                page = int(str(raw_page))
            except (TypeError, ValueError) as exc:
                raise HTTPException(status_code=422, detail="Invalid page number") from exc
            if str(raw_page).strip() != str(page) or page < 1 or page > layout["page_count"]:
                raise HTTPException(status_code=422, detail="Page is outside this binder")
            if raw_section is not None and raw_section not in SECTION_SET:
                raise HTTPException(status_code=422, detail="Unknown section")
            page_changes[page] = raw_section

    if page_changes:
        merged = dict(_marks(binder))
        for page, section in page_changes.items():
            key = str(page)
            if section is None:
                merged.pop(key, None)
            else:
                merged[key] = section
        binder.page_sections = merged
    if update.protected is not None:
        binder.sort_protected = bool(update.protected)
    binder.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(binder)
    placed, wished = _page_counts(db, current_user.id, [binder.id])
    return _binder_payload(binder, placed, wished)


# ── setup: starting binder, Singles box, finish, condition, room ──────────


@router.get("/setup")
def get_sort_setup(
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    saved = load_saved_sort_setup(db, current_user.id)
    return saved if saved is not None else normalize_sort_setup({})


@router.put("/setup")
def put_sort_setup(
    data: dict,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    setup = normalize_sort_setup(data)
    problem = setup_problem(db, current_user.id, setup)
    if problem is not None:
        code, message = problem
        status = 404 if code == "binder_missing" else 422
        raise HTTPException(status_code=status, detail=message)
    return save_sort_setup(db, current_user.id, setup)


# ── sort state on a scan job ───────────────────────────────────────────────


def _own_job(db: Session, job_id: int, user: User, *, for_update: bool = False) -> ScanJob:
    query = db.query(ScanJob).filter(ScanJob.id == job_id, ScanJob.user_id == user.id)
    if for_update:
        query = query.populate_existing().with_for_update()
    job = query.first()
    if job is None:
        raise HTTPException(status_code=404, detail="Scan job not found")
    return job


def _sort_job_state(job: ScanJob) -> dict:
    state = normalize_sort_state(job.sort_state)
    if state is None:
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_not_started", "message": "Sorting has not been started for this scan."},
        )
    return state


def _copy_summary(copy_item: dict) -> dict:
    return {
        "copy_id": copy_item.get("copy_id"),
        "item_id": copy_item.get("item_id"),
        "card_id": copy_item.get("card_id"),
        "variant": copy_item.get("variant"),
        "condition": copy_item.get("condition"),
        "rarity": copy_item.get("rarity"),
        "movable": bool(copy_item.get("movable")),
        "location": copy_item.get("location") or {"kind": "none"},
    }


def _item_card_id(db: Session, item: ScanJobItem) -> str | None:
    if item.confirmed_card_id:
        if db.get(Card, item.confirmed_card_id) is not None:
            return item.confirmed_card_id
    outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
    outcome_card = outcome.get("cardId") if outcome else None
    if outcome_card and db.get(Card, str(outcome_card)) is not None:
        return str(outcome_card)
    if item.status == "done" and isinstance(item.matches, list):
        for match in item.matches:
            if not isinstance(match, dict):
                continue
            match_id = match.get("id")
            if match_id and db.get(Card, str(match_id)) is not None:
                return str(match_id)
    return None


def _entry_facts(entry: dict) -> dict:
    return {
        "rarity": getattr(entry["card"], "rarity", None),
        "variant": entry.get("variant"),
        "condition": entry.get("condition"),
    }


def _sort_view(db: Session, user: User, job: ScanJob, state: dict, setup: dict) -> dict:
    from api.scan_jobs import _item_payload

    items = (
        db.query(ScanJobItem)
        .filter(ScanJobItem.job_id == job.id)
        .order_by(ScanJobItem.position.asc())
        .all()
    )
    choices = state.get("choices") if isinstance(state.get("choices"), dict) else {}
    copies_all = load_owned_copies(db, user.id, start_binder_id=setup.get("holdBinderId"))

    entries = []
    for item in items:
        outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
        if outcome.get("result") == "dismissed":
            continue
        if item.status not in {"done", "failed"}:
            continue
        card_id = _item_card_id(db, item)
        if not card_id:
            continue
        choice = choices.get(str(item.id)) if isinstance(choices.get(str(item.id)), dict) else {}
        chosen_card_id = choice.get("card_id")
        card = None
        if chosen_card_id:
            card = db.get(Card, str(chosen_card_id))
        if card is None:
            card = db.get(Card, card_id)
        if card is None:
            continue
        capture = item.capture_defaults if isinstance(item.capture_defaults, dict) else None
        variant_override = choice.get("variant")
        if variant_override not in CANONICAL_VARIANT_SET:
            variant_override = None
        if variant_override is not None:
            variant = variant_override
        elif capture is not None:
            variant = capture.get("variant") if capture.get("variant") in CANONICAL_VARIANT_SET else None
        else:
            variant = setup.get("variant") if setup.get("variant") in CANONICAL_VARIANT_SET else None
        condition_override = choice.get("condition")
        if condition_override not in CONDITION_ORDER:
            condition_override = None
        if condition_override is not None:
            condition = condition_override
        elif capture is not None and capture.get("condition") in CONDITION_ORDER:
            condition = capture.get("condition")
        else:
            condition = setup.get("condition") or "NM"
        entries.append({
            "item": item,
            "card": card,
            "variant": variant,
            "condition": condition,
            "choice": choice,
        })

    # Two of the same new card in one pile: the better one continues, the
    # other stays in the starting binder; an unclear pair asks.
    groups = {}
    for entry in entries:
        key = (entry["card"].lang, same_name_key(entry["card"].name))
        groups.setdefault(key, []).append(entry)
    duplicate_stay_ids = set()
    duplicate_ask_ids = {}  # item_id -> duplicate question id
    questions = []
    for group in groups.values():
        if len(group) < 2:
            continue
        best = group[0]
        unclear = False
        for contender in group[1:]:
            result = better_new_copy(_entry_facts(best), _entry_facts(contender))
            if result == "first":
                continue
            if result == "second":
                best = contender
                continue
            unclear = True
            break
        if unclear:
            question_id = f"duplicate:{group[0]['item'].id}"
            item_ids = [entry["item"].id for entry in group]
            for entry in group:
                duplicate_ask_ids[entry["item"].id] = question_id
            questions.append({
                "id": question_id,
                "type": "duplicate",
                "item_id": group[0]["item"].id,
                "item_ids": item_ids,
                "card_id": group[0]["card"].id,
                "options": [
                    {
                        "item_id": entry["item"].id,
                        "variant": entry["variant"],
                        "condition": entry["condition"],
                    }
                    for entry in group
                ],
            })
        else:
            for entry in group:
                if entry is not best:
                    duplicate_stay_ids.add(entry["item"].id)

    verdicts = {}
    units = {}
    for entry in entries:
        item = entry["item"]
        card = entry["card"]
        facts = classify(card)
        entry["facts"] = facts
        if facts.line_id:
            entry_unit_key = unit_key(facts.line_id, card.lang)
        else:
            entry_unit_key = unit_key(None, card.lang, card.id)
        owned = copies_for_card(copies_all, card)
        owned_summary = [_copy_summary(copy) for copy in owned]
        item_id = item.id

        if item_id in duplicate_stay_ids:
            record = {
                "item_id": item_id,
                "position": item.position,
                "card_id": card.id,
                "name": card.name,
                "lang": card.lang,
                "rarity": card.rarity,
                "variant": entry["variant"],
                "condition": entry["condition"],
                "verdict": "stay",
                "question": None,
                "question_id": None,
                "reason": "duplicate",
                "unit_key": entry_unit_key,
                "copies": owned_summary,
            }
            verdicts[str(item_id)] = record
            continue

        chosen_copy_id = entry["choice"].get("copy_id")
        compare_copies = owned
        if chosen_copy_id:
            selected = find_copy(owned, str(chosen_copy_id))
            if selected is not None and selected.get("movable") is True:
                compare_copies = [selected]

        entry_question = None
        question_id = None
        if facts.section is None and facts.reason in {"trainer_kind", "unknown"}:
            entry_question = facts.reason
            question_id = f"section:{item_id}"
            questions.append({
                "id": question_id,
                "type": facts.reason,
                "item_id": item_id,
                "card_id": card.id,
                "name": card.name,
            })

        if item_id in duplicate_ask_ids:
            verdict = "ask"
            entry_question = "duplicate"
            question_id = duplicate_ask_ids[item_id]
            used_variant = entry["variant"]
            chosen_copy = None
        else:
            possible_finishes = available_finishes(card)
            new_facts = _entry_facts(entry)
            finish_unknown = entry["variant"] is None or entry["variant"] not in possible_finishes
            if (
                finish_unknown
                and len(possible_finishes) > 1
                and needs_finish_question(new_facts, compare_copies, possible_finishes)
            ):
                verdicts_by_finish = finish_verdicts(new_facts, compare_copies, possible_finishes)
                question_id = f"finish:{item_id}"
                questions.append({
                    "id": question_id,
                    "type": "finish",
                    "item_id": item_id,
                    "card_id": card.id,
                    "options": [
                        {"variant": finish, "verdict": verdicts_by_finish[finish]}
                        for finish in possible_finishes
                    ],
                })
                verdict = "ask"
                entry_question = "finish"
                used_variant = None
                chosen_copy = None
            else:
                used_variant = entry["variant"]
                if used_variant is None or used_variant not in possible_finishes:
                    used_variant = possible_finishes[0] if possible_finishes else "Normal"
                result = verdict_for_copies(
                    {
                        "rarity": card.rarity,
                        "variant": used_variant,
                        "condition": entry["condition"],
                    },
                    compare_copies,
                )
                verdict = result["verdict"]
                chosen_copy = result.get("copy")
                if result.get("question") and entry_question is None:
                    entry_question = result["question"]
                    question_id = f"{entry_question}:{item_id}"
                    if entry_question == "choose_copy":
                        questions.append({
                            "id": question_id,
                            "type": "choose_copy",
                            "item_id": item_id,
                            "card_id": card.id,
                            "options": [_copy_summary(copy) for copy in result.get("copies") or []],
                        })
                    elif entry_question == "keep_both":
                        questions.append({
                            "id": question_id,
                            "type": "keep_both",
                            "item_id": item_id,
                            "card_id": card.id,
                            "message": "Keep this one too?",
                        })
                    else:
                        questions.append({
                            "id": question_id,
                            "type": entry_question,
                            "item_id": item_id,
                            "card_id": card.id,
                            "copy_id": chosen_copy.get("copy_id") if chosen_copy else None,
                        })

        record = {
            "item_id": item_id,
            "position": item.position,
            "card_id": card.id,
            "name": card.name,
            "lang": card.lang,
            "rarity": card.rarity,
            "variant": used_variant,
            "condition": entry["condition"],
            "verdict": verdict,
            "question": entry_question,
            "question_id": question_id,
            "reason": None,
            "unit_key": entry_unit_key,
            "chosen_copy": chosen_copy.get("copy_id") if chosen_copy else None,
            "copies": owned_summary,
        }
        verdicts[str(item_id)] = record

        lang = card.lang or "en"
        if facts.line_id:
            line = evolution_lines_by_id().get(str(facts.line_id))
            unit = units.get(entry_unit_key)
            if unit is None:
                unit = units[entry_unit_key] = {
                    "id": entry_unit_key,
                    "position": item.position,
                    "section": facts.section,
                    "lang": lang,
                    "line": line,
                    "line_id": str(facts.line_id),
                    "cards": [],
                    "wanted": [],
                }
            unit["cards"].append({
                "id": card.id,
                "name": card.name,
                "member_key": facts.member_key,
                "is_new": True,
                "location": None,
            })
        else:
            unit = units.get(entry_unit_key)
            if unit is None:
                unit = units[entry_unit_key] = {
                    "id": entry_unit_key,
                    "position": item.position,
                    "section": facts.section,
                    "lang": lang,
                    "line": None,
                    "line_id": None,
                    "member_key": facts.member_key,
                    "cards": [],
                    "wanted": [],
                }
            unit["cards"].append({
                "id": card.id,
                "name": card.name,
                "member_key": facts.member_key,
                "is_new": True,
                "location": None,
            })

    places = find_places(load_binder_world(db, user.id), list(units.values())) if units else {}
    for record in verdicts.values():
        unit_result = places.get(record.get("unit_key")) or {}
        record["place"] = unit_result.get("place")
    # A duplicate that stays is still part of items, just not placed here.
    for record in verdicts.values():
        if record.get("reason") == "duplicate":
            record["place"] = None

    return {
        "job_id": job.id,
        "status": state["status"],
        "rev": state["rev"],
        "choices": copy.deepcopy(state.get("choices") or {}),
        "items": [_item_payload(item) for item in items],
        "verdicts": verdicts,
        "questions": questions,
        "places": places,
        "plan": copy.deepcopy(state.get("plan")),
        "ticks": copy.deepcopy(state.get("ticks") or {}),
    }


@router.post("/jobs/{job_id}/begin")
def begin_sort_job(
    job_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    # Serialize begins per user so two tabs cannot both open a sort.
    with db.no_autoflush:
        db.query(User.id).filter(User.id == current_user.id).with_for_update().one()
    job = _own_job(db, job_id, current_user, for_update=True)
    existing = normalize_sort_state(job.sort_state)
    if existing is not None:
        if existing["status"] == "closed":
            raise HTTPException(
                status_code=409,
                detail={"code": "sort_job_closed", "message": "This sort has been closed."},
            )
        setup = require_valid_sort_setup(db, current_user.id)
        return _sort_view(db, current_user, job, existing, setup)
    open_jobs = (
        db.query(ScanJob)
        .filter(
            ScanJob.user_id == current_user.id,
            ScanJob.id != job.id,
            ScanJob.sort_state.isnot(None),
        )
        .order_by(ScanJob.id)
        .all()
    )
    for other in open_jobs:
        other_state = normalize_sort_state(other.sort_state)
        if other_state is not None and other_state["status"] == "open":
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "sort_open_exists",
                    "job_id": other.id,
                    "message": "Another sort is already open.",
                },
            )
    setup = require_valid_sort_setup(db, current_user.id)
    state = new_sort_state()
    job.sort_state = state
    job.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(job)
    return _sort_view(db, current_user, job, state, setup)


@router.get("/jobs/{job_id}")
def get_sort_job(
    job_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    job = _own_job(db, job_id, current_user)
    state = _sort_job_state(job)
    setup = require_valid_sort_setup(db, current_user.id)
    return _sort_view(db, current_user, job, state, setup)


@router.put("/jobs/{job_id}/choices")
def put_sort_choices(
    job_id: int,
    body: SortChoicesUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    job = _own_job(db, job_id, current_user, for_update=True)
    state = _sort_job_state(job)
    if state["status"] != "open":
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_job_closed", "message": "This sort has been closed."},
        )
    if body.rev != state["rev"]:
        raise HTTPException(
            status_code=409,
            detail={"code": "stale_rev", "rev": state["rev"], "message": "The sort changed. Refresh and try again."},
        )
    setup = require_valid_sort_setup(db, current_user.id)
    updated = merge_choices(state, body.choices)
    job.sort_state = updated
    job.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(job)
    return _sort_view(db, current_user, job, updated, setup)
