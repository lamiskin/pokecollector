"""Sort new cards: binder marks, setup, verdicts and saved sort state."""
import copy
import datetime

from fastapi import APIRouter, Depends, HTTPException, Response
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from api.auth import get_current_user
from database import get_db
from models import (
    Binder, BinderCard, BinderPlacement, BinderWish, Card, CollectionItem,
    ScanJob, ScanJobItem, User,
)
from schemas import (
    SortBinderPatch, SortChoicesUpdate, SortCloseRequest, SortOptionsPatch,
    SortPlanRequest, SortTicksUpdate, SortTickUpdate,
)
from services.binder_allocations import lock_user_card_allocations, stored_binder_quantity
from services.binder_places import (
    ORDERED_MARK, _ordered_payload, find_places, line_outside_ordered,
    load_binder_world, normalize_ordered, ordered_card_target,
    ordered_ranges, room_overview, unit_key,
)
from services.binder_wishes import CONDITION_ORDER
from services.card_match import same_name, same_name_key
from services.card_sections import (
    SECTIONS, SECTION_SET, CardPlacementFacts, card_facts, evolution_lines_by_id,
    family_pokemon_keys, is_fossil_facts, resolve_fossil_members,
)
from services.collection_variants import (
    CANONICAL_VARIANT_SET, normalize_collection_variant,
)
from services.family_sections import family_sections
from services.sort_compare import (
    available_finishes,
    better_new_copy,
    compare_new_to_owned,
    finish_verdicts,
    needs_finish_question,
    verdict_for_copies,
)
from services.sort_copies import (
    copies_for_card, facts_for_copies, find_copy, load_owned_copies, special_pages,
    without_job_scanned_copies,
)
from services.sort_moves import SortMoveError, apply_tick
from services.sort_plan import (
    _whole_family_line,
    _whole_family_starts_unit,
    annotate_plan,
    build_plan,
    folded_swap_records,
    mark_spare_pages,
    ordered_upgrade_item_ids,
    rebuild_plan_after_answers,
    replan_unit,
    spare_markings,
    validate_filed_items,
)
from services.sort_rules import (
    DEFAULT_RULES, TYPE_SECTIONS, available_sections, effective_mark, pool,
    rules_from_options, rules_from_state, rules_of, special_kind,
)
from services.sort_setup import (
    load_saved_sort_setup,
    normalize_sort_setup,
    require_valid_sort_setup,
    save_sort_options,
    save_sort_setup,
    setup_problem,
)
from services.sort_state import (
    merge_choice_value, merge_choices, new_sort_state, normalize_sort_state,
)
from services.sort_wanted import global_wishlist_accepts, load_global_wishlist

router = APIRouter()
_TYPE_SECTIONS = frozenset(TYPE_SECTIONS)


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


def _view_setup(db: Session, user: User) -> dict:
    """Saved setup for read/close views, even when a binder has since broken."""
    return load_saved_sort_setup(db, user.id) or normalize_sort_setup({})


def _job_setup(setup: dict, state: dict) -> dict:
    """The setup with the sort's copied rules; never saved back."""
    merged = dict(setup or {})
    merged["rules"] = rules_from_state((state or {}).get("rules"))
    return merged


def _binder_payload(binder: Binder, placed: dict, wished: dict, rules=DEFAULT_RULES) -> dict:
    layout = _layout_payload(binder)
    pages = []
    if layout is not None:
        for page in range(1, layout["page_count"] + 1):
            pages.append({
                "page": page,
                "section": effective_mark(_marked_section(binder, page), rules),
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
        "ordered": normalize_ordered(
            _marks(binder), layout["page_count"] if layout else 0,
        ),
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
    saved = load_saved_sort_setup(db, current_user.id) or normalize_sort_setup({})
    rules = rules_from_options(saved)
    world = load_binder_world(
        db, current_user.id,
        box_binder_id=saved.get("boxBinderId"),
        hold_binder_id=saved.get("holdBinderId"),
        rules=rules,
    )
    overview = room_overview(world, SECTIONS)
    box_id = saved.get("boxBinderId")
    box_binder = next((binder for binder in binders if box_id is not None and int(binder.id) == int(box_id)), None)
    marked = {
        section for binder in binders
        for section in _marks(binder).values()
        if isinstance(section, str)
    }
    offered_sections = available_sections(rules, marked)
    if ORDERED_MARK not in offered_sections:
        offered_sections.append(ORDERED_MARK)
    return {
        "binders": [_binder_payload(binder, placed, wished, rules) for binder in binders],
        "room": {section: values["room"] for section, values in overview.items()},
        "spares": {section: values["spare"] for section, values in overview.items()},
        "roomTarget": saved.get("room", 4),
        "boxBinderName": box_binder.name if box_binder is not None else "",
        "sections": offered_sections,
        "options": {
            "special": saved.get("special"),
            "character": saved.get("character"),
            "regional": saved.get("regional"),
            "wholeFamilies": saved.get("wholeFamilies"),
        },
    }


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

    saved = load_saved_sort_setup(db, current_user.id) or normalize_sort_setup({})
    rules = rules_from_options(saved)
    page_changes = {}
    ordered_payload = _ordered_payload(update.ordered) if update.ordered is not None else None
    ordered_cleared = (
        "ordered" in getattr(update, "model_fields_set", set())
        and update.ordered is None
    )
    if update.pages is not None:
        mark_values = [
            value for key, value in update.pages.items() if key != "_ordered"
        ]
        if binder.id in {saved.get("holdBinderId"), saved.get("boxBinderId")} and any(
            section is not None for section in mark_values
        ):
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "sort_binder_in_use",
                    "message": "The starting binder and Singles box cannot have marked pages.",
                },
            )
        layout = _layout_payload(binder)
        if layout is None:
            raise HTTPException(status_code=409, detail="Pages are off for this binder")
        for raw_page, raw_section in update.pages.items():
            if raw_page == "_ordered":
                payload = _ordered_payload(raw_section)
                if payload is not None:
                    ordered_payload = payload
                continue
            try:
                page = int(str(raw_page))
            except (TypeError, ValueError) as exc:
                raise HTTPException(status_code=422, detail="Invalid page number") from exc
            if str(raw_page).strip() != str(page) or page < 1 or page > layout["page_count"]:
                raise HTTPException(status_code=422, detail="Page is outside this binder")
            if raw_section is not None:
                if not isinstance(raw_section, str):
                    continue
                if raw_section not in SECTION_SET and raw_section != ORDERED_MARK:
                    raise HTTPException(status_code=422, detail="Unknown section")
            page_changes[page] = raw_section

    if page_changes or ordered_payload is not None or ordered_cleared:
        merged = dict(_marks(binder))
        for page, section in page_changes.items():
            key = str(page)
            if section is None:
                merged.pop(key, None)
            else:
                merged[key] = section
        has_ordered_pages = any(
            key != "_ordered" and value == ORDERED_MARK
            for key, value in merged.items()
        )
        if not has_ordered_pages:
            merged.pop("_ordered", None)
        elif ordered_cleared:
            merged.pop("_ordered", None)
        elif ordered_payload is not None:
            merged["_ordered"] = ordered_payload
        binder.page_sections = merged
    if update.protected is not None:
        binder.sort_protected = bool(update.protected)
    binder.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(binder)
    placed, wished = _page_counts(db, current_user.id, [binder.id])
    return _binder_payload(binder, placed, wished, rules)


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
    saved = load_saved_sort_setup(db, current_user.id) or normalize_sort_setup({})
    source = dict(data) if isinstance(data, dict) else {}
    if "special" not in source:
        source["special"] = saved.get("special")
    if "character" not in source:
        source["character"] = saved.get("character")
    if "regional" not in source:
        source["regional"] = saved.get("regional")
    if "wholeFamilies" not in source:
        source["wholeFamilies"] = saved.get("wholeFamilies")
    setup = normalize_sort_setup(source)
    problem = setup_problem(db, current_user.id, setup)
    if problem is not None:
        code, message = problem
        status = 404 if code == "binder_missing" else 422
        raise HTTPException(status_code=status, detail=message)
    return save_sort_setup(db, current_user.id, setup)


@router.patch("/setup/options")
def patch_sort_options(
    data: SortOptionsPatch,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    response.headers["Cache-Control"] = "no-store"
    saved = load_saved_sort_setup(db, current_user.id) or normalize_sort_setup({})
    options = {
        "special": dict(saved.get("special") or {}),
        "character": bool(saved.get("character")),
        "regional": bool(saved.get("regional")),
        "wholeFamilies": bool(saved.get("wholeFamilies")),
    }
    if data.special is not None:
        options["special"].update(data.special.model_dump(exclude_none=True))
    if data.character is not None:
        options["character"] = data.character
    if data.regional is not None:
        options["regional"] = data.regional
    if data.wholeFamilies is not None:
        options["wholeFamilies"] = data.wholeFamilies
    return save_sort_options(db, current_user.id, options)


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
        "name": copy_item.get("name"),
        "lang": copy_item.get("lang"),
        "variant": copy_item.get("variant"),
        "condition": copy_item.get("condition"),
        "rarity": copy_item.get("rarity"),
        "images_small": copy_item.get("images_small"),
        "images_large": copy_item.get("images_large"),
        "has_scan_photo": bool(copy_item.get("has_scan_photo")),
        "movable": bool(copy_item.get("movable")),
        "location": copy_item.get("location") or {"kind": "none"},
    }


def _record_card_fields(card) -> dict:
    return {
        "tcg_card_id": getattr(card, "tcg_card_id", None),
        "set_id": getattr(card, "set_id", None),
        "number": getattr(card, "number", None),
        "images_small": getattr(card, "images_small", None),
        "images_large": getattr(card, "images_large", None),
    }


def _holo_state(entry: dict, rules):
    """Whether this entry's finish is a special holo: none, finish, ask, True or False."""
    if not rules.holo:
        return "none"
    card = entry["card"]
    if special_kind(card, rules):
        return "none"
    finishes = available_finishes(card)
    choice = entry.get("choice") if isinstance(entry.get("choice"), dict) else {}
    variant = entry.get("variant")
    if entry.get("explicit_variant") and variant is not None:
        finish = variant
    elif variant is not None and (not finishes or variant in finishes):
        finish = variant
    elif len(finishes) == 1:
        finish = finishes[0]
    else:
        finish = None
    if finish is None:
        return "finish" if "Holo" in finishes else "none"
    if finish != "Holo":
        return "none"
    answer = choice.get("special")
    if answer is True:
        return True
    if answer is False:
        return False
    return "ask"


def _apply_answered_section(facts, choice):
    requested = choice.get("section") if isinstance(choice, dict) else None
    if facts.section is None and requested in SECTION_SET:
        if requested in _TYPE_SECTIONS:
            return CardPlacementFacts(requested, facts.line_id, facts.member_key, None)
        return CardPlacementFacts(requested)
    return facts


def _entry_variant_condition(item, choice: dict, setup: dict):
    capture = item.capture_defaults if isinstance(item.capture_defaults, dict) else None
    variant_override = choice.get("variant")
    if variant_override not in CANONICAL_VARIANT_SET:
        variant_override = None
    explicit_variant = variant_override is not None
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
    return variant, explicit_variant, condition


def _make_entry(item, card, choice: dict, setup: dict, rules) -> dict:
    variant, explicit_variant, condition = _entry_variant_condition(item, choice, setup)
    entry = {
        "item": item,
        "card": card,
        "variant": variant,
        "explicit_variant": explicit_variant,
        "condition": condition,
        "choice": choice,
        "skipped": isinstance(choice, dict) and choice.get("skipped") is True,
    }
    entry["holo_state"] = _holo_state(entry, rules)
    facts = card_facts(card, rules, special=(entry["holo_state"] is True))
    entry["facts"] = _apply_answered_section(facts, choice)
    return entry


def _entry_rows(db: Session, items, choices: dict, setup: dict, rules) -> list[dict]:
    entries = []
    for item in items:
        outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
        if outcome.get("result") == "dismissed":
            continue
        if item.status not in {"done", "failed"}:
            continue
        choice = choices.get(str(item.id)) if isinstance(choices.get(str(item.id)), dict) else {}
        card = _item_card(db, item, choice)
        if card is None:
            continue
        entries.append(_make_entry(item, card, choice, setup, rules))
    return entries


def _apply_family_sections(entries: list[dict], copies_all: list[dict], facts_by_copy: dict, world: dict) -> None:
    pages_by_binder = {}
    for binder in world.get("binders", []) or []:
        try:
            binder_id = int(binder.get("id"))
        except (TypeError, ValueError):
            continue
        pages = {}
        for raw_page, mark in (binder.get("pages") or {}).items():
            try:
                pages[int(raw_page)] = mark
            except (TypeError, ValueError):
                continue
        pages_by_binder[binder_id] = pages

    members = []
    anchors = []
    for copy_item in copies_all or []:
        facts = facts_by_copy.get(copy_item.get("copy_id"))
        if facts is None or not facts.line_id or facts.section in {"special", "character", "regional"}:
            continue
        lang = copy_item.get("lang") or ""
        members.append({
            "line_id": str(facts.line_id), "lang": lang,
            "member_key": facts.member_key, "section": facts.section,
            "name": copy_item.get("name"), "card_id": copy_item.get("card_id"),
        })
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        if location.get("kind") not in {"pocket", "protected"}:
            continue
        try:
            binder_id = int(location.get("binder_id"))
            page = int(location.get("page"))
        except (TypeError, ValueError):
            continue
        mark = pages_by_binder.get(binder_id, {}).get(page)
        if mark not in _TYPE_SECTIONS:
            continue
        anchors.append({
            "line_id": str(facts.line_id), "lang": lang,
            "section": mark, "copy_section": facts.section,
            "binder_id": binder_id, "page": page,
        })
    for entry in entries:
        facts = entry["facts"]
        if not facts.line_id:
            continue
        members.append({
            "line_id": str(facts.line_id), "lang": entry["card"].lang or "",
            "member_key": facts.member_key, "section": facts.section,
            "name": entry["card"].name, "card_id": entry["card"].id,
        })
    answers = {}
    for entry in entries:
        facts = entry["facts"]
        requested = entry["choice"].get("section")
        if facts.line_id and requested in _TYPE_SECTIONS:
            family = (str(facts.line_id), entry["card"].lang or "")
            answers.setdefault(family, requested)
    section_map = family_sections(members, anchors, answers)
    for entry in entries:
        facts = entry["facts"]
        if not facts.line_id:
            continue
        family = (str(facts.line_id), entry["card"].lang or "")
        if family in section_map:
            entry["facts"] = CardPlacementFacts(
                section_map[family], facts.line_id, facts.member_key,
                facts.reason, facts.special_kind, facts.fossil,
            )


def _duplicate_same_identity(card, other, left_facts=None, right_facts=None) -> bool:
    """Same pool and either the same card printing or the same card name."""
    if left_facts is None:
        left_facts = card_facts(card)
    if right_facts is None:
        right_facts = card_facts(other)
    left_pool = pool(left_facts)
    right_pool = pool(right_facts)
    if left_pool != right_pool:
        return False
    left_section = getattr(left_facts, "section", None)
    right_section = getattr(right_facts, "section", None)
    if left_pool == "special-printing" or left_section == "supporters" or right_section == "supporters":
        return str(getattr(card, "id", "")) == str(getattr(other, "id", ""))
    return same_name(card, other)


def _exact_owned_duplicate(card, variant, condition, owned) -> dict | None:
    """The owned copy that is the same printing, finish and condition.

    Only this exact match skips the preference question: the new copy is a
    duplicate that can go straight to the extras (starting) binder.
    """
    card_id = str(getattr(card, "id", ""))
    want_variant = str(variant or "Normal")
    want_condition = str(condition or "NM")
    for copy_item in owned:
        if str(copy_item.get("card_id")) != card_id:
            continue
        if str(copy_item.get("variant") or "Normal") != want_variant:
            continue
        if str(copy_item.get("condition") or "NM") != want_condition:
            continue
        return copy_item
    return None


def _duplicate_group_key(entry: dict):
    card = entry["card"]
    facts = entry.get("facts")
    if entry.get("holo_state") in {"finish", "ask"}:
        return (card.lang, "pending", f"holo:{entry['item'].id}")
    if facts is None:
        facts = card_facts(card)
    section = facts.section
    if section is None and facts.reason in {"trainer_kind", "unknown"}:
        # The section is asked first; untyped cards are not compared by name yet.
        return (card.lang, "pending", str(entry["item"].id))
    pool_value = pool(facts)
    if pool_value == "special-printing" or section == "supporters":
        return (card.lang, pool_value, str(card.id))
    return (card.lang, pool_value, same_name_key(card.name))


def _duplicate_option_key(entry: dict):
    """One option among same-name new copies: same printing, finish and condition."""
    card = entry["card"]
    return (
        str(card.id),
        str(entry.get("variant") or "Normal"),
        str(entry.get("condition") or "NM"),
    )


def _duplicate_recommended_option(options: list[dict]):
    """The single strictly better option, or None when rank is tied/ambiguous."""
    if len(options) < 2:
        return None
    for option in options:
        fields = _entry_facts(option["representative"])
        if all(
            other is option
            or compare_new_to_owned(fields, _entry_facts(other["representative"])) == "swap"
            for other in options
        ):
            return option
    return None


CHOICE_STAGES = frozenset({
    "which_card", "finish", "scan_check", "choose", "place", "check",
    "review", "piles", "list",
})
CHOICE_DECISIONS = frozenset({"swap", "keep", "keep_both"})
CHOICE_FIELDS = frozenset({
    "card_id", "variant", "condition", "copy_id", "decision", "duplicate_winner", "section",
    "accept_spare", "special", "ordered_action", "skipped", "skipped_question",
})
ORDERED_ACTIONS = frozenset({"hold", "after", "skip"})
SKIP_QUESTION_TYPES = frozenset({
    "which_card", "empty", "missing_card", "finish", "holo", "duplicate", "compare",
    "keep_both", "choose_copy", "trainer_kind", "unknown", "colour", "spare",
    "ordered_slot",
})


def _is_auto_approved(item: ScanJobItem) -> bool:
    """The server's review-group rule: scanner and CollectorVision agree."""
    if item.resolved or item.status != "done":
        return False
    matches = item.matches if isinstance(item.matches, list) else []
    top = matches[0] if matches and isinstance(matches[0], dict) else None
    if top is None or top.get("id") is None:
        return False
    recognized = item.recognized if isinstance(item.recognized, dict) else {}
    agreement = recognized.get("_agreement") if isinstance(recognized, dict) else {}
    return (
        isinstance(agreement, dict)
        and agreement.get("agrees") is True
        and agreement.get("cardId") is not None
        and str(top.get("id")) == str(agreement.get("cardId"))
    )


def _candidate_card_ids(item: ScanJobItem) -> set[str]:
    ids = set()
    if item.confirmed_card_id:
        ids.add(str(item.confirmed_card_id))
    outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
    if outcome.get("cardId"):
        ids.add(str(outcome["cardId"]))
    if isinstance(item.matches, list):
        for match in item.matches:
            if isinstance(match, dict) and match.get("id"):
                ids.add(str(match["id"]))
    return ids


def _item_card(db: Session, item: ScanJobItem, choice: dict | None = None):
    """The card an item stands for, never guessing an unsure scan's top match."""
    outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
    if outcome.get("result") == "dismissed":
        return None
    chosen_id = choice.get("card_id") if isinstance(choice, dict) else None
    if isinstance(chosen_id, str) and chosen_id:
        chosen = db.get(Card, chosen_id)
        if chosen is not None:
            return chosen
    if item.resolved:
        for candidate in (item.confirmed_card_id, outcome.get("cardId")):
            if candidate:
                card = db.get(Card, str(candidate))
                if card is not None:
                    return card
        return None
    if item.status not in {"done", "failed"}:
        return None
    if _is_auto_approved(item):
        match = item.matches[0]
        return db.get(Card, str(match.get("id")))
    return None


def _entry_facts(entry: dict) -> dict:
    return {
        "rarity": getattr(entry["card"], "rarity", None),
        "variant": entry.get("variant"),
        "condition": entry.get("condition"),
    }


def _preview_choices(state: dict, changes: dict) -> dict:
    choices = copy.deepcopy(state.get("choices") if isinstance(state.get("choices"), dict) else {})
    for key, value in changes.items():
        key = str(key)
        if value is None:
            choices.pop(key, None)
        else:
            choices[key] = merge_choice_value(choices.get(key), value)
    return choices


def _record_is_staying(record) -> bool:
    if not isinstance(record, dict):
        return False
    if record.get("wanted") is True:
        return False
    verdict = record.get("verdict")
    if verdict in {"keep", "same", "stay", "missing"}:
        return True
    if record.get("reason") in {"duplicate", "duplicate_owned", "duplicate_other"}:
        return verdict == "stay"
    if verdict == "keep_both" and record.get("question") == "keep_both":
        return False
    ordered = record.get("ordered") if isinstance(record.get("ordered"), dict) else {}
    return ordered.get("action") == "hold"


def _question_item_ids(question: dict) -> set[int]:
    """Every scan item a question mentions, from any of its shapes."""
    ids = set()

    def add(value):
        try:
            if value is not None and not isinstance(value, bool):
                ids.add(int(value))
        except (TypeError, ValueError):
            pass

    if not isinstance(question, dict):
        return ids
    add(question.get("item_id"))
    for value in question.get("item_ids") or []:
        add(value)
    for option in question.get("options") or []:
        if isinstance(option, dict):
            add(option.get("item_id"))
            for value in option.get("item_ids") or []:
                add(value)
    for row in question.get("rows") or []:
        if isinstance(row, dict):
            add(row.get("item_id"))
    return ids


def _sort_answers(items, verdicts, choices, questions, plan, ticks) -> list[dict]:
    """Every answered scan item, with its effective answer and tick lock."""
    tasks = []
    if isinstance(plan, dict) and isinstance(plan.get("tasks"), list):
        tasks = [task for task in plan["tasks"] if isinstance(task, dict)]
    tick_map = ticks if isinstance(ticks, dict) else {}
    ticked_ids = {str(key) for key in tick_map}
    ticked_tasks = [
        task for task in tasks if str(task.get("id")) in ticked_ids
    ]
    protected_units = {
        str(task.get("unit_key")) for task in ticked_tasks if task.get("unit_key")
    }
    protected_items = set()
    for task in ticked_tasks:
        if task.get("item_id") is not None:
            try:
                protected_items.add(int(task["item_id"]))
            except (TypeError, ValueError):
                pass
    for record in (verdicts or {}).values() if isinstance(verdicts, dict) else []:
        if not isinstance(record, dict) or record.get("item_id") is None:
            continue
        if record.get("unit_key") and str(record.get("unit_key")) in protected_units:
            try:
                protected_items.add(int(record["item_id"]))
            except (TypeError, ValueError):
                pass
    duplicate_groups = [
        _question_item_ids(question)
        for question in (questions or [])
        if isinstance(question, dict) and question.get("type") == "duplicate"
    ]
    tasks_by_item = {}
    for task in tasks:
        if task.get("item_id") is None:
            continue
        try:
            item_id = int(task["item_id"])
        except (TypeError, ValueError):
            continue
        tasks_by_item.setdefault(item_id, []).append(task)
    answers = []
    for item in items:
        outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
        if outcome.get("result") == "dismissed":
            continue
        item_id = int(item.id)
        record = (verdicts or {}).get(str(item_id)) if isinstance(verdicts, dict) else None
        if not isinstance(record, dict):
            record = None
        raw_choice = (choices or {}).get(str(item_id)) if isinstance(choices, dict) else None
        choice = raw_choice if isinstance(raw_choice, dict) else {}
        item_tasks = tasks_by_item.get(item_id, [])
        record_unit = record.get("unit_key") if record else None
        unit_ticked = bool(record_unit and str(record_unit) in protected_units)
        own_ticked = any(str(task.get("id")) in ticked_ids for task in item_tasks)
        ticked = bool(own_ticked or unit_ticked)
        duplicate_locked = any(
            item_id in group and any(protected in group for protected in protected_items)
            for group in duplicate_groups
        )
        locked = bool(ticked or duplicate_locked or item_id in protected_items)
        ordered = record.get("ordered") if record and isinstance(record.get("ordered"), dict) else None
        ordered_action = choice.get("ordered_action")
        if ordered_action not in {"hold", "after", "skip"}:
            ordered_action = ordered.get("action") if ordered else None
        matches = item.matches if isinstance(item.matches, list) else []
        top_match = matches[0] if matches and isinstance(matches[0], dict) else {}
        name = (
            (record.get("name") if record else None)
            or outcome.get("name")
            or top_match.get("name")
            or None
        )
        card_id = (
            (record.get("card_id") if record else None)
            or outcome.get("cardId")
            or top_match.get("id")
        )
        answers.append({
            "item_id": item_id,
            "position": item.position,
            "status": item.status,
            "name": name,
            "card_id": card_id,
            "tcg_card_id": (
                record.get("tcg_card_id") if record else None
            ) or top_match.get("tcg_card_id"),
            "verdict": record.get("verdict") if record else None,
            "reason": record.get("reason") if record else None,
            "question": record.get("question") if record else None,
            "question_id": record.get("question_id") if record else None,
            "section": (record.get("section") if record else None) or choice.get("section"),
            "variant": (record.get("variant") if record else None) or choice.get("variant"),
            "condition": (record.get("condition") if record else None) or choice.get("condition"),
            "unit_key": record.get("unit_key") if record else None,
            "ordered": copy.deepcopy(ordered) if ordered else None,
            "ordered_action": ordered_action,
            "ordered_after_available": (
                record.get("ordered_after_available") if record else None
            ),
            "place": copy.deepcopy(record.get("place") if record else None),
            "box_reason": record.get("box_reason") if record else None,
            "box_binder_id": record.get("box_binder_id") if record else None,
            "staying": _record_is_staying(record),
            "wanted": bool(record.get("wanted")) if record else False,
            "wishlisted": bool(record.get("wishlisted")) if record else False,
            "task_id": str(item_tasks[0].get("id")) if item_tasks else None,
            "task_ids": [str(task.get("id")) for task in item_tasks],
            "ticked": ticked,
            "locked": locked,
            "editable": not locked,
            "choice": copy.deepcopy(choice),
            "variant_choice": choice.get("variant"),
            "condition_choice": choice.get("condition"),
            "section_choice": choice.get("section"),
            "decision": choice.get("decision"),
            "copy_id": choice.get("copy_id"),
            "duplicate_winner": choice.get("duplicate_winner"),
            "accept_spare": (
                choice.get("accept_spare")
                if isinstance(choice.get("accept_spare"), bool) else None
            ),
            "special": (
                choice.get("special")
                if isinstance(choice.get("special"), bool) else None
            ),
            "skipped": choice.get("skipped") is True,
            "skipped_question": choice.get("skipped_question"),
        })
    return answers


def _validate_sort_choices(db: Session, user: User, job: ScanJob, setup: dict, state: dict, changes: dict) -> None:
    """Reject malformed or unknown answers with 422 before anything is merged."""
    items = (
        db.query(ScanJobItem)
        .filter(ScanJobItem.job_id == job.id)
        .order_by(ScanJobItem.position.asc(), ScanJobItem.id.asc())
        .all()
    )
    items_by_id = {item.id: item for item in items}
    preview = _preview_choices(state, changes)
    rules = rules_of(setup)
    copies_all = without_job_scanned_copies(load_owned_copies(
        db, user.id,
        start_binder_id=setup.get("holdBinderId"),
        box_binder_id=setup.get("boxBinderId"),
    ), state, setup)
    world = load_binder_world(
        db, user.id,
        box_binder_id=setup.get("boxBinderId"),
        hold_binder_id=setup.get("holdBinderId"),
        rules=rules,
    )
    special_page_set = special_pages(world, rules)
    facts_by_copy = facts_for_copies(db, copies_all, rules, special_page_set)
    entries = _entry_rows(db, items, preview, setup, rules)
    _apply_family_sections(entries, copies_all, facts_by_copy, world)
    entries_by_item_id = {entry["item"].id: entry for entry in entries}

    def owned_copies(card, facts):
        return copies_for_card(copies_all, card, facts, facts_by_copy)

    def facts_for_item(item, card, choice):
        entry = entries_by_item_id.get(item.id)
        if entry is not None and str(entry["card"].id) == str(getattr(card, "id", None)):
            return entry["facts"]
        return _make_entry(item, card, choice, setup, rules)["facts"]

    def bad(message: str):
        raise HTTPException(status_code=422, detail=message)

    for raw_key, value in changes.items():
        key = str(raw_key)
        if key == "_stage":
            if value is not None and value not in CHOICE_STAGES:
                bad("Unknown sort stage.")
            continue
        if not key.isdigit() or int(key) not in items_by_id:
            bad("Unknown sort item in choices.")
        item = items_by_id[int(key)]
        if value is None:
            continue
        if not isinstance(value, dict):
            bad("A sort answer must be an object.")
        unknown = set(str(field) for field in value) - CHOICE_FIELDS
        if unknown:
            bad(f"Unknown choice field: {sorted(unknown)[0]}")
        if value.get("variant") is not None and ("variant" not in value or value["variant"] not in CANONICAL_VARIANT_SET):
            bad("Unknown finish.")
        if value.get("condition") is not None and value["condition"] not in CONDITION_ORDER:
            bad("Unknown condition.")
        if value.get("section") is not None and value["section"] not in SECTION_SET:
            bad("Unknown section.")
        if "special" in value and value["special"] is not None and not isinstance(value["special"], bool):
            bad("special must be true or false.")
        if "accept_spare" in value and value["accept_spare"] is not None and not isinstance(value["accept_spare"], bool):
            bad("accept_spare must be true or false.")
        if "skipped" in value and value["skipped"] is not None and not isinstance(value["skipped"], bool):
            bad("skipped must be true or false.")
        if (
            value.get("skipped_question") is not None
            and value["skipped_question"] not in SKIP_QUESTION_TYPES
        ):
            bad("Unknown skipped question type.")
        if value.get("ordered_action") is not None and value["ordered_action"] not in ORDERED_ACTIONS:
            bad("Unknown ordered choice.")
        if value.get("decision") is not None and value["decision"] not in CHOICE_DECISIONS:
            bad("Unknown decision.")
        if value.get("card_id") is not None:
            card_id = value["card_id"]
            if not isinstance(card_id, str) or not card_id or db.get(Card, card_id) is None:
                bad("Unknown card.")
            if card_id not in _candidate_card_ids(item):
                bad("That card is not one of this scan's candidates.")
        effective_choice = preview.get(str(item.id)) if isinstance(preview.get(str(item.id)), dict) else {}
        card = _item_card(db, item, effective_choice)
        card_facts_value = facts_for_item(item, card, effective_choice) if card is not None else None
        if value.get("copy_id") is not None:
            copy_id = value["copy_id"]
            if not isinstance(copy_id, str) or not copy_id:
                bad("Unknown copy.")
            if card is None:
                bad("Choose the card first.")
            chosen_copy = find_copy(owned_copies(card, card_facts_value), copy_id)
            if chosen_copy is None or not chosen_copy.get("movable"):
                bad("Unknown or unmovable copy for this card.")
        if value.get("duplicate_winner") is not None:
            winner = value["duplicate_winner"]
            if isinstance(winner, bool) or not isinstance(winner, int) or winner not in items_by_id:
                bad("Unknown duplicate winner.")
            winner_choice = preview.get(str(winner)) if isinstance(preview.get(str(winner)), dict) else {}
            winner_item = items_by_id[winner]
            winner_card = _item_card(db, winner_item, winner_choice)
            winner_facts = (
                facts_for_item(winner_item, winner_card, winner_choice)
                if winner_card is not None else None
            )
            if card is None or winner_card is None or not _duplicate_same_identity(
                card, winner_card, card_facts_value, winner_facts,
            ):
                bad("The duplicate winner is not the same card.")
        if value.get("decision") == "swap":
            if card is None:
                bad("Choose the card first.")
            copies = owned_copies(card, card_facts_value)
            movable = [entry for entry in copies if entry.get("movable")]
            ordered_copy = next((
                entry for entry in copies
                if (entry.get("location") or {}).get("reason") == "ordered"
            ), None)
            if not movable and ordered_copy is None:
                bad("There is no movable copy to swap out.")
            chosen_copy_id = effective_choice.get("copy_id")
            if len(movable) > 1 and not (
                isinstance(chosen_copy_id, str) and find_copy(movable, chosen_copy_id) is not None
            ):
                bad("Choose which copy comes out first.")


def _swap_place(copy_item: dict) -> dict:
    location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
    slot = location.get("slot")
    return {
        "source": "swap",
        "copy_id": copy_item.get("copy_id"),
        "location": copy.deepcopy(location),
        "binder_id": location.get("binder_id"),
        "page": location.get("page"),
        "slot": slot,
        "slots": [slot] if slot is not None else [],
        "moves": [],
    }


def _apply_plan_destinations(verdicts: dict, plan: dict | None) -> None:
    """Copy each record's destination from the dry-run planner's tasks.

    The preview screen and the tick list must agree; the plan is the only
    authority for where a card goes and why it is boxed.
    """
    tasks = plan.get("tasks") if isinstance(plan, dict) else []
    by_item = {}
    for task in tasks if isinstance(tasks, list) else []:
        if not isinstance(task, dict) or task.get("item_id") is None:
            continue
        by_item.setdefault(str(task.get("item_id")), []).append(task)
    for record in (verdicts or {}).values():
        if not isinstance(record, dict):
            continue
        record["place"] = None
        record["box_reason"] = None
        record["box_binder_id"] = None
        record.pop("wanted", None)
        item_key = str(record.get("item_id"))
        candidates = by_item.get(item_key) or []
        task = None
        for prefix in ("put", "box", "swap"):
            task = next((entry for entry in candidates if str(entry.get("id")) == f"{prefix}:{item_key}"), None)
            if task is not None:
                break
        if task is None:
            continue
        kind = task.get("kind")
        if task.get("wanted") is True:
            record["wanted"] = True
            record.pop("wishlisted", None)
        to = task.get("to") if isinstance(task.get("to"), dict) else {}
        if kind == "box":
            record["box_reason"] = task.get("reason")
            if to.get("binder_id") is not None:
                try:
                    record["box_binder_id"] = int(to["binder_id"])
                except (TypeError, ValueError):
                    record["box_binder_id"] = None
            continue
        if kind == "swap":
            copy_snapshot = task.get("copy") if isinstance(task.get("copy"), dict) else {}
            location = to if to else (copy_snapshot.get("location") if isinstance(copy_snapshot.get("location"), dict) else {})
            if not location:
                location = task.get("from") if isinstance(task.get("from"), dict) else {}
            record["place"] = _swap_place({
                "copy_id": copy_snapshot.get("copy_id") or record.get("chosen_copy"),
                "location": copy.deepcopy(location or {}),
            })
            if to.get("kind") == "box":
                record["box_reason"] = task.get("reason")
                record["box_binder_id"] = to.get("binder_id")
            continue
        if kind == "put" and to.get("kind") == "pocket" and to.get("slot") is not None:
            try:
                slot = int(to["slot"])
                record["place"] = {
                    "binder_id": int(to["binder_id"]),
                    "page": int(to["page"]),
                    "slot": slot,
                    "slots": [slot],
                    "moves": [],
                }
            except (KeyError, TypeError, ValueError):
                record["place"] = None


def _sort_view(db: Session, user: User, job: ScanJob, state: dict, setup: dict) -> dict:
    from api.scan_jobs import _item_payload

    items = (
        db.query(ScanJobItem)
        .filter(ScanJobItem.job_id == job.id)
        .order_by(ScanJobItem.position.asc(), ScanJobItem.id.asc())
        .all()
    )
    rules = rules_of(setup)
    frozen = state.get("frozen_view") if isinstance(state.get("frozen_view"), dict) else None
    if isinstance(state.get("plan"), dict) and frozen is not None:
        # The plan is frozen: its view is already saved, so a tick only needs
        # the items, the saved answers and the annotated plan. Recomputing
        # every verdict and preview plan here made each tick very slow.
        choices_snapshot = copy.deepcopy(state.get("choices") or {})
        ticks = state.get("ticks") if isinstance(state.get("ticks"), dict) else {}
        plan_payload = annotate_plan(
            db, user, setup, state.get("plan"), job_id=job.id,
            ticks=state.get("ticks"),
        )
        ticked_ids = {str(key) for key in ticks}
        if isinstance(plan_payload, dict) and isinstance(plan_payload.get("tasks"), list):
            for task in plan_payload["tasks"]:
                if str(task.get("id")) in ticked_ids:
                    task["changed"] = False
                    task["changed_reason"] = None
        verdicts = copy.deepcopy(
            frozen.get("verdicts") if isinstance(frozen.get("verdicts"), dict) else {}
        )
        questions = copy.deepcopy(
            frozen.get("questions") if isinstance(frozen.get("questions"), list) else []
        )
        places = copy.deepcopy(
            frozen.get("places") if isinstance(frozen.get("places"), dict) else {}
        )
        return {
            "job_id": job.id,
            "status": state["status"],
            "rev": state["rev"],
            "choices": choices_snapshot,
            "items": [_item_payload(item) for item in items],
            "verdicts": verdicts,
            "questions": questions,
            "places": places,
            "plan": plan_payload,
            "ticks": copy.deepcopy(ticks),
            "sections": available_sections(rules),
            "holos": [],
            "answers": _sort_answers(
                items, verdicts, choices_snapshot, questions,
                plan_payload or state.get("plan"), ticks,
            ),
        }
    choices = state.get("choices") if isinstance(state.get("choices"), dict) else {}
    effective_choices = copy.deepcopy(choices)
    copies_all = without_job_scanned_copies(load_owned_copies(
        db, user.id,
        start_binder_id=setup.get("holdBinderId"),
        box_binder_id=setup.get("boxBinderId"),
    ), state, setup)
    world = load_binder_world(
        db, user.id,
        box_binder_id=setup.get("boxBinderId"),
        hold_binder_id=setup.get("holdBinderId"),
        rules=rules,
    )
    special_page_set = special_pages(world, rules)
    facts_by_copy = facts_for_copies(db, copies_all, rules, special_page_set)
    ordered_range_list = ordered_ranges(world)
    local_whole_context = {
        "setup": setup,
        "world": world,
        "copies": copies_all,
        "all_copies": copies_all,
        "facts_by_copy": facts_by_copy,
    }

    def whole_family_for_line(line_id):
        if not rules.whole_families or not line_id:
            return False
        line = evolution_lines_by_id().get(str(line_id))
        return bool(line and line_outside_ordered(line, ordered_range_list))

    def whole_family_for(facts):
        return whole_family_for_line(getattr(facts, "line_id", None))

    def copy_is_ordered(copy_item):
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        return location.get("reason") == "ordered"

    # An explicitly skipped unsure scan keeps the best guess as its identity so
    # the card can stay in the starting binder instead of being dropped.
    for item in items:
        key = str(item.id)
        choice = effective_choices.get(key)
        if not isinstance(choice, dict) or choice.get("skipped") is not True:
            continue
        if isinstance(choice.get("card_id"), str) and choice.get("card_id"):
            continue
        if item.status not in {"done", "failed"}:
            continue
        matches = item.matches if isinstance(item.matches, list) else []
        top = matches[0] if matches and isinstance(matches[0], dict) else None
        top_id = top.get("id") if top else None
        if not top_id or db.get(Card, str(top_id)) is None:
            continue
        effective_choices[key] = {**choice, "card_id": str(top_id)}

    entries = []
    missing_items = []
    questions = []
    for item in items:
        outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
        if outcome.get("result") == "dismissed":
            continue
        if item.status not in {"done", "failed"}:
            continue
        choice = effective_choices.get(str(item.id)) if isinstance(effective_choices.get(str(item.id)), dict) else {}
        card = _item_card(db, item, choice)
        if card is None:
            if choice.get("skipped") is True:
                continue
            if item.resolved or _is_auto_approved(item):
                top = item.matches[0] if isinstance(item.matches, list) and item.matches and isinstance(item.matches[0], dict) else {}
                missing_items.append((item, top.get("name") or outcome.get("name") or top.get("id") or "Unknown card"))
            continue
        entries.append(_make_entry(item, card, choice, setup, rules))

    holo_ask_ids = [
        entry["item"].id for entry in entries
        if entry.get("holo_state") == "ask" and not entry.get("skipped")
    ]
    holos = []
    for entry in entries:
        if entry.get("skipped"):
            continue
        holo_state = entry.get("holo_state")
        if holo_state is None or holo_state == "none":
            continue
        if holo_state is True:
            special_value = True
        elif holo_state is False:
            special_value = False
        else:
            answer = entry["choice"].get("special")
            special_value = answer if isinstance(answer, bool) else None
        holos.append({"item_id": entry["item"].id, "special": special_value})
    if holo_ask_ids:
        questions.append({
            "id": "holo",
            "type": "holo",
            "item_id": holo_ask_ids[0],
            "item_ids": holo_ask_ids,
        })

    # Several new copies of the same card in one pile compete for the same
    # place. Exact copies (same printing, finish and condition) collapse to one
    # option and are never asked about. Distinguishable options always get one
    # choice listing all of them; a strictly better option is recommended
    # without blocking, and an equal-rank group is a genuine ask.
    groups = {}
    for entry in entries:
        if entry.get("skipped"):
            continue
        groups.setdefault(_duplicate_group_key(entry), []).append(entry)
    duplicate_loser_reasons = {}  # item_id -> "duplicate" or "duplicate_other"
    duplicate_ask_ids = {}  # item_id -> duplicate question id
    for group in groups.values():
        if len(group) < 2:
            continue
        group_ids = {entry["item"].id for entry in group}
        options = []
        option_by_key = {}
        option_by_item = {}
        for entry in group:
            key = _duplicate_option_key(entry)
            option = option_by_key.get(key)
            if option is None:
                option = {
                    "key": key,
                    "entries": [],
                    "representative": entry,
                }
                option_by_key[key] = option
                options.append(option)
            option["entries"].append(entry)
            option_by_item[entry["item"].id] = option
        answered_entry = None
        winner_ids = []
        for entry in group:
            winner = entry["choice"].get("duplicate_winner")
            if isinstance(winner, int) and not isinstance(winner, bool) and winner in group_ids:
                winner_ids.append(winner)
        unique_winner_ids = set(winner_ids)
        # A stale winner (the card changed group) is cleared. If two devices
        # saved different winners, keep one deterministic winner instead of
        # leaving a blocking question that ignores every answer.
        for entry in group:
            item_key = str(entry["item"].id)
            stored = effective_choices.get(item_key)
            if not isinstance(stored, dict):
                continue
            winner = stored.get("duplicate_winner")
            if winner is None:
                continue
            if not (isinstance(winner, int) and not isinstance(winner, bool) and winner in group_ids):
                stored.pop("duplicate_winner", None)
                if not stored:
                    effective_choices.pop(item_key, None)
        normalized_winner_id = None
        if unique_winner_ids:
            normalized_winner_id = (
                next(iter(unique_winner_ids))
                if len(unique_winner_ids) == 1 else sorted(unique_winner_ids)[0]
            )
            answered_entry = next(
                entry for entry in group if entry["item"].id == normalized_winner_id
            )
            for entry in group:
                item_key = str(entry["item"].id)
                stored = effective_choices.get(item_key)
                if isinstance(stored, dict) and stored.get("duplicate_winner") is not None:
                    stored.pop("duplicate_winner", None)
                    if not stored:
                        effective_choices.pop(item_key, None)
            first_entry = group[0]
            first_key = str(first_entry["item"].id)
            first_choice = effective_choices.get(first_key)
            if not isinstance(first_choice, dict):
                first_choice = {}
                effective_choices[first_key] = first_choice
            first_choice["duplicate_winner"] = normalized_winner_id
            first_entry["choice"] = first_choice
        if len(options) == 1:
            # Exact duplicates only: never ask, one continues and the rest are
            # duplicates waiting in the starting binder.
            winner_entry = answered_entry or options[0]["representative"]
            for entry in group:
                if entry is not winner_entry:
                    duplicate_loser_reasons[entry["item"].id] = "duplicate"
            continue
        recommended_option = _duplicate_recommended_option(options)
        if answered_entry is not None:
            winner_entry = answered_entry
            blocking = False
        elif recommended_option is not None:
            winner_entry = recommended_option["representative"]
            blocking = False
        else:
            winner_entry = None
            blocking = True
        winner_option = option_by_item.get(winner_entry["item"].id) if winner_entry else None
        if winner_entry is not None:
            for entry in group:
                if entry is winner_entry:
                    continue
                if option_by_item.get(entry["item"].id) is winner_option:
                    duplicate_loser_reasons[entry["item"].id] = "duplicate"
                else:
                    duplicate_loser_reasons[entry["item"].id] = "duplicate_other"
        question_id = f"duplicate:{group[0]['item'].id}"
        if blocking:
            for entry in group:
                duplicate_ask_ids[entry["item"].id] = question_id

        def option_payload(option):
            chosen = (
                answered_entry
                if answered_entry is not None
                and option_by_item.get(answered_entry["item"].id) is option
                else None
            )
            representative = chosen or option["representative"]
            card = representative["card"]
            return {
                "item_id": representative["item"].id,
                "item_ids": [entry["item"].id for entry in option["entries"]],
                "card_id": card.id,
                "variant": representative.get("variant"),
                "condition": representative.get("condition"),
                "rarity": getattr(card, "rarity", None),
                "set_id": getattr(card, "set_id", None),
                "number": getattr(card, "number", None),
                "images_small": getattr(card, "images_small", None),
                "images_large": getattr(card, "images_large", None),
            }

        option_payloads = [option_payload(option) for option in options]
        recommended_item_id = None
        if recommended_option is not None:
            recommended_item_id = option_payload(recommended_option)["item_id"]
        questions.append({
            "id": question_id,
            "type": "duplicate",
            "item_id": group[0]["item"].id,
            "item_ids": [entry["item"].id for entry in group],
            "card_id": group[0]["card"].id,
            "card_name": group[0]["card"].name,
            "blocking": blocking,
            "recommended_item_id": recommended_item_id,
            "options": option_payloads,
        })

    pages_by_binder = {}
    for binder in world.get("binders", []) or []:
        try:
            binder_id = int(binder.get("id"))
        except (TypeError, ValueError):
            continue
        pages = {}
        for raw_page, mark in (binder.get("pages") or {}).items():
            try:
                pages[int(raw_page)] = mark
            except (TypeError, ValueError):
                continue
        pages_by_binder[binder_id] = pages

    member_records = []
    fossil_records = []
    for copy_item in copies_all:
        facts = facts_by_copy.get(copy_item.get("copy_id"))
        if facts is None:
            continue
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        kind = location.get("kind")
        mark = None
        if kind == "pocket":
            try:
                mark = pages_by_binder.get(
                    int(location.get("binder_id")), {},
                ).get(int(location.get("page")))
            except (TypeError, ValueError):
                mark = None
        ordered = location.get("reason") == "ordered" or mark == "ordered"
        lang = copy_item.get("lang") or ""
        record_id = f"copy:{copy_item.get('copy_id')}"
        member_records.append({
            "id": record_id, "facts": facts, "lang": lang, "ordered": ordered,
        })
        if not is_fossil_facts(facts):
            continue
        kept_family_page = kind == "pocket" and not ordered and mark in TYPE_SECTIONS
        kind_rank = (
            0 if kind == "box" else 1 if (kind == "pocket" and kept_family_page)
            else 2 if kind in {"not_placed", "none"} else 3
        )
        fossil_records.append({
            "id": record_id,
            "facts": facts,
            "lang": lang,
            "rank": (
                0 if kept_family_page else 1,
                1,
                0 if copy_item.get("movable") else 1,
                kind_rank,
                str(copy_item.get("copy_id")),
            ),
        })
    for entry in entries:
        item = entry["item"]
        facts = entry["facts"]
        card = entry["card"]
        lang = card.lang or ""
        item_id = item.id
        record_id = f"entry:{item_id}"
        pending = item_id in duplicate_loser_reasons or item_id in duplicate_ask_ids
        choice_value = entry["choice"] if isinstance(entry["choice"], dict) else {}
        ordered_action = choice_value.get("ordered_action")
        if ordered_action not in ORDERED_ACTIONS:
            ordered_action = None
        ordered = pending
        if not ordered and not is_fossil_facts(facts) and facts.line_id and facts.section in TYPE_SECTIONS:
            ordered_card = {
                "id": card.id,
                "card_id": card.id,
                "name": card.name,
                "lang": lang or "en",
                "member_key": facts.member_key,
                "section": facts.section,
                "rarity": card.rarity,
                "variant": entry.get("variant"),
                "condition": entry.get("condition"),
            }
            status = ordered_card_target(
                world, ordered_card, action=ordered_action,
            )
            ordered = status.get("status") in {"place", "after", "upgrade", "hold", "ask", "skip"}
        member_records.append({
            "id": record_id, "facts": facts, "lang": lang, "ordered": ordered,
        })
        if not is_fossil_facts(facts):
            continue
        fossil_records.append({
            "id": record_id,
            "facts": facts,
            "lang": lang,
            "rank": (2 if pending else 1, 0, 0, 0, str(item_id)),
        })
    resolved_fossils = resolve_fossil_members(
        fossil_records, family_pokemon_keys(member_records),
    )
    for entry in entries:
        record_id = f"entry:{entry['item'].id}"
        if record_id in resolved_fossils:
            entry["facts"] = resolved_fossils[record_id]
    for copy_item in copies_all:
        record_id = f"copy:{copy_item.get('copy_id')}"
        if record_id in resolved_fossils:
            facts_by_copy[copy_item.get("copy_id")] = resolved_fossils[record_id]

    _apply_family_sections(entries, copies_all, facts_by_copy, world)

    verdicts = {}
    units = {}
    colour_questions = {}
    ordered_b4_rows = []
    ordered_claimed = set()
    for item, name in missing_items:
        question_id = f"missing_card:{item.id}"
        questions.append({
            "id": question_id,
            "type": "missing_card",
            "item_id": item.id,
            "name": name,
        })
        verdicts[str(item.id)] = {
            "item_id": item.id,
            "position": item.position,
            "card_id": None,
            "name": name,
            "lang": None,
            "rarity": None,
            "variant": None,
            "condition": None,
            "section": None,
            "member_key": None,
            "line_id": None,
            "verdict": "missing",
            "question": "missing_card",
            "question_id": question_id,
            "reason": "missing_card",
            "unit_key": f"missing:{item.id}",
            "copies": [],
            "place": None,
        }
    for entry in entries:
        item = entry["item"]
        card = entry["card"]
        facts = entry["facts"]
        if facts.line_id:
            entry_unit_key = unit_key(facts.line_id, card.lang)
        else:
            entry_unit_key = unit_key(None, card.lang, card.id)
        owned = copies_for_card(copies_all, card, facts, facts_by_copy)
        owned_summary = [_copy_summary(copy_item) for copy_item in owned]
        whole_family = whole_family_for(facts)
        compare_owned = (
            [copy_item for copy_item in owned if not copy_is_ordered(copy_item)]
            if whole_family else owned
        )
        item_id = item.id

        if entry.get("skipped"):
            verdicts[str(item_id)] = {
                "item_id": item_id,
                "position": item.position,
                "card_id": card.id,
                "name": card.name,
                "lang": card.lang,
                "rarity": card.rarity,
                "variant": entry["variant"],
                "condition": entry["condition"],
                "section": facts.section,
                "member_key": facts.member_key,
                "line_id": str(facts.line_id) if facts.line_id is not None else None,
                **(_record_card_fields(card)),
                "verdict": "stay",
                "question": None,
                "question_id": None,
                "reason": "skipped",
                "skipped": True,
                "skipped_question": choice_value.get("skipped_question"),
                "unit_key": entry_unit_key,
                "copies": owned_summary,
                "place": None,
            }
            continue

        if item_id in duplicate_loser_reasons:
            record = {
                "item_id": item_id,
                "position": item.position,
                "card_id": card.id,
                "name": card.name,
                "lang": card.lang,
                "rarity": card.rarity,
                "variant": entry["variant"],
                "condition": entry["condition"],
                "section": facts.section,
                "member_key": facts.member_key,
                "line_id": str(facts.line_id) if facts.line_id is not None else None,
                **(_record_card_fields(card)),
                "verdict": "stay",
                "question": None,
                "question_id": None,
                "reason": duplicate_loser_reasons[item_id],
                "unit_key": entry_unit_key,
                "copies": owned_summary,
                "place": None,
            }
            verdicts[str(item_id)] = record
            continue

        if item_id in duplicate_ask_ids:
            record = {
                "item_id": item_id,
                "position": item.position,
                "card_id": card.id,
                "name": card.name,
                "lang": card.lang,
                "rarity": card.rarity,
                "variant": entry["variant"],
                "condition": entry["condition"],
                "section": facts.section,
                "member_key": facts.member_key,
                "line_id": str(facts.line_id) if facts.line_id is not None else None,
                **(_record_card_fields(card)),
                "verdict": "ask",
                "question": "duplicate",
                "question_id": duplicate_ask_ids[item_id],
                "reason": "duplicate",
                "unit_key": entry_unit_key,
                "copies": owned_summary,
                "place": None,
            }
            verdicts[str(item_id)] = record
            continue

        if entry.get("holo_state") == "ask":
            record = {
                "item_id": item_id,
                "position": item.position,
                "card_id": card.id,
                "name": card.name,
                "lang": card.lang,
                "rarity": card.rarity,
                "variant": entry["variant"],
                "condition": entry["condition"],
                "section": facts.section,
                "member_key": facts.member_key,
                "line_id": str(facts.line_id) if facts.line_id is not None else None,
                **(_record_card_fields(card)),
                "verdict": "ask",
                "question": "holo",
                "question_id": "holo",
                "reason": None,
                "unit_key": entry_unit_key,
                "copies": owned_summary,
                "place": None,
            }
            verdicts[str(item_id)] = record
            continue

        possible_finishes = available_finishes(card)
        duplicate_variant = entry["variant"]
        if duplicate_variant is not None and possible_finishes and duplicate_variant not in possible_finishes and not entry["explicit_variant"]:
            duplicate_variant = possible_finishes[0]
        if duplicate_variant is None and len(possible_finishes) == 1:
            duplicate_variant = possible_finishes[0]
        exact_copy = (
            _exact_owned_duplicate(card, duplicate_variant, entry["condition"], compare_owned)
            if entry.get("holo_state") != "finish" and duplicate_variant is not None
            else None
        )
        if exact_copy is not None:
            verdicts[str(item_id)] = {
                "item_id": item_id,
                "position": item.position,
                "card_id": card.id,
                "name": card.name,
                "lang": card.lang,
                "rarity": card.rarity,
                "variant": duplicate_variant,
                "condition": entry["condition"],
                "section": facts.section,
                "member_key": facts.member_key,
                "line_id": str(facts.line_id) if facts.line_id is not None else None,
                **(_record_card_fields(card)),
                "verdict": "same",
                "question": None,
                "question_id": None,
                "reason": "duplicate_owned",
                "unit_key": entry_unit_key,
                "chosen_copy": exact_copy.get("copy_id"),
                "copies": owned_summary,
                "place": None,
            }
            continue

        if facts.section is None and facts.reason in {"trainer_kind", "unknown"}:
            section_question_id = f"section:{item_id}"
            questions.append({
                "id": section_question_id,
                "type": facts.reason,
                "item_id": item_id,
                "card_id": card.id,
                "name": card.name,
            })
            verdicts[str(item_id)] = {
                "item_id": item_id,
                "position": item.position,
                "card_id": card.id,
                "name": card.name,
                "lang": card.lang,
                "rarity": card.rarity,
                "variant": entry["variant"],
                "condition": entry["condition"],
                "section": None,
                "member_key": facts.member_key,
                "line_id": str(facts.line_id) if facts.line_id is not None else None,
                **(_record_card_fields(card)),
                "verdict": "ask",
                "question": facts.reason,
                "question_id": section_question_id,
                "reason": None,
                "unit_key": entry_unit_key,
                "copies": owned_summary,
                "place": None,
            }
            continue

        choice_copy_id = entry["choice"].get("copy_id")
        selected_copy = None
        if isinstance(choice_copy_id, str):
            candidate_copy = find_copy(owned, choice_copy_id)
            if candidate_copy is not None and candidate_copy.get("movable") is True:
                selected_copy = candidate_copy
        compare_copies = [selected_copy] if selected_copy is not None else compare_owned

        new_facts = _entry_facts(entry)
        holo_finish = entry.get("holo_state") == "finish"
        finish_unknown = holo_finish or (
            not entry["explicit_variant"]
            and len(possible_finishes) > 1
            and (entry["variant"] is None or entry["variant"] not in possible_finishes)
            and needs_finish_question(new_facts, compare_copies, possible_finishes)
        )
        entry_question = None
        question_id = None
        chosen_copy = None
        if finish_unknown:
            verdict = "ask"
            entry_question = "finish"
            question_id = f"finish:{item_id}"
            used_variant = None
            verdicts_by_finish = finish_verdicts(new_facts, compare_copies, possible_finishes)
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
        else:
            used_variant = entry["variant"]
            if used_variant is not None:
                if (possible_finishes and used_variant not in possible_finishes
                        and not entry["explicit_variant"]):
                    used_variant = possible_finishes[0]
            elif possible_finishes:
                used_variant = possible_finishes[0]
            else:
                used_variant = "Normal"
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
            entry_question = result.get("question")
            decision = entry["choice"].get("decision")
            if decision not in CHOICE_DECISIONS:
                decision = None
            ordered_swap_copy = next((
                copy_item for copy_item in owned
                if (copy_item.get("location") or {}).get("reason") == "ordered"
            ), None)
            if (
                decision == "swap"
                and owned
                and not any(copy_item.get("movable") for copy_item in owned)
                and ordered_swap_copy is None
            ):
                decision = None
            if decision is not None:
                if decision == "swap":
                    if chosen_copy is None:
                        chosen_copy = (
                            selected_copy
                            or next(
                                (copy_item for copy_item in owned if copy_item.get("movable")), None
                            )
                            or ordered_swap_copy
                        )
                elif chosen_copy is None:
                    chosen_copy = result.get("copy")
                verdict = decision
                entry_question = None

        swap_copy = None
        if verdict == "swap":
            swap_copy = chosen_copy or selected_copy or next(
                (copy_item for copy_item in owned if copy_item.get("movable")), None
            )
        family_missing_colour = bool(facts.line_id) and facts.section is None
        swap_locations = (swap_copy or {}).get("location") if swap_copy else None
        swap_in_no_binder = (
            isinstance(swap_locations, dict)
            and str(swap_locations.get("kind") or "none") == "none"
        )
        colour_needed = family_missing_colour and (
            verdict in {"new", "keep_both"}
            or (verdict == "swap" and swap_in_no_binder)
        )
        if colour_needed:
            entry_question = "colour"
            question_id = f"colour:{entry_unit_key}"
        elif entry_question and entry_question != "finish":
            question_id = f"{entry_question}:{item_id}"
            if entry_question == "choose_copy":
                questions.append({
                    "id": question_id,
                    "type": "choose_copy",
                    "item_id": item_id,
                    "card_id": card.id,
                    "options": [_copy_summary(copy_item) for copy_item in result.get("copies") or []],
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
            "section": facts.section,
            "member_key": facts.member_key,
            "line_id": str(facts.line_id) if facts.line_id is not None else None,
            **(_record_card_fields(card)),
            "verdict": verdict,
            "question": entry_question,
            "question_id": question_id,
            "reason": None,
            "unit_key": entry_unit_key,
            "chosen_copy": chosen_copy.get("copy_id") if chosen_copy else None,
            "copies": owned_summary,
            "place": None,
        }
        if verdict == "swap":
            if swap_copy is not None:
                record["chosen_copy"] = swap_copy.get("copy_id")
        verdicts[str(item_id)] = record

        if entry_question == "colour":
            pending = colour_questions.get(entry_unit_key)
            if pending is None:
                supertype = getattr(card, "supertype", None)
                if isinstance(supertype, str) and supertype.strip():
                    sections = list(TYPE_SECTIONS)
                else:
                    sections = available_sections(rules)
                pending = colour_questions[entry_unit_key] = {
                    "id": f"colour:{entry_unit_key}",
                    "type": "colour",
                    "item_id": item_id,
                    "item_ids": [],
                    "unit_key": entry_unit_key,
                    "name": card.name,
                    "sections": sections,
                }
            pending["item_ids"].append(item_id)

        if verdict in {"new", "keep_both"} and facts.section is not None:
            choice_value = entry["choice"] if isinstance(entry["choice"], dict) else {}
            ordered_action = choice_value.get("ordered_action")
            if ordered_action not in ORDERED_ACTIONS:
                ordered_action = None
            ordered_card = {
                "id": card.id,
                "card_id": card.id,
                "name": card.name,
                "lang": card.lang or "en",
                "member_key": facts.member_key,
                "section": facts.section,
                "rarity": card.rarity,
                "variant": record.get("variant"),
                "condition": entry["condition"],
            }
            ordered_status = ordered_card_target(
                world, ordered_card, action=ordered_action, claimed=ordered_claimed,
            )
            ordered_kind = ordered_status.get("status")
            if ordered_kind in {"place", "after", "upgrade", "hold", "ask", "skip"}:
                if ordered_kind in {"place", "after"}:
                    record["ordered"] = {
                        "dex": ordered_status.get("dex"),
                        "label": ordered_status.get("label"),
                        "binder_id": ordered_status["binder_id"],
                        "page": ordered_status["page"],
                        "slot": ordered_status["slot"],
                        "action": ordered_kind,
                    }
                    ordered_claimed.add((
                        int(ordered_status["binder_id"]),
                        int(ordered_status["page"]),
                        int(ordered_status["slot"]),
                    ))
                    world.setdefault("placements", []).append({
                        "binder_id": ordered_status["binder_id"],
                        "page": ordered_status["page"],
                        "slot": ordered_status["slot"],
                        "placement_id": None,
                        "binder_card_id": None,
                        "card_id": card.id,
                        "section": facts.section,
                        "shape": 1,
                        "unit_key": entry_unit_key,
                        "member_key": facts.member_key,
                        "name": card.name,
                        "lang": card.lang or "en",
                        "rarity": card.rarity,
                        "variant": record.get("variant"),
                        "condition": entry["condition"],
                    })
                elif ordered_kind == "upgrade":
                    occupant = ordered_status.get("occupant") or {}
                    ordered_copy = next((
                        copy_item for copy_item in copies_all
                        if isinstance(copy_item.get("location"), dict)
                        and copy_item["location"].get("kind") == "pocket"
                        and int(copy_item["location"].get("binder_id", -1)) == int(ordered_status["binder_id"])
                        and int(copy_item["location"].get("page", -1)) == int(ordered_status["page"])
                        and int(copy_item["location"].get("slot", -1)) == int(ordered_status["slot"])
                    ), None)
                    if ordered_copy is not None:
                        record["chosen_copy"] = ordered_copy.get("copy_id")
                    record["ordered"] = {
                        "dex": ordered_status.get("dex"),
                        "label": ordered_status.get("label"),
                        "binder_id": ordered_status["binder_id"],
                        "page": ordered_status["page"],
                        "slot": ordered_status["slot"],
                        "upgrade": True,
                        "occupant_card_id": occupant.get("card_id"),
                    }
                    ordered_claimed.add((
                        int(ordered_status["binder_id"]),
                        int(ordered_status["page"]),
                        int(ordered_status["slot"]),
                    ))
                elif ordered_kind == "hold":
                    record["ordered"] = {
                        "dex": ordered_status.get("dex"),
                        "label": ordered_status.get("label"),
                        "binder_id": ordered_status["binder_id"],
                        "page": ordered_status["page"],
                        "slot": ordered_status["slot"],
                        "action": "hold",
                    }
                    record["ordered_action"] = "hold"
                elif ordered_kind == "ask":
                    record["ordered"] = {
                        "dex": ordered_status.get("dex"),
                        "label": ordered_status.get("label"),
                        "binder_id": ordered_status["binder_id"],
                        "page": ordered_status["page"],
                        "slot": ordered_status["slot"],
                        "action": None,
                    }
                if ordered_kind in {"ask", "hold", "after", "skip"}:
                    after_preview = None
                    if ordered_kind == "after":
                        after_preview = {
                            "binder_id": ordered_status["binder_id"],
                            "page": ordered_status["page"],
                            "slot": ordered_status["slot"],
                        }
                    else:
                        preview = ordered_card_target(
                            world, ordered_card, action="after", claimed=ordered_claimed,
                        )
                        if preview.get("status") == "after":
                            after_preview = {
                                "binder_id": preview["binder_id"],
                                "page": preview["page"],
                                "slot": preview["slot"],
                            }
                    record["ordered_after_available"] = after_preview is not None
                    ordered_b4_rows.append({
                        "item_id": item_id,
                        "card_id": card.id,
                        "name": card.name,
                        "section": facts.section,
                        "dex": ordered_status.get("dex"),
                        "label": ordered_status.get("label"),
                        "binder_id": ordered_status.get("binder_id"),
                        "page": ordered_status.get("page"),
                        "slot": ordered_status.get("slot"),
                        "chosen": ordered_action,
                        "after": after_preview,
                    })
                if ordered_kind != "skip":
                    continue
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
                        "whole_family": whole_family_for(facts),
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
                        "whole_family": False,
                    }
                unit["cards"].append({
                    "id": card.id,
                    "name": card.name,
                    "member_key": facts.member_key,
                    "is_new": True,
                    "location": None,
                })

    for question in colour_questions.values():
        questions.append(question)

    choices = effective_choices
    copies_by_id = {copy_item.get("copy_id"): copy_item for copy_item in copies_all}
    folded_swaps = folded_swap_records(verdicts, copies_by_id)
    folded_by_unit = {}
    for entry in folded_swaps.values():
        record = entry["record"]
        unit_key_value = str(entry["unit_key"])
        folded_by_unit.setdefault(unit_key_value, []).append(record)
        lang = record.get("lang") or "en"
        line = evolution_lines_by_id().get(str(record.get("line_id")))
        unit = units.get(unit_key_value)
        if unit is None:
            unit = units[unit_key_value] = {
                "id": unit_key_value,
                "position": record.get("position") or 0,
                "section": record.get("section"),
                "lang": lang,
                "line": line,
                "line_id": str(record.get("line_id")),
                "cards": [],
                "wanted": [],
                "whole_family": whole_family_for_line(record.get("line_id")),
            }
        unit["cards"].append({
            "id": record.get("card_id"),
            "name": record.get("name"),
            "member_key": record.get("member_key"),
            "is_new": True,
            "location": None,
        })

    if ordered_b4_rows and any(row["chosen"] is None for row in ordered_b4_rows):
        questions.append({
            "id": "ordered_slot",
            "type": "ordered_slot",
            "item_id": ordered_b4_rows[0]["item_id"],
            "item_ids": [row["item_id"] for row in ordered_b4_rows],
            "rows": ordered_b4_rows,
        })

    places = find_places(world, list(units.values())) if units else {}
    marks_by_binder = {
        int(binder["id"]): {
            int(page) for page, section in (binder.get("pages") or {}).items()
            if section is not None
        }
        for binder in world.get("binders", [])
    }

    def _relative_kept_copy(copy_item):
        location = copy_item.get("location") if isinstance(copy_item.get("location"), dict) else {}
        if location.get("kind") == "box":
            return True
        if setup.get("boxBinderId") is not None and location.get("binder_id") is not None:
            try:
                if int(location["binder_id"]) == int(setup["boxBinderId"]):
                    return True
            except (TypeError, ValueError):
                pass
        if location.get("kind") == "pocket" and location.get("binder_id") is not None:
            try:
                return int(location.get("page", 0)) in marks_by_binder.get(int(location["binder_id"]), set())
            except (TypeError, ValueError):
                return False
        return False

    def _unit_is_lone(unit_key_value, unit_records_for_key):
        unit = units.get(unit_key_value)
        line = unit.get("line") if isinstance(unit, dict) else None
        if not line or len(line.get("members", [])) <= 1:
            return False
        new_keys = {
            str(record.get("member_key"))
            for record in unit_records_for_key
            if record.get("member_key") is not None
        }
        new_keys.update(
            str(record.get("member_key"))
            for record in folded_by_unit.get(unit_key_value, [])
            if record.get("member_key") is not None
        )
        if len(new_keys) > 1:
            return False
        lang = unit.get("lang") or "en"
        unit_whole = whole_family_for_line(unit.get("line_id"))
        if unit_whole and _whole_family_starts_unit(
            local_whole_context, unit.get("line_id"), lang, new_keys,
        ):
            return False
        for copy_item in copies_all:
            if copy_item.get("lang") != lang:
                continue
            if unit_whole and copy_is_ordered(copy_item):
                continue
            facts = facts_by_copy.get(copy_item.get("copy_id"))
            if facts is None:
                continue
            if facts.line_id is None or str(facts.line_id) != str(unit.get("line_id")):
                continue
            if facts.member_key is None or str(facts.member_key) in new_keys:
                continue
            if _relative_kept_copy(copy_item):
                return False
        return True

    unit_records = {}
    for record in verdicts.values():
        if (
            record.get("verdict") in {"new", "keep_both"}
            and record.get("section") is not None
            and record.get("ordered") is None
        ):
            unit_records.setdefault(record.get("unit_key"), []).append(record)
    lone_units = {
        key for key, records in unit_records.items()
        if _unit_is_lone(key, records)
    }
    for key in lone_units:
        if isinstance(places.get(key), dict):
            places[key]["lone"] = True
    # A full section with a spare page asks once per unit whether to use it.
    accepted_spare_marks = []
    offered_spares = set()
    ordered_units = sorted(
        unit_records.items(),
        key=lambda pair: (
            min(record.get("position") or 0 for record in pair[1]),
            str(pair[0]),
        ),
    )
    for unit_key_value, records in ordered_units:
        if unit_key_value in lone_units:
            continue
        unit_result = places.get(unit_key_value) or {}
        if not unit_result.get("full") or not unit_result.get("spare"):
            continue
        spare_key = (int(unit_result["spare"]["binder_id"]), int(unit_result["spare"]["page"]))
        if spare_key in offered_spares:
            unit_result["duplicate_spare"] = True
            continue
        offered_spares.add(spare_key)
        answers = [
            choices.get(str(record["item_id"]), {}).get("accept_spare")
            for record in records
        ]
        answered = [answer for answer in answers if isinstance(answer, bool)]
        if answered:
            if any(answered):
                accepted_spare_marks.append({
                    "binder_id": spare_key[0],
                    "page": spare_key[1],
                    "section": records[0].get("section"),
                })
            continue
        first = records[0]
        questions.append({
            "id": f"spare:{unit_key_value}",
            "type": "spare",
            "item_id": first["item_id"],
            "item_ids": [record["item_id"] for record in records],
            "unit_key": unit_key_value,
            "section": first.get("section"),
            "spare": unit_result.get("spare"),
        })

    keep_both_questions = [
        question for question in questions if question.get("type") == "keep_both"
    ]
    if keep_both_questions:
        upgrade_ids = ordered_upgrade_item_ids(
            db, user, setup,
            {
                "verdicts": verdicts,
                "choices": choices,
                "ticks": copy.deepcopy(state.get("ticks") or {}),
                "plan": copy.deepcopy(state.get("plan")),
            },
            [question.get("item_id") for question in keep_both_questions],
        )
        for question in keep_both_questions:
            question["ordered_upgrade"] = str(question.get("item_id")) in upgrade_ids

    preview_plan = build_plan(
        db, user, setup,
        {
            "verdicts": verdicts,
            "choices": choices,
            "ticks": copy.deepcopy(state.get("ticks") or {}),
            "plan": copy.deepcopy(state.get("plan")),
        },
        extra_page_marks=accepted_spare_marks,
    )
    _apply_plan_destinations(verdicts, preview_plan)
    wanted_item_keys = {
        str(record.get("item_id"))
        for record in verdicts.values()
        if isinstance(record, dict) and record.get("wanted") is True
    }
    if wanted_item_keys:
        questions[:] = [
            question for question in questions
            if not (
                isinstance(question, dict)
                and question.get("type") == "spare"
                and question.get("item_ids")
                and {str(value) for value in question.get("item_ids")} <= wanted_item_keys
            )
        ]
    global_index = load_global_wishlist(db, user.id)
    entry_by_item = {entry["item"].id: entry for entry in entries}
    for record in verdicts.values():
        if not isinstance(record, dict):
            continue
        if record.get("wanted") is True:
            record.pop("wishlisted", None)
            continue
        entry = entry_by_item.get(record.get("item_id"))
        if entry is None:
            continue
        if global_wishlist_accepts(
            global_index,
            entry["card"],
            record.get("variant") or entry.get("variant"),
            record.get("condition") or entry.get("condition"),
        ):
            record["wishlisted"] = True
        else:
            record.pop("wishlisted", None)

    plan_payload = (
        annotate_plan(
            db, user, setup, state.get("plan"), job_id=job.id,
            ticks=state.get("ticks"),
        )
        if isinstance(state.get("plan"), dict)
        else None
    )
    if isinstance(plan_payload, dict) and isinstance(plan_payload.get("tasks"), list):
        ticked_ids = {str(key) for key in (state.get("ticks") or {})}
        for task in plan_payload["tasks"]:
            if str(task.get("id")) in ticked_ids:
                task["changed"] = False
                task["changed_reason"] = None
    if isinstance(state.get("plan"), dict) and frozen:
        verdicts = copy.deepcopy(frozen.get("verdicts") if isinstance(frozen.get("verdicts"), dict) else verdicts)
        questions = copy.deepcopy(frozen.get("questions") if isinstance(frozen.get("questions"), list) else questions)
        places = copy.deepcopy(frozen.get("places") if isinstance(frozen.get("places"), dict) else places)
    ticks_snapshot = copy.deepcopy(state.get("ticks") or {})
    return {
        "job_id": job.id,
        "status": state["status"],
        "rev": state["rev"],
        "choices": copy.deepcopy(choices),
        "items": [_item_payload(item) for item in items],
        "verdicts": verdicts,
        "questions": questions,
        "places": places,
        "plan": plan_payload,
        "ticks": ticks_snapshot,
        "sections": available_sections(rules),
        "holos": holos,
        "answers": _sort_answers(
            items, verdicts, choices, questions,
            plan_payload or state.get("plan"), ticks_snapshot,
        ),
    }


def _clear_conflicting_duplicate_winners(choices: dict, changes: dict, changed_ids, view: dict) -> bool:
    """The newly chosen duplicate winner replaces other items' saved winners."""
    focus = set()
    for item_id in changed_ids:
        value = changes.get(str(item_id))
        if not isinstance(value, dict):
            continue
        winner = value.get("duplicate_winner")
        if isinstance(winner, int) and not isinstance(winner, bool):
            focus.add(int(item_id))
    if not focus:
        return False
    cleared = False
    for question in view.get("questions") or []:
        if not isinstance(question, dict) or question.get("type") != "duplicate":
            continue
        member_ids = _question_item_ids(question)
        if not (focus & member_ids):
            continue
        for item_id in focus & member_ids:
            for other in member_ids - {item_id}:
                if other in focus:
                    continue
                stored = choices.get(str(other))
                if isinstance(stored, dict) and stored.get("duplicate_winner") is not None:
                    stored.pop("duplicate_winner", None)
                    if not stored:
                        choices.pop(str(other), None)
                    cleared = True
    return cleared


def _update_filed_copy_for_answer_change(db, user, item, old_record, new_record):
    """Keep the filed collection copy matching its sort answer.

    Finish or condition changes update the single copy this scan added. When
    the copy merged into an existing owned row, the scanned quantity is split
    into its own row and its Card List allocation is moved with it, so
    pre-existing copies never silently change finish. Answers that cannot be
    carried over are refused clearly instead of leaving the collection stale.
    """
    from api.collection import _active_product_link_quantity, printing_detail_keys

    outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
    if not item.resolved or outcome.get("result") != "added":
        return
    if not isinstance(new_record, dict):
        return
    old_record = old_record if isinstance(old_record, dict) else {}
    old_card_id = old_record.get("card_id") or item.confirmed_card_id
    new_card_id = new_record.get("card_id")
    if new_card_id and old_card_id and str(new_card_id) != str(old_card_id):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "sort_answer_filed",
                "message": "This card is already added to your collection. Reopen the scan to change which card it is.",
            },
        )
    old_variant = old_record.get("variant") or outcome.get("variant")
    old_condition = old_record.get("condition") or outcome.get("condition")
    new_variant = new_record.get("variant") or old_variant
    new_condition = new_record.get("condition") or old_condition
    if str(new_variant) == str(old_variant) and str(new_condition) == str(old_condition):
        return
    try:
        new_variant = normalize_collection_variant(new_variant)
    except ValueError:
        raise HTTPException(
            status_code=422,
            detail={"code": "sort_answer_filed", "message": "Unknown finish for the filed copy."},
        )
    if new_condition not in CONDITION_ORDER:
        new_condition = old_condition

    outcome = copy.deepcopy(outcome)
    undo = outcome.get("undo") if isinstance(outcome.get("undo"), dict) else None
    recorded = undo.get("collection") if isinstance(undo, dict) and isinstance(undo.get("collection"), dict) else None
    recorded_item_id = recorded.get("item_id") if recorded else None
    added_quantity = int(recorded.get("quantity") or 0) if recorded else 0
    if not recorded or not recorded_item_id or added_quantity <= 0:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "sort_answer_filed",
                "message": "This scan's collection copy cannot be updated automatically. Reopen the scan to change its finish.",
            },
        )
    collection = (
        db.query(CollectionItem)
        .filter(
            CollectionItem.id == int(recorded_item_id),
            CollectionItem.user_id == user.id,
        )
        .with_for_update(of=CollectionItem)
        .populate_existing()
        .first()
    )
    if collection is None or str(collection.card_id) != str(recorded.get("card_id")):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "sort_answer_filed",
                "message": "This scan's collection copy is no longer there. Reopen the scan to change its finish.",
            },
        )
    current_quantity = int(collection.quantity or 0)
    if current_quantity < added_quantity:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "sort_answer_filed",
                "message": "This scan added fewer copies than are still in that collection row. Reopen the scan to change its finish.",
            },
        )
    active_links = _active_product_link_quantity(db, user, collection.id)
    old_added_at = collection.added_at
    if current_quantity == added_quantity:
        if active_links > 0:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "sort_answer_filed",
                    "message": "A product is linked to this copy. Unlink or sell it before changing the finish.",
                },
            )
        collection.variant = new_variant
        collection.condition = new_condition
        recorded["variant"] = new_variant
        recorded["condition"] = new_condition
    else:
        remaining = current_quantity - added_quantity
        if active_links > remaining:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "sort_answer_filed",
                    "message": "A product is linked to these copies. Unlink or sell enough before changing the finish.",
                },
            )
        new_row = CollectionItem(
            user_id=user.id,
            card_id=collection.card_id,
            quantity=added_quantity,
            condition=new_condition,
            variant=new_variant,
            purchase_price=collection.purchase_price,
            lang=collection.lang,
            added_at=old_added_at or datetime.datetime.utcnow(),
        )
        new_row.printing_detail_tags = list(collection.printing_detail_tags)
        collection.quantity = remaining
        db.add(new_row)
        db.flush()
        binder_undo = undo.get("binder") if isinstance(undo.get("binder"), dict) else None
        allocated = int((binder_undo or {}).get("allocated") or 0)
        if binder_undo and allocated > 0 and binder_undo.get("binder_id") is not None:
            binder_id = int(binder_undo["binder_id"])
            old_binder_card = (
                db.query(BinderCard)
                .filter(
                    BinderCard.id == binder_undo.get("binder_card_id"),
                    BinderCard.binder_id == binder_id,
                    BinderCard.collection_item_id == collection.id,
                )
                .with_for_update(of=BinderCard)
                .populate_existing()
                .first()
            )
            if old_binder_card is None:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "sort_answer_filed",
                        "message": "The copy from this scan has already moved in your Card List. Reopen the scan to change its finish.",
                    },
                )
            current_list_quantity = stored_binder_quantity(old_binder_card.required_quantity)
            if current_list_quantity < allocated:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "sort_answer_filed",
                        "message": "The copy from this scan has already moved in your Card List. Reopen the scan to change its finish.",
                    },
                )
            placed = int(
                db.query(func.count(BinderPlacement.id))
                .filter(BinderPlacement.binder_card_id == old_binder_card.id)
                .scalar()
                or 0
            )
            new_list_quantity = current_list_quantity - allocated
            if new_list_quantity < placed:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "sort_answer_filed",
                        "message": "Some of this scan's copies are in binder pockets. Return them to Not placed before changing the finish.",
                    },
                )
            binder = (
                db.query(Binder)
                .filter(Binder.id == binder_id, Binder.user_id == user.id)
                .with_for_update(of=Binder)
                .populate_existing()
                .first()
            )
            scan_added_at = old_binder_card.added_at
            if new_list_quantity <= 0:
                db.delete(old_binder_card)
            else:
                old_binder_card.required_quantity = new_list_quantity
            new_binder_card = BinderCard(
                binder_id=binder_id,
                card_id=collection.card_id,
                collection_item_id=new_row.id,
                required_quantity=allocated,
                added_at=scan_added_at or datetime.datetime.utcnow(),
            )
            db.add(new_binder_card)
            db.flush()
            if binder is not None and (binder.layout_pages is not None or binder.layout_undo is not None):
                binder.layout_undo = None
                binder.layout_revision = int(binder.layout_revision or 0) + 1
                binder.updated_at = datetime.datetime.utcnow()
            undo["binder"] = {
                "binder_id": binder_id,
                "binder_card_id": new_binder_card.id,
                "allocated": allocated,
                "created": True,
                "required_before": 0,
                "required_after": allocated,
                "added_at_before": None,
                "added_at_after": (
                    new_binder_card.added_at.isoformat()
                    if new_binder_card.added_at else None
                ),
                "added_at_changed": False,
                "plan": None,
            }
        recorded["item_id"] = new_row.id
        recorded["card_id"] = new_row.card_id
        recorded["variant"] = new_variant
        recorded["condition"] = new_condition
        recorded["lang"] = new_row.lang
        recorded["purchase_price"] = new_row.purchase_price
        recorded["printing_details"] = sorted(printing_detail_keys(new_row.printing_detail_tags))
        recorded["created"] = True
    outcome["variant"] = new_variant
    outcome["condition"] = new_condition
    outcome["undo"] = undo
    item.review_outcome = outcome
    item.updated_at = datetime.datetime.utcnow()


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
    if existing is not None and existing["status"] == "closed":
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_job_closed", "message": "This sort has been closed."},
        )
    if existing is not None and existing["status"] == "open":
        setup = _job_setup(_view_setup(db, current_user), existing)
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
    if existing is not None and existing["status"] == "stopped":
        state = copy.deepcopy(existing)
        state["status"] = "open"
        state["rev"] = int(existing.get("rev", 0)) + 1
    else:
        state = new_sort_state(rules_from_options(setup))
    job.sort_state = state
    job.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(job)
    return _sort_view(db, current_user, job, state, _job_setup(setup, state))


@router.get("/jobs")
def list_sort_jobs(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Recent scan jobs that have photos, newest first, for /sort's job list."""
    jobs = (
        db.query(ScanJob)
        .filter(ScanJob.user_id == current_user.id)
        .order_by(ScanJob.created_at.desc(), ScanJob.id.desc())
        .limit(30)
        .all()
    )
    rows = []
    for job in jobs:
        items = db.query(ScanJobItem).filter(ScanJobItem.job_id == job.id).all()
        if not items:
            continue
        state = normalize_sort_state(job.sort_state)
        unresolved = sum(1 for item in items if not item.resolved)
        if state is not None and state["status"] == "closed" and unresolved == 0:
            continue
        if unresolved == 0 and not (state is not None and state["status"] in {"open", "stopped"}):
            continue
        rows.append({
            "id": job.id,
            "created_at": job.created_at.isoformat() if job.created_at else None,
            "status": job.status,
            "total": len(items),
            "unresolved": unresolved,
            "reviewed_at": job.reviewed_at.isoformat() if job.reviewed_at else None,
            "sort_status": state["status"] if state is not None else None,
        })
    return {"jobs": rows[:20]}


@router.get("/jobs/{job_id}")
def get_sort_job(
    job_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    job = _own_job(db, job_id, current_user)
    state = _sort_job_state(job)
    setup = _job_setup(_view_setup(db, current_user), state)
    return _sort_view(db, current_user, job, state, setup)


@router.post("/jobs/{job_id}/close")
def close_sort_job(
    job_id: int,
    data: SortCloseRequest | None = None,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    job = _own_job(db, job_id, current_user, for_update=True)
    state = _sort_job_state(job)
    setup = _job_setup(_view_setup(db, current_user), state)
    wanted = "stopped" if data is not None and data.stopped else "closed"
    if state["status"] == "closed" or state["status"] == wanted:
        return _sort_view(db, current_user, job, state, setup)
    updated = copy.deepcopy(state)
    updated["status"] = wanted
    updated["rev"] = int(state.get("rev", 0)) + 1
    job.sort_state = updated
    job.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(job)
    return _sort_view(db, current_user, job, updated, setup)


@router.put("/jobs/{job_id}/choices")
def put_sort_choices(
    job_id: int,
    body: SortChoicesUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    with db.no_autoflush:
        lock_user_card_allocations(db, current_user.id)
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
    if isinstance(state.get("plan"), dict):
        changes = body.choices or {}
        stage = changes.get("_stage")
        if stage is not None and stage not in CHOICE_STAGES:
            raise HTTPException(status_code=422, detail="Unknown sort stage.")
        non_stage = {
            str(key): value for key, value in changes.items()
            if str(key) != "_stage"
        }
        setup = _job_setup(require_valid_sort_setup(db, current_user.id), state)
        if not non_stage:
            updated = merge_choices(state, changes)
            job.sort_state = updated
            job.updated_at = datetime.datetime.utcnow()
            db.commit()
            db.refresh(job)
            return _sort_view(db, current_user, job, updated, setup)

        _validate_sort_choices(db, current_user, job, setup, state, changes)
        plan = state["plan"]
        ticks = state.get("ticks") if isinstance(state.get("ticks"), dict) else {}
        ticked_ids = {str(key) for key in ticks}
        ticked_tasks = [
            task for task in (plan.get("tasks") or [])
            if isinstance(task, dict) and str(task.get("id")) in ticked_ids
        ]
        protected_items = {
            int(task["item_id"]) for task in ticked_tasks
            if task.get("item_id") is not None
        }
        protected_units = {
            str(task.get("unit_key")) for task in ticked_tasks if task.get("unit_key")
        }
        old_view = _sort_view(db, current_user, job, state, setup)
        protected_any = set(protected_items)
        for record in (old_view.get("verdicts") or {}).values():
            if not isinstance(record, dict):
                continue
            if record.get("unit_key") and str(record.get("unit_key")) in protected_units:
                if record.get("item_id") is not None:
                    protected_any.add(int(record["item_id"]))

        updated = merge_choices(state, changes)
        old_choices = state.get("choices") if isinstance(state.get("choices"), dict) else {}
        new_choices = updated.get("choices") if isinstance(updated.get("choices"), dict) else {}
        changed_ids = []
        for key in non_stage:
            if not str(key).isdigit():
                continue
            if old_choices.get(str(key)) != new_choices.get(str(key)):
                changed_ids.append(int(key))

        for item_id in changed_ids:
            if item_id in protected_items:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "sort_answer_ticked",
                        "message": "This card is already ticked. Untick it before changing its answer.",
                    },
                )
            old_record = (old_view.get("verdicts") or {}).get(str(item_id))
            if isinstance(old_record, dict) and old_record.get("unit_key") \
                    and str(old_record["unit_key"]) in protected_units:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "sort_answer_ticked",
                        "message": "Another card in this family is already ticked. Untick it before changing this answer.",
                    },
                )

        try:
            live_state = copy.deepcopy(updated)
            live_state.pop("frozen_view", None)
            live_view = _sort_view(db, current_user, job, live_state, setup)
            if _clear_conflicting_duplicate_winners(
                updated["choices"], non_stage, changed_ids, live_view,
            ):
                live_state = copy.deepcopy(updated)
                live_state.pop("frozen_view", None)
                live_view = _sort_view(db, current_user, job, live_state, setup)
            if updated.get("choices") != live_view.get("choices"):
                updated["choices"] = copy.deepcopy(live_view.get("choices") or {})
            for item_id in changed_ids:
                new_record = (live_view.get("verdicts") or {}).get(str(item_id))
                if isinstance(new_record, dict) and new_record.get("unit_key") \
                        and str(new_record["unit_key"]) in protected_units:
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "sort_answer_ticked",
                            "message": "Another card in this family is already ticked. Untick it before changing this answer.",
                        },
                    )
                for view in (old_view, live_view):
                    for question in view.get("questions") or []:
                        if not isinstance(question, dict) or question.get("type") != "duplicate":
                            continue
                        ids = set()
                        if question.get("item_id") is not None:
                            ids.add(int(question["item_id"]))
                        for value in question.get("item_ids") or []:
                            try:
                                ids.add(int(value))
                            except (TypeError, ValueError):
                                pass
                        for option in question.get("options") or []:
                            if isinstance(option, dict) and option.get("item_id") is not None:
                                try:
                                    ids.add(int(option["item_id"]))
                                except (TypeError, ValueError):
                                    pass
                        if item_id in ids and any(protected in ids for protected in protected_any):
                            raise HTTPException(
                                status_code=409,
                                detail={
                                    "code": "sort_answer_blocked",
                                    "message": "A ticked card shares this duplicate choice. Untick it before changing this answer.",
                                },
                            )

            marks = spare_markings(live_view, setup, require_answers=False)
            if marks:
                mark_spare_pages(db, current_user, marks, setup)
                db.flush()
            new_plan = rebuild_plan_after_answers(
                db, current_user, setup, live_view, plan, ticks, changed_ids,
                extra_page_marks=marks,
            )
            updated["plan"] = new_plan
            fresh_state = copy.deepcopy(updated)
            fresh_state.pop("frozen_view", None)
            fresh = _sort_view(db, current_user, job, fresh_state, setup)
            fresh_verdicts = copy.deepcopy(fresh.get("verdicts") or {})
            _apply_plan_destinations(fresh_verdicts, new_plan)
            fresh_questions = fresh.get("questions") or []

            changed_items = {}
            if changed_ids:
                rows = (
                    db.query(ScanJobItem)
                    .filter(
                        ScanJobItem.job_id == job.id,
                        ScanJobItem.id.in_(changed_ids),
                    )
                    .with_for_update(of=ScanJobItem)
                    .populate_existing()
                    .all()
                )
                changed_items = {int(row.id): row for row in rows}
            tasks_by_item = {}
            for task in new_plan.get("tasks") or []:
                if not isinstance(task, dict) or task.get("item_id") is None:
                    continue
                try:
                    tasks_by_item.setdefault(int(task["item_id"]), []).append(task)
                except (TypeError, ValueError):
                    continue
            for item_id in changed_ids:
                item_row = changed_items.get(item_id)
                if item_row is not None:
                    outcome = item_row.review_outcome if isinstance(item_row.review_outcome, dict) else {}
                    if outcome.get("result") == "dismissed":
                        continue
                record = fresh_verdicts.get(str(item_id))
                if record is not None and (_record_is_staying(record) or tasks_by_item.get(item_id)):
                    continue
                question_ids = []
                question_types = []
                for question in fresh_questions:
                    if isinstance(question, dict) and item_id in _question_item_ids(question):
                        if question.get("id") is not None:
                            question_ids.append(str(question["id"]))
                        if question.get("type"):
                            question_types.append(str(question["type"]))
                if isinstance(record, dict) and record.get("question_id"):
                    if str(record["question_id"]) not in question_ids:
                        question_ids.append(str(record["question_id"]))
                db.rollback()
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": "sort_answer_needs_question",
                        "message": "That change needs another answer first, so nothing was changed. Change this answer before making the list, or answer the new question in Your answers.",
                        "item_id": item_id,
                        "question_ids": question_ids,
                        "question_types": sorted(set(question_types)),
                    },
                )

            for item_id in changed_ids:
                item_row = changed_items.get(item_id)
                if item_row is None:
                    continue
                old_record = (old_view.get("verdicts") or {}).get(str(item_id))
                new_record = fresh_verdicts.get(str(item_id))
                _update_filed_copy_for_answer_change(
                    db, current_user, item_row, old_record, new_record,
                )

            updated["frozen_view"] = {
                "verdicts": fresh_verdicts,
                "questions": copy.deepcopy([
                    question for question in fresh_questions
                    if isinstance(question, dict) and question.get("type") != "spare"
                ]),
                "places": copy.deepcopy(fresh.get("places") or {}),
            }
            updated["rev"] = int(state.get("rev", 0)) + 1
            job.sort_state = updated
            job.updated_at = datetime.datetime.utcnow()
            db.commit()
            db.refresh(job)
            return _sort_view(db, current_user, job, updated, setup)
        except HTTPException:
            db.rollback()
            raise
        except Exception:
            db.rollback()
            raise
    setup = _job_setup(require_valid_sort_setup(db, current_user.id), state)
    _validate_sort_choices(db, current_user, job, setup, state, body.choices)
    updated = merge_choices(state, body.choices)
    changed_ids = [
        int(key) for key in (body.choices or {})
        if str(key).isdigit()
    ]
    filed_rows = {}
    if changed_ids:
        rows = (
            db.query(ScanJobItem)
            .filter(
                ScanJobItem.job_id == job.id,
                ScanJobItem.id.in_(changed_ids),
            )
            .with_for_update(of=ScanJobItem)
            .populate_existing()
            .all()
        )
        for row in rows:
            outcome = row.review_outcome if isinstance(row.review_outcome, dict) else {}
            if row.resolved and outcome.get("result") == "added":
                filed_rows[int(row.id)] = row
    old_view = (
        _sort_view(db, current_user, job, state, setup) if filed_rows else None
    )
    try:
        live_view = _sort_view(db, current_user, job, updated, setup)
        if _clear_conflicting_duplicate_winners(
            updated["choices"], body.choices or {}, changed_ids, live_view,
        ):
            live_view = _sort_view(db, current_user, job, updated, setup)
        if updated.get("choices") != live_view.get("choices"):
            updated["choices"] = copy.deepcopy(live_view.get("choices") or {})
        if filed_rows:
            for item_id, row in filed_rows.items():
                old_record = (old_view.get("verdicts") or {}).get(str(item_id))
                new_record = (live_view.get("verdicts") or {}).get(str(item_id))
                _update_filed_copy_for_answer_change(
                    db, current_user, row, old_record, new_record,
                )
    except Exception:
        db.rollback()
        raise
    job.sort_state = updated
    job.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(job)
    return _sort_view(db, current_user, job, updated, setup)

@router.post("/jobs/{job_id}/ticks")
def tick_sort_job(
    job_id: int,
    body: SortTickUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    with db.no_autoflush:
        lock_user_card_allocations(db, current_user.id)
    job = _own_job(db, job_id, current_user, for_update=True)
    state = _sort_job_state(job)
    if state["status"] != "open":
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_job_closed", "message": "This sort has been finished."},
        )
    if body.rev != state["rev"]:
        raise HTTPException(
            status_code=409,
            detail={"code": "stale_rev", "rev": state["rev"], "message": "The sort changed. Refresh and try again."},
        )
    setup = _job_setup(require_valid_sort_setup(db, current_user.id), state)
    plan = state.get("plan")
    if not isinstance(plan, dict) or not isinstance(plan.get("tasks"), list):
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_plan_missing", "message": "Make the plan before moving cards."},
        )
    task = next(
        (entry for entry in plan["tasks"] if str(entry.get("id")) == str(body.task_id)),
        None,
    )
    if task is None:
        raise HTTPException(
            status_code=404,
            detail={"code": "sort_task_missing", "message": "That task is not in this sort."},
        )
    try:
        updated, changed = apply_tick(
            db, current_user.id, job.id, state, setup, task, body.on,
        )
        if changed:
            updated["rev"] = int(state.get("rev", 0)) + 1
            job.sort_state = updated
            job.updated_at = datetime.datetime.utcnow()
            db.commit()
            db.refresh(job)
        else:
            db.rollback()
        return _sort_view(db, current_user, job, updated if changed else state, setup)
    except SortMoveError as error:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail={"code": error.code, "message": error.message},
        ) from error
    except Exception:
        db.rollback()
        raise


@router.post("/jobs/{job_id}/ticks/bulk")
def bulk_tick_sort_job(
    job_id: int,
    body: SortTicksUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Tick or untick several tasks in one transaction; all succeed or none do."""
    with db.no_autoflush:
        lock_user_card_allocations(db, current_user.id)
    job = _own_job(db, job_id, current_user, for_update=True)
    state = _sort_job_state(job)
    if state["status"] != "open":
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_job_closed", "message": "This sort has been finished."},
        )
    if body.rev != state["rev"]:
        raise HTTPException(
            status_code=409,
            detail={"code": "stale_rev", "rev": state["rev"], "message": "The sort changed. Refresh and try again."},
        )
    setup = _job_setup(require_valid_sort_setup(db, current_user.id), state)
    plan = state.get("plan")
    if not isinstance(plan, dict) or not isinstance(plan.get("tasks"), list):
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_plan_missing", "message": "Make the plan before moving cards."},
        )
    task_ids = [str(task_id) for task_id in body.task_ids]
    if len(set(task_ids)) != len(task_ids):
        raise HTTPException(
            status_code=422,
            detail={"code": "sort_task_duplicate", "message": "A task is listed more than once."},
        )
    tasks_by_id = {
        str(task.get("id")): task
        for task in plan["tasks"] if isinstance(task, dict)
    }
    missing = [task_id for task_id in task_ids if task_id not in tasks_by_id]
    if missing:
        raise HTTPException(
            status_code=404,
            detail={
                "code": "sort_task_missing",
                "message": "That task is not in this sort.",
                "task_ids": missing,
            },
        )
    try:
        updated = copy.deepcopy(state)
        changed_any = False
        for task_id in task_ids:
            try:
                updated, changed = apply_tick(
                    db, current_user.id, job.id, updated, setup,
                    tasks_by_id[task_id], body.on,
                )
            except SortMoveError as error:
                db.rollback()
                raise HTTPException(
                    status_code=409,
                    detail={
                        "code": error.code,
                        "message": error.message,
                        "task_id": task_id,
                    },
                ) from error
            changed_any = changed_any or changed
        if changed_any:
            updated["rev"] = int(state.get("rev", 0)) + 1
            job.sort_state = updated
            job.updated_at = datetime.datetime.utcnow()
            db.commit()
            db.refresh(job)
        else:
            db.rollback()
        return _sort_view(
            db, current_user, job, updated if changed_any else state, setup,
        )
    except HTTPException:
        raise
    except Exception:
        db.rollback()
        raise


@router.post("/jobs/{job_id}/plan")
def plan_sort_job(
    job_id: int,
    data: SortPlanRequest | None = None,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    with db.no_autoflush:
        lock_user_card_allocations(db, current_user.id)
    job = _own_job(db, job_id, current_user, for_update=True)
    state = _sort_job_state(job)
    if state["status"] != "open":
        raise HTTPException(
            status_code=409,
            detail={"code": "sort_job_closed", "message": "This sort has been closed."},
        )
    setup = _job_setup(require_valid_sort_setup(db, current_user.id), state)
    unit_key = data.unit_key if data is not None else None

    if unit_key is not None:
        if not isinstance(state.get("plan"), dict):
            raise HTTPException(
                status_code=409,
                detail={"code": "sort_plan_missing", "message": "Make the plan before finding another place."},
            )
        unit_tasks = [
            task for task in state["plan"].get("tasks", [])
            if str(task.get("unit_key")) == str(unit_key)
        ]
        ticked = [
            task for task in unit_tasks
            if str(task.get("id")) in {str(key) for key in (state.get("ticks") or {})}
        ]
        if ticked:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "sort_unit_ticked",
                    "message": "Untick this unit's cards before finding another place.",
                },
            )
        unit_item_ids = {
            int(task["item_id"]) for task in unit_tasks if task.get("item_id") is not None
        }
        if str(unit_key).startswith("swap:"):
            try:
                unit_item_ids.add(int(str(unit_key).split(":", 1)[1]))
            except (TypeError, ValueError):
                pass
        validate_filed_items(db, current_user, job, setup, only_item_ids=unit_item_ids)
        view = _sort_view(db, current_user, job, state, setup)
        new_plan = replan_unit(db, current_user, setup, view, state["plan"], unit_key)
        updated = copy.deepcopy(state)
        if view.get("choices") != updated.get("choices"):
            updated["choices"] = copy.deepcopy(view.get("choices") or {})
        updated["plan"] = new_plan
        live_state = copy.deepcopy(updated)
        live_state.pop("frozen_view", None)
        fresh = _sort_view(db, current_user, job, live_state, setup)
        updated["frozen_view"] = {
            "verdicts": fresh["verdicts"],
            "questions": fresh["questions"],
            "places": fresh["places"],
        }
        updated["rev"] = int(state.get("rev", 0)) + 1
        job.sort_state = updated
        job.updated_at = datetime.datetime.utcnow()
        db.commit()
        db.refresh(job)
        return _sort_view(db, current_user, job, updated, setup)

    if isinstance(state.get("plan"), dict):
        return _sort_view(db, current_user, job, state, setup)

    view = _sort_view(db, current_user, job, state, setup)
    choices = state.get("choices") if isinstance(state.get("choices"), dict) else {}

    def _all_skipped(question):
        ids = _question_item_ids(question)
        if not ids:
            return False
        return all(
            isinstance(choices.get(str(item_id)), dict)
            and choices[str(item_id)].get("skipped") is True
            for item_id in ids
        )

    blocking_questions = [
        question for question in view.get("questions", [])
        if question.get("type") != "spare" and question.get("blocking", True) is not False
        and not _all_skipped(question)
    ]
    if blocking_questions:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "sort_questions_unanswered",
                "message": "Answer the open sort questions before putting cards away.",
                "question_ids": [question.get("id") for question in blocking_questions],
            },
        )
    validate_filed_items(db, current_user, job, setup)
    marks = spare_markings(view, setup)
    if marks:
        mark_spare_pages(db, current_user, marks, setup)
        db.flush()
    plan = build_plan(db, current_user, setup, view)
    updated = copy.deepcopy(state)
    if view.get("choices") != updated.get("choices"):
        updated["choices"] = copy.deepcopy(view.get("choices") or {})
    updated["plan"] = plan
    updated["frozen_view"] = {
        "verdicts": copy.deepcopy(view.get("verdicts") or {}),
        "questions": copy.deepcopy([
            question for question in (view.get("questions") or [])
            if question.get("type") != "spare"
        ]),
        "places": copy.deepcopy(view.get("places") or {}),
    }
    updated["rev"] = int(state.get("rev", 0)) + 1
    job.sort_state = updated
    job.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(job)
    return _sort_view(db, current_user, job, updated, setup)
