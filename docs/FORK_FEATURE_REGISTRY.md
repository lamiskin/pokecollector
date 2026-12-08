# Fork feature registry

This is the single current inventory of how the fork differs from upstream. Each
entry records one retained behaviour accepted into `fork/main`: its purpose,
upstream intent, source commits, scope, intentional differences, evidence and
the release that shipped it.

Policy lives in [FORK_WORKFLOW.md](FORK_WORKFLOW.md), operating procedures in
[FORK_RUNBOOK.md](FORK_RUNBOOK.md) and [FORK_DEPLOYMENT.md](FORK_DEPLOYMENT.md).
Those documents may state a rule about fork differences but must not keep their
own copies of the list.

## Reference and evidence conventions

Code reference: `fork/main` through the sync merge `07deafb6`, synchronized
with upstream `v1.65.0` (`b17242fe`). The comparison `v1.65.0..07deafb6`
contains 482 changed files, +86,921/−989, including supporting documentation,
tests, translations and assets; Live scan (entry 11) is most of the growth.
Later documentation commits change the totals without changing application
behaviour.

- **Released in** means the first tag pushed to `origin` whose tree contains the
  behaviour, and the tag of its latest change when different. `fork-v1.55.1-1`
  is a local-only tag and never counts. A release that shipped a feature and a
  later one that reverted it do not make the reverted version its first release.
- **Coverage inventory** lists tests that exist for the behaviour. It proves
  coverage, not execution.
- **Recorded verification** cites what a public PR, release note or manifest
  records. Anything not independently checkable is labelled *not verified in
  this registry* rather than presented as a passing run.
- PR references belong to `lamiskin/pokecollector` unless labelled upstream
  (`Git-Romer/pokecollector`).
- Frozen historical statements live in `docs/release-notes/` and each release's
  `release-manifest.json`. They describe a point in time and may name behaviour
  that has since become upstream-owned; do not edit them and do not read them as
  the current inventory.

## Status vocabulary

Every active patch carries exactly one status. A status is about upstream
intent, not about how finished the code is.

| Status | Means | Exit route |
| --- | --- | --- |
| `fork-only` | Retained deliberately in the fork with no current upstream submission planned. Describe any upstream overlap separately. | `upstream-candidate` if we decide to send it; `retire-pending` if upstream ships its own. |
| `fork-only (declined)` | We tried and it stays ours: upstream closed or rejected the approach. Name the PR and the reason. | Do not re-propose the same shape; re-open only if the premise changes. |
| `upstream-candidate` | Intended for upstream consideration; no active PR for the proposed scope. Remaining extraction or design work belongs in Next. | `upstream-in-review` when a PR opens; `retire-pending` if upstream lands an equivalent first. |
| `upstream-in-review` | A PR is open and awaiting maintainers. Name the PR number and its current state. | Merged: `retire-pending`. Closed: `fork-only (declined)`. |
| `retire-pending` | Upstream merged an equivalent, or we decided to drop it, but `fork/main` still carries the copy. | Delete it at the next sync, then move the row to *Retired*. |

Rules:

- One entry, one intent. If half a patch is upstreamable and half is personal,
  split the entry rather than inventing a mixed status.
- Every active entry names a next action, or `none`. A status without one is a
  wish, not a state.
- Revisit statuses when accepting a patch into `fork/main` and when a `sync/*`
  branch lands upstream work that overlaps an entry.

## Active patches

| # | Patch | Status | Released in |
| --- | --- | --- | --- |
| 1 | Batch-scan Binder and Real Deck destinations | `upstream-in-review` | `fork-v1.57.9-1` |
| 2 | Physical binder pages, slots and layout integrity | `upstream-candidate` | `fork-v1.57.9-5` |
| 3 | Binder removal actions | `upstream-candidate` | `fork-v1.58.4-1` |
| 4 | Catalogue artwork recovery and warming | `upstream-in-review` | `fork-v1.58.4-1` |
| 5 | Suruga-ya yen and manual-value pricing | `fork-only` | `fork-v1.55.1-2` |
| 6 | Unmatched scan becomes a card without leaving review | `upstream-candidate` | `fork-v1.58.4-1` |
| 7 | Scanner decision, quality and review UX | `upstream-candidate` | `fork-v1.57.9-1`, changes to `fork-v1.62.1-2` |
| 8 | Finish options follow the catalogue | `upstream-in-review` | `fork-v1.57.9-8`, changes to `fork-v1.57.9-9` |
| 9 | Instance isolation and deployment | `fork-only` | `fork-v1.55.1-2`, changes to `fork-v1.57.9-10` |
| 10 | Release pipeline and CI gates | `fork-only` | `fork-v1.55.1-2`, changes to `fork-v1.57.9-11` |
| 11 | Live scan: camera capture into the scan queue | `upstream-candidate` | `fork-v1.62.1-2` |
| 12 | Kept Live scan photo recoloured to the catalogue image | `fork-only` | `fork-v1.62.1-2` |
| 13 | Collection list-membership filter and unfiled entry | `upstream-in-review` | not yet released |

### 1. Batch-scan Binder and Real Deck destinations

- **Purpose:** Let users optionally file confirmed cards from a batch scan into
  an owned physical Binder or Real Deck. Allocation is best-effort; adding the
  card to the collection still succeeds if the destination is unavailable or
  cannot accept another copy.
- **Upstream status:** `upstream-in-review` — Git-Romer/pokecollector#505
  (opened 2026-12-07, ready for review) from `feature/scan-card-list-quick-add` on
  upstream `v1.64.3`. It carries this destination and the scan review quick add
  from entry 7, which there uses upstream's default finish rather than entry
  8's catalogue rules. It does not carry the scan-date ordering of binder
  entries described below.
- **Next:** wait for maintainer review; retire this entry when #505 merges,
  keeping the scan-date ordering as a fork difference unless it is offered
  separately.
- **Fork source:** `personal/scan-binder-destination`, commits `b3320ef`
  (destination selection, persistence and allocation) and `72d5824` (shorter
  destination hint).
- **Scope:** scan-job request identity, destination persistence and allocation
  (`api/scan_jobs.py`, `services/scan_storage.py`); the available-copy helper
  `collection_item_available_quantity` in `services/binder_allocations.py`;
  queued submission (`offline/ops/scanSubmit.js`, `outbox/ops/scanUpload.js`);
  destination feedback (`utils/scanAllocationNotice.js`); API client, English
  strings and focused tests.
- **Intentional behavior:** Planned lists are not destinations. Collection add
  and allocation run in one transaction, but allocation is best-effort and a
  shortage never prevents the collection add. Allocation may be partial or
  skipped at the per-card limit of 99 copies. Real Deck allocations also update
  the deck plan, and a queued scan keeps its destination across a replay.
  A scanned copy's binder entry is dated by when it was scanned, not approved,
  and the physical binder's unplaced tray lists entries by that date, so cards
  scanned in binder order can be placed in that order (2026-12-06).
- **Upstream overlap:** Relies on upstream's Binder and Real Deck model and
  allocation.
- **Evidence:** coverage inventory `test_scan_jobs_api.py`,
  `scanJobBinder.test.js`, `scanJobUpload.test.js`,
  `offline/ops/scanSubmit.test.js`, `scanAllocationNotice.test.js`.
  Recorded: the `fork-v1.57.9-1` release. Historical execution not verified in
  this registry.

### 2. Physical binder pages, slots and layout integrity

- **Purpose:** Lay out collection binders as numbered physical pages with
  pockets, while collection quantities stay the single inventory model.
- **Upstream status:** `upstream-candidate` — upstream has no placement model.
- **Next:** scope a PR that lands the placement model and its integrity rules
  alone, without the fork's binder UX.
- **Fork source:** `personal/binder-pages-slots` (`271fea7`, `26d4686`,
  `9a5bf43`). Those commits were reverted while 1.57.9-4 was cut and re-landed
  as the single squashed commit `0c86a99`, which is the current form and also
  carries the pocket detail, cover page and arrange hints. Later branch commits
  `4c6699d` and `7e3c7e8` are not in `fork/main`.
- **Scope:** the `binder_placements` model and `binders.layout_*` columns;
  `services/binder_layout_schema.py` (fails closed, deferred PostgreSQL
  triggers), `services/binder_layouts.py`, `api/binder_layouts.py`,
  `api/binders.py`, `api/public.py`; placement-preservation guards in
  `services/card_list_removal.py` and `services/collection_removal_conflicts.py`;
  the binder workspace, layout panel/settings, artwork and CSS; the public
  read-only layout; `utils/binderLayout.js`; location presentation in
  `CardLocations.jsx`, `BinderDetail.jsx` and `PublicBinderView.jsx`.
- **Intentional behavior:** Grid changes and page reduction need a server
  preview and explicit confirmation of affected placements; a geometry change
  returns placed copies to the tray instead of renumbering. Membership, print,
  binder-type and bulk operations refuse to discard placed copies. Public
  layouts omit collection IDs, conditions, purchase data and private photos.
  HTML5 drag is mouse-only, so the same grip also drives a pointer drag.
- **Upstream overlap:** Builds on upstream binders and membership.
- **Evidence:** coverage inventory `test_binder_layouts.py`,
  `test_binder_layouts_postgres.py` (13 cases), `BinderWorkspace.test.jsx`,
  `binderLayout.test.js`, `binder-layout.spec.js` (desktop and mobile).
  Recorded: release notes `fork-v1.57.9-5` and `fork-v1.58.4-1`, plus the
  real-stack exercise recorded in the project notes. Not re-run here.

### 3. Binder removal actions

- **Purpose:** Remove one copy from a binder without losing the owned copy, or
  delete that copy deliberately.
- **Upstream status:** `upstream-candidate` — small and self-contained on
  upstream binders.
- **Next:** extract onto `main` and open a PR.
- **Fork source:** #43 (`9ba2f81`), #45 (`d014ccf`).
- **Scope:** removal semantics in `services/binder_layouts.py` and
  `api/binder_layouts.py`; `BinderRemoveDialog.jsx`, `BinderWorkspace.jsx` and
  the removal controls in `CardLocations.jsx`.
- **Intentional behavior:** Removal is atomic. Workspace requests supply an
  expected revision; explicit per-copy controls may omit it. The confirmation
  identifies the affected binder and the page/slot that becomes free.
- **Upstream overlap:** None.
- **Evidence:** coverage inventory `BinderRemoveDialog.test.jsx`,
  `BinderWorkspace.test.jsx`, `CardLocations.test.jsx`. Recorded: release notes
  `fork-v1.58.4-1`.

### 4. Catalogue artwork recovery and warming

- **Purpose:** Cards whose artwork TCGdex published after their set sync no
  longer stay on the card back, and card art appears immediately instead of
  after a multi-second wait.
- **Upstream status:** `upstream-in-review` — Git-Romer/pokecollector#515 (opened
  2026-12-07, ready for review) from `feat/artwork-recovery-warming`. It carries
  the recovery sweep, warming on add/bulk-add/import, and the progressive
  underlay; needs no fork configuration.
- **Next:** wait for maintainer review; retire this entry when #515 merges.
- **Fork source:** #44 (`e825330`), #47 (`bd3588d`).
- **Scope:** `services/artwork_backfill.py`, `services/card_artwork.py`,
  `services/pokemon_api.py` (set-card brief), `scripts/warm_collection_artwork.py`,
  warming after single add, bulk add and CSV import (`api/collection.py`),
  `api/images.py`, the artwork scheduling settings in `api/settings.py`
  (six-hour cadence, 40-set cap, positive-integer validation), `api/sync.py`
  and `services/scheduler.py`; the `CardImage.jsx`/`UnifiedCard.jsx` underlay
  and card-system CSS, `utils/imageUrl.js`, the Settings panel.
- **Intentional behavior:** The sweep fills only cards with no artwork,
  prioritises sets you collect or wish for, and backs off 3/7/14/30/90 days.
  Cached artwork lives in the database and is therefore part of database
  backups; catalogue responses are cached in the browser for an hour.
- **Upstream overlap:** Builds on upstream's database-backed image proxy cache
  (`ImageCache`). The fork adds missing-artwork sweeps, warming on add,
  progressive small-image underlays, longer browser caching and artwork
  administration controls.
- **Evidence:** coverage inventory `test_artwork_backfill.py`,
  `test_card_artwork_warm.py`, `test_clear_image_cache.py`,
  `test_custom_card_migration_artwork.py`, `CardArtworkUnderlay.test.jsx`.
  Recorded: release notes `fork-v1.58.4-1`.

### 5. Suruga-ya yen and manual-value pricing

- **Purpose:** Price Japanese cards that have no Cardmarket or TCGplayer
  listing, without presenting a hand-entered number as market data.
- **Upstream status:** `fork-only` — Japanese-market pricing plus a deliberate
  preference for a hand-entered value. Next: none.
- **Fork source:** `personal/japanese-pricing` (`f438e30`).
- **Scope:** `services/suruga_ya_pricing.py` (fetching through the `byparr`
  sidecar in `docker-compose.yml`), `services/card_values.py`,
  `services/sync_service.py`, `api/sync.py`, price serialization and the
  admin-only manual-value route in `api/cards.py`; `utils/prices.js`,
  `utils/externalUrl.js`, `CardPriceDetails.jsx`, the admin-only manual-value
  field in `Collection.jsx`, `.env` examples for `BYPARR_URL`.
- **Intentional behavior:** A last-resort chain after Cardmarket and permitted
  TCGplayer pricing: the stored Suruga-ya EUR equivalent, then a manual EUR
  override. Neither overwrites the market-price fields. Both fallback quotes
  currently carry the `manual` source label; raw Suruga-ya listing details stay
  separately visible, and the override is stored on the card rather than per
  user, so only an admin can set or clear it. A scraped listing link is kept
  only when it is an absolute HTTP(S) URL, and the UI checks it again before
  rendering it.
- **Upstream overlap:** Extends the upstream Cardmarket → TCGplayer chain;
  upstream has no yen equivalent. Since upstream `v1.64.3` (upstream #503) the
  search grid and set-page sort price through `getPrimaryCardPrice` and
  `getEffectiveCardPrice`, so the fallback chain applies there too.
- **Evidence:** coverage inventory `test_suruga_ya_pricing.py`,
  `test_jp_price_sync_guard.py`, `test_card_manual_value_auth.py`,
  `prices.test.js`, `externalUrl.test.js`. Recorded: release notes
  `fork-v1.57.9-*` and `fork-v1.58.4-1`.

### 6. Unmatched scan becomes a card without leaving review

- **Purpose:** A failed or unmatched scan can become a card with the photo
  already attached.
- **Upstream status:** `upstream-candidate` — builds on upstream's custom-card
  and review model.
- **Next:** open a PR from `main` with the review action only; keep the
  batch-destination hookup (entry 1) out of it.
- **Fork source:** #48 (`07d88c6`).
- **Scope:** `services/custom_cards.py` (shared with ordinary custom-card
  creation), `api/scan_jobs.py`, `ScanCustomCardModal.jsx`, `ScanReview.jsx`,
  `api/client.js`.
- **Intentional behavior:** The form is pre-filled with the scan photo, adds one
  owned copy, files it into the batch's destination when one was chosen, and
  marks the item resolved. Retry remains available as the secondary action.
- **Upstream overlap:** None.
- **Evidence:** coverage inventory `test_custom_cards.py`,
  `test_scan_create_custom.py`, `ScanReview.test.js`. Recorded: release notes
  `fork-v1.58.4-1` (no screenshot: the state needs a live unmatched job).

### 7. Scanner decision, quality and review UX

- **Purpose:** Reject scans the read contradicts, recover items with no
  candidate, and keep the batch honest about what is happening.
- **Upstream status:** `upstream-candidate` — earlier broad scanner PRs (#324,
  #325, #346, #347) were closed unmerged; do not resubmit that shape.
- **Next:** send the recognition pieces as small PRs first, then the
  review UX.
- **Fork source:** the 2026-11 scanner campaign (`2c646ec`, `a01aeda`,
  `635ae79`, `ed1c9d9`, `88246cc`, `bf64b39`, `996ee0a`, `ae3c1b7`,
  `ecfa001`, `aaa9c46`, `0a9310f`) plus #4 (`b20e005`), #5 (`9a15e8b`), #20
  (`7dc4089`), #23 (`09c7dd9`), #26 (`bf678f5`). The review card lookup and
  recorded-defaults suggestions arrived with Live scan in #63 (`00fddf46`) but
  serve every scan job, so they belong here rather than entry 11.
- **Scope:** `services/scan_quality.py`, `scan_providers.py`,
  `scan_queue.py`, `scan_trace.py`, `api/recognize.py`, recovery fields in
  `api/scan_jobs.py`, scanner settings in `api/settings.py`; prompt, upload and
  review UI in `CardScanner.jsx`, `UnifiedCardScanner.jsx`, `ScanReview.jsx`,
  `ScanQueue.jsx`; `utils/photoCompression.js`, `scanSubmitLabel.js`,
  `scannerGrouping.js`, `scannerTimeout.js`, `hooks/useScanItemPhoto.js`;
  recognition and probe budgets in `frontend/nginx.conf`. Review card lookup:
  `FindCardDialog.jsx`, `utils/findCardPrefill.js` and the add-candidate route
  (`POST …/items/{item_id}/candidates`) in `api/scan_jobs.py`.
  Recorded defaults: `services/collection_defaults.py`, its batch route in
  `api/cards.py`, and the suggestion use in `ScanQueue.jsx` and
  `utils/scanGroups.js`.
- **Removed:** the optional DINOv2 artwork index (`services/artwork_index.py`,
  `scripts/build_artwork_index.py`, `ARTWORK_CANDIDATES_ENABLED`) and the unused
  `services/scan_decision.py` were deleted on 2026-12-06: CollectorVision
  identification (entry 11) replaced them, and on Dev the index never supplied a
  confirmed card ([scanner-evaluation.md](scanner-evaluation.md)).
- **Intentional behavior:** Keyless custom endpoints default to individual
  scans and serialize model requests. The optional reasoning retry defaults
  off. Recognition supports a 300-second response budget, queue leases are 30
  minutes, and nginx limits match those budgets. Quality and recovery metadata
  persist into review and traces. Review offers external candidate links via
  `utils/cardLookup.js`; photo search downloads the private scan and opens
  Google Lens for the user to upload manually — it never uploads the photo
  itself. Quick-add uses the catalogue finish defaults; the finish rules
  themselves are entry 8. When the scanner never offered the right card,
  "Find the card" looks it up by set and printed number, adds it to the item's
  candidates and continues with the ordinary add. Review suggests the
  condition, variant, printing tags and language from the collector's most
  recent copy of that card; it is a suggestion only, and a value that copy
  never recorded stays empty rather than being filled with a default.
- **Upstream overlap:** Some prompt and parse fixes have upstream equivalents
  from the same period; check before re-merging a patch that reads like a
  generic recognition fix.
- **Evidence:** coverage inventory `test_scan_quality.py`,
  `cardLookup.test.js`, `photoCompression.test.js`,
  `scannerGrouping.test.js`, `scanSubmitLabel.test.js`,
  `scanner-variants.spec.js`, `test_card_collection_defaults.py`,
  `check-find-card.mjs` (lookup prefill) and `check-scan-groups.mjs`; the
  add-candidate route itself has no dedicated backend test. Measured limits and
  rejected ideas in
  [scanner-evaluation.md](scanner-evaluation.md). Recorded: release notes
  `fork-v1.57.9-1` to `fork-v1.57.9-8`.

### 8. Finish options follow the catalogue

- **Purpose:** Adding or editing a card offers the finishes the catalogue
  records for the selected catalogue language, instead of the scanner's foil
  guess.
- **Upstream status:** `upstream-in-review` — Git-Romer/pokecollector#506
  (opened 2026-12-07, ready for review) from `fix/finish-options-follow-catalogue` on
  upstream `v1.64.3`. It covers scan add, the card dialog and collection edit.
  It leaves out the scan review quick add, which upstream does not have yet
  (#505 adds it with upstream's default finish).
- **Next:** wait for maintainer review. Once #505 and #506 both merge, a
  small follow-up makes quick add use the catalogue lookup; retire this entry
  then.
- **Fork source:** #27 (`3b808b8`), #33 (`cb41e25`).
- **Scope:** `utils/cardVariants.js`, `hooks/useScanCatalogue.js` (catalogue
  evidence and language), `CardItem.jsx` (selected-language catalogue identity),
  the add/edit forms and scan review.
- **Intentional behavior:** Finish selection uses evidence from the selected
  catalogue language. Unknown or all-false catalogue data does not prohibit
  finishes: explicit false flags disable a choice only when positive catalogue
  evidence exists, and positive price evidence can override a contradictory
  flag. Edit forms keep the stored finish selectable, and disabled options stay
  visible rather than disappearing.
- **Upstream overlap:** None recorded; reconcile on sight if upstream changes
  variant handling.
- **Evidence:** coverage inventory `cardVariants.test.js`,
  `collection-edit-variants.spec.js`, `scanner-variants.spec.js`. Recorded:
  release notes `fork-v1.57.9-8` and `fork-v1.57.9-9`.

### 9. Instance isolation and deployment

- **Purpose:** Run Dev and Prod from one checkout without sharing a project
  name, database, volume, secret or media directory.
- **Upstream status:** `fork-only` — personal deployment layout. Next: none.
- **Fork source:** `personal/dual-instance-deployment` (`897aa57`, `792c416`),
  #32 (`12744ec`), #11 (`88110eb`).
- **Scope:** `scripts/instance.sh`, `scripts/backup-instance.sh`,
  `docker-compose.yml` (including the `byparr` sidecar used by entry 5 and the
  CollectorVision and Live scan frame mounts from entry 11),
  `backend/Dockerfile`, `backend/requirements-fork.txt`, `.env.dev.example`,
  `.env.prod.example`, `docs/FORK_DEPLOYMENT.md`, and the repository-state
  ignores in `.gitignore`.
- **Intentional behavior:** Each instance is its own Compose project with
  loopback backends, its own volumes, secrets and backups. Normal Prod
  promotion uses published digests without rebuilding; an exceptional local
  build follows the separately evidenced fallback procedure, not promotion.
- **Upstream overlap:** Upstream's inherited Compose names and image references
  are deliberately replaced. Never run `podman-compose` directly; never point
  upstream's `release.yml` at fork commits.
- **Evidence:** rendered-Compose review and real Dev/Prod runs recorded in the
  project notes (*not verified in this registry*); no automated test covers
  `instance.sh`. Recorded: release notes `fork-v1.55.1-2` to
  `fork-v1.57.9-10`.

### 10. Release pipeline and CI gates

- **Purpose:** Build fork images from an immutable tag, publish digests, and
  refuse a release that is under-documented.
- **Upstream status:** `fork-only` — fork infrastructure. The PR-title and
  version checks could stand alone upstream later; if that happens, split this
  entry. Next: none.
- **Fork source:** `personal/ghcr-releases` (`66578ed`),
  `personal/release-register` (`0b2e576`), `personal/fork-release-notes`
  (`c343127`), #3 (`0ce4fa3`), #11, #17 (`78fe61e`), #29 (`072cc21`), #39
  (`692a348`), #55 (`d3d6d0d`).
- **Scope:** `.github/workflows/fork-release.yml`, `pr-title.yml`,
  `version-check.yml`, `scripts/fork-release-manifest.mjs`,
  `check-pr-title.mjs`, `check-version.mjs`, `version.mjs`,
  `docs/RELEASES.md`, `docs/release-notes/`, `docs/PR_CHECKLIST.md`.
- **Intentional behavior:** A tag must be annotated, reachable from `fork/main`
  and match `VERSION`. The previous release must already have a register row,
  and every merged code-changing PR must be named in the highlights file.
- **Upstream overlap:** Upstream's `release.yml` is inherited verbatim and is
  not the fork's pipeline.
- **Evidence:** coverage inventory `fork-release-manifest.test.mjs`,
  `check-pr-title.test.mjs`, `version.test.mjs`, `version-workflows.test.mjs`.
  Recorded: the digests, dates and manifests in [RELEASES.md](RELEASES.md) for
  each published tag; workflow execution itself not independently verified here.

### 11. Live scan: camera capture into the scan queue

- **Purpose:** Scan a pile of cards with the phone or a fixed webcam: the page
  finds the card, captures it when it is steady and named, and sends it into
  one scan job for the sitting, then review adds what both the scanner and the
  camera agree on.
- **Upstream status:** `upstream-candidate` — built to be offered upstream, no
  PR yet. It has run in Prod since 2026-12-06. Next: split it into
  upstream-sized PRs (capture page and detector; review groups and set aside;
  matcher changes), leaving entry 12 out.
- **Fork source:** `personal/capture-lab`, accepted by #63 (`00fddf46`). Design
  history and measurements: [LIVE_SCAN.md](LIVE_SCAN.md) and
  [FORK_LIVE_CAPTURE_PLAN.md](FORK_LIVE_CAPTURE_PLAN.md).
- **Scope:** `api/live_scan*.py`, `services/cv_crop.py`, `cv_catalog.py`,
  `card_register.py`, `card_refine.py`, `card_facts.py`, `scan_straighten.py`,
  `scan_corpus.py`, `scan_candidate_images.py`; Live scan parts of
  `api/recognize.py`, `api/scan_jobs.py` (capture defaults, scan-time binder
  dating), `services/scan_candidates.py`, `scan_queue.py`, `scan_storage.py`;
  `pages/LiveScan.jsx`, `LiveScanCapture.jsx`, `components/CaptureOverlay.jsx`,
  `CaptureDock.jsx`, `LiveScanSetup.jsx`, `TrayItemSheet.jsx`, review groups in
  `ScanQueue.jsx` / `ScanReview.jsx`, the capture utilities in `utils/`
  (`autoHold`, `cardIdentity`, `cardMotion`, `cornerTracker`, `captureTray*`,
  `ownedCue`, `setAside`, `scanGroups` and the rest), both workers, the detector
  CSP and backend resolver entrypoints in `frontend/`, and the capture tray and
  sparkle styles in `index.css`. `services/owned_cards.py` answers whether the
  collector already owns a card. `services/rate_limit.py` moves the app-wide
  SlowAPI limiter out of `main.py` so the Live scan routes can be exempt from
  the 60-per-minute default (`2a9d632c`); the default itself is unchanged.
- **Intentional behavior:** Off unless the instance sets `LIVE_SCAN_ENABLED`
  (it also widens the frontend CSP for the detector). Auto-capture holds back a
  card among the last three captured; a card already in the tray or the scan
  queue is captured and set aside as a duplicate. Review's Set aside group beats
  Already own and Auto-approved, so "Add all" never adds those. The scan
  corpus (`SCAN_CORPUS_DIR`) and straightening shadow (`SCAN_STRAIGHTEN`) are
  opt-in diagnostics that keep private photos. Dev may run both; since
  2026-12-06 Prod keeps the corpus (with Debug Mode on) but not the
  straightening shadow.
- **Upstream overlap:** Shares the photo-upload matcher (`recognize.py`);
  matcher changes are checked on the upload path separately.
- **Evidence:** coverage inventory `test_live_scan*.py`, `test_cv_crop.py`,
  `test_scan_straighten.py`, `test_scan_session.py`, `test_scan_jobs_api.py`,
  the `frontend/scripts/check-*.mjs` capture checks, `live-scan-*.spec.js` and
  `scan-review-*.spec.js`; real-phone use on Dev recorded in the project notes
  (*not verified in this registry*).

### 12. Kept Live scan photo recoloured to the catalogue image

- **Purpose:** Correct the colour and brightness of the Live scan crop kept as
  a collection card's own photo against the matched card's catalogue image,
  instead of guessing a white balance.
- **Upstream status:** `fork-only` — a personal preference, kept apart from
  entry 11's crops (`card_register.py`, `card_refine.py`), which stay
  upstream candidates. Next: none.
- **Fork source:** `personal/capture-lab` (2026-12-05).
- **Scope:** `services/card_tone.py` and its use in `api/live_scan_crops.py`.
- **Intentional behavior:** Only the `catalogue` crop tone, for the photo kept
  on a collection card; review always compares the photo's own colour, so a
  real printing difference stays visible. A fit outside sane limits abstains.
- **Upstream overlap:** none.
- **Evidence:** `test_card_tone.py`, `test_live_scan_crops.py`.

### 13. Collection list-membership filter and unfiled entry

- **Purpose:** Find collected cards that are not filed in a physical Card List,
  instead of opening cards one at a time to check their binder locations.
- **Upstream status:** `upstream-in-review` — Git-Romer/pokecollector#493 is
  open from `feature/collection-unfiled-filter`; it contains no fork-only files.
- **Next:** retire when #493 merges. If maintainers decline, keep the filter as
  `fork-only` and record why in that entry.
- **Fork source:** #72 (`8812fdb`).
- **Scope:** `api/collection.py` (`GET /unfiled-summary`), the Card list filter
  and deep-link panel in `Collection.jsx`, the derived entry in `Binders.jsx`,
  `api/client.js`, `components/binders/CardLocations.jsx` (refresh after a
  binder copy leaves), `en.json`, `Collection.test.jsx`,
  `tests/test_collection_unfiled_summary.py`.
- **Intentional behavior:** Membership is derived, never stored: a row counts as
  filed when at least one of its copies is allocated to a binder or Real Deck,
  and planned binders and decks reserve nothing. The Card Lists entry uses the
  same rule, disappears when nothing is unfiled, and cannot be edited, shared
  or filled.
- **Upstream overlap:** Builds on upstream's existing `allocated_quantity`/
  `available_quantity` collection annotation and physical-list allocation rules.
- **Evidence:** coverage inventory `test_collection_unfiled_summary.py` (4 tests)
  and `Collection.test.jsx` (4 list-membership cases). Recorded: PR #72 checks;
  screenshots on branch `assets/collection-unfiled`; the query was exercised
  against Dev Postgres.

## Small behaviour deltas

Real fork differences that are too small to carry a full entry. Each still has
a status; promote one to a full entry if it grows beyond a fix.

| Delta | Where | Status | Next | Why it exists |
| --- | --- | --- | --- | --- |
| Mobile viewport directive (`interactive-widget=resizes-content`) | `frontend/index.html` | `upstream-in-review` | Git-Romer/pokecollector#512 open, ready for review; retire when merged | Chrome shrinks the visual viewport instead of reflowing when the address bar or keyboard shows, so `dvh` and fixed overlays keep the retracted size and hide content. Upstream #381 shipped only `dvh`/safe-area mitigations |
| Global text wrapping | `frontend/src/index.css` (`09bb02a1`) | `upstream-in-review` | Git-Romer/pokecollector#513 open, ready for review; retire when merged | Removes global `word-break: break-word` and retains `overflow-wrap: break-word`; `word-break` is an alias for `overflow-wrap: anywhere`, which splits words character by character in narrow columns |
| Automatic offline-download wake guard | `frontend/src/offline/AutomaticCollectionProvider.jsx` | `upstream-in-review` | Git-Romer/pokecollector#509 open, ready for review; retire when merged | Ignores the initial non-persisted `pageshow` so a failed automatic download is not silently restarted, while keeping bfcache, visibility and online wakes |
| Species-duplicate photo refresh | `frontend/src/utils/queryInvalidation.js` | `fork-only` | none | Own-photo changes also invalidate the `species-duplicates` query |
| Kana-preserving text normalization | `backend/services/text_search.py` (`a01aeda6`) | `upstream-in-review` | Git-Romer/pokecollector#510 open, ready for review; retire when merged | Keeps kana voicing marks while normalizing Latin accents; the helper is shared beyond scanner matching (entry 7) |
| New physical sets announced to Telegram once per sync | `services/telegram.py` (`send_new_sets_notification`), `services/sync_service.py` | `fork-only` | none | Announces newly discovered physical sets after catalogue sync, excluding the initial empty-catalogue sync and digital sets. Recipients come from complete per-user bot configurations, falling back to the global target; a notification failure does not fail the sync |
| Full-sync cadence derived from `sync_log` | `backend/services/scheduler.py` | `upstream-in-review` | Git-Romer/pokecollector#508 open, ready for review; retire when merged | Startup scheduling and the scheduled-run guard use the last successful full-sync completion in `sync_log`; a manual sync bypasses the cadence guard, and startup marks sufficiently old running rows as interrupted |
| TCGdex vintage-JP name override | `services/card_upsert.py` (`KNOWN_NAME_OVERRIDES`) | `fork-only` | none | Preserves one explicit correction (`VS1-041_ja`) during upsert instead of restoring the source's incorrect name |
| Card-picker "show unavailable" toggle | `components/card-lists/CardListPicker.jsx`, `utils/cardListPicker.js` | `upstream-in-review` | Git-Romer/pokecollector#511 open, ready for review; retire when merged | Goes beyond #10's hide-added behaviour so a full binder can still be inspected |
| Image-cache size must not fail a clear | `api/backup.py` (`_image_cache_byte_size`) | `fork-only` | none | Dialect-aware, best-effort sizing (PostgreSQL `octet_length`, SQLite `length`). Clearing also removes the legacy image-cache directory and returns both `deleted` and `deleted_count`, plus `bytes_freed` when known; the broader cache policy is entry 4 |
| Windowed grid inside a dialog keeps its scroll position | `frontend/src/components/WindowedCardGrid.jsx` (#63) | `upstream-in-review` | Git-Romer/pokecollector#514 open, ready for review; retire when merged | The virtualizer attached before its first measurement and wrote the window's offset (0 while a dialog locks the body) to the dialog's scroller, throwing the dialog to the top; it now waits for the first measurement |
| Local state kept out of the image build context | `.dockerignore` (`personal/dockerignore-local-state`) | `upstream-candidate` | Upstream PR #490 open for `backend/data/auth` (upstream's own `.gitignore` names that key); `instances`, `test-images`, `reports`, `research_notes` and `frontend/.pw-browsers` are fork layout | The root build context once copied the ignored local JWT signing key into the backend image, so secrets, instance state, test images and research notes must never reach a build context |

## Auth integration exceptions

See [FORK_WORKFLOW.md](FORK_WORKFLOW.md) for the rule that authentication and
OIDC are upstream-owned. The registry records only the integration exceptions
that remain:

- **Account deletion cleans up binder locations.** `backend/api/auth.py`
  `delete_user` purges `BinderPlacement` rows under
  `lock_user_card_allocations`, because erasing an account must not leave the
  fork's binder pockets pointing at a deleted collection. This is active binder
  integrity (entry 2), not authentication work. Status: `fork-only`.
- **Deployment configuration passes auth through.** `docker-compose.yml`,
  `.env` examples, `scripts/instance.sh`, `backend/Dockerfile` and the
  `FORK_*.md` documents keep the fork's instance layout, install
  `backend/requirements-fork.txt` for non-auth personal features, and pass
  upstream `AUTH_MODE`/`OIDC_*` variables unchanged (entry 9). Status:
  `fork-only`.
- **Unrelated settings panels are not part of the auth surface.** The artwork,
  binder and scanner panels are entries 4, 2 and 7; their upstream intent is
  recorded there, not here.

## Retired: behaviour upstream now owns

These rows are historical adoption records. They stay so a `sync/*` branch can
tell an upstream implementation from an old fork copy; the active-entry rule
that an entry must still change behaviour does not apply to them.

| Behaviour | Was fork work | Now | What the fork still carries |
| --- | --- | --- | --- |
| Native auth and OIDC sign-in, account linking, prompt-only re-auth, throttling, metadata caching | `2f3c2b86`, `e09e08da`, #36 | Upstream #471 (`187e8f3`, in `v1.62.0`) | Only the auth integration exceptions above. Every OIDC source, test and doc path is byte-identical to upstream |
| Artist directory, artist checklist and ownership filters | #7 (`f3f47b1`) | Upstream #472 (`d9d2ffea`), released in `v1.59.0` | Identical `Artists.jsx`, `ArtistChecklist.jsx`, `artist_gallery.py`; fork keeps `test_artist_index.py` and `test_artist_checklist.py` coverage |
| Collection grouped by Pokémon species, species duplicates in Analytics | #13 (`fd82813`) | Upstream #473 (`9e815212`), released in `v1.60.0` | Identical `species.js`; fork keeps a small difference in `test_collection_species_view.py` |
| PWA install, offline scan queue, Sync center, windowed grids | — (arrived with upstream) | Upstream 1.58.4 | Destination persistence in queued scan submission (entry 1) and the automatic-download wake guard (small deltas) |
| TCGplayer price fallback | — (arrived with upstream) | Upstream 1.58.4 | The last-resort Suruga-ya/manual chain and provenance labels (entry 5) |

## Excluded material

Not registered as features, and not evidence of a feature on their own:

- Tests and fixtures, except as coverage inventory inside the entry they serve.
- Translation catalogues (`frontend/src/i18n/locales/*`), whose English
  additions are used as a cross-check rather than an entry.
- Release-note assets, PR screenshots and other images.
- Codemaps: descriptive architecture, not behaviour.
- Policy and workflow documents (`AGENTS.md`, `docs/FORK_*.md`,
  `docs/PR_CHECKLIST.md`). Codemaps may name a fork-only symbol in passing, but
  they are not the inventory.
- `TESTING_BRANCH.md`: a legacy integration record with stale migration and
  update instructions. It needs a historical banner, not an entry here.
- Experimental work that is not in `fork/main` and has no entry until accepted:
  `personal/collectorvision-lab`, `personal/security-assessment` and their
  worktrees. (`personal/capture-lab` was accepted as entry 11.)
