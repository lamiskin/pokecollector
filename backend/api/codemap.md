# backend/api/

## Responsibility

`api/` is the HTTP transport layer of the FastAPI backend. Each module is a
resource-domain router (one `APIRouter` per feature area) that defines the
URL surface, decodes request bodies into Pydantic models, enforces
authentication/authorization, and hands domain work to `services/` and
persistence to `models`/`database`. It contains no business rules of its own
beyond thin endpoint orchestration (a few larger modules — `cards.py`,
`collection.py`, `recognize.py` — also hold domain logic local to their area).

Routers are registered centrally in `backend/main.py` via
`app.include_router(<module>.router, prefix="/api/<x>", tags=["<x>"])`.

## Design

- **One router per domain.** `auth`, `cards`, `collection`, `sets`, `wishlist`,
  `binders`, `decks`, `dashboard`, `analytics`, `sync`, `products`, `trades`,
  `export`, `backup`, `settings`, `images`, `social`, `pokedex`, `public`,
  `profile`, `community`, `push`, plus `github` and `recognize`. Three routers
  share the `/api/cards` prefix: `cards.router` (search/custom cards/valuation),
  `recognize.router` (single-card recognition, kept for API compatibility),
  `scan_jobs.router` (persistent scan queue).
- **Live scan routers.** `live_scan.py` (`/status`, `/identify`, `/preview-crop`,
  `/owned`, `/card-facts`, `/queue-cards`), `live_scan_witness.py` (`/witness`) and
  `live_scan_crops.py` (`/proposals/{stem}/crop`) are mounted by `main.py` under
  `/api/live-scan`. Their shared gate, `live_scan_common.py`, answers 404
  unless `LIVE_SCAN_ENABLED` is set, before authentication runs.
  `live_scan_common.py` also holds the shared storage directory
  (`LIVE_SCAN_DIR`).
- **Replay-safe appends.** `collection.add_to_collection`, `wishlist.add_to_wishlist`
  and `scan_jobs.enqueue_scan_job` honour an `Idempotency-Key` header through
  `services/idempotency.py`: the request body (and, for scans, the upload
  digests plus the fork's destination list id) is hashed as a fingerprint, a
  completed result is replayed with `Idempotent-Replayed: true`, and reuse for a
  different request is rejected. `X-Expected-User-Id` rejects a queued write
  replayed under another account. When the header is absent the endpoints keep
  their original commit/refresh path.
- **Shared auth dependency.** `api/auth.py` exposes `get_current_user`
  (OAuth2 bearer via `oauth2_scheme`, `auto_error=False`) and
  `get_optional_user`. In single-user mode (`multi_user_enabled` false) a
  missing token falls back to the active admin user, so the API is usable
  without login; otherwise missing/invalid tokens raise 401. Admin-only
  endpoints check `current_user.role == "admin"` inline (403).
- **Session dependency.** Every DB-touching endpoint takes
  `db: Session = Depends(get_db)` (SQLAlchemy session from `database.py`).
- **OIDC completion.** `auth.py` redeems browser-bound provider handoffs. A new
  identity without a usable profile name receives a naming challenge before
  account creation; name submission retains the original handoff's expiry and
  one-use protection. Existing identities and explicit linking do not rename or
  merge accounts.
- **Schema layer.** `schemas.py` holds shared Pydantic request/response models
  (`CardBase`, `CollectionItemCreate/Response`, `ProfileUpdate`, …). Small
  module-local request models are defined inline where they are only used once
  (`auth.py` user/`TokenResponse`, `scan_jobs.py` resolve requests,
  `push.py` subscribe/unsubscribe bodies).
- **Services hold the logic.** Complex, reusable behavior lives in
  `services/` (`card_upsert`, `card_state`, `scan_queue`, `scan_storage`,
  `public_profile`, `pokemon_api`, `scheduler`, …). Routers import these and
  keep endpoints thin.
- **Artist and species views.** `cards.py` serves exact/contains artist
  checklists and the paginated directory using shared valuation and bounded
  `artist_gallery` previews. `collection.py` delegates `/by-species` grouping
  to `collection_species`; `pokedex.py` exposes both `/directory` (wrapped
  compatibility response) and `/species` (plain static catalogue).
- **Sort new cards.** `sort_cards.py` mounts `/api/sort`: binder page marks and
  protection (`page_sections`, `sort_protected`), per-user setup, job begin/get/
  choices/plan/ticks (single and all-or-nothing bulk)/close and the Room to grow overview (`room`, `spares`,
  `roomTarget`). Per-item choices also persist explicit skips (`skipped`,
  `skipped_question`): a skipped card stays in the starting binder, a skipped
  empty or missing scan is left out, and skipped questions no longer block
  planning. It delegates classification, comparison, finder, planning and
  atomic moves to `services/sort_*` and is hidden by the off-by-default
  `sort_cards_enabled` UI setting.
- **Physical binder overlay.** `binders.router` includes `binder_layouts.router`
  for owner-scoped layout reads, previews, configuration, one-copy placement and
  guarded undo. `cards.py` supplies owner-scoped location lookup; `public.py`
  provides read-only layout/location routes behind all existing sharing gates.
  Membership mutations reject destructive changes to placed copies until the
  owner explicitly returns the chosen locations to the tray.
- **Loose copies and collection deletion.** `POST /api/collection/bulk-delete`
  accepts `loose_only` plus `expected_loose_copies`; it removes only unallocated
  copies (deleting fully loose rows, reducing partly filed rows) under the user
  allocation lock, rejecting stale counts, zero-loose rows and product links that
  would drop below active links. `GET /api/collection/unfiled-summary` counts every
  loose copy, including partly filed rows. Binder bulk deletion accepts
  `remove_owned_copies` for collection binders only; card-locations responses add
  `loose_copies` for the owner and omit it for public handles. `/api/analytics/duplicates`
  groups split rows by printing with per-row finish valuation, physical-list
  locations and loose counts.
- **BackgroundTasks for post-response work.** Search/scan endpoints schedule
  deferred work (metadata enrichment, queue draining) via FastAPI
  `BackgroundTasks` so the response is not blocked.
- **Unannotated public surface.** `public.py` serves shared profiles, binders,
  decks, and wishlists with no auth dependency, gated by
  `public_profiles_enabled(db)` and the owner's `is_profile_public`, using
  `Cache-Control: public, max-age=0, must-revalidate` and `no-store` on 404.
- **Web Push.** `push.py` exposes `GET /api/push/vapid-public-key` plus
  `POST`/`DELETE /api/push/subscribe` (upsert/remove one browser subscription)
  and `POST /api/push/test`; every route is authenticated and delegates
  endpoint/allow-list validation, VAPID key handling and delivery to
  `services/push.py`.
- **Offline preference.** `settings.py` stores the per-user
  `offline_collection_enabled` flag and a server-side
  `offline_collection_revision`; the revision is read-only and a stale
  `x-offline-preference-revision` header is rejected so an older tab cannot
  overwrite a newer save. The fork's artwork-sweep and scanner keys remain in
  the same settings surface.

## Flow

1. `main.py` `lifespan` runs startup: `init_db()` migrations,
   `bootstrap_admin`, public-handle migration, debug-logging config, pre-upgrade
   backup, `start_scheduler()`; shutdown stops the scheduler.
2. A request passes middleware (CORS, SlowAPI global 60/min limiter, a custom
   5/min-per-IP login limiter, optional debug logging, `no-store` for failed
   `/api/public` responses).
3. The matching route handler resolves `current_user` (auth) and `db`
   (session), validates the body against a Pydantic schema, then queries
   `models` ORM objects and/or calls `services.*` for domain logic.
4. Read endpoints serialize ORM rows to dicts/Pydantic responses; write
   endpoints `db.add`/`db.commit` (with rollback on `IntegrityError`, mapped to
   400/409). A keyed append (`Idempotency-Key`) stages its response row in the
   same transaction, so a crash cannot leave a write without its key. Scan
   endpoints (`recognize`, `scan_jobs`) dispatch provider work
   (Gemini via `services/scan_providers`) and reconcile results through
   `services/scan_queue`/`scan_storage`, with collection adds delegated to
   `collection.py` helpers. `scan_jobs` validates its optional destination Card
   List before reading any upload bytes and includes it in the replay payload.

## Integration

- **Upstream (main.py)** — `main.py` is the only caller; it imports each
  router and mounts it under its `/api/<prefix>`.
- **`database.py`** — provides `get_db` (session) and `get_setting`/
  `save_setting` for the flat `settings` table; `init_db` owns schema
  migrations.
- **`models`** — SQLAlchemy ORM models (`Card`, `Set`, `CollectionItem`,
  `Binder`, `User`, `ScanJob`, …) are queried directly by routers.
- **`schemas.py`** — shared request/response Pydantic models.
- **`services/`** — the bulk of business logic and external integrations
  (TCGdex via `pokemon_api`, Gemini scanning, queue/storage, auth hashing/JWT,
  public-profile serialization, valuation, scheduler, idempotency replay,
  Web Push delivery).
- **External systems** — `github.py` calls the GitHub API/raw CSV; `recognize.py`
  and scan services call the Gemini API and TCGdex; `sync.py` drives scheduled
  catalogue/price sync; `push.py` registers browser endpoints for the push
  services allow-listed in `services/push.py`.
