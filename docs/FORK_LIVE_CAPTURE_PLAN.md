# Live scan: moving the capture lab into the app

Status: phases 1-4 built on Dev (2026-12-04), plus the set-aside alert (2026-12-04); phase 3's precision gate not yet met, phases 2-4 not yet tried on a phone, set-aside not yet tried on a phone. Built on `personal/*` first, but meant
for upstream eventually, so keep it upstreamable. This replaces the 2026-11-28
version of this plan (see git history); "Changed from the 2026-11-28 plan" below
says what moved and why.

Live scan is a new way to scan **beside** the existing scanner, not a
replacement. The lab (`/capture-lab`, `CAPTURE_LAB_ENABLED`) was the place for
measurement and experiments until it was removed on 2026-12-04.

## Decided (2026-12-03, by the collector)

| Question | Decision |
|---|---|
| Relation to the existing scanner | New mode beside it; photo upload and guided webcam stay |
| Auto-approved cards (both recognisers agree) | Held in an Auto-approved group, added with one "Add all" tap. Never added silently |
| A card already taken this sitting (tray or scan queue) | Automatic capture holds back ("Already got this one"); Next card overrides once. Was "the last 3"; widened 2026-12-03 |
| Session length | One sitting; not resumable across days |
| Set hint at session start | Optional question |
| CollectorVision packaging | In-process in the main backend image, trimmed, loaded on first use, with a build option to leave it out. No separate container |
| Destination | Eventually upstream |
| Tray thumbnails | CollectorVision's straightened, upright crop, no "CV" label; the full upload one tap away |

## Shape

### 1. Starting a session

"Live scan" opens one short setup sheet. Every answer is optional and
remembered from last time, so Start is one tap when nothing has changed:

- **File into:** collection only, or also a Card List or binder (`ScanJob.binder_id`
  already exists), with "+ new list" inline.
- **Finish** and **condition:** a common value, or mixed. These seed the review
  page's existing scan defaults (`utils/scanDefaults.js`).
- **Language:** decides which catalogue both recognisers check against; see
  "Japanese cards".
- **Set hint (optional):** e.g. "all from Base Set". Matching within one set is
  much more accurate (base-set experience: exact name and number beats image
  similarity).

A chip in the capture overlay changes finish or condition mid-session ("now the
reverse holo pile"); later captures carry the new value. Scan defaults already
carry a revision for exactly this.

### 2. Captures reach a scan batch

Phase 1 keeps the tray and its explicit submission. Later, the session creates
its `ScanJob` (with destination) at Start and appends each capture as it is
staged, so recognition runs during the session and is mostly done when the
collector stops. Each item carries CollectorVision's live answer (printing,
score, how many answers agreed) and the session's finish and condition.

### 3. Agreement and the Auto-approved group

An item is auto-approved only when all of these hold:

- CollectorVision accepted it (the lab's identity-v2 rule);
- the existing scanner's top match is the **same printing**: same set and
  collector number, not just the same name (Base Set, Base Set (Shadowless) and
  Base Set 2 are separate printings);
- the existing scanner has no close second candidate.

CollectorVision identifies cards by TCGplayer product id; the scanner by TCGdex
card id. They are compared through a normalised set + collector-number mapping;
an item whose mapping is missing or ambiguous is **not** an agreement. Everything
else goes to Needs review; a disagreement shows both answers as candidates.

### 4. Review: the same page, grouped

`ScanQueue` gains groups: **Auto-approved** (thumbnail strip, "Add all N"),
**Needs review**, **Failed**. It already has a per-job destination list, scan
defaults, select mode with bulk condition, finish and printing details plus undo,
and an atomic, idempotent resolve-and-add. New: quick selections (auto-approved,
one set, a range by shift-click or drag on the phone), bulk "move to list", and
bulk add.

### 5. Packaging (measured 2026-12-03)

Backend, against the fork release image (659 MB):

| | Image | Compressed download |
|---|---|---|
| Lab image as built | +326 MB | about +113 MB |
| Trimmed | about +220 MB | about +84 MB |

- OpenCV 136 MB (50 MB compressed). Required by CollectorVision itself.
- sympy and mpmath 84 MB (22 MB). Pulled in by onnxruntime, not used for
  inference: **drop**.
- onnxruntime 42 MB (16 MB).
- Hugging Face hub stack 22 MB (8 MB). Only needed to fetch models at build:
  **fetch in a build stage**, copy only the cache.
- CollectorVision code 10 MB; models and catalogue 12 MB; `libgomp1` and
  `libglib2.0-0` about 6 MB.
- Dependencies, trimmed: 3 direct (collectorvision, onnxruntime,
  opencv-python-headless) and 4 small transitive (protobuf, flatbuffers,
  coloredlogs, humanfriendly); numpy and Pillow are already present.
- With sympy, mpmath and the HF stack uninstalled, identification on a real
  webcam frame returned identical matches and scores (one frame, not a suite).
- Memory: the backend is 139 MB alone and about 410 MB once CollectorVision has
  loaded (+270 MB), only after the first live-scan identification.
- CollectorVision is AGPL-3.0-or-later, which fits this project, but it is
  installed from a pinned git commit, not a published release. Upstream may want
  a release.

Frontend: the detector adds 43 MB to the image (75 → 120 MB). The asyncify
runtime (27 MB) and Cornelius model (4.4 MB) are used. The plain SIMD runtime
(12 MB) and `ort.wasm.min.mjs` are leftovers from the threading experiments:
**drop**. nginx does not gzip `application/wasm`, so a phone downloads about
31 MB on first use; compressed it is about 10 MB, then cached.

When CollectorVision is not installed, Live scan still captures; identity, the
duplicate hold and the Auto-approved group are simply absent.

## Japanese cards

The CollectorVision catalogue (`milo1--tcgplayer--pokemon`, version 75: 27,510
printings, 215 sets) is **English only**: every record is TCGplayer category 3,
and no set is Japanese. In a Japanese session, live capture (detector, ring, hold,
card-motion advance) works unchanged, but CollectorVision cannot name the card, so:

- the duplicate hold and identity-driven advance fall back to card motion and
  Next card;
- nothing is auto-approved; every item goes to Needs review, recognised by the
  existing scanner as today;
- an English CollectorVision answer must never be offered as the Japanese
  printing.

**Update (2026-12-03):** the CollectorVision feed also publishes
`tcgplayer/pokemon-japan` (version 35, 27,911 printings, 443 sets, TCGplayer
category 85), including the vintage sets: Expansion Pack (the Japanese base
set), Leaders' Stadium, Gym Challenge, the Neo-era packs. The language answer
should therefore pick the catalogue (English, Japanese, or both for mixed)
instead of turning identity off. Records carry English names, so matching to
the app's Japanese printings goes by set and collector number, never by a
translated name.

**Languages follow the sync setting.** The feed has only these two Pokémon
catalogues (TCGplayer sells English and Japanese only). The catalogues loaded
and updated should follow `tcgdex_sync_languages` (Dev: `en,ja`): `en` loads
`pokemon`, `ja` loads `pokemon-japan`. A synced language with no catalogue
(e.g. `de`, `fr`) gets no live naming at first. European printings usually
share the English artwork, set and number, so the English catalogue mapped to
the same set and number in that language may work; that is untested, and Asian
languages other than Japanese are unknown.

## CollectorVision catalogue updates (built 2026-12-03 on `personal/capture-lab`)

Today the catalogue is downloaded once, at image build, pinned to version 75;
at runtime it is read offline. The feed
(`hanclinto.github.io/CollectorVisionCatalog/catalog-v2/catalog-feed-v2.json`)
is refreshed daily and was at version 79 for Pokémon on 2026-12-03. The library
already updates a cached snapshot from that feed by small verified deltas
(`catalog_v2_downloader`: base snapshot plus an update chain, SHA-256 per asset,
old snapshots pruned).

- **Cache on a volume.** `COLLECTORVISION_CACHE` moves to a per-instance
  directory (`instances/<name>/collectorvision`), seeded from the copy baked
  into the image on first start, so a new instance works offline at once.
- **A daily scheduled job** beside the price and artwork jobs (APScheduler,
  `services/scheduler.py`, `max_instances=1`, coalesced): for each catalogue in
  use (Pokémon, and Pokémon Japan once Japanese is enabled) load online into the
  cache, which fetches only the deltas; resolve the embedder weights the new
  snapshot names. Only when that fully succeeds does `cv_crop` swap to the new
  engine (the old one serves until then). Any failure keeps the current
  version. Each run is recorded like the other syncs, with the version.
- Outbound requests go to GitHub Pages (feed, catalogue) and Hugging Face
  (model weights); no user data is sent.
- To check when built: memory with both catalogues loaded (the embedder may be
  shared, so the Japanese one may cost only its embeddings, about 6 MB).

**As built** (`services/cv_catalog.py`, `cv_crop.refresh_catalogues`,
`scheduler.run_cv_catalog_update_job`):

- The image seeds `/opt/collectorvision-seed` with English v75 and Japanese
  v35; `COLLECTORVISION_CACHE=/app/data/collectorvision`. Dev mounts
  `instances/dev/collectorvision` there through its local compose override.
  The shared `docker-compose.yml` is unchanged: Podman refuses a missing
  bind-mount directory, so the volume joins it with phase 5 packaging, together
  with an `instances/<name>/collectorvision` line in the setup docs.
- The engine loads one catalogue per synced language (English only when no
  synced language has one, for proposals), searches all of them, and tags each
  match with its language. `/identify?lang=en|ja` limits the search to one.
- `/api/capture-lab/status` reports `identity_languages` and, once loaded,
  `catalogues` (game → version). Live scan names cards only in those languages.
- The job runs 10 minutes after start, then every `CV_CATALOG_UPDATE_HOURS`
  (24), logged in `sync_log` as `cv_catalog` ("pokemon 75→79; …").

## Already own it (built 2026-12-03 on `personal/capture-lab`)

Optional, chosen on the setup sheet: tell me while scanning when I already own
the card, so it can go on a different physical pile, and keep those cards apart
in review so I can choose not to add them.

**What counts as owned** (each level can be switched on separately):

| Level | Test | Example label |
|---|---|---|
| Exact printing | same app card (set and number), any finish or condition | "Own this ×2" |
| Same card, other printing | same `playable_fingerprint` (same card text), another set | "Own a reprint · Base Set 2" |
| Same Pokémon | shares a species in `dex_ids` | "Own 5 Pikachu cards" |

**Where**: anywhere in the collection, or only in chosen lists or binders.

**While scanning** (needs a CollectorVision answer): the server already gets
every live answer; it maps the answer to the app's card (set and collector
number, then name) and checks ownership in the same request. An answer that
maps to no card, or to more than one, raises nothing: a false "you own this" is
worse than silence. The capture still happens (unlike "Already got this one",
which holds back a repeat from this session). When the captured card is named
as owned, up to about 2 s after the capture, the ring flashes violet (green is
captured, gold is already-got-this-one) with its own chime, and a label says
what is owned. The exact printing gets the strong cue; looser levels a softer
one. The tray thumbnail keeps a small badge.

**In review** (any language, no CollectorVision needed): ownership is checked
from the scanner's own match. An **Already own** group, each card labelled with
its level, sits beside New, Needs review and Failed, with **Skip all** and
**Add all**. "Add all" elsewhere never adds owned cards unless chosen.

**As built:**

- `POST /api/capture-lab/owned` (`services/owned_cards.py`, lab gate and login):
  `{match, levels, scope, binder_ids}` → `{card, level, exact, reprint,
  species}`. The match maps to a card by normalised set code (`SV03` = `sv03`,
  `SWSH07` = `swsh7`, `m1S` = `M1S`), or for English by set name, then by
  collector number, and for English by name; anything but exactly one card is
  `card: null`. "Lists" counts only owned copies filed in the chosen binders or
  decks, never planned entries. Mappings and per-collector indexes are cached
  (an index for 30 s).
- On Dev data (2026-12-03) all 11 recent CollectorVision answers mapped,
  Japanese included; the Crobat that CollectorVision named as its Start Deck
  100 reprint came back as "own another printing · MEGAドリームex 101", the copy
  actually owned.
- Setup sheet: three level checkboxes and a scope (whole collection, or chosen
  binders and decks), remembered in `live-scan-setup-v1`. All off means off.
- Live: when the captured card is named, within 2.5 s of the capture, the page
  asks once (`utils/ownedCue.js`). A hit: a violet glow around the preview and a
  violet pill (strong for the exact printing, softer otherwise), `playOwnedCue`
  (A–C♯–E for the exact printing, two quieter notes otherwise), three short
  vibrations, a violet badge on the tray thumbnail, and an `already-owned`
  diagnostics event for every answer.
- Review: unreviewed scans whose best match is an owned printing form an
  "Already own (N)" group with "Own ×N" labels and **Skip all** (asks first;
  it dismisses them, which deletes their stored photos). Review knows
  ownership per printing only, so the looser levels are live-only for now.
  There is no "Add all" yet for owned cards to be excluded from.

## Set aside (built 2026-12-04 on `personal/capture-lab`)

Optional, chosen on the setup sheet: tell me when a captured card should go on
a set-aside pile, by worth (over an amount, in my display currency) or by chosen
artists. The capture still happens. Built like the own-it cue: a teal pill, its
own chime and a tray badge, and a "Set aside" group in review that sits above
Already own. Details and limits: [LIVE_SCAN.md](LIVE_SCAN.md#set-aside-2026-12-04).

- 2026-12-06: a set-aside card leaves Auto-approved too (Add all never adds
  it), and the rules are kept per user on the server, so scanning on the phone
  and reviewing on the desktop uses the same rules.

- Follow-up: check the pill and the group on a phone; the value uses the highest
  finish because the camera cannot tell holo from reverse.

## Crop follow-ups (2026-12-05)

- Done: sleeved cards. When CollectorVision frames the sleeve rather than the
  card, the margin crop is stretched to card shape. Two rescues, neither of
  which can take a crop away:
  - card_register's shape check gets a second try on the corners mapped back
    to the original photo (Raikou, job 424 photo 23: 0.828 vs 0.727 in the
    crop). Measuring only in the photo lost tilted cards, so the crop stays the
    first test.
  - The edge verdict reads `clear` when the tightened card's own outline is
    clear, even if the sleeve outline is not (Volcanion, job 424 photo 34).
    Letting that outline turn `clear` into `flush` hid 9 complete crops: it is
    off by 1-3% of card width often enough. `X-Crop-Cut-Off` stays on the
    detected quad.
  - Corpus (474 captures, 2026-12-05): 3 crops gained (Raikou, Volcanion, a
    Scyther), none lost.

## Review and agreement changes (2026-12-05)

Details in [LIVE_SCAN.md](LIVE_SCAN.md#cut-off-cards-languages-and-agreement-2026-12-05).
Cut-off photos are flagged in review; the camera's answer and the scanner's
candidates stay in the session's language; a misread regulation mark alone no
longer blocks agreement; a same-number card the set size rules out is no
close second; the camera score counts from 0.70; the camera's card
is marked even when the scanner listed it; Add all fetches photos ahead; camera
answers from sets the app names differently (151, Deck Exclusives, energies)
now map to an app card.

2026-12-06: from a replay of the 468 confirmed scans, the regulation mark only
ranks, printings of the read set size are always candidates, a Pokédex number
read as the collector number is retried, the camera counts from 0.60, and a
camera answer for another printing of the scanner's card can agree; details in
[LIVE_SCAN.md](LIVE_SCAN.md#matching-from-the-corpus-replay-2026-12-06).

Still open:

- The shipping measurement (Gates, below) has not been taken.
- Release requirements 2 and 5 are not yet verified.
- `personal/capture-lab` is not in `fork/main`; accepting it needs a feature
  registry entry (it is upstream-bound).

## Phases

1. Live scan in the app behind a switch, with the setup sheet. Tray and review
   page unchanged. **Usable quickly.**
2. Attach CollectorVision's answer to each item; show an "agrees" badge in
   review; record whether the reviewer kept or changed the agreed printing
   (`confirmed_card_id` already records the ground truth). Measure only.
3. Turn on the Auto-approved group once the numbers support it, e.g. no wrong
   agreement in the next 200 cards.
4. Append captures as they are staged; add the selection helpers and "move to
   list".
5. Trim and package CollectorVision in the main image; give Live scan its own
   switch and routes. (The lab-only extras were removed with the capture lab,
   2026-12-04.)

### Phase 1 as built (2026-12-03, `personal/capture-lab`)

- `GET /api/capture-lab/status` → `{live_scan, identity}`: 404 unless
  `CAPTURE_LAB_ENABLED`, so the scanner offers Live scan only where it works;
  `identity` is whether CollectorVision is importable (models are not loaded).
- The scanner's "Take photos" choice gains **Live scan** → `/scan/live`
  (`pages/LiveScan.jsx`): the setup sheet (`components/LiveScanSetup.jsx`,
  `utils/liveScanSetup.js`), then the capture page in its `variant="live"` mode.
  One capture implementation: `LiveScanCapture.jsx` folds the lab's instruments
  (detector panel, diagnostics, tray list, stored captures) into a closed
  "Developer tools" section, hides the clip, A/B and perf controls, starts the
  camera itself and always captures automatically.
- Finish and condition are written as the review page's scan defaults on Start
  (blank = mixed = removed); language too for English or Japanese. Destination
  and language are remembered under `live-scan-setup-v1`.
- The tray's batch (and a single send) carries the destination as `binder_id`;
  "Review & send" ends the sitting on `/scans/<job>`.
- Japanese sessions run without identity (English-only catalogue), so there is
  no duplicate hold or identity advance; card motion and Next card still work.
- Not yet: the set hint (nothing can use it until matching does), translations
  beyond English, the lab's strings inside the camera section, and the
  `CAPTURE_LAB_ENABLED` dependency (Live scan rides on the lab's routes until
  phase 5).

### Phases 2-4 as built (2026-12-04, `personal/capture-lab`)

- **Agreement (phase 2).** When recognition completes, the server records
  `recognized._agreement` (`services/scan_candidates.agreement_for_item`):
  agrees only when the scanner was confident, its first candidate is the one
  app card CollectorVision's upload answer maps to, that answer scored at least
  0.75 (0.70 since 2026-12-05, 0.60 since 2026-12-06), and no other candidate has the same name and
  number (a reprint).
  Otherwise a reason (`different-card`, `camera-unsure`, `close-second`, …).
  Review shows a green "Both agree" badge. The corpus label keeps the verdict
  and `scan_corpus_eval.py` reports `autoApproved` and `autoApprovedRight`.
  First Dev sitting (job 377): 3 of 4 agreed, all right; the misread Gumshoos
  was `different-card`.
- **Auto-approved (phase 3)**, built ahead of its gate at the collector's
  request (2026-12-04): agreed scans not already owned wait in their own group
  as a strip of card images, with "Not this one" (back to Needs review) and
  "Add all N", one tap, each card added with the scan defaults and its list.
  **Gate met (2026-12-05):** 214 confirmed scans agreed on Dev, all 214
  right. The rules loosened that day have their own, smaller evidence (31
  regulation-mark scans, 17 at a camera score of 0.70-0.75), so keep counting.
- **Review (phase 4)** groups the rest as Already own, Needs review, Still
  recognising, Failed or no match, Done (`utils/scanGroups.js`). Select mode
  adds quick selections (Auto-approved, one set), shift-click ranges, **File
  into** (another list or collection only, per scan; resolve-and-add takes an
  optional `binder_id`) and **Add N selected** (after asking). Drag-to-select
  on a phone is not built.
- **One job per sitting (phase 4).** The first capture sent creates the job;
  later ones are appended (`POST /recognize/jobs/{id}/items`, up to 400 per
  job, then a new job). A capture goes up once it is 6 s old, or at once when
  5 wait, and stays in the tray marked sent (the newest 12). Undo last and
  removing a sent capture take it back (`DELETE …/items/{id}`, archived in the
  corpus as `withdrawn`). Sending pauses while a capture is open in the sheet;
  "Review & send" sends the rest and opens review.
- Still to do from the shape above: the mid-session finish/condition chip and
  the set hint.

### Phase 4 rest and phase 5 as built (2026-12-04, `personal/capture-lab`)

- **Mid-sitting finish and condition.** The header's finish and condition are
  pickers. Each capture records the values in force when it was taken
  (`scan_job_items.capture_defaults`, sent as `capture_defaults` with the
  upload), and review stages that scan with them.
- **Set hint.** Optional on the setup sheet and carried with each capture
  (`capture_defaults.setId`): after recognition the hinted set's candidate moves
  first, or the card with the number the scanner read is looked up in that set
  (`_source: "set"`, "From your set"). Find the card starts from it. Agreement
  with the camera is still required for Auto-approved.
- **Drag-select** in review's select mode, scrolling at the sheet's edge.
- **Own switch and routes.** `LIVE_SCAN_ENABLED` (the old `CAPTURE_LAB_ENABLED`
  still counts); routes under `/api/live-scan`, with `/api/capture-lab` kept for
  cached pages. docker-compose passes the switch to the frontend as
  `DETECTOR_ENABLED`.
- **Packaging.** `backend/Dockerfile` includes CollectorVision behind
  `WITH_LIVE_SCAN` (default true), seeded at build, with sympy, mpmath and the
  Hugging Face client removed afterwards: 908 MB with it, 680 MB without.
  The frontend vendors only the asyncify detector runtime; nginx gzips `.wasm`.
- **Offline.** Nothing is sent while offline and the page says so; back online,
  everything waiting goes up.
- **Translations** stay English-only for these strings: other languages fall
  back to English until translators supply them through Weblate (README,
  CONTRIBUTING).

## Must be true before release (carried over)

1. The page works without cross-origin isolation (it now always does; the
   COOP/COEP experiment is gone).
2. Freshness, containment and presentation identity prevent a late detector
   result from selecting the wrong region.
3. The ordinary authenticated upload and review path owns staged images and
   survives a 401, a 503, navigation, background/resume and camera denial without
   losing work. **Covered (2026-12-04)** by
   `frontend/tests/visual/live-scan-lifecycle.spec.js` and
   `live-scan-camera-denied.spec.js` (fake camera, manual capture).
4. ~~The UI shows what will upload: a padded photograph, not the rectified
   crop.~~ **Changed by the collector (2026-12-03):** the tray shows
   CollectorVision's straightened, upright crop of each capture (the photo,
   blurred, until it arrives), because that is the card they are checking. The
   capture's detail view says "Straightened preview" and has a toggle to show
   the full photo that is uploaded. Recognition still receives the full photo
   (requirement 5).
5. Recognition keeps receiving the documented original.
6. Lab routes and endpoints are absent or disabled in the release configuration,
   including the unscoped capture-tray routes in `dev_capture_lab.py`. **Done
   (2026-12-04):** the lab is removed; Live scan's routes need `LIVE_SCAN_ENABLED`.
7. Offline/outbox behaviour is preserved, or unavailable capture is stated
   plainly. **Done (2026-12-04):** offline, captures stay on the device and the
   page says so; they go up when the browser is back online.

## Gates

- Lifecycle coverage: hold → one stage; move/remove → no stale capture; replace →
  one capture of the new card; background/resume; 401; 503; camera denial.
- Agreement precision measured in phase 2 before phase 3.
- The shipping measurement: hands-on time per correctly reviewed distinct card,
  current flow versus Live scan, 20–30 cards including sleeves, glare, rotation
  and adjacent cards, with refusals and retries counted.

## Changed from the 2026-11-28 plan

- **Fork-only → eventually upstream.**
- **CollectorVision in scope**, in-process and optional, rather than parked.
- **Automatic capture is the experience**, not an opt-in toggle: the lab's phone
  and webcam runs (2026-12-01 to 12-03) are built around it. Manual capture stays.
- **Agreement:** the old plan refused auto-add on recogniser agreement. This plan
  still never adds without the collector: agreement only groups items for one
  "Add all" tap.
- **Repeated printings:** the old plan refused suppression. The duplicate hold
  pauses automatic capture of one of the last 3 cards and says so; it deletes
  nothing, and Next card takes a second copy.

## Refusals (still)

Silently adding cards; deleting or hiding captures because they repeat; a ring
that implies a crop the pipeline never uses; silent fallback to another card or
to the English printing; experimental endpoints or indefinite image retention
enabled to make research convenient.
