# Fork feature registry

This is the single current inventory of how the fork differs from upstream: for
each fork-only behavior accepted into `fork/main`, its source commits, touched
areas, validation, overlap with upstream, intent status and next action. Retire
or revise an entry when the behavior is replaced or accepted upstream; an entry
that no longer changes behavior is a bug in this file.

Policy lives in [FORK_WORKFLOW.md](FORK_WORKFLOW.md), operating procedures in
[FORK_RUNBOOK.md](FORK_RUNBOOK.md) and [FORK_DEPLOYMENT.md](FORK_DEPLOYMENT.md).
Those documents may state a rule about fork differences but must not keep their
own copies of the list.

Reference state: verified against `fork/main` `8c0f502e` (2026-12-02), upstream
base `v1.62.1` (`322f2340`). The fork-only surface is 306 files, +23,697/−647
against `v1.62.1` — the same surface as against `v1.62.0`, because the only
upstream change between them (the 1.62.1 holo fix, #480) is already synced.
`origin/fork/main` still sits at `c5b66318` (the 1.62.0 sync), so the 1.62.1
sync and this register are local until pushed.

How to read an entry:

- **Validation** is what the accepting PR, release note or test inventory
  recorded. This register is compiled from the merged tree and is not
  re-verified on every edit; treat a stale claim as a reason to run the named
  tests, not as proof they pass.
- Documentation, release-note assets, codemaps and tests that exist only
  because a fork patch needs them are not separate entries.
- A patch with no upstream equivalent stays until we decide otherwise; a patch
  whose upstream version is at least as good should be retired, not rebased
  forever.
- Frozen historical statements live in `docs/release-notes/` and each release's
  `release-manifest.json`. They describe a point in time and may name behavior
  that has since become upstream-owned; do not edit them, and do not read them
  as the current inventory.

## Status vocabulary

Every active patch carries exactly one status. A status is about upstream
intent, not about how finished the code is.

| Status | Means | Exit route |
| --- | --- | --- |
| `fork-only` | Deliberate fork behaviour. Not sent upstream, and nothing upstream overlaps. | `upstream-candidate` if we decide to send it; `retire-pending` if upstream ships its own. |
| `fork-only (declined)` | We tried and it stays ours: upstream closed or rejected the approach. Name the PR and the reason. | Do not re-propose the same shape; re-open only if the premise changes. |
| `upstream-candidate` | Wanted upstream, nothing open yet: the shape is agreed (`main` ancestry, no fork dependency, no personal configuration). | `upstream-in-review` when a PR opens; `retire-pending` if upstream lands an equivalent first. |
| `upstream-in-review` | A PR is open and awaiting maintainers. Name the PR number and its current state. | Merged: `retire-pending`. Closed: `fork-only (declined)`. |
| `retire-pending` | Upstream merged an equivalent, or we decided to drop it, but `fork/main` still carries the copy. | Delete it at the next sync, then move the row to *Retired*. |

Rules:

- One entry, one intent. If half a patch is upstreamable and half is personal,
  split the entry rather than inventing a mixed status.
- Every entry's status names a next action, or `none`. A status without one is
  a wish, not a state.
- Revisit statuses when accepting a patch into `fork/main` and when a `sync/*`
  branch lands upstream work that overlaps an entry.

## Retired: behavior upstream now owns

| Behavior | Was fork work | Now | What the fork still carries |
| --- | --- | --- | --- |
| Native auth and OIDC sign-in, account linking, prompt-only re-auth, throttling, metadata caching | `2f3c2b86`, `e09e08da`, #36 | Upstream #471 (`187e8f3`, in `v1.62.0`) | Only the `delete_user` `BinderPlacement` purge and deployment/`OIDC_*` passthrough; see [FORK_WORKFLOW.md](FORK_WORKFLOW.md). Every OIDC source, test and doc path is byte-identical to upstream |
| Artist directory, artist checklist and ownership filters | #7 (`f3f47b1`) | Upstream 1.60.0 | Identical `Artists.jsx`, `ArtistChecklist.jsx`, `artist_gallery.py`; fork keeps `test_artist_index.py` and `test_artist_checklist.py` coverage |
| Collection grouped by Pokémon species, species duplicates in Analytics | #13 (`fd82813`) | Upstream 1.60.0 | Identical `species.js`; fork keeps a small difference in `test_collection_species_view.py` |
| PWA install, offline scan queue, Sync center, windowed grids | — (arrived with upstream) | Upstream 1.58.4 | Only the scan submit path is patched (entry 1) |
| TCGplayer price fallback | — (arrived with upstream) | Upstream 1.58.4 | Price provenance labeling and the Suruga-ya/manual chain (entry 5) |

When a `sync/*` branch brings one of these, delete the old fork commits' remains
instead of blending them back in.

## Auth and OIDC fork deltas

Native authentication and OIDC are upstream's implementation. A `sync/*` branch
takes upstream's auth code, migrations, tests, docs, nginx handling and frontend
auth UI wholesale; do not keep a parallel OIDC implementation or blend an
earlier fork version back in. Everything in that surface matches the synced
upstream tag except these deltas:

- **Account deletion cleans up binder locations.** `backend/api/auth.py`
  `delete_user` also purges `BinderPlacement` rows under
  `lock_user_card_allocations`, because erasing an account must not leave the
  fork's binder pockets pointing at a deleted collection.
- **Deployment configuration passes auth through.** `docker-compose.yml`,
  `.env.dev.example`, `.env.prod.example`, `scripts/instance.sh`,
  `backend/Dockerfile` and the `FORK_*.md` documents keep the fork's
  instance/project layout, install `backend/requirements-fork.txt` for
  non-auth personal features, and pass upstream `AUTH_MODE`/`OIDC_*` variables
  through unchanged (entry 9).
- **Unrelated settings panels stay fork-only.** The artwork, scanner and binder
  panels are registered as entries 4, 7 and 2; they are not part of the auth
  surface.

Status: `fork-only` for both code deltas; neither is a candidate for an upstream
PR on its own. This section is fork-only documentation and must never be sent
upstream.

## Active patches

| # | Patch | Status |
| --- | --- | --- |
| 1 | Batch-scan Binder and Real Deck destinations | `upstream-candidate` |
| 2 | Physical binder pages, slots and layout integrity | `upstream-candidate` |
| 3 | Binder removal actions | `upstream-candidate` |
| 4 | Catalogue artwork recovery and warming | `upstream-candidate` |
| 5 | Suruga-ya yen and manual-value pricing | `fork-only` |
| 6 | Unmatched scan becomes a card without leaving review | `upstream-candidate` |
| 7 | Scanner decision, quality and review UX | `upstream-candidate` |
| 8 | Finish options follow the catalogue | `upstream-candidate` |
| 9 | Instance isolation and deployment | `fork-only` |
| 10 | Release pipeline and CI gates | `fork-only` |

### 1. Batch-scan Binder and Real Deck destinations

- **Upstream status:** `upstream-candidate` — a clean port exists on
  `feature/scan-binder-destination` (`9d6d9b9`, `020c763`); no PR is open.
  Next: decide the PR shape and open it from `main`.

- **Purpose:** Let users optionally file confirmed cards from a batch scan into
  an owned physical Binder or Real Deck. Allocation is best-effort; adding the
  card to the collection still succeeds if the destination is unavailable or
  cannot accept another copy.
- **Fork source:** `personal/scan-binder-destination`, commits `b3320ef`
  (destination selection, persistence and allocation) and `72d5824` (shorter
  destination hint), accepted before `fork-v1.57.9-1`.
- **Touched areas:** scan-job API, persistence and allocation; the scanner
  staging flows and queue; `frontend/src/offline/ops/scanSubmit.js`,
  `frontend/src/offline/outbox/ops/scanUpload.js` and
  `AutomaticCollectionProvider.jsx` (queued scans keep their destination);
  API client, English locale strings and focused tests.
- **Validation:** recorded at acceptance as focused backend and frontend tests,
  translation checks and a production build; no Playwright visual test. Tests
  in the tree: `test_scan_create_custom.py`,
  `frontend/src/api/scanJobBinder.test.js`, `scanJobUpload.test.js`.
- **Upstream overlap:** Relies on upstream's Binder and Real Deck model and
  allocation. A clean port exists on `feature/scan-binder-destination`
  (`9d6d9b9`, `020c763`) from upstream `main` at `56cc1bb`; no upstream PR.
- **Intentional behavior:** Planned lists are not destinations. Collection add
  and allocation run in one transaction, but allocation is best-effort and a
  shortage never prevents the collection add. Allocation may be partial or
  skipped at the per-card limit of 99 copies. Real Deck allocations also update
  the deck plan.

### 2. Physical binder pages, slots and layout integrity

- **Upstream status:** `upstream-candidate` — upstream has no placement model.
  Next: scope a PR that lands the placement model and its integrity rules
  alone, without the fork's binder UX.

- **Purpose:** Lay out collection binders as numbered physical pages with
  pockets, while collection quantities stay the single inventory model.
- **Fork source:** `personal/binder-pages-slots` (`271fea7`, `26d4686`,
  `9a5bf43`), re-applied as one squashed commit `0c86a99` after the 1.57.9-4
  revert, then refined by `4c6699d` (pocket detail, cover page), `7e3c7e8`
  (tray/drop and ghost drag) and `ad899ba` (spatial grid, fixed selection bar,
  hint chips).
- **Touched areas:** `binder_placements` model and `binders.layout_*`
  columns; `services/binder_layout_schema.py` (fails closed, deferred
  PostgreSQL triggers), `services/binder_layouts.py`,
  `api/binder_layouts.py`, `services/binder_allocations.py`; the binder
  workspace, layout panel/settings, artwork and CSS; the public read-only
  layout; `utils/binderLayout.js`.
- **Validation:** `test_binder_layouts.py` and `test_binder_layouts_postgres.py`
  (13 PostgreSQL cases), `BinderWorkspace.test.jsx`, `binderLayout.test.js`,
  `binder-layout.spec.js` (desktop and mobile), plus the real-stack check
  recorded in the 2026-11-21 project notes. Release highlights:
  `fork-v1.57.9-5`, `fork-v1.57.9-12`, `fork-v1.58.4-1`.
- **Upstream overlap:** Builds on upstream binders and membership; upstream has
  no placement model or layout.
- **Intentional behavior:** Grid changes and page reduction need a server
  preview and explicit confirmation of affected placements; a geometry change
  returns placed copies to the tray instead of renumbering. Membership, print,
  binder-type and bulk operations refuse to discard placed copies. Public
  layouts omit collection IDs, conditions, purchase data and private photos.
  HTML5 drag is mouse-only, so the same grip also drives a pointer drag.

### 3. Binder removal actions

- **Upstream status:** `upstream-candidate` — small and self-contained on
  upstream binders. Next: extract onto `main` and open a PR.

- **Purpose:** Remove one copy from a binder without losing the owned copy, or
  delete that copy deliberately.
- **Fork source:** #43 (`9ba2f81`), #45 (`d014ccf`).
- **Touched areas:** `api/binders.py`, `services/binder_allocations.py`,
  `services/card_list_removal.py`; `BinderRemoveDialog.jsx`,
  `BinderWorkspace.jsx`, `CardLocations.jsx`, the card dialog's Binder
  locations rows.
- **Validation:** `BinderRemoveDialog.test.jsx`, `BinderWorkspace.test.jsx`,
  `CardLocations.test.jsx`; release highlights `fork-v1.57.9-12`,
  `fork-v1.58.4-1`.
- **Upstream overlap:** None.
- **Intentional behavior:** One atomic, revision-checked server operation. The
  confirm names the binder and the page/slot that becomes free.

### 4. Catalogue artwork recovery and warming

- **Upstream status:** `upstream-candidate` — needs no fork configuration.
  Next: propose the recovery sweep as a set-sync follow-up.

- **Purpose:** Cards whose artwork TCGdex published after their set sync no
  longer stay on the card back, and card art appears immediately instead of
  after a multi-second wait.
- **Fork source:** #44 (`e825330`), #47 (`bd3588d`).
- **Touched areas:** `services/artwork_index.py`, `artwork_backfill.py`,
  `card_artwork.py`, `api/images.py`, `api/sync.py`, `services/sync_service.py`,
  `services/scheduler.py`; `scripts/build_artwork_index.py`,
  `scripts/warm_collection_artwork.py`; `CardImage.jsx` underlay,
  `utils/imageUrl.js`.
- **Validation:** `test_artwork_index.py`, `test_artwork_backfill.py`,
  `test_artwork_candidates.py`, `test_card_artwork_warm.py`,
  `test_clear_image_cache.py`, `test_custom_card_migration_artwork.py`,
  `CardArtworkUnderlay.test.jsx`; release highlights `fork-v1.58.4-1`.
- **Upstream overlap:** None; upstream serves catalogue images without a
  recovered-artwork sweep or cache.
- **Intentional behavior:** The sweep fills only cards with no artwork,
  prioritises sets you collect or wish for, and backs off 3/7/14/30/90 days.
  Cached artwork lives in the database and is therefore part of database
  backups.

### 5. Suruga-ya yen and manual-value pricing

- **Upstream status:** `fork-only` — Japanese-market pricing plus a deliberate
  preference for a hand-entered value. No upstream intent. Next: none.

- **Purpose:** Price Japanese cards that have no Cardmarket or TCGplayer
  listing, without pretending a hand-entered number is market data.
- **Fork source:** `personal/japanese-pricing` (`f438e30`).
- **Touched areas:** `services/suruga_ya_pricing.py`, `services/card_values.py`,
  `services/sync_service.py`; `utils/prices.js` and the price details UI.
- **Validation:** `test_suruga_ya_pricing.py`, `test_jp_price_sync_guard.py`,
  `prices.test.js`; release highlights `fork-v1.57.9-*` and
  `fork-v1.58.4-1`.
- **Upstream overlap:** Extends the upstream Cardmarket → TCGplayer chain as a
  final fallback; upstream has no yen equivalent.
- **Intentional behavior:** The manual value is labeled manual, never market
  data, and never overrides a real Cardmarket price.

### 6. Unmatched scan becomes a card without leaving review

- **Upstream status:** `upstream-candidate` — builds on upstream's custom-card
  and review model. Next: open a PR from `main` with the review action only;
  keep the batch-destination hookup (entry 1) out of it.

- **Purpose:** A failed or unmatched scan can become a card with the photo
  already attached.
- **Fork source:** #48 (`07d88c6`).
- **Touched areas:** `services/custom_cards.py`, `api/scan_jobs.py`,
  `ScanCustomCardModal.jsx`, `ScanReview.jsx`, `api/client.js`.
- **Validation:** `test_custom_cards.py`, `test_scan_create_custom.py`,
  `ScanReview.test.js`; release highlights `fork-v1.58.4-1` (no screenshot:
  the state needs a live unmatched job).
- **Upstream overlap:** None. Builds on upstream's custom-card and review
  model.
- **Intentional behavior:** The form is pre-filled with the scan photo, adds
  one owned copy, files it into the batch's destination when one was chosen,
  and marks the item resolved. Retry remains available as the secondary
  action.

### 7. Scanner decision, quality and review UX

- **Upstream status:** `upstream-candidate` — earlier broad scanner PRs (#324,
  #325, #346, #347) were closed unmerged; do not resubmit that shape. Next:
  send the recognition/decision pieces as small PRs first, then the review UX.

- **Purpose:** Reject scans the read contradicts, recover items with no
  candidate, and keep the batch honest about what is happening.
- **Fork source:** the 2026-11 scanner campaign commits (`2c646ec`,
  `a01aeda`, `635ae79`, `ed1c9d9`, `88246cc`, `bf64b39`, `996ee0a`,
  `ae3c1b7`, `ecfa001`, `aaa9c46`, `0a9310f`) plus #4 (`b20e005`), #5
  (`9a15e8b`), #20 (`7dc4089`), #23 (`09c7dd9`), #26 (`bf678f5`).
- **Touched areas:** `services/scan_decision.py`, `services/scan_quality.py`,
  `services/scan_providers.py`, `services/scan_queue.py`, `api/recognize.py`,
  `api/scan_jobs.py`; `utils/scannerGrouping.js`, `scanSubmitLabel.js`,
  `scanAllocationNotice.js`, `photoCompression.js`, `scannerTimeout.js`,
  `hooks/useScanCatalogue.js`, `useScanItemPhoto.js`; scanner settings UI.
- **Validation:** `test_scan_decision.py`, `test_scan_quality.py`,
  `scannerGrouping.test.js`, `scanSubmitLabel.test.js`,
  `scanAllocationNotice.test.js`, `photoCompression.test.js`,
  `scanner-variants.spec.js`; measured limits and rejected ideas in
  [scanner-evaluation.md](scanner-evaluation.md).
- **Upstream overlap:** Some prompt/parse fixes have upstream equivalents from
  the same period; check before re-merging a patch that reads like a generic
  recognition fix.
- **Intentional behavior:** Local models default to individual scans; a batch
  upload may take up to 30 minutes; photos above 1.5 MB are shrunk in the
  browser to the backend's 2048 px edge; progress says "preparing photos", not
  "uploading".

### 8. Finish options follow the catalogue

- **Upstream status:** `upstream-candidate` — plain correctness fix with no
  fork dependency. Next: open a small PR from `main`.

- **Purpose:** Adding or editing a card offers the finishes the catalogue
  records, instead of the scanner's foil guess.
- **Fork source:** #27 (`3b808b8`), #33 (`cb41e25`).
- **Touched areas:** `utils/cardVariants.js`, card add/edit forms, scan review.
- **Validation:** `cardVariants.test.js`, `collection-edit-variants.spec.js`,
  `scanner-variants.spec.js`; release highlights `fork-v1.57.9-8`,
  `fork-v1.57.9-9`.
- **Upstream overlap:** None recorded; reconcile on sight if upstream changes
  variant handling.
- **Intentional behavior:** A finish the catalogue does not record is never
  offered, even when the scanner suggests it.

### 9. Instance isolation and deployment

- **Upstream status:** `fork-only` — personal deployment layout. Next: none.

- **Purpose:** Run Dev and Prod from one checkout without sharing a project
  name, database, volume, secret or media directory.
- **Fork source:** `personal/dual-instance-deployment` (`897aa57`, `792c416`),
  #32 (`12744ec`), #11 (`88110eb`).
- **Touched areas:** `scripts/instance.sh`, `scripts/backup-instance.sh`,
  `docker-compose.yml`, `backend/Dockerfile`, `backend/requirements-fork.txt`,
  `frontend/nginx.conf`, `frontend/index.html`, `.env.dev.example`,
  `.env.prod.example`, `docs/FORK_DEPLOYMENT.md`.
- **Validation:** Rendered-Compose review and real Dev/Prod runs recorded in
  the project notes; no automated test covers `instance.sh`.
- **Upstream overlap:** Upstream's inherited Compose names and image
  references are deliberately replaced. Never run `podman-compose` directly;
  never point upstream's `release.yml` at fork commits.
- **Intentional behavior:** Each instance is its own Compose project with
  loopback backends; Prod runs published digests, never host rebuilds.

### 10. Release pipeline and CI gates

- **Upstream status:** `fork-only` — fork infrastructure. The PR-title and
  version checks could stand alone upstream later; if that happens, split this
  entry. Next: none.

- **Purpose:** Build fork images from an immutable tag, publish digests, and
  refuse a release that is under-documented.
- **Fork source:** `personal/ghcr-releases` (`66578ed`),
  `personal/release-register` (`0b2e576`), `personal/fork-release-notes`
  (`c343127`), #3 (`0ce4fa3`), #11, #17 (`78fe61e`), #29 (`072cc21`), #39
  (`692a348`), #55 (`d3d6d0d`).
- **Touched areas:** `.github/workflows/fork-release.yml`,
  `.github/workflows/pr-title.yml`, `.github/workflows/version-check.yml`,
  `scripts/fork-release-manifest.mjs`, `scripts/check-pr-title.mjs`,
  `scripts/check-version.mjs`, `scripts/version.mjs`, `docs/RELEASES.md`,
  `docs/release-notes/`, `docs/PR_CHECKLIST.md`.
- **Validation:** `fork-release-manifest.test.mjs`, `check-pr-title.test.mjs`,
  `version.test.mjs`, `version-workflows.test.mjs`; the workflow itself has run
  for every published `fork-v*` tag.
- **Upstream overlap:** Upstream's `release.yml` is inherited verbatim and is
  not the fork's pipeline.
- **Intentional behavior:** A tag must be annotated, reachable from
  `fork/main` and match `VERSION`. The previous release must already have a
  register row, and every merged code-changing PR must be named in the
  highlights file.

## Small behaviour deltas

Fixes that are real fork differences but too small to carry a full entry. Each
still has a status; promote one to a full entry if it grows beyond a fix.

| Delta | Where | Status | Why it exists |
| --- | --- | --- | --- |
| Mobile viewport directive (`interactive-widget=resizes-content`) | `frontend/index.html` | `fork-only` | Chrome shrinks the visual viewport instead of reflowing when the address bar or keyboard shows, so `dvh` and fixed overlays keep the retracted size and hide content. Upstream #381 shipped only `dvh`/safe-area mitigations; the directive itself has no upstream PR |
| New physical sets announced to Telegram once per sync | `services/telegram.py` (`send_new_sets_notification`), `services/sync_service.py` | `fork-only` | Digital sets are skipped, and recipients come from each user's own bot configuration |
| Full-sync cadence derived from `sync_log` | `services/sync_service.py` | `fork-only` | A long or restarted run no longer drifts the schedule |
| TCGdex vintage-JP name overrides | `services/card_upsert.py` (`KNOWN_NAME_OVERRIDES`) | `fork-only` | A full sync would otherwise rewrite a handful of garbled source names on every run; covered by `test_card_upsert_name_override.py` |
| Card-picker "show unavailable" toggle | `components/card-lists/CardListPicker.jsx`, `utils/cardListPicker.js` | `fork-only` | Goes beyond #10's hide-added behaviour so a full binder can still be inspected |
| Image-cache size must not fail a clear | `api/backup.py` (`_image_cache_byte_size`) | `fork-only` | PostgreSQL `octet_length` / SQLite `length`; an unavailable size never fails the operation (entry 4 cache) |

## Not patches, but fork-only by policy

- Auth/OIDC deltas: the section above. The policy that upstream's auth code is
  taken wholesale stays in [FORK_WORKFLOW.md](FORK_WORKFLOW.md).
- Documentation and agent guidance (`AGENTS.md`, `docs/FORK_*.md`,
  `docs/PR_CHECKLIST.md`, codemaps): fork-only because upstream does not carry
  this workflow. Codemaps may name a fork-only symbol in passing, but they are
  descriptive, not the inventory.
- Experimental work that is **not** in `fork/main` and has no register entry
  until accepted: `personal/capture-lab`, `personal/collectorvision-lab`,
  `personal/security-assessment` and their worktrees.
