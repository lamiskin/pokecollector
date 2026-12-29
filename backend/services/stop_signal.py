"""Shared cooperative stop signal for background sync work.

The signal is requested as soon as the process receives SIGTERM/SIGINT so a
long-running sync can finish its current request, save completed work and
return before uvicorn waits for in-flight background tasks.
"""

from __future__ import annotations

import signal
import threading

SHUTDOWN_STOP_MESSAGE = (
    "Stopped because the app was shutting down. "
    "Prices fetched before the stop were saved where possible."
)
ORPHANED_PRICE_SYNC_MESSAGE = (
    "The previous sync was interrupted when the server stopped. "
    "Prices from its last unfinished batch may not have been saved."
)

_stop_event = threading.Event()


def request_stop() -> None:
    _stop_event.set()


def clear_stop() -> None:
    _stop_event.clear()


def is_stop_requested() -> bool:
    return _stop_event.is_set()


def wait_for_stop(timeout: float) -> bool:
    """Wait up to timeout seconds; return True if a stop was requested."""
    return _stop_event.wait(timeout)


def install_signal_handlers() -> list[tuple[int, object]]:
    """Wrap SIGTERM/SIGINT so an arriving stop requests shutdown immediately.

    Uvicorn installs its event-loop signal handlers before lifespan startup, so
    wrapping the current Python handler and chaining to it preserves uvicorn's
    graceful shutdown. Signals can only be installed on the main thread; other
    contexts (for example TestClient) skip the hook safely.
    """
    if threading.current_thread() is not threading.main_thread():
        return []

    installed: list[tuple[int, object]] = []
    for sig in (signal.SIGTERM, signal.SIGINT):
        try:
            previous = signal.getsignal(sig)
        except (ValueError, OSError):
            continue

        def handler(signum, frame, previous=previous):
            request_stop()
            if callable(previous):
                previous(signum, frame)

        try:
            signal.signal(sig, handler)
        except (ValueError, OSError):
            continue
        installed.append((sig, previous))
    return installed


def restore_signal_handlers(installed: list[tuple[int, object]]) -> None:
    for sig, previous in installed:
        restore_to = signal.SIG_DFL if previous is None else previous
        try:
            signal.signal(sig, restore_to)
        except (ValueError, OSError, TypeError):
            pass
