"""CollectorVision catalogues: which ones, where they live, and keeping them current.

CollectorVision identifies a card by searching a catalogue of known printings.
Its publisher refreshes the catalogues daily in a public feed
(``catalog_v2_downloader.DEFAULT_FEED_URL``), and the library updates a local
copy from that feed by small deltas, each verified by SHA-256, pruning older
snapshots itself. This module decides what to keep and when to update:

* **Which catalogues** follow the instance's synced card languages
  (``tcgdex_sync_languages``): English loads ``pokemon``, Japanese loads
  ``pokemon-japan``. Those are the only Pokémon catalogues the feed publishes
  (TCGplayer sells English and Japanese only), so another synced language gets
  no live naming. When no synced language has a catalogue, the English one is
  still loaded: card detection's proposals use it to pick the upright half turn.
* **Where**: ``$COLLECTORVISION_CACHE``, a per-instance volume. The image bakes
  a copy at ``$COLLECTORVISION_SEED``; an empty cache is seeded from it on first
  use, so a new instance identifies cards without any download.
* **When**: ``update_catalogues`` is the daily scheduled job's work
  (``services/scheduler.py``). It installs online into the cache; only a
  complete success is followed by ``cv_crop.refresh_catalogues`` swapping the
  running engine over, so a failed or partial update leaves the current
  catalogues serving.

Network access happens only in ``update_catalogues``. Requests go to the feed
on GitHub Pages and, for a new embedder, to Hugging Face; no user data is sent.
"""

from __future__ import annotations

import importlib.util
import logging
import os
import shutil
from pathlib import Path
from typing import Any, Callable, Iterable

logger = logging.getLogger(__name__)

CACHE_ENV = "COLLECTORVISION_CACHE"
SEED_ENV = "COLLECTORVISION_SEED"
DEFAULT_CACHE = "~/.cache/collectorvision"
DEFAULT_SEED = "/opt/collectorvision-seed"
# The catalogue snapshots' directory inside a cache root. Its absence is what
# marks a cache as never seeded.
CATALOG_SUBDIR = "catalog-v2"
UPDATE_INTERVAL_ENV = "CV_CATALOG_UPDATE_HOURS"
DEFAULT_UPDATE_HOURS = 24

# Synced card language → CollectorVision game, in load order (the first loaded
# is the primary catalogue that `cv_identity` reports).
LANGUAGE_GAMES = {"en": "pokemon", "ja": "pokemon-japan"}
GAME_LANGUAGES = {game: lang for lang, game in LANGUAGE_GAMES.items()}
FALLBACK_GAME = "pokemon"


def library_installed() -> bool:
    """CollectorVision is importable here (without importing it)."""
    return importlib.util.find_spec("collector_vision") is not None


def cache_root() -> Path:
    return Path(os.environ.get(CACHE_ENV) or DEFAULT_CACHE).expanduser()


def seed_root() -> Path:
    return Path(os.environ.get(SEED_ENV) or DEFAULT_SEED).expanduser()


def update_interval_hours() -> int:
    try:
        value = int(os.environ.get(UPDATE_INTERVAL_ENV) or DEFAULT_UPDATE_HOURS)
    except ValueError:
        return DEFAULT_UPDATE_HOURS
    return max(1, value)


def games_for_languages(languages: Iterable[str] | None) -> list[str]:
    """The catalogues for these synced languages, in a stable order."""
    wanted = {str(lang).strip().lower() for lang in (languages or [])}
    return [game for lang, game in LANGUAGE_GAMES.items() if lang in wanted]


def configured_languages() -> list[str]:
    """The instance's synced card languages; English when they cannot be read."""
    try:
        from database import SessionLocal
        from services.card_visibility import get_configured_sync_languages

        with SessionLocal() as db:
            return get_configured_sync_languages(db)
    except Exception as exc:  # noqa: BLE001 - a catalogue choice must never fail a request
        logger.warning("Could not read the synced languages (%s); using English", type(exc).__name__)
        return ["en"]


def games_to_load(languages: Iterable[str] | None = None) -> list[str]:
    """The catalogues to load: those of the synced languages, else English."""
    games = games_for_languages(configured_languages() if languages is None else languages)
    return games or [FALLBACK_GAME]


def identity_languages(loaded_games: Iterable[str], synced: Iterable[str] | None = None) -> list[str]:
    """Synced languages that a loaded catalogue can actually name."""
    loaded = set(loaded_games)
    synced_set = {str(lang).strip().lower() for lang in (synced if synced is not None else configured_languages())}
    return [lang for lang, game in LANGUAGE_GAMES.items() if game in loaded and lang in synced_set]


def ensure_seeded(cache: Path | None = None, seed: Path | None = None) -> bool:
    """Copy the image's baked catalogues into an empty cache. True when copied.

    Only a cache with no snapshots at all is seeded. Copying over a cache that
    has been updated could replace its newer feed record with the image's older
    one, so a seeded cache is left to the update job from then on.
    """
    cache = cache or cache_root()
    seed = seed or seed_root()
    if (cache / CATALOG_SUBDIR).exists() or not (seed / CATALOG_SUBDIR).is_dir():
        return False
    cache.mkdir(parents=True, exist_ok=True)
    shutil.copytree(seed, cache, dirs_exist_ok=True)
    logger.info("Seeded the CollectorVision cache at %s from %s", cache, seed)
    return True


def installed_games(cache: Path | None = None) -> list[str]:
    """Catalogues with a snapshot in the cache, without loading any of them.

    Snapshot directories are named after the catalogue key
    (``milo1--tcgplayer--pokemon-japan``); the game is its last part.
    """
    root = (cache or cache_root()) / CATALOG_SUBDIR / "snapshots"
    try:
        names = [entry.name for entry in root.iterdir() if entry.is_dir()]
    except OSError:
        return []
    found = {name.rsplit("--", 1)[-1] for name in names}
    return [game for game in LANGUAGE_GAMES.values() if game in found]


def _install_online(game: str, cache: Path):
    from collector_vision.catalog_v2 import CatalogV2

    return CatalogV2.load(game, cache_dir=cache, offline=False)


def _installed_version(game: str, cache: Path) -> int | None:
    from collector_vision.catalog_v2 import CatalogV2

    try:
        return int(CatalogV2.load(game, cache_dir=cache, offline=True).version)
    except Exception:  # noqa: BLE001 - not installed yet is a normal state
        return None


def _resolve_weights_online(catalog: Any) -> None:
    """Download the embedder a snapshot names, if this cache lacks it."""
    from services import cv_crop

    cv_crop.resolve_embedder_checkpoint(catalog, offline=False)


def update_catalogues(
    games: Iterable[str] | None = None,
    *,
    cache: Path | None = None,
    install: Callable[[str, Path], Any] = _install_online,
    installed_version: Callable[[str, Path], int | None] = _installed_version,
    resolve_weights: Callable[[Any], None] = _resolve_weights_online,
) -> dict[str, Any]:
    """Bring each catalogue up to the feed's current version.

    Returns ``{"ok": bool, "games": {game: {"from", "to"} | {"error"}}}``. One
    game failing does not stop the others, but ``ok`` is then False and the
    caller must not swap the running engine.
    """
    cache = cache or cache_root()
    ensure_seeded(cache)
    targets = list(games) if games is not None else games_to_load()
    results: dict[str, Any] = {}
    ok = True
    for game in targets:
        before = installed_version(game, cache)
        try:
            catalog = install(game, cache)
            resolve_weights(catalog)
            results[game] = {"from": before, "to": int(catalog.version)}
        except Exception as exc:  # noqa: BLE001 - recorded, and the old copy keeps serving
            ok = False
            results[game] = {"from": before, "error": f"{type(exc).__name__}: {exc}"[:300]}
            logger.warning("CollectorVision catalogue %s could not be updated: %s", game, exc)
    return {"ok": ok, "games": results}


def describe(result: dict[str, Any]) -> str:
    """One line for the sync log: ``pokemon 75→79; pokemon-japan –→35``."""
    parts = []
    for game, entry in (result.get("games") or {}).items():
        before = "–" if entry.get("from") is None else entry["from"]
        if "error" in entry:
            parts.append(f"{game} {before} failed: {entry['error']}")
        else:
            parts.append(f"{game} {before}→{entry['to']}")
    return "; ".join(parts) or "no catalogues"
