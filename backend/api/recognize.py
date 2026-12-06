import base64
import asyncio
import datetime
import httpx
import io
import math
import os
import json
import re
import warnings
from collections.abc import Callable
from email.utils import parsedate_to_datetime
from functools import lru_cache
from urllib.parse import urlparse
from services.artwork_index import is_available as artwork_index_available, search as artwork_search
from services.tcgdex_languages import (
    is_supported_tcgdex_language,
    normalize_tcgdex_language,
    strip_lang_suffix,
)
from services.gemini_rate_limit import (
    GeminiKeyBlockedError,
    acquire_gemini_slot,
    penalize_gemini_key,
    record_gemini_success,
)
from services.scan_candidate_images import TRUSTED_REFERENCE_IMAGE_HOSTS, prewarm_candidate_images
from services.scan_quality import (
    ROTATION_ORIENTATIONS,
    ScanQuality,
    assess_image_quality,
    correct_orientation,
)
from services.scan_storage import MAX_FILE_BYTES, ScanUploadError, read_limited_upload, sanitize_image_bytes
from services.scan_trace import ScanTrace, create_scan_trace
from services.text_search import accent_insensitive_contains, strip_diacritics
from services.scan_providers import (
    DEFAULT_SCANNER_REQUEST_TIMEOUT_SECONDS,
    GEMINI,
    SCANNER_CAPABILITY_DEGRADED,
    ScanProvider,
    gemini_fallback_enabled,
    thinking_fallback_enabled,
    get_provider,
    image_part,
    image_part_from_bytes,
    require_scanner_capability_mode,
    resolve_model,
    resolve_scanner_request_timeout,
    text_part,
)
import logging
from fastapi import APIRouter, UploadFile, File, HTTPException, Depends
from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session
from api.auth import get_current_user
from database import get_db, release_idle_connection
from models import Card, UserSetting, User, Set

logger = logging.getLogger(__name__)

router = APIRouter()

# The event loop only keeps weak references to fire-and-forget tasks. Retain
# candidate prewarms until completion so they cannot disappear mid-download.
_candidate_prewarm_tasks: set[asyncio.Task] = set()

GEMINI_TRANSIENT_STATUS_CODES = {408, 425, 500, 502, 503, 504}
DEFAULT_GEMINI_MODEL = "gemini-flash-latest"
GEMINI_MODELS_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models"
MAX_GEMINI_RETRY_SECONDS = 14 * 24 * 60 * 60
# Reasoning can take minutes on a hard photo, far beyond the normal scanner
# timeout ceiling, so the thinking fallback uses its own bounded budget.
THINKING_FALLBACK_TIMEOUT_SECONDS = 300
PHASH_MAX_DISTANCE = 20
PHASH_MIN_MARGIN = 5
PHASH_CANDIDATE_LIMIT = 8
NUMBER_FIRST_ROW_LIMIT = 12
# Deliberately generous relative to select_search_candidates' baseline_limit=8.
# Exact collector-number matches are retained separately, so this cap bounds the
# non-number baseline without risking that a heavily reprinted card name hides
# the scanned printing beyond the local window.
SEARCH_CANDIDATE_QUERY_LIMIT = 50
MAX_REFERENCE_IMAGE_BYTES = 5 * 1024 * 1024
MAX_REFERENCE_IMAGE_PIXELS = 50_000_000
CATALOGUE_FALLBACK_MAX_REQUESTS = 12
CATALOGUE_FALLBACK_TOTAL_TIMEOUT_SECONDS = 30.0


class CatalogueFallbackBudget:
    """Share one serial TCGdex request/time budget across a scan's card matches."""

    def __init__(self):
        self.request_count = 0
        self.deadline: float | None = None
        self.any_reachable = False

    def reserve_request(self) -> float | None:
        loop = asyncio.get_running_loop()
        if self.deadline is None:
            self.deadline = loop.time() + CATALOGUE_FALLBACK_TOTAL_TIMEOUT_SECONDS
        if self.request_count >= CATALOGUE_FALLBACK_MAX_REQUESTS:
            return None
        remaining = self.deadline - loop.time()
        if remaining <= 0:
            return None
        self.request_count += 1
        return remaining


class GeminiRateLimitHTTPException(HTTPException):
    """A 429 carrying machine-readable retry metadata for the scan queue."""

    def __init__(self, *, retry_after_seconds: float, retry_reason: str):
        self.retry_after_seconds = max(0.0, float(retry_after_seconds))
        self.retry_reason = retry_reason
        super().__init__(
            status_code=429,
            detail="Gemini Rate Limit erreicht – bitte nach der angegebenen Wartezeit erneut versuchen.",
            headers={"Retry-After": str(max(1, int(self.retry_after_seconds + 0.999)))},
        )


class CatalogueUnavailableHTTPException(HTTPException):
    """A transient catalogue failure the scan queue can identify safely."""

    retry_reason = "catalogue_unavailable"

    def __init__(self):
        super().__init__(
            status_code=503,
            detail=(
                "The card catalogue could not be reached, so this photo has not "
                "been matched. Please try again later."
            ),
        )


def _normalize_collector_number(value) -> str | None:
    """Normalize a complete numeric or prefixed collector number."""
    if value is None:
        return None
    local = str(value).split("/", 1)[0].strip()
    compact = re.sub(r"[\s_-]+", "", local)
    match = re.fullmatch(r"([A-Za-z]*)(\d+)([A-Za-z]*)", compact)
    if not match:
        return None
    prefix, digits, suffix = match.groups()
    return f"{prefix.casefold()}{int(digits)}{suffix.casefold()}"


def normalize_scanner_card_number(value) -> str | None:
    """Normalize a collector number while preserving identity prefixes."""
    return _normalize_collector_number(value)


def prioritize_cards_by_number(
    cards: list[dict],
    recognized_number,
    *,
    number_field: str = "number",
) -> tuple[list[dict], int]:
    """Stable-partition cards so recognized collector-number matches come first."""
    target_number = normalize_scanner_card_number(recognized_number)
    if not target_number:
        return cards, 0

    matches = []
    rest = []
    for card in cards:
        candidate_number = normalize_scanner_card_number(card.get(number_field))
        (matches if candidate_number == target_number else rest).append(card)

    if not matches:
        return cards, 0
    return matches + rest, len(matches)


def select_search_candidates(
    cards: list[dict],
    recognized_number,
    *,
    number_field: str = "number",
    baseline_limit: int = 8,
    matching_extra_limit: int = 4,
) -> list[dict]:
    """Keep baseline search results and append bounded number matches."""
    selected = list(cards[:baseline_limit])
    for card in selected:
        card["_number_extra"] = False
    target = normalize_scanner_card_number(recognized_number)
    if not target:
        return selected
    extras = 0
    selected_ids = {id(card) for card in selected}
    for card in cards[baseline_limit:]:
        if extras >= matching_extra_limit:
            break
        if normalize_scanner_card_number(card.get(number_field)) != target:
            continue
        if id(card) not in selected_ids:
            card["_number_extra"] = True
            selected.append(card)
            selected_ids.add(id(card))
            extras += 1
    return selected


def retain_ranked_candidates(
    candidates: list[dict],
    *,
    baseline_limit: int = 8,
    matching_extra_limit: int = 4,
) -> list[dict]:
    """Retain ranked baseline results plus bounded late number matches."""
    baseline = [card for card in candidates if not card.get("_number_extra")][
        :baseline_limit
    ]
    extras = [
        card for card in candidates
        if card.get("_number_extra") and not card.get("_gallery_alternative")
    ][:matching_extra_limit]
    alternatives = [card for card in candidates if card.get("_gallery_alternative")][
        :GALLERY_ALTERNATIVE_LIMIT
    ]
    retained_ids = {id(card) for card in baseline + extras + alternatives}
    return [card for card in candidates if id(card) in retained_ids]


def split_recognized_card_number(value) -> tuple[str | None, str | None]:
    """Split a legacy combined collector number without losing new split fields."""
    if value is None:
        return None, None
    parts = [part.strip() for part in str(value).split("/", 1)]
    local = parts[0] or None
    total = (parts[1] or None) if len(parts) > 1 else None
    return local, total


_POKEDEX_NUMBER_TEXT = re.compile(r"\bno\.?\s*\d", re.IGNORECASE)


def _drop_pokedex_number(value) -> str | None:
    """Discard only an explicit ``No. 123``-style Pokedex reference."""
    if value is None:
        return None
    text = str(value).strip()
    if not text:
        return None
    return None if _POKEDEX_NUMBER_TEXT.search(text) else text


def scanner_stamp(provider) -> dict:
    """Which reader extracted a card's fields: kept on ``item.recognized`` as
    ``_scanner`` so a reviewed scan (and its corpus label) says which model read
    it, not whichever model happens to be configured later. A cached extraction
    keeps the stamp of the model that made it."""
    if provider is None:
        return {}
    try:
        model = provider.model()
    except Exception:  # pragma: no cover - a misconfigured provider still scans
        model = None
    name = getattr(provider, "name", None)
    return {
        "provider": name if isinstance(name, str) and name else None,
        "model": model if isinstance(model, str) and model else None,
    }


def normalize_recognized_card_info(card_info: dict | None) -> dict:
    """Keep one canonical split identity while preserving the UI's combined number."""
    normalized = dict(card_info or {})
    legacy_local, legacy_total = split_recognized_card_number(normalized.get("number"))
    local = (
        _drop_pokedex_number(normalized.get("number_local"))
        or _drop_pokedex_number(legacy_local)
    )
    total = normalized.get("number_total") or legacy_total
    normalized["number_local"] = local
    normalized["number_total"] = total
    normalized["number"] = (
        f"{local}/{total}" if local and total else (str(local) if local else None)
    )
    return normalized


def _normalize_number(value) -> str | None:
    return _normalize_collector_number(value)


_GALLERY_PREFIXES = ("tg", "gg", "sv", "rc")
GALLERY_ALTERNATIVE_LIMIT = 4
TOTAL_MATCH_ROW_LIMIT = 4
# Printings of the read set size are pooled, then the ones whose numbers lie
# nearest the read number are kept: a number misread by one digit names the
# card's neighbour, and the true card must be there to be told apart.
TOTAL_MATCH_POOL_LIMIT = 60


def _gallery_number_match(row_number, target_number) -> bool:
    """Whether a catalogue number is a gallery printing of a prefix-less read.

    Small subset prefixes (TG06, SV28) are easy to miss in a photo. This
    only brings such printings into the candidate list as alternatives; it
    never counts as a number match for ranking or for a decision.
    """
    if not target_number or not str(target_number).isdigit():
        return False
    normalized = normalize_scanner_card_number(row_number)
    return bool(normalized) and any(
        normalized == f"{prefix}{target_number}" for prefix in _GALLERY_PREFIXES
    )


def _set_codes_compatible(left, right) -> bool:
    """Whether a printed set code and a catalogue abbreviation can be one set.

    Gallery subsets print only the subset code (TG, GG, RC) while the catalogue
    stores the full abbreviation (SWSH9TG). For these, one being a suffix of the
    other is agreement rather than contradiction; requiring equality would veto a
    correct card on the strength of a correctly read subset code.
    """
    left = str(left or "").strip().casefold()
    right = str(right or "").strip().casefold()
    if not left or not right:
        return False
    if left == right:
        return True
    if min(len(left), len(right)) < 2:
        return False
    return left.endswith(right) or right.endswith(left)


def _numbers_match(left, right) -> bool:
    normalized_left = _normalize_number(left)
    normalized_right = _normalize_number(right)
    return normalized_left is not None and normalized_left == normalized_right


def _normalize_printed_total(value) -> str | None:
    """Normalize a printed set total, ignoring known gallery subset prefixes.

    Gallery subsets print the denominator with the subset prefix
    ("TG07/TG30", "SV28/SV94") while the catalogue stores the numeric set
    size (30, 94). Compared with the prefix, every correct gallery read
    looked like a total contradiction. An unknown alphabetic prefix is not
    stripped: it may identify a different subset and must not break a tie.
    """
    normalized = _normalize_number(value)
    if not normalized:
        return None
    prefixed_total = re.fullmatch(r"([a-z]+)(\d+)", normalized)
    if not prefixed_total:
        return normalized
    prefix, digits = prefixed_total.groups()
    return digits if prefix in _GALLERY_PREFIXES else None


def _printed_total_signal(recognized_total, candidate_total) -> int:
    """Return 0 for agreement, 1 for unknown, and 2 for contradiction."""
    normalized = _normalize_printed_total(recognized_total)
    candidate_normalized = _normalize_printed_total(candidate_total)
    if normalized is None or candidate_normalized is None:
        return 1
    return 0 if normalized == candidate_normalized else 2


def _apply_printed_total_mismatch(card_info: dict, candidates: list[dict]) -> None:
    """Surface the ranker's printed-total contradiction as a plain boolean.

    `_candidate_rank_key` already scores this (see `_printed_total_signal`
    above) to rank a contradicting printing lower, but that score never
    reaches the public candidate dict. The review grid needs it as a visible
    badge, not just a silent ranking effect, so mark each candidate in place.
    """
    for candidate in candidates:
        candidate["printed_total_mismatch"] = (
            _printed_total_signal(card_info.get("number_total"), candidate.get("printed_total")) == 2
        )


_ARTIST_PREFIX = re.compile(
    r"^\s*(?:illus|illustrator|art|artwork)(?:\s*[.:]\s*|\s+by\s+|\s+)",
    re.IGNORECASE,
)


def _normalize_artist(value) -> str | None:
    if not value:
        return None
    stripped = _ARTIST_PREFIX.sub("", str(value))
    # Commas are OCR noise, not part of an illustrator credit, so a misread
    # "PLANETA, Mochizuki" must still match the catalogue's "PLANETA Mochizuki".
    collapsed = " ".join(re.split(r"[\s,]+", stripped)).strip().casefold()
    return collapsed or None


def _artists_match(left, right) -> bool:
    normalized_left = _normalize_artist(left)
    normalized_right = _normalize_artist(right)
    return normalized_left is not None and normalized_left == normalized_right


def get_gemini_model() -> str:
    """Return the configured Gemini model name without the optional models/ prefix."""
    model = os.environ.get("GEMINI_MODEL", DEFAULT_GEMINI_MODEL).strip()
    if not model:
        model = DEFAULT_GEMINI_MODEL
    if model.startswith("models/"):
        model = model.removeprefix("models/")
    return model


def build_gemini_generate_url(model: str | None = None) -> str:
    """Build the Gemini generateContent endpoint for the configured scanner model."""
    gemini_model = (model or get_gemini_model()).strip()
    if gemini_model.startswith("models/"):
        gemini_model = gemini_model.removeprefix("models/")
    return f"{GEMINI_MODELS_BASE_URL}/{gemini_model}:generateContent"


def gemini_retry_after_seconds(resp: httpx.Response) -> float | None:
    """Read Gemini's retry hint from a header or google.rpc.RetryInfo body."""
    def valid_delay(value: float) -> float | None:
        return (
            value
            if math.isfinite(value) and 0 < value <= MAX_GEMINI_RETRY_SECONDS
            else None
        )

    header = str(resp.headers.get("retry-after", "")).strip()
    if header:
        try:
            value = valid_delay(float(header))
            if value is not None:
                return value
        except ValueError:
            try:
                retry_at = parsedate_to_datetime(header)
                if retry_at.tzinfo is None:
                    retry_at = retry_at.replace(tzinfo=datetime.timezone.utc)
                response_date = str(resp.headers.get("date", "")).strip()
                baseline = (
                    parsedate_to_datetime(response_date)
                    if response_date
                    else datetime.datetime.now(datetime.timezone.utc)
                )
                if baseline.tzinfo is None:
                    baseline = baseline.replace(tzinfo=datetime.timezone.utc)
                value = valid_delay((retry_at - baseline).total_seconds())
                if value is not None:
                    return value
            except (TypeError, ValueError, OverflowError):
                pass
    try:
        payload = resp.json()
    except ValueError:
        return None
    details = payload.get("error", {}).get("details", []) if isinstance(payload, dict) else []
    for detail in details if isinstance(details, list) else []:
        if not isinstance(detail, dict):
            continue
        delay = str(detail.get("retryDelay", "")).strip()
        match = re.fullmatch(r"([0-9]+(?:\.[0-9]+)?)s", delay)
        if match:
            value = valid_delay(float(match.group(1)))
            if value is not None:
                return value
    return None


def gemini_rate_limit_reason(resp: httpx.Response) -> str:
    """Classify reliable requests-per-day quota signals; default to short-term."""
    try:
        payload = resp.json()
    except ValueError:
        payload = {}
    error = payload.get("error", {}) if isinstance(payload, dict) else {}
    details = error.get("details", []) if isinstance(error, dict) else []
    signals = []
    for detail in details if isinstance(details, list) else []:
        if not isinstance(detail, dict):
            continue
        detail_type = str(detail.get("@type") or "")
        if not detail_type.endswith("google.rpc.QuotaFailure"):
            continue
        violations = detail.get("violations", [])
        for violation in violations if isinstance(violations, list) else []:
            if not isinstance(violation, dict):
                continue
            signals.extend(
                str(violation.get(key) or "")
                for key in ("quotaId", "quotaMetric", "subject")
            )

    normalized = " ".join(signals).lower()
    compact = re.sub(r"[^a-z0-9]+", "", normalized)
    daily_markers = (
        "requestsperday",
        "requestperday",
        "generatedrequestsperday",
        "perdayperproject",
        "perdayperuser",
        "dailyquota",
    )
    return "daily_quota" if any(marker in compact for marker in daily_markers) else "rate_limit"


def get_gemini_key(db: Session, user_id: int = None) -> str:
    """Read Gemini API key from user settings only. No cross-user fallback."""
    if user_id is not None:
        row = db.query(UserSetting).filter(
            UserSetting.user_id == user_id, UserSetting.key == "gemini_api_key"
        ).first()
        if row and row.value:
            return row.value.strip()
    # No global/env fallback — each user must configure their own key
    return ""


def _requested_gemini_model(gemini_url: str) -> str:
    """The model the failing request actually asked for, read back off the URL."""
    tail = gemini_url.rsplit("/", 1)[-1]
    return tail.split(":", 1)[0] or get_gemini_model()


async def post_gemini_generate(
    client: httpx.AsyncClient,
    gemini_url: str,
    api_key: str,
    payload: dict,
    *,
    max_attempts: int = 3,
) -> httpx.Response:
    """Call Gemini with small retries for transient capacity errors."""
    last_error = None

    for attempt in range(max_attempts):
        try:
            await acquire_gemini_slot(api_key)
            resp = await client.post(
                gemini_url,
                headers={"x-goog-api-key": api_key},
                json=payload,
            )

            if resp.status_code == 429:
                retry_reason = gemini_rate_limit_reason(resp)
                retry_after = penalize_gemini_key(
                    api_key,
                    seconds=gemini_retry_after_seconds(resp),
                    reason=retry_reason,
                )
                raise GeminiRateLimitHTTPException(
                    retry_after_seconds=retry_after,
                    retry_reason=retry_reason,
                )
            if resp.status_code in {401, 403}:
                raise HTTPException(
                    status_code=400,
                    detail="Ungültiger Gemini API Key. Bitte in den Einstellungen prüfen.",
                )
            if resp.status_code == 400:
                raise HTTPException(
                    status_code=400,
                    detail=(
                        "Gemini hat die Scanner-Anfrage abgelehnt. Bitte Bild und "
                        "Modell in den Einstellungen prüfen."
                    ),
                )
            if resp.status_code == 404:
                # A user can now name their own model, so pointing everyone at
                # GEMINI_MODEL would send them after a setting they cannot see.
                # The installation default is still named for administrators.
                requested = _requested_gemini_model(gemini_url)
                raise HTTPException(
                    status_code=400,
                    detail=(
                        f"Gemini Modell \"{requested}\" nicht verfügbar. Bitte in den "
                        "Einstellungen ein anderes Modell wählen, oder GEMINI_MODEL auf "
                        "ein unterstütztes Modell setzen."
                    ),
                )
            if resp.status_code in GEMINI_TRANSIENT_STATUS_CODES:
                if attempt < max_attempts - 1:
                    await asyncio.sleep(2 ** attempt)
                    continue
                raise HTTPException(
                    status_code=503,
                    detail="Gemini ist gerade temporär überlastet oder nicht verfügbar. Bitte gleich nochmal versuchen.",
                )
            if resp.is_error:
                if 400 <= resp.status_code < 500:
                    raise HTTPException(
                        status_code=400,
                        detail=(
                            "Gemini hat die Scanner-Anfrage abgelehnt "
                            f"({resp.status_code}). Bitte Bild und Modell prüfen."
                        ),
                    )
                raise HTTPException(
                    status_code=503,
                    detail="Gemini ist gerade nicht verfügbar. Bitte später erneut versuchen.",
                )
            try:
                record_gemini_success(api_key)
            except Exception:
                logger.exception("Could not reset Gemini quota state after a successful response")
            return resp
        except GeminiKeyBlockedError as error:
            raise GeminiRateLimitHTTPException(
                retry_after_seconds=error.retry_after_seconds,
                retry_reason=error.reason,
            )
        except HTTPException:
            raise
        except httpx.RequestError as e:
            last_error = e
            if attempt < max_attempts - 1:
                await asyncio.sleep(2 ** attempt)
                continue
            raise HTTPException(
                status_code=503,
                detail="Gemini konnte gerade nicht erreicht werden. Bitte Verbindung prüfen oder später erneut versuchen.",
            )

    raise HTTPException(status_code=500, detail=f"Gemini Anfrage fehlgeschlagen: {last_error}")


RECOGNIZE_PROMPT = """Read this photo of one Pokemon Trading Card Game card and transcribe the text printed on it into one JSON object.

Rules:
- Report only text that is actually visible in the photo. If a detail is unclear or absent, use null - never guess.
- number_local is the collector number printed in the small box in the bottom-left corner, for example "006" from "006/165". It is NOT the "No. 025" Pokedex number sometimes printed near the artwork or flavor text. If you only see a "No." number, set number_local to null. A four-digit number such as "0735" is a Pokedex number, not a collector number.
- number_total is the denominator printed after the "/" in that box, for example "165". Copy letter prefixes exactly: gallery and subset cards print numbers like "TG06/TG30" or "SV28/SV94", so number_local is "TG06" and number_total is "TG30". Never drop such a prefix. If the box shows no "/", number_total is null.
- set_code is the printed letter/number code right next to the card number, for example "MEW", "CEL", "SVI", "RCL". It is usually 2-4 uppercase letters printed immediately before the number. A single boxed letter (like "D" or "G") is the regulation mark, not the set code. Many cards show only a small set symbol (a picture) and no letters; then set_code is null. Never report the regulation letter, the language code ("EN") or a series name ("XY", "SM") as the set code, and never invent one from the artwork.
- regulation_mark is one capital letter (A to K) inside a small box near the bottom-left, for example "G" or "E". It is always a letter, never a digit: a thin vertical stroke is "I", not "1". It is never the language code ("EN") or a set code. Older cards have no such box; then use null.
- card_type is exactly one of "Pokemon", "Trainer", or "Energy".
- hp is the printed HP number, for Pokemon cards only. Use null for Trainer and Energy cards.
- language is the card's language as a two-letter lowercase code: en, de, fr, it, es, pt, ja, ko, zh, or similar.
- artist is the illustrator credit printed near the bottom, or null.
- name is the card name exactly as printed, in the card's language. Keep every prefix and suffix the card prints (ヒスイ, ガラル, オリジン, アローラ, M, V, VMAX, VSTAR, ex, EX): dropping a prefix names a different card.
- name_en is the standard English card name. If the card is not English and you are unsure of the English name, copy the printed name instead.

Return ONLY the JSON object, with no markdown fences and no other text before or after it. Example output:
{"name": "Charizard ex", "name_en": "Charizard ex", "number_local": "006", "number_total": "165", "set_code": "MEW", "regulation_mark": "G", "card_type": "Pokemon", "hp": 330, "language": "en", "artist": "PLANETA Mochizuki"}"""


_SUFFIXES = re.compile(
    r"[\s-]+(?:EX|ex|GX|gx|V|VMAX|VSTAR|VStar|TAG\s*TEAM|BREAK|LV\.?\s*X)\s*$",
    re.IGNORECASE,
)


def _simplify_name(name: str) -> str:
    return _SUFFIXES.sub("", name).strip()


def _normalized_scanner_name(name: object) -> str:
    value = str(name or "").strip()
    return re.sub(r"\s+", " ", strip_diacritics(value)).strip()


_TRAILING_QUALIFIER = re.compile(r"\s*\(([^()]*)\)\s*$")
# Printed form markers that name a variant of the same card. A model that
# misses one has read a prefix of the right name, not a different card, so the
# compatibility check must still admit the catalogue row; ranking and the
# uniqueness gate below decide whether the variant is the right one. The
# direction matters: a read may omit a marker the catalogue prints, but a read
# must never add one the catalogue does not.
_FORM_PREFIX_WORDS = frozenset({
    "m", "radiant", "shining", "hisuian", "galarian", "alolan", "paldean",
})
_FORM_PREFIX_PHRASES = (("origin", "forme"), ("origin", "form"))
_FORM_PREFIX_GLUED = ("ヒスイ", "ガラル", "アローラ", "オリジン", "パルデア")
_FORM_SUFFIX_WORDS = frozenset({"ex", "gx", "v", "vmax", "vstar", "v-union"})


def _split_name_form(name: str) -> tuple[str, frozenset[str]]:
    """Split a printed name into its base and its variant markers."""
    tokens = name.split()
    markers: set[str] = set()
    while tokens and tokens[-1].lower() in _FORM_SUFFIX_WORDS:
        markers.add(tokens.pop().lower())
    if tokens:
        for phrase in _FORM_PREFIX_PHRASES:
            if tuple(token.lower() for token in tokens[:len(phrase)]) == phrase:
                markers.add(" ".join(phrase))
                tokens = tokens[len(phrase):]
                break
        else:
            if tokens and tokens[0].lower() in _FORM_PREFIX_WORDS:
                markers.add(tokens[0].lower())
                tokens = tokens[1:]
    base = " ".join(tokens)
    for glued in _FORM_PREFIX_GLUED:
        if base.startswith(glued) and len(base) > len(glued) + 1:
            markers.add(glued)
            base = base[len(glued):].lstrip()
            break
    return base, frozenset(markers)

# Separators and punctuation the model and the catalogue write
# inconsistently: spaces, hyphens/dashes, apostrophes and periods. Symbols
# that carry identity (gender signs, delta, star) are not included.
_SEPARATORS = re.compile(r"[\s\-\u2010-\u2015'\u2018\u2019\u02bc`\u00b4.]+")


def _name_search_terms(
    name: str, *, include_token_fallback: bool = False
) -> list[str]:
    """Search terms that reach catalogue names written with other separators.

    Retrieval is a substring search, so "Ho Oh" never reaches "Ho-Oh" and a
    recognized "Boss's Orders (Giovanni)" never reaches "Boss's Orders". The
    longest name token is a final live-catalogue fallback when punctuation
    differences prevent the full phrase from matching. The strict
    compatibility check still runs on every returned row.
    """
    name = re.sub(r"[\u2010-\u2015]", "-", name)
    name = re.sub(r"[\u2018\u2019\u02bc`\u00b4]", "'", name)
    base = _TRAILING_QUALIFIER.sub("", name).strip() or name
    spaced = re.sub(r"\s*&\s*", " & ", base)
    compact_ampersand = re.sub(r"\s*&\s*", "&", base)
    terms = [
        name,
        base,
        base.replace("-", " "),
        base.replace(" ", "-"),
        spaced,
        compact_ampersand,
    ]
    tokens = re.findall(r"[^\W_]+", base, flags=re.UNICODE)
    if include_token_fallback and len(tokens) > 1:
        terms.append(max(tokens, key=len))
    return list(dict.fromkeys(term for term in terms if term))


_NAME_SEARCH_SQL_PUNCTUATION = (
    " ", "-", "\u2010", "\u2011", "\u2012", "\u2013", "\u2014",
    "\u2015", "'", "\u2018", "\u2019", "\u02bc", "`", "\u00b4", ".",
)


def _edit_distance_at_most_one(left: str, right: str) -> bool:
    """Whether two normalized names differ by a single insertion/deletion/substitution."""
    if abs(len(left) - len(right)) > 1:
        return False
    if left == right:
        return True
    if len(left) == len(right):
        return sum(1 for a, b in zip(left, right) if a != b) == 1
    short, long_ = (left, right) if len(left) < len(right) else (right, left)
    i = j = 0
    skipped = False
    while i < len(short) and j < len(long_):
        if short[i] == long_[j]:
            i += 1
            j += 1
            continue
        if skipped:
            return False
        skipped = True
        j += 1
    return True


_GENERIC_NAME_TOKENS = {"basic", "special", "energy", "card"}


def _name_is_generic(value) -> bool:
    """Whether a read name carries no identity beyond the card's class.

    "Basic Energy" is how players describe a Fire Energy; the printed name is
    just "Fire Energy" and the type word is what the model lost. Such a read is
    treated as no name at all, so the collector number decides.
    """
    tokens = _name_tokens(value)
    if not tokens or not all(token in _GENERIC_NAME_TOKENS for token in tokens):
        return False
    # A bare "Basic" is not a card; require the class word itself.
    return any(token in {"energy", "card"} for token in tokens)


def _qualifiers_compatible(left, right) -> bool:
    """Whether two printed names agree on a parenthetical qualifier.

    ``_scanner_names_compatible`` allows either side to omit the qualifier,
    which is right for a read that simply dropped it. It is wrong for the
    number-first path, where retrieval already failed: two different named
    printings of the same card share a number and must stay distinguishable.
    """
    left_match = _TRAILING_QUALIFIER.search(str(left or ""))
    right_match = _TRAILING_QUALIFIER.search(str(right or ""))
    if not left_match or not right_match:
        return True
    return (
        _SEPARATORS.sub("", left_match.group(1)).casefold()
        == _SEPARATORS.sub("", right_match.group(1)).casefold()
    )


def _name_tokens(value) -> list[str]:
    return [t.casefold() for t in re.findall(r"[^\W_]+", str(value or ""), flags=re.UNICODE)]


def _names_token_superset(short, long_) -> bool:
    """Whether every word of `short` appears in `long_` and they share a real word.

    Catalogue names carry words the card does not print in the read name
    ("Growing Grass Energy" for a read of "Growing Energy"), because the colour
    word sits inside the printed name. This is recall only; the decision layer
    still requires a unique collector number.
    """
    short_tokens = _name_tokens(short)
    long_tokens = _name_tokens(long_)
    # A single word is not evidence: "Energy" would otherwise admit every
    # energy card in the catalogue.
    if len(short_tokens) < 2 or len(long_tokens) <= len(short_tokens):
        return False
    if not set(short_tokens) <= set(long_tokens):
        return False
    return any(len(token) >= 4 for token in short_tokens)


def _fuzzy_names_compatible(left, right) -> bool:
    """One-character tolerance for a name that was read with a single typo.

    ``Latos`` and ``Latios`` are the same card; a single transposed letter is an
    OCR error, not a different species. Only applied together with an exact
    collector-number match, and only for names long enough that one edit cannot
    turn one species into another.
    """
    left_key = _name_search_key(left).casefold()
    right_key = _name_search_key(right).casefold()
    if not left_key or not right_key:
        return False
    if min(len(left_key), len(right_key)) < 5:
        return False
    return _edit_distance_at_most_one(left_key, right_key)


def _name_search_key(name: str) -> str:
    """Remove separators while retaining identity-bearing symbols."""
    base = _TRAILING_QUALIFIER.sub("", str(name or "")).strip() or str(name or "").strip()
    return _SEPARATORS.sub("", base)


def _normalized_name_search_column(column):
    """Build a portable SQL expression matching `_name_search_key`."""
    normalized = column
    for punctuation in _NAME_SEARCH_SQL_PUNCTUATION:
        normalized = func.replace(normalized, punctuation, "")
    return normalized


def _scanner_names_compatible(expected: object, candidate: object) -> bool:
    """Match complete printed names across accents, case, and whitespace.

    The catalogue sometimes adds a qualifier the card does not print
    ("Boss's Orders (Giovanni)"), and separators are written inconsistently
    ("Charizard & Braixen-GX" / "Charizard&Braixen GX" / "... Braixen GX",
    "Hop’s" / "Hop's"). A qualifier may be omitted from either name; when
    both names include one, the qualifiers must also match. Separators (see
    _SEPARATORS) are ignored, while identity-bearing symbols remain distinct.
    """
    expected_name = _normalized_scanner_name(expected)
    candidate_name = _normalized_scanner_name(candidate)
    if not expected_name or not candidate_name:
        return False
    if expected_name == candidate_name:
        return True
    expected_qualifier = _TRAILING_QUALIFIER.search(expected_name)
    candidate_qualifier = _TRAILING_QUALIFIER.search(candidate_name)
    expected_base = (
        expected_name[:expected_qualifier.start()].strip()
        if expected_qualifier else expected_name
    )
    candidate_base = (
        candidate_name[:candidate_qualifier.start()].strip()
        if candidate_qualifier else candidate_name
    )
    if _SEPARATORS.sub("", expected_base) != _SEPARATORS.sub("", candidate_base):
        # A dropped variant marker is the failure this model actually makes
        # ("Venusaur EX" for "M Venusaur EX", "ハリーセン" for "ヒスイ ハリーセン").
        # Admit the catalogue row when the read's markers are a subset of the
        # candidate's; never when the read claims a marker the candidate lacks.
        expected_form_base, expected_markers = _split_name_form(expected_base)
        candidate_form_base, candidate_markers = _split_name_form(candidate_base)
        if not (
            _SEPARATORS.sub("", expected_form_base)
            == _SEPARATORS.sub("", candidate_form_base)
            and candidate_markers
            and expected_markers < candidate_markers
        ):
            return False
        # The read named the base card and dropped a marker the catalogue prints.
        return True
    if not expected_qualifier or not candidate_qualifier:
        return True
    expected_text = _SEPARATORS.sub("", expected_qualifier.group(1))
    candidate_text = _SEPARATORS.sub("", candidate_qualifier.group(1))
    return expected_text == candidate_text


def _normalized_card_type(value: object) -> str:
    normalized = strip_diacritics(str(value or "")).strip()
    return normalized if normalized in {"pokemon", "trainer", "energy"} else ""


def _identity_signal(target, candidate, matcher) -> int:
    """Return 0 for agreement, 1 for unknown, and 2 for contradiction."""
    if target in (None, "") or candidate in (None, ""):
        return 1
    return 0 if matcher(target, candidate) else 2


def _soft_identity_signal(target, candidate, matcher) -> int:
    """Agreement counts as evidence; disagreement counts as nothing.

    A credit or HP printed in tiny type is misread precisely when it is hardest
    to read, and the failure is a fluent substitution (a common illustrator on
    someone else's card), so a mismatch is far more likely to be an OCR error
    than a real contradiction. Treating it as contradiction lets a misread veto
    a card whose number is correct, so it only ever ranks.
    """
    if target in (None, "") or candidate in (None, ""):
        return 1
    return 0 if matcher(target, candidate) else 1


def _first_json_value(text: str, opener: str):
    """Parse the first JSON value in a model response.

    Models sometimes repeat the object or append commentary. A greedy regex
    spanning the first opener to the last closer then fails with "Extra data",
    turning a usable read into an error, so decode exactly one value and ignore
    whatever follows it.
    """
    start = text.find(opener)
    if start == -1:
        raise ValueError("No JSON found in the scanner response")
    value, _ = json.JSONDecoder().raw_decode(text[start:])
    return value


def _candidate_rank_key(card_info: dict, candidate: dict) -> tuple[int, ...]:
    return (
        _identity_signal(card_info.get("number_local"), candidate.get("number"), _numbers_match),
        _identity_signal(
            normalize_tcgdex_language(card_info.get("language"))
            if card_info.get("language") else None,
            normalize_tcgdex_language(candidate.get("_lang"))
            if candidate.get("_lang") else None,
            lambda left, right: left == right,
        ),
        _printed_total_signal(
            card_info.get("number_total"), candidate.get("printed_total")
        ),
        _soft_identity_signal(
            str(card_info.get("set_code") or "").strip().casefold() or None,
            str(candidate.get("set_abbreviation") or "").strip().casefold() or None,
            _set_codes_compatible,
        ),
        # The regulation letter is the smallest print on the card and the one
        # the local model misreads most ("1" or "EN" for "I", a mark on a card
        # that has none): wrong on 1 in 5 confirmed scans that read one
        # (2026-12-06). Number, total and set already separate printings, so a
        # mismatch here only ranks; treating it as contradiction held back 78
        # of 468 correct scans and sent each through visual verification.
        _soft_identity_signal(
            str(card_info.get("regulation_mark") or "").strip().casefold() or None,
            str(candidate.get("regulation_mark") or "").strip().casefold() or None,
            lambda left, right: left == right,
        ),
        _soft_identity_signal(card_info.get("artist"), candidate.get("artist"), _artists_match),
        _soft_identity_signal(card_info.get("hp"), candidate.get("hp"), _numbers_match),
    )


def _confirmed_identity_signals(card_info: dict, candidate: dict) -> set[str]:
    names = ("number", "language", "total", "set", "regulation", "artist", "hp")
    return {
        name
        for name, score in zip(names, _candidate_rank_key(card_info, candidate))
        if score == 0
    }


def _nearest_numbers(rows: list, target_number: str | None) -> list:
    """Order rows by how far their collector number lies from the read one.

    Stable, so rows keep their id order when no number was read or a number
    is not numeric (those sort last).
    """
    digits = re.sub(r"\D", "", str(target_number or ""))
    if not digits:
        return list(rows)

    def distance(row) -> int:
        number = re.sub(r"\D", "", str(row.number or ""))
        return abs(int(number) - int(digits)) if number else 10**9

    return sorted(rows, key=distance)


def _read_details_point_elsewhere(card_info: dict, top: dict, ranked: list[dict]) -> bool:
    """Whether the read illustrator or HP names another candidate, not the top.

    A collector number misread by one digit names the card's neighbour, often
    another printing of the same Pokemon in the same set, so name, set and
    total all agree and only the illustrator or HP can tell. Either may be
    misread on its own, which is why a mismatch alone only ranks; but when the
    top card contradicts the read and another candidate matches it, the number
    is not unique evidence. On the corpus this cost no correct confident scan.
    """
    for field, matcher in (("artist", _artists_match), ("hp", _numbers_match)):
        if _identity_signal(card_info.get(field), top.get(field), matcher) != 2:
            continue
        if any(
            card is not top and _identity_signal(card_info.get(field), card.get(field), matcher) == 0
            for card in ranked
        ):
            return True
    return False


def _metadata_decision(card_info: dict, candidates: list[dict]) -> tuple[bool, str | None]:
    """Decide only when reliable metadata isolates one candidate."""
    if not candidates:
        return False, None
    ranked = sorted(candidates, key=lambda card: _candidate_rank_key(card_info, card))
    top = ranked[0]
    top_key = _candidate_rank_key(card_info, top)
    if sum(1 for card in ranked if _candidate_rank_key(card_info, card) == top_key) != 1:
        return False, None

    # Contradictory known metadata cannot identify one clear printing. An
    # individual scan may still use visual verification; a composite safely
    # falls back to recognizing only that source photo again.
    if 2 in top_key:
        return False, None

    if _read_details_point_elsewhere(card_info, top, ranked):
        return False, None
    if _name_is_generic(card_info.get("name")):
        # "Basic Energy" leaves the number as the only evidence, and each
        # number in an energy set is another type: one misread digit names a
        # different card. The photo or the camera settles the type instead.
        return False, None

    signals = _confirmed_identity_signals(card_info, top)
    if any(
        card.get("_gallery_alternative")
        and _printed_total_signal(card_info.get("number_total"), card.get("printed_total")) != 2
        for card in ranked
    ):
        # The read may have lost a gallery prefix (06 for TG06). A plain
        # number match is then not unique evidence; leave the choice to
        # visual verification or the reviewer. A gallery printing whose set
        # size contradicts the read total (TG12/TG30 for a read 012/182) is
        # not a printing the photo could show, so it casts no such doubt.
        signals.discard("number")
    number_matches = sum(
        1
        for card in ranked
        if _identity_signal(card_info.get("number_local"), card.get("number"), _numbers_match) == 0
    )
    if "number" in signals and number_matches == 1:
        return True, "number_unique"
    if "number" in signals and signals.intersection(
        {"language", "total", "set", "regulation"}
    ):
        return True, "number_metadata"
    if not card_info.get("number_local") and {"artist", "hp"}.issubset(signals):
        return True, "artist_hp"

    # Trainer and Energy cards cannot use the Pokemon-only HP corroboration
    # path above. English translation fallback can add other-language
    # printings after one exact native result, so uniqueness is measured only
    # among exact native-language candidates. The model and catalogue must
    # still agree on the type. Pokemon cards keep their existing safeguards.
    card_type = _normalized_card_type(card_info.get("card_type"))
    native_language = normalize_tcgdex_language(card_info.get("language"))
    native_candidates = [
        candidate
        for candidate in ranked
        if native_language
        and normalize_tcgdex_language(candidate.get("_lang")) == native_language
        and _scanner_names_compatible(card_info.get("name"), candidate.get("name"))
    ]
    if (
        len(native_candidates) == 1
        and native_candidates[0] is top
        and card_type in {"trainer", "energy"}
        and _normalized_card_type(top.get("card_type")) == card_type
        and "language" in signals
    ):
        return True, "sole_candidate"
    return False, None


_REFERENCE_IMAGE_TYPES = {"PNG": "image/png", "JPEG": "image/jpeg", "WEBP": "image/webp", "GIF": "image/gif"}

# Visual verification answers with a label rather than a number. A digit is the
# most ambiguous token available here: the prompt already prints collector
# numbers, and answers like "2" cannot be told apart from "the second card" or
# from a misread number. Letters cannot collide with either.
_CANDIDATE_LABELS = "ABCDEFGH"
_CANDIDATE_PICK = re.compile(r"(?:^|\b)([A-H])(?:\b|$)", re.IGNORECASE)


def _candidate_labels(count: int) -> str:
    return _CANDIDATE_LABELS[:max(0, count)]


def _reference_image_mime(data: bytes | None) -> str | None:
    """MIME type of downloaded reference artwork, or None when it is not a
    decodable image of a supported type."""
    if not data:
        return None
    try:
        from PIL import Image

        with Image.open(io.BytesIO(data)) as image:
            image_format = image.format
            image.verify()
    except Exception:
        return None
    return _REFERENCE_IMAGE_TYPES.get(image_format or "")


async def _download_candidate_images(
    client: httpx.AsyncClient,
    candidates: list[dict],
    existing: dict[str, bytes] | None = None,
) -> dict[str, bytes]:
    """Download each candidate image at most once for pHash/Gemini reuse."""
    downloaded = dict(existing or {})

    async def fetch(candidate: dict) -> tuple[str, bytes] | None:
        candidate_id = str(candidate.get("id") or "")
        # Prefer the large reference: the comparison decides ambiguous scans, and
        # the thumbnail throws away exactly the small print it is meant to read.
        image_url = candidate.get("image_hd") or candidate.get("image")
        if not candidate_id or not image_url or candidate_id in downloaded:
            return None
        parsed_url = urlparse(str(image_url))
        if (
            parsed_url.scheme != "https"
            or parsed_url.hostname not in TRUSTED_REFERENCE_IMAGE_HOSTS
        ):
            return None
        try:
            async with client.stream("GET", image_url, timeout=5) as response:
                if response.status_code != 200:
                    return None
                content_length = response.headers.get("content-length")
                if content_length:
                    try:
                        if int(content_length) > MAX_REFERENCE_IMAGE_BYTES:
                            return None
                    except ValueError:
                        return None

                content = bytearray()
                async for chunk in response.aiter_bytes():
                    if len(content) + len(chunk) > MAX_REFERENCE_IMAGE_BYTES:
                        return None
                    content.extend(chunk)
                if content:
                    return candidate_id, bytes(content)
        except Exception:
            return None
        return None

    results = await asyncio.gather(*(fetch(candidate) for candidate in candidates))
    downloaded.update(result for result in results if result is not None)
    return downloaded


@lru_cache(maxsize=1)
def _phash_dct_matrix():
    """Build the unnormalised DCT-II matrix used by imagehash.phash."""
    import numpy as np

    size = 32
    positions = np.arange(size)
    frequencies = np.arange(size)[:, None]
    return 2 * np.cos(
        np.pi * frequencies * (2 * positions + 1) / (2 * size)
    )


def _perceptual_hash(image_bytes: bytes | None) -> tuple[bool, ...] | None:
    """Return the same 64-bit pHash as imagehash without its SciPy dependency."""
    if not image_bytes:
        return None
    try:
        import numpy as np
        from PIL import Image

        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(image_bytes)) as image:
                width, height = image.size
                if (
                    width <= 0
                    or height <= 0
                    or width * height > MAX_REFERENCE_IMAGE_PIXELS
                ):
                    return None
                pixels = np.asarray(
                    image.convert("L").resize(
                        (32, 32),
                        Image.Resampling.LANCZOS,
                    ),
                    dtype=float,
                )
        transform = _phash_dct_matrix()
        low_frequencies = (transform @ pixels @ transform.T)[:8, :8]
        median = np.median(low_frequencies)
        return tuple(bool(value) for value in (low_frequencies > median).flat)
    except Exception:
        return None


def _phash_best_match(
    candidates: list[dict],
    photo_bytes: bytes | None,
    candidate_images: dict[str, bytes],
    trace: ScanTrace | None = None,
) -> dict | None:
    """Return a clearly separated perceptual match, otherwise abstain."""
    photo_hash = _perceptual_hash(photo_bytes)
    if photo_hash is None:
        return None

    scored: list[tuple[int, dict]] = []
    for candidate in candidates[:PHASH_CANDIDATE_LIMIT]:
        image_bytes = candidate_images.get(str(candidate.get("id") or ""))
        if not image_bytes:
            continue
        candidate_hash = _perceptual_hash(image_bytes)
        if candidate_hash is None:
            continue
        distance = sum(left != right for left, right in zip(photo_hash, candidate_hash))
        scored.append((distance, candidate))

    if len(scored) < 2:
        if trace:
            trace.record_phash(
                [
                    (distance, str(candidate.get("tcg_card_id") or ""))
                    for distance, candidate in scored
                ],
                accepted=None,
                reason="insufficient_images",
            )
        return None
    scored.sort(key=lambda pair: pair[0])
    best_distance, best_candidate = scored[0]
    runner_up_distance = scored[1][0]
    too_far = best_distance > PHASH_MAX_DISTANCE
    too_close = runner_up_distance - best_distance < PHASH_MIN_MARGIN
    accepted = None if too_far or too_close else best_candidate
    if trace:
        trace.record_phash(
            [
                (distance, str(candidate.get("tcg_card_id") or ""))
                for distance, candidate in scored
            ],
            accepted=(
                str(accepted.get("tcg_card_id") or "") if accepted else None
            ),
            reason=(
                "too_far" if too_far else "ambiguous_margin" if too_close else "accepted"
            ),
        )
    if accepted is None:
        return None
    return accepted


# Regulation marks began with Sword & Shield: the November 2019 promos in
# English and the other western languages, but Sun & Moon SM9 (December 2018)
# in Japanese, which the other Asian printings follow. A card from an older
# set has no mark, so its empty mark is known, not missing: fetching it finds
# nothing, again on every scan of that card.
FIRST_REGULATION_MARK_RELEASE = "2019-11-01"
FIRST_ASIAN_REGULATION_MARK_RELEASE = "2018-12-01"
ASIAN_PRINTING_LANGUAGES = {"ja", "ko", "zh-tw", "zh-cn", "th", "id"}


def _known_absent(card: dict, field: str) -> bool:
    release = str(card.get("_set_release_date") or "")
    if field != "regulation_mark" or not release:
        return False
    first = (
        FIRST_ASIAN_REGULATION_MARK_RELEASE
        if card.get("_lang", "en") in ASIAN_PRINTING_LANGUAGES
        else FIRST_REGULATION_MARK_RELEASE
    )
    return release < first


async def _fill_candidate_details(
    db: Session,
    candidates: list[dict],
    card_info: dict,
    *,
    limit: int = 8,
) -> None:
    """Fill only metadata needed by the deterministic ranker, local DB first."""
    targets = candidates[:limit]
    required_fields = {
        candidate_field
        for recognized_field, candidate_field in (
            ("artist", "artist"),
            ("hp", "hp"),
            ("regulation_mark", "regulation_mark"),
            ("number_total", "printed_total"),
        )
        if card_info.get(recognized_field) not in (None, "")
    }
    if not targets or not required_fields:
        return

    ids = [card["id"] for card in targets if card.get("id")]
    if ids and required_fields.intersection({"artist", "hp", "regulation_mark"}):
        rows = db.query(Card.id, Card.artist, Card.hp, Card.regulation_mark).filter(
            Card.id.in_(ids)
        ).all()
        local = {row.id: row for row in rows}
        for card in targets:
            row = local.get(card.get("id"))
            if row:
                card["artist"] = card.get("artist") or row.artist
                card["hp"] = card.get("hp") or row.hp
                card["regulation_mark"] = card.get("regulation_mark") or row.regulation_mark

    missing = [
        card
        for card in targets
        if any(
            not card.get(field) and not _known_absent(card, field)
            for field in required_fields
        )
    ]
    if not missing:
        return

    fetched: list[tuple[dict, dict]] = []

    async with httpx.AsyncClient(timeout=8) as client:
        async def fetch(card):
            tcg_id = card.get("tcg_card_id")
            language = card.get("_lang", "en")
            if not tcg_id:
                return
            try:
                response = await client.get(
                    f"https://api.tcgdex.net/v2/{language}/cards/{tcg_id}"
                )
                if response.status_code != 200:
                    return
                detail = response.json()
                fetched.append((card, detail))
                card["artist"] = card.get("artist") or detail.get("illustrator")
                card["hp"] = card.get("hp") or detail.get("hp")
                card["regulation_mark"] = (
                    card.get("regulation_mark") or detail.get("regulationMark")
                )
                official_total = ((detail.get("set") or {}).get("cardCount") or {}).get("official")
                card["printed_total"] = card.get("printed_total") or official_total
            except Exception:
                return

        await asyncio.gather(*(fetch(card) for card in missing))

    if fetched:
        _persist_fetched_details(db, fetched)


def _persist_fetched_details(db: Session, fetched: list[tuple[dict, dict]]) -> None:
    """Keep the ranker's TCGdex details so the next scan reads them locally.

    The catalogue sync leaves artist, HP and regulation mark empty for many
    cards, so every scan of them used to fetch the same details again. Only
    empty fields are filled, and only on the row of the language that was
    fetched. It runs in its own short transaction, so it never commits the
    caller's changes, and a failure costs nothing but the next refetch.
    """
    card_columns = (
        ("illustrator", Card.artist),
        ("hp", Card.hp),
        ("regulationMark", Card.regulation_mark),
    )
    try:
        with Session(bind=db.get_bind()) as writer:
            for card, detail in fetched:
                card_id = str(card.get("id") or "")
                language = card.get("_lang", "en")
                if not card_id.endswith(f"_{language}"):
                    continue
                for detail_field, column in card_columns:
                    value = detail.get(detail_field)
                    if value in (None, ""):
                        continue
                    writer.query(Card).filter(
                        Card.id == card_id, or_(column.is_(None), column == "")
                    ).update({column: str(value)}, synchronize_session=False)
                set_detail = detail.get("set") or {}
                official = (set_detail.get("cardCount") or {}).get("official")
                if set_detail.get("id") and isinstance(official, int) and official > 0:
                    writer.query(Set).filter(
                        Set.tcg_set_id == set_detail["id"],
                        Set.lang == language,
                        or_(Set.printed_total.is_(None), Set.printed_total == 0),
                    ).update({Set.printed_total: official}, synchronize_session=False)
            writer.commit()
    except Exception as exc:
        logger.debug("Could not keep fetched card details: %s", exc)


async def _api_search_fallback(
    search_language: str,
    search_name: str,
    expected_name: str,
    trace: ScanTrace | None,
) -> tuple[list[dict], bool]:
    """Live TCGdex search for a compatible local miss or missing number.

    TCGdex name search is substring-based, so results must still match the
    complete expected printed name before they can enter metadata ranking.
    Either fallback case is genuinely ambiguous: the card may not exist, the
    local sync may not have reached its set yet, or a new set may reuse a name
    that already has older local printings. Live TCGdex answers those cases
    the same way a plain catalogue lookup did before local-first search.

    Return the mapped cards and whether TCGdex supplied a meaningful answer.
    The caller can continue with candidates from other pairs, but it must not
    turn an outage across every required fallback into a false "no matches".
    """
    response_status = None
    try:
        async with httpx.AsyncClient(timeout=15) as client:
            response = await client.get(
                f"https://api.tcgdex.net/v2/{search_language}/cards",
                params={"name": search_name},
            )
        response_status = response.status_code
        if response.status_code != 200:
            reachable = (
                400 <= response.status_code < 500
                and response.status_code not in {408, 429}
            )
            if trace:
                trace.record_tcgdex(
                    language=search_language,
                    query=search_name,
                    status=response.status_code,
                    count=0 if reachable else None,
                    source="api_fallback",
                )
            return [], reachable

        api_cards = response.json()
        if trace:
            trace.record_tcgdex(
                language=search_language,
                query=search_name,
                status=response.status_code,
                count=len(api_cards) if isinstance(api_cards, list) else None,
                source="api_fallback",
            )
        if not isinstance(api_cards, list):
            return [], False
        return [
            {
                # Composite id in the same "{tcg_id}_{lang}" shape the local
                # rows already carry (Card.id), so downstream code (dedup,
                # candidate_set_ids parsing) does not need to know which
                # source a candidate came from.
                "id": f"{card.get('id')}_{search_language}",
                "tcg_card_id": card.get("id"),
                "name": card.get("name"),
                "card_type": card.get("category") or card.get("supertype"),
                "number": card.get("localId"),
                "image": f"{card.get('image')}/low.webp" if card.get("image") else None,
                "image_hd": f"{card.get('image')}/high.webp" if card.get("image") else None,
                "rarity": card.get("rarity"),
            }
            for card in api_cards
            if card.get("id")
            and _scanner_names_compatible(expected_name, card.get("name"))
        ], True
    except Exception as exc:
        if trace:
            trace.record_tcgdex(
                language=search_language,
                query=search_name,
                status=response_status,
                count=None,
                error=type(exc).__name__,
                source="api_fallback",
            )
        return [], False


ENGLISH_FALLBACK_MIN_CANDIDATES = 3
ENGLISH_FALLBACK_TOTAL_CANDIDATE_LIMIT = ENGLISH_FALLBACK_MIN_CANDIDATES * 2


def _digital_set_ids(db: Session) -> set[str]:
    """Return TCG set IDs marked digital, including legacy Set.id records."""
    result: set[str] = set()
    for tcg_set_id, set_id in db.query(Set.tcg_set_id, Set.id).filter(
        Set.is_digital.is_(True)
    ):
        if tcg_set_id:
            result.add(str(tcg_set_id))
        elif set_id:
            legacy_tcg_set_id, _ = strip_lang_suffix(set_id)
            if legacy_tcg_set_id:
                result.add(legacy_tcg_set_id)
    return result


ARTWORK_CANDIDATES_ENABLED = os.environ.get("ARTWORK_CANDIDATES_ENABLED", "0").strip().lower() in {
    "1", "true", "yes", "on"
}
ARTWORK_CANDIDATE_LIMIT = 5


def _artwork_candidates_enabled() -> bool:
    return ARTWORK_CANDIDATES_ENABLED


async def _append_artwork_candidates(
    db: Session,
    candidates: list[dict],
    photo_bytes: bytes | None,
    card_info: dict,
    *,
    limit: int = ARTWORK_CANDIDATE_LIMIT,
) -> int:
    """Add candidates from the artwork channel, if it is enabled and present.

    A second, text-free source: the photo is embedded and matched against catalogue
    images. It exists because a single misread character can empty the name search,
    and no amount of name handling recovers a card whose name was not read at all.

    Added candidates are ordinary candidates: ranking, uniqueness and acceptance
    rules decide what becomes of them, so this cannot make an unconfirmed match
    easier to accept — it only widens the candidate set.
    """
    if not photo_bytes:
        return 0
    if not artwork_index_available():
        return 0
    try:
        hits = await asyncio.to_thread(artwork_search, photo_bytes, limit=limit)
    except Exception:
        return 0
    if not hits:
        return 0

    existing = {card.get("id") for card in candidates}
    wanted = [card_id for card_id, _score in hits if card_id not in existing]
    if not wanted:
        return 0
    rows = (
        db.query(Card)
        .filter(Card.tcg_card_id.in_(wanted))
        .with_entities(
            Card.id, Card.tcg_card_id, Card.name, Card.supertype, Card.number,
            Card.images_small, Card.images_large, Card.rarity, Card.lang,
        )
        .all()
    )
    by_card_id = {row.tcg_card_id: row for row in rows}
    added: list[dict] = []
    for card_id, _score in hits:
        row = by_card_id.get(card_id)
        if row is None or row.id in existing:
            continue
        existing.add(row.id)
        added.append(
            {
                "id": row.id,
                "tcg_card_id": row.tcg_card_id,
                "name": row.name,
                "card_type": row.supertype,
                "set": None,
                "number": row.number,
                "image": row.images_small,
                "image_hd": row.images_large,
                "rarity": row.rarity,
                "lang": row.lang,
                "_lang": row.lang,
                "_number_extra": False,
                "_gallery_alternative": False,
                "_artwork_candidate": True,
            }
        )
    if not added:
        return 0
    await _fill_candidate_details(db, added, card_info)
    candidates.extend(added)
    return len(added)


async def _search_and_rank_candidates(
    db: Session,
    card_info: dict,
    trace: ScanTrace | None = None,
    *,
    catalogue_fallback_budget: CatalogueFallbackBudget | None = None,
) -> tuple[list[dict], int]:
    fallback_budget = catalogue_fallback_budget or CatalogueFallbackBudget()
    card_name = re.sub(r"\s+", " ", str(card_info.get("name") or "").strip())
    card_name_en = (
        re.sub(r"\s+", " ", str(card_info.get("name_en") or card_name).strip())
        or card_name
    )
    if not card_name:
        raise HTTPException(status_code=422, detail="Kartenname konnte nicht erkannt werden.")

    simple_name = _simplify_name(card_name)
    simple_name_en = _simplify_name(card_name_en)
    language = normalize_tcgdex_language(card_info.get("language", "en"))
    if not is_supported_tcgdex_language(language):
        language = "en"
    search_pairs = [(language, simple_name)]
    if simple_name != card_name:
        search_pairs.append((language, card_name))
    if language != "en":
        search_pairs.append(("en", simple_name_en))
        if simple_name_en != card_name_en:
            search_pairs.append(("en", card_name_en))

    target_number = normalize_scanner_card_number(card_info.get("number_local"))
    candidates = []
    candidate_keys = set()
    native_candidate_count = 0
    fallback_attempts = 0
    reachable_fallbacks = 0
    digital_set_ids: set[str] | None = None
    for search_language, search_name in search_pairs:
        if len(candidates) >= 15:
            break
        is_english_fallback = language != "en" and search_language == "en"
        if is_english_fallback:
            # name_en is an AI translation rather than text read directly
            # from the card. Use it only when native-language search is thin,
            # and cap the total review grid so noisy translated matches cannot
            # bury the native candidates already found.
            if native_candidate_count >= ENGLISH_FALLBACK_MIN_CANDIDATES:
                break
            if len(candidates) >= ENGLISH_FALLBACK_TOTAL_CANDIDATE_LIMIT:
                break
        expected_name = card_name if search_language == language else card_name_en
        total_row_ids = set()
        try:
            name_filters = [
                condition
                for term in _name_search_terms(search_name)
                if (condition := accent_insensitive_contains(db, Card.name, term)) is not None
            ]
            normalized_name_filter = accent_insensitive_contains(
                db,
                _normalized_name_search_column(Card.name),
                _name_search_key(search_name),
            )
            if normalized_name_filter is not None:
                name_filters.append(normalized_name_filter)
            # A catalogue name can carry extra words the card shows as part of
            # the name: the read "Growing Energy" is printed as "Growing Grass
            # Energy". Requiring every read token is a recall-only relaxation;
            # ranking and the uniqueness decision still do the accepting.
            tokens = re.findall(r"[^\W_]+", search_name, flags=re.UNICODE)
            if len(tokens) >= 2 and all(len(token) >= 3 for token in tokens):
                token_conditions = [
                    accent_insensitive_contains(db, Card.name, token)
                    for token in tokens
                ]
                if all(condition is not None for condition in token_conditions):
                    name_filters.append(and_(*token_conditions))
            name_filter = or_(*name_filters) if name_filters else None
            if name_filter is None:
                rows = []
            else:
                if digital_set_ids is None:
                    digital_set_ids = _digital_set_ids(db)
                local_filters = [
                    Card.tcg_card_id.isnot(None),
                    # Existing upgraded databases may still contain NULL here.
                    # database.py treats NULL and false as catalogue rows, while
                    # true is always a user-created card and must not be a candidate.
                    Card.is_custom.isnot(True),
                    Card.is_digital.isnot(True),
                    Card.lang == search_language,
                    name_filter,
                ]
                if digital_set_ids:
                    local_filters.append(
                        or_(Card.set_id.is_(None), ~Card.set_id.in_(digital_set_ids))
                    )
                local_query = db.query(Card).filter(*local_filters)
                rows = []
                matching_rows = []
                gallery_rows = []
                projected_rows = local_query.with_entities(
                    Card.id,
                    Card.tcg_card_id,
                    Card.name,
                    Card.supertype,
                    Card.number,
                    Card.images_small,
                    Card.images_large,
                    Card.rarity,
                    Card.custom_image_url,
                    Card.set_id,
                ).order_by(Card.id)
                # The baseline window is the first rows by id, so a card whose
                # number was misread (a Pokedex "No. 0735" for 177) is only
                # found by luck among a name's dozens of printings. The read
                # set size is nearly as reliable as the number (98.7% against
                # 99.1% on confirmed scans), so printings from sets of that
                # size join as extras; ranking still decides between them.
                total_rows = []
                total_set_ids = set()
                read_total = _normalize_printed_total(card_info.get("number_total"))
                if read_total and read_total.isdigit():
                    total_set_ids = {
                        sid for (sid,) in db.query(Set.tcg_set_id).filter(
                            Set.printed_total == int(read_total), Set.lang == search_language
                        ).all()
                    }
                for row in projected_rows.yield_per(200):
                    # Two differently-named printings of one card share a name
                    # base and a collector number; the qualifier is the only
                    # thing separating them, so it must agree when both print one.
                    if not _qualifiers_compatible(card_name, row.name):
                        continue
                    if not _scanner_names_compatible(expected_name, row.name):
                        # A single misread character ("Latos" for "Latios") must
                        # not hide the card when the collector number is exact.
                        if not (
                            target_number
                            and normalize_scanner_card_number(row.number) == target_number
                            and (
                                _fuzzy_names_compatible(expected_name, row.name)
                                or _names_token_superset(expected_name, row.name)
                            )
                        ):
                            continue
                    if len(rows) < SEARCH_CANDIDATE_QUERY_LIMIT:
                        rows.append(row)
                    if row.set_id in total_set_ids and len(total_rows) < TOTAL_MATCH_POOL_LIMIT:
                        total_rows.append(row)
                    if (
                        target_number
                        and normalize_scanner_card_number(row.number) == target_number
                        and len(matching_rows) < 12
                    ):
                        matching_rows.append(row)
                    elif (
                        _gallery_number_match(row.number, target_number)
                        and len(gallery_rows) < GALLERY_ALTERNATIVE_LIMIT
                    ):
                        gallery_rows.append(row)

                    # Once all bounded windows are full, later rows cannot
                    # change the selected local candidates.
                    if (
                        len(rows) >= SEARCH_CANDIDATE_QUERY_LIMIT
                        and (not total_set_ids or len(total_rows) >= TOTAL_MATCH_POOL_LIMIT)
                        and (not target_number or len(matching_rows) >= 12)
                        and (not target_number or len(gallery_rows) >= GALLERY_ALTERNATIVE_LIMIT)
                    ):
                        break

                total_rows = _nearest_numbers(total_rows, target_number)[:TOTAL_MATCH_ROW_LIMIT]

                if _name_is_generic(card_name):
                    # "Basic Energy" identifies no particular card; let the
                    # number and set decide instead of the class words.
                    rows = []
                    matching_rows = []
                    gallery_rows = []
                    total_rows = []
                present_ids = {row.id for row in rows}
                rows.extend(
                    row
                    for row in matching_rows
                    if row.id not in present_ids
                )
                rows = rows[:SEARCH_CANDIDATE_QUERY_LIMIT + 4]
                # Number-first retrieval, but only when the model read no name
                # at all. A printed collector number is globally meaningful, so
                # a blurred photo that yields "001" and nothing else should
                # still produce a reviewable candidate list. It deliberately
                # does not fire when a *different* name was read: ranking does
                # not compare names, so admitting a number-collision row
                # ("Mewtwo" for a scan of "Mew", both #4) could auto-file the
                # wrong card.
                # Fires when nothing was read, and also when a read name found
                # no candidate at all: a single misread letter ("Latos" for
                # "Latios") must not hide a card whose collector number is exact.
                # In that case the row must still be name-plausible, so a
                # number collision with a different species stays out.
                if target_number and (not expected_name or not rows):
                    number_variants = {
                        target_number,
                        target_number.zfill(2),
                        target_number.zfill(3),
                    }
                    number_filters = [
                        Card.tcg_card_id.isnot(None),
                        Card.is_custom.isnot(True),
                        Card.is_digital.isnot(True),
                        Card.lang == search_language,
                        Card.number.in_(sorted(number_variants)),
                    ]
                    # A read set code picks the right printing before the row
                    # limit can drop it; without it, "018" collects a dozen
                    # unrelated cards and the real one may never be fetched.
                    read_code = str(card_info.get("set_code") or "").strip().casefold()
                    set_filter = None
                    if read_code:
                        set_ids = [
                            row.id for row in db.query(Set).filter(
                                func.lower(Set.abbreviation) == read_code
                            ).all()
                        ]
                        # Card rows and set rows do not always share an id
                        # ("sve" vs "sve_en"), so match the TCGdex id prefix too.
                        set_filter = or_(
                            Card.set_id.in_(set_ids) if set_ids else None,
                            func.lower(Card.tcg_card_id).startswith(f"{read_code}-"),
                        )
                    if digital_set_ids:
                        number_filters.append(
                            or_(Card.set_id.is_(None), ~Card.set_id.in_(digital_set_ids))
                        )
                    def _number_rows(filters):
                        found = []
                        for row in (
                            db.query(Card)
                            .filter(*filters)
                            .with_entities(
                                Card.id,
                                Card.tcg_card_id,
                                Card.name,
                                Card.supertype,
                                Card.number,
                                Card.images_small,
                                Card.images_large,
                                Card.rarity,
                                Card.custom_image_url,
                            )
                            .order_by(Card.id)
                            .yield_per(200)
                        ):
                            if row.id in present_ids:
                                continue
                            if normalize_scanner_card_number(row.number) != target_number:
                                continue
                            if expected_name and not _name_is_generic(card_name) and not (
                                _qualifiers_compatible(card_name, row.name)
                                and (
                                    _scanner_names_compatible(search_name, row.name)
                                    or _fuzzy_names_compatible(search_name, row.name)
                                    or _names_token_superset(search_name, row.name)
                                )
                            ):
                                continue
                            found.append(row)
                            if len(found) >= NUMBER_FIRST_ROW_LIMIT:
                                break
                        return found

                    present_ids = {row.id for row in rows}
                    if set_filter is not None:
                        number_rows = _number_rows(number_filters + [set_filter])
                        # A misread set code must not hide the card: fall back to
                        # the unfiltered number search when the filter finds none.
                        if not number_rows:
                            number_rows = _number_rows(number_filters)
                    else:
                        number_rows = _number_rows(number_filters)
                    for row in number_rows:
                        rows.append(row)
                        present_ids.add(row.id)
                # Gallery printings with the same digits stay available even
                # when a plain printing matches: the prefix may be what the
                # photo lost.
                present_ids = {row.id for row in rows}
                rows.extend(row for row in gallery_rows if row.id not in present_ids)
                total_row_ids = {row.id for row in total_rows}
                present_ids = {row.id for row in rows}
                rows.extend(row for row in total_rows if row.id not in present_ids)
        except Exception as exc:
            if trace:
                trace.record_tcgdex(
                    language=search_language,
                    query=search_name,
                    status=None,
                    count=None,
                    error=type(exc).__name__,
                )
            raise

        cards = [
            {
                "id": row.id,
                "tcg_card_id": row.tcg_card_id,
                "name": row.name,
                "card_type": row.supertype,
                "number": row.number,
                # A catalogue row without TCGdex artwork may still have a
                # custom image; the downloader only fetches trusted hosts.
                "image": row.images_small or row.custom_image_url,
                "image_hd": row.images_large or row.custom_image_url,
                "rarity": row.rarity,
            }
            for row in rows
        ]
        if trace:
            trace.record_tcgdex(
                language=search_language,
                query=search_name,
                status=200,
                count=len(cards),
            )

        # A reused name can already have many local printings while the
        # newly released printing is not synced yet. With a recognized
        # collector number, the local result is therefore sufficient only
        # when at least one name-compatible row actually has that number.
        # The live result is appended so the bounded selector retains the
        # local baseline and promotes matching new printings from fallback.
        local_has_number_match = bool(target_number and any(
            normalize_scanner_card_number(card.get("number")) == target_number
            for card in cards
        ))
        if not cards or (target_number and not local_has_number_match):
            # The live search is a substring match too: try separator and
            # qualifier variants, then a longest-token fallback, until one
            # returns compatible cards. Bound all serial catalogue requests
            # for this scan by count and wall-clock time.
            fallback_cards, fallback_reachable = [], False
            for term in _name_search_terms(search_name, include_token_fallback=True):
                remaining_timeout = fallback_budget.reserve_request()
                if remaining_timeout is None:
                    break
                try:
                    term_cards, term_reachable = await asyncio.wait_for(
                        _api_search_fallback(
                            search_language, term, expected_name, trace
                        ),
                        timeout=remaining_timeout,
                    )
                except asyncio.TimeoutError:
                    break
                fallback_reachable = fallback_reachable or term_reachable
                if term_reachable:
                    fallback_budget.any_reachable = True
                if term_cards:
                    fallback_cards = term_cards
                    break
                if not term_reachable:
                    break
            fallback_attempts += 1
            if fallback_reachable:
                reachable_fallbacks += 1
            if digital_set_ids is None:
                digital_set_ids = _digital_set_ids(db)
            cards.extend(
                card for card in fallback_cards
                if str(card.get("tcg_card_id") or "").rsplit("-", 1)[0] not in digital_set_ids
                # Sets that are not synced locally: TCGdex serves digital-only
                # (TCG Pocket) artwork under the "tcgp" series path.
                and "/tcgp/" not in str(card.get("image") or "")
            )

        selected_cards = select_search_candidates(
            cards,
            card_info.get("number_local"),
            number_field="number",
        )
        # The selector keeps a baseline window plus exact number hits. Gallery
        # printings of a prefix-less read are retained as flagged alternatives.
        # Printings from a set of the read size stay too (see total_rows).
        chosen = {card.get("id") for card in selected_cards}
        total_extras = [
            card for card in cards
            if card.get("id") in total_row_ids and card.get("id") not in chosen
        ]
        for card in total_extras:
            card["_number_extra"] = True
        selected_cards = list(selected_cards) + total_extras
        if target_number:
            chosen = {card.get("id") for card in selected_cards}
            alternatives = [
                card for card in cards
                if card.get("id") not in chosen
                and _gallery_number_match(card.get("number"), target_number)
            ][:GALLERY_ALTERNATIVE_LIMIT]
            for card in alternatives:
                card["_number_extra"] = True
            selected_cards = list(selected_cards) + alternatives
            for card in selected_cards:
                if _gallery_number_match(card.get("number"), target_number):
                    card["_gallery_alternative"] = True
        if is_english_fallback:
            # The fallback has a tighter total cap than native search. Put an
            # exact collector-number hit first so the cap cannot discard it
            # behind the baseline name matches selected above.
            selected_cards, _ = prioritize_cards_by_number(
                selected_cards,
                card_info.get("number_local"),
                number_field="number",
            )
        for card in selected_cards:
            if (
                is_english_fallback
                and len(candidates) >= ENGLISH_FALLBACK_TOTAL_CANDIDATE_LIMIT
            ):
                break
            card_id = card.get("id")
            if not card_id:
                continue
            candidate_key = (card_id, search_language)
            if candidate_key in candidate_keys:
                continue
            candidate_keys.add(candidate_key)
            candidates.append({
                "id": card_id,
                "tcg_card_id": card.get("tcg_card_id"),
                "name": card.get("name"),
                "card_type": card.get("card_type"),
                "set": None,
                "number": card.get("number"),
                "image": card.get("image"),
                "image_hd": card.get("image_hd"),
                "rarity": card.get("rarity"),
                "lang": search_language,
                "_lang": search_language,
                "_number_extra": bool(card.get("_number_extra")),
                "_gallery_alternative": bool(card.get("_gallery_alternative")),
            })
            if not is_english_fallback:
                native_candidate_count += 1

    if (
        not candidates
        and fallback_attempts
        and not reachable_fallbacks
        and not fallback_budget.any_reachable
    ):
        raise CatalogueUnavailableHTTPException()

    candidate_set_ids = {
        tcg_card_id.rsplit("-", 1)[0]
        for candidate in candidates
        if "-" in (tcg_card_id := candidate.get("tcg_card_id", ""))
    }
    local_sets = {}
    if candidate_set_ids:
        rows = db.query(Set).filter(Set.tcg_set_id.in_(candidate_set_ids)).all()
        local_sets = {(row.tcg_set_id, row.lang): row for row in rows}
    for candidate in candidates:
        tcg_card_id = candidate.get("tcg_card_id", "")
        if "-" not in tcg_card_id:
            continue
        set_id = tcg_card_id.rsplit("-", 1)[0]
        language = candidate.get("_lang", "en")
        local_set = local_sets.get((set_id, language))
        if local_set:
            candidate["set"] = local_set.name
            candidate["set_abbreviation"] = local_set.abbreviation
            candidate["printed_total"] = local_set.printed_total or None
            candidate["_set_release_date"] = local_set.release_date

    seen = set()
    deduped = []
    for candidate in candidates:
        key = (candidate.get("id"), candidate.get("_lang", "en"))
        if key not in seen:
            seen.add(key)
            deduped.append(candidate)

    # Details are fetched for the first few candidates only, so rank before
    # fetching: otherwise a late extra (a printing of the read set size) is
    # never filled in and cannot win on artist or HP.
    deduped.sort(key=lambda card: _candidate_rank_key(card_info, card))
    await _fill_candidate_details(db, deduped, card_info)
    deduped.sort(key=lambda card: _candidate_rank_key(card_info, card))
    _apply_printed_total_mismatch(card_info, deduped)
    number_match_count = sum(
        1
        for card in deduped
        if _identity_signal(card_info.get("number_local"), card.get("number"), _numbers_match) == 0
    )
    if trace:
        trace.record_prefilter(
            card_info.get("number_local"),
            number_match_count,
            len(deduped),
        )
        trace.record_candidates(deduped, lambda card: _candidate_rank_key(card_info, card))
    return deduped, number_match_count


def _number_is_dex_misread(db: Session, card_info: dict, candidates: list[dict]) -> bool:
    """Whether the read collector number is the species' Pokedex number.

    Cards print the Pokedex number too ("NO. 004" in an XY flavour box,
    "0735" on Scarlet & Violet cards), and the model sometimes copies it as
    the collector number. Suspect that only when it equals the National
    Pokedex number of the read species and no candidate agrees on both number
    and printed total; a real collector number that happens to equal the
    Pokedex number (Charmander 4/18) still has a candidate matching both.
    """
    number = str(card_info.get("number_local") or "").strip()
    if not number.isdigit() or not _normalize_printed_total(card_info.get("number_total")):
        return False
    if any(
        _candidate_rank_key(card_info, card)[0] == 0 and _candidate_rank_key(card_info, card)[2] == 0
        for card in candidates
    ):
        return False
    ids = [
        card.get("id") for card in candidates
        if card.get("id") and _scanner_names_compatible(card_info.get("name"), card.get("name"))
    ]
    if not ids:
        return False
    dex = set()
    for (values,) in db.query(Card.dex_ids).filter(Card.id.in_(ids)).all():
        for value in values or []:
            try:
                dex.add(int(value))
            except (TypeError, ValueError):
                pass
    return int(number) in dex


async def match_card_info(
    db: Session,
    card_info: dict,
    *,
    api_key: str | None = None,
    image_b64: str | None = None,
    mime_type: str | None = None,
    allow_visual_verification: bool = False,
    photo_bytes: bytes | None = None,
    trace: ScanTrace | None = None,
    provider: ScanProvider | None = None,
    request_timeout_seconds: int = DEFAULT_SCANNER_REQUEST_TIMEOUT_SECONDS,
    prewarm_candidates: bool = False,
    catalogue_fallback_budget: CatalogueFallbackBudget | None = None,
    quality: ScanQuality | None = None,
) -> dict:
    """Shared deterministic matcher for both individual and composite scans.

    provider defaults to Gemini so existing callers, including the tests, behave
    exactly as before.
    """
    provider = provider or ScanProvider(GEMINI)
    card_info = normalize_recognized_card_info(card_info)
    candidates, number_match_count = await _search_and_rank_candidates(
        db,
        card_info,
        trace,
        catalogue_fallback_budget=catalogue_fallback_budget,
    )
    if _number_is_dex_misread(db, card_info, candidates):
        # Search again as if no number had been read. Pokemon 151 numbers its
        # cards by Pokedex number, so a misread total alone can look the same;
        # keep the retry only when its top card agrees on the illustrator and
        # no card with the read number does.
        retry_info = {
            **card_info,
            "number_local": None,
            "number": None,
            "_number_read_as_dex": card_info.get("number_local"),
        }
        retry, retry_count = await _search_and_rank_candidates(
            db,
            retry_info,
            trace,
            catalogue_fallback_budget=catalogue_fallback_budget,
        )
        number, artist = 0, 5  # _candidate_rank_key's order
        if (
            retry
            and _candidate_rank_key(retry_info, retry[0])[artist] == 0
            and not any(
                key[number] == 0 and key[artist] == 0
                for key in (_candidate_rank_key(card_info, card) for card in candidates)
            )
        ):
            card_info, candidates, number_match_count = retry_info, retry, retry_count
    if _artwork_candidates_enabled() and photo_bytes:
        await _append_artwork_candidates(db, candidates, photo_bytes, card_info)
    confident, decision = _metadata_decision(card_info, candidates)

    top_candidates = retain_ranked_candidates(candidates)
    can_compare = sum(1 for card in top_candidates if card.get("image")) >= 2
    if photo_bytes is None and image_b64:
        try:
            photo_bytes = base64.b64decode(image_b64, validate=True)
        except (ValueError, TypeError):
            photo_bytes = None

    should_try_phash = not confident and can_compare and bool(photo_bytes)
    should_try_visual = (
        allow_visual_verification
        and not confident
        and can_compare
        # A credential is required only where the provider requires one. A local
        # endpoint has no key by design, so testing the key here would silently
        # disable this for exactly the setups the toggle exists for.
        and (bool(api_key) or not provider.requires_credential())
        and bool(image_b64)
        and bool(mime_type)
    )
    if should_try_phash or should_try_visual:
        try:
            # Reference-image hosts keep their short download timeout. A user
            # choosing a slower AI response budget must not make external image
            # downloads hang for the same duration.
            async with httpx.AsyncClient(timeout=20) as download_client:
                candidate_images = await _download_candidate_images(
                    download_client,
                    top_candidates[:PHASH_CANDIDATE_LIMIT],
                )
                if should_try_phash:
                    try:
                        winner = _phash_best_match(
                            top_candidates,
                            photo_bytes,
                            candidate_images,
                            trace,
                        )
                        if (
                            winner is not None
                            and 2 not in _candidate_rank_key(card_info, winner)
                        ):
                            candidates.remove(winner)
                            candidates.insert(0, winner)
                            confident = True
                            decision = "phash"
                        elif winner is not None and trace:
                            trace.reject_phash("metadata_contradiction")
                    except Exception as exc:
                        logger.warning("pHash matching failed (non-blocking): %s", exc)

                if not confident and should_try_visual:
                    candidate_images = await _download_candidate_images(
                        download_client,
                        top_candidates,
                        candidate_images,
                    )
                    shown_candidate_ids: set[str] = set()
                    parts = [
                        {"text": "Here is the original card photo:"},
                        image_part(mime_type, image_b64),
                        {"text": (
                            "Choose the matching candidate using artwork and printed "
                            "identity details. Respond with only its letter, or 0 if "
                            "none match.\n"
                        )},
                    ]
                    labels = _candidate_labels(len(top_candidates))
                    for label, candidate in zip(labels, top_candidates):
                        parts.append({"text": (
                            f"\nCandidate {label}: {candidate.get('name', '?')} "
                            f"#{candidate.get('number', '?')}"
                        )})
                        candidate_bytes = candidate_images.get(
                            str(candidate.get("id") or "")
                        )
                        candidate_mime = _reference_image_mime(candidate_bytes)
                        if candidate_mime:
                            parts.append(image_part_from_bytes(candidate_mime, candidate_bytes))
                            shown_candidate_ids.add(str(candidate.get("id") or ""))
                        else:
                            parts.append({"text": " (image unavailable)"})

                    async with httpx.AsyncClient(
                        timeout=request_timeout_seconds
                    ) as vision_client:
                        response_text, _visual_usage = await provider.generate_text(
                            vision_client,
                            api_key,
                            parts,
                            max_attempts=2,
                            timeout_seconds=request_timeout_seconds,
                        )
                    pick_match = _CANDIDATE_PICK.search(response_text)
                    selected_position = (
                        _CANDIDATE_LABELS.index(pick_match.group(1).upper()) + 1
                        if pick_match else None
                    )
                    if trace:
                        trace.record_visual_verification(
                            raw_response=response_text,
                            selected=selected_position,
                        )
                    if pick_match:
                        pick = selected_position
                        # A candidate shown as "(image unavailable)" cannot win
                        # a visual comparison the model could not make.
                        if 1 <= pick <= len(top_candidates) and (
                            str(top_candidates[pick - 1].get("id") or "") in shown_candidate_ids
                        ):
                            picked = top_candidates[pick - 1]
                            # A visual comparison of near-identical artwork must not
                            # overrule metadata the model already read: if the pick
                            # contradicts the printed number, set, total or
                            # regulation mark, keep it for review instead of
                            # accepting a card the evidence contradicts.
                            if 2 in _candidate_rank_key(card_info, picked):
                                if trace:
                                    trace.record_error(
                                        "visual pick contradicted read metadata"
                                    )
                            else:
                                winner = picked
                                candidates.remove(winner)
                                candidates.insert(0, winner)
                                confident = True
                            # Unchanged for Gemini: this value is persisted in
                            # diagnostics and asserted by the existing tests.
                            decision = (
                                "gemini_visual" if provider.is_gemini
                                else f"{provider.name}_visual"
                            )
        except Exception as exc:
            logger.warning("Visual matching failed (non-blocking): %s", exc)

    # A blurred photo can carry one confidently misread digit, and a single
    # confirmed signal is not enough to accept on when the image itself is known
    # to be degraded: such scans go to review with a retake hint instead.
    if confident and candidates and quality is not None and quality.is_blurred:
        if len(_confirmed_identity_signals(card_info, candidates[0])) < 2:
            confident = False
            decision = None

    public_matches = [
        {
            key: value for key, value in card.items()
            if key not in ("_number_extra", "_gallery_alternative", "_set_release_date")
        }
        for card in retain_ranked_candidates(candidates)
    ]

    # Warm the review's first clicks while the reviewer is still working
    # through the rest of the batch. Fired rather than awaited, and against
    # its own database session (see prewarm_candidate_images), so a slow or
    # failing CDN fetch here can never add latency to recognition itself.
    if public_matches and prewarm_candidates:
        try:
            task = asyncio.create_task(prewarm_candidate_images(public_matches))
            _candidate_prewarm_tasks.add(task)
            task.add_done_callback(_candidate_prewarm_tasks.discard)
        except RuntimeError:
            # No running event loop (e.g. certain sync test harnesses) — a
            # cold cache on first review is the only consequence.
            pass

    if trace:
        selected = (
            str(candidates[0].get("tcg_card_id") or "")
            if confident and candidates
            else None
        )
        trace.record_decision(decision or "undecided", selected or None)
    return {
        "recognized": card_info,
        "matches": public_matches,
        "_number_match_count": number_match_count,
        "_identity_confident": confident,
        "_identity_decision": decision,
        # Retrieval produced nothing at all, so the review UI has nothing to
        # show and the item would otherwise disappear silently. The hint is
        # annotation only; the user still decides what to do with the photo.
        "_no_candidates": not public_matches,
        **(
            {
                "_recovery_hint": (
                    "recapture_sharper"
                    if quality is not None and quality.is_blurred
                    else "manual_review"
                )
            }
            if not public_matches
            else {}
        ),
        "_quality": quality.as_dict() if quality is not None else None,
    }


async def _recognize_with_provider(
    db: Session,
    user_id: int,
    image_bytes: bytes,
    content_type: str,
    provider: ScanProvider,
    *,
    trace: ScanTrace | None = None,
    prewarm_candidates: bool = False,
    on_recognized: Callable[[dict], None] | None = None,
    think: bool = False,
    request_timeout_seconds: int | None = None,
) -> dict:
    """Recognize one already-sanitized image with an explicit provider."""
    if request_timeout_seconds is None:
        request_timeout_seconds = resolve_scanner_request_timeout(
            db, user_id, provider.name
        )
    capability_mode = require_scanner_capability_mode(
        db, user_id, provider.name, provider.model()
    )
    api_key = provider.credential(db, user_id)
    if trace:
        trace.add_secret(api_key)
    if provider.requires_credential() and not api_key:
        if trace:
            trace.record_error(f"No {provider.name} API key is configured.")
        raise HTTPException(
            status_code=400,
            detail=provider.missing_credential_message(),
        )

    # Deterministic preflight. Failure here must never block a scan that would
    # otherwise have worked, so any decode problem simply skips the preflight.
    quality = None
    try:
        quality = assess_image_quality(image_bytes)
    except Exception as exc:
        # The input was already decoded by sanitize_image_bytes, so this is an
        # unexpected (and annotation-only) failure rather than a bad upload.
        logger.info(
            "Scan quality preflight unavailable: %s", type(exc).__name__
        )

    rotation_applied = False
    if quality is not None and quality.orientation in ROTATION_ORIENTATIONS:
        try:
            image_bytes = correct_orientation(image_bytes, quality.orientation)
            rotation_applied = True
        except Exception as exc:
            logger.warning(
                "Orientation correction failed (non-blocking): %s",
                type(exc).__name__,
            )
    if trace and quality is not None:
        trace.record_quality(
            orientation=quality.orientation,
            sharpness=quality.sharpness,
            is_blurred=quality.is_blurred,
            rotation_applied=rotation_applied,
        )

    image_b64 = base64.b64encode(image_bytes).decode()
    # The model call can take minutes (a local vision model, or the longest
    # selectable timeout); no pooled connection is held idle through it.
    release_idle_connection(db)
    try:
        async with httpx.AsyncClient(timeout=request_timeout_seconds) as client:
            response_text, usage = await provider.generate_text(
                client,
                api_key,
                [text_part(RECOGNIZE_PROMPT), image_part(content_type, image_b64)],
                think=think,
                timeout_seconds=request_timeout_seconds,
            )
        response_text = response_text.strip()
        if trace:
            trace.record_extraction(
                prompt=RECOGNIZE_PROMPT,
                raw_response=response_text,
                usage=usage,
            )
        card_info = normalize_recognized_card_info(_first_json_value(response_text, "{"))
        if trace:
            trace.record_extraction(parsed=card_info)
    except HTTPException as exc:
        if trace:
            trace.record_error(str(exc.detail))
        raise
    except Exception as exc:
        if trace:
            trace.record_error(f"Recognition parsing failed: {type(exc).__name__}")
        raise HTTPException(status_code=500, detail=f"Erkennung fehlgeschlagen: {exc}")

    if on_recognized:
        on_recognized(card_info)

    try:
        return await match_card_info(
            db,
            card_info,
            api_key=api_key,
            image_b64=image_b64,
            mime_type=content_type,
            allow_visual_verification=(
                capability_mode != SCANNER_CAPABILITY_DEGRADED
            ),
            photo_bytes=image_bytes,
            trace=trace,
            provider=provider,
            request_timeout_seconds=request_timeout_seconds,
            prewarm_candidates=prewarm_candidates,
            quality=quality,
        )
    except HTTPException as exc:
        if trace:
            trace.record_error(str(exc.detail))
        raise
    except Exception as exc:
        if trace:
            trace.record_error(f"Candidate matching failed: {type(exc).__name__}")
        raise


async def recognize_sanitized_card(
    db: Session,
    user_id: int,
    image_bytes: bytes,
    content_type: str,
    *,
    trace: ScanTrace | None = None,
    prewarm_candidates: bool = False,
    on_recognized: Callable[[dict], None] | None = None,
    rate_limit_priority: str = "interactive",
) -> dict:
    """Recognize one already-sanitized image for direct and queued scans.

    Retries with Gemini when the user's configured provider is OpenAI-
    compatible, opted in to the fallback setting, and could not confidently
    identify the card on its own — see gemini_fallback_enabled(). Gemini's
    own extraction runs from scratch rather than reusing the first attempt's
    fields, so a weaker provider's misreadings never carry over into the
    fallback attempt.
    """
    provider = get_provider(db, user_id)

    def notify_recognized(card_info: dict, *, fallback_used: bool, by) -> None:
        card_info["_gemini_fallback_used"] = fallback_used
        card_info.setdefault("_scanner", scanner_stamp(by))
        if on_recognized:
            on_recognized(card_info)

    result = await _recognize_with_provider(
        db,
        user_id,
        image_bytes,
        content_type,
        provider,
        trace=trace,
        prewarm_candidates=prewarm_candidates,
        on_recognized=lambda card_info: notify_recognized(
            card_info, fallback_used=False, by=provider
        ),
    )
    if result.get("recognized") is not None:
        result["recognized"]["_gemini_fallback_used"] = False
        result["recognized"].setdefault("_scanner", scanner_stamp(provider))

    if provider.is_gemini or result.get("_identity_confident"):
        return result

    # Reasoning fallback (OpenAI-compatible providers only): the local model
    # reads small identity text far more reliably while thinking, so a second
    # pass with reasoning enabled can recover a low-quality photo the first
    # pass could not identify. Gated by a per-user setting; only the extraction
    # re-runs and the deterministic matcher is unchanged.
    try:
        if thinking_fallback_enabled(db, user_id):
            def notify_thinking(card_info: dict) -> None:
                card_info["_thinking_fallback_used"] = True
                if on_recognized:
                    on_recognized(card_info)

            thinking_result = await _recognize_with_provider(
                db,
                user_id,
                image_bytes,
                content_type,
                provider,
                trace=trace,
                prewarm_candidates=prewarm_candidates,
                on_recognized=notify_thinking if on_recognized else None,
                think=True,
                request_timeout_seconds=THINKING_FALLBACK_TIMEOUT_SECONDS,
            )
            if thinking_result.get("recognized") is not None:
                thinking_result["recognized"]["_thinking_fallback_used"] = True
            if thinking_result.get("_identity_confident"):
                return thinking_result
    except Exception as exc:
        logger.warning(
            "Thinking fallback recognition failed (non-blocking): %s",
            type(exc).__name__,
        )

    fallback_trace = None

    def restore_primary_recognition() -> None:
        if not on_recognized or result.get("recognized") is None:
            return
        try:
            on_recognized(result["recognized"])
        except Exception as exc:
            logger.warning(
                "Could not restore the primary recognition cache: %s",
                type(exc).__name__,
            )

    try:
        if not gemini_fallback_enabled(db, user_id):
            return result
        if not get_gemini_key(db, user_id=user_id):
            # Opted in but never configured a key: nothing to fall back to,
            # and not this function's place to tell the user that mid-scan.
            return result

        fallback_model = resolve_model(db, user_id, GEMINI)
        if not fallback_model:
            return result
        fallback_provider = ScanProvider(GEMINI, fallback_model)

        if trace and trace.enabled:
            fallback_trace = create_scan_trace(
                db,
                user_id,
                mode=trace.data.get("mode") or "single",
                job_id=trace.data.get("job_id"),
                item_id=trace.data.get("item_id"),
                filename=trace.data.get("filename"),
                provider=fallback_provider.name,
                model=fallback_provider.model(),
            )
            fallback_trace.data["fallback_for_trace_id"] = trace.trace_id
            trace.data["fallback_trace_id"] = fallback_trace.trace_id
            fallback_trace.set_image(image_bytes)

        with fallback_provider.rate_limit_scope(rate_limit_priority):
            fallback_result = await _recognize_with_provider(
                db,
                user_id,
                image_bytes,
                content_type,
                fallback_provider,
                trace=fallback_trace,
                prewarm_candidates=prewarm_candidates,
                on_recognized=lambda card_info: notify_recognized(
                    card_info, fallback_used=True, by=fallback_provider
                ),
            )
        if fallback_result.get("recognized") is not None:
            fallback_result["recognized"]["_gemini_fallback_used"] = True
            fallback_result["recognized"].setdefault(
                "_scanner", scanner_stamp(fallback_provider)
            )

        if not fallback_result.get("_identity_confident"):
            # A second uncertain opinion must not replace the original result.
            # Restore the queue cache too, because the fallback extraction was
            # persisted before matching in case the catalogue was unavailable.
            restore_primary_recognition()
            return result
    except Exception as exc:
        # Best-effort: the original (unconfident) result is still a real
        # answer with real candidates. A failed fallback attempt — a rate
        # limit, an expired key, a transient Gemini outage — must not turn
        # that into a failed scan.
        logger.warning(
            "Gemini fallback recognition failed (non-blocking): %s",
            type(exc).__name__,
        )
        restore_primary_recognition()
        return result
    finally:
        if fallback_trace:
            fallback_trace.save()
    return fallback_result


@router.post("/recognize")
async def recognize_card(
    file: UploadFile = File(...),
    db: Session = Depends(get_db),
    current_user: User = Depends(get_current_user),
):
    try:
        raw_image = await read_limited_upload(file, remaining_job_bytes=MAX_FILE_BYTES)
        sanitized = sanitize_image_bytes(raw_image)
    except ScanUploadError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    provider = get_provider(db, current_user.id)
    trace = create_scan_trace(
        db,
        current_user.id,
        mode="single",
        filename="sanitized-upload.jpg",
        # Stamped with whichever provider will actually run, so diagnostics do not
        # attribute an OpenAI scan to the Gemini model.
        provider=provider.name,
        model=provider.model(),
    )
    trace.set_image(sanitized.data, rotation_cw=sanitized.rotation_cw)
    try:
        return await recognize_sanitized_card(
            db,
            current_user.id,
            sanitized.data,
            sanitized.content_type,
            trace=trace,
        )
    finally:
        trace.save()


COMPOSITE_PROMPT = """This image contains {count} separate Pokemon Trading Card Game cards,
arranged left-to-right then top-to-bottom. Each card has a white index number on a black
square directly above it. Read that index label instead of relying on response order.

For each card, transcribe the text printed on it into one JSON object with these fields:
- index: the printed corner number above that card
- name: card name exactly as printed, in the card's language
- name_en: standard English card name; if the card is not English and you are unsure,
  copy the printed name
- number_local: collector number from the bottom-left box, for example "006" from
  "006/165". It is NOT the "No. 025" Pokedex number sometimes printed near the artwork
  or flavor text. Copy letter prefixes exactly ("TG06/TG30", "SV28/SV94"), never drop them.
- number_total: denominator printed after the "/" (for example "165"), keeping any
  letter prefix
- set_code: printed letter/number code next to the card number (for example "MEW",
  "CEL", "SVI"), or null when absent. Never invent one from the artwork.
- regulation_mark: a single letter inside a small box near the bottom-left, or null
- card_type: exactly one of "Pokemon", "Trainer", "Energy"
- hp: printed HP, for Pokemon cards only; null for Trainer and Energy cards
- language: two-letter lowercase code (en, de, fr, it, es, pt, ja, ko, zh, or similar)
- artist: illustrator credit printed near the bottom, or null

Report only text actually visible in the photo. Use null for any unclear or absent detail
rather than guessing. Respond ONLY with a JSON array containing one object per card,
without markdown fences or explanation.
"""


class CompositeRecognitionError(ValueError):
    """The composite response could not be mapped safely to its source photos."""


async def recognize_composite_card_info(
    api_key: str,
    image_bytes: bytes,
    count: int,
    *,
    traces: list[ScanTrace] | None = None,
    provider: ScanProvider | None = None,
    request_timeout_seconds: int = DEFAULT_SCANNER_REQUEST_TIMEOUT_SECONDS,
) -> dict[int, dict]:
    """Return recognized card information keyed by zero-based composite position."""
    provider = provider or ScanProvider(GEMINI)
    image_b64 = base64.b64encode(image_bytes).decode()
    try:
        async with httpx.AsyncClient(timeout=request_timeout_seconds) as client:
            response_text, usage = await provider.generate_text(
                client,
                api_key,
                [
                    text_part(COMPOSITE_PROMPT.format(count=count)),
                    image_part("image/jpeg", image_b64),
                ],
                timeout_seconds=request_timeout_seconds,
            )
        response_text = response_text.strip()
        for trace in traces or []:
            trace.record_extraction(
                prompt=COMPOSITE_PROMPT.format(count=count),
                raw_response=response_text,
                usage=usage,
            )
        rows = _first_json_value(response_text, "[")
        if not isinstance(rows, list):
            raise CompositeRecognitionError("The scanner returned an invalid composite card list.")
    except HTTPException:
        raise
    except CompositeRecognitionError:
        raise
    except Exception as exc:
        raise CompositeRecognitionError(f"Could not parse the composite result: {exc}") from exc

    mapped: dict[int, dict] = {}
    for row in rows:
        if not isinstance(row, dict):
            continue
        try:
            position = int(row.get("index")) - 1
        except (TypeError, ValueError):
            continue
        if 0 <= position < count and position not in mapped:
            mapped[position] = normalize_recognized_card_info(row)
            if traces and position < len(traces):
                traces[position].record_extraction(parsed=mapped[position])
    return mapped


async def match_composite_card_info(
    db: Session,
    card_info: dict,
    *,
    photo_bytes: bytes | None = None,
    trace: ScanTrace | None = None,
    prewarm_candidates: bool = False,
    catalogue_fallback_budget: CatalogueFallbackBudget | None = None,
) -> dict:
    """Use local pHash before an uncertain composite falls back individually."""
    return await match_card_info(
        db,
        card_info,
        allow_visual_verification=False,
        photo_bytes=photo_bytes,
        trace=trace,
        prewarm_candidates=prewarm_candidates,
        catalogue_fallback_budget=catalogue_fallback_budget,
    )
