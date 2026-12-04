"""Shared plumbing for Live scan's routes (status, identify, witness, crops).

The routes are served under ``/api/live-scan``, and answer 404 unless the
instance sets ``LIVE_SCAN_ENABLED``.
"""

from __future__ import annotations

import os
from pathlib import Path

from fastapi import HTTPException, Request

ENABLED_VALUES = {"1", "true", "yes"}
NO_STORE = {"Cache-Control": "no-store"}


def live_scan_enabled() -> bool:
    return os.getenv("LIVE_SCAN_ENABLED", "").strip().lower() in ENABLED_VALUES


def _require_enabled() -> None:
    """404 unless this instance opted into Live scan.

    Used as a router dependency, so it runs before authentication: a disabled
    instance answers 404 instead of turning a probe into a 401.
    """
    if not live_scan_enabled():
        raise HTTPException(status_code=404, detail="Not found")


def _storage_dir() -> Path:
    """Where capture files (the witness frames the scan corpus files) live."""
    return Path(os.getenv("LIVE_SCAN_DIR") or "/app/data/live-scan")


async def _read_bounded_body(
    request: Request,
    *,
    max_bytes: int,
    detail: str,
    headers: dict[str, str] | None = None,
) -> bytes:
    """Read a request body without buffering more than ``max_bytes``.

    A declared ``Content-Length`` over the limit is refused before any byte is
    read; a chunked or under-declared body is stopped as soon as the running
    total crosses the limit, so the peak buffer stays at the limit plus at most
    one stream chunk. Callers own the status code and message.
    """
    declared = request.headers.get("content-length")
    if declared is not None:
        try:
            if int(declared) > max_bytes:
                raise HTTPException(status_code=413, detail=detail, headers=headers)
        except ValueError:
            pass

    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > max_bytes:
            raise HTTPException(status_code=413, detail=detail, headers=headers)
    return bytes(body)
