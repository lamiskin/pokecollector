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

Code reference: `fork/main` `09173446` (#118), synchronized with upstream
`v1.67.1` (`505bf9de`), the newest upstream tag on 2026-12-27; the sync merge is
`662ad038`. The comparison `v1.67.1..09173446` contains 555 changed files,
+89,790/−1,473, including supporting documentation, tests, translations and
assets; Live scan (entry 11) is most of the growth. Later commits change the
totals.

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
| 1 | Batch-scan binder ordering, destination override and request identity | `upstream-candidate` | `fork-v1.57.9-1` |
| 2 | Physical binder pages, slots and layout integrity | `upstream-candidate` | `fork-v1.57.9-5` |
| 3 | Binder removal actions | `upstream-candidate` | `fork-v1.58.4-1` |
| 5 | Suruga-ya yen and manual-value pricing | `fork-only` | `fork-v1.55.1-2` |
| 6 | Unmatched scan becomes a card without leaving review | `upstream-candidate` | `fork-v1.58.4-1` |
| 7 | Scanner decision, quality and review UX | `upstream-candidate` | `fork-v1.57.9-1`, changes to `fork-v1.62.1-2` |
| 9 | Instance isolation and deployment | `fork-only` | `fork-v1.55.1-2`, changes to `fork-v1.57.9-10` |
| 10 | Release pipeline and CI gates | `fork-only` | `fork-v1.55.1-2`, changes to `fork-v1.67.1-14` |
| 11 | Live scan: camera capture into the scan queue | `upstream-candidate` | `fork-v1.62.1-2` |
| 12 | Kept Live scan photo recoloured to the catalogue image | `fork-only` | `fork-v1.62.1-2` |
| 14 | Reviewed scan summary and retention | `upstream-candidate` | `fork-v1.67.1-9`, retention in `fork-v1.67.1-10` |
| 15 | Non-blocking own-photo upload on scan add | `fork-only` | `fork-v1.67.1-10` |
| 16 | Loose-copy removal, binder collection delete and duplicate locations | `fork-only` | `fork-v1.67.1-11` |
| 17 | Same-origin Advanced Holo publisher in fork builds | `fork-only` | `fork-v1.67.1-12` |
| 18 | Sort new cards guided filing | `fork-only` | `fork-v1.67.1-13`, changes to `fork-v1.67.1-20` |
| 19 | Shift-click range selection | `upstream-candidate` | `fork-v1.67.1-15` |
| 20 | Binder picker bulk add in one request | `fork-only` | `fork-v1.67.1-15` |

### 1. Batch-scan binder ordering, destination override and request identity

- **Purpose:** Keep cards filed from a batch scan in the order they were
  scanned, let review override the batch destination per card, and make a
  replayed scan upload recognise itself.
- **Upstream status:** `upstream-candidate` — the destination itself (choosing an
  owned Binder or Real Deck, best-effort allocation, the scan card-list picker and
  quick add from the comparison) shipped upstream as Git-Romer/pokecollector#505
  in `v1.66.17` and is no longer a fork difference (see *Retired*). What remains
  is small and builds on it.
- **Next:** offer the scan-date ordering as a small upstream PR; decide whether
  the idempotency fingerprint and per-card override are worth separating.
- **Fork source:** `personal/scan-binder-destination` (`b3320ef`, `72d5824`), as
  later extended on `fork/main`.
- **Scope:** `api/scan_jobs.py` and `services/scan_storage.py` (allocation
  dating, the per-card `binder_id` override on resolve-and-add, the upload
  fingerprint); `offline/ops/scanSubmit.js` (`toBinderId`, destination carried on
  every queued chunk).
- **Intentional behavior:** A scanned copy's binder entry is dated by when it was
  scanned (`scanned_at`), not approved, and the physical binder's unplaced tray
  lists entries by that date, so cards scanned in binder order can be placed in
  that order (2026-12-06). Resolving an item may name a different destination
  than the job's, or none. The keyed upload fingerprint is `fingerprint_json`
  over the destination plus rotations, capture geometry and capture defaults
  when present (upstream fingerprints only the selection, photo digests and
  destination); a client that sends none of those keeps the older fingerprint.
  A queued scan stores `binderId` only when it is a positive integer, so an older
  queued batch replays unchanged.
- **Upstream overlap:** Relies on upstream's Binder and Real Deck model and on
  #505's destination.
- **Evidence:** coverage inventory `test_scan_jobs_api.py`,
  `scanJobBinder.test.js`, `scanJobUpload.test.js`,
  `offline/ops/scanSubmit.test.js`. Recorded: the `fork-v1.57.9-1` release.
  Historical execution not verified in this registry.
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
  binder-type and bulk operations never discard placed copies silently: the
  server names the slots and frees them only when the request is repeated with
  the token for exactly those copies. Public
  layouts omit collection IDs, conditions, purchase data and private photos.
  HTML5 drag is mouse-only, so the same grip also drives a pointer drag.
- **Card dialog and tray (`personal/binder-card-actions`):** the binder card
  dialog can open the collection editor for the owned copy, and each owned
  equivalent print can be opened and links to its binder pages and slots
  (physical binders only, not Real Decks). Not placed thumbnails open a
  full-screen zoom, also while arranging, and a browser-remembered "Large
  images" option makes each tray card fill the column.
- **Desktop fit and layout preview (`personal/binder-ux-review`):** pages fit
  the window height by default, with a browser-remembered Fit page / Fit width
  switch, and Layout settings draws the pages before and after a change. In a
  binder with pages, the card dialog removes linked copies by location only.
  Placing from the tray moves on to the next card, with a "next empty slot"
  action; the tray shows set and number, cards can be edited from the tray and
  Arrange, and the page overview draws each page's cards.
  On phones the binder's occasional actions sit in one menu.
- **Steady page size (`personal/binder-page-layout`):** fitted pages leave
  nothing to scroll and keep their size while arranging; on wide screens the fit,
  Arrange and Undo controls sit beside Layout settings, and Fit width keeps a
  readable Not placed column.
- **Direct actions (`personal/binder-direct-actions`):** an empty slot can be
  filled from Not placed or straight from the collection, which adds the copy
  to the binder in the same write. The card dialog marks and moves the copy it
  was opened from. The add picker hides copies with no free quantity until
  asked and skips the quantity step when every selected card has one free copy.
- **Wanted cards (`personal/binder-wishes`):** an empty slot can wait for a
  card, or any card of a Pokémon, optionally with a finish and lowest accepted
  condition (`binder_wishes`, `services/binder_wishes.py`). A wish is not a
  placement and is never counted as owned; placing any card in its slot clears
  it. Card wishes join the wishlist, Pokémon wishes do not. Layout changes
  confirm the wishes they clear. Public binders show wishes unless
  `binders.show_wishes` is off, never which owned copies match.
  A slot can also accept any of up to 60 named cards (`alternate_card_ids`),
  shown as one entry and not added to the wishlist card by card. Presets save
  a `rule` instead of a list, so future printings count: any card with the same
  name, the same Pokémon in one set, or only normal or only special cards (ex,
  GX, V and so on, told apart in `services/card_mechanics.py` by the catalogue
  labels and the card name) (`personal/binder-wish-groups`).
  Opening a wanted slot shows a larger picture that opens full size, with the
  set, number, rarity, release date and price of an exact card
  (`personal/wanted-card-details`). Public binders do not receive those prices.
  The Wishlist page adds catalogue cards with the same search. Adding a wanted
  card to the collection (Got it, or any card dialog) asks once whether to put
  that copy in the slot that wants it and to clear the wish
  (`GotCardContext.jsx`). Scans, trades and bulk adds ask in one summary; scans
  wait until the review is left. Filling a wanted slot, clearing its wish or
  removing the wishlist entry offers to clear the other one too. A trade that
  needs copies held by binders names them and takes them out after one
  confirmation (`release_traded_copies`), never from Real Decks.
- **One wishlist (`personal/combined-wishlist`):** the Wishlist page lists
  wishlist cards, wanted slots and wider wishes together, as pictures or rows.
  A slot waiting for exactly a listed card joins that card's entry. The same
  presets work without a binder: such wishes live in `wishlist_open_wishes`
  (`/api/wishlist/open`), and one exact card stays an ordinary wishlist row,
  the only kind with a quantity and price alerts. Any owned copy that fits,
  binder or not, counts as a match for a wish without a slot.
  Several entries can be selected and removed together. Binder slots keep
  waiting for their cards unless the confirmation's option is ticked, which it
  is not by default (`personal/wishlist-multi-select`).
- **Upstream overlap:** Builds on upstream binders and membership.
- **Evidence:** coverage inventory `test_binder_layouts.py`,
  `test_binder_layouts_postgres.py`, `BinderWorkspace.test.jsx`,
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
  identifies the affected binder and the page/slot that becomes free. Removing
  a copy from a binder can be undone while that copy is still free; deleting
  the owned copy cannot.
- **Upstream overlap:** None.
- **Evidence:** coverage inventory `BinderRemoveDialog.test.jsx`,
  `BinderWorkspace.test.jsx`, `CardLocations.test.jsx`. Recorded: release notes
  `fork-v1.58.4-1`.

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
- **Price history:** Each weekly check also records the yen price as a
  `suruga_ya` quote, drawn as its own line. It builds on the *Price history per
  market* delta below. The daily sync does not record it, because that would
  repeat a price that was not checked. Fork source: `personal/price-history-yen`.
- **Evidence:** coverage inventory `test_suruga_ya_pricing.py`,
  `test_suruga_ya_history.py`, `priceHistory.test.js`, `price-history.spec.js`,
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
  itself. Quick-add from the comparison is upstream's (#505, `v1.66.17`) and uses the
  catalogue finish defaults; the finish rules themselves were entry 8 (retired;
  upstream #506). When the scanner never offered the right card,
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

### 9. Instance isolation and deployment

- **Purpose:** Run Dev and Prod from one checkout without sharing a project
  name, database, volume, secret or media directory.
- **Upstream status:** `fork-only` — personal deployment layout. Next: none.
- **Fork source:** `personal/dual-instance-deployment` (`897aa57`, `792c416`),
  #32 (`12744ec`), #11 (`88110eb`).
- **Scope:** `scripts/instance.sh`, `scripts/backup-instance.sh`,
  `docker-compose.podman-reset.yml`, `docker-compose.podman.yml`,
  `docker-compose.yml` (including the `byparr` sidecar, joined to the explicit
  `app` network, used by entry 5 and the CollectorVision and Live scan frame
  mounts from entry 11),
  `backend/Dockerfile`, `backend/requirements-fork.txt`, `.env.dev.example`,
  `.env.prod.example`, `docs/FORK_DEPLOYMENT.md`, and the repository-state
  ignores in `.gitignore`.
- **Intentional behavior:** Each instance is its own Compose project with
  loopback backends, its own volumes, secrets and backups. Normal Prod
  promotion uses published digests without rebuilding; an exceptional local
  build follows the separately evidenced fallback procedure, not promotion.
  Under podman-compose the backend does not depend on the one-shot
  `update-check` (`docker-compose.podman.yml`), because Podman would refuse to
  start it once the check had exited; the backend's own startup guard still
  blocks an unsafe upgrade.
- **Upstream overlap:** Upstream's inherited Compose names and image references
  are deliberately replaced. Since upstream #501 (`v1.66.9`) upstream's Compose
  also declares the `app` network, a static frontend address and the trusted
  proxy setting (`POKECOLLECTOR_NETWORK_SUBNET`/`_IP_RANGE`); the fork's
  `.env.dev.example` and `.env.prod.example` carry those variables and upstream's
  Anthropic scanner variables (`ANTHROPIC_SCANNER_ENABLED`, `ANTHROPIC_MODEL`,
  `ANTHROPIC_ALLOWED_MODELS`) alongside the fork's own. Never run `podman-compose` directly; never point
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
  `main.py` keeps upstream's `RouterAwareSlowAPIMiddleware` (upstream #488,
  `v1.66.8`), which applies that default to included-router routes, and mounts
  the three Live scan routers; the exemption uses `@limiter.exempt` in
  `api/live_scan.py`.
- **Intentional behavior:** Off unless the instance sets `LIVE_SCAN_ENABLED`
  (it also widens the frontend CSP for the detector). Full-frame uploads are
  refused while Debug Mode is off or once an account has stored
  `LIVE_SCAN_FRAME_QUOTA_MB` (2048); stored frames are never deleted to make
  room (`personal/live-scan-frame-limits`, #116). An account may send 30 uploads
  a minute, and `LIVE_SCAN_FRAME_RETENTION_DAYS` (0, off) deletes older frames
  daily (`personal/debug-frame-limits`, #127).
  Auto-capture holds back a
  card among the last three captured; a card already in the tray or the scan
  queue is captured and set aside as a duplicate, checked again once the
  capture has a name. "Set aside duplicates" chooses the level — Off, Exact
  printing (default), Same card, any printing (shared `playable_fingerprint`),
  or Any card of the same Pokémon (shared `dex_ids`) — and both the camera and
  review apply it: when `/live-scan/identify` is asked for `cards=1`, loose
  matches are known before the shutter and the camera flags them at once,
  falling back to `/owned` facts only when the identity match was unmapped.
  Review also sets aside any repeat of a card within one scan
  (`repeatedScanItemIds`), at the same level. Review's Set aside group beats
  Already own and Auto-approved, so "Add all" never adds those. The scan
  corpus (`SCAN_CORPUS_DIR`) and straightening shadow (`SCAN_STRAIGHTEN`) are
  opt-in diagnostics that keep private photos. Dev may run both; since
  2026-12-06 Prod keeps the corpus (with Debug Mode on) but not the
  straightening shadow.
  Each capture carries its own id (`scan_job_items.capture_id`, unique per
  user), so sending it again after a lost response does not store it twice
  (`personal/live-scan-resend`, #111).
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

### 14. Reviewed scan summary and retention

- **Purpose:** Keep a batch as a reviewed scan after processing: how many cards,
  which were duplicates of which, what was flagged and why, and what each
  capture was filed as. Previously the review groups were recomputed from the
  live collection, so adding the cards changed the answers, and the whole job
  was deleted at the 14-day photo expiry.
- **Upstream status:** `upstream-candidate` — small, self-contained review
  record on top of the existing scan queue. Next: offer once the UI has had a
  little use.
- **Fork source:** `personal/scan-review-summary`, `personal/scan-review-safety`.
- **Scope:** `models.py` (`ScanJob.reviewed_at`, `ScanJobItem.review_outcome`),
  `database.py` migrations, `services/scan_queue.py` (freeze and stamp on
  resolve, keep reviewed jobs at purge), `api/scan_jobs.py` (`review_group`,
  `reviewOutcome`, `GET /recognize/jobs?reviewed=true`),
  `frontend/src/utils/scanSummary.js`, `components/ScanSummary.jsx`,
  `pages/ScanQueue.jsx` and the English strings.
- **Intentional behavior:** The outcome is frozen when the reviewer acts, so a
  duplicate stays a duplicate after the cards are added. Fully reviewed jobs
  are kept, photos included — a resolved card's photo stays until the scan is
  deleted (delete-scan removes the job's whole directory). Unfinished jobs
  still expire, and deleting a reviewed scan remains available. Finishing the
  last card keeps the scan open on its summary. Adding captures to a reviewed
  scan reopens it with a new 14-day expiry; withdrawing its last open capture
  marks it reviewed if others were handled. "Add all" and "Skip all" wait until
  ownership, set-aside facts and any exchange rate a value rule needs have
  loaded, and offer a retry when one fails.
- **Upstream overlap:** none.
- **Evidence:** `backend/tests/test_scan_review_summary.py`,
  `test_scan_session.py`, `frontend/tests/visual/scan-review-groups.spec.js`,
  `frontend/src/utils/scanSummary.test.js`,
  `frontend/tests/visual/scan-review-summary.spec.js`.

### 15. Non-blocking own-photo upload on scan add

- **Purpose:** The card and the scan are saved on resolve-and-add; its own-photo
  upload then runs in the background instead of holding up the next add, so
  "Add all" no longer waits on every photo. A failure still shows a retry
  without blocking review.
- **Upstream status:** `fork-only` — a performance change on the fork's scan
  queue.
- **Fork source:** `personal/scan-add-flow`, `personal/scan-review-simplify`.
- **Scope:** `frontend/src/utils/photoUploadQueue.js` (concurrency 2, ordered,
  retry), `pages/ScanQueue.jsx` (pending/failed status lines and queue wiring),
  `components/CardScanner.jsx` (`deferPhotoAttach`), English strings.
- **Intentional behavior:** The scan photo is fetched after the add, by the
  background upload, because it stays until the scan is deleted. Adds stay
  sequential; only photo uploads overlap. A pending indicator shows uploads
  still draining after the adds finish, and the scan cannot be discarded until
  they do. A failed fetch or upload offers a retry; a missing photo does not.
- **Upstream overlap:** none.
- **Evidence:** `frontend/src/utils/photoUploadQueue.test.js`,
  `frontend/tests/visual/scan-review-groups.spec.js`.

### 16. Loose-copy removal, binder collection delete and duplicate locations

- **Purpose:** Make deleting cards in the "Not in a list" collection views act on
  the owned collection (including loose copies of partly filed rows), let binder
  bulk removal optionally delete the matching owned copies, and make duplicates
  and card locations report where copies actually live.
- **Upstream status:** `fork-only` — builds on the upstream shared list-membership
  filter and Card Lists; these changes are deliberate fork behaviour.
- **Fork source:** `personal/loose-copies`.
- **Scope:** `schemas.py`, `api/collection.py`, `api/binders.py`, `api/analytics.py`,
  `services/binder_allocations.py`, `services/binder_layouts.py`,
  `services/card_list_removal.py`; `useBulkRemoval.js`, `Collection.jsx`,
  `BinderDetail.jsx`, `Binders.jsx`, `Analytics.jsx`, `CardLocations.jsx`,
  `api/client.js`, `utils/collectionLoose.js` and English strings.
- **Intentional behavior:** Collection bulk delete accepts `loose_only` with
  expected per-row loose counts; fully loose rows are deleted, partly filed rows
  keep their quantity in physical lists, photo, tags and price, and stale counts,
  zero-loose rows and product links below active quantity refuse the whole batch.
  Collection binder bulk removal accepts `remove_owned_copies`, sharing the
  single-copy product/allocation rules; other lists are untouched. The Not in a
  list tile counts every loose copy and opens `has_unfiled`. Owner card locations
  report `loose_copies`; public handles omit it. Duplicates group split rows by
  printing, sum each finish's value, list physical-list locations and loose copies,
  and show a unit price or finish range; the Collection duplicates filter agrees.
- **Upstream overlap:** Upstream #493 provides the list-membership filter and
  unfiled shortcut; this entry extends those fork behaviours.
- **Evidence:** `backend/tests/test_bulk_removal.py`,
  `test_collection_unfiled_summary.py`, `test_duplicates_and_locations.py`,
  `test_binder_layouts.py`; `frontend/src/utils/collectionLoose.test.js`,
  `tests/visual/bulk-removal.spec.js`, `tests/pwa/collection-unfiled.spec.js`,
  `tests/pwa/duplicates-where.spec.js`.

### 18. Sort new cards guided filing

- **Purpose:** Guide a pile of newly scanned cards through section/family
  classification, comparison with owned copies, binder placement, a frozen tick
  list and exact undo, with page sections, protection and room to grow.
- **Upstream status:** `fork-only` — a complete fork feature behind the
  off-by-default `sort_cards_enabled` setting; no upstream submission is
  planned. Next: none.
- **Fork source:** `personal/sort-new-cards`.
- **Scope:** `api/sort_cards.py`, `services/sort_*.py`, `services/binder_places.py`,
  `services/card_sections.py`, `api/settings.py`, binder/scan schema additions,
  bundled evolution/name data, the `/sort` pages and `utils/sortCards.js`.
- **Intentional behavior:** Off by default, with existing responses and screens
  unchanged while off. When on, sort mode never writes Live scan setup or review
  defaults. Moves are ticked one at a time through a single transactional move
  primitive; untick restores exact rows and placements or refuses unchanged.
- **Upstream overlap:** none.
- **Evidence:** `test_sort_cards.py`, `test_sort_places.py`, `test_sort_step2.py`
  through `test_sort_step6_postgres.py`, `test_sort_review_postgres.py`,
  `test_existing_endpoints_postgres.py`, `test_sort_rules.py`,
  `test_sort_rules_flow.py`, `test_sort_ordered.py`, `test_sort_organise.py`,
  `test_sort_fossils.py`, `test_sort_skip.py` (plus their PostgreSQL suites);
  frontend sort unit and visual specs including `sort-organise.spec.js` and
  `sort-ordered.spec.js`.
- **Changes in fork-v1.67.1-14:** sections are chosen by the colour printed
  on the card (families follow the earliest owned stage; missing colours
  ask once per sort); optional Special cards and Character Pokémon sections,
  each off by default, with a once-per-pile holo tick list; ordered
  "never pull" page sections with a Pokédex range; a one-off Organise my
  cards pass over existing cards with a preview and a one-move-per-tick
  list; sections settable and visible inside a binder.
- **Regional forms (fork-v1.67.1-15):** optional off-by-default
  `regional` section for Alolan, Galarian, Hisuian and Paldean Pokémon,
  below Character Pokémon and above colour; a family page anchor now needs
  the page mark to match that copy's printed colour.
- **Fossil Items (fork-v1.67.1-15):** species-specific fossil Item cards (classic and Antique
  Helix/Dome/Old Amber/Root/Claw/Skull/Armor/Cover/Plume/Jaw/Sail) count as
  the first family step when a Pokémon of that line is owned in a family
  section; one copy joins the family, spare copies and generic fossils stay
  Items, and a missing fossil leaves a wished gap. Fossil wishes are
  card-based because fossils have no dex number; Japanese fossil Item names
  are not in the bundled data yet.
- **Ordered swaps in Organise (unreleased):** a better copy of the same card
  waiting in a source binder is offered as a Swap it in / Keep mine comparison
  on the Organise preview; an accepted swap becomes one tick task (old copy to
  the hold binder, new copy in the ordered pocket) with exact untick, while
  unanswered or kept offers stay listed and equal, worse, duplicate or spare
  better copies are never offered.
- **Visual ticking (fork-v1.67.1-19):** both tick lists show one binder spread
  at a time with glowing destination pockets, a confirm-all button and a box
  check of cards staying or leaving; answered questions collapse; uncertain
  scans use the scan review comparison; exact duplicates are marked without a
  question; thumbnails open full screen; question and binder order is fixed.
  Place previews come from the same planner as the tick tasks, covered by
  `test_sort_invariants.py` and `test_sort_rules_contract.py`.
- **Sort checks (fork-v1.67.1-20):** a scan-order check step with rescan of a
  missed card, pile checklists, neighbouring-spread peek, answer changes after
  the list is made, choice between competing new copies and ordered-section
  swap offers. Live scan's detector sharpness floor is raised so a blank,
  textured table is not captured.
- **Review flow (unreleased):** the sort guide has four steps — scan, review,
  piles and put away. Review asks one question at a time in a stack-ordered
  carousel beside the scan photo and found card, with every question type the
  backend raises answerable there, compact card rows with fix/remove/put back
  actions, and a warning when moving to piles with questions neither answered
  nor explicitly skipped (continue treats them as skipped). Explicit skips are
  stored with the job choices so they survive reload and other devices; a
  skipped swap keeps the current card, skipped which-card/finish/two-copies
  cards are kept aside, and a skipped empty scan is left out. Pile checklist
  and the existing spread ticking remain as the piles and put-away steps; the
  old check-before-put-away step and Your answers screen are removed.

### 17. Same-origin Advanced Holo publisher in fork builds

- **Purpose:** Let the self-hosted fork load approved Advanced Holo effects on
  its own domain when the public publisher does not allowlist that origin.
- **Upstream status:** `fork-only` — changes only the fork's release image build
  and deployment guide; upstream keeps the public publisher as its released
  default. Next: none.
- **Fork source:** `personal/holo-same-origin` (#172).
- **Scope:** `.github/workflows/fork-release.yml`, `docs/FORK_DEPLOYMENT.md`.
- **Intentional behavior:** Fork frontend images pass an empty
  `VITE_HOLO_EFFECTS_API_BASE_URL`, so the bundle requests `/api/holo/...` on
  the app's own origin. The deployment proxies that prefix to the public
  publisher with the publisher `Host` and no browser `Origin` header. Effect
  selection, fingerprint verification, manifests, assets and rendering remain
  upstream behaviour.
- **Upstream overlap:** Upstream defines the build argument and supports an
  explicitly empty value for same-origin proxies; the fork selects it for its
  released images and documents the production route.
- **Evidence:** Workflow YAML validation and the release dry-run build; the
  deployed route and browser effect are recorded in the project notes (*not
  verified in this registry*).

### 19. Shift-click range selection

- **Purpose:** Select a run of cards in bulk removal, set/card selection, search,
  wishlist, product linking and scan review with an anchor and Shift-click, over
  the current filtered and sorted list rather than the rendered DOM.
- **Upstream status:** `upstream-candidate` — generic list-selection UX with no
  personal-only policy; not yet submitted upstream.
- **Next:** propose the pure range helpers and surface wiring as an upstream PR.
- **Fork source:** `personal/range-select`.
- **Scope:** `utils/rangeSelection.js` (`itemsBetween`, `isRangeEvent`,
  `preventShiftTextSelection`), `hooks/useRangeSelection.js`, `useBulkRemoval.js`,
  `utils/scanGroups.js` (re-uses `itemsBetween` while keeping review drag), `CardListPicker.jsx`, and
  `CardListGallery.jsx`, `Collection.jsx`, `SetDetail.jsx`, `CardSearch.jsx`,
  `Wishlist.jsx`, `Products.jsx`.
- **Intentional behavior:** A plain click toggles a card and sets the anchor;
  Shift-click gives the inclusive run between anchor and clicked card the
  clicked card's new state and moves the anchor there, from the filtered+sorted
  item array. Blocked cards are skipped; a missing anchor is a plain toggle.
  The anchor is ignored after filter/sort/source/page change and cleared when
  leaving select mode, and survives refetches and loading more cards. A bulk
  removal range that would exceed 500 is rejected with the existing limit
  error; Products fills partially up to 200 and shows the limit notice.
  Shift+mousedown suppresses text selection on those surfaces only while
  selecting.
- **Upstream overlap:** none.
- **Evidence:** `frontend/src/utils/rangeSelection.test.js`,
  `frontend/tests/visual/range-selection.spec.js`, and the existing
  `scripts/check-scan-groups.mjs` range checks.

### 20. Binder picker bulk add in one request

- **Purpose:** Add a whole binder-picker selection in one request instead of one
  request per card, so selections over 60 cards no longer hit the 60/minute
  default limiter.
- **Upstream status:** `fork-only` — builds on the fork's bulk card-list actions
  and picker; no upstream submission is planned. Next: none.
- **Fork source:** `personal/binder-bulk-add`.
- **Scope:** `api/binders.py` (`bulk_add_binder_entries` and the shared
  collection capacity helper), `schemas.py`, `api/client.js`,
  `utils/binderBulkAdd.js`, `utils/cardListPicker.js`, `CardListPicker.jsx`,
  `BinderDetail.jsx`, `DeckEditor.jsx`; the single-card routes keep their
  existing behaviour.
- **Intentional behavior:** Collection binders keep the per-item increment rule
  and planned binders keep the set-quantity rule, with failures reported per
  index while valid items commit in one transaction. The picker splits
  selections into 500-item chunks, keeps failed cards selected, and reports the
  first failure reason. Adding cards is its own mode: it hides the binder list
  and removal selection, offers Select all over every filtered match (up to
  500), and keeps picks across filter changes. Decks keep their cards visible
  and get no Select all. The limiter is unchanged; single-card requests still
  count against it.
- **Upstream overlap:** Upstream has single-card binder add routes; this route
  and the add-mode picker are the fork's batch form of them.
- **Evidence:** `backend/tests/test_binder_bulk_add.py`,
  `test_binder_bulk_add_postgres.py` (opt-in), `frontend/src/utils/binderBulkAdd.test.js`,
  `frontend/src/utils/cardListPicker.test.js`,
  `frontend/tests/visual/binder-layout.spec.js`,
  `frontend/tests/visual/card-pages.spec.js`.

## Small behaviour deltas

Real fork differences that are too small to carry a full entry. Each still has
a status; promote one to a full entry if it grows beyond a fix.

| Delta | Where | Status | Next | Why it exists |
| --- | --- | --- | --- | --- |
| Species-duplicate photo refresh | `frontend/src/utils/queryInvalidation.js` | `fork-only` | none | Own-photo changes also invalidate the `species-duplicates` query |
| Unpriced cards do not trigger price alerts | `services/sync_service.py` (`check_wishlist_alerts`) | `upstream-candidate` | Propose upstream; retire when merged | The shared valuation reports a card without a price as 0, which satisfied every "below" alert. `test_push` covers it. Fork source: `personal/unpriced-alerts`, #104 |
| New physical sets announced to Telegram once per sync | `services/telegram.py` (`send_new_sets_notification`), `services/sync_service.py` (`_notify_new_sets`) | `fork-only` | none | Upstream #502 (bot tokens out of logs and settings, `v1.66.5`) does not add it: both functions exist only in the fork (checked against `v1.67.1`). Announces newly discovered physical sets after catalogue sync, excluding the initial empty-catalogue sync and digital sets. Recipients come from complete per-user bot configurations, falling back to the global target; a notification failure does not fail the sync |
| Standard own photo badge in list rows | `components/CollectionCardImage.jsx` (`OwnPhotoOverlayBadge`), `components/CardListItem.jsx` | `upstream-candidate` | Propose upstream; retire when merged | List rows marked an own photo with a camera emoji in the text; they now show a compact version of the standard badge on the thumbnail. `custom-card-photo.spec.js` covers it. Fork source: `personal/own-photo-badge`, #133 |
| Owned cards can be let into Auto-approved on request | `utils/scanGroups.js` (`includeOwned`, `extraOwnedIds`), `pages/ScanQueue.jsx` (review switch, "Allow extra copy" / "Hold back" buttons, Own×N badge) | `upstream-candidate` | Propose upstream with the review groups; retire when merged | Review always held a card already in the collection out of Auto-approved, so scanning duplicates meant opening each card. A switch for this scan (off by default, resets per scan) and a per-card "Allow extra copy" (undone with "Hold back") let agreed owned cards join Auto-approved with an Own×N badge; Set aside and "Not this one" still win. `check-scan-groups.mjs` and `scan-review-groups.spec.js` cover it. Fork source: `personal/scan-owned-copies`, `personal/scan-review-simplify` |
| Matching switches on public binders | `frontend/src/pages/Binders.jsx` (`CardSwitch`) | `fork-only` | Retire with the wanted cards feature | Show wanted cards was a checkbox beside the Share publicly switch; both now use one switch. `card-pages.spec.js` covers it. Fork source: `personal/wanted-cards-switch`, #132 |
| A custom card in a binder can be deleted | `api/cards.py` (`delete_custom_card`) | `upstream-candidate` | Propose upstream; retire when merged | Binder entries point at collection rows, so PostgreSQL refused the delete while they were removed last. They now go first, and a failure no longer returns the database error. `test_custom_card_ownership` covers it. Fork source: `personal/custom-card-delete`, #112 |
| Artwork TCGdex leaves out of its card list | `services/artwork_backfill.py` (`_recover_brief_images`), `services/pokemon_api.py` (`verify_tcgdex_artwork_pair`) | `upstream-candidate` | Propose upstream; retire when merged | Some cards have artwork on TCGdex's asset host but no image address in its card list, so the upstream sweep (#515) skipped them and they kept showing the owner's photo. The sweep now looks up to 10 such cards per set and stores the pair only when both sizes answer as images. `test_artwork_backfill` covers it. Fork source: `personal/artwork-missing-brief-images` |
| Catalogue image browser cache | `api/images.py` (`get_card_image`) | `fork-only` | none | Catalogue artwork is sent with `public, max-age=3600, s-maxage=60, must-revalidate` where upstream uses `max-age=0`; the cache key embeds a hash of the source URL, so a changed URL busts the entry, while an in-place blob refill can stay stale in a browser for up to an hour. Custom artwork stays `private, no-store` |
| Trades wait for the exchange rate and use the chosen price type | `frontend/src/pages/Trades.jsx` | `upstream-candidate` | Propose upstream; retire when merged | Edit and Save stay disabled until the rate loads, because a draft opened without one saved its cash as 0. Card values follow the price type chosen in Settings. `card-pages.spec.js` covers both. Fork source: `personal/trade-values`, #105 |
| Explicit module extension for the holo profile import | `frontend/src/utils/printingDetails.js` | `upstream-candidate` | Send with the next upstream fix touching this file; retire when merged | Upstream imports `./holoProfileInputs` without `.js`, which Vite resolves but plain Node cannot; the fork's `check-scan-defaults.mjs` loads this module under Node, so the one-line `.js` suffix keeps `npm test` passing |
| A dismissed custom-card match stays dismissed | `services/sync_service.py` (`check_custom_card_matches`) | `upstream-candidate` | Propose upstream; retire when merged | Each sync offered and announced the same catalogue card again. A different card, found after the number is corrected, is still offered. `test_custom_card_number_variants` covers it. Fork source: `personal/dismissed-card-matches`, #113 |
| TCGdex vintage-JP name override | `services/card_upsert.py` (`KNOWN_NAME_OVERRIDES`) | `fork-only` | none | Preserves one explicit correction (`VS1-041_ja`) during upsert instead of restoring the source's incorrect name |
| Simultaneous collection adds keep every copy | `api/collection.py` (`_upsert_collection_item`, `import_collection_csv`) | `upstream-candidate` | Propose upstream; retire when merged | Adds take the user's allocation lock before reading the quantity; CSV import runs in a worker thread so waiting for that lock cannot stall the server. `test_collection_add_postgres` (opt-in) covers both. Fork source: `personal/collection-add-lock`, #106 |
| Stricter collection input, visible migration errors, shared scan jobs and Asian PDF text | `schemas.py`, `database.py`, `services/scan_storage.py` (`append_scan_items`), `api/export.py` | `upstream-candidate` | Propose upstream; retire when merged | Unknown conditions, null quantities and non-finite trade amounts answer 422. Failed startup migrations are logged; startup still continues. Two devices adding to one scan job no longer collide. The PDF export uses Asian fonts supplied by the viewer, and an embedded DejaVu font (installed by the backend image) for other letters outside Windows-1252 such as Ł, ő and č. `test_scan_append_postgres` (opt-in) covers the scan jobs. Fork source: `personal/server-input-and-startup`, #129 |
| Readable errors, local dates and exact amounts in forms | `frontend/src/utils/apiErrorText.js`, `localDate.js`, `moneyInput.js` and the pages using them | `upstream-candidate` | Propose upstream; retire when merged | A validation error is a list, which could crash the page showing it; it is now turned into text. Scan expiry and wishlist notification dates read server time as UTC. Saving a form without changing an amount keeps the stored value instead of rounding it through the shown currency. Fork source: `personal/ui-error-date-money`, #128 |
| An admin password reset is temporary | `api/auth.py` (`update_user`), `pages/Settings.jsx` | `upstream-candidate` | Propose upstream; retire when merged | The user must choose a new password after an administrator sets one, unless the administrator turns that off. `test_auth_session_revocation` covers it. Fork source: `personal/admin-reset-password-change`, #126 |
| Price history per market | `services/price_history_sources.py`, `models.py` (`PriceHistoryQuote`), `services/sync_service.py` (`record_price_history_batch`), `api/cards.py` (`get_price_history`), `utils/priceHistory.js`, `card-system/PriceHistoryChart.jsx` | `upstream-candidate` | Propose upstream when wanted; retire when merged, converting recorded quotes if the layout differs | History kept only Cardmarket prices, so a card priced only by TCGplayer had an empty chart. Syncs also record TCGplayer per finish, and the chart draws one line per market. A market is one entry in a source list on each side. The quotes table has no foreign key to `cards`, so older backups still restore. `test_price_history_sources`, `priceHistory.test.js` and `price-history.spec.js` cover it. Fork source: `personal/price-history-sources` |
| Price filters use the shown currency | `utils/currencyFormatting.js` (`eurPriceInRange`), `pages/Collection.jsx`, `pages/Wishlist.jsx`, `utils/wishlistEntries.js` | `upstream-candidate` | Propose upstream; retire when merged | The typed minimum and maximum were compared with stored EUR prices. Without an exchange rate the range hides nothing. `currencyFormatting.test.js` and `wishlistEntries.test.js` cover it. Fork source: `personal/price-filter-currency`, #123 |
| Server errors keep their detail in the log | `api/cards.py`, `api/sets.py`, `api/recognize.py`, `api/backup.py` | `upstream-candidate` | Propose upstream; retire when merged | Unexpected failures return a general message; the detail is logged. `test_server_error_text` covers search and restore. Fork source: `personal/generic-server-errors`, #125 |
| An unfinished upgrade is reported and not recorded | `database.py` (`failed_migrations`), `main.py`, `api/settings.py` (`get_upgrade_status`), `pages/Settings.jsx` | `upstream-candidate` | Propose upstream; retire when merged | When a startup database change fails, the new app version is not recorded, one error sums it up and administrators see a warning in Settings. The app still starts and tries again at the next start. PostgreSQL only. `test_unfinished_upgrade` (partly opt-in) and `backup-settings.spec.js` cover it. Fork source: `personal/unfinished-upgrade-warning`, #131 |
| Stored and per-item errors keep their detail in the log | `api/collection.py` (`bulk_add_to_collection`), `services/scan_queue.py`, `services/sync_service.py`, `services/scheduler.py`, `services/cv_catalog.py` | `upstream-candidate` | Propose upstream; retire when merged | Bulk add, scan items and sync history showed raw exception text. They now show a general message and the detail is logged. Sync history written earlier keeps its text. `test_server_error_text` and `test_scan_queue` cover it. Fork source: `personal/hide-stored-error-text`, #130 |
| Scanner reads refusals and set codes correctly | `api/recognize.py` (`_picked_label`, number-first search) | `upstream-candidate` | Propose upstream; retire when merged | An answer such as "0, none is a match" was read as candidate A, and a read set code never matched sets whose card rows hold the plain TCGdex id. `test_recognize` covers both. Fork source: `personal/scanner-answer-and-set-code`, #124 |
| Trade suggestions count every copy of a card | `api/social.py` (`compare_users`) | `upstream-candidate` | Propose upstream; retire when merged | A card held in several conditions or finishes spans several rows, and only one was checked for spares. `test_public_wishlists_decks` covers it. Fork source: `personal/trade-suggestion-copies`, #122 |
| Planned lists keep finishes apart | `api/binders.py` (`_planned_available_quantities`, `apply_binder_print_optimization`, `remove_card_from_binder`), `services/planned_finishes.py` | `upstream-candidate` | Propose upstream; retire when merged | Adding missing cards to the wishlist counted any owned finish, print optimisation could merge entries wanting different finishes, and removing by card could take the wrong one (now a 409 when it is ambiguous). `test_planned_finishes` covers all three. Fork source: `personal/planned-finish-matching`, #121 |
| CSV imports can be retried and do not stall the server | `api/collection.py`, `api/binders.py` (`import_binder_csv`), `services/idempotency.py`, `frontend/src/api/csvImport.js` | `upstream-candidate` | Propose upstream; retire when merged | The browser gave up after 30 seconds while the server finished, so choosing the file again doubled quantities. It now waits five minutes and reuses an `Idempotency-Key` until it gets a definite answer. Binder imports run in a worker thread like collection imports. `test_idempotency`, `test_collection_add_postgres` (opt-in) and `csvImport.test.js` cover it. Fork source: `personal/csv-import-retry`, #120 |
| Image-cache size must not fail a clear | `api/backup.py` (`_image_cache_byte_size`) | `fork-only` | none | Dialect-aware, best-effort sizing (PostgreSQL `octet_length`, SQLite `length`). Clearing also removes the legacy image-cache directory and returns both `deleted` and `deleted_count`, plus `bytes_freed` when known; the browser cache policy is the *Catalogue image browser cache* delta; artwork recovery itself is upstream's (#515) |
| Card Search pages stay consistent and the series filter works | `api/cards.py` (`search_cards`), `frontend/src/pages/CardSearch.jsx` | `upstream-candidate` | Propose upstream; retire when merged | Equal names, numbers or prices had no fixed order, so a card could repeat or go missing between pages. Ties now follow the card id, cards without a value come last, and `page` and `page_size` must be at least 1. The series filter was never sent to the server. `test_rarities` covers it. Fork source: `personal/card-search-paging`, #114 |
| Local state kept out of the fork's image build context | `.dockerignore` | `fork-only` | none | Upstream adopted `backend/data/auth` (#490, in `v1.66.3`). The fork additionally excludes `instances`, `test-images`, `reports`, `research_notes` and `frontend/.pw-browsers`, which are fork layout, so secrets, instance state, test images and research notes never reach a build context |
| Migrating a custom card keeps its history and prices | `api/cards.py` (`migrate_custom_card`) | `upstream-candidate` | Propose upstream; retire when merged | Product, sale, trade and scan records follow the card instead of losing their link, and an update without a price keeps the last known one. `test_custom_card_migration_artwork` covers it. Fork source: `personal/custom-card-migration`, #107 |
| Card Search sorts by release date | `api/cards.py` (`search_cards`), `frontend/src/pages/CardSearch.jsx` | `upstream-in-review` | Retire when upstream #538 merges | Uses the release date of the card's set in the card's language, newest first by default; undated sets come last and cards within a set stay in number order. `test_card_rule_text_search` and `advanced-search.spec.js` cover it |
| New purchases and periods use the local day | `frontend/src/utils/localDate.js` and its uses | `upstream-candidate` | Propose upstream; retire when merged | Default dates came from UTC, which is still yesterday during a morning in Australia or Asia. `localDate.test.js` covers it. Fork source: `personal/local-dates`, #115 |
| One rarity order and exact rarity filter | `services/rarities.py`, `api/cards.py` (`/cards/rarities`, `search_cards`), `services/public_profile.py`, `CardBase.rarity_rank` | `upstream-in-review` | Retire when upstream #538 merges | Card Search matches a whole rarity under any of its catalogue names (English, German, some French) and lists the rarities present in the chosen language. Rarity sorts run from common to rare with missing and unknown names last; statistics and the Illustration Rare achievement use the same names. Add newly released rarities to `RARITY_ORDER`. `test_rarities` covers it |
| Restore does not block itself and accepts large backups | `api/backup.py` (`restore_backup`), `frontend/nginx.conf`, `frontend/src/api/client.js` | `upstream-candidate` | Propose upstream; retire when merged | The request's own open transaction locked `users`, so a restore waited until its two-minute limit. It now ends that transaction and runs `psql` in a worker thread. The proxy takes restore files up to 2 GB (was 100 MB), and the browser waits 30 minutes instead of 30 seconds for backup and restore. `test_backup_postgres` (opt-in), `nginx-config.test.mjs` and `backupTimeout.test.js` cover it. Fork source: `personal/backup-restore`, #108 |
| Exports cannot be restored | `api/backup.py` (`EXPORT_MARKER`), `frontend/src/pages/Settings.jsx` | `upstream-candidate` | Propose upstream; retire when merged | A download of selected groups is an export: Settings says so, the file is named `export`, and restore refuses it before running `psql`. Exports made before the marker still reach `psql`; a dependency failure then explains the difference. `test_backup` and `backup-settings.spec.js` cover it. Fork source: `personal/backup-restore`, #108 |
| Downloaded backups are not kept on the server | `api/backup.py` (`_TemporaryFileResponse`) | `upstream-candidate` | Propose upstream; retire when merged | A download holds password hashes and keys. It is written to an owner-only file and deleted once sent, or when the dump or transfer fails; the database error goes to the log only. Automatic pre-upgrade backups are still kept. `test_backup` covers it. Fork source: `personal/backup-file-cleanup`, #118 |
| Public shared decks open again | `api/public.py` (`_public_deck_payload`) | `upstream-in-review` | Retire when upstream #534 merges | `v1.67.1` calls `_deck_response` without `db`, so opening a publicly shared deck fails. The fork passes it; `test_public_wishlists_decks` covers it |
| Card grid keeps a scroll made while it loads | `frontend/src/components/WindowedCardGrid.jsx` | `upstream-in-review` | Retire when upstream #542 merges | A grid in a scrolling container first attaches to the page window, then moves to the container and wrote the old offset over any scroll made in between. It now reads the container's own position when it attaches. `check-windowed-grid.mjs` covers it |
| Money inputs must be finite and not negative | `schemas.py` (`MoneyInput`), `services/validation_errors.py`, `main.py` | `upstream-candidate` | Propose upstream; retire when merged | Covers collection purchase prices, wishlist alert limits and manual card values. A rejected NaN or Infinity now returns 422 instead of failing with 500. `test_money_inputs` covers it. Amounts stored before the check are cleared at start-up, because one NaN breaks every total; `test_money_repair_postgres` (opt-in) covers that. Fork source: `personal/money-validation`, #109 |
| Dialogs keep focus in a field reached as they open | `frontend/src/components/ui/dialogBehavior.js`, `frontend/src/components/ui/Modal.jsx` | `upstream-in-review` | Retire when upstream #543 merges | In development, StrictMode replays the opening effect and the replayed cleanup's focus restore took focus from the open dialog. Opening now cancels it. Production builds do not replay effects. `advanced-search.spec.js` and `release-notes.spec.js` cover it |

## Auth integration exceptions

See [FORK_WORKFLOW.md](FORK_WORKFLOW.md) for the rule that authentication and
OIDC are upstream-owned. The registry records only the integration exceptions
that remain:

- **Account deletion cleans up binder locations.** `backend/api/auth.py`
  `delete_user` purges `BinderPlacement` and `BinderWish` rows under
  `lock_user_card_allocations`, because erasing an account must not leave the
  fork's binder pockets pointing at a deleted collection. This is active binder
  integrity (entry 2), not authentication work. Status: `fork-only`.
- **A password change ends other sessions.** `users.session_version` rises with
  every password change and session tokens carry it (`sv`), so older tokens stop
  working; the session that made the change receives a new one. Covered by
  `test_auth_session_revocation` and `sessionToken.test.js`. Status:
  `upstream-candidate`. Next: propose upstream; retire when merged. Fork
  source: `personal/session-revocation`, #110.
- **New passwords and roles are checked by the server.** New passwords need 8
  characters and at most 72 bytes; existing ones keep working. Only `admin` and
  `trainer` are stored as roles. Until a required password change is done, the
  server refuses every other route with `password_change_required`, and the
  offline queue waits instead of failing its items. Covered by
  `test_auth_password_rules`, `classify.test.js` and `offline-auth.spec.js`.
  Fork source: `personal/password-rules`, #117. Status:
  `upstream-candidate`. Next: propose upstream; retire when merged.
- **Deployment configuration passes auth through.** `docker-compose.yml`,
  `.env` examples, `scripts/instance.sh`, `backend/Dockerfile` and the
  `FORK_*.md` documents keep the fork's instance layout, install
  `backend/requirements-fork.txt` for non-auth personal features, and pass
  upstream `AUTH_MODE`/`OIDC_*` variables unchanged (entry 9). Status:
  `fork-only`.
- **Unrelated settings panels are not part of the auth surface.** The artwork,
  binder and scanner panels are entries 2 and 7 (artwork recovery is upstream's, #515); their upstream intent is
  recorded there, not here.

## Retired: behaviour upstream now owns

These rows are historical adoption records. They stay so a `sync/*` branch can
tell an upstream implementation from an old fork copy; the active-entry rule
that an entry must still change behaviour does not apply to them.

| Behaviour | Was fork work | Now | What the fork still carries |
| --- | --- | --- | --- |
| Native auth and OIDC sign-in, account linking, prompt-only re-auth, throttling, metadata caching | `2f3c2b86`, `e09e08da`, #36 | Upstream #471 (`187e8f3`, in `v1.62.0`) | Only the auth integration exceptions above. Every OIDC source, test and doc path is byte-identical to upstream |
| Artist directory, artist checklist and ownership filters | #7 (`f3f47b1`) | Upstream #472 (`d9d2ffea`), released in `v1.59.0` | Identical `Artists.jsx`, `ArtistChecklist.jsx`, `artist_gallery.py`; fork keeps `test_artist_index.py` and `test_artist_checklist.py` coverage |
| Collection grouped by Pokémon species, species duplicates in Analytics | #13 (`fd82813`) | Upstream #473 (`9e815212`), released in `v1.60.0` | Identical `species.js`; `test_collection_species_view.py` is now byte-identical too (upstream #527) |
| PWA install, offline scan queue, Sync center, windowed grids | — (arrived with upstream) | Upstream 1.58.4 | Destination persistence in queued scan submission (entry 1) |
| TCGplayer price fallback | — (arrived with upstream) | Upstream 1.58.4 | The last-resort Suruga-ya/manual chain and provenance labels (entry 5) |
| Finish options follow the catalogue (entry 8) | #27 (`3b808b8`), #33 (`cb41e25`) | Upstream #506, integrated by #527 (`9c215764`), released in `v1.66.3` | Byte-identical `cardVariants.js` and `useScanCatalogue.js`; no fork difference |
| Mobile viewport directive (`interactive-widget=resizes-content`) | `frontend/index.html` | Upstream #512, integrated by #527, released in `v1.66.3` | Byte-identical `index.html` |
| Global text wrapping (`overflow-wrap` only) | `09bb02a1` | Upstream #513, integrated by #527, released in `v1.66.3` | Nothing; the fork's later CSS additions are unrelated |
| Automatic offline-download wake guard | `AutomaticCollectionProvider.jsx` | Upstream #509, integrated by #527, released in `v1.66.3` (`shouldWake`) | Byte-identical `AutomaticCollectionProvider.jsx` |
| Kana-preserving text normalization | `a01aeda6` | Upstream #510, integrated by #527, released in `v1.66.3` | Byte-identical `text_search.py` |
| Card-picker "show unavailable" toggle | `CardListPicker.jsx`, `cardListPicker.js` | Upstream #511, integrated by #527, released in `v1.66.3` | Byte-identical files; upstream keeps physical copies listed when they have no free quantity |
| Windowed grid inside a dialog keeps its scroll position | #63 | Upstream #514, integrated by #527, released in `v1.66.3` | Only the *Card grid keeps a scroll made while it loads* small delta |
| Full-sync cadence derived from `sync_log` (small delta) | `backend/services/scheduler.py` | Upstream #508, released in `v1.66.13` | Nothing; the scheduler differences that remain are the Suruga-ya and CollectorVision jobs (entries 5, 11) |
| Catalogue artwork recovery sweep, warming on add/bulk-add/import, progressive underlay (entry 4) | #44 (`e825330`), #47 (`bd3588d`) | Upstream #515, released in `v1.66.11` | Only a longer browser cache for catalogue images (small delta *Catalogue image browser cache*) |
| Collection list-membership filter and unfiled entry (entry 13) | #72 (`8812fdb`) | Upstream #493, released in `v1.66.14` | Byte-identical `GET /unfiled-summary` in `api/collection.py`, `Binders.jsx` and `test_collection_unfiled_summary.py`; `Collection.jsx` and `client.js` differ only for other fork entries |
| Batch-scan destination selection, the scan card-list picker and quick add from the comparison | `personal/scan-binder-destination` (`b3320ef`, `72d5824`) | Upstream #505, released in `v1.66.17` | Byte-identical `binder_allocations.py`, `scanUpload.js` and `scanAllocationNotice.js`; the remainder is the reduced entry 1 |
| Per-user custom images for catalogue cards | — (arrived with upstream) | Upstream #504, released in `v1.66.16` | Nothing separate |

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
