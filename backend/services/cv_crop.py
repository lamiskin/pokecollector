"""CollectorVision proposals: a detected crop plus card identification.

CollectorVision is the *proposal source* for Live scan (backend image built with
``WITH_LIVE_SCAN``). It locates
the card itself, rectifies it and identifies it against the offline Pokémon
catalog, so its detected corners are what the pipeline would produce without the
phone's quad. Detection plus the native warp are the crop; orientation and
catalogue identification are optional, so a failure there returns the crop
unidentified and unturned rather than discarding a good detection. Our
phone-quad straightening (``services.scan_straighten``) stays as the fallback:
whenever this module cannot produce a crop -- library missing, no card found, a
detection or dewarp failure -- it returns ``None`` and the caller keeps its
existing path. Nothing here ever raises into a request or a scan.

The crop is taken from the original pixels, not from CollectorVision's own
raster. ``DetectionResult.corners`` locates the card in the supplied frame, so
we warp the stored RGB image with a homography built from those corners. Its
``dewarp()`` output is a 448x448 square: that shape is an artefact of its
embedder's input, not the card's shape. The embedder -- and therefore the
catalogue identification and the 180-degree choice -- still runs on that
square, which is exactly what it was trained for. Only when the corners are
non-finite, or when the homography itself fails numerically, do we fall back to
resampling the library's dewarp back to the card's 63:88 portrait frame, and
``crop_raster`` records which path produced the pixels. A quad that could not be
a card -- a coincident pair, a collinear or self-intersecting polygon, an area
below 1% or above 150% of the frame -- is refused as no detection before any
warp, because such a warp succeeds numerically and yields a black image. A
refused quad gets the same second chance a missing card does: the 12% border
replicate retry, then one pass on a copy whose long edge is at most 1024 px,
because a degenerate quad on a 2122 px frame is not necessarily degenerate at
the detector's own scale, and finally the same frame turned by 90, 180 and 270
degrees. A corner-ordering collapse is often orientation-specific for this
model, so a turned frame can separate corners that coincide upright without
inventing geometry. Rotations only run after every earlier attempt was refused,
and their corners are mapped back into the original frame before the crop is
warped. That mapping keeps the detector's cyclic order -- a quarter turn is a
rigid rotation and cannot reorder a quad -- and the mapped corners are gated
again, so a quad that only becomes degenerate *after* mapping is refused and the
chain continues instead of warping to black. ``detection`` records which attempt
produced the accepted quad.

A quad refused *only* because two corners coincide is re-ordered from the
detector's own four predictions once the border retry has also been refused,
before the scale- and orientation-sensitive passes: the collapse is in the
library's sum/difference ordering, so the same points sorted around their
centroid can still describe the card. Nothing is synthesised -- four distinct
predictions are re-ordered, re-gated, and the warp uses that order -- and the
repair is recorded as ``reordered_corners`` so it is never mistaken for a clean
detection.

Orientation has two states here. A card can be upright or upside down, and the
geometry cannot tell which; CollectorVision embeds both and keeps the stronger
catalog hit. When the half turn wins, ``turned_cw`` is 180 and the returned
pixels are that turned copy, so the consumer never has to apply it again.

Everything is loaded lazily on the first proposal, once, behind a lock, and the
initialisation cost is logged. The image build vendors the catalog and models
under ``~/.cache/collectorvision``; runtime resolution is offline so a missing
artifact degrades to the phone path instead of reaching the network.
"""

from __future__ import annotations

import copy
import hashlib
import json
import logging
import math
import os
import threading
import time
from dataclasses import dataclass, field, replace
from pathlib import Path
from typing import Any, Callable

from PIL import Image

from services import card_refine, card_register

logger = logging.getLogger(__name__)

CROP_SOURCE_ENV = "SCAN_CROP_SOURCE"
CROP_SOURCES = ("phone", "collectorvision")
DEFAULT_CROP_SOURCE = "phone"

# A Pokemon card is 63 mm wide by 88 mm tall. The proposal crop is built at
# this aspect, sized from the detected quad's measured side lengths.
CARD_ASPECT_WIDTH = 63
CARD_ASPECT_HEIGHT = 88

# A native warp can never be larger than the pixels the card actually covers.
# The cap only matters for absurdly large captures; it is never an upscale. It
# tracks the sanitizer's MAX_IMAGE_EDGE (``services.scan_storage``) so a
# full-resolution capture yields a full-resolution proposal instead of being
# held at the older 2048px storage size.
MAX_EDGE = 3200

# A little context outside the detected quad protects against corners that sit
# a few pixels inside the card. It is clamped into the source raster: a side
# with room for the whole margin takes all of it, a side with partial room takes
# the largest fraction that stays inside, and only a side already against the
# edge is left unexpanded. Clamping rather than skipping is what keeps a card
# photographed close to the frame's edge from losing that side's margin.
# 8% per side, matching the phone path. A detector that sits a few percent inside the
# card's outer border used to cut the bottom row of the card - the collector's Magneton
# lost its weakness/resistance strip. 2% was not enough; 8% keeps the whole border.
MARGIN_FRACTION = 0.08

# Which pixels the proposal came from: ``native`` is our warp of the original
# image using the detected corners; ``embedder`` is the library's dewarp raster
# resampled, used only when the corners cannot drive a homography.
CROP_RASTER_NATIVE = "native"
CROP_RASTER_EMBEDDER = "embedder"
CROP_RASTERS = (CROP_RASTER_NATIVE, CROP_RASTER_EMBEDDER)

# A card that fills the frame to its edge can fall below the detector's sharpness
# gate. Replicating a border recovers it; the same 12% was measured on the real
# captures.
RETRY_BORDER_FRACTION = 0.12

# A detection is only a proposal when its four corners describe a plausible
# card. Warping a quad with two coincident corners does not fail loudly: the
# homography is underdetermined, its inverse still solves numerically, and every
# sampled pixel falls outside the source, so the "crop" is a black rectangle of
# a plausible size. The same is true of a collinear, self-intersecting or
# vanishingly small quad. These bounds reject such a quad before any warp, in
# normalised frame units so they are independent of the frame's size, padding or
# downscale.
MIN_CORNER_SEPARATION = 0.001  # 0.1% of the frame between any two corners
MIN_QUAD_AREA_FRACTION = 0.01  # the card must cover at least 1% of the frame
# The padded retry maps corners back by the 12% border, so a card that reaches
# the frame's edge can legitimately overhang it on the sides that were cut. A
# quad covering more than half again the frame is not a card in the photo.
MAX_QUAD_AREA_FRACTION = 1.5

DETECTION_AUTO = "auto"
DETECTION_RETRY = "retry_border_replicate"
# A degenerate quad on a large frame is not necessarily degenerate on a small
# one: the detector is scale-sensitive. This is the last attempt, made on a copy
# whose long edge is at most ``DOWNSCALE_MAX_EDGE``, and only when a quad was
# refused and no other attempt passed the gate.
DETECTION_DOWNSCALE = "retry_downscale"
# A corner-ordering collapse can be orientation-specific: the detector may put
# two corners on the same point upright and separate them when the frame is
# turned. These passes run only after every earlier attempt was refused, at most
# three extra detections, and their corners are mapped back into the original
# frame. ``DETECTION_ROTATED`` records that a turned frame produced the quad; the
# chosen angle is logged at debug.
DETECTION_ROTATED = "retry_rotated"
# A detection whose quad the gate refused only because two corners coincide can
# be repaired without another detector pass: the collapse is in the library's
# sum/difference ordering, not in the predictions. The same four predicted
# points are re-ordered around their centroid and re-gated; this label keeps a
# repaired order distinct from a clean detection.
DETECTION_REORDERED = "reordered_corners"
DETECTION_NONE = "none"

# The downscale retry's long edge. It is close to the detector's own input
# scale, so a card that is a sliver at 2122 px is still a quad here.
DOWNSCALE_MAX_EDGE = 1024


# Artifact/manifest identity for a CollectorVision proposal. It lives beside the
# phone helper's ``STRAIGHTEN_VERSION`` so a later rule set writes a new name.
CV_ALGORITHM_VERSION = "cv1"

# The identity records what produced a proposal, not just the rule version: the
# library commit and the exact detector/embedder artefacts make two crops of the
# same card comparable even when only one of them was measured. ``cropAspect``
# is the frame the dewarped square is restored to before publication.
IDENTITY_KEYS = (
    "algorithmVersion",
    "libraryCommit",
    "detectorFile",
    "detectorSha256",
    "embedderFile",
    "embedderSha256",
    "catalogKey",
    "catalogVersion",
    "cropAspect",
    "cropRefine",
    "cropRegister",
)

_engine_lock = threading.Lock()
_engine: "_Engine | None" = None
_unavailable_reason: str | None = None
_warned_unknown: set[str] = set()

# The library import and the corner detector are cached separately from the
# full proposal engine. Detection needs neither the catalogue nor the embedder,
# so detection can run on an image whose catalogue is missing;
# the detector is still a single instance shared with proposals.
_library_lock = threading.Lock()
_library: Any | None = None
_detector_lock = threading.Lock()
_detector: Any | None = None
_detector_reason: str | None = None


@dataclass(frozen=True)
class CvIdentification:
    """The catalog's best match for the proposal."""

    id: str | None
    name: str | None
    score: float | None

    def as_dict(self) -> dict[str, Any]:
        return {"id": self.id, "name": self.name, "score": self.score}


@dataclass(frozen=True)
class ProposalCrop:
    """A CollectorVision proposal, already restored to the card's shape."""

    image: Image.Image
    width: int
    height: int
    identification: CvIdentification | None
    turned_cw: int
    detection: str
    # ``native`` when the original image was warped with the detected corners;
    # ``embedder`` when only the library's dewarp raster was usable.
    crop_raster: str = CROP_RASTER_NATIVE
    # The detected card's four corners in 0..1 of the supplied image -- the
    # exact corners the native warp was built from -- so a caller measures edge
    # clearance from the detection that produced these pixels instead of
    # running its own detection and trusting two results to agree. ``None`` when
    # no corners drove the crop (the dewarp-raster fallback), which makes the
    # clearance unknown rather than clear.
    quad: list[list[float]] | None = None
    # How the margin crop was tightened: ``reference`` (matched to the card's
    # catalogue image), ``edges`` (card_refine) or ``None`` (kept as warped).
    refine: str | None = None
    # The tightened card's outline in 0..1 of the supplied image (unclamped),
    # when tightening succeeded. The detected ``quad`` can be a sleeve or
    # toploader around the card; this is the card itself, so edge clearance is
    # measured from it when present.
    card_quad: list[list[float]] | None = None


@dataclass(frozen=True)
class _Attempt:
    """One detector pass and the frame its normalised corners describe."""

    detection: Any
    # The frame the detector saw: the original, its padded copy, its
    # downscaled copy, or a turned copy. ``dewarp`` must be given this frame.
    frame: Any
    # ``(width, height)`` of ``frame`` in pixels.
    size: tuple[int, int]
    # Border-replicate padding around the original raster, in frame pixels.
    pad: int
    mode: str
    # Why the gate refused this quad, or ``None`` when it passed (or no card
    # was reported at all).
    rejection: str | None
    # Clockwise rotation applied to the original frame before detection: 0, 90,
    # 180 or 270. The detector's normalised corners describe the rotated frame
    # and are mapped back through this angle.
    rotation: int = 0
    # ``(width, height)`` of the frame these corners map back to. It equals
    # ``size`` for the unturned, unpadded pass, and is needed to express a
    # padded or turned quad in the original frame before it is gated.
    original_size: tuple[int, int] | None = None

    @property
    def accepted(self) -> bool:
        return self.rejection is None and _detected(self.detection)


@dataclass
class _Engine:
    detector: Any
    embedder: Any
    catalog: Any
    rotate_180: Callable[[Image.Image], Image.Image]
    catalog_key: str | None = None
    catalog_version: int | None = None
    # The actual artefact files behind the detector and embedder. They are
    # recorded in ``cv_identity`` by name and SHA-256 rather than copied.
    detector_path: Path | None = None
    embedder_path: Path | None = None
    # Every loaded catalogue by CollectorVision game (``pokemon``,
    # ``pokemon-japan``; see services/cv_catalog.py). ``catalog`` is the first,
    # the primary one ``cv_identity`` reports. All share one embedder.
    catalogs: dict[str, Any] = field(default_factory=dict)
    embedding_model: str | None = None


def crop_source() -> str:
    """Resolve ``SCAN_CROP_SOURCE`` to ``phone`` or ``collectorvision``.

    The code default is ``phone``; the backend image sets
    ``SCAN_CROP_SOURCE=collectorvision`` (an image built without CollectorVision
    falls back to the phone crop). An unknown value warns once and keeps
    the phone path rather than guessing.
    """
    raw = os.environ.get(CROP_SOURCE_ENV, "").strip().lower()
    if not raw:
        return DEFAULT_CROP_SOURCE
    if raw in CROP_SOURCES:
        return raw
    if raw not in _warned_unknown:
        _warned_unknown.add(raw)
        logger.warning(
            "%s=%s is not a known crop source; using %s",
            CROP_SOURCE_ENV,
            raw,
            DEFAULT_CROP_SOURCE,
        )
    return DEFAULT_CROP_SOURCE


def reset_state() -> None:
    """Drop the lazily built engine and its warnings (test hook)."""
    global _engine, _unavailable_reason, _library, _detector, _detector_reason
    with _engine_lock:
        _engine = None
        _unavailable_reason = None
        with _detector_lock:
            _detector = None
            _detector_reason = None
            with _library_lock:
                _library = None
    _warned_unknown.clear()


def _import_library():
    """Import CollectorVision; a separate seam so its absence is testable."""
    import collector_vision

    return collector_vision


def _load_library():
    """Import CollectorVision once and share the module with every consumer."""
    global _library
    if _library is not None:
        return _library
    with _library_lock:
        if _library is None:
            # The detector weights and catalogues are read from the cache
            # volume; a new instance's empty volume is seeded from the image
            # first (services/cv_catalog.py).
            try:
                from services import cv_catalog

                cv_catalog.ensure_seeded()
            except Exception:  # noqa: BLE001 - an unseeded cache degrades like a missing one
                logger.warning("Could not seed the CollectorVision cache", exc_info=True)
            _library = _import_library()
        return _library


def _detector_state() -> tuple[Any | None, str | None]:
    """The shared detector, or ``(None, reason)`` when it cannot be built."""
    global _detector, _detector_reason
    if _detector is not None:
        return _detector, None
    with _detector_lock:
        if _detector is not None:
            return _detector, None
        if _detector_reason is not None:
            return None, _detector_reason
        try:
            cvg = _load_library()
            _detector = cvg.NeuralCornerDetector(provider="cpu")
        except Exception as exc:  # noqa: BLE001 - absence is a 503, not a crash
            _detector_reason = f"{type(exc).__name__}: {exc}"
            logger.warning(
                "CollectorVision is unavailable; detection and proposals fall back: %s",
                _detector_reason,
            )
            return None, _detector_reason
        return _detector, None


def load_detector() -> tuple[Any | None, str | None]:
    """The one corner detector shared by proposals and the detection endpoint.

    Returns ``(detector, None)`` when it is available and ``(None, reason)``
    when CollectorVision cannot be imported or its weights are missing. The
    reason is cached, so a broken install costs one warning, not one per call.
    """
    return _detector_state()


def resolve_embedder_checkpoint(catalog, *, offline: bool = True) -> Path:
    """The weights file of the exact embedder a catalogue names.

    Offline at runtime: the image vendors the weights, and refusing the network
    means a broken cache degrades to the phone crop instead of hanging on a
    request. The scheduled catalogue update calls this with ``offline=False``,
    so a snapshot that names a new embedder has its weights before any request
    needs them (services/cv_catalog.py).
    """
    from collector_vision.model_artifacts import resolve_model_artifact
    from collector_vision.model_registry import get_model

    identity = str(getattr(catalog, "embedding_model", "") or "")
    _prefix, separator, rest = identity.partition(":")
    if not separator or "@sha256:" not in rest:
        raise ValueError(f"unsupported catalog embedding model {identity!r}")
    model_name, _, expected_sha = rest.partition("@sha256:")
    model = get_model(model_name)
    if model.sha256 != expected_sha:
        raise ValueError(
            f"installed model registry does not match {identity!r}"
        )
    return Path(resolve_model_artifact(model, offline=offline))


def _resolve_embedder(cvg, catalog) -> tuple[Any, Path]:
    """Build the catalog's exact embedder, resolving its weights offline.

    The resolved checkpoint is returned beside the embedder so ``cv_identity``
    can hash the artefact that actually ran, not a registry string.
    """
    checkpoint = resolve_embedder_checkpoint(catalog, offline=True)
    return cvg.NeuralEmbedder(checkpoint=str(checkpoint), provider="cpu"), checkpoint


def _load_catalogs(cvg, games: list[str]) -> dict[str, Any]:
    """Each catalogue that loads offline, in order; the rest are logged and skipped.

    A catalogue whose embedder differs from the first one's is skipped too: one
    crop is embedded once and searched in every catalogue.
    """
    catalogs: dict[str, Any] = {}
    model = None
    for game in games:
        try:
            catalog = cvg.Catalog.load(game, offline=True)
        except Exception as exc:  # noqa: BLE001 - one missing catalogue must not disable the rest
            logger.warning("CollectorVision catalogue %s is not available: %s", game, exc)
            continue
        identity = str(getattr(catalog, "embedding_model", "") or "")
        if model is None:
            model = identity
        elif identity != model:
            logger.warning(
                "CollectorVision catalogue %s needs embedder %s, not %s; skipped",
                game, identity, model,
            )
            continue
        catalogs[game] = catalog
    return catalogs


def _load_engine() -> "_Engine | None":
    """Build the catalog, detector and embedder once; ``None`` when unavailable."""
    global _engine, _unavailable_reason
    if _engine is not None:
        return _engine
    with _engine_lock:
        if _engine is not None:
            return _engine
        if _unavailable_reason is not None:
            return None
        started = time.perf_counter()
        detector, detector_reason = _detector_state()
        if detector is None:
            _unavailable_reason = detector_reason or "detector unavailable"
            return None
        try:
            from services import cv_catalog

            cvg = _load_library()
            catalogs = _load_catalogs(cvg, cv_catalog.games_to_load())
            if not catalogs:
                raise RuntimeError("no CollectorVision catalogue could be loaded")
            catalog = next(iter(catalogs.values()))
            embedder, embedder_path = _resolve_embedder(cvg, catalog)
            rotate_180 = getattr(cvg, "rotate_card_180", None)
            if rotate_180 is None:
                rotate_180 = lambda image: image.transpose(  # noqa: E731
                    Image.Transpose.ROTATE_180
                )
        except Exception as exc:  # noqa: BLE001 - absence is a fallback, not a crash
            _unavailable_reason = f"{type(exc).__name__}: {exc}"
            logger.warning(
                "CollectorVision is unavailable; proposals fall back to the phone "
                "crop: %s",
                _unavailable_reason,
            )
            return None
        _engine = _Engine(
            detector=detector,
            embedder=embedder,
            catalog=catalog,
            rotate_180=rotate_180,
            catalog_key=getattr(catalog, "catalog_key", None),
            catalog_version=getattr(catalog, "version", None),
            detector_path=getattr(detector, "_checkpoint", None),
            embedder_path=embedder_path,
            catalogs=catalogs,
            embedding_model=str(getattr(catalog, "embedding_model", "") or "") or None,
        )
        try:
            card_count = len(catalog)
        except Exception:  # noqa: BLE001 - a count is diagnostic only
            card_count = None
        logger.info(
            "CollectorVision initialised in %.0f ms (catalog=%s v%s, %s cards; loaded %s)",
            (time.perf_counter() - started) * 1000.0,
            _engine.catalog_key,
            _engine.catalog_version,
            card_count,
            catalog_versions(_engine),
        )
        return _engine


def catalog_versions(engine: "_Engine | None" = None) -> dict[str, int | None]:
    """``{game: version}`` of the running engine's catalogues; empty when not loaded."""
    engine = engine if engine is not None else _engine
    if engine is None:
        return {}
    catalogs = engine.catalogs or ({"pokemon": engine.catalog} if engine.catalog is not None else {})
    return {game: getattr(catalog, "version", None) for game, catalog in catalogs.items()}


_record_index: dict[tuple, dict[str, int]] = {}
_record_index_lock = threading.Lock()


def catalog_record(record_id: str) -> dict[str, Any] | None:
    """A catalogue record by CollectorVision id, as ``{name, set, number, lang}``.

    Answers stored with a scan (the straighten sidecar) keep only the id; this
    finds its printed set and number again for mapping to an app card
    (services/scan_candidates.py). Loads the engine if needed; ``None`` when it
    is unavailable or no loaded catalogue has the id.
    """
    from services.cv_catalog import GAME_LANGUAGES

    engine = _load_engine()
    if engine is None or not record_id:
        return None
    catalogs = engine.catalogs or {"pokemon": engine.catalog}
    for game, catalog in catalogs.items():
        key = (game, getattr(catalog, "version", None), id(catalog))
        with _record_index_lock:
            index = _record_index.get(key)
            if index is None:
                records = getattr(catalog, "records", None) or ()
                index = {str(getattr(record, "id", "")): position for position, record in enumerate(records)}
                for stale in [k for k in _record_index if k[0] == game]:
                    del _record_index[stale]
                _record_index[key] = index
        position = index.get(str(record_id))
        if position is None:
            continue
        record = catalog.records[position]
        metadata = getattr(record, "metadata", None) or {}
        return {
            "id": str(record_id),
            "name": getattr(record, "name", None),
            "set": metadata.get("set"),
            "number": metadata.get("collector_number"),
            "lang": GAME_LANGUAGES.get(game, "en"),
        }
    return None


def refresh_catalogues() -> dict[str, Any]:
    """Swap the running engine onto the newest cached catalogues.

    Called after the scheduled update succeeded. The new catalogues are loaded
    before the lock is taken, so identification keeps running on the old ones
    until the swap; detector and embedder are kept unless the new primary
    catalogue names a different embedder. An engine that was never loaded is
    left alone: its first load reads the newest snapshots anyway.
    """
    global _engine
    current = _engine
    if current is None:
        return {"refreshed": False, "reason": "not-loaded"}
    from services import cv_catalog

    cvg = _load_library()
    catalogs = _load_catalogs(cvg, cv_catalog.games_to_load())
    if not catalogs:
        return {"refreshed": False, "reason": "no-catalogue"}
    primary = next(iter(catalogs.values()))
    model = str(getattr(primary, "embedding_model", "") or "") or None
    embedder, embedder_path = current.embedder, current.embedder_path
    if model != current.embedding_model:
        embedder, embedder_path = _resolve_embedder(cvg, primary)
    with _engine_lock:
        _engine = replace(
            current,
            embedder=embedder,
            embedder_path=embedder_path,
            catalog=primary,
            catalogs=catalogs,
            catalog_key=getattr(primary, "catalog_key", None),
            catalog_version=getattr(primary, "version", None),
            embedding_model=model,
        )
    versions = catalog_versions(_engine)
    logger.info("CollectorVision catalogues refreshed: %s", versions)
    return {"refreshed": True, "versions": versions}


def _search(engine: "_Engine", embedding: Any, top_k: int, games: list[str] | None = None) -> list[dict[str, Any]]:
    """The best ``top_k`` records across the chosen catalogues, best first.

    Each record is tagged with the game it came from (``_catalog``). With no
    ``games`` (or none of them loaded) every loaded catalogue is searched.
    """
    catalogs = engine.catalogs or {"pokemon": engine.catalog}
    chosen = [game for game in (games or []) if game in catalogs] or list(catalogs)
    hits: list[dict[str, Any]] = []
    for game in chosen:
        for record in catalogs[game].search_records(embedding, top_k=top_k):
            entry = dict(record) if isinstance(record, dict) else {}
            entry["_catalog"] = game
            hits.append(entry)
    if len(chosen) > 1:
        hits.sort(key=lambda hit: _score([hit]) if _score([hit]) is not None else float("-inf"), reverse=True)
    return hits[:top_k]


def _library_commit() -> str | None:
    """The installed CollectorVision commit, from pip's ``direct_url.json``.

    The library is installed from a pinned Git commit (see
    ``backend/Dockerfile``, ``WITH_LIVE_SCAN``); its distribution metadata records that commit.
    A wheel or edit install without VCS metadata degrades to ``None`` rather
    than inventing an identity.
    """
    try:
        from importlib.metadata import distribution

        raw = distribution("collectorvision").read_text("direct_url.json")
        if raw:
            info = json.loads(raw)
            commit = (info.get("vcs_info") or {}).get("commit_id")
            if commit:
                return str(commit)
    except Exception:  # noqa: BLE001 - identity is diagnostic, never fatal
        pass
    return None


def _file_sha256(path: Path | None) -> str | None:
    """SHA-256 of an artefact file, or ``None`` when it cannot be read."""
    if path is None:
        return None
    digest = hashlib.sha256()
    try:
        with Path(path).open("rb") as handle:
            for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(chunk)
    except OSError:
        return None
    return digest.hexdigest()


def cv_identity(engine: "_Engine | None" = None) -> dict[str, Any]:
    """The artefacts that define a CollectorVision proposal.

    This is deliberately more than a version string. Two environments can both
    run ``cv1`` while shipping a different detector, embedder or catalogue; the
    library commit, the model files (by name and SHA-256), the catalogue key and
    version, and the restored crop's target aspect pin down which artefacts
    produced a crop. ``cv_identity_digest`` hashes this dict so a manifest can
    record the identity itself and a compact value to compare against.
    """
    if engine is None:
        engine = _load_engine()
    detector_path = getattr(engine, "detector_path", None) if engine else None
    embedder_path = getattr(engine, "embedder_path", None) if engine else None
    return {
        "algorithmVersion": CV_ALGORITHM_VERSION,
        "libraryCommit": _library_commit(),
        "detectorFile": Path(detector_path).name if detector_path else None,
        "detectorSha256": _file_sha256(detector_path),
        "embedderFile": Path(embedder_path).name if embedder_path else None,
        "embedderSha256": _file_sha256(embedder_path),
        "catalogKey": engine.catalog_key if engine else None,
        "catalogVersion": engine.catalog_version if engine else None,
        "cropAspect": [CARD_ASPECT_WIDTH, CARD_ASPECT_HEIGHT],
        # The tightening pass (services/card_refine.py): a crop made by another
        # rule is stale, so it is made again rather than reused.
        "cropRefine": card_refine.REFINE_VERSION,
        # Matching the card's catalogue image (services/card_register.py).
        "cropRegister": card_register.REGISTER_VERSION,
    }


def cv_identity_digest(identity: dict[str, Any] | None = None) -> str:
    """SHA-256 over a canonical ``cv_identity`` dict.

    ``identity`` defaults to the live engine's identity. Callers that record a
    manifest must pass the same dict they store so the digest and the dict can
    never disagree; ``services.scan_storage.cv_manifest_is_current`` verifies
    that pairing.
    """
    payload = cv_identity() if identity is None else identity
    body = json.dumps(payload, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(body.encode("utf-8")).hexdigest()


def _to_bgr(rgb: Image.Image):
    """RGB raster to the detector's BGR uint8 frame (cv2 imported lazily)."""
    import cv2
    import numpy as np

    return cv2.cvtColor(np.asarray(rgb, dtype=np.uint8), cv2.COLOR_RGB2BGR)


def _padding_for(shape: tuple[int, ...]) -> int:
    """The border width ``_pad_border`` adds for a frame of ``shape``."""
    height, width = shape[:2]
    return int(RETRY_BORDER_FRACTION * max(int(height), int(width)))


def _pad_border(bgr):
    """Replicate a 12% border around a frame whose card touches its edge."""
    import cv2

    pad = _padding_for(bgr.shape)
    return cv2.copyMakeBorder(bgr, pad, pad, pad, pad, cv2.BORDER_REPLICATE)


def _downscale_frame(frame, size: tuple[int, int]):
    """A smaller copy of a frame for the last-chance detection pass.

    Returns ``(frame, (width, height))``, or ``None`` when the frame is already
    no larger than ``DOWNSCALE_MAX_EDGE``: re-asking the detector at the same
    scale would only cost another inference and cannot change the answer.
    """
    import cv2

    width, height = size
    longest = max(int(width), int(height))
    if DOWNSCALE_MAX_EDGE <= 0 or longest <= DOWNSCALE_MAX_EDGE:
        return None
    scale = DOWNSCALE_MAX_EDGE / float(longest)
    target = (
        max(1, int(round(width * scale))),
        max(1, int(round(height * scale))),
    )
    return cv2.resize(frame, target, interpolation=cv2.INTER_AREA), target


def _rotate_frame(frame, rotation: int):
    """A copy of a frame turned clockwise by 90, 180 or 270 degrees.

    Returns ``(frame, (width, height))``, or ``None`` for a rotation that would
    not change the frame: a no-op angle, or a frame whose pixels are unchanged
    by the turn (a uniform square, for example). Skipping that pass costs no
    inference and cannot produce a different answer.

    The pixel turn matches the forward mapping ``_rotate_corners`` (a marker
    pixel lands where the formulas predict), so ``_unrotate_corners`` maps a
    detected quad back exactly: ``np.rot90`` with ``k`` negative turns
    clockwise.
    """
    import numpy as np

    steps = {90: -1, 180: 2, 270: 1}.get(rotation % 360)
    if steps is None:
        return None
    original = np.asanyarray(frame)
    rotated = np.ascontiguousarray(np.rot90(original, steps))
    if rotated.shape == original.shape and np.array_equal(rotated, original):
        return None
    height, width = rotated.shape[:2]
    return rotated, (int(width), int(height))


def _attempt(
    detector,
    frame,
    size,
    pad: int,
    mode: str,
    rotation: int = 0,
    original_size: tuple[int, int] | None = None,
) -> _Attempt:
    """Run one detector pass and gate its quad.

    A refused quad is logged with its reason so a later investigation can see
    which attempt was refused and why; the attempt is still returned, because
    the caller may want its confidence and sharpness. ``rotation`` is the
    clockwise angle applied to the original frame, or 0 for an unturned pass,
    and ``original_size`` is that frame's size.

    The gate runs on the quad the detector returned *and*, for a padded or
    turned pass, on the corners mapped back into the original frame. The second
    check is what stops a quad that only becomes degenerate after mapping --
    the coincident pair the old canonicalisation produced -- from being
    accepted and warped to black.
    """
    detection = detector.detect(frame)
    rejection = None
    if _detected(detection):
        rejection = _quad_rejection(detection.corners)
        if rejection is None and (rotation % 360 or pad):
            width, height = original_size or size
            _points, mapped_reason = _warp_quad(
                detection.corners, width, height, pad, rotation
            )
            if mapped_reason is not None:
                rejection = mapped_reason
        if rejection is not None:
            logger.debug(
                "CollectorVision %s%s quad rejected (%s); trying the next attempt",
                mode,
                f" at {rotation} degrees" if rotation else "",
                rejection,
            )
    return _Attempt(
        detection, frame, size, pad, mode, rejection, rotation, original_size or size
    )


def _locate_card(detector, bgr, size: tuple[int, int]) -> list[_Attempt]:
    """The detector passes that locate a card, in the order they are tried.

    The original frame comes first, then the 12% ``BORDER_REPLICATE`` retry for
    a card that reaches the frame's edge. Either attempt counts as "not
    detected" when its quad fails the gate, so a degenerate quad gets the same
    retry a missing card does. If both are refused, a quad refused *only* for a
    coincident pair is re-ordered from its own four predicted points and
    re-gated; an accepted re-order ends the search. The border retry stays
    first, so a card that already succeeded there is untouched. Otherwise one
    pass runs on a downscaled copy, then the original frame turned clockwise by
    90, 180 and 270 degrees. Every extra pass exists only on this failure path,
    so an ordinary detection or an ordinary "no card" costs exactly what it did
    before; a clean "no card" is an answer, not a refusal, and spends none of
    them.

    The caller picks the first ``accepted`` attempt. Every returned attempt
    carries the frame it described, so the crop and the library's dewarp are
    built from the same pixels the corners were measured in, and the rotation
    needed to map those corners back.
    """
    attempts = [
        _attempt(detector, bgr, size, 0, DETECTION_AUTO, original_size=size)
    ]
    if attempts[0].accepted:
        return attempts

    pad = _padding_for((size[1], size[0]))
    padded_size = (size[0] + 2 * pad, size[1] + 2 * pad)
    attempts.append(
        _attempt(
            detector,
            _pad_border(bgr),
            padded_size,
            pad,
            DETECTION_RETRY,
            original_size=size,
        )
    )
    if attempts[-1].accepted:
        return attempts

    # A coincident pair is the library's ordering collapsing four distinct
    # predictions, not a missing card: re-order the same points and re-gate
    # before spending the scale- and orientation-sensitive looks. The original
    # frame is tried before the padded copy, so the repair keeps full
    # resolution and needs no pad bookkeeping when both are available.
    for attempt in list(attempts):
        repaired = _reorder_attempt(detector, attempt)
        if repaired is not None:
            attempts.append(repaired)
            return attempts

    # A clean "no card" on both attempts is an answer. Only a quad the gate
    # actually refused gets the extra scale- and orientation-sensitive looks.
    if not any(attempt.rejection is not None for attempt in attempts):
        return attempts

    downscaled = _downscale_frame(bgr, size)
    if downscaled is not None:
        frame, downscaled_size = downscaled
        attempts.append(
            _attempt(
                detector,
                frame,
                downscaled_size,
                0,
                DETECTION_DOWNSCALE,
                original_size=size,
            )
        )
        if attempts[-1].accepted:
            return attempts

    # Last chance: turn the frame. At most three extra detections, and a turn
    # that leaves the pixels unchanged is skipped rather than re-asked.
    for rotation in (90, 180, 270):
        rotated = _rotate_frame(bgr, rotation)
        if rotated is None:
            continue
        logger.debug("CollectorVision retry_rotated: trying %d degrees", rotation)
        frame, rotated_size = rotated
        attempts.append(
            _attempt(
                detector,
                frame,
                rotated_size,
                0,
                DETECTION_ROTATED,
                rotation,
                original_size=size,
            )
        )
        if attempts[-1].accepted:
            break
    return attempts


def _accepted(attempts: list[_Attempt]) -> _Attempt | None:
    """The first attempt whose quad can be a card, or ``None``."""
    return next((attempt for attempt in attempts if attempt.accepted), None)


def _detected(result: Any) -> bool:
    return bool(
        result is not None
        and getattr(result, "card_present", False)
        and getattr(result, "corners", None) is not None
    )


def _score(hits: list[dict[str, Any]]) -> float | None:
    if not hits:
        return None
    try:
        value = hits[0].get("score")
        return None if value is None else float(value)
    except (TypeError, ValueError, AttributeError):
        return None


def _text(value: Any) -> str | None:
    return None if value is None else str(value)


def _rotate_corners(corners: Any, rotation: int):
    """Map normalised corners into a frame turned clockwise by ``rotation``.

    A point ``(u, v)`` of the original frame appears in the turned frame at:

    * 90 degrees:  ``(1 - v, u)``
    * 180 degrees: ``(1 - u, 1 - v)``
    * 270 degrees: ``(v, 1 - u)``

    These are the normalised forms of the pixel turn ``_rotate_frame`` applies
    (``np.rot90`` clockwise), so a quad round-trips exactly. The array order is
    preserved, which is what the mapping test checks; ``_unrotate_corners``
    reverses the same formulas.
    """
    import numpy as np

    points = np.asarray(corners, dtype=np.float64)
    if points.shape != (4, 2) or not np.all(np.isfinite(points)):
        raise ValueError("corners are not four finite coordinates")
    u = points[:, 0]
    v = points[:, 1]
    angle = rotation % 360
    if angle == 0:
        x, y = u, v
    elif angle == 90:
        x, y = 1.0 - v, u
    elif angle == 180:
        x, y = 1.0 - u, 1.0 - v
    elif angle == 270:
        x, y = v, 1.0 - u
    else:
        raise ValueError(f"rotation {rotation} is not a quarter turn")
    return np.column_stack((x, y))


def _unrotate_corners(corners: Any, rotation: int):
    """Map normalised corners from a turned frame back into the original frame.

    The exact inverse of ``_rotate_corners``: turning by ``rotation`` and then
    by ``-rotation`` returns the original points, order preserved. The detector
    returns its corners in the turned frame's canonical order, so callers that
    need the original frame's canonical TL, TR, BR, BL order pass the result
    through ``_canonical_corners``.
    """
    return _rotate_corners(corners, (-rotation) % 360)


def _canonical_winding(points, width: int, height: int):
    """Roll a cyclically ordered quad so its shortest edge is the top edge.

    CollectorVision's ``_order_corners`` finishes by rolling its sum/difference
    order so the shortest pixel edge comes first, and ``_canonical_corners``
    repeats that so a quad detected on a turned frame comes back in the order
    the detector would have produced upright. ``_reorder_corners`` needs the
    same start corner, so both paths share this one rule rather than defining a
    second convention. ``points`` must already be in the canonical winding.
    """
    import numpy as np

    pixels = points * np.array([width, height], dtype=np.float64)
    edges = np.linalg.norm(pixels - np.roll(pixels, -1, axis=0), axis=1)
    return np.roll(points, -int(np.argmin(edges)), axis=0)


def _canonical_corners(points: Any, width: int, height: int):
    """Order original-frame corners as CollectorVision orders a detection.

    The detector orders its four points TL, TR, BR, BL by ``x + y`` and
    ``x - y``, then rolls the sequence so the card's shortest edge is the top
    (``collector_vision.detectors.neural._order_corners``). This is that
    convention, kept as the reference the non-collapsing re-order is checked
    against.

    It is deliberately *not* used to canonicalise corners mapped back from a
    turned frame: the same sum/difference picks land on one point twice when
    the card sits near 45 degrees, so a valid quad can come back with two
    coincident corners. The mapped path uses ``_reorder_corners`` instead,
    which cannot collapse.
    """
    import numpy as np

    pts = np.asarray(points, dtype=np.float64)
    sums = pts.sum(axis=1)
    differences = np.diff(pts, axis=1).ravel()
    ordered = np.array(
        [
            pts[np.argmin(sums)],  # top-left
            pts[np.argmin(differences)],  # top-right
            pts[np.argmax(sums)],  # bottom-right
            pts[np.argmax(differences)],  # bottom-left
        ],
        dtype=np.float64,
    )
    return _canonical_winding(ordered, width, height)


def _reorder_corners(points: Any, width: int, height: int):
    """Order four distinct predicted points the way the pipeline expects.

    The detector's sum/difference heuristic collapses when the card sits near
    45 degrees: two of its four argmin/argmax picks land on the same point and a
    real corner is dropped. Sorting the same four points by their angle around
    the centroid instead gives one consistent winding -- increasing ``atan2``
    in the detector's y-down frame, which is the TL, TR, BR, BL clockwise
    winding ``_canonical_corners`` produces for a convex card. The shared
    ``_canonical_winding`` roll then chooses the start corner, exactly as the
    detector's own ordering ends.

    Where the two conventions disagree the angular winding wins: it is the one
    that cannot collapse, and the re-ordered quad is then gated by
    ``_quad_rejection`` before it is returned. The winding is fixed to a
    positive signed area, so the native warp is never mirrored. Returns
    ``None`` unless the input is four finite, pairwise distinct points and the
    re-ordered quad passes the gate; nothing is synthesised.
    """
    import numpy as np

    pts = np.asarray(points, dtype=np.float64)
    if pts.shape != (4, 2) or not np.all(np.isfinite(pts)):
        return None
    if _coincident_pair(pts) is not None:
        return None
    offsets = pts - pts.mean(axis=0)
    ordered = pts[np.argsort(np.arctan2(offsets[:, 1], offsets[:, 0]), kind="stable")]
    x = ordered[:, 0]
    y = ordered[:, 1]
    if float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1))) < 0:
        ordered = np.vstack((ordered[:1], ordered[:0:-1]))
    ordered = _canonical_winding(ordered, width, height)
    if _quad_rejection(ordered) is not None:
        return None
    return ordered


def _original_frame_corners(
    corners: Any, width: int, height: int, pad: int, rotation: int = 0
):
    """Map one detector pass's corners into the original frame, cycle intact.

    ``corners`` are normalised to the frame the detector saw: the original, its
    ``pad``-pixel border-replicate copy, or a copy turned clockwise by
    ``rotation``. The result is normalised to the original ``width`` x
    ``height`` frame, in the same cyclic order the pass produced.

    The cycle is kept deliberately. A quarter turn is a rigid rotation, so it
    maps the detector's TL, TR, BR, BL cycle onto a cyclic rotation of the
    original one and cannot reorder a quad; only the start corner still needs
    choosing, which ``_warp_quad`` does without collapsing anything. Re-deriving
    the order with ``_canonical_corners``'s sum/difference picks is what turned
    a valid rotated quad into a coincident one in the field.

    Returns ``None`` when the corners are not four finite points; those keep
    the library-raster fallback rather than being refused here.
    """
    import numpy as np

    try:
        points = _unrotate_corners(corners, rotation)
    except (TypeError, ValueError):
        return None
    if not np.all(np.isfinite(points)):
        return None
    if pad:
        points = np.column_stack(
            (
                (points[:, 0] * (width + 2 * pad) - pad) / float(width),
                (points[:, 1] * (height + 2 * pad) - pad) / float(height),
            )
        )
    return points


def _warp_quad(
    corners: Any, width: int, height: int, pad: int, rotation: int = 0
) -> tuple[Any | None, str | None]:
    """The original-frame corners a warp will use, or why they are refused.

    Returns ``(points, None)`` with four normalised original-frame points in the
    order they will be warped, ``(None, reason)`` when the mapped quad cannot be
    a card, and ``(None, None)`` when the corners cannot be mapped at all
    (non-finite corners keep the library-raster fallback).

    A turned pass keeps its cycle, so only its start corner is re-chosen: the
    angular ordering in ``_reorder_corners`` produces the same convention
    ``_canonical_corners`` does for a clean quad, but it refuses a coincident
    pair instead of picking one point twice. Whatever comes out is gated here,
    so a quad that is only degenerate *after* mapping is refused before the
    warp instead of warping to black.
    """
    points = _original_frame_corners(corners, width, height, pad, rotation)
    if points is None:
        return None, None
    if rotation % 360:
        ordered = _reorder_corners(points, width, height)
        if ordered is None:
            return None, _quad_rejection(points) or "corners cannot be ordered"
        points = ordered
    reason = _quad_rejection(points)
    if reason is not None:
        return None, reason
    return points, None


def _raw_points(detector: Any, frame) -> Any | None:
    """The detector's four predicted points before CollectorVision orders them.

    ``NeuralCornerDetector.detect`` orders the raw SimCC predictions with a
    sum/difference heuristic that can pick the same point twice, which is the
    only gate failure a re-order can repair. The unordered predictions are not
    exposed on ``DetectionResult``, so this repeats the library's own
    preprocessing and session call. It runs only for a quad the gate refused
    for a coincident pair, and every missing or changed library internal
    returns ``None`` so the caller keeps the existing retry chain. The library
    commit is pinned in ``cv_identity``, so this seam is tied to the version
    that was measured.
    """
    import numpy as np

    run = getattr(detector, "_run_session", None)
    input_size = getattr(detector, "_input_size", None)
    if run is None or input_size is None:
        return None
    try:
        from collector_vision.detectors.neural import _preprocess

        outputs = run(_preprocess(frame, int(input_size)))
        points = np.clip(
            np.asarray(outputs[0], dtype=np.float64).squeeze(), 0.0, 1.0
        )
    except Exception:  # noqa: BLE001 - any library change keeps the old chain
        return None
    if points.shape != (8,):
        return None
    points = points.reshape(4, 2)
    if not np.all(np.isfinite(points)):
        return None
    return points


def _reorder_detection(detector: Any, detection: Any, frame, size: tuple[int, int]):
    """A copy of ``detection`` whose corners are the re-ordered raw points.

    Returns ``None`` when the raw points are unavailable, or when the
    re-ordered quad is not four distinct points or still fails
    ``_quad_rejection``. The copy keeps the detector's confidence, sharpness and
    ``dewarp`` behaviour while replacing only the corner order, so the crop and
    the library's raster are built from the same repaired quad.
    """
    import numpy as np

    points = _raw_points(detector, frame)
    if points is None:
        return None
    ordered = _reorder_corners(points, size[0], size[1])
    if ordered is None:
        return None
    try:
        repaired = copy.copy(detection)
        repaired.corners = ordered.astype(np.float32)
    except Exception:  # noqa: BLE001 - an uncopyable result keeps the old chain
        return None
    return repaired


def _reorder_attempt(detector: Any, attempt: _Attempt) -> "_Attempt | None":
    """The same pass with its quad re-ordered, or ``None`` when it cannot be.

    Only a refused quad whose failure is a coincident pair is eligible: any
    other refusal is real geometry, and the existing retry chain handles it.
    The returned attempt keeps the frame, padding and rotation it was measured
    in, so the crop and the library's dewarp still use those pixels, and is
    labelled ``DETECTION_REORDERED`` rather than the pass it came from. The
    repaired quad is gated again in the original frame, so a repair that is
    only usable in the padded or turned frame is refused and the chain
    continues.
    """
    if attempt.rejection is None:
        return None
    if _coincident_pair(attempt.detection.corners) is None:
        return None
    detection = _reorder_detection(
        detector, attempt.detection, attempt.frame, attempt.size
    )
    if detection is None:
        return None
    width, height = attempt.original_size or attempt.size
    _points, reason = _warp_quad(
        detection.corners, width, height, attempt.pad, attempt.rotation
    )
    if reason is not None:
        logger.debug(
            "CollectorVision %s%s re-ordered quad rejected after mapping (%s)",
            attempt.mode,
            f" at {attempt.rotation} degrees" if attempt.rotation else "",
            reason,
        )
        return None
    logger.debug(
        "CollectorVision %s%s quad re-ordered from the raw points",
        attempt.mode,
        f" at {attempt.rotation} degrees" if attempt.rotation else "",
    )
    return _Attempt(
        detection,
        attempt.frame,
        attempt.size,
        attempt.pad,
        DETECTION_REORDERED,
        None,
        attempt.rotation,
        attempt.original_size,
    )


def _corner_pixels(
    corners: Any, width: int, height: int, pad: int, rotation: int = 0
):
    """Map normalised corners into the original raster's pixel coordinates.

    Corners are normalised to the frame the detector saw. On the border retry
    that frame is the original image plus ``pad`` replicated pixels on every
    side, so the pad is subtracted after scaling; the result may sit slightly
    outside the original raster when the card touches the padded edge, and the
    warp clamps it. On a rotated retry the corners come back through
    ``_unrotate_corners`` with their cycle intact and only their start corner
    re-chosen, so ``width`` and ``height`` are always the original frame's.

    Raises ``ValueError`` when the mapped quad cannot be a card. That is the
    last gate before a warp, and it refuses a quad that only became degenerate
    after mapping instead of sampling nothing and returning black.
    """
    import numpy as np

    points, reason = _warp_quad(corners, width, height, pad, rotation)
    if points is None:
        raise ValueError(reason or "corners are not four finite coordinates")
    return np.column_stack((points[:, 0] * width, points[:, 1] * height))


def _coincident_pair(points: Any) -> str | None:
    """The first pair of corners closer than ``MIN_CORNER_SEPARATION``.

    Returns the gate's description of that pair, or ``None`` when no pair is
    coincident. Shared by ``_quad_rejection`` and the re-order path, so the
    attempt that is repaired is exactly the one the gate refused for this
    reason.
    """
    import numpy as np

    pts = np.asarray(points, dtype=np.float64)
    if pts.shape != (4, 2):
        return None
    for first in range(4):
        for second in range(first + 1, 4):
            distance = float(np.hypot(*(pts[second] - pts[first])))
            if distance < MIN_CORNER_SEPARATION:
                return f"corners {first} and {second} are {distance:.6f} apart"
    return None


def _quad_rejection(corners: Any) -> str | None:
    """Why a detected quad cannot be a card's boundary, or ``None`` when it can.

    ``corners`` are the detector's four ``(u, v)`` points in the frame it saw,
    so every test here is scale-invariant and needs no pixel size, padding or
    downscale. Only geometry that would produce a *silently* wrong warp is
    refused: a coincident pair, a degenerate or oversized area, and a
    non-convex (collinear or self-intersecting) polygon. Non-finite corners are
    left alone -- ``_corner_pixels`` already refuses them and falls back to the
    library's raster -- so this gate never changes that path.
    """
    import numpy as np

    points = np.asarray(corners, dtype=np.float64)
    if points.shape != (4, 2):
        return "corners are not four points"
    if not np.all(np.isfinite(points)):
        return None

    coincident = _coincident_pair(points)
    if coincident is not None:
        return coincident

    # Shoelace: signed area of the polygon the corners trace, in frame units.
    x = points[:, 0]
    y = points[:, 1]
    area = float(abs(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1))) / 2.0)
    if area < MIN_QUAD_AREA_FRACTION:
        return f"quad area {area:.6f} is below {MIN_QUAD_AREA_FRACTION}"
    if area > MAX_QUAD_AREA_FRACTION:
        return f"quad area {area:.6f} exceeds the frame"

    # Every corner of a convex quad turns the same way. A zero turn is a
    # collinear corner; a sign change is a bow-tie.
    turns = []
    for index in range(4):
        first = points[index]
        second = points[(index + 1) % 4]
        third = points[(index + 2) % 4]
        turns.append(
            float(
                (second[0] - first[0]) * (third[1] - second[1])
                - (second[1] - first[1]) * (third[0] - second[0])
            )
        )
    if any(abs(turn) < 1e-12 for turn in turns):
        return "three corners are collinear"
    if min(turns) < 0 < max(turns):
        return "quad is not convex"
    return None


def _quad_metrics(points) -> tuple[float, float] | None:
    """Measured width/height of the quad from its opposite side pairs."""
    import numpy as np

    def length(a, b) -> float:
        return float(np.hypot(*(points[b] - points[a])))

    width = (length(0, 1) + length(3, 2)) / 2.0
    height = (length(0, 3) + length(1, 2)) / 2.0
    if not (np.isfinite(width) and np.isfinite(height)):
        return None
    if width < 1.0 or height < 1.0:
        return None
    return width, height


def _target_size(measured_width: float, measured_height: float) -> tuple[int, int] | None:
    """The card's 63:88 frame, fitted inside the measured card and MAX_EDGE.

    The scale is the smaller of the two axes so neither dimension exceeds what
    the detector measured: this crop is never an upscale.
    """
    scale = min(
        measured_width / CARD_ASPECT_WIDTH,
        measured_height / CARD_ASPECT_HEIGHT,
        MAX_EDGE / CARD_ASPECT_HEIGHT,
    )
    width = int(math.floor(CARD_ASPECT_WIDTH * scale))
    height = int(math.floor(CARD_ASPECT_HEIGHT * scale))
    if width < 1 or height < 1:
        return None
    return width, height


def _margin_room(
    endpoints, direction, amount: float, width: int, height: int
) -> float:
    """The largest fraction of a side's margin that stays inside the raster.

    ``endpoints`` are the side's two raster points, ``direction`` its unit
    outward normal and ``amount`` the requested margin in pixels. Returns a
    value in ``[0, 1]``: ``1`` when both endpoints can take the whole margin, a
    smaller positive fraction when the raster has only part of the room, and
    ``0`` when the side is already against (or outside) the raster edge. The
    same fraction applies to both endpoints, so the side moves as a unit and is
    not sheared.
    """
    fraction = 1.0
    limit_x = float(width - 1)
    limit_y = float(height - 1)
    step_x = float(direction[0]) * amount
    step_y = float(direction[1]) * amount
    for point in endpoints:
        for value, step, limit in (
            (float(point[0]), step_x, limit_x),
            (float(point[1]), step_y, limit_y),
        ):
            if step == 0.0:
                # No motion on this axis: the endpoint only has to be inside.
                if value < 0.0 or value > limit:
                    return 0.0
                continue
            room = (limit - value) / step if step > 0.0 else value / -step
            if room < fraction:
                fraction = room
            if fraction <= 0.0:
                return 0.0
    return min(1.0, fraction)


def _expand_quad(points, card_width: float, card_height: float, width: int, height: int):
    """Grow the quad by ``MARGIN_FRACTION`` of the card per side, clamped.

    Each edge is offset along its own outward normal. The requested margin is
    ``MARGIN_FRACTION`` of the card's measured side, but it is clamped to the
    raster per side: a side with room takes the whole margin, a side with
    partial room takes the largest fraction that keeps both of its endpoints
    inside the raster, and a side already against the edge takes none. Skipping
    a side outright used to leave a card near the frame's bottom edge with no
    bottom margin at all, so the crop cut the card. The fraction is uniform
    along a side and chosen independently per side, so the quad stays a
    quadrilateral and the card is not sheared. Points are clipped as a
    last-resort guard.
    """
    import numpy as np

    centroid = points.mean(axis=0)
    offsets = np.zeros_like(points)
    counts = np.zeros(4, dtype=np.float64)
    edges = (
        (0, 1, MARGIN_FRACTION * card_height),
        (1, 2, MARGIN_FRACTION * card_width),
        (2, 3, MARGIN_FRACTION * card_height),
        (3, 0, MARGIN_FRACTION * card_width),
    )
    for start, end, amount in edges:
        first, second = points[start], points[end]
        delta = second - first
        length = float(np.hypot(*delta))
        if length <= 0 or amount <= 0:
            continue
        normal = np.array([delta[1], -delta[0]], dtype=np.float64) / length
        midpoint = (first + second) / 2.0
        if float(np.dot(normal, midpoint - centroid)) < 0:
            normal = -normal
        fraction = _margin_room((first, second), normal, amount, width, height)
        if fraction <= 0.0:
            continue
        offset = normal * amount * fraction
        offsets[start] += offset
        offsets[end] += offset
        counts[start] += 1
        counts[end] += 1
    expanded = points + offsets / np.maximum(counts, 1)[:, None]
    expanded[:, 0] = np.clip(expanded[:, 0], 0, width - 1)
    expanded[:, 1] = np.clip(expanded[:, 1], 0, height - 1)
    return expanded


def _homography(source, destination):
    """The 3x3 projective transform mapping four source points to four targets."""
    import numpy as np

    rows = []
    values = []
    for (x, y), (u, v) in zip(source, destination):
        rows.append([x, y, 1.0, 0.0, 0.0, 0.0, -u * x, -u * y])
        values.append(u)
        rows.append([0.0, 0.0, 0.0, x, y, 1.0, -v * x, -v * y])
        values.append(v)
    solution = np.linalg.solve(
        np.asarray(rows, dtype=np.float64), np.asarray(values, dtype=np.float64)
    )
    matrix = np.array(
        [
            [solution[0], solution[1], solution[2]],
            [solution[3], solution[4], solution[5]],
            [solution[6], solution[7], 1.0],
        ],
        dtype=np.float64,
    )
    if not np.all(np.isfinite(matrix)):
        raise ValueError("homography is not finite")
    if abs(float(np.linalg.det(matrix))) < 1e-9:
        raise ValueError("homography is degenerate")
    return matrix


def _native_crop_with_quad(
    rgb: Image.Image,
    corners: Any,
    pad: int,
    rotation: int = 0,
    *,
    refine: bool = True,
    reference: Any = None,
    report: dict | None = None,
) -> tuple[Image.Image | None, list[list[float]] | None]:
    """Warp the original raster and return the corners the warp used.

    The second value is those same corners in 0..1 of ``rgb``, so a caller can
    measure the detected card against the source frame without a second
    detection. It is ``None`` exactly when the corners cannot be mapped into
    the original frame; a mapped quad is returned even when the warp itself is
    refused, because it still describes the card the detection found. Neither
    value is ever synthesised, and an upscale is never substituted.
    """
    import numpy as np

    width, height = rgb.size
    try:
        points = _corner_pixels(corners, width, height, pad, rotation)
    except (ValueError, TypeError):
        return None, None
    # Clamped to the frame and rounded to four places: an
    # overhanging corner from the padded retry reads as the frame edge, which
    # is the verdict it must produce anyway.
    quad = [
        [
            round(min(max(float(point[0]) / width, 0.0), 1.0), 6),
            round(min(max(float(point[1]) / height, 0.0), 1.0), 6),
        ]
        for point in points
    ]
    try:
        metrics = _quad_metrics(points)
        if metrics is None:
            return None, quad
        measured_width, measured_height = metrics
        size = _target_size(measured_width, measured_height)
        if size is None:
            return None, quad
        out_width, out_height = size
        source = _expand_quad(
            points, measured_width, measured_height, width, height
        )
        destination = np.array(
            [
                [0.0, 0.0],
                [out_width - 1.0, 0.0],
                [out_width - 1.0, out_height - 1.0],
                [0.0, out_height - 1.0],
            ],
            dtype=np.float64,
        )
        inverse = np.linalg.inv(_homography(source, destination))
        # PIL takes the inverse mapping as eight coefficients with an implicit
        # constant 1 in the denominator: (a x + b y + c) / (g x + h y + 1).
        # The inverse matrix's own [2, 2] element is not 1 for a perspective
        # quad, so divide it out first; otherwise the warp samples a shrunken,
        # offset region inside the intended quad (measured ~6.6% on a real
        # capture) and the margin never reaches the card's edge. An
        # axis-aligned quad hides this because its inverse is affine and
        # already has [2, 2] == 1.
        divisor = float(inverse[2, 2])
        if not math.isfinite(divisor) or abs(divisor) < 1e-12:
            raise ValueError("homography is degenerate")
        inverse = inverse / divisor
    except (ValueError, TypeError, np.linalg.LinAlgError):
        return None, quad
    crop = rgb.transform(
        (out_width, out_height),
        Image.Transform.PERSPECTIVE,
        _perspective_coefficients(inverse),
        Image.Resampling.BICUBIC,
    )
    if refine:
        crop, method, card_points = _tightened(rgb, crop, inverse, reference)
        if report is not None:
            report["refine"] = method
            if card_points is not None:
                # The tightened card's own outline in 0..1 of ``rgb``, not
                # clamped: a corner past the frame means the photo cut the card.
                report["card_quad"] = [
                    [round(float(x) / width, 6), round(float(y) / height, 6)]
                    for x, y in card_points
                ]
    return crop, quad


def _perspective_coefficients(inverse) -> tuple[float, ...]:
    """PIL's eight perspective coefficients from a [2, 2]-normalised inverse."""
    return (
        float(inverse[0, 0]),
        float(inverse[0, 1]),
        float(inverse[0, 2]),
        float(inverse[1, 0]),
        float(inverse[1, 1]),
        float(inverse[1, 2]),
        float(inverse[2, 0]),
        float(inverse[2, 1]),
    )


def _tightened(
    rgb: Image.Image, crop: Image.Image, inverse, reference: Any = None
) -> tuple[Image.Image, str | None, Any]:
    """The crop redone onto the card's real outline, and how it was found.

    The margin warp keeps background around a card that may lean slightly. The
    outline inside it comes from the card's catalogue image when one is given
    and matches (``card_register``: exact, and upright by construction), else
    from the card's own edges (``card_refine``). The corners are mapped back
    into the original photo through the margin warp's inverse and the card is
    warped again from the original pixels, so the tight crop is resampled once,
    not twice. Its size follows the card's own size in the margin crop, so it
    is never an upscale of it. The third value is the card's corners in the
    original photo's pixels. Returns ``(crop, None, None)`` when neither is
    sure.
    """
    import numpy as np

    pixels = np.asarray(crop)
    found = None
    method = None
    if reference is not None:
        found = card_register.register(pixels, np.asarray(reference), to_source=inverse)
        method = "reference" if found is not None else None
    if found is None:
        found = card_refine.find_card(pixels)
        method = "edges" if found is not None else None
    if found is None:
        return crop, None, None
    tight, source = _warp_onto(rgb, crop, inverse, found.corners)
    return (tight, method, source) if tight is not None else (crop, None, None)


def _warp_onto(rgb: Image.Image, crop: Image.Image, inverse, crop_corners):
    """Warp the original photo onto corners given in the margin crop's pixels.

    Returns ``(image, corners)``: the corners mapped into the original photo's
    pixels, or ``(None, None)`` when the warp is refused.
    """
    import numpy as np

    try:
        corners = np.array(crop_corners, dtype=np.float64)
        mapped = (inverse @ np.column_stack([corners, np.ones(4)]).T).T
        if np.any(np.abs(mapped[:, 2]) < 1e-12):
            return None, None
        source = mapped[:, :2] / mapped[:, 2:3]
        side = (
            float(np.hypot(*(corners[3] - corners[0])))
            + float(np.hypot(*(corners[2] - corners[1])))
        ) / 2.0
        out_height = int(round(min(side, crop.height)))
        out_width = int(round(out_height * CARD_ASPECT_WIDTH / CARD_ASPECT_HEIGHT))
        if out_height < 64 or out_width < 46:
            return None, None
        destination = np.array(
            [
                [0.0, 0.0],
                [out_width - 1.0, 0.0],
                [out_width - 1.0, out_height - 1.0],
                [0.0, out_height - 1.0],
            ],
            dtype=np.float64,
        )
        tight_inverse = np.linalg.inv(_homography(source, destination))
        divisor = float(tight_inverse[2, 2])
        if not math.isfinite(divisor) or abs(divisor) < 1e-12:
            return None, None
        tight_inverse = tight_inverse / divisor
        image = rgb.transform(
            (out_width, out_height),
            Image.Transform.PERSPECTIVE,
            _perspective_coefficients(tight_inverse),
            Image.Resampling.BICUBIC,
        )
        return image, source
    except (ValueError, TypeError, np.linalg.LinAlgError):
        return None, None


def _native_crop(
    rgb: Image.Image, corners: Any, pad: int, rotation: int = 0
) -> Image.Image | None:
    """Warp the original raster with the detected corners.

    Returns ``None`` -- never raises, and never substitutes an upscale -- when
    the corners are unusable. The destination is the card's 63:88 frame fitted
    inside the measured quad, with a small clamped margin sampled from the
    source for safety. ``rotation`` maps corners measured on a turned frame
    back onto the original raster before the warp.

    The corners it warps are also the quad ``_native_crop_with_quad`` returns;
    this wrapper is for callers that only want the pixels.
    """
    return _native_crop_with_quad(rgb, corners, pad, rotation)[0]


def _restore_card_aspect(square: Image.Image) -> Image.Image:
    """Resize a square dewarp back to the card's 63:88 portrait frame."""
    rgb = square if square.mode == "RGB" else square.convert("RGB")
    width = max(1, int(rgb.width))
    height = max(1, int(round(width * CARD_ASPECT_HEIGHT / CARD_ASPECT_WIDTH)))
    if (rgb.width, rgb.height) == (width, height):
        return rgb
    return rgb.resize((width, height), Image.Resampling.LANCZOS)


def _number(value: Any) -> float | None:
    """A finite float from a detector result, or ``None``."""
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    return number if math.isfinite(number) else None


def propose_with_collectorvision(
    rgb_image: Image.Image | None,
    reference: Image.Image | None = None,
    languages: list[str] | None = None,
) -> ProposalCrop | None:
    """Detect, warp and identify a crop; identify it when that is possible.

    Detection locates the card; the crop is a native warp of the original
    pixels with those corners, falling back to the library's dewarp raster only
    when the corners are unusable. A detection or crop failure returns ``None``
    so the caller keeps its phone-quad path. Orientation selection and
    catalogue identification are optional: any exception there leaves
    ``identification`` as ``None`` and ``turned_cw`` as 0 while the crop is
    still returned, because the crop is the artefact the pipeline needs and the
    identity is a bonus. The proposal also carries the detected corners its warp
    was built from (``quad``), so a caller measures edge clearance from the same
    detection instead of running a second one. This function never raises.

    ``languages`` limits identification to those card languages' catalogues,
    like ``identify_with_collectorvision``. Without it every loaded catalogue is
    searched, and a modern English card can come back as its Japanese release,
    which has the same artwork (37 of 42 camera answers on English Dev scans,
    2026-12-05). The crop does not depend on it.
    """
    if rgb_image is None:
        return None

    # Detection is the proposal's anchor. Initialisation is inside the guard
    # too: an unexpected failure while loading must fall back rather than reach
    # the request path.
    try:
        engine = _load_engine()
        if engine is None:
            return None
        rgb = rgb_image if rgb_image.mode == "RGB" else rgb_image.convert("RGB")
        bgr = _to_bgr(rgb)

        attempts = _locate_card(engine.detector, bgr, (rgb.width, rgb.height))
        accepted = _accepted(attempts)
        if accepted is None:
            return None
        detection = accepted.detection
        detection_mode = accepted.mode
        frame = accepted.frame
        pad = accepted.pad
        rotation = accepted.rotation
    except Exception as exc:  # noqa: BLE001 - a proposal must never fail a scan
        logger.warning(
            "CollectorVision proposal failed; the phone crop will be used: %s: %s",
            type(exc).__name__,
            exc,
        )
        return None

    # The crop is built from the original pixels with the detected corners.
    # The library's dewarp square is still produced because the embedder needs
    # it for identification and the half-turn choice; it is only the crop's
    # source when the corners cannot drive a homography.
    report: dict = {}
    try:
        reference_rgb = None
        if reference is not None:
            reference_rgb = reference if reference.mode == "RGB" else reference.convert("RGB")
        crop, quad = _native_crop_with_quad(
            rgb, detection.corners, pad, rotation, reference=reference_rgb, report=report
        )
    except Exception as exc:  # noqa: BLE001 - an unusable warp falls back
        logger.debug("native CollectorVision crop failed: %s: %s", type(exc).__name__, exc)
        crop, quad = None, None
    refine_method = report.get("refine") if crop is not None else None
    card_quad = report.get("card_quad") if refine_method else None
    crop_raster = CROP_RASTER_NATIVE if crop is not None else None
    try:
        square = detection.dewarp(frame)
    except Exception as exc:  # noqa: BLE001 - identification is optional
        logger.debug("CollectorVision dewarp failed: %s: %s", type(exc).__name__, exc)
        square = None
    if crop is None:
        if square is None:
            return None
        try:
            crop = _restore_card_aspect(square)
        except Exception as exc:  # noqa: BLE001 - a proposal must never fail a scan
            logger.warning(
                "CollectorVision proposal failed; the phone crop will be used: "
                "%s: %s",
                type(exc).__name__,
                exc,
            )
            return None
        crop_raster = CROP_RASTER_EMBEDDER

    # The crop exists. Identification and the half-turn choice may fail for any
    # reason -- a missing catalogue, an embedder error, a rotation helper -- and
    # the crop is still what the pipeline came for, so keep it unturned and
    # unidentified instead of discarding a good detection.
    identification = None
    turned_cw = 0
    image = crop
    if square is None:
        return ProposalCrop(
            image=image,
            width=image.width,
            height=image.height,
            identification=None,
            turned_cw=0,
            detection=detection_mode,
            crop_raster=crop_raster,
            quad=quad,
            refine=refine_method,
            card_quad=card_quad,
        )
    try:
        upright_embedding = engine.embedder.embed(square)
        turned_square = engine.rotate_180(square)
        turned_embedding = engine.embedder.embed(turned_square)
        from services.cv_catalog import games_for_languages

        games = games_for_languages(languages) if languages else None
        upright_hits = _search(engine, upright_embedding, 1, games)
        turned_hits = _search(engine, turned_embedding, 1, games)

        upright_score = _score(upright_hits)
        turned_score = _score(turned_hits)
        if refine_method == "reference":
            # Matched to the catalogue image, the crop is upright by
            # construction: the embeddings still choose the identification,
            # but never turn these pixels.
            hits = (
                turned_hits
                if turned_score is not None
                and (upright_score is None or turned_score > upright_score)
                else upright_hits
            )
        elif turned_score is not None and (
            upright_score is None or turned_score > upright_score
        ):
            hits = turned_hits
            # The crop has the same orientation as the square it was derived
            # from only when it is the dewarp raster; either way a half turn
            # of the returned pixels is exactly the chosen turned copy.
            image = crop.transpose(Image.Transpose.ROTATE_180)
            turned_cw = 180
        else:
            hits = upright_hits

        record = hits[0] if hits else {}
        identification = CvIdentification(
            id=_text(record.get("id")),
            name=_text(record.get("name")),
            score=_score(hits),
        )
    except Exception as exc:  # noqa: BLE001 - identity is optional; the crop is not
        logger.warning(
            "CollectorVision identification failed; returning the crop without "
            "it: %s: %s",
            type(exc).__name__,
            exc,
        )
        identification = None
        turned_cw = 0
        image = crop

    return ProposalCrop(
        image=image,
        width=image.width,
        height=image.height,
        identification=identification,
        turned_cw=turned_cw,
        detection=detection_mode,
        crop_raster=crop_raster,
        quad=quad,
        refine=refine_method,
        card_quad=card_quad,
    )


# ── Live identification (Live scan) ──────────────────────────────────────────
#
# The capture page sends a small crop around the card it is tracking a few
# times a second and asks only "which card is this?". This is the
# identification half of a proposal without the crop: detect, dewarp, embed
# both half turns, and return the catalog's best few records. Nothing is stored.
# Measured on real lab clips and phone videos (2026-12-02): with the card at
# least ~240 px tall, every answer scoring >= 0.7 was the right card, at about
# 110 ms on the Dev CPU.

IDENTIFY_TOP_K = 3


@dataclass(frozen=True)
class CvMatch:
    """One catalog record, as the capture page needs it."""

    id: str | None
    name: str | None
    set: str | None
    number: str | None
    score: float | None
    # The card language of the catalogue it came from ("en", "ja").
    lang: str | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "set": self.set,
            "number": self.number,
            "score": self.score,
            "lang": self.lang,
        }


@dataclass(frozen=True)
class LiveIdentification:
    """The best few catalog records for a frame, best first."""

    matches: list[CvMatch]
    turned_cw: int
    detection: str
    detect_ms: float
    identify_ms: float
    # With several catalogues searched together (no language asked for), each
    # catalogue's own best few, keyed by card language: the same artwork is in
    # both, so which catalogue scores higher on one crop is a weak signal
    # (frontend/src/utils/identityLanguage.js decides over a session).
    by_language: dict[str, list[CvMatch]] | None = None


def _match(record: Any) -> CvMatch:
    record = record if isinstance(record, dict) else {}
    metadata = record.get("metadata") if isinstance(record.get("metadata"), dict) else {}
    score = record.get("score")
    try:
        score = None if score is None else round(float(score), 4)
    except (TypeError, ValueError):
        score = None
    if score is not None and not math.isfinite(score):
        score = None
    from services.cv_catalog import GAME_LANGUAGES

    return CvMatch(
        id=_text(record.get("id")),
        name=_text(record.get("name")),
        set=_text(metadata.get("set")),
        number=_text(metadata.get("collector_number")),
        score=score,
        lang=GAME_LANGUAGES.get(record.get("_catalog") or "pokemon"),
    )


def identify_with_collectorvision(
    rgb_image: Image.Image | None,
    top_k: int = IDENTIFY_TOP_K,
    languages: list[str] | None = None,
) -> LiveIdentification | None:
    """Identify the card in a frame; ``None`` when there is no card or no engine.

    The same detection chain as a proposal (including its retries), then the
    embedder on the library's dewarp square, upright and turned 180 degrees,
    keeping whichever half turn's best record scores higher. ``languages``
    limits the search to those card languages' catalogues (all loaded ones
    when none of them is loaded). Never raises.
    """
    if rgb_image is None:
        return None
    try:
        engine = _load_engine()
        if engine is None:
            return None
        rgb = rgb_image if rgb_image.mode == "RGB" else rgb_image.convert("RGB")
        started = time.perf_counter()
        attempts = _locate_card(engine.detector, _to_bgr(rgb), (rgb.width, rgb.height))
        accepted = _accepted(attempts)
        detect_ms = (time.perf_counter() - started) * 1000.0
        if accepted is None:
            return None
        started = time.perf_counter()
        square = accepted.detection.dewarp(accepted.frame)
        k = max(1, int(top_k))
        from services.cv_catalog import games_for_languages

        from services.cv_catalog import GAME_LANGUAGES

        games = games_for_languages(languages) if languages else None
        upright_embedding = engine.embedder.embed(square)
        turned_embedding = engine.embedder.embed(engine.rotate_180(square))
        upright = _search(engine, upright_embedding, k, games)
        turned = _search(engine, turned_embedding, k, games)
        upright_score, turned_score = _score(upright), _score(turned)
        use_turned = turned_score is not None and (
            upright_score is None or turned_score > upright_score
        )
        hits = turned if use_turned else upright
        by_language = None
        loaded = list(engine.catalogs or {})
        if games is None and len(loaded) > 1:
            embedding = turned_embedding if use_turned else upright_embedding
            by_language = {
                GAME_LANGUAGES.get(game, game): [_match(record) for record in _search(engine, embedding, k, [game])]
                for game in loaded
            }
        identify_ms = (time.perf_counter() - started) * 1000.0
        return LiveIdentification(
            matches=[_match(record) for record in hits[:k]],
            turned_cw=180 if use_turned else 0,
            detection=accepted.mode,
            detect_ms=detect_ms,
            identify_ms=identify_ms,
            by_language=by_language,
        )
    except Exception as exc:  # noqa: BLE001 - a live probe must never fail a request
        logger.warning(
            "CollectorVision live identification failed: %s: %s",
            type(exc).__name__,
            exc,
        )
        return None
