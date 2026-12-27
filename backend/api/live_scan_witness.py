"""Full-frame snapshots ("witness frames") for Live scan captures (Debug Mode).

A staged capture keeps only its padded crop and geometry, so the frame the crop
came from is gone: a faithfully cropped neighbouring card and the intended card
look identical afterwards. With Debug Mode on, Live scan therefore uploads one small
downscaled full-frame JPEG per staged capture, linked by the attempt id and the
capture's frame identity so a witness can never be paired with a different
capture.

Storage is owner-scoped: ``LIVE_SCAN_DIR/witnesses/u{user_id}/`` holds one
``{attemptId}-{frameKey}.jpg`` per witness beside a small ``.json`` sidecar. The
image is stored exactly as posted (already downscaled by the client); the
sidecar records the owner, byte count, digest, pixel size, the client's
wall-clock capture time and, for a refused automatic attempt, the ``kind``
(``rejected``) and the reason the detector's frame was kept for investigation.

Writes are immutable and idempotent. A witness file is only ever created, never
replaced: an identical re-upload (same SHA-256) is accepted as a no-op, and
different bytes for the same ``{attemptId}-{frameKey}`` answer 409 and change
nothing, so a replayed upload cannot make an edited frame look verified by its
own digest. The whole batch is checked for conflicts before anything is written.

Limits are enforced before anything is written: the request body is read through
the shared bounded reader (16 MiB), each decoded JPEG is capped at 2 MiB,
and the attempt/frame keys must be short, safe filename tokens. Bytes must
actually decode as a JPEG, not merely start with the two-byte marker: a
truncated or mislabelled payload would otherwise be stored, hashed and later
read as evidence. An oversized or malformed entry is refused with its own status
and message rather than being stored partially. The routes share Live scan's
enable guard (``LIVE_SCAN_ENABLED``) and login dependency, so a disabled
instance answers 404 before authentication runs. Uploads also need Debug Mode
(403 otherwise), room in the account's quota (507 otherwise) and fewer than
``UPLOADS_PER_MINUTE`` recent requests from the account (429 otherwise).
"""

from __future__ import annotations

import base64
import datetime
import hashlib
import io
import json
import logging
import os
import re
import secrets
import threading
import time
from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse
from PIL import Image
from sqlalchemy.orm import Session

from api.live_scan_common import _read_bounded_body, _require_enabled, current_user_released, _storage_dir
from database import get_db
from models import User
from services.rate_limit import limiter
from services.scan_corpus import debug_enabled

logger = logging.getLogger(__name__)
router = APIRouter(dependencies=[Depends(_require_enabled)])

# 2026-12-03: 1,600 px full frames for the scan corpus (were 640 px, 600 KiB).
MAX_WITNESS_IMAGE_BYTES = 2 * 1024 * 1024
MAX_WITNESS_REQUEST_BYTES = 16 * 1024 * 1024
MAX_WITNESS_CAPTURES = 64
# Base64 is 4 bytes per 3 decoded bytes; a small allowance covers padding and
# the JSON envelope around one image before the decoded length is known.
MAX_WITNESS_IMAGE_B64 = (MAX_WITNESS_IMAGE_BYTES * 4 // 3) + 8
# A witness describes a staged capture; a rejected one keeps the detector's
# input frame for a refused automatic attempt, tagged with why it was refused.
WITNESS_KINDS = ("witness", "rejected")
# 64 characters keeps `{attemptId}-{frameKey}.jpg.json` comfortably inside a
# filesystem's 255-byte name limit while accepting UUIDs and frame times.
_KEY_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._:-]{0,63}")
NO_STORE = {"Cache-Control": "no-store"}


DEFAULT_QUOTA_MB = 2048
UPLOADS_PER_MINUTE = 30

_recent_uploads: dict[int, list[float]] = {}
_recent_uploads_lock = threading.Lock()


def _limit_upload_rate(user_id: int) -> None:
    """Refuse an account's upload before its body is read when it sends too many."""
    now = time.monotonic()
    with _recent_uploads_lock:
        recent = [stamp for stamp in _recent_uploads.get(user_id, ()) if now - stamp < 60]
        if len(recent) < UPLOADS_PER_MINUTE:
            _recent_uploads[user_id] = [*recent, now]
            return
    raise HTTPException(
        status_code=429,
        detail="Too many Live scan frame uploads. Try again in a minute.",
        headers={**NO_STORE, "Retry-After": str(max(1, int(61 - (now - recent[0]))))},
    )


def _retention_days() -> int:
    """Age at which stored frames are deleted (``LIVE_SCAN_FRAME_RETENTION_DAYS``); 0 keeps them."""
    try:
        return max(int(os.getenv("LIVE_SCAN_FRAME_RETENTION_DAYS") or 0), 0)
    except ValueError:
        return 0


def purge_expired_frames() -> int:
    """Delete account frames and sidecars older than the retention age, if one is set."""
    days = _retention_days()
    if not days:
        return 0
    cutoff = time.time() - days * 86400
    removed = 0
    for path in _witnesses_dir().glob("u*/*.jpg"):
        try:
            if path.is_symlink() or path.stat().st_mtime >= cutoff:
                continue
            # Sidecar first: a frame left behind by a failure is found again.
            path.with_name(f"{path.name}.json").unlink(missing_ok=True)
            path.unlink()
            removed += 1
        except OSError:
            logger.warning("Could not delete an expired Live scan frame", exc_info=True)
    return removed


def _quota_bytes() -> int:
    """How much one account may store (``LIVE_SCAN_FRAME_QUOTA_MB``)."""
    try:
        megabytes = int(os.getenv("LIVE_SCAN_FRAME_QUOTA_MB") or DEFAULT_QUOTA_MB)
    except ValueError:
        megabytes = DEFAULT_QUOTA_MB
    return max(megabytes, 0) * 1024 * 1024


def _stored_bytes(directory: Path) -> int:
    with os.scandir(directory) as entries:
        return sum(entry.stat().st_size for entry in entries if entry.is_file())


def _require_debug_mode(db: Session = Depends(get_db)) -> None:
    """Frames are debug data: refuse them unless the admin is collecting it."""
    enabled = debug_enabled(db)
    # Hand the connection back before the upload is read (see current_user_released).
    db.close()
    if not enabled:
        raise HTTPException(status_code=403, detail="Debug Mode is off.", headers=NO_STORE)


def _witnesses_dir() -> Path:
    return _storage_dir() / "witnesses"


def _owner_dir(user: User) -> Path:
    """The one directory this account's witnesses live in.

    Ownership is structural, not a sidecar field that could be rewritten: a
    request is only ever resolved inside its own account's directory, so no
    name can reach a file another account wrote.
    """
    return _witnesses_dir() / f"u{int(user.id)}"


def _validated_key(value: object, field: str, index: int) -> str:
    """A short, filename-safe attempt id or frame identity.

    Numeric frame identities (a detector sequence number, a video frame time)
    are accepted and stringified; anything else that is not a plain token is
    refused. The value is part of the stored filename, so this is the only thing
    standing between a client and a path traversal.
    """
    if isinstance(value, bool) or value is None:
        raise HTTPException(
            status_code=422,
            detail=f"Captures[{index}].{field} is required.",
            headers=NO_STORE,
        )
    if isinstance(value, (int, float)):
        value = str(value)
    if not isinstance(value, str) or not _KEY_PATTERN.fullmatch(value.strip()):
        raise HTTPException(
            status_code=422,
            detail=(
                f"Captures[{index}].{field} must be a short token of letters, "
                "digits, dot, colon, underscore or hyphen."
            ),
            headers=NO_STORE,
        )
    return value.strip()


def _validated_reason(value: object, field: str, index: int) -> str | None:
    """An optional short token naming why a frame was kept (e.g. ``too-soft``)."""
    if value is None:
        return None
    if not isinstance(value, str) or not _KEY_PATTERN.fullmatch(value.strip()):
        raise HTTPException(
            status_code=422,
            detail=(
                f"Captures[{index}].{field} must be a short token of letters, "
                "digits, dot, colon, underscore or hyphen."
            ),
            headers=NO_STORE,
        )
    return value.strip()


def _validated_kind(entry: dict, index: int) -> str:
    kind = entry.get("kind", "witness")
    if kind is None:
        return "witness"
    if not isinstance(kind, str) or kind.strip().lower() not in WITNESS_KINDS:
        raise HTTPException(
            status_code=422,
            detail=f"Captures[{index}].kind must be one of: {', '.join(WITNESS_KINDS)}.",
            headers=NO_STORE,
        )
    return kind.strip().lower()


def _decode_jpeg(entry: dict, index: int) -> tuple[bytes, int, int]:
    """Decode one entry's image, proving it is a JPEG that decodes end to end.

    The two-byte marker alone is not evidence: any prefix followed by garbage
    would be stored, digested and later served as a witness. Pillow parses the
    container and ``load()`` forces a full decode, so a truncated scan or a
    mislabelled PNG is refused here instead of becoming corpus evidence.
    Returns the exact bytes to store and their pixel size.
    """
    encoded = entry.get("jpegBase64")
    if not isinstance(encoded, str) or not encoded.strip():
        raise HTTPException(
            status_code=422,
            detail=f"Captures[{index}].jpegBase64 is required.",
            headers=NO_STORE,
        )
    encoded = encoded.strip()
    if len(encoded) > MAX_WITNESS_IMAGE_B64:
        raise HTTPException(
            status_code=413,
            detail=(
                f"Captures[{index}] is larger than the 2 MiB witness limit."
            ),
            headers=NO_STORE,
        )
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, TypeError):
        raise HTTPException(
            status_code=422,
            detail=f"Captures[{index}].jpegBase64 is not valid base64.",
            headers=NO_STORE,
        )
    if len(data) > MAX_WITNESS_IMAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail=(
                f"Captures[{index}] is larger than the 2 MiB witness limit."
            ),
            headers=NO_STORE,
        )
    try:
        with Image.open(io.BytesIO(data)) as image:
            if image.format != "JPEG":
                raise ValueError(f"format is {image.format!r}, not JPEG")
            image.load()
            width, height = image.size
    except Exception:
        raise HTTPException(
            status_code=422,
            detail=f"Captures[{index}] is not a decodable JPEG image.",
            headers=NO_STORE,
        )
    if not width or not height:
        raise HTTPException(
            status_code=422,
            detail=f"Captures[{index}] has no pixel size.",
            headers=NO_STORE,
        )
    return data, width, height


def _create_exclusive(path: Path, data: bytes) -> bool:
    """Write ``data`` to ``path`` only if it does not exist.

    The bytes are written to a unique mode-0600 temp file and hard-linked into
    place, which is atomic and never clobbers a file another request already
    created. Returns False when the name already exists; the caller then reads
    the existing bytes and decides between a no-op and a conflict.
    """
    temp = path.with_name(f".{path.name}.{secrets.token_hex(8)}.tmp")
    descriptor = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        # ``os.open``'s mode is filtered by the umask; fchmod makes 0600 exact.
        os.fchmod(descriptor, 0o600)
        with os.fdopen(descriptor, "wb") as handle:
            descriptor = None
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.link(temp, path)
        except FileExistsError:
            return False
        except OSError:
            # A filesystem without hard links: fall back to a no-clobber check
            # plus rename, which is still create-if-absent for this single
            # process and never truncates an existing file.
            if path.exists():
                return False
            os.replace(temp, path)
        return True
    finally:
        if descriptor is not None:
            os.close(descriptor)
        try:
            temp.unlink()
        except OSError:
            pass


def _existing_digest(path: Path) -> str | None:
    try:
        return hashlib.sha256(path.read_bytes()).hexdigest()
    except OSError:
        return None


def _conflict(name: str, index: int) -> HTTPException:
    return HTTPException(
        status_code=409,
        detail=(
            f"Captures[{index}] conflicts with the stored witness {name}: "
            "different content for the same attempt and frame identity is "
            "refused, and the stored witness is unchanged."
        ),
        headers=NO_STORE,
    )


@limiter.exempt
@router.post("/witness")
async def upload_witness(
    request: Request,
    user: User = Depends(current_user_released),
    _debug: None = Depends(_require_debug_mode),
):
    """Store one small full-frame witness per staged capture.

    The body is ``{ "captures": [{ "attemptId", "frameKey", "capturedAt",
    "jpegBase64", "kind"?, "reason"? }] }``. Every entry is validated before
    anything is written, and every conflict is detected before the first write,
    so a rejected request leaves no half-recorded witness and never touches a
    stored one. The server adds the posting account's ``user_id``/``username``
    and its own ``receivedAt``; it is authoritative if the body repeats those
    keys.
    """
    _limit_upload_rate(user.id)
    raw = await _read_bounded_body(
        request,
        max_bytes=MAX_WITNESS_REQUEST_BYTES,
        detail="Witness request is larger than the 16 MiB limit.",
        headers=NO_STORE,
    )
    if not raw:
        raise HTTPException(400, "The witness request is empty.", headers=NO_STORE)
    try:
        payload = json.loads(raw)
    except ValueError:
        raise HTTPException(
            status_code=422,
            detail="The witness request is not valid JSON.",
            headers=NO_STORE,
        )
    if not isinstance(payload, dict) or not isinstance(payload.get("captures"), list):
        raise HTTPException(
            status_code=422,
            detail="The witness request must contain a captures array.",
            headers=NO_STORE,
        )
    captures = payload["captures"]
    if not captures:
        raise HTTPException(
            status_code=422,
            detail="The witness request contains no captures.",
            headers=NO_STORE,
        )
    if len(captures) > MAX_WITNESS_CAPTURES:
        raise HTTPException(
            status_code=422,
            detail=f"At most {MAX_WITNESS_CAPTURES} witness captures may be sent at once.",
            headers=NO_STORE,
        )

    # Validate and decode the whole batch first: a bad entry in the middle must
    # not leave earlier witnesses written with a 4xx response.
    prepared: list[dict] = []
    for index, entry in enumerate(captures):
        if not isinstance(entry, dict):
            raise HTTPException(
                status_code=422,
                detail=f"Captures[{index}] must be an object.",
                headers=NO_STORE,
            )
        attempt_id = _validated_key(entry.get("attemptId"), "attemptId", index)
        frame_key = _validated_key(entry.get("frameKey"), "frameKey", index)
        kind = _validated_kind(entry, index)
        reason = _validated_reason(entry.get("reason"), "reason", index)
        detector_reason = _validated_reason(
            entry.get("detectorReason"), "detectorReason", index
        )
        data, width, height = _decode_jpeg(entry, index)
        prepared.append(
            {
                "name": f"{attempt_id}-{frame_key}.jpg",
                "attemptId": attempt_id,
                "frameKey": frame_key,
                "kind": kind,
                "reason": reason,
                "detectorReason": detector_reason,
                "capturedAt": entry.get("capturedAt"),
                "data": data,
                "sha256": hashlib.sha256(data).hexdigest(),
                "width": width,
                "height": height,
                "index": index,
            }
        )

    directory = _owner_dir(user)
    directory.mkdir(parents=True, exist_ok=True)
    # Conflict detection before the first write, including a duplicate name
    # inside this same request: the batch either contains no conflict at all or
    # nothing is written.
    seen: dict[str, str] = {}
    for item in prepared:
        name = item["name"]
        earlier = seen.get(name)
        if earlier is not None and earlier != item["sha256"]:
            raise _conflict(name, item["index"])
        existing = _existing_digest(directory / name)
        if existing is not None and existing != item["sha256"]:
            raise _conflict(name, item["index"])
        seen[name] = item["sha256"]

    # Stored frames are evidence, so a full store refuses new ones instead of
    # deleting old ones. A repeat of a stored frame needs no room.
    needed = sum({
        item["name"]: len(item["data"]) for item in prepared
        if not (directory / item["name"]).exists()
    }.values())
    if needed and _stored_bytes(directory) + needed > _quota_bytes():
        logger.warning("Live scan frame storage is full for user %s", user.id)
        raise HTTPException(
            status_code=507,
            detail="Live scan frame storage is full for this account.",
            headers=NO_STORE,
        )

    received_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
    files: list[str] = []
    created_count = 0
    for item in prepared:
        name = item["name"]
        path = directory / name
        sidecar_path = path.with_name(f"{name}.json")
        created = _create_exclusive(path, item["data"])
        if created:
            created_count += 1
        elif _existing_digest(path) != item["sha256"]:
            # Only reachable through a concurrent writer that won the race; the
            # stored bytes are still untouched.
            raise _conflict(name, item["index"])
        if created or not sidecar_path.is_file():
            sidecar = {
                "name": name,
                "attemptId": item["attemptId"],
                "frameKey": item["frameKey"],
                "kind": item["kind"],
                "reason": item["reason"],
                "detectorReason": item["detectorReason"],
                "capturedAt": (
                    item["capturedAt"] if isinstance(item["capturedAt"], str) else None
                ),
                "bytes": len(item["data"]),
                "sha256": item["sha256"],
                "content_type": "image/jpeg",
                "width": item["width"],
                "height": item["height"],
                "receivedAt": received_at,
                "user_id": user.id,
                "username": user.username,
            }
            # The sidecar is immutable too: an existing one is never rewritten,
            # so a replay cannot relabel a stored witness.
            _create_exclusive(
                sidecar_path,
                json.dumps(sidecar, indent=2).encode("utf-8"),
            )
        files.append(name)

    return JSONResponse(
        content={
            "accepted": len(files),
            "saved": created_count,
            "unchanged": len(files) - created_count,
            "files": files,
        },
        headers=NO_STORE,
    )
