"""Authenticated API for persistent background card-scan jobs."""

from __future__ import annotations

import asyncio
import datetime
import json
import logging
import math
import re
from concurrent.futures import ThreadPoolExecutor
from typing import List, Literal

from fastapi import APIRouter, BackgroundTasks, Depends, File, Form, HTTPException, Request, UploadFile
from fastapi.encoders import jsonable_encoder
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from api.auth import get_current_user
from database import get_db
from models import (
    Binder,
    BinderCard,
    BinderPlacement,
    Card,
    CollectionCardPhoto,
    CollectionItem,
    ScanJob,
    ScanJobItem,
    User,
)
from schemas import CollectionItemCreate, CollectionItemResponse
from services.binder_allocations import (
    collection_binder_allocation_counts,
    collection_item_allocated_quantity,
    lock_user_card_allocations,
    stored_binder_quantity,
)
from services.printing_detail_tags import printing_detail_keys
from services.idempotency import (
    SCOPE_SCAN_ENQUEUE,
    begin_idempotent,
    check_expected_user,
    digest_uploads,
    fingerprint_json,
    has_idempotency_key,
    replay_response,
)
from services.scan_candidate_images import candidate_prewarm_scope, fetch_and_cache_candidate_image
from services.scan_queue import (
    MAX_CONCURRENT_SCAN_PROCESSING,
    _refresh_job_status,
    drain_scan_queue,
    job_progress,
    resolve_scan_item,
    retry_scan_item,
    sync_job_reviewed,
)
from services.scan_corpus import archive_item, archive_items
from services.scan_storage import (
    SCAN_RETENTION_DAYS,
    ScanUploadError,
    append_scan_items,
    create_scan_job,
    delete_scan_image,
    delete_job_directory,
    resolve_scan_path,
)

router = APIRouter()
logger = logging.getLogger(__name__)

# Request-triggered queue drains run on their own threads and event loops, like
# the scheduler's every-minute drain. Recognition does synchronous database
# and CPU work between its awaits (candidate search, ranking, cache writes);
# on the request loop each scan stalled every other request while it ran.
# The processing bound is process-wide (scan_queue's semaphore), so the two
# loops still share it.
_drain_executor = ThreadPoolExecutor(
    max_workers=MAX_CONCURRENT_SCAN_PROCESSING, thread_name_prefix="scan-drain"
)


def _run_drain(drain, max_items: int) -> None:
    async def run():
        async with candidate_prewarm_scope():
            await drain(max_items=max_items)

    try:
        asyncio.run(run())
    except Exception:
        logger.exception("Scan queue processing failed")


def _kick_drain(max_items: int) -> None:
    """Start draining off the request loop; returns at once."""
    # Resolved now, on the request's thread, so a test's patch applies.
    _drain_executor.submit(_run_drain, drain_scan_queue, max_items)

# Card List types that hold exact owned copies and can be fed by a scan.
ALLOCATABLE_SCAN_BINDER_TYPES = frozenset({"collection", "physical_deck"})

# The client's per-photo crop geometry contract. A version/space mismatch is
# not something the collector can act on, so that photo simply abstains.
#
# ``v`` is the schema version and stays 1 for the optional ``attemptId`` field:
# it is additive (absent from an older client's payload, dropped from an older
# server that does not know it) and changes nothing a reader of v1 must
# interpret. The field is the capture attempt the crop came from, and it is the
# only key that pairs this stored item with its witness frame
# (``api/live_scan_witness.py``); without it a later corpus can verify the crop
# but not which physical card it was cut from.
CAPTURE_GEOMETRY_VERSION = 1
CAPTURE_GEOMETRY_SPACE = "crop-normalized"
CAPTURE_GEOMETRY_SOURCES = frozenset({"same-frame-model", "same-frame-track"})
# Same shape the witness store accepts: it becomes part of a filename prefix.
CAPTURE_ATTEMPT_ID_PATTERN = re.compile(r"\A[A-Za-z0-9][A-Za-z0-9._:-]{0,63}\Z")
# Geometry describes the encoded upload, so its dimensions are bounded by what
# the scanner would accept rather than by the resized stored image.
MAX_CAPTURE_GEOMETRY_EDGE = 100_000


DISMISS_REASONS = ("bad_photo", "duplicate", "not_wanted", "already_own", "other")

# Review groups a resolved capture can be filed under (utils/scanGroups.js on
# the client). The client tells the server which one the collector saw, because
# set-aside rules and prices live there; the server infers it when absent.
REVIEW_GROUPS = ("autoApproved", "setAside", "owned", "needsReview", "failed")


class ResolveScanItemRequest(BaseModel):
    card_id: str | None = None
    # Why a scan was dismissed, asked only with Debug Mode on; kept in the scan
    # corpus label (services/scan_corpus.py), nowhere else.
    dismiss_reason: Literal[DISMISS_REASONS] | None = None
    review_group: Literal[REVIEW_GROUPS] | None = None


class ResolveAndAddScanItemRequest(CollectionItemCreate):
    confirmed_card_id: str
    # Review's "move to list": file this card into another Card List than the
    # job's destination. Sent only to override; ``null`` means collection only.
    binder_id: int | None = None
    review_group: Literal[REVIEW_GROUPS] | None = None


class ResolveAndAddScanItemResponse(BaseModel):
    item: dict
    collection_item: CollectionItemResponse
    binder_allocation: dict | None = None


class CreateCustomScanItemRequest(BaseModel):
    """Manual card details for a scan that matched nothing."""

    name: str
    set_id: str
    number: str | None = None
    set_name: str | None = None
    rarity: str | None = None
    image_url: str | None = None
    review_group: Literal[REVIEW_GROUPS] | None = None


class CreateCustomScanItemResponse(BaseModel):
    card: dict
    collection_item: CollectionItemResponse


def _binder_type(binder: Binder) -> str:
    # Legacy rows predate the column default and represent physical Binders.
    return binder.binder_type or "collection"


def _binder_payload(binder: Binder) -> dict:
    return {"id": binder.id, "name": binder.name, "binder_type": _binder_type(binder)}


def _job_payload(db: Session, job: ScanJob) -> dict:
    """Progress payload with the optional destination Card List attached."""
    binder = None
    if job.binder_id is not None:
        binder_row = db.query(Binder).filter(Binder.id == job.binder_id).first()
        if binder_row is not None:
            binder = _binder_payload(binder_row)
    return {**job_progress(db, job), "binder": binder}


def _get_scan_destination(db: Session, user: User, binder_id: int) -> Binder:
    """Validate the optional destination Card List chosen at enqueue time."""
    binder = (
        db.query(Binder)
        .filter(Binder.id == binder_id, Binder.user_id == user.id)
        .first()
    )
    if binder is None:
        raise HTTPException(status_code=404, detail="Card list not found.")
    if _binder_type(binder) not in ALLOCATABLE_SCAN_BINDER_TYPES:
        raise HTTPException(
            status_code=422,
            detail="Scanned cards can only be filed into a Binder or Real Deck.",
        )
    return binder


def _scan_time(item: ScanJobItem) -> datetime.datetime | None:
    """When the card was scanned, in scanning order.

    Scans uploaded together share one timestamp (Live scan sends them in
    pairs), so the scan's position in its session breaks the tie, as
    microseconds: far below the seconds between real captures.
    """
    if item.created_at is None:
        return None
    return item.created_at + datetime.timedelta(microseconds=int(item.position or 0))


def _iso_datetime(value: datetime.datetime | None) -> str | None:
    return value.isoformat() if value is not None else None


def _allocate_scan_item_to_binder(
    db: Session,
    user: User,
    binder_id: int | None,
    collection_item: CollectionItem,
    requested: int,
    scanned_at: datetime.datetime | None = None,
    undo: dict | None = None,
) -> dict | None:
    """Best-effort allocation of the copies just added into the job's list.

    Runs inside the caller's transaction, so the collection add still commits
    when the list was deleted or has no free copies. Capacity is capped by the
    item's remaining unallocated quantity and by the binder-card 1..99 range.

    The entry is dated when the card was scanned, not when it was approved:
    cards are scanned in binder order, often over several sessions, but
    approved out of order (Auto-approved first, the rest after review), and
    the binder's unplaced tray lists entries by this date.

    When ``undo`` is supplied it receives the exact list change under its
    ``binder`` key, for a later reopen to reverse.
    """
    if binder_id is None:
        return None

    binder = (
        db.query(Binder)
        .filter(Binder.id == binder_id, Binder.user_id == user.id)
        .first()
    )
    allocation = {
        "binder_id": binder_id,
        "binder_name": None,
        "requested": requested,
        "allocated": 0,
        "reason": "list_unavailable",
    }
    if binder is None or _binder_type(binder) not in ALLOCATABLE_SCAN_BINDER_TYPES:
        return allocation

    allocation["binder_name"] = binder.name
    already_allocated = collection_item_allocated_quantity(db, user.id, collection_item.id)
    available = max(int(collection_item.quantity or 0) - already_allocated, 0)
    existing = db.query(BinderCard).filter(
        BinderCard.binder_id == binder.id,
        BinderCard.collection_item_id == collection_item.id,
    ).first()
    current_quantity = stored_binder_quantity(existing.required_quantity) if existing else 0
    deck_allocated = sum(
        stored_binder_quantity(row.required_quantity)
        for row in db.query(BinderCard).filter(
            BinderCard.binder_id == binder.id,
            BinderCard.card_id == collection_item.card_id,
            BinderCard.collection_item_id.isnot(None),
        ).all()
    ) if _binder_type(binder) == "physical_deck" else 0
    capacity = 99 - current_quantity
    if _binder_type(binder) == "physical_deck":
        capacity = min(capacity, 99 - deck_allocated)
    allocated = max(min(requested, available, capacity), 0)

    if allocated > 0:
        added_at_before = existing.added_at if existing is not None else None
        if existing is not None:
            existing.required_quantity = current_quantity + allocated
            # An earlier scan of the same card moves the entry to its place.
            if scanned_at and (existing.added_at is None or scanned_at < existing.added_at):
                existing.added_at = scanned_at
            entry = existing
        else:
            entry = BinderCard(
                binder_id=binder.id,
                card_id=collection_item.card_id,
                collection_item_id=collection_item.id,
                required_quantity=allocated,
                added_at=scanned_at or datetime.datetime.utcnow(),
            )
            db.add(entry)
        plan_undo = None
        # A Real Deck keeps its planned requirement in step with the exact
        # copies it now owns, so it never reports unallocated demand.
        if _binder_type(binder) == "physical_deck":
            plan_entry = db.query(BinderCard).filter(
                BinderCard.binder_id == binder.id,
                BinderCard.card_id == collection_item.card_id,
                BinderCard.collection_item_id.is_(None),
            ).first()
            if plan_entry is not None:
                plan_before = stored_binder_quantity(plan_entry.required_quantity)
                plan_after = max(
                    plan_before,
                    min(deck_allocated + allocated, 99),
                )
                plan_entry.required_quantity = plan_after
                if plan_after != plan_before:
                    plan_undo = {
                        "row": plan_entry,
                        "created": False,
                        "before": plan_before,
                        "after": plan_after,
                    }
            else:
                plan_after = min(allocated, 99)
                plan_entry = BinderCard(
                    binder_id=binder.id,
                    card_id=collection_item.card_id,
                    collection_item_id=None,
                    required_quantity=plan_after,
                    added_at=datetime.datetime.utcnow(),
                )
                db.add(plan_entry)
                plan_undo = {
                    "row": plan_entry,
                    "created": True,
                    "before": None,
                    "after": plan_after,
                }
        # Flush so newly created rows carry the ids the undo record names.
        db.flush()
        if undo is not None:
            undo["binder"] = {
                "binder_id": binder.id,
                "binder_card_id": entry.id,
                "allocated": allocated,
                "created": existing is None,
                "required_before": current_quantity,
                "required_after": current_quantity + allocated,
                "added_at_before": _iso_datetime(added_at_before),
                "added_at_after": _iso_datetime(entry.added_at),
                "added_at_changed": added_at_before != entry.added_at,
                "plan": (
                    {
                        "row_id": plan_undo["row"].id,
                        "created": plan_undo["created"],
                        "before": plan_undo["before"],
                        "after": plan_undo["after"],
                    }
                    if plan_undo is not None
                    else None
                ),
            }

    allocation["allocated"] = allocated
    if allocated >= requested:
        allocation["reason"] = None
    elif allocated > 0:
        allocation["reason"] = "partial"
    else:
        allocation["reason"] = "no_unallocated_copies"
    return allocation


def _get_own_job(db: Session, job_id: int, current_user: User) -> ScanJob:
    job = (
        db.query(ScanJob)
        .filter(ScanJob.id == job_id, ScanJob.user_id == current_user.id)
        .first()
    )
    if job is None:
        raise HTTPException(status_code=404, detail="Scan job not found.")
    return job


def _get_own_item(
    db: Session,
    job_id: int,
    item_id: int,
    current_user: User,
    *,
    for_update: bool = False,
) -> ScanJobItem:
    _get_own_job(db, job_id, current_user)
    query = (
        db.query(ScanJobItem)
        .filter(ScanJobItem.id == item_id, ScanJobItem.job_id == job_id)
    )
    if for_update:
        # A caller may have loaded this row for an authorization/integrity
        # precheck before waiting on the lock. Force the database's current
        # values back into SQLAlchemy's identity-map instance after the wait.
        query = query.with_for_update().populate_existing()
    item = query.first()
    if item is None:
        raise HTTPException(status_code=404, detail="Scan item not found.")
    return item


def _review_outcome_result(item: ScanJobItem) -> str | None:
    outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
    if outcome.get("result"):
        return str(outcome["result"])
    if item.resolved:
        return "added" if item.confirmed_card_id else "dismissed"
    return None


def _undo_record(item: ScanJobItem) -> dict | None:
    outcome = item.review_outcome if isinstance(item.review_outcome, dict) else {}
    undo = outcome.get("undo")
    if not isinstance(undo, dict):
        return None
    collection = undo.get("collection")
    return undo if isinstance(collection, dict) else None


def _can_reopen(item: ScanJobItem) -> bool:
    """Whether the reopen endpoint can act on this item right now."""
    if not item.resolved:
        return False
    if _review_outcome_result(item) == "added":
        return _undo_record(item) is not None
    return True


def _public_review_outcome(outcome) -> dict | None:
    """The stored outcome without the server-internal undo record."""
    if not isinstance(outcome, dict):
        return outcome
    return {key: value for key, value in outcome.items() if key != "undo"}


def _item_payload(item: ScanJobItem) -> dict:
    return {
        "id": item.id,
        "position": item.position,
        "batch_mode": item.batch_mode,
        "status": item.status,
        "resolved": item.resolved,
        "can_reopen": _can_reopen(item),
        "reviewOutcome": _public_review_outcome(item.review_outcome),
        "attempts": item.attempts,
        "transient_failures": item.transient_failures,
        "recognized": item.recognized,
        "matches": item.matches,
        "captureDefaults": item.capture_defaults,
        "no_candidates": item.no_candidates,
        "recovery_hint": item.recovery_hint,
        "error": item.error,
        "has_image": bool(item.image_path),
        "imageStem": item.image_stem,
        "confirmedCardId": item.confirmed_card_id,
        "confirmedAt": (
            item.confirmed_at.isoformat() if item.confirmed_at else None
        ),
        "next_attempt_at": (
            item.next_attempt_at.isoformat() if item.next_attempt_at else None
        ),
        "retry_reason": item.retry_reason,
        "created_at": item.created_at.isoformat() if item.created_at else None,
        "updated_at": item.updated_at.isoformat() if item.updated_at else None,
    }


def _owned_before(db: Session, user_id: int, card_id: str | None) -> bool | None:
    """Whether the collector already held this card, asked *before* adding."""
    if not card_id:
        return None
    return (
        db.query(CollectionItem)
        .filter(CollectionItem.user_id == user_id, CollectionItem.card_id == card_id)
        .first()
    ) is not None


def _review_outcome(
    db: Session,
    item: ScanJobItem,
    *,
    result: str,
    group: str | None = None,
    card_id: str | None = None,
    collection: CollectionItemCreate | None = None,
    owned_before: bool | None = None,
    dismiss_reason: str | None = None,
    undo: dict | None = None,
) -> dict:
    """Freeze what one capture became for the reviewed-scan summary.

    Reasons must survive the review itself: adding a card makes it owned, and
    the next batch changes what is in the queue, so the group and the card are
    recorded now rather than recomputed from the collection later.
    """
    from services import pokemon_api

    matches = [entry for entry in (item.matches or []) if isinstance(entry, dict)]
    chosen = None
    if card_id:
        chosen = next(
            (entry for entry in matches if str(entry.get("id")) == str(card_id)),
            None,
        )
        if chosen is None:
            base_id, _ = pokemon_api.strip_lang_suffix(str(card_id))
            chosen = next(
                (
                    entry
                    for entry in matches
                    if pokemon_api.strip_lang_suffix(
                        str(entry.get("tcg_card_id") or "")
                    )[0]
                    in {str(card_id), str(base_id)}
                ),
                None,
            )
        match = chosen or {}
    else:
        match = matches[0] if matches else {}
    card = db.query(Card).filter(Card.id == card_id).first() if card_id else None
    duplicate_of = (item.capture_defaults or {}).get("duplicateOf")
    if group not in REVIEW_GROUPS:
        agreement = (item.recognized or {}).get("_agreement") or {}
        agreed_card_id = agreement.get("cardId")
        top_match = matches[0] if matches else None
        if duplicate_of:
            group = "setAside"
        elif owned_before:
            group = "owned"
        elif (
            item.status == "done"
            and agreement.get("agrees") is True
            and agreed_card_id is not None
            and top_match is not None
            and str(top_match.get("id")) == str(agreed_card_id)
        ):
            group = "autoApproved"
        elif item.status == "failed" or not matches:
            group = "failed"
        else:
            group = "needsReview"
    outcome = {
        "result": result,
        "group": group,
        "cardId": card.id if card else (match.get("id") or card_id),
        "name": card.name if card else match.get("name"),
        "set": match.get("set") or (card.set_id if card else None),
        "number": card.number if card else match.get("number"),
        "quantity": int(collection.quantity or 1) if collection else 0,
        "condition": collection.condition if collection else None,
        "variant": collection.variant if collection else None,
        "duplicateOf": duplicate_of,
        "ownedBefore": owned_before,
        "dismissReason": dismiss_reason,
    }
    if undo is not None:
        outcome["undo"] = undo
    return outcome


def _confirmed_card_db_id(
    db: Session,
    card_id: str | None,
    matches: list | None,
) -> str | None:
    """Resolve a confirmed candidate id to a stored ``cards.id`` (or None).

    The review API confirms candidates by their TCGdex id, while ``cards.id``
    is the composite ``{tcg_id}_{lang}`` key. The candidate usually carries the
    composite id and language already; verify it exists so the recorded value
    is always a valid foreign key. An unknown candidate is left unrecorded
    rather than guessed, because a wrong ground truth is worse than none.
    """
    if not card_id:
        return None

    def _stored(value: str | None) -> str | None:
        if not value:
            return None
        row = db.query(Card.id).filter(Card.id == value).first()
        return row[0] if row else None

    for match in matches or []:
        if not isinstance(match, dict):
            continue
        if str(match.get("tcg_card_id") or "") != card_id:
            continue
        stored = _stored(str(match.get("id") or ""))
        if stored:
            return stored
        lang = str(match.get("lang") or "").strip()
        if lang:
            stored = _stored(f"{card_id}_{lang}")
            if stored:
                return stored

    stored = _stored(card_id)
    if stored:
        return stored
    rows = (
        db.query(Card.id)
        .filter(Card.tcg_card_id == card_id)
        .order_by(Card.lang.is_(None), Card.id)
        .all()
    )
    return rows[0][0] if rows else None


def _requested_individual_positions(raw: str | None, file_count: int) -> list[int]:
    """Parse and validate the client's "scan this photo on its own" selection."""
    try:
        requested_individual = json.loads(raw or "[]")
        if (
            not isinstance(requested_individual, list)
            or any(type(position) is not int for position in requested_individual)
            or len(set(requested_individual)) != len(requested_individual)
            or any(position < 0 or position >= file_count for position in requested_individual)
        ):
            raise ValueError
    except (TypeError, ValueError, json.JSONDecodeError):
        raise HTTPException(status_code=400, detail="Invalid individual scan selection.")
    return requested_individual


def _requested_rotations(raw: str | None, file_count: int) -> list[int | None]:
    """Parse and validate the client's per-photo clockwise rotation choices."""
    if raw is None or not raw.strip():
        return [None] * file_count
    try:
        requested = json.loads(raw)
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail="Invalid photo rotations.")
    if (
        not isinstance(requested, list)
        or len(requested) != file_count
        or any(
            rotation is not None
            and (type(rotation) is not int or rotation not in (0, 90, 180, 270))
            for rotation in requested
        )
    ):
        raise HTTPException(status_code=422, detail="Invalid photo rotations.")
    return requested


CAPTURE_CONDITIONS = frozenset({"Mint", "NM", "LP", "MP", "HP"})
CAPTURE_DUPLICATE_SOURCES = {"tray", "queue"}
CAPTURE_DUPLICATE_LEVELS = {"exact", "reprint", "species"}
_SET_HINT_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,63}")


def _requested_capture_defaults(raw: str | None, file_count: int) -> list[dict | None] | None:
    """Per-photo finish and condition in force when each card was captured.

    Aligned with the uploads like ``rotations``. Omitted or blank: none (an old
    client, or not Live scan). A malformed envelope rejects the batch; an entry
    that is not an object, or values outside the known conditions and
    collection variants, are dropped for that photo only.
    """
    if raw is None or not raw.strip():
        return None
    from services.collection_variants import CollectionVariant

    try:
        supplied = json.loads(raw)
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail="Invalid capture defaults.")
    if not isinstance(supplied, list) or len(supplied) != file_count:
        raise HTTPException(status_code=422, detail="Invalid capture defaults.")
    variants = {variant.value for variant in CollectionVariant}
    normalised: list[dict | None] = []
    for entry in supplied:
        if not isinstance(entry, dict):
            normalised.append(None)
            continue
        kept = {}
        if entry.get("condition") in CAPTURE_CONDITIONS:
            kept["condition"] = entry["condition"]
        if entry.get("variant") in variants:
            kept["variant"] = entry["variant"]
        # The set the collector said these cards are from (Live scan's set
        # hint): a catalogue set id, used after recognition
        # (services/scan_candidates.apply_set_hint).
        set_id = entry.get("setId")
        if isinstance(set_id, str) and _SET_HINT_PATTERN.fullmatch(set_id):
            kept["setId"] = set_id
        # Live scan captured a card it already had in its tray or the scan
        # queue: review sets it aside as a duplicate at the matched level.
        if entry.get("duplicateOf") in CAPTURE_DUPLICATE_SOURCES:
            kept["duplicateOf"] = entry["duplicateOf"]
            if entry.get("duplicateLevel") in CAPTURE_DUPLICATE_LEVELS:
                kept["duplicateLevel"] = entry["duplicateLevel"]
        normalised.append(kept)
    return normalised


def _is_finite_number(value) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def _capture_geometry_point(raw) -> list[float]:
    if not isinstance(raw, (list, tuple)) or len(raw) != 2:
        raise ValueError("quad point is not a [u, v] pair")
    u, v = raw
    if not (_is_finite_number(u) and _is_finite_number(v)):
        raise ValueError("quad point is not finite")
    if not (0.0 <= u <= 1.0 and 0.0 <= v <= 1.0):
        raise ValueError("quad point is outside 0..1")
    return [float(u), float(v)]


def _normalise_capture_geometry(raw) -> dict | None:
    """Validate one client geometry object, raising ValueError when unusable.

    ``None`` stays ``None`` (the client abstained for this photo). Unknown keys
    are dropped rather than rejected, so a newer client can add metadata
    without invalidating the geometry this server understands. ``attemptId`` is
    the one recognised optional addition: it is carried through to the sidecar
    unchanged so the stored item can be paired with its witness frame.
    """
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("entry is not an object")

    version = raw.get("v")
    if type(version) is not int or version != CAPTURE_GEOMETRY_VERSION:
        raise ValueError("unsupported version")
    if raw.get("space") != CAPTURE_GEOMETRY_SPACE:
        raise ValueError("unsupported coordinate space")
    width = raw.get("width")
    height = raw.get("height")
    if not (type(width) is int and 0 < width <= MAX_CAPTURE_GEOMETRY_EDGE):
        raise ValueError("invalid encoded width")
    if not (type(height) is int and 0 < height <= MAX_CAPTURE_GEOMETRY_EDGE):
        raise ValueError("invalid encoded height")
    quad = raw.get("quad")
    if not isinstance(quad, (list, tuple)) or len(quad) != 4:
        raise ValueError("quad does not have four points")
    points = [_capture_geometry_point(point) for point in quad]
    source = raw.get("source")
    if source not in CAPTURE_GEOMETRY_SOURCES:
        raise ValueError("unsupported source")

    normalised = {
        "v": CAPTURE_GEOMETRY_VERSION,
        "space": CAPTURE_GEOMETRY_SPACE,
        "width": width,
        "height": height,
        "quad": points,
        "source": source,
    }
    # Optional and additive: an older client simply omits it. A malformed value
    # abstains for this photo rather than being dropped silently, because a
    # geometry payload that cannot name its capture would still be stored and
    # later mistaken for one that can.
    attempt_id = raw.get("attemptId")
    if attempt_id is not None:
        if not isinstance(attempt_id, str) or not CAPTURE_ATTEMPT_ID_PATTERN.fullmatch(
            attempt_id.strip()
        ):
            raise ValueError("invalid attemptId")
        normalised["attemptId"] = attempt_id.strip()
    for key in ("modelScore", "agreement", "frameEdgeMargin"):
        value = raw.get(key)
        if value is None:
            continue
        if not _is_finite_number(value) or value < 0:
            raise ValueError(f"invalid {key}")
        normalised[key] = value
    model_age = raw.get("modelAgeMs")
    if model_age is not None:
        if type(model_age) is not int or model_age < 0:
            raise ValueError("invalid modelAgeMs")
        normalised["modelAgeMs"] = model_age
    quad_aspect = raw.get("quadAspect")
    if quad_aspect is not None:
        if not _is_finite_number(quad_aspect) or quad_aspect <= 0:
            raise ValueError("invalid quadAspect")
        normalised["quadAspect"] = quad_aspect
    for key in ("pendingReanchor", "paddingClipped"):
        value = raw.get(key)
        if value is None:
            continue
        if not isinstance(value, bool):
            raise ValueError(f"invalid {key}")
        normalised[key] = value
    # Optional corpus context (2026-12-03). Each block is checked on its own and
    # simply left out when malformed: it describes the capture, it never decides
    # whether the geometry above is usable.
    frame = _normalise_capture_frame(raw.get("frame"))
    if frame is not None:
        normalised["frame"] = frame
    context = _normalise_capture_context(raw.get("capture"))
    if context is not None:
        normalised["capture"] = context
    return normalised


def _normalise_capture_frame(raw) -> dict | None:
    """Where the uploaded photo and the card sit in the full camera frame.

    ``width``/``height`` are the frame's native pixels, ``cropRect`` the
    uploaded photo's rectangle in them, and ``quad`` the card's corners
    normalised to the frame. With these, the full-frame snapshot shows which
    card was captured even when several are in view.
    """
    if not isinstance(raw, dict):
        return None
    try:
        width, height = raw.get("width"), raw.get("height")
        if not (type(width) is int and 0 < width <= MAX_CAPTURE_GEOMETRY_EDGE):
            return None
        if not (type(height) is int and 0 < height <= MAX_CAPTURE_GEOMETRY_EDGE):
            return None
        rect = raw.get("cropRect")
        if not isinstance(rect, dict):
            return None
        crop = {}
        for key in ("x", "y", "width", "height"):
            value = rect.get(key)
            if type(value) is not int or value < 0 or value > MAX_CAPTURE_GEOMETRY_EDGE:
                return None
            crop[key] = value
        quad = raw.get("quad")
        if not isinstance(quad, (list, tuple)) or len(quad) != 4:
            return None
        points = [_capture_geometry_point(point) for point in quad]
    except ValueError:
        return None
    return {"width": width, "height": height, "cropRect": crop, "quad": points}


_CAPTURE_TEXT_LIMITS = {
    "trigger": 16, "key": 80, "name": 120, "set": 120, "number": 32, "lang": 8,
    "mode": 8, "finish": 32, "condition": 16, "facing": 16,
    "owned": 16, "setAside": 32, "card": 64, "source": 16,
}


def _capture_text(value, key: str) -> str | None:
    if not isinstance(value, str):
        return None
    value = value.strip()
    return value if value and len(value) <= _CAPTURE_TEXT_LIMITS.get(key, 64) else None


def _capture_number(value, low: float, high: float):
    return value if _is_finite_number(value) and low <= value <= high else None


def _capture_block(raw, spec: dict) -> dict | None:
    """Only the listed keys, each of its kind and in range; None when nothing is left."""
    if not isinstance(raw, dict):
        return None
    out = {}
    for key, kind in spec.items():
        value = raw.get(key)
        if value is None:
            continue
        if kind == "text":
            value = _capture_text(value, key)
        elif kind == "bool":
            value = value if isinstance(value, bool) else None
        elif kind == "int":
            value = value if type(value) is int and 0 <= value <= MAX_CAPTURE_GEOMETRY_EDGE else None
        else:
            value = _capture_number(value, *kind)
        if value is not None:
            out[key] = value
    return out or None


def _normalise_capture_context(raw) -> dict | None:
    """How a capture was taken, for the labelled corpus: trigger and hold, what
    CollectorVision said at that moment, the Live scan session's choices, the
    device and the browser's detector and identity-rule versions. Small, typed
    and bounded; unknown keys are dropped. Clients send it only with Debug Mode
    on."""
    if not isinstance(raw, dict):
        return None
    context = {}
    trigger = _capture_text(raw.get("trigger"), "trigger")
    if trigger in {"auto", "manual"}:
        context["trigger"] = trigger
    hold = raw.get("holdMs")
    if type(hold) is int and 0 <= hold <= 60_000:
        context["holdMs"] = hold
    identity = _capture_block(raw.get("identity"), {
        "key": "text", "name": "text", "set": "text", "number": "text", "lang": "text",
        "score": (0.0, 1.0), "margin": (-1.0, 1.0), "accepted": "bool",
        # How old that answer was at the shutter: an old one may name the card
        # before this one.
        "ageMs": (0, 600_000),
    })
    if identity:
        context["identity"] = identity
    # The card live identity gave this capture once it was named, which can be
    # after the shutter, and how long after (2026-12-04).
    named = _capture_block(raw.get("named"), {
        "key": "text", "name": "text", "set": "text", "number": "text", "lang": "text",
        "score": (0.0, 1.0), "afterMs": (0, 600_000),
    })
    if named:
        context["named"] = named
    # Which Live scan alerts fired for this capture before it was sent: the
    # own-it level, the set-aside reasons ("value", "artist"), the app card
    # they were worked out for, whether only the tray was marked (quiet), and
    # whose answer it was ("live" or "scanner").
    alerts = _capture_block(raw.get("alerts"), {
        "owned": "text", "setAside": "text", "card": "text", "quiet": "bool", "source": "text",
        "asked": "bool",
    })
    if alerts:
        context["alerts"] = alerts
    session = _capture_block(raw.get("session"), {
        "mode": "text", "lang": "text", "finish": "text", "condition": "text", "listId": "int",
    })
    if session:
        context["session"] = session
    device = _capture_block(raw.get("device"), {
        "phone": "bool", "facing": "text", "cameraWidth": "int", "cameraHeight": "int",
    })
    if device:
        context["device"] = device
    perf = raw.get("perf")
    if isinstance(perf, list):
        flags = [flag for flag in (_capture_text(value, "perf") for value in perf[:8]) if flag]
        if flags:
            context["perf"] = flags
    versions = _capture_block(raw.get("versions"), {"detector": "text", "identityRule": "text"})
    if versions:
        context["versions"] = versions
    return context or None


def _requested_capture_geometry(
    raw: str | None, file_count: int
) -> list[dict | None] | None:
    """Parse the client's per-photo crop geometry, aligned with the uploads.

    ``None`` means the field was omitted or blank, so an old client behaves
    exactly as before (no fingerprint field, no sidecars). A malformed envelope
    rejects the batch because the client is out of step with the photos; a
    single unusable entry only abstains for that photo, since geometry is an
    optimisation and never a reason to fail a scan.
    """
    if raw is None or not raw.strip():
        return None
    try:
        supplied = json.loads(raw)
    except (TypeError, ValueError):
        raise HTTPException(status_code=422, detail="Invalid capture geometry.")
    if not isinstance(supplied, list) or len(supplied) != file_count:
        raise HTTPException(status_code=422, detail="Invalid capture geometry.")
    normalised: list[dict | None] = []
    for position, entry in enumerate(supplied):
        try:
            normalised.append(_normalise_capture_geometry(entry))
        except (TypeError, ValueError) as exc:
            logger.info(
                "scan capture geometry ignored position=%s reason=%s",
                position,
                exc,
            )
            normalised.append(None)
    return normalised


_CAPTURE_ID = re.compile(r"[A-Za-z0-9._:-]{8,80}")


def _requested_capture_ids(raw: str | None, file_count: int) -> list[str] | None:
    """The sender's id per photo, or None when the client sent none."""
    if raw is None or not raw.strip():
        return None
    try:
        ids = json.loads(raw)
    except ValueError:
        ids = None
    if (
        not isinstance(ids, list)
        or len(ids) != file_count
        or not all(isinstance(value, str) and _CAPTURE_ID.fullmatch(value) for value in ids)
        or len(set(ids)) != len(ids)
    ):
        raise HTTPException(status_code=422, detail="Invalid capture ids.")
    return ids


def _stored_captures(db: Session, user_id: int, capture_ids: list[str]) -> dict[str, ScanJobItem]:
    rows = db.query(ScanJobItem).filter(
        ScanJobItem.user_id == user_id, ScanJobItem.capture_id.in_(capture_ids),
    )
    return {row.capture_id: row for row in rows}


def _captures_payload(db: Session, user_id: int, job: ScanJob, capture_ids: list[str]) -> dict:
    """The job, and where each sent capture is: one that had already arrived may
    be in an earlier job than the rest."""
    stored = _stored_captures(db, user_id, capture_ids)
    return {
        **_job_payload(db, job),
        "appended": [
            {"id": stored[key].id, "position": stored[key].position, "job_id": stored[key].job_id}
            for key in capture_ids
        ],
    }


def _capture_in_progress() -> HTTPException:
    return HTTPException(status_code=409, detail="These captures are already being sent. Try again shortly.")


@router.post("/recognize/jobs")
async def enqueue_scan_job(
    background_tasks: BackgroundTasks,
    files: List[UploadFile] = File(...),
    individual_positions: str | None = Form(None),
    rotations: str | None = Form(None),
    capture_geometry: str | None = Form(None),
    binder_id: str | None = Form(None),
    capture_defaults: str | None = Form(None),
    capture_ids: str | None = Form(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    request: Request = None,
):
    """Sanitize a batch, persist it, and return without waiting for its provider."""
    from services.scan_providers import (
        SCANNER_CAPABILITY_DEGRADED,
        get_provider,
        require_scanner_capability_mode,
    )

    headers = request.headers if request is not None else None
    check_expected_user(current_user, headers)
    # Validate every per-photo choice before any upload bytes are read or a job
    # row exists, so a rejected request leaves no trace.
    requested_rotations = _requested_rotations(rotations, len(files))
    # Geometry is parsed here too: a rejected request must leave no job row,
    # and a per-photo abstention must not depend on anything read later.
    requested_geometry = _requested_capture_geometry(capture_geometry, len(files))
    requested_defaults = _requested_capture_defaults(capture_defaults, len(files))
    requested_ids = _requested_capture_ids(capture_ids, len(files))
    # The optional destination Card List is parsed up front but validated just
    # below and after the idempotent replay. A queued upload replayed after the
    # list was deleted must still return its original job instead of failing on
    # a destination that no longer exists.
    destination_id: int | None = None
    raw_binder_id = (binder_id or "").strip()
    if raw_binder_id:
        try:
            destination_id = int(raw_binder_id)
        except ValueError:
            raise HTTPException(status_code=422, detail="Invalid card list.")

    idem = None
    if has_idempotency_key(headers):
        # Keyed path: validate the selection, fingerprint the photos, and replay
        # before any provider/credential check so a retry after success never
        # fails because the user removed a key in the meantime.
        requested_individual = _requested_individual_positions(individual_positions, len(files))
        digests = await digest_uploads(files)
        fingerprint_fields = {
            "individual_positions": sorted(requested_individual),
            "files": list(digests),
            "binder_id": destination_id,
        }
        # Old clients send no rotations; leave their fingerprint byte-identical.
        if rotations is not None and rotations.strip():
            fingerprint_fields["rotations"] = requested_rotations
        # Same rule for geometry: only a supplied field changes the identity of
        # an old client's request.
        if capture_geometry is not None and capture_geometry.strip():
            fingerprint_fields["capture_geometry"] = requested_geometry
        if requested_defaults is not None:
            fingerprint_fields["capture_defaults"] = requested_defaults
        idem = begin_idempotent(
            db, current_user, headers,
            scope=SCOPE_SCAN_ENQUEUE,
            # The destination Card List is part of this fork's request
            # identity: a retry must not replay a job created for another list.
            fingerprint=fingerprint_json(
                SCOPE_SCAN_ENQUEUE,
                fingerprint_fields,
            ),
        )
        if idem.replay is not None:
            return replay_response(idem.replay)

    if idem is None:
        requested_individual = _requested_individual_positions(individual_positions, len(files))
    new_ids = None
    if requested_ids is not None:
        # Captures that arrived before their sender heard back are not stored twice.
        stored = _stored_captures(db, current_user.id, requested_ids)
        if len(stored) == len(requested_ids):
            job = _get_own_job(db, stored[requested_ids[0]].job_id, current_user)
            return _captures_payload(db, current_user.id, job, requested_ids)
        keep = [index for index, key in enumerate(requested_ids) if key not in stored]
        files = [files[index] for index in keep]
        requested_rotations = [requested_rotations[index] for index in keep]
        requested_geometry = requested_geometry and [requested_geometry[index] for index in keep]
        requested_defaults = requested_defaults and [requested_defaults[index] for index in keep]
        new_ids = [requested_ids[index] for index in keep]
        requested_individual = [
            position for position, index in enumerate(keep) if index in set(requested_individual)
        ]

    provider = get_provider(db, current_user.id)
    capability_mode = require_scanner_capability_mode(
        db, current_user.id, provider.name, provider.model()
    )
    if provider.requires_credential() and not provider.credential(db, current_user.id):
        raise HTTPException(
            status_code=400,
            detail=provider.missing_credential_message(),
        )

    # A rejected list leaves no trace: nothing has been persisted yet, and no
    # job row exists until create_scan_job runs below.
    if destination_id is not None:
        _get_scan_destination(db, current_user, destination_id)

    # A composite asks the model to read several cards out of one image, which
    # needs the same multi-image capability visual verification does. A model
    # that already failed that probe (or was saved in acknowledged limited
    # mode) cannot do this reliably either, so every photo goes through
    # individually regardless of what the client requested — the client's own
    # UI hides the toggle for the same reason, but the server does not trust
    # that alone.
    individual_set = set(requested_individual)
    batch_modes = [
        len(files) > 1
        and position not in individual_set
        and capability_mode != SCANNER_CAPABILITY_DEGRADED
        for position in range(len(files))
    ]
    before_commit = None
    if idem is not None and idem.active:
        def before_commit(job):
            # Record the same payload the caller returns, including the fork's
            # destination Card List, so a replay is indistinguishable.
            idem.record(db, 200, jsonable_encoder(_job_payload(db, job)))

    try:
        job = await create_scan_job(
            db,
            current_user.id,
            files,
            batch_modes=batch_modes,
            rotations=requested_rotations,
            capture_geometry=requested_geometry,
            capture_defaults=requested_defaults,
            capture_ids=new_ids,
            binder_id=destination_id,
            before_commit=before_commit,
        )
    except ScanUploadError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except IntegrityError:
        # An earlier request with the same captures finished first.
        if requested_ids is None:
            raise
        raise _capture_in_progress()

    background_tasks.add_task(_kick_drain, max_items=len(files))
    if requested_ids is not None:
        return _captures_payload(db, current_user.id, job, requested_ids)
    return _job_payload(db, job)


@router.post("/recognize/jobs/{job_id}/items")
async def append_scan_job_items(
    job_id: int,
    background_tasks: BackgroundTasks,
    files: List[UploadFile] = File(...),
    rotations: str | None = Form(None),
    capture_geometry: str | None = Form(None),
    capture_defaults: str | None = Form(None),
    capture_ids: str | None = Form(None),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
    request: Request = None,
):
    """Add captures to one of the caller's jobs: a Live scan sitting appends each
    capture as it is taken, so recognition runs while the collector scans. Each
    is recognised alone. Returns the job and the new items' ids and positions."""
    from services.scan_providers import get_provider, require_scanner_capability_mode

    headers = request.headers if request is not None else None
    check_expected_user(current_user, headers)
    requested_rotations = _requested_rotations(rotations, len(files))
    requested_geometry = _requested_capture_geometry(capture_geometry, len(files))
    requested_defaults = _requested_capture_defaults(capture_defaults, len(files))
    requested_ids = _requested_capture_ids(capture_ids, len(files))
    job = _get_own_job(db, job_id, current_user)
    sort_state = job.sort_state if isinstance(job.sort_state, dict) else None
    if sort_state is not None and (
        isinstance(sort_state.get("plan"), dict)
        or sort_state.get("status") == "closed"
    ):
        raise HTTPException(
            status_code=409,
            detail={
                "code": "sort_plan_frozen",
                "message": "This scan's sort list is already made. Finish or stop the sort before adding photos.",
            },
        )
    new_ids = None
    if requested_ids is not None:
        # Before the expiry and size checks: a capture that already arrived is
        # not a new one, however late its sender asks again.
        stored = _stored_captures(db, current_user.id, requested_ids)
        if len(stored) == len(requested_ids):
            return _captures_payload(db, current_user.id, job, requested_ids)
        keep = [index for index, key in enumerate(requested_ids) if key not in stored]
        files = [files[index] for index in keep]
        requested_rotations = [requested_rotations[index] for index in keep]
        requested_geometry = requested_geometry and [requested_geometry[index] for index in keep]
        requested_defaults = requested_defaults and [requested_defaults[index] for index in keep]
        new_ids = [requested_ids[index] for index in keep]
    if (
        job.reviewed_at is None
        and job.expires_at is not None
        and job.expires_at <= datetime.datetime.utcnow()
    ):
        raise HTTPException(status_code=409, detail="This scan session has expired.")
    provider = get_provider(db, current_user.id)
    require_scanner_capability_mode(db, current_user.id, provider.name, provider.model())
    if provider.requires_credential() and not provider.credential(db, current_user.id):
        raise HTTPException(status_code=400, detail=provider.missing_credential_message())
    try:
        created = await append_scan_items(
            db,
            current_user.id,
            job,
            files,
            rotations=requested_rotations,
            capture_geometry=requested_geometry,
            capture_defaults=requested_defaults,
            capture_ids=new_ids,
        )
    except ScanUploadError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except IntegrityError:
        # An earlier request with the same captures finished first.
        if requested_ids is None:
            raise
        raise _capture_in_progress()
    background_tasks.add_task(_kick_drain, max_items=len(files))
    db.refresh(job)
    if requested_ids is not None:
        return _captures_payload(db, current_user.id, job, requested_ids)
    return {
        **_job_payload(db, job),
        "appended": [{"id": item.id, "position": item.position} for item in created],
    }


@router.get("/recognize/jobs")
def list_scan_jobs(
    reviewed: bool = False,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Return the user's scan inbox, or their reviewed scans on request."""
    if reviewed:
        jobs = (
            db.query(ScanJob)
            .filter(ScanJob.user_id == current_user.id, ScanJob.reviewed_at.is_not(None))
            .order_by(ScanJob.reviewed_at.desc())
            .limit(50)
            .all()
        )
        return {"jobs": [_job_payload(db, job) for job in jobs]}
    jobs = (
        db.query(ScanJob)
        .filter(
            ScanJob.user_id == current_user.id,
            ScanJob.items.any(ScanJobItem.resolved.is_(False)),
        )
        .order_by(ScanJob.created_at.desc())
        .limit(50)
        .all()
    )
    return {"jobs": [_job_payload(db, job) for job in jobs]}


@router.get("/recognize/jobs/{job_id}")
def get_scan_job(
    job_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Poll progress and read every item for review, resolved ones included.

    Resolved items are kept (not filtered out) so the review page can render
    them as a collapsed, already-handled row instead of them simply vanishing
    once the list refetches — the point of collapsing rather than removing is
    that a reviewer working through a long batch can still see what they just
    confirmed. `GET /recognize/jobs` is the separate "still needs attention"
    inbox listing and keeps filtering resolved items out of *that* count.
    """
    job = _get_own_job(db, job_id, current_user)
    items = (
        db.query(ScanJobItem)
        .filter(ScanJobItem.job_id == job.id)
        .order_by(ScanJobItem.position.asc())
        .all()
    )
    return {
        **_job_payload(db, job),
        "items": [_item_payload(item) for item in items],
    }


@router.get("/recognize/jobs/{job_id}/items/{item_id}/image")
def get_scan_job_item_image(
    job_id: int,
    item_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    item = _get_own_item(db, job_id, item_id, current_user)
    if not item.image_path:
        raise HTTPException(status_code=404, detail="Scan photo not found.")
    try:
        path = resolve_scan_path(item.image_path)
    except ScanUploadError:
        raise HTTPException(status_code=404, detail="Scan photo not found.")
    if not path.is_file():
        raise HTTPException(status_code=404, detail="Scan photo not found.")
    # The file streams to the phone after this returns; no connection is held
    # through the transfer (the session would otherwise close only after it).
    db.close()
    return FileResponse(path, media_type="image/jpeg", filename="scan.jpg")


@router.get("/recognize/jobs/{job_id}/items/{item_id}/candidates/{index}/image")
async def get_scan_candidate_image(
    job_id: int,
    item_id: int,
    index: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """A candidate's full-resolution scan, served from our own cache.

    Reviewing means comparing the photo against a candidate at full size, and
    proxying straight to the TCGdex asset CDN on every expand is slow enough
    to read as broken. `services.scan_candidate_images` pre-warms the top
    candidates during recognition, so this is usually a local cache read; a
    miss falls back to fetching (and caching) here.

    The URL is looked up from the item's own stored `matches`, never accepted
    from the caller — taking a client-supplied URL here would make this an
    open image-fetch proxy.
    """
    item = _get_own_item(db, job_id, item_id, current_user)
    matches = item.matches or []
    if not 0 <= index < len(matches):
        raise HTTPException(status_code=404, detail="Candidate image not found.")

    match = matches[index] if isinstance(matches[index], dict) else {}
    url = match.get("image_hd") or match.get("image")
    if not url:
        raise HTTPException(status_code=404, detail="Candidate image not found.")

    result = await fetch_and_cache_candidate_image(db, url)
    # Not needed while the image is sent.
    db.close()
    if result is None:
        raise HTTPException(status_code=502, detail="Could not load the candidate image.")
    data, content_type = result
    return Response(
        content=data,
        media_type=content_type,
        headers={"Cache-Control": "private, max-age=86400"},
    )


@router.post("/recognize/jobs/{job_id}/items/{item_id}/resolve")
def resolve_scan_job_item(
    job_id: int,
    item_id: int,
    data: ResolveScanItemRequest | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    item = _get_own_item(db, job_id, item_id, current_user, for_update=True)
    if item.resolved:
        raise HTTPException(status_code=409, detail="This scan has already been handled.")
    if item.status not in {"done", "failed"}:
        raise HTTPException(status_code=409, detail="This scan is still being processed.")
    card_id = str((data.card_id if data else "") or "").strip() or None
    confirmed_card_id = None
    if card_id:
        allowed_ids = {
            str(match.get("tcg_card_id") or "")
            for match in (item.matches or [])
            if isinstance(match, dict)
        }
        if card_id not in allowed_ids:
            raise HTTPException(status_code=422, detail="Confirmed card is not a scan candidate.")
        from services.scan_trace import record_ground_truth

        confirmed_card_id = _confirmed_card_db_id(db, card_id, item.matches)
        record_ground_truth(current_user.id, job_id, item_id, card_id)
    dismiss_reason = data.dismiss_reason if data and not confirmed_card_id else None
    review = _review_outcome(
        db,
        item,
        result="dismissed",
        group=data.review_group if data else None,
        card_id=confirmed_card_id,
        owned_before=_owned_before(db, current_user.id, confirmed_card_id),
        dismiss_reason=dismiss_reason,
    )
    return _item_payload(resolve_scan_item(db, item, confirmed_card_id, dismiss_reason=dismiss_reason, review=review))


@router.post(
    "/recognize/jobs/{job_id}/items/{item_id}/resolve-and-add",
    response_model=ResolveAndAddScanItemResponse,
)
def resolve_and_add_scan_job_item(
    job_id: int,
    item_id: int,
    data: ResolveAndAddScanItemRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Atomically add a reviewed card and mark its scan handled.

    Locking the scan row makes retries and concurrent tabs idempotent: only
    the first request can increment the collection quantity.
    """
    from api.collection import (
        _annotate_collection_item,
        _collection_item_language,
        _upsert_collection_item,
        ensure_card_exists,
    )
    from services import pokemon_api
    from services.scan_trace import record_ground_truth

    collection_data = CollectionItemCreate(**data.model_dump(exclude={"confirmed_card_id", "binder_id", "review_group"}))
    destination_override = "binder_id" in data.model_fields_set
    if destination_override and data.binder_id is not None:
        _get_scan_destination(db, current_user, int(data.binder_id))
    confirmed_card_id = str(data.confirmed_card_id or "").strip()
    submitted_tcg_card_id, _ = pokemon_api.strip_lang_suffix(collection_data.card_id)

    def validate_review(row: ScanJobItem) -> None:
        if row.resolved:
            raise HTTPException(status_code=409, detail="This scan has already been handled.")
        if row.status not in {"done", "failed"}:
            raise HTTPException(status_code=409, detail="This scan is still being processed.")
        allowed_ids = {
            str(match.get("tcg_card_id") or "")
            for match in (row.matches or [])
            if isinstance(match, dict)
        }
        if not confirmed_card_id or confirmed_card_id not in allowed_ids:
            raise HTTPException(status_code=422, detail="Confirmed card is not a scan candidate.")
        if submitted_tcg_card_id != confirmed_card_id:
            raise HTTPException(status_code=422, detail="Collection card does not match the confirmed candidate.")

    # Check authorization and request integrity before a missing catalogue
    # card is fetched or written.
    validate_review(_get_own_item(db, job_id, item_id, current_user))
    # A candidate normally already exists locally. If it does not, perform
    # the potentially committing catalogue import before taking the scan-row
    # lock; no commit may occur between that lock and the atomic final commit.
    if not collection_data.card_id.startswith("custom-"):
        item_lang = _collection_item_language(collection_data.card_id, collection_data.lang)
        tcg_card_id, _ = pokemon_api.strip_lang_suffix(collection_data.card_id)
        ensure_card_exists(db, f"{tcg_card_id}_{item_lang}", lang=item_lang)

    # Serialize before reading collection quantities, not merely before the
    # flush: distinct scans can otherwise overwrite each other's increments.
    # Keep the user lock ahead of scan and collection rows, matching list edits.
    with db.no_autoflush:
        lock_user_card_allocations(db, current_user.id)
    item = _get_own_item(db, job_id, item_id, current_user, for_update=True)
    # Revalidate under the row lock: another tab may have resolved it between
    # the harmless precheck and this transaction.
    validate_review(item)

    # Asked before the add: afterwards every confirmed card is owned, and the
    # reviewed summary would call every card "already own".
    owned_before = _owned_before(db, current_user.id, collection_data.card_id)
    added_quantity = int(collection_data.quantity or 1)
    add_status, collection_item = _upsert_collection_item(
        db,
        current_user,
        collection_data,
        ensure_catalogue_card=False,
    )
    # The upsert stages the collection change. Take the user allocation lock
    # before flushing, so the collection row is never locked ahead of it (the
    # documented ordering for every physical-list allocation), then flush and
    # re-read the current owned count.
    with db.no_autoflush:
        lock_user_card_allocations(db, current_user.id)
    db.flush()
    collection_item = (
        db.query(CollectionItem)
        .filter(
            CollectionItem.id == collection_item.id,
            CollectionItem.user_id == current_user.id,
        )
        .with_for_update()
        .populate_existing()
        .one()
    )
    undo = {"collection": {
        "item_id": collection_item.id,
        "quantity": added_quantity,
        "created": add_status == "added",
        "card_id": collection_item.card_id,
        "variant": collection_item.variant,
        "condition": collection_item.condition,
        "lang": collection_item.lang,
        "purchase_price": collection_item.purchase_price,
        "printing_details": sorted(printing_detail_keys(collection_item.printing_detail_tags)),
    }, "binder": None}
    binder_allocation = _allocate_scan_item_to_binder(
        db,
        current_user,
        data.binder_id if destination_override else item.job.binder_id,
        collection_item,
        added_quantity,
        scanned_at=_scan_time(item),
        undo=undo,
    )
    # The photo is retained with the record until the scan is deleted.
    item.resolved = True
    # The collection row was just created/updated from the confirmed candidate,
    # so its card_id is the stored ground truth for this scan.
    item.confirmed_card_id = collection_item.card_id
    item.review_outcome = _review_outcome(
        db,
        item,
        result="added",
        group=data.review_group,
        card_id=collection_item.card_id,
        collection=collection_data,
        owned_before=owned_before,
        undo=undo,
    )
    item.confirmed_at = datetime.datetime.utcnow()
    item.updated_at = datetime.datetime.utcnow()
    sync_job_reviewed(db, item.job)
    record_ground_truth(current_user.id, job_id, item_id, confirmed_card_id)
    db.commit()
    db.refresh(item)
    db.refresh(collection_item)
    # Instances keeping a labelled corpus (SCAN_CORPUS_DIR) copy it first.
    archive_item(db, item, "confirmed", relative_path=item.image_path, collection={
        "condition": collection_item.condition,
        "variant": collection_item.variant,
        "lang": collection_item.lang,
        "quantity": int(collection_data.quantity or 1),
    })
    return {
        "item": _item_payload(item),
        "collection_item": _annotate_collection_item(db, current_user, collection_item),
        "binder_allocation": binder_allocation,
    }


@router.post(
    "/recognize/jobs/{job_id}/items/{item_id}/create-custom",
    response_model=CreateCustomScanItemResponse,
)
def create_custom_card_from_scan_item(
    job_id: int,
    item_id: int,
    data: CreateCustomScanItemRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Create a manual card from a scan that matched nothing and file one copy.

    The reviewer could otherwise only retry or search externally, so this turns
    the dead end into a one-step add. The scan photo is deliberately kept: the
    client attaches it to the collection as the owner's private photo.
    """
    from api.cards import _card_to_dict
    from api.collection import _annotate_collection_item, _upsert_collection_item
    from services.custom_cards import stage_custom_card

    def validate_review(row: ScanJobItem) -> None:
        if row.resolved:
            raise HTTPException(status_code=409, detail="This scan has already been handled.")
        if row.status not in {"done", "failed"}:
            raise HTTPException(status_code=409, detail="This scan is still being processed.")

    # Check authorization before the row lock is taken, then revalidate under
    # it so a concurrent tab cannot resolve the item twice.
    validate_review(_get_own_item(db, job_id, item_id, current_user))
    item = _get_own_item(db, job_id, item_id, current_user, for_update=True)
    validate_review(item)

    try:
        card = stage_custom_card(
            db,
            current_user,
            name=data.name,
            set_id=data.set_id,
            set_name=data.set_name,
            number=data.number,
            rarity=data.rarity,
            image_url=data.image_url,
        )
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc

    _status, collection_item = _upsert_collection_item(
        db,
        current_user,
        CollectionItemCreate(card_id=card.id),
        ensure_catalogue_card=False,
    )
    # The upsert stages the collection change. Take the user allocation lock
    # before flushing, so the collection row is never locked ahead of it (the
    # documented ordering for every physical-list allocation), then flush and
    # re-read the current owned count.
    with db.no_autoflush:
        lock_user_card_allocations(db, current_user.id)
    db.flush()
    collection_item = (
        db.query(CollectionItem)
        .filter(
            CollectionItem.id == collection_item.id,
            CollectionItem.user_id == current_user.id,
        )
        .with_for_update()
        .populate_existing()
        .one()
    )
    # File the copy into the job's destination list the same way a reviewed
    # resolve-and-add does, so a scan into a binder never needs a second add.
    # The allocation result is not part of this route's response shape.
    _allocate_scan_item_to_binder(
        db,
        current_user,
        item.job.binder_id,
        collection_item,
        1,
        scanned_at=_scan_time(item),
    )
    # There is no TCGdex id to record as ground truth, and the stored scan
    # photo stays available for the client's private-photo upload.
    item.resolved = True
    item.confirmed_card_id = card.id
    item.review_outcome = _review_outcome(
        db,
        item,
        result="added",
        group=data.review_group,
        card_id=card.id,
        collection=CollectionItemCreate(
            card_id=card.id,
            quantity=int(collection_item.quantity or 1),
            condition=collection_item.condition,
            variant=collection_item.variant,
            lang=collection_item.lang,
        ),
        owned_before=False,  # a custom card is created by this review
    )
    item.confirmed_at = datetime.datetime.utcnow()
    item.updated_at = datetime.datetime.utcnow()
    sync_job_reviewed(db, item.job)
    db.commit()
    db.refresh(item)
    db.refresh(collection_item)
    db.refresh(card)
    return {
        "card": _card_to_dict(card, current_user.id),
        "collection_item": _annotate_collection_item(db, current_user, collection_item),
    }


class DismissScanReasonRequest(BaseModel):
    dismiss_reason: Literal[DISMISS_REASONS]


def _reopen_conflict(code: str, message: str) -> HTTPException:
    return HTTPException(
        status_code=409,
        detail={"code": code, "message": message},
    )


def _parse_undo_datetime(value: str | None) -> datetime.datetime | None:
    if not value:
        return None
    try:
        return datetime.datetime.fromisoformat(value)
    except (TypeError, ValueError):
        return None


def _undo_identity_matches(collection: CollectionItem, recorded: dict) -> bool:
    if str(collection.card_id or "") != str(recorded.get("card_id") or ""):
        return False
    if str(collection.variant or "") != str(recorded.get("variant") or ""):
        return False
    if str(collection.condition or "") != str(recorded.get("condition") or ""):
        return False
    if str(collection.lang or "") != str(recorded.get("lang") or ""):
        return False
    if collection.purchase_price != recorded.get("purchase_price"):
        return False
    recorded_tags = recorded.get("printing_details")
    if not isinstance(recorded_tags, list):
        return False
    return printing_detail_keys(collection.printing_detail_tags) == printing_detail_keys(recorded_tags)


def _restore_deck_plan_after_undo(
    db: Session,
    binder_id: int,
    card_id: str,
    plan_undo: dict | None,
) -> bool:
    """Undo a Real Deck plan change only while it is still our change and safe."""
    if not isinstance(plan_undo, dict):
        return False
    plan_id = plan_undo.get("row_id")
    if plan_id is None:
        return False
    plan = (
        db.query(BinderCard)
        .filter(
            BinderCard.id == plan_id,
            BinderCard.binder_id == binder_id,
            BinderCard.card_id == card_id,
            BinderCard.collection_item_id.is_(None),
        )
        .with_for_update(of=BinderCard)
        .populate_existing()
        .first()
    )
    if plan is None:
        # A later user edit removed or replaced the plan: never undo it.
        return False
    current = stored_binder_quantity(plan.required_quantity)
    after = plan_undo.get("after")
    if after is None or current != int(after):
        # The plan changed after the add, so restoring would undo a later edit.
        return False
    deck_allocated = sum(
        stored_binder_quantity(row.required_quantity)
        for row in db.query(BinderCard).filter(
            BinderCard.binder_id == binder_id,
            BinderCard.card_id == card_id,
            BinderCard.collection_item_id.isnot(None),
        ).all()
    )
    if plan_undo.get("created"):
        # Before the add there was no plan row; only remove it when the deck
        # no longer holds any allocated copies of this card.
        if deck_allocated == 0:
            db.delete(plan)
            return True
        return False
    before = plan_undo.get("before")
    if before is None:
        return False
    if deck_allocated <= int(before):
        plan.required_quantity = int(before)
        return True
    # Otherwise leave the plan: never lower it below what the deck still holds.
    return False


@router.post("/recognize/jobs/{job_id}/items/{item_id}/reopen")
def reopen_scan_job_item(
    job_id: int,
    item_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Return a handled scan to review, reversing a scan add exactly.

    Lock order matches resolve-and-add: the user's allocation lock, then the
    scan row, then collection rows. Everything is re-read under the locks so
    two concurrent reopens reverse the add only once, and every refusal leaves
    the database untouched.
    """
    from api.collection import _active_product_link_quantity

    try:
        with db.no_autoflush:
            lock_user_card_allocations(db, current_user.id)
        item = _get_own_item(db, job_id, item_id, current_user, for_update=True)
        if not item.resolved:
            raise _reopen_conflict("scan_not_resolved", "This scan has not been handled yet.")

        result = _review_outcome_result(item)
        if result == "added":
            undo = _undo_record(item)
            if item.confirmed_card_id and str(item.confirmed_card_id).startswith("custom-") and undo is None:
                raise _reopen_conflict(
                    "custom_card_undo_unavailable",
                    "This scan created a custom card, so its add cannot be undone automatically. "
                    "Remove the copy from your collection if you need to.",
                )
            if undo is None:
                raise _reopen_conflict(
                    "undo_unavailable",
                    "This scan was added before undo was available, so its add cannot be undone "
                    "automatically. Remove the copy from your collection if you need to.",
                )
            recorded = undo["collection"]
            recorded_item_id = recorded.get("item_id")
            added_quantity = int(recorded.get("quantity") or 0)
            if not recorded_item_id or added_quantity <= 0:
                raise _reopen_conflict(
                    "undo_unavailable",
                    "This scan has no complete undo record, so its add cannot be undone. Nothing was changed.",
                )
            collection = (
                db.query(CollectionItem)
                .filter(
                    CollectionItem.id == recorded_item_id,
                    CollectionItem.user_id == current_user.id,
                )
                .with_for_update(of=CollectionItem)
                .populate_existing()
                .first()
            )
            if collection is None:
                raise _reopen_conflict(
                    "collection_row_missing",
                    "The collection row this scan added is no longer there, so the add cannot be undone. Nothing was changed.",
                )
            if not _undo_identity_matches(collection, recorded):
                raise _reopen_conflict(
                    "collection_row_changed",
                    "The collection row this scan added was changed since, so it cannot be undone safely. Nothing was changed.",
                )
            current_quantity = int(collection.quantity or 0)
            if current_quantity < added_quantity:
                raise _reopen_conflict(
                    "not_enough_copies",
                    "The collection row has fewer copies left than this scan added. Nothing was changed.",
                )
            remaining = current_quantity - added_quantity

            binder_undo = undo.get("binder") if isinstance(undo.get("binder"), dict) else None
            binder_card = None
            target_binder = None
            binder_changed = False
            new_list_quantity = 0
            removed_from_list = 0
            if binder_undo and int(binder_undo.get("allocated") or 0) > 0 and binder_undo.get("binder_id") is not None:
                binder = (
                    db.query(Binder)
                    .filter(
                        Binder.id == binder_undo["binder_id"],
                        Binder.user_id == current_user.id,
                    )
                    .first()
                )
                if binder is not None:
                    target_binder = binder
                    binder_card = (
                        db.query(BinderCard)
                        .filter(
                            BinderCard.id == binder_undo.get("binder_card_id"),
                            BinderCard.binder_id == binder.id,
                            BinderCard.collection_item_id == collection.id,
                        )
                        .with_for_update(of=BinderCard)
                        .populate_existing()
                        .first()
                    )
                    if binder_card is None:
                        raise _reopen_conflict(
                            "list_copies_moved",
                            "The copies this scan added were moved out of that Card List, so the add "
                            "cannot be undone safely. Nothing was changed.",
                        )
                    allocated = int(binder_undo.get("allocated") or 0)
                    current_list_quantity = stored_binder_quantity(binder_card.required_quantity)
                    if current_list_quantity < allocated:
                        raise _reopen_conflict(
                            "list_copies_moved",
                            "The copies this scan added were moved out of that Card List, so the add "
                            "cannot be undone safely. Nothing was changed.",
                        )
                    new_list_quantity = current_list_quantity - allocated
                    placed = int(
                        db.query(func.count(BinderPlacement.id))
                        .filter(BinderPlacement.binder_card_id == binder_card.id)
                        .scalar()
                        or 0
                    )
                    if new_list_quantity < placed:
                        raise _reopen_conflict(
                            "copies_in_pockets",
                            "Some of these copies are in binder slots. Return them to Not placed in the "
                            "binder workspace first. Nothing was changed.",
                        )
                    removed_from_list = allocated
                # else: the destination list was deleted, so its allocation is gone.

            total_allocations = collection_binder_allocation_counts(
                db, current_user.id, [collection.id]
            ).get(collection.id, 0)
            if remaining < total_allocations - removed_from_list:
                raise _reopen_conflict(
                    "remaining_below_list_allocations",
                    "Other Card Lists still reserve more copies than would remain. Reduce those lists "
                    "first. Nothing was changed.",
                )
            active_links = _active_product_link_quantity(db, current_user, collection.id)
            if remaining < active_links:
                raise _reopen_conflict(
                    "product_links_need_copies",
                    "A product is still linked to these copies. Sell or unlink it first. Nothing was changed.",
                )

            # All refusals are behind us: apply the exact reversal.
            if binder_card is not None:
                binder_changed = True
                if new_list_quantity <= 0:
                    db.delete(binder_card)
                else:
                    binder_card.required_quantity = new_list_quantity
                    if binder_undo.get("added_at_changed"):
                        before = _parse_undo_datetime(binder_undo.get("added_at_before"))
                        after = _parse_undo_datetime(binder_undo.get("added_at_after"))
                        if before is not None and after is not None and binder_card.added_at == after:
                            binder_card.added_at = before
                db.flush()
                plan_changed = _restore_deck_plan_after_undo(
                    db,
                    binder_undo["binder_id"],
                    collection.card_id,
                    binder_undo.get("plan"),
                )
                if plan_changed:
                    binder_changed = True
                if binder_changed and target_binder is not None and (
                    target_binder.layout_pages is not None or target_binder.layout_undo is not None
                ):
                    # A changed or deleted entry invalidates any pending physical
                    # layout undo, which could otherwise replay a placement onto
                    # this deleted binder_cards row. PostgreSQL triggers do this
                    # for direct writes; do it explicitly for every backend.
                    target_binder.layout_undo = None
                    target_binder.layout_revision = int(target_binder.layout_revision or 0) + 1
                    target_binder.updated_at = datetime.datetime.utcnow()

            if remaining <= 0:
                card_id = collection.card_id
                db.delete(collection)
                db.flush()
                still_owned = db.query(CollectionItem.id).filter(
                    CollectionItem.user_id == current_user.id,
                    CollectionItem.card_id == card_id,
                ).first()
                if still_owned is None:
                    db.query(CollectionCardPhoto).filter(
                        CollectionCardPhoto.user_id == current_user.id,
                        CollectionCardPhoto.card_id == card_id,
                    ).delete(synchronize_session=False)
            else:
                collection.quantity = remaining
                db.flush()

        now = datetime.datetime.utcnow()
        item.resolved = False
        item.confirmed_card_id = None
        item.confirmed_at = None
        item.review_outcome = None
        item.updated_at = now
        job = item.job
        sync_job_reviewed(db, job)
        # A reopened job must not be purged straight away: renew its window
        # when it had already expired or never had one, like append does.
        if job.expires_at is None or job.expires_at <= now:
            job.expires_at = now + datetime.timedelta(days=SCAN_RETENTION_DAYS)
        job.updated_at = now
        db.commit()
        db.refresh(item)
    except Exception:
        db.rollback()
        raise

    # Labels are best effort, after commit, and never fail the reopen.
    try:
        from services.scan_trace import clear_ground_truth

        clear_ground_truth(current_user.id, job_id, item_id)
    except Exception:
        logger.warning("Could not clear scan diagnostics label for item %s", item_id, exc_info=True)
    try:
        from services.scan_corpus import reopen_label

        reopen_label(current_user.id, item_id)
    except Exception:
        logger.warning("Could not update scan corpus label for item %s", item_id, exc_info=True)
    return _item_payload(item)


@router.post("/recognize/jobs/{job_id}/items/{item_id}/dismiss-reason")
def set_dismiss_scan_job_item_reason(
    job_id: int,
    item_id: int,
    data: DismissScanReasonRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Attach or change the optional Debug Mode reason on a dismissed scan."""
    item = _get_own_item(db, job_id, item_id, current_user, for_update=True)
    if not item.resolved:
        raise _reopen_conflict("scan_not_resolved", "This scan has not been handled yet.")
    if _review_outcome_result(item) == "added":
        raise _reopen_conflict(
            "scan_not_dismissed",
            "Only a dismissed scan can be given a dismiss reason.",
        )
    outcome = item.review_outcome if isinstance(item.review_outcome, dict) else None
    if outcome is not None:
        new_outcome = {**outcome, "dismissReason": data.dismiss_reason}
    else:
        new_outcome = _review_outcome(
            db,
            item,
            result="dismissed",
            card_id=item.confirmed_card_id,
            owned_before=_owned_before(db, current_user.id, item.confirmed_card_id),
            dismiss_reason=data.dismiss_reason,
        )
    item.review_outcome = new_outcome
    item.updated_at = datetime.datetime.utcnow()
    db.commit()
    db.refresh(item)
    try:
        from services.scan_corpus import set_dismiss_reason_label

        set_dismiss_reason_label(current_user.id, item_id, data.dismiss_reason)
    except Exception:
        logger.warning("Could not update scan corpus dismiss reason for item %s", item_id, exc_info=True)
    return _item_payload(item)


class AddScanCandidateRequest(BaseModel):
    card_id: str


def _item_language(item: ScanJobItem) -> str:
    """The card language a pick defaults to: the scanner's top match, else its reading."""
    for match in item.matches or []:
        if isinstance(match, dict) and (match.get("lang") or match.get("_lang")):
            return str(match.get("lang") or match.get("_lang"))
    language = (item.recognized or {}).get("language") if isinstance(item.recognized, dict) else None
    return str(language or "en")


@router.get("/recognize/jobs/{job_id}/items/{item_id}/lookup")
def lookup_scan_cards(
    job_id: int,
    item_id: int,
    set_id: str,
    number: str,
    lang: str | None = None,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Catalogue cards in one set with this number, to pick when no candidate is right.

    The scanner can misread a card (a Pokédex number taken for the card number)
    and never offer it; review then looks it up by set and number.
    """
    from services.scan_candidates import candidate_from_card, lookup_cards

    item = _get_own_item(db, job_id, item_id, current_user)
    cards = lookup_cards(db, set_id.strip(), number.strip(), (lang or _item_language(item)).strip().lower())
    return {"cards": [candidate_from_card(db, card, "manual") for card in cards]}


@router.post("/recognize/jobs/{job_id}/items/{item_id}/candidates")
def add_scan_candidate(
    job_id: int,
    item_id: int,
    data: AddScanCandidateRequest,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Add the reviewer's pick to the candidates (first place), so the ordinary
    confirm and add flow can take it. Idempotent: a card already offered stays
    where it is."""
    from services.scan_candidates import add_candidate

    item = _get_own_item(db, job_id, item_id, current_user)
    if item.resolved:
        raise HTTPException(status_code=409, detail="This scan has already been handled.")
    if item.status not in {"done", "failed"}:
        raise HTTPException(status_code=409, detail="This scan is still being processed.")
    card = db.get(Card, data.card_id)
    if card is None or card.is_custom:
        raise HTTPException(status_code=404, detail="That card is not in the catalogue.")
    if add_candidate(db, item, card, "manual", position=0):
        item.no_candidates = False
        item.updated_at = datetime.datetime.utcnow()
        db.commit()
        db.refresh(item)
    return _item_payload(item)


@router.post("/recognize/jobs/{job_id}/items/{item_id}/retry")
async def retry_scan_job_item(
    job_id: int,
    item_id: int,
    background_tasks: BackgroundTasks,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    item = _get_own_item(db, job_id, item_id, current_user)
    try:
        retry_scan_item(db, item)
    except (ValueError, ScanUploadError) as exc:
        raise HTTPException(status_code=409, detail=str(exc))
    background_tasks.add_task(_kick_drain, max_items=1)
    return _item_payload(item)


@router.delete("/recognize/jobs/{job_id}")
def delete_scan_job(
    job_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    job = _get_own_job(db, job_id, current_user)
    archive_items(db, job.items, "job-deleted")
    db.delete(job)
    db.commit()
    delete_job_directory(job_id)
    return {"deleted": job_id}


@router.delete("/recognize/jobs/{job_id}/items/{item_id}")
def withdraw_scan_job_item(
    job_id: int,
    item_id: int,
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    """Take back one capture that has not been reviewed (Live scan: the
    collector removed it from the tray after it went up). Its photo is
    deleted; a recognition still running for it is discarded when it finishes."""
    item = _get_own_item(db, job_id, item_id, current_user, for_update=True)
    if item.resolved:
        raise HTTPException(status_code=409, detail="This scan has already been handled.")
    relative_path = item.image_path
    archive_item(db, item, "withdrawn", relative_path=relative_path)
    job = item.job
    db.delete(item)
    db.flush()
    _refresh_job_status(db, job, datetime.datetime.utcnow())
    sync_job_reviewed(db, job)
    db.commit()
    delete_scan_image(relative_path)
    return {"withdrawn": item_id}
