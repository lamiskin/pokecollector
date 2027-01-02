"""Straightened crops of stored scans, for review's photo (``/proposals/{stem}/crop``).

These are the straightened crops behind Live scan's review photo; the stored
scans they are computed from are read-only here.

The collector reviews proposals on a phone. Nothing here trusts the stored
``.straighten.json`` manifest: every crop is recomputed from the stored padded
JPEG and its ``.geometry.json`` sidecar with the rules that are live *now*, so a
threshold change is visible immediately instead of being masked by an old
artifact. A gallery upload has no sidecar; CollectorVision does not need the
phone's quad, so such a capture still gets a crop, while the phone fallback
abstains with a 409 that names the missing geometry. The route shares Live
scan's switch and login dependency.

Crops are cached on disk beside the stored scan, under a name hashed from the
source bytes, the geometry sidecar, the crop source and every algorithm,
config and rule version, so a changed rule or rewritten source can never be
served a stale crop and a warm request does not rerun CollectorVision. The full
JPEG and a small thumbnail are written; review shows the thumbnail and loads
the full crop only for zoom/compare. The stored scan stays read-only and the
cache files are removed by the existing withdraw/delete-job/retention paths
(``services.scan_storage.delete_scan_image`` or the whole job directory).
"""

from __future__ import annotations

import asyncio
import contextlib
import functools
import hashlib
import io
import json
import logging
import math
import os
import re
import threading
import uuid
from collections import OrderedDict
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from PIL import Image, ImageStat
from sqlalchemy.orm import Session

from api.auth import get_current_user
from api.live_scan_common import _require_enabled
from database import get_db
from models import Card, ScanJob, ScanJobItem, User
from services import card_tone, cv_crop
from services.card_artwork import _card_image_url, card_image_cache_key, get_or_fetch_card_image
from services.rate_limit import limiter
from services.scan_storage import (
    CROP_CACHE_PREFIX,
    GEOMETRY_SIDECAR_SUFFIX,
    STRAIGHTEN_JPEG_QUALITY,
)
from services.scan_straighten import (
    Abstained,
    STRAIGHTEN_VERSION,
    straighten_config_digest,
    transform_quad_for_storage,
    try_straighten,
)

# Same opt-in guard as the rest of Live scan: disabled instances answer 404 before
# authentication runs, so a probe cannot tell a missing account from a hidden
# feature.
router = APIRouter(dependencies=[Depends(_require_enabled)])

# A stored scan stem is a UUID4 hex; anything else is rejected rather than
# resolved, which rules out traversal and globbing.
_STEM_PATTERN = re.compile(r"[0-9a-fA-F]{32}")
NO_STORE = {"Cache-Control": "no-store"}
CACHE_LIMIT = 64
# ``auto`` follows ``SCAN_CROP_SOURCE``; ``phone`` forces the geometry-only
# path so the review page can show what the fallback would have produced.
CROP_SOURCES = ("auto", "phone")
# ``full`` is the straightened crop itself (used by zoom/compare and the photo
# saved on a collection card); ``thumb`` is a small copy for lists and
# thumbnails. The route defaults to ``full`` so existing callers keep the exact
# bytes they asked for.
CROP_SIZES = ("full", "thumb")
CROP_CACHE_VERSION = 1
THUMBNAIL_LONG_EDGE = 360
THUMBNAIL_JPEG_QUALITY = 82
# Bump when the thumbnail encoder's size or quality changes; it is part of the
# cache identity, so old thumbnails are never served under a new rule.
THUMBNAIL_VERSION = f"thumb1-{THUMBNAIL_LONG_EDGE}-q{THUMBNAIL_JPEG_QUALITY}"

# The edge verdict measured from the detected quad against the source frame.
# That is a property of the source photo, not of the produced crop: a
# tight-but-complete crop leaves no background at its own edge and is still a
# whole card, so measuring the output pixels calls good crops ``flush``. The
# rule therefore measures the detected quad against the source frame.
#
# Review now shows the CollectorVision crop unless the card actually runs off
# the photo (``X-Crop-Cut-Off: 1``, the stricter ``crop_cut_off_from_quad``
# verdict): a complete card 1.5% from the photo's edge is ``flush`` by this
# header but is still shown cropped, with the original one toggle away. The
# verdict stays on the response as diagnostic metadata and for callers that
# still consult it; ``unknown`` still keeps the raw upload because clearance
# (and cut-off) was not verified. See docs/LIVE_SCAN.md.
#
# Measurement: take the quad the proposal was built from, in 0..1 of the stored
# image (CollectorVision's own detected corners, carried on its proposal, for a
# CollectorVision crop; the persisted sidecar quad for the phone path) and
# compute, per side, the room between that side's extreme and the frame edge as
# a fraction of the card's same-axis extent. If any side has less than
# ``EDGE_QUAD_MARGIN_FRACTION`` of the card's side available, the card's edge is
# at or beyond the photo's edge: the photo cut it, and it reads ``flush``.
# Otherwise it reads ``clear``.
#
# The quad is carried by the proposal that produced the pixels, never
# re-detected: the crop and its verdict must come from one detection, so they
# cannot disagree and no second detection is paid for.
#
# ``unknown`` is not a verdict: the proposal carried no measurable quad, so
# clearance was not verified either way. Review keeps the raw upload for it,
# so it can never present an unverified crop as clear.
#
# The quad's bounding box is used rather than each side's outward normal: it is
# the frame actually available on each of the four sides without pairing a
# tilted side to a frame edge, and a quad that overhangs (or is clamped to) the
# frame yields zero room on that side, which is exactly the case that must read
# ``flush``.
#
# The threshold is small on purpose: the rule's job is to catch a card at the
# photo's edge, not to demand a wide margin. A tight-but-complete crop is common
# and must read ``clear``.
#
# Fallback: ``crop_edge_state`` (the pixel rule) is kept only for the phone
# path, whose sidecar quad can be degenerate in a way the transform accepts. It
# decodes the produced crop, estimates the background from four corner patches
# (``EDGE_BAND_FRACTION`` of width and height) and flags any edge strip more
# than ``EDGE_FLUSH_DELTA`` luma above it. It is a brightness comparison, not an
# edge detector: a card the same tone as its background, a card darker than its
# background, or a crop whose corners are all card reads ``clear``. It can only
# hide crops, never rescue one: when it is wrong it keeps a cut crop on the
# review page, never replaces a good crop with a worse picture.
EDGE_QUAD_MARGIN_FRACTION = 0.02
EDGE_BAND_FRACTION = 0.02
EDGE_FLUSH_DELTA = 24.0
EDGE_FLUSH = "flush"
EDGE_CLEAR = "clear"
# No measurable source quad, so clearance was not verified. Never ``clear``:
# review keeps the raw upload rather than show an unverified crop.
EDGE_UNKNOWN = "unknown"

# A card that *touches* the photo's edge, as opposed to one that is merely close
# to it. ``flush`` errs wide on purpose: it is diagnostic metadata now, while
# review decides between crop and upload from this stricter cut-off verdict.
# The cut-off warning asks the collector to rescan, so false alarms would teach
# them to ignore it. Measured on 468 Dev captures (2026-12-05): ``flush`` flagged 16, 12
# of them complete cards that were just near the edge. A corner within 0.6 % of
# the photo's side flagged 4, and every one was a card that ran off, or right up
# to, the photo's edge. CollectorVision detects at roughly 384 px, so 0.6 % is
# about two of its pixels, which is where it puts a corner that is clamped to
# the border.
CUT_OFF_EDGE_FRACTION = 0.006

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class _Proposal:
    crop: bytes
    turned: bytes
    output_width: int
    output_height: int
    # Which path produced this proposal. ``phone`` keeps the existing
    # geometry-only warp; ``collectorvision`` carries its identification.
    source: str = "phone"
    identification: dict | None = None
    turned_cw: int = 0
    # Which pixels produced a CollectorVision proposal: ``native`` (original
    # raster warped with the detected corners) or ``embedder`` (its dewarp
    # raster). ``None`` on the phone path.
    crop_raster: str | None = None
    # CollectorVision's artefact identity and its digest. Both are None on the
    # phone path, which has its own ``STRAIGHTEN_VERSION``/config digest.
    cv_identity: dict | None = None
    config_digest: str | None = None
    # The rule set that produced the proposal. CollectorVision reports ``cv1``
    # in its identity; the phone path had no exposed version before, which made
    # two crops from different rules indistinguishable over the API.
    algorithm_version: str | None = None
    # SHA-256 of the stored JPEG the proposal was recomputed from. The stored
    # padded capture is authoritative; this ties a crop to one generation of it.
    source_sha256: str | None = None
    # The persisted client quad (0..1 of the uploaded frame) and the clockwise
    # rotation the sanitizer baked into the stored image. Together with the
    # stored dimensions these are the complete reconstruction basis.
    source_quad: list[list[float]] | None = None
    source_rotation_cw: int = 0
    # How the CollectorVision crop was tightened: ``reference`` (matched to the
    # catalogue image of the scan's card), ``edges`` or ``None``.
    refine: str | None = None
    # The quad the edge verdict was measured from, in 0..1 of the stored image:
    # the corners CollectorVision's own detection handed to the warp for a
    # CollectorVision crop, the stored-space sidecar quad for the phone path.
    # ``None`` when the proposal carried no measurable quad, which makes the
    # clearance ``unknown`` rather than ``clear``.
    detection_quad: list[list[float]] | None = None
    # ``flush`` when the detected quad is within 2% of the photo's edge on any
    # side; ``clear`` when the whole card is inside the photo; ``unknown`` when
    # no quad was carried, so neither was verified. Review shows the crop
    # unless the separate ``X-Crop-Cut-Off`` verdict is ``1`` or this is
    # ``unknown``. Measured from the carried quad, falling back to the crop's
    # pixels only on the phone path, where a sidecar quad can be degenerate.
    edge_state: str = EDGE_UNKNOWN
    # Whether this result may be written to the on-disk cache. False when it
    # is a fallback for a CollectorVision selection that might be transient
    # (CollectorVision unavailable/failed, or a catalogue reference expected
    # but not fetched), so a transient outage cannot be frozen on disk and
    # outlive a restart. Still generated and served for the current response,
    # and still cached in-process until the process restarts or the source
    # changes, exactly as before.
    persistable: bool = True


# Keyed by (stem, sidecar/image mtime, algorithm version, config digest), so a
# changed rule or rewritten source can never be served from a stale entry. The
# value holds both encodings because the phone toggles between them.
_cache: "OrderedDict[tuple, _Proposal]" = OrderedDict()
_cache_lock = threading.Lock()


def _cache_get(key: tuple) -> _Proposal | None:
    with _cache_lock:
        value = _cache.get(key)
        if value is not None:
            _cache.move_to_end(key)
        return value


def _cache_put(key: tuple, value: _Proposal) -> None:
    with _cache_lock:
        _cache[key] = value
        _cache.move_to_end(key)
        while len(_cache) > CACHE_LIMIT:
            _cache.popitem(last=False)


def _clear_cache() -> None:
    """Test hook; also the way an operator would drop every cached value."""
    with _cache_lock:
        _cache.clear()


# Per-key single-flight locks: concurrent requests for one cold crop wait for
# the first build instead of each paying CollectorVision's detection cost. The
# lock table is refcounted so completed keys do not accumulate.
_key_locks_guard = threading.Lock()
_key_locks: dict[str, list] = {}


@contextlib.contextmanager
def _key_lock(key: str):
    with _key_locks_guard:
        entry = _key_locks.get(key)
        if entry is None:
            entry = [threading.Lock(), 0]
            _key_locks[key] = entry
        entry[1] += 1
        lock = entry[0]
    try:
        with lock:
            yield
    finally:
        with _key_locks_guard:
            entry[1] -= 1
            if entry[1] == 0 and _key_locks.get(key) is entry:
                del _key_locks[key]


def _upload_root() -> Path:
    """Resolve the scan-upload root without creating it.

    ``scan_storage.scan_upload_root`` mkdirs as a side effect of uploads; this
    API is read-only, so a missing directory must simply list as empty.
    """
    configured = os.environ.get("SCAN_UPLOAD_DIR", "").strip()
    root = (
        Path(configured)
        if configured
        else Path(__file__).resolve().parent.parent / "data" / "scan-uploads"
    )
    return root.resolve()


def _owned_job_ids(db: Session, user_id: int) -> frozenset[int]:
    """Scan jobs owned by one user.

    Proposals are derived from stored scan images, so the job that owns the
    image decides who may see it. A stem is never resolved outside this set:
    single-user Dev behaves as before, while a multi-user instance cannot use
    the review page to read another account's scans.
    """
    rows = db.query(ScanJob.id).filter(ScanJob.user_id == user_id).all()
    return frozenset(int(row[0]) for row in rows)


def _job_directories(owned_job_ids: frozenset[int]) -> list[Path]:
    """Owned numeric job directories, newest (highest id) first."""
    root = _upload_root()
    try:
        children = list(root.iterdir())
    except OSError:
        return []
    directories: list[tuple[int, Path]] = []
    for child in children:
        try:
            if not child.is_dir():
                continue
            job_id = int(child.name)
        except (OSError, ValueError):
            continue
        if job_id not in owned_job_ids:
            continue
        directories.append((job_id, child))
    return [path for _, path in sorted(directories, key=lambda item: -item[0])]


def _check_stem(stem: str) -> None:
    if not _STEM_PATTERN.fullmatch(stem):
        raise HTTPException(status_code=400, detail="Invalid proposal stem", headers=NO_STORE)


def _locate_source(
    stem: str, owned_job_ids: frozenset[int], *, require_geometry: bool
) -> tuple[Path, Path, Path | None] | None:
    """Find an owned stored JPEG, with its geometry sidecar when present.

    Ownership is decided by the job directory (``_job_directories``) and the
    stem's own image file, exactly as before. ``require_geometry`` is what
    separates the phone path from CollectorVision: a gallery upload stores the
    image and no ``.geometry.json``, and only CollectorVision can crop that.
    """
    for job_dir in _job_directories(owned_job_ids):
        image_path = job_dir / f"{stem}.jpg"
        if not image_path.is_file():
            continue
        geometry_path = job_dir / f"{stem}{GEOMETRY_SIDECAR_SUFFIX}"
        if geometry_path.is_file():
            return job_dir, image_path, geometry_path
        if not require_geometry:
            return job_dir, image_path, None
    return None


def _parse_quad(geometry: dict) -> list[tuple[float, float]] | None:
    """The sidecar's normalized client quad, or None when unusable."""
    raw_quad = geometry.get("quad")
    if not isinstance(raw_quad, (list, tuple)) or len(raw_quad) != 4:
        return None
    try:
        points = [(float(point[0]), float(point[1])) for point in raw_quad]
    except (TypeError, ValueError, IndexError):
        return None
    if not all(
        math.isfinite(u) and math.isfinite(v) and 0.0 <= u <= 1.0 and 0.0 <= v <= 1.0
        for u, v in points
    ):
        return None
    return points


def _quad_metrics(quad: list[tuple[float, float]]) -> tuple[float, float]:
    """Measured aspect and in-plane tilt of the stored-space quad."""
    sides = [
        math.hypot(
            quad[(index + 1) % 4][0] - quad[index][0],
            quad[(index + 1) % 4][1] - quad[index][1],
        )
        for index in range(4)
    ]
    measured_width = min(sides[0], sides[2])
    measured_height = min(sides[1], sides[3])
    aspect = measured_width / max(measured_height, 1e-9)
    tilt = (math.degrees(math.atan2(
        quad[1][1] - quad[0][1], quad[1][0] - quad[0][0],
    )) + 90.0) % 180.0 - 90.0
    return aspect, tilt


def _jpeg_bytes(image: Image.Image) -> bytes:
    output = io.BytesIO()
    image.save(
        output,
        format="JPEG",
        quality=STRAIGHTEN_JPEG_QUALITY,
        optimize=True,
        progressive=True,
    )
    return output.getvalue()


def _thumbnail_bytes(full_jpeg: bytes) -> bytes:
    """A small JPEG copy of one full crop, for list and review thumbnails."""
    with Image.open(io.BytesIO(full_jpeg)) as opened:
        opened.load()
        rgb = opened.convert("RGB")
    rgb.thumbnail((THUMBNAIL_LONG_EDGE, THUMBNAIL_LONG_EDGE), Image.Resampling.LANCZOS)
    output = io.BytesIO()
    rgb.save(
        output,
        format="JPEG",
        quality=THUMBNAIL_JPEG_QUALITY,
        optimize=True,
        progressive=True,
    )
    return output.getvalue()


def _atomic_write_cache_file(path: Path, data: bytes) -> None:
    """Publish one cache file atomically under a unique same-directory temp."""
    temporary_path = path.with_name(f".{path.name}.{uuid.uuid4().hex}.tmp")
    try:
        with temporary_path.open("xb") as handle:
            handle.write(data)
            handle.flush()
        os.replace(temporary_path, path)
        try:
            path.chmod(0o600)
        except OSError:
            pass
    finally:
        temporary_path.unlink(missing_ok=True)


def _crop_cache_paths(image_path: Path, digest: str) -> tuple[Path, Path, Path]:
    base = f"{image_path.stem}{CROP_CACHE_PREFIX}{digest}"
    return (
        image_path.with_name(f"{base}.json"),
        image_path.with_name(f"{base}.jpg"),
        image_path.with_name(f"{base}.thumb.jpg"),
    )


def _cache_identity(
    stem: str,
    image_path: Path,
    geometry_path: Path | None,
    source: str,
    reference_card_id: str | None,
) -> str:
    """Hash everything that can change the produced crop.

    The stored JPEG's *bytes* are hashed, not its mtime alone, so replacing a
    capture under the same timestamp still invalidates the cache. The geometry
    sidecar's bytes come next (``None`` when absent, distinct from an empty
    file), then the crop source, both algorithm/config/rule families and the
    reference card the crop was matched against. Any change writes a new cache
    name; the old generation is ignored and removed with the scan.
    """
    try:
        source_digest = hashlib.sha256(image_path.read_bytes()).hexdigest()
    except OSError:
        raise HTTPException(
            status_code=409, detail="stored proposal unreadable", headers=NO_STORE
        )
    geometry_digest = None
    if geometry_path is not None:
        try:
            geometry_digest = hashlib.sha256(geometry_path.read_bytes()).hexdigest()
        except OSError:
            raise HTTPException(
                status_code=409, detail="stored proposal unreadable", headers=NO_STORE
            )
    identity = {
        "v": CROP_CACHE_VERSION,
        "stem": stem,
        "sourceSha256": source_digest,
        "geometrySha256": geometry_digest,
        "source": source,
        "cropSource": cv_crop.crop_source(),
        "cvAlgorithm": cv_crop.CV_ALGORITHM_VERSION,
        "straightenVersion": STRAIGHTEN_VERSION,
        "straightenConfig": straighten_config_digest(),
        "registerVersion": cv_crop.card_register.REGISTER_VERSION,
        "refineVersion": cv_crop.card_refine.REFINE_VERSION,
        "referenceCardId": reference_card_id,
        "edgeQuadMargin": EDGE_QUAD_MARGIN_FRACTION,
        "edgeBand": EDGE_BAND_FRACTION,
        "edgeFlushDelta": EDGE_FLUSH_DELTA,
        "cutOffFraction": CUT_OFF_EDGE_FRACTION,
        "thumbnail": THUMBNAIL_VERSION,
    }
    body = json.dumps(identity, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def _read_cache_headers(image_path: Path, digest: str) -> dict[str, str] | None:
    meta_path, _full_path, _thumb_path = _crop_cache_paths(image_path, digest)
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None
    if not isinstance(meta, dict) or meta.get("v") != CROP_CACHE_VERSION:
        return None
    headers = meta.get("headers")
    if not isinstance(headers, dict):
        return None
    if not all(isinstance(key, str) and isinstance(value, str) for key, value in headers.items()):
        return None
    if not {"X-Crop-Source", "X-Crop-Edge", "X-Crop-Refine"} <= set(headers):
        return None
    return dict(headers)


def _write_crop_cache(
    image_path: Path,
    digest: str,
    headers: dict[str, str],
    full: bytes,
    thumb: bytes,
) -> None:
    """Write both encodings then the metadata that publishes them.

    Never raises: the cache is an optimisation and a full disk or read-only
    directory must not fail the crop route. Concurrent writers are safe because
    each file is published by an atomic rename of a unique temporary file.
    """
    meta_path, full_path, thumb_path = _crop_cache_paths(image_path, digest)
    try:
        _atomic_write_cache_file(full_path, full)
        _atomic_write_cache_file(thumb_path, thumb)
        body = json.dumps(
            {"v": CROP_CACHE_VERSION, "headers": headers},
            sort_keys=True,
            separators=(",", ":"),
        ) + "\n"
        _atomic_write_cache_file(meta_path, body.encode("utf-8"))
    except Exception:  # noqa: BLE001 - the cache must never fail the route
        logger.warning("live-scan crop cache not written path=%s", image_path, exc_info=True)


def _patch_mean_luma(image: Image.Image, box: tuple[int, int, int, int]) -> float:
    """Mean luma (0..255) of one rectangle of ``image``."""
    left, top, right, bottom = box
    if right <= left or bottom <= top:
        return 0.0
    return float(ImageStat.Stat(image.crop(box).convert("L")).mean[0])


def crop_edge_state_from_quad(quad) -> str | None:
    """Whether the source photo cuts the card: ``flush``, ``clear`` or None.

    ``quad`` is four ``(u, v)`` points in 0..1 of the stored image, ordered but
    otherwise uninterpreted. Per side, the room to the frame edge is compared
    with ``EDGE_QUAD_MARGIN_FRACTION`` of the card's same-axis extent; a card
    with less room than that on any side is at or beyond the photo's edge.

    ``None`` means the quad could not be measured at all (missing, malformed or
    degenerate); it is not a verdict, and the caller falls back to the pixel
    rule. Pure, so the rule is checked on synthetic quads without a route, a
    cache or a stored capture.
    """
    if not isinstance(quad, (list, tuple)) or len(quad) != 4:
        return None
    try:
        points = [(float(u), float(v)) for u, v in quad]
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(u) and math.isfinite(v) for u, v in points):
        return None
    us = [u for u, _ in points]
    vs = [v for _, v in points]
    card_width = max(us) - min(us)
    card_height = max(vs) - min(vs)
    if card_width <= 0.0 or card_height <= 0.0:
        return None
    rooms = (
        (min(us), card_width),
        (1.0 - max(us), card_width),
        (min(vs), card_height),
        (1.0 - max(vs), card_height),
    )
    if any(room < EDGE_QUAD_MARGIN_FRACTION * side for room, side in rooms):
        return EDGE_FLUSH
    return EDGE_CLEAR


def crop_cut_off_from_quad(quad) -> bool | None:
    """Whether the detected card touches the edge of the source photo.

    ``quad`` is four ``(u, v)`` points in 0..1 of the stored image. True when
    any corner lies within ``CUT_OFF_EDGE_FRACTION`` of a side (or beyond it),
    which means part of the card is probably missing from the photo itself, so
    no crop can recover it. ``None`` when the quad cannot be measured: no
    verdict either way. Pure, like ``crop_edge_state_from_quad``.
    """
    if not isinstance(quad, (list, tuple)) or len(quad) != 4:
        return None
    try:
        points = [(float(u), float(v)) for u, v in quad]
    except (TypeError, ValueError):
        return None
    if not all(math.isfinite(u) and math.isfinite(v) for u, v in points):
        return None
    us = [u for u, _ in points]
    vs = [v for _, v in points]
    if max(us) - min(us) <= 0.0 or max(vs) - min(vs) <= 0.0:
        return None
    low, high = CUT_OFF_EDGE_FRACTION, 1.0 - CUT_OFF_EDGE_FRACTION
    return any(value <= low or value >= high for value in (*us, *vs))


def _rescued_edge_state(proposal) -> str:
    """The edge verdict for a CollectorVision crop, rescued by the card outline.

    Measured on the detected quad, as the rule above describes. Detection can
    frame a sleeve or toploader around the card, whose outline runs to the
    photo's edge while the card inside is clear; when tightening matched the
    card itself and that outline is clear, the crop of it is shown. It only
    rescues: the matched outline is off by a percent or two of card width
    often enough that letting it turn a ``clear`` into ``flush`` hid more
    complete crops than it caught (corpus, 2026-12-05).
    """
    state = _detection_edge_state(proposal.quad, "CollectorVision proposal carried no quad")
    card_quad = getattr(proposal, "card_quad", None)
    if state != EDGE_CLEAR and card_quad and crop_edge_state_from_quad(card_quad) == EDGE_CLEAR:
        return EDGE_CLEAR
    return state


def _cut_off_headers(proposal: "_Proposal") -> dict[str, str]:
    """``X-Crop-Cut-Off`` for a CollectorVision crop whose quad was measured.

    Only CollectorVision's quad is the detected card. The phone fallback's quad
    is the phone's own outline, which sits inside the photo's padding by
    construction, so it cannot say whether the card ran off the photo. With no
    measurable quad the header is left out rather than sent as ``0``.
    """
    if proposal.source != "collectorvision":
        return {}
    cut_off = crop_cut_off_from_quad(proposal.detection_quad)
    if cut_off is None:
        return {}
    return {"X-Crop-Cut-Off": "1" if cut_off else "0"}


def _edge_state(quad, crop_bytes: bytes, reason: str) -> str:
    """The quad verdict, or the pixel rule when the quad cannot be measured.

    The fallback is announced on the module logger so an operator reading the
    proposal log can tell which rule produced a header; the header itself keeps
    its two verdict names for review's sake. Only the phone path reaches it: a
    CollectorVision proposal reports ``unknown`` instead, so a missing detection
    is not passed off as a pixel measurement.
    """
    state = crop_edge_state_from_quad(quad)
    if state is not None:
        return state
    logger.info("crop-edge: no usable quad (%s); using the pixel rule", reason)
    return crop_edge_state_from_bytes(crop_bytes)


def _detection_edge_state(quad, reason: str) -> str:
    """The verdict for the quad a CollectorVision proposal carried.

    No detection runs here: the quad is the one the proposal's own warp was
    built from, so the pixels and this verdict cannot disagree. When the
    proposal carried no measurable quad there is no clearance to report, and
    the answer is ``unknown`` -- never a pixel measurement that would read as
    ``clear`` and show an unverified crop.
    """
    state = crop_edge_state_from_quad(quad)
    if state is not None:
        return state
    logger.info("crop-edge: proposal carried no usable quad (%s)", reason)
    return EDGE_UNKNOWN


def crop_edge_state(image: Image.Image) -> str:
    """The pixel-rule fallback: ``flush`` or ``clear`` from the crop's pixels.

    Only used when the source quad cannot be measured (see the constants above).
    The four corner patches are the background estimate, because a card that is
    fully inside a crop leaves background in every corner. A card at an edge
    raises that edge's strip above the corners; the opposite is not tested, so
    a card darker than the background is reported ``clear`` (see the constants
    above for the full failure mode).

    Pure: it reads pixels and returns one of two names, so the rule can be
    checked on synthetic images without a route, a cache or a stored capture.
    """
    width, height = image.size
    if width < 2 or height < 2:
        return EDGE_CLEAR
    band_x = max(1, round(width * EDGE_BAND_FRACTION))
    band_y = max(1, round(height * EDGE_BAND_FRACTION))
    corners = (
        _patch_mean_luma(image, (0, 0, band_x, band_y)),
        _patch_mean_luma(image, (width - band_x, 0, width, band_y)),
        _patch_mean_luma(image, (0, height - band_y, band_x, height)),
        _patch_mean_luma(image, (width - band_x, height - band_y, width, height)),
    )
    background = sum(corners) / len(corners)
    strips = (
        _patch_mean_luma(image, (0, 0, width, band_y)),
        _patch_mean_luma(image, (0, height - band_y, width, height)),
        _patch_mean_luma(image, (0, 0, band_x, height)),
        _patch_mean_luma(image, (width - band_x, 0, width, height)),
    )
    if any(strip - background > EDGE_FLUSH_DELTA for strip in strips):
        return EDGE_FLUSH
    return EDGE_CLEAR


def crop_edge_state_from_bytes(data: bytes) -> str:
    """The pixel-rule fallback, measured from one encoded crop.

    Only reached when ``_edge_state`` has no quad to measure. Decoding cannot
    fail for bytes this module just encoded; if it ever does, the safe answer
    is ``flush`` (keep the raw upload) rather than showing a possibly cut crop.
    """
    try:
        with Image.open(io.BytesIO(data)) as opened:
            opened.load()
            rgb = opened.convert("RGB")
    except Exception:  # noqa: BLE001 - a header must never break the crop route
        return EDGE_FLUSH
    return crop_edge_state(rgb)


def _read_source(image_path: Path) -> tuple[bytes, Image.Image, str]:
    """Read the authoritative stored JPEG once, with its digest.

    The stored padded capture is the bytes recognition reads. Hashing exactly
    the bytes that were decoded (rather than re-reading the path later) keeps
    the declared source and the pixels the proposal was built from the same
    generation even if another writer replaces the file mid-request.
    """
    try:
        data = image_path.read_bytes()
        with Image.open(io.BytesIO(data)) as stored:
            stored.load()
            rgb = stored.convert("RGB")
    except Exception:  # noqa: BLE001 - an unreadable source is a technical failure
        raise HTTPException(status_code=409, detail="stored image unreadable", headers=NO_STORE)
    return data, rgb, hashlib.sha256(data).hexdigest()


# ``photo`` keeps the photo's own colour (review); ``catalogue`` matches it to
# the card's catalogue image (card_tone), for the photo kept on a collection card.
CROP_TONES = ("photo", "catalogue")


def _catalogue_toned(crop: bytes, reference: Image.Image | None) -> tuple[bytes, bool]:
    """The crop recoloured to its catalogue image, or unchanged."""
    if reference is None:
        return crop, False
    try:
        with Image.open(io.BytesIO(crop)) as image:
            image.load()
            matched = card_tone.match_to_reference(image.convert("RGB"), reference)
    except Exception:  # noqa: BLE001 - colour matching is optional
        matched = None
    if matched is None:
        return crop, False
    return _jpeg_bytes(matched), True


def _reference_card_id(db: Session, owned_job_ids: frozenset[int], stem: str) -> str | None:
    """The app card this stored scan is of, when one is known.

    The confirmed card once resolved, else the scanner's top match. Its
    catalogue image lets the crop be matched exactly (``card_register``); a
    wrong guess simply fails to match and the edge pass is used instead.
    """
    if not owned_job_ids:
        return None
    item = (
        db.query(ScanJobItem)
        .filter(ScanJobItem.image_stem == stem, ScanJobItem.job_id.in_(owned_job_ids))
        .first()
    )
    if item is None:
        return None
    if item.confirmed_card_id:
        return str(item.confirmed_card_id)
    matches = item.matches if isinstance(item.matches, list) else []
    top = matches[0] if matches and isinstance(matches[0], dict) else {}
    card_id = top.get("id")
    return str(card_id) if card_id else None


def _reference_image(db: Session, card_id: str | None) -> Image.Image | None:
    """The card's catalogue image (cached artwork, fetched on a miss), or None."""
    if not card_id:
        return None
    card = db.get(Card, card_id)
    if card is None:
        return None
    for size in ("large", "small"):
        url = _card_image_url(card, size)
        if not url:
            continue
        try:
            data, _content_type = get_or_fetch_card_image(
                db, card_image_cache_key(card.id, size, url), url
            )
            with Image.open(io.BytesIO(data)) as image:
                image.load()
                return image.convert("RGB")
        except Exception:  # noqa: BLE001 - the reference is optional
            continue
    return None


def _build_proposal(
    image_path: Path,
    geometry: dict | None,
    source: str = "auto",
    reference: Image.Image | None = None,
    reference_expected: bool = False,
) -> _Proposal:
    """Recompute the crop from the stored JPEG with the current rules.

    The selected crop source decides the first attempt. CollectorVision does
    not need the phone's quad, so it runs before the geometry is parsed; when
    it produces nothing the unchanged phone path runs, and only that path's
    technical failures become a 409. A placeholder is never substituted. A
    result that can only be a fallback (phone under a CollectorVision
    selection, or an unreferenced crop when a reference was expected) is marked
    not persistable so the on-disk cache never freezes a transient failure.

    ``geometry`` is ``None`` for a capture with no ``.geometry.json`` (a gallery
    upload). That is not an error by itself: CollectorVision can still crop, and
    the phone fallback abstains with a 409 that says why instead of pretending
    the proposal does not exist.

    ``source`` is the request's override: ``auto`` follows
    ``SCAN_CROP_SOURCE``; ``phone`` skips CollectorVision entirely so the
    review page can render the fallback for comparison.

    Every returned proposal carries its own basis: the SHA-256 of the stored
    JPEG, the persisted client quad and stored rotation, the detection quad the
    edge verdict was measured from, and the rule set or CollectorVision artefact
    identity that produced it. A reviewer can rebuild the crop from those fields
    without guessing which generation ran.
    """
    rotation = int((geometry or {}).get("storedRotationCw", 0) or 0)
    _data, rgb, source_sha256 = _read_source(image_path)
    points = _parse_quad(geometry or {})
    source_quad = (
        [[round(u, 6), round(v, 6)] for u, v in points]
        if points is not None
        else None
    )

    cv_attempted = source == "auto" and cv_crop.crop_source() == "collectorvision"
    if cv_attempted:
        proposal = cv_crop.propose_with_collectorvision(rgb, reference=reference)
        if proposal is not None:
            identity = cv_crop.cv_identity()
            crop_bytes = _jpeg_bytes(proposal.image)
            return _Proposal(
                crop=crop_bytes,
                turned=_jpeg_bytes(
                    proposal.image.transpose(Image.Transpose.ROTATE_180)
                ),
                output_width=proposal.width,
                output_height=proposal.height,
                source="collectorvision",
                identification=(
                    {
                        **proposal.identification.as_dict(),
                        "detection": proposal.detection,
                        "turnedCw": int(proposal.turned_cw or 0),
                    }
                    if proposal.identification is not None
                    else None
                ),
                turned_cw=int(proposal.turned_cw or 0),
                crop_raster=proposal.crop_raster,
                cv_identity=identity,
                config_digest=cv_crop.cv_identity_digest(identity),
                algorithm_version=cv_crop.CV_ALGORITHM_VERSION,
                source_sha256=source_sha256,
                source_quad=source_quad,
                source_rotation_cw=rotation,
                detection_quad=proposal.quad,
                edge_state=_rescued_edge_state(proposal),
                refine=getattr(proposal, "refine", None),
                # A crop refined without the catalogue image the scan's card
                # named is an unregistered fallback: the reference fetch may
                # be transient, so keep it out of the durable cache.
                persistable=not (reference_expected and reference is None),
            )

    if points is None:
        if geometry is None:
            raise HTTPException(
                status_code=409,
                detail=(
                    "no geometry sidecar: the phone fallback needs a quad, and "
                    "CollectorVision produced no crop"
                ),
                headers=NO_STORE,
            )
        raise HTTPException(status_code=409, detail="geometry quad unusable", headers=NO_STORE)

    width, height = rgb.size
    try:
        quad = transform_quad_for_storage(points, rotation, width, height)
    except (TypeError, ValueError):
        raise HTTPException(
            status_code=409,
            detail=f"unsupported stored rotation {rotation!r}",
            headers=NO_STORE,
        )

    result = try_straighten(rgb, quad)
    if isinstance(result, Abstained):
        raise HTTPException(status_code=409, detail=result.reason, headers=NO_STORE)

    crop_bytes = _jpeg_bytes(result.image)
    # The phone crop is built from this quad, so it is measured against the same
    # stored frame: pixels back to 0..1 of the raster.
    normalised_quad = [
        [round(x / width, 6), round(y / height, 6)] for x, y in quad
    ]
    return _Proposal(
        crop=crop_bytes,
        turned=_jpeg_bytes(result.image.transpose(Image.Transpose.ROTATE_180)),
        output_width=result.width,
        output_height=result.height,
        source="phone",
        identification=None,
        turned_cw=int(getattr(result, "turned_cw", 0) or 0),
        algorithm_version=STRAIGHTEN_VERSION,
        config_digest=straighten_config_digest(),
        source_sha256=source_sha256,
        source_quad=source_quad,
        source_rotation_cw=rotation,
        detection_quad=normalised_quad,
        edge_state=_edge_state(normalised_quad, crop_bytes, "stored quad unusable"),
        # CollectorVision cannot tell a real abstention from a transient
        # unavailability/failure (both return None), so a phone fallback for a
        # CollectorVision selection is never persisted. Explicit phone requests
        # and phone-configured instances remain cacheable.
        persistable=not cv_attempted,
    )


def _proposal_for(
    stem: str,
    image_path: Path,
    geometry_path: Path | None,
    geometry: dict | None,
    source: str = "auto",
    reference_card_id: str | None = None,
    load_reference=None,
    cache_identity: str | None = None,
) -> _Proposal:
    try:
        image_mtime_ns = image_path.stat().st_mtime_ns
    except OSError:
        raise HTTPException(status_code=409, detail="stored proposal unreadable", headers=NO_STORE)
    # ``None`` (no sidecar) is its own key component rather than a sentinel mtime:
    # a gallery upload and a capture with a sidecar must never share an entry.
    geometry_mtime_ns: int | None = None
    if geometry_path is not None:
        try:
            geometry_mtime_ns = geometry_path.stat().st_mtime_ns
        except OSError:
            raise HTTPException(
                status_code=409, detail="stored proposal unreadable", headers=NO_STORE
            )

    # The crop source is part of the identity: flipping the flag, or asking for
    # the phone fallback explicitly, must never serve a cached proposal from
    # the other path. The edge-rule constants are part of it too, so a changed
    # band or threshold reports the new state without waiting for a restart.
    # The route passes the disk-cache identity (hashed from source bytes and
    # every rule version), so an in-process hit can never outlive a rewritten
    # capture whose timestamp happened to be preserved. The mtimes stay in the
    # in-process key too, so touching a capture invalidates it exactly as it
    # did before and a cached transient fallback cannot outlive a file touch.
    if cache_identity is not None:
        key = ("crop-cache", cache_identity, image_mtime_ns, geometry_mtime_ns)
    else:
        key = (
            stem,
            image_mtime_ns,
            geometry_mtime_ns,
            STRAIGHTEN_VERSION,
            straighten_config_digest(),
            cv_crop.crop_source(),
            source,
            EDGE_QUAD_MARGIN_FRACTION,
            EDGE_BAND_FRACTION,
            EDGE_FLUSH_DELTA,
            # The card the crop is matched against, and the matching rules: a
            # corrected match or a new rule set makes a new crop.
            reference_card_id,
            cv_crop.card_register.REGISTER_VERSION,
            cv_crop.card_refine.REFINE_VERSION,
            CUT_OFF_EDGE_FRACTION,
        )
    cached = _cache_get(key)
    if cached is not None:
        return cached

    reference = load_reference() if (load_reference and reference_card_id) else None
    proposal = _build_proposal(
        image_path,
        geometry,
        source=source,
        reference=reference,
        reference_expected=bool(reference_card_id),
    )
    _cache_put(key, proposal)
    return proposal


def _confidence_headers(proposal: _Proposal) -> dict[str, str]:
    """The identification score, when CollectorVision identified this crop.

    ``X-Crop-Identified`` is ``1`` exactly when ``X-Crop-Score`` is sent, so a
    caller can gate on one header without checking the other: an identification
    without a usable numeric score is reported as unidentified rather than as a
    score-less ``1``. The score is what review needs to decide whether the crop
    is the card at all; it says nothing about the bytes, which stay whatever
    the selected path produced, so a low-confidence crop is still reviewable
    here and on the proposals page.
    """
    identification = proposal.identification or {}
    score = identification.get("score")
    if isinstance(score, bool) or not isinstance(score, (int, float)):
        return {"X-Crop-Identified": "0"}
    if not math.isfinite(score):
        return {"X-Crop-Identified": "0"}
    return {"X-Crop-Identified": "1", "X-Crop-Score": f"{float(score):.4f}"}


def _proposal_headers(proposal: _Proposal) -> dict[str, str]:
    """The proposal's response headers, without the per-request tone."""
    return {
        "X-Crop-Source": proposal.source,
        "X-Crop-Edge": proposal.edge_state,
        # How the crop was tightened: reference, edges or none.
        "X-Crop-Refine": proposal.refine or "none",
        **_confidence_headers(proposal),
        **_cut_off_headers(proposal),
    }


def _load_geometry(
    stem: str,
    owned_job_ids: frozenset[int],
    *,
    allow_missing_geometry: bool = False,
) -> tuple[Path, Path | None, dict | None]:
    """Resolve one owned stem to its image, sidecar and parsed geometry.

    A missing stem or an unowned one is still 404. With
    ``allow_missing_geometry`` an owned image without a ``.geometry.json``
    resolves with ``None`` for the sidecar and geometry, which is what the crop
    route needs to reach CollectorVision; the phone path then abstains in
    ``_build_proposal`` rather than the route lying about the proposal.
    """
    _check_stem(stem)
    located = _locate_source(
        stem, owned_job_ids, require_geometry=not allow_missing_geometry
    )
    if located is None:
        raise HTTPException(status_code=404, detail="Proposal not found", headers=NO_STORE)
    _, image_path, geometry_path = located
    if geometry_path is None:
        return image_path, None, None
    try:
        geometry = json.loads(geometry_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raise HTTPException(status_code=409, detail="geometry sidecar unreadable", headers=NO_STORE)
    if not isinstance(geometry, dict):
        raise HTTPException(status_code=409, detail="geometry sidecar unreadable", headers=NO_STORE)
    return image_path, geometry_path, geometry


# Crops are CPU-heavy (detection, catalogue registration, colour matching:
# up to a few seconds each), and review asks for every photo's crop at once.
# They run on their own few threads, so a burst queues here instead of filling
# the server's request threads, and no request waits for a crop while holding a
# database connection.
CROP_WORKERS = max(1, min(4, (os.cpu_count() or 2) // 2))
_crop_executor = ThreadPoolExecutor(max_workers=CROP_WORKERS, thread_name_prefix="live-scan-crop")


@dataclass(frozen=True)
class _CropLookup:
    image_path: Path
    geometry_path: Path | None
    geometry: dict | None
    card_id: str | None


@dataclass(frozen=True)
class _CropResult:
    content: bytes
    headers: dict[str, str]


def _crop_lookup(db: Session, user_id: int, stem: str, source: str) -> _CropLookup:
    """Everything a crop needs from the database, then the connection goes back."""
    try:
        owned = _owned_job_ids(db, user_id)
        image_path, geometry_path, geometry = _load_geometry(
            stem, owned, allow_missing_geometry=True
        )
        card_id = _reference_card_id(db, owned, stem) if source == "auto" else None
        return _CropLookup(image_path, geometry_path, geometry, card_id)
    finally:
        db.close()


def _crop_work(
    db: Session,
    stem: str,
    lookup: _CropLookup,
    source: str,
    tone: str,
    cache_identity: str | None = None,
):
    """The crop itself, on a crop thread. The catalogue image, when one is
    needed and not cached, is read on a short-lived connection."""
    reference: list[Image.Image | None] = []

    def load_reference():
        if not reference:
            try:
                reference.append(_reference_image(db, lookup.card_id))
            finally:
                db.close()
        return reference[0]

    proposal = _proposal_for(
        stem,
        lookup.image_path,
        lookup.geometry_path,
        lookup.geometry,
        source=source,
        reference_card_id=lookup.card_id,
        load_reference=load_reference,
        cache_identity=cache_identity,
    )
    content, toned = proposal.crop, False
    if tone == "catalogue" and proposal.refine == "reference":
        content, toned = _catalogue_toned(proposal.crop, load_reference())
    return proposal, content, toned


def _load_reference_once(db: Session, card_id: str | None) -> Image.Image | None:
    """Read the card's catalogue image on a short-lived connection."""
    if not card_id:
        return None
    try:
        return _reference_image(db, card_id)
    finally:
        db.close()


def _serve_cached_crop(
    db: Session,
    lookup: _CropLookup,
    digest: str,
    tone: str,
    size: str,
) -> _CropResult | None:
    """The cached crop for this identity and size, or None on a miss.

    A cached hit never reruns CollectorVision. Catalogue toning is still applied
    on request from the cached full photo crop, so asking for the collection
    photo after reviewing the item does not pay a second detection either.
    """
    headers = _read_cache_headers(lookup.image_path, digest)
    if headers is None:
        return None
    _meta_path, full_path, thumb_path = _crop_cache_paths(lookup.image_path, digest)
    if tone == "catalogue" and headers.get("X-Crop-Refine") == "reference":
        try:
            full = full_path.read_bytes()
        except OSError:
            return None
        if not full:
            return None
        reference = _load_reference_once(db, lookup.card_id)
        toned_full, toned = _catalogue_toned(full, reference)
        if toned:
            content = (
                toned_full if size == "full" else _thumbnail_bytes(toned_full)
            )
            return _CropResult(content, {**headers, "X-Crop-Tone": "catalogue"})
    path = thumb_path if size == "thumb" else full_path
    try:
        content = path.read_bytes()
    except OSError:
        return None
    if not content:
        return None
    return _CropResult(content, {**headers, "X-Crop-Tone": "photo"})


def _serve_crop(
    db: Session,
    stem: str,
    lookup: _CropLookup,
    source: str,
    tone: str,
    size: str,
) -> _CropResult:
    """Serve the crop from disk when warm, otherwise compute and cache it.

    Only ``proposal.persistable`` results are written to disk: a phone
    fallback for a CollectorVision selection, or a CollectorVision crop
    computed without a catalogue reference that was expected, may be the
    product of a transient failure and must not outlive it on disk. The
    thumbnail is still generated for the response either way.
    """
    digest = _cache_identity(
        stem, lookup.image_path, lookup.geometry_path, source, lookup.card_id
    )
    cached = _serve_cached_crop(db, lookup, digest, tone, size)
    if cached is not None:
        return cached
    # One build per identity at a time inside this process; concurrent cold
    # requests wait rather than each rerunning CollectorVision. Across workers
    # the atomic writes still guarantee a complete file.
    with _key_lock(f"{lookup.image_path}:{digest}"):
        cached = _serve_cached_crop(db, lookup, digest, tone, size)
        if cached is not None:
            return cached
        proposal, content, toned = _crop_work(
            db, stem, lookup, source, tone, cache_identity=digest
        )
        headers = _proposal_headers(proposal)
        photo_full = proposal.crop
        photo_thumb = None
        try:
            photo_thumb = _thumbnail_bytes(photo_full)
            if getattr(proposal, "persistable", True):
                _write_crop_cache(
                    lookup.image_path, digest, headers, photo_full, photo_thumb
                )
        except Exception:  # noqa: BLE001 - the cache is optional
            logger.warning(
                "live-scan crop thumbnail failed path=%s", lookup.image_path, exc_info=True
            )
        if size == "full":
            served = content
        elif content == photo_full and photo_thumb is not None:
            served = photo_thumb
        else:
            served = _thumbnail_bytes(content)
        return _CropResult(
            served, {**headers, "X-Crop-Tone": "catalogue" if toned else "photo"}
        )


@limiter.exempt
@router.get("/proposals/{stem}/crop")
async def proposal_crop(
    stem: str,
    source: str = "auto",
    tone: str = "photo",
    size: str = "full",
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """The proposal computed now from the stored image and current rules.

    ``source=phone`` forces the geometry-only fallback even when CollectorVision
    is selected, so the page can compare the two; an abstention is still 409.
    For a gallery upload, which has no ``.geometry.json``, ``auto`` still
    answers with a CollectorVision crop, while ``source=phone`` (or any path
    where CollectorVision produces nothing) abstains with 409 rather than 404.

    ``size=thumb`` returns a small copy for lists and thumbnails; ``full`` (the
    default) is the straightened crop itself, used for zoom/compare and the
    photo kept on a collection card. Both are cached on disk beside the scan
    under an identity that includes the source bytes and every algorithm,
    config and rule version, so a warm request does not rerun CollectorVision
    and a changed rule can never serve a stale crop.

    ``X-Crop-Source`` names the path that actually produced these bytes
    (``collectorvision`` or ``phone``), so a caller can tell a rectified crop
    from the phone fallback without decoding the image.

    ``X-Crop-Identified`` is ``1`` when CollectorVision identified the card,
    and then ``X-Crop-Score`` carries that score to four decimal places. The
    score is the only signal that says whether the framed region is one card:
    a detector that framed the card plus part of its neighbour still warps to a
    plausible-sized crop. Neither header changes the bytes, the source
    selection or the status code, so review can keep comparing low-confidence
    crops while the phone decides not to show them.

    ``X-Crop-Edge`` is ``flush`` when the detected quad is within 2% of the
    photo's edge on any side, ``clear`` when the whole card is inside the photo
    -- including a tight-but-complete crop, whose own edge is card content --
    and ``unknown`` when the proposal carried no measurable quad. It is
    measured from the quad the proposal carried, never from a second detection.
    Review shows the CollectorVision crop for ``clear`` and ``flush`` and keeps
    the raw upload only for ``unknown`` or ``X-Crop-Cut-Off: 1``; like the other
    headers it changes neither the bytes, the source selection nor the status
    code.

    ``X-Crop-Cut-Off`` is the stricter companion: ``1`` when CollectorVision's
    detected card actually runs off the photo's edge, so part of the card is
    probably missing from the upload itself and review should suggest a rescan,
    ``0`` when it does not. It is sent only for a CollectorVision crop with a
    measurable quad (see ``_cut_off_headers``).
    """
    if source not in CROP_SOURCES:
        raise HTTPException(
            status_code=400, detail="Invalid crop source", headers=NO_STORE
        )
    if tone not in CROP_TONES:
        raise HTTPException(status_code=400, detail="Invalid crop tone", headers=NO_STORE)
    if size not in CROP_SIZES:
        raise HTTPException(status_code=400, detail="Invalid crop size", headers=NO_STORE)
    lookup = await run_in_threadpool(_crop_lookup, db, user.id, stem, source)
    result = await asyncio.get_running_loop().run_in_executor(
        _crop_executor,
        functools.partial(_serve_crop, db, stem, lookup, source, tone, size),
    )
    return Response(
        content=result.content,
        media_type="image/jpeg",
        headers={**NO_STORE, **result.headers},
    )
