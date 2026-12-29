"""Live scan's routes: status, live card identification, the tray's corrected
crop, "already own it", the scan queue's cards and the collector's setup.

While the camera is live the capture page sends a small crop around the card it
is tracking, at most a few times a second and one request at a time, and asks
CollectorVision which catalog card it is. The answer names the card on screen,
holds back a card already taken and releases the capture latch for a new one;
it never adds anything.

Nothing is stored: the frame is decoded, identified and dropped. The routes are
behind Live scan's switch (``LIVE_SCAN_ENABLED``, api/live_scan_common.py) and
login, and exempt from the app-wide rate limit because a live preview asks far
more often than 60 times a minute.

Only one identification runs at a time per backend process. A request that
arrives while another is running answers 503 straight away rather than queueing:
a late answer about a frame the camera has already left is worse than none.
"""

from __future__ import annotations

import asyncio
import importlib.util
import io
import json
import logging
import math
import threading
import time

from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response
from PIL import Image, UnidentifiedImageError
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from api.auth import get_current_user
from api.live_scan_common import _read_bounded_body, _require_enabled, current_user_released
from database import SessionLocal, get_db
from models import Card, User, UserSetting
from services import cv_crop, owned_cards
from services.card_facts import card_facts
from services.card_visibility import visible_any_card_filter
from services.rate_limit import limiter

router = APIRouter(dependencies=[Depends(_require_enabled)])
logger = logging.getLogger(__name__)

MAX_IDENTIFY_BYTES = 2 * 1024 * 1024
# A crop around one card is a few hundred pixels; anything far larger is not
# what the page sends and is refused before it is decoded into memory.
MAX_IDENTIFY_PIXELS = 4096 * 4096
# CollectorVision's detector works on a much smaller input; a long edge above
# this only costs time.
IDENTIFY_MAX_EDGE = 1024
IDENTIFY_TYPES = {"image/jpeg", "image/png", "image/webp"}
NO_STORE = {"Cache-Control": "no-store"}

_busy = threading.Lock()


def _decode(data: bytes) -> Image.Image:
    try:
        image = Image.open(io.BytesIO(data))
        width, height = image.size
        if width * height > MAX_IDENTIFY_PIXELS:
            raise HTTPException(413, "The image is larger than a live crop.", headers=NO_STORE)
        image.load()
    except HTTPException:
        raise
    except (UnidentifiedImageError, OSError, ValueError, Image.DecompressionBombError):
        raise HTTPException(422, "The body is not a readable image.", headers=NO_STORE)
    rgb = image.convert("RGB")
    if max(rgb.size) > IDENTIFY_MAX_EDGE:
        scale = IDENTIFY_MAX_EDGE / float(max(rgb.size))
        rgb = rgb.resize(
            (max(1, round(rgb.width * scale)), max(1, round(rgb.height * scale))),
            Image.Resampling.BILINEAR,
        )
    return rgb


def _identify_exclusive(image: Image.Image, languages: list[str] | None = None):
    """Run one identification, or return ``"busy"`` if another is running."""
    if not _busy.acquire(blocking=False):
        return "busy"
    try:
        if cv_crop._load_engine() is None:
            return "unavailable"
        if languages:
            return cv_crop.identify_with_collectorvision(image, languages=languages)
        return cv_crop.identify_with_collectorvision(image)
    finally:
        _busy.release()


def _identity_installed() -> bool:
    """CollectorVision is importable, without loading its models (~270 MB)."""
    return importlib.util.find_spec("collector_vision") is not None


def _identity_status() -> dict:
    """Which card languages can be named live, and the catalogue versions.

    Read from the running engine when it is loaded, otherwise from the cached
    snapshots on disk, so asking never loads the models (~270 MB).
    """
    if not _identity_installed():
        return {"identity": False, "identity_languages": [], "catalogues": {}}
    from services import cv_catalog

    loaded = cv_crop.catalog_versions()
    games = list(loaded) if loaded else cv_catalog.installed_games()
    languages = cv_catalog.identity_languages(games)
    return {"identity": bool(languages), "identity_languages": languages, "catalogues": loaded}


@limiter.exempt
@router.get("/status")
def live_scan_status(user: User = Depends(get_current_user)):
    """Is Live scan available here, and which card languages can it name?

    The scanner asks this before offering Live scan. A disabled instance answers
    404 from the router's gate, so the option simply does not appear.
    ``identity_languages`` are the synced card languages with a loaded or
    cached CollectorVision catalogue (``en``, ``ja``); a session in another
    language still captures, but without live naming, the duplicate hold or
    identity-driven advance. ``catalogues`` gives the running versions once the
    engine has loaded.
    """
    return JSONResponse({"live_scan": True, **_identity_status()}, headers=NO_STORE)


class OwnedMatch(BaseModel):
    """The CollectorVision match the page captured, as /identify returned it."""

    id: str | None = Field(default=None, max_length=64)
    name: str | None = Field(default=None, max_length=200)
    set: str | None = Field(default=None, max_length=200)
    number: str | None = Field(default=None, max_length=40)
    lang: Literal["en", "ja"] | None = None


class OwnedRequest(BaseModel):
    match: OwnedMatch
    levels: list[Literal["exact", "reprint", "species"]] = Field(default_factory=list, max_length=3)
    scope: Literal["collection", "lists"] = "collection"
    binder_ids: list[int] = Field(default_factory=list, max_length=100)
    # Also map the card when no level is asked, and return its price and artist
    # facts for the set-aside rules.
    facts: bool = False
    # The app card itself, when the page already knows it (the scanner's answer
    # for a capture). Taken instead of mapping `match`; a card the caller may
    # not see answers as unmapped.
    card_id: str | None = Field(default=None, max_length=64)


@limiter.exempt
@router.post("/owned")
def owned_check(
    body: OwnedRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Does this collector already own the captured card? (services/owned_cards.py)

    Live scan asks once per capture when "already own it" is on. ``card`` is
    null when the match maps to no single app card: the page then says
    nothing. With ``card_id`` (the scanner's answer) that card is used instead
    of mapping the match. Only the caller's own collection and lists are read.
    """
    card = None
    if body.card_id:
        card = (
            db.query(Card)
            .filter(Card.id == body.card_id, visible_any_card_filter(db, user.id, "all"))
            .first()
        )
    result = owned_cards.check(
        db,
        user.id,
        body.match.model_dump(),
        levels=body.levels,
        scope=body.scope,
        binder_ids=body.binder_ids,
        facts=body.facts,
        card=card,
        by_id=bool(body.card_id),
    )
    return JSONResponse(result, headers=NO_STORE)


class CardFactsRequest(BaseModel):
    card_ids: list[Annotated[str, Field(max_length=64)]] = Field(default_factory=list, max_length=200)


@limiter.exempt
@router.post("/card-facts")
def card_facts_for(
    body: CardFactsRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """The price and artist facts of cards the set-aside rules need, by id.

    The review page and the capture cue ask for the cards they are about to
    judge. Only cards this caller may see are returned (catalogue cards, and
    custom cards they own or that are shared templates, as the card endpoints
    show them); unknown ids are left out.
    """
    cards = (
        db.query(Card)
        .filter(Card.id.in_(body.card_ids), visible_any_card_filter(db, user.id, "all"))
        .all()
    )
    return JSONResponse({"facts": {card.id: card_facts(card) for card in cards}}, headers=NO_STORE)


# ── the collector's setup, kept per user ──────────────────────────────────
#
# The setup sheet's remembered answers: destination, language, the "already own
# it" cue and the set-aside rules. Kept on the server so a session started on
# the phone is reviewed with the same rules on the desktop
# (frontend/src/utils/liveScanSetup.js has the same shape and normalisation).

LIVE_SCAN_SETUP_KEY = "live_scan_setup"
SETUP_LANGUAGES = ("en", "ja", "mixed")
OWNED_LEVELS = ("exact", "reprint", "species")
OWNED_SCOPES = ("collection", "lists")
DUPLICATE_LEVELS = ("off", "exact", "reprint", "species")
DEFAULT_DUPLICATE_LEVEL = "exact"
SET_ASIDE_MAX_ARTISTS = 20
SET_ASIDE_MAX_ARTIST_LENGTH = 100
SET_ASIDE_MAX_VALUE = 10_000_000


def _list_id(value) -> str:
    if isinstance(value, bool):
        return ""
    if isinstance(value, int) and value > 0:
        return str(value)
    if isinstance(value, str) and value.strip().isdigit() and int(value.strip()) > 0:
        return str(int(value.strip()))
    return ""


def normalize_live_scan_setup(raw) -> dict:
    """Only known values, bounded; anything else falls back to the default (off)."""
    source = raw if isinstance(raw, dict) else {}
    owned = source.get("owned") if isinstance(source.get("owned"), dict) else {}
    levels = owned.get("levels") if isinstance(owned.get("levels"), list) else []
    binder_ids: list[str] = []
    for value in owned.get("binderIds") if isinstance(owned.get("binderIds"), list) else []:
        list_id = _list_id(value)
        if list_id and list_id not in binder_ids and len(binder_ids) < 200:
            binder_ids.append(list_id)
    set_aside = source.get("setAside") if isinstance(source.get("setAside"), dict) else {}
    min_value = set_aside.get("minValue")
    if isinstance(min_value, bool) or not isinstance(min_value, (int, float)) or not math.isfinite(min_value) \
            or min_value <= 0 or min_value > SET_ASIDE_MAX_VALUE:
        min_value = None
    artists: list[str] = []
    seen: set[str] = set()
    for value in set_aside.get("artists") if isinstance(set_aside.get("artists"), list) else []:
        name = " ".join(value.split()) if isinstance(value, str) else ""
        if not name or len(name) > SET_ASIDE_MAX_ARTIST_LENGTH or name.casefold() in seen:
            continue
        seen.add(name.casefold())
        artists.append(name)
        if len(artists) >= SET_ASIDE_MAX_ARTISTS:
            break
    lang = source.get("lang")
    duplicates = source.get("duplicates")
    return {
        "binderId": _list_id(source.get("binderId")),
        "lang": lang if lang in SETUP_LANGUAGES else "en",
        "owned": {
            "levels": [level for level in OWNED_LEVELS if level in levels],
            "scope": owned.get("scope") if owned.get("scope") in OWNED_SCOPES else "collection",
            "binderIds": binder_ids,
        },
        "setAside": {"minValue": min_value, "artists": artists},
        "duplicates": duplicates if duplicates in DUPLICATE_LEVELS else DEFAULT_DUPLICATE_LEVEL,
    }


def _setup_row(db: Session, user_id: int) -> UserSetting | None:
    return db.query(UserSetting).filter(
        UserSetting.user_id == user_id, UserSetting.key == LIVE_SCAN_SETUP_KEY
    ).first()


@limiter.exempt
@router.get("/setup")
def get_live_scan_setup(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """``{"setup": {...}}``, or ``{"setup": null}`` when this collector never saved one."""
    row = _setup_row(db, user.id)
    setup = None
    if row is not None:
        try:
            setup = normalize_live_scan_setup(json.loads(row.value))
        except (TypeError, ValueError):
            setup = None
    return JSONResponse({"setup": setup}, headers=NO_STORE)


class LiveScanSetupBody(BaseModel):
    setup: dict


@limiter.exempt
@router.put("/setup")
def put_live_scan_setup(
    body: LiveScanSetupBody,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Remember the setup sheet's answers for this collector, normalised."""
    setup = normalize_live_scan_setup(body.setup)
    value = json.dumps(setup, separators=(",", ":"))
    row = _setup_row(db, user.id)
    if row is None:
        db.add(UserSetting(user_id=user.id, key=LIVE_SCAN_SETUP_KEY, value=value))
    else:
        row.value = value
    db.commit()
    return JSONResponse({"setup": setup}, headers=NO_STORE)


# The tray preview: the card's own corrected crop, a thumbnail's worth.
PREVIEW_CROP_LONG_EDGE = 480
# A preview waits its turn behind a live identification rather than being
# dropped: it is shown a moment after the capture either way.
PREVIEW_CROP_WAIT_S = 8.0


def _preview_crop_exclusive(image: Image.Image):
    """CollectorVision's crop of one photo, or "busy" after waiting its turn."""
    if not _busy.acquire(timeout=PREVIEW_CROP_WAIT_S):
        return "busy"
    try:
        if cv_crop._load_engine() is None:
            return "unavailable"
        return cv_crop.propose_with_collectorvision(image)
    finally:
        _busy.release()


@limiter.exempt
@router.post("/preview-crop")
async def preview_crop(request: Request, user: User = Depends(current_user_released)):
    """The tray thumbnail for a capture: CollectorVision's corrected crop.

    The same crop the scanner's proposals use (``propose_with_collectorvision``):
    the detector finds the card's own corners and the catalogue picks which way
    up it is, so the crop comes back upright however the phone was held. The
    photo is decoded, cropped and dropped; nothing is stored. 204 when no card
    is found, 503 when CollectorVision is unavailable or busy for too long.
    """
    content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    if content_type not in IDENTIFY_TYPES:
        raise HTTPException(
            status_code=415,
            detail=f"A preview photo must be one of: {', '.join(sorted(IDENTIFY_TYPES))}.",
            headers=NO_STORE,
        )
    data = await _read_bounded_body(
        request,
        max_bytes=MAX_IDENTIFY_BYTES,
        detail="A preview photo must be smaller than 2 MiB.",
        headers=NO_STORE,
    )
    if not data:
        raise HTTPException(400, "The image is empty.", headers=NO_STORE)
    image = _decode(data)
    result = await asyncio.to_thread(_preview_crop_exclusive, image)
    if result in ("busy", "unavailable"):
        raise HTTPException(
            status_code=503,
            detail="CollectorVision is not available for a preview right now.",
            headers={**NO_STORE, "Retry-After": "2"},
        )
    if result is None:
        return Response(status_code=204, headers=NO_STORE)
    crop = result.image
    if max(crop.size) > PREVIEW_CROP_LONG_EDGE:
        crop = crop.copy()
        crop.thumbnail((PREVIEW_CROP_LONG_EDGE, PREVIEW_CROP_LONG_EDGE), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    crop.convert("RGB").save(buffer, format="JPEG", quality=85, optimize=True)
    return Response(
        content=buffer.getvalue(),
        media_type="image/jpeg",
        headers={
            **NO_STORE,
            "X-Crop-Source": "collectorvision",
            "X-Crop-Turned": str(int(result.turned_cw or 0)),
        },
    )


# More unreviewed scans than this is a queue nobody is reviewing; the newest win.
QUEUE_CARDS_LIMIT = 2000


@limiter.exempt
@router.get("/queue-cards")
def queue_cards(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """The cards waiting in the caller's scan queue, as the scanner named them.

    Live scan's "Already got this one" also holds back a card that is already
    sent and waiting for review. Each unreviewed, recognised scan contributes
    its scanner's top pick (name, number, set, language); the page keys them
    like CollectorVision's answers (``cardKey``: name and number). Failed,
    pending and reviewed scans are left out.
    """
    from models import ScanJobItem

    rows = (
        db.query(ScanJobItem.id, ScanJobItem.job_id, ScanJobItem.matches)
        .filter(
            ScanJobItem.user_id == user.id,
            ScanJobItem.resolved.is_(False),
            ScanJobItem.status == "done",
        )
        .order_by(ScanJobItem.id.desc())
        .limit(QUEUE_CARDS_LIMIT)
        .all()
    )
    picks = []
    for item_id, job_id, matches in rows:
        top = matches[0] if isinstance(matches, list) and matches and isinstance(matches[0], dict) else None
        if not top or not top.get("name"):
            continue
        picks.append((item_id, job_id, top))
    card_ids = sorted({str(top["id"]) for _item, _job, top in picks if top.get("id") is not None})
    card_fields = {}
    if card_ids:
        for card_id, fingerprint, dex_ids in (
            db.query(Card.id, Card.playable_fingerprint, Card.dex_ids)
            .filter(Card.id.in_(card_ids), visible_any_card_filter(db, user.id, "all"))
            .all()
        ):
            card_fields[card_id] = (fingerprint, dex_ids)
    cards = []
    for item_id, job_id, top in picks:
        raw_card_id = top.get("id")
        lookup = str(raw_card_id) if raw_card_id is not None else None
        fingerprint, dex_ids = card_fields.get(lookup, (None, None))
        cards.append({
            "item": item_id,
            "job": job_id,
            "card": raw_card_id,
            "name": top.get("name"),
            "number": top.get("number"),
            "set": top.get("set"),
            "lang": top.get("lang") or top.get("_lang"),
            "playable_fingerprint": fingerprint,
            "dex_ids": dex_ids,
        })
    return JSONResponse({"cards": cards}, headers=NO_STORE)


IDENTIFY_CARD_MATCHES = 2


def _identify_card_fields(card) -> dict:
    dex_ids = card.dex_ids
    return {
        "id": card.id,
        "playable_fingerprint": card.playable_fingerprint,
        "dex_ids": list(dex_ids) if isinstance(dex_ids, (list, tuple)) else [],
    }


def _map_identify_cards(match_dicts: list[dict]) -> list[dict | None]:
    """Map matched records to app cards on a short-lived session."""
    db = SessionLocal()
    try:
        mapped = []
        for match in match_dicts:
            card = owned_cards.map_match(db, match)
            mapped.append(None if card is None else _identify_card_fields(card))
        return mapped
    finally:
        db.close()


@limiter.exempt
@router.post("/identify")
async def identify_live_crop(request: Request, user: User = Depends(current_user_released)):
    """Identify the card in a live crop; the frame is not kept."""
    content_type = (request.headers.get("content-type") or "").split(";")[0].strip().lower()
    if content_type not in IDENTIFY_TYPES:
        raise HTTPException(
            status_code=415,
            detail=f"A live crop must be one of: {', '.join(sorted(IDENTIFY_TYPES))}.",
            headers=NO_STORE,
        )
    data = await _read_bounded_body(
        request,
        max_bytes=MAX_IDENTIFY_BYTES,
        detail="A live crop must be smaller than 2 MiB.",
        headers=NO_STORE,
    )
    if not data:
        raise HTTPException(400, "The image is empty.", headers=NO_STORE)
    image = _decode(data)
    # The session's card language picks the catalogue(s): "en", "ja", or
    # "mixed"/absent for every loaded one.
    lang = (request.query_params.get("lang") or "").strip().lower()
    languages = [lang] if lang in {"en", "ja"} else None

    started = time.perf_counter()
    result = await asyncio.to_thread(_identify_exclusive, image, languages)
    total_ms = round((time.perf_counter() - started) * 1000.0, 1)

    if result == "busy":
        raise HTTPException(
            status_code=503,
            detail="An identification is already running.",
            headers={**NO_STORE, "Retry-After": "1"},
        )
    if result == "unavailable":
        return JSONResponse({"status": "unavailable", "matches": []}, headers=NO_STORE)
    if result is None:
        return JSONResponse(
            {"status": "no-card", "matches": [], "ms": total_ms, "size": list(image.size)},
            headers=NO_STORE,
        )
    matches = [match.as_dict() for match in result.matches]
    by_language = (
        {lang: [match.as_dict() for match in found] for lang, found in result.by_language.items()}
        if result.by_language else None
    )
    wants_cards = (request.query_params.get("cards") or "").strip().lower() in {"1", "true"}
    if wants_cards:
        targets = [matches[:IDENTIFY_CARD_MATCHES]]
        if by_language:
            targets.extend(found[:IDENTIFY_CARD_MATCHES] for found in by_language.values())
        flat = [match for group in targets for match in group]
        try:
            mapped = await asyncio.to_thread(_map_identify_cards, flat)
        except Exception as exc:  # noqa: BLE001 - mapping must never fail a live probe
            logger.warning("live scan card mapping failed: %s", type(exc).__name__)
        else:
            cursor = 0
            for group in targets:
                for match in group:
                    card = mapped[cursor]
                    cursor += 1
                    if card is not None:
                        match["card"] = card
    return JSONResponse(
        {
            "status": "ok",
            "matches": matches,
            **({"byLanguage": by_language} if by_language else {}),
            "turned": result.turned_cw,
            "detection": result.detection,
            "ms": total_ms,
            "detectMs": round(result.detect_ms, 1),
            "identifyMs": round(result.identify_ms, 1),
            "size": list(image.size),
        },
        headers=NO_STORE,
    )
