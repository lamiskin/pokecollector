"""A labelled scan corpus, kept on instances that opt in (Dev).

A scan's uploaded photo is most valuable the moment it is reviewed: the
reviewer has just said which card it is. With ``SCAN_CORPUS_DIR`` set **and the
admin's Debug Mode on** (Settings, ``debug_mode``), every scan is copied there
when it is reviewed (or withdrawn, or its scan is deleted or expires), with a
label:

    SCAN_CORPUS_DIR/u{user_id}/{item_id}/
        original.jpg              the photo the scanner received
        geometry.json             the phone's capture geometry, if any
        straighten.json           CollectorVision's crop and answer at upload
        straight-*.jpg            the derived crops
        frame-*.jpg / .json       the full-frame snapshot(s) of that capture
        label.json                outcome, confirmed card, scanner's reading

``outcome`` is ``confirmed`` (a card was chosen), ``dismissed``, ``withdrawn``
(Live scan: taken back from the tray after it went up), or, for a scan never
reviewed, ``job-deleted`` / ``expired``. Nothing is copied unless the
variable is set and Debug Mode is on, so the released behaviour is unchanged.

Label versions: v1 the outcome and the scanner's reading; v2 (2026-12-03) adds
the card's place in the full frame, the capture context and the review; v3
(2026-12-04) records what actually ran: the scanner's provider and model as
stamped at recognition, the CollectorVision identity at upload, and the
browser's detector and identity-rule versions.
Archiving never fails the request that triggered it: a problem is logged and
the delete goes ahead.

The corpus holds photos of the collector's cards and whatever they rested on.
It lives in the instance's own directory and is never committed or uploaded.
"""

from __future__ import annotations

import datetime
import json
import logging
import os
import shutil
import threading
from pathlib import Path
from typing import Any, Iterable

logger = logging.getLogger(__name__)

CORPUS_ENV = "SCAN_CORPUS_DIR"
_index_lock = threading.Lock()
LABEL_VERSION = 3


DEBUG_SETTING_KEY = "debug_mode"


def debug_enabled(db) -> bool:
    """The admin's Debug Mode (Settings): the corpus, the capture context and the
    per-batch frame uploads are debug data and only collected while it is on.
    Read from the database so every worker agrees; the in-process flag that
    debug logging keeps is the fallback when the read fails."""
    try:
        from models import Setting

        row = db.get(Setting, DEBUG_SETTING_KEY) if db is not None else None
        if row is not None:
            return str(row.value).lower() == "true"
        return False
    except Exception:  # noqa: BLE001
        try:
            from services.debug_logging import is_debug_logging_enabled

            return is_debug_logging_enabled()
        except Exception:  # noqa: BLE001
            return False


def collecting(db) -> Path | None:
    """Where to archive now: the corpus directory when it is configured and
    Debug Mode is on, else None."""
    root = corpus_root()
    return root if root is not None and debug_enabled(db) else None


def corpus_root() -> Path | None:
    raw = (os.environ.get(CORPUS_ENV) or "").strip()
    return Path(raw) if raw else None


def _json_default(value: Any):
    if isinstance(value, (datetime.datetime, datetime.date)):
        return value.isoformat()
    return str(value)


def _card_summary(db, card_id: str | None) -> dict | None:
    if not card_id:
        return None
    from models import Card, Set

    card = db.get(Card, card_id)
    if card is None:
        return {"id": card_id}
    set_row = (
        db.query(Set).filter(Set.tcg_set_id == card.set_id, Set.lang == card.lang).first()
        if card.set_id else None
    )
    return {
        "id": card.id,
        "name": card.name,
        "set_id": card.set_id,
        "set": set_row.name if set_row else None,
        "number": card.number,
        "lang": card.lang,
        "image": card.images_small,
        # A card the reviewer created from this photo (not in the catalogue).
        "custom": bool(card.is_custom),
    }


def _witness_files(user_id: int, attempt_id: str | None) -> list[Path]:
    """The full-frame snapshots the capture page stored for this capture."""
    if not attempt_id:
        return []
    live_scan = (os.environ.get("LIVE_SCAN_DIR") or "").strip()
    if not live_scan:
        return []
    directory = Path(live_scan) / "witnesses" / f"u{int(user_id)}"
    try:
        return sorted(p for p in directory.glob(f"{attempt_id}-*") if p.is_file())
    except OSError:
        return []


def _review_summary(item) -> dict:
    """Which candidate the reviewer took, where it came from, and how long it took."""
    matches = item.matches if isinstance(item.matches, list) else []
    index = next(
        (i for i, match in enumerate(matches) if isinstance(match, dict) and match.get("id") == item.confirmed_card_id),
        None,
    )
    seconds = None
    if item.confirmed_at and item.created_at:
        seconds = round((item.confirmed_at - item.created_at).total_seconds(), 1)
    return {
        "candidateIndex": index,
        "candidateSource": (matches[index].get("_source") or "scanner") if index is not None else None,
        "candidates": len(matches),
        "attempts": item.attempts,
        "secondsToReview": seconds,
    }


def _system_summary(db, item, manifest: dict | None = None, capture: dict | None = None) -> dict:
    """What produced this entry, so a result can be traced to the versions behind it.

    * ``scanner.used``: the provider and model that read the card's text, stamped
      on ``item.recognized`` when it was read (``_scanner``; a cached extraction
      keeps the stamp of the model that made it), and whether the Gemini
      fallback ran. ``scanner.configured`` is the user's setting at archive time,
      which may differ when the settings changed in between.
    * ``cv.upload``: the CollectorVision identity that straightened and named the
      upload (library commit, detector and embedder files with SHA-256,
      catalogue key and version), copied from the straighten manifest.
      ``cv.now`` is the catalogue versions installed at archive time.
    * ``capture``: the browser's versions (detector model, identity rule), sent
      with the capture.
    * ``appVersion``: /app/VERSION.
    """
    summary: dict[str, Any] = {}
    try:
        summary["appVersion"] = Path("/app/VERSION").read_text().strip() or None
    except OSError:
        summary["appVersion"] = None
    recognized = getattr(item, "recognized", None)
    recognized = recognized if isinstance(recognized, dict) else {}
    configured = None
    try:
        from services.scan_providers import resolve_model, resolve_provider_name

        provider = resolve_provider_name(db, item.user_id)
        configured = {"provider": provider, "model": resolve_model(db, item.user_id, provider)}
    except Exception:  # noqa: BLE001
        configured = None
    summary["scanner"] = {
        "used": recognized.get("_scanner") or None,
        "fallbackUsed": recognized.get("_gemini_fallback_used"),
        "configured": configured,
    }
    now = None
    try:
        from services import cv_catalog, cv_crop

        now = cv_crop.catalog_versions() or {game: None for game in cv_catalog.installed_games()}
    except Exception:  # noqa: BLE001
        now = None
    upload = (manifest or {}).get("cvIdentity") if isinstance(manifest, dict) else None
    summary["cv"] = {
        "upload": upload,
        "uploadState": (manifest or {}).get("state") if isinstance(manifest, dict) else None,
        "now": now,
    }
    summary["capture"] = (capture or {}).get("versions") if isinstance(capture, dict) else None
    return summary


def archive_item(
    db,
    item,
    outcome: str,
    *,
    relative_path: str | None = None,
    collection: dict | None = None,
    root: Path | None = None,
    dismiss_reason: str | None = None,
) -> Path | None:
    """Copy one scan's photo, its sidecars and a label into the corpus.

    Call before the photo is deleted; pass ``relative_path`` when the item's
    ``image_path`` has already been cleared. Returns the entry's directory, or
    None when the corpus is off or there is no photo. Never raises.
    """
    root = root or collecting(db)
    relative_path = relative_path or getattr(item, "image_path", None)
    if root is None or not relative_path:
        return None
    try:
        from services.scan_storage import (
            geometry_sidecar_path,
            resolve_scan_path,
            straighten_artifact_paths,
            straighten_manifest_path,
        )

        source = resolve_scan_path(relative_path)
        if not source.is_file():
            return None
        entry = root / f"u{int(item.user_id)}" / str(int(item.id))
        entry.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, entry / "original.jpg")
        geometry = None
        geometry_path = geometry_sidecar_path(source)
        if geometry_path.is_file():
            shutil.copy2(geometry_path, entry / "geometry.json")
            try:
                geometry = json.loads(geometry_path.read_text())
            except (OSError, ValueError):
                geometry = None
        manifest = straighten_manifest_path(source)
        straighten = None
        if manifest.is_file():
            shutil.copy2(manifest, entry / "straighten.json")
            try:
                straighten = json.loads(manifest.read_text())
            except (OSError, ValueError):
                straighten = None
        for artifact in straighten_artifact_paths(source):
            if artifact.is_file():
                shutil.copy2(artifact, entry / artifact.name.replace(source.stem + ".", ""))
        attempt_id = (geometry or {}).get("attemptId") if isinstance(geometry, dict) else None
        frames = []
        for witness in _witness_files(item.user_id, attempt_id):
            name = f"frame-{witness.name}"
            shutil.copy2(witness, entry / name)
            frames.append(name)
        matches = item.matches if isinstance(item.matches, list) else []
        label = {
            "v": LABEL_VERSION,
            "item": item.id,
            "job": item.job_id,
            "position": item.position,
            "uploadedAt": item.created_at,
            "archivedAt": datetime.datetime.utcnow(),
            "outcome": outcome,
            # Why a dismissed scan was dismissed (review asks with Debug Mode on).
            "dismissReason": dismiss_reason if outcome == "dismissed" else None,
            "confirmed": _card_summary(db, item.confirmed_card_id),
            "confirmedAt": item.confirmed_at,
            "status": item.status,
            "scanner": {
                "recognized": item.recognized,
                "matches": [
                    # `_source` says where a candidate came from when the scanner
                    # did not offer it ("cv", "manual"): a scan the scanner got
                    # wrong and the camera got right is the corpus's best case.
                    {key: match.get(key) for key in ("id", "name", "set", "number", "lang", "image", "_source")}
                    for match in matches[:5] if isinstance(match, dict)
                ],
                "noCandidates": item.no_candidates,
            },
            "attemptId": attempt_id,
            "frames": frames,
            # Where the card sits in the full frame, and how it was captured
            # (trigger, hold, the camera's answer then, session, device): copied
            # from the capture's geometry, which geometry.json also holds.
            "frame": (geometry or {}).get("frame") if isinstance(geometry, dict) else None,
            "capture": (geometry or {}).get("capture") if isinstance(geometry, dict) else None,
            "review": _review_summary(item),
            # What was added to the collection, when the review added it here.
            "collection": collection,
            "system": _system_summary(
                db, item, straighten,
                (geometry or {}).get("capture") if isinstance(geometry, dict) else None,
            ),
        }
        if (label.get("confirmed") or {}).get("custom") and label["review"].get("candidateIndex") is None:
            label["review"]["candidateSource"] = "custom"
        traces = []
        for trace in _trace_files(item.user_id, item.job_id, item.id):
            shutil.copy2(trace, entry / f"trace-{trace.name}")
            traces.append(f"trace-{trace.name}")
        label["traces"] = traces
        (entry / "label.json").write_text(json.dumps(label, indent=2, default=_json_default))
        append_index(root, label)
        return entry
    except Exception:  # noqa: BLE001 - the corpus must never block a review or a delete
        logger.warning("scan corpus: item %s not archived", getattr(item, "id", None), exc_info=True)
        return None


def archive_items(db, items: Iterable, outcome: str) -> int:
    """Archive several scans (a deleted or expired job); the count archived.

    A scan already reviewed still has its photo (kept until the scan is
    deleted); it reaches here when its job goes, and is archived as
    ``confirmed``, not as ``outcome``: the reviewer did say which card it is.
    """
    if collecting(db) is None:
        return 0
    archived = 0
    for item in items:
        own = "confirmed" if getattr(item, "resolved", False) and getattr(item, "confirmed_card_id", None) else outcome
        if archive_item(db, item, own) is not None:
            archived += 1
    return archived


def _existing_label_path(user_id: int, item_id: int) -> tuple[Path, Path] | None:
    """The corpus entry and its label when one was already archived.

    Deliberately independent of Debug Mode: an entry written while Debug Mode
    was on still needs its label corrected if the scan is later reopened or a
    dismissal reason is set. Best effort, never raises.
    """
    root = corpus_root()
    if root is None:
        return None
    entry = root / f"u{int(user_id)}" / str(int(item_id))
    label_path = entry / "label.json"
    if not label_path.is_file():
        return None
    return root, label_path


def _rewrite_label(root: Path, label_path: Path, label: dict) -> None:
    label_path.write_text(json.dumps(label, indent=2, default=_json_default))
    rebuild_index(root)


def reopen_label(user_id: int, item_id: int) -> bool:
    """A reopened scan is no longer confirmed in the corpus.

    Best effort after the reopen commits: a problem is logged and returns
    False, never failing the request.
    """
    try:
        found = _existing_label_path(user_id, item_id)
        if found is None:
            return False
        root, label_path = found
        label = json.loads(label_path.read_text())
        label["outcome"] = "reopened"
        label["confirmed"] = None
        label["confirmedAt"] = None
        label["dismissReason"] = None
        label["collection"] = None
        _rewrite_label(root, label_path, label)
        return True
    except Exception:  # noqa: BLE001 - the corpus must never block a reopen
        logger.warning("scan corpus: item %s not reopened", item_id, exc_info=True)
        return False


def set_dismiss_reason_label(user_id: int, item_id: int, dismiss_reason: str | None) -> bool:
    """Update the stored reason on an already dismissed scan's corpus label."""
    try:
        found = _existing_label_path(user_id, item_id)
        if found is None:
            return False
        root, label_path = found
        label = json.loads(label_path.read_text())
        if label.get("outcome") != "dismissed":
            return False
        label["dismissReason"] = dismiss_reason
        _rewrite_label(root, label_path, label)
        return True
    except Exception:  # noqa: BLE001 - the corpus must never block a request
        logger.warning("scan corpus: item %s dismiss reason not updated", item_id, exc_info=True)
        return False


def _trace_files(user_id: int, job_id: int, item_id: int) -> list[Path]:
    """The scanner's own trace of this scan (prompt, raw answer, ranking), where
    the user has scan diagnostics on; empty otherwise."""
    try:
        from services import scan_trace

        pattern = f"job{int(job_id)}-item{int(item_id)}-*.json"
        found: set[Path] = set()
        for root in scan_trace._cleanup_roots():
            user_dir = scan_trace._user_dir(user_id, root)
            if user_dir is not None and user_dir.is_dir():
                found.update(user_dir.glob(f"*/{pattern}"))
        return sorted(found)
    except Exception:  # noqa: BLE001 - a trace is a bonus
        return []


def _index_row(label: dict) -> dict:
    """One line of the corpus index: enough to filter and count without opening
    every entry (who, what happened, the truth, what each side said)."""
    confirmed = label.get("confirmed") or {}
    matches = (label.get("scanner") or {}).get("matches") or []
    capture = label.get("capture") or {}
    identity = capture.get("identity") or {}
    review = label.get("review") or {}
    system = label.get("system") or {}
    truth = confirmed.get("id")
    return {
        "item": label.get("item"),
        "job": label.get("job"),
        "archivedAt": label.get("archivedAt"),
        "outcome": label.get("outcome"),
        "dismissReason": label.get("dismissReason"),
        "truth": truth,
        "truthName": confirmed.get("name"),
        "lang": confirmed.get("lang"),
        "scannerTop": matches[0].get("id") if matches else None,
        "scannerTopRight": (matches[0].get("id") == truth) if (matches and truth) else None,
        "truthRank": review.get("candidateIndex"),
        "truthSource": review.get("candidateSource"),
        "liveName": identity.get("name"),
        "liveScore": identity.get("score"),
        "liveAgeMs": identity.get("ageMs"),
        # The name live identity gave this capture, which may come after the
        # shutter (and differ from liveName when that was the previous card).
        "namedName": (capture.get("named") or {}).get("name"),
        "namedAfterMs": (capture.get("named") or {}).get("afterMs"),
        "alertOwned": (capture.get("alerts") or {}).get("owned"),
        "alertSetAside": (capture.get("alerts") or {}).get("setAside"),
        "trigger": capture.get("trigger"),
        "mode": (capture.get("session") or {}).get("mode"),
        "phone": (capture.get("device") or {}).get("phone"),
        "frames": len([name for name in label.get("frames") or [] if name.endswith(".jpg")]),
        "hasFramePosition": bool(label.get("frame")),
        "scannerModel": ((system.get("scanner") or {}).get("used") or {}).get("model"),
        "fallbackUsed": (system.get("scanner") or {}).get("fallbackUsed"),
        "cvCatalog": _cv_catalog(system),
    }


def _cv_catalog(system: dict) -> str | None:
    upload = (system.get("cv") or {}).get("upload") or {}
    if upload.get("catalogKey"):
        return f"{upload['catalogKey']}@{upload.get('catalogVersion')}"
    return None


def append_index(root: Path, label: dict) -> None:
    """Append one entry to ``index.jsonl`` (rebuilt by ``rebuild_index``)."""
    with _index_lock:
        with (root / "index.jsonl").open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(_index_row(label), default=_json_default) + "\n")


def rebuild_index(root: Path | None = None) -> int:
    """Rewrite ``index.jsonl`` from every entry's label; the number of entries."""
    root = root or corpus_root()
    if root is None or not root.is_dir():
        return 0
    rows = []
    for label_path in sorted(root.glob("u*/*/label.json")):
        try:
            rows.append(_index_row(json.loads(label_path.read_text())))
        except (OSError, ValueError):
            continue
    rows.sort(key=lambda row: (str(row.get("archivedAt") or ""), row.get("item") or 0))
    temporary = root / ".index.jsonl.tmp"
    temporary.write_text("".join(json.dumps(row, default=_json_default) + "\n" for row in rows), encoding="utf-8")
    os.replace(temporary, root / "index.jsonl")
    return len(rows)
