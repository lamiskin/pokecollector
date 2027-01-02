# Live scan (reference)

Live scan is the camera capture on `/scan/live`: it captures cards into a tray,
CollectorVision names them, and the results go to review. It is enabled only
when `LIVE_SCAN_ENABLED` is set. Its routes live under `/api/live-scan`.
CollectorVision ships
in `backend/Dockerfile` behind `WITH_LIVE_SCAN`. Witness frames are stored under
`LIVE_SCAN_DIR`; the labelled scan corpus has its own directory
(`SCAN_CORPUS_DIR`).

## Build and deploy

Live scan ships in the normal backend image. `backend/Dockerfile` includes
CollectorVision when `WITH_LIVE_SCAN` is `true` (the default). Enabling,
building, recreating and rolling out Live scan follow
[docs/FORK_DEPLOYMENT.md](FORK_DEPLOYMENT.md) (section "Live scan"). Run every
instance command through `./scripts/instance.sh <dev|prod> …`, never
`podman-compose` directly:

```bash
./scripts/instance.sh dev build backend
./scripts/instance.sh dev up -d
```

A recreated backend gets a new container address; nginx looks `backend` up per
request (`resolver` in `frontend/nginx.conf`, written at start by
`frontend/docker-entrypoint.d/47-configure-backend-resolver.sh`), so the
frontend needs no reload.

## Invariants

- **The padded original is authoritative.** Recognition reads the stored padded
  JPEG. CollectorVision and the phone path produce *proposals* labelled
  "Unverified crop"; nothing auto-displays one as the scan, and no crop is sent
  for recognition.
- **Capture gates are not relaxed here.** Fresh geometry and full-card
  containment are invariants; only the aspect heuristic and detector
  corroboration were dropped. Own-card photo ceiling stays 1400 px / q88.
- **Live-scan-only dependencies stay behind `WITH_LIVE_SCAN`** in
  `backend/Dockerfile`.

## Witness frames

A staged capture keeps only its padded crop. The crop of the intended card and
an equally faithful crop of the card beside it are indistinguishable once
stored, so each staged capture also uploads one downscaled full-frame JPEG: the
witness. `backend/api/live_scan_witness.py` owns the store and
`frontend/src/utils/captureWitness.js` the bounded client ring (60 captures,
1,600 px long edge, JPEG q0.8; an earlier 640 px, q0.7 frame was enough only to
tell a neighbouring card apart).

Stored layout under `LIVE_SCAN_DIR/witnesses/`, one directory per account so
no name can reach another account's file:

| File | Content |
| --- | --- |
| `u{user_id}/{attemptId}-{frameKey}.jpg` | the frame exactly as posted |
| `u{user_id}/{attemptId}-{frameKey}.jpg.json` | `attemptId`, `frameKey`, `kind`, `reason`, `detectorReason`, `capturedAt`, `bytes`, `sha256`, `width`, `height`, `receivedAt`, `user_id`, `username` |

Files written before that scoping sit directly under `witnesses/` and stay
readable by the account their sidecar names (an ownerless record is admin-only).

A witness file is **never replaced**. An upload whose bytes hash to the digest
already recorded for the same `{attemptId}-{frameKey}` is accepted as a no-op;
different bytes for that key answer 409 and change nothing (the whole batch is
checked before the first write, and files are created, not overwritten). Without
that rule a replay could replace both the JPEG and its sidecar, after which the
checksum would verify a frame nobody captured. The payload must also *decode* as
JPEG — a truncated scan or a mislabelled PNG is refused rather than stored,
digested and later served as evidence.

Uploads answer 403 while Debug Mode is off, and 507 once the account's directory
holds `LIVE_SCAN_FRAME_QUOTA_MB` megabytes (2048 by default). Frames are
evidence, so nothing stored is deleted to make room. Old frames stay until you
move or delete them, unless `LIVE_SCAN_FRAME_RETENTION_DAYS` is set: a daily job
then deletes account frames older than that. An account may send 30 uploads a
minute; more answer 429.

A refused automatic attempt whose detector result was unusable (`soft`,
`no-quad`, ...) keeps the detector's own input frame in a separate client ring,
tagged `kind: "rejected"` with the reason the attempt was refused (`reason`)
and the detector's own word for the unusable result (`detectorReason`). Its
identity is `rej-{session}-{seq}`, its client cap is 20, and it is uploaded only
by the Send witnesses action — never automatically.

The witness and the stored crop are drawn from one immutable snapshot of the
decoded frame (`snapshotVideoFrame` in `frontend/src/pages/LiveScanCapture.jsx`;
the retained detector frame *is* the snapshot on the model path). The attempt
record carries `witnessSnapshot: {id, source, width, height, frameTime,
shared: true}`, so a report states which snapshot both images came from instead
of assuming it. A capture whose snapshot cannot be taken is refused: the manual
fallback still stages its crop but keeps no witness and says so.

The attempt id is the only link. It is written to the geometry sidecar as the
optional `attemptId` field (see below), so a stored item names its witness even
after the client's attempt log is gone.

### Geometry contract addition (`attemptId`)

The crop-geometry payload (`capture_geometry`, one entry per uploaded photo) is
still `v: 1`, `space: "crop-normalized"`. `attemptId` is an optional *additive*
field, normalised by `backend/api/scan_jobs.py` and copied through
`backend/services/scan_storage.py`:

- a client that omits it is unchanged in every respect;
- a server that does not know it drops it (unknown keys are already dropped),
  so mixed versions never fail a scan;
- when present it must be a token matching `[A-Za-z0-9][A-Za-z0-9._:-]{0,63}`;
  a malformed value abstains for that photo only, because a geometry payload
  that cannot name its capture must not be stored as if it could.

The server copies it into `<stem>.geometry.json` verbatim. Nothing else in the
geometry contract changed, so no version bump is needed.

## Proposal crop API

`backend/api/live_scan_crops.py`, mounted under `/api/live-scan` behind the same
`LIVE_SCAN_ENABLED` guard. Its one route is
`GET /api/live-scan/proposals/{stem}/crop?source=auto|phone&tone=photo|catalogue&size=full|thumb`
(409 on abstention), which computes the straightened crop of one of the caller's
stored scans for review's photo. `size=thumb` is a small JPEG for lists and
thumbnails; `size=full` (the default) is the crop used by zoom/compare and the
photo kept on a card. Both encodings are cached on disk beside the scan under
a content-addressed name covering the source JPEG bytes, the geometry sidecar,
the crop source and the algorithm/config/rule versions, so a warm request does
not rerun CollectorVision and a changed rule or rewritten source writes a new
entry. Fallback results that may come from a transient failure (a phone crop
under a CollectorVision selection, or a CollectorVision crop computed without
an expected catalogue reference) are served but not persisted, so recovery is
not masked by the cache. The files are removed with the scan by the existing
withdrawal, job deletion and retention paths. Review shows the CollectorVision crop unless the
card is cut off (`X-Crop-Cut-Off: 1`) or the edge was unmeasured (`unknown`); a
complete card merely `flush` with the photo edge still shows the crop, with the
original one toggle away. The tray's own thumbnails use
`POST /api/live-scan/preview-crop` (see **Tray thumbnails** below).

### Ownership

Proposals are derived from stored scan images, so they are scoped to the scan
jobs the authenticated user owns (`ScanJob.user_id`). A stem that belongs to
another user's job answers **404**, not 403, so guessing a stem cannot disclose
that it exists. The crop route goes through the same ownership set.

Single-user Dev behaves exactly as before (one account owns every job). A
multi-user instance does not let any authenticated account read another
account's scans through the review page. Tests:
`backend/tests/test_live_scan_crops.py` (owner, another user, and the implicit
admin in single-user mode).

### Provenance contract

Every proposal states the basis that produced it, so a crop can be rebuilt
from persisted artefacts without guessing:

| Field | Meaning |
| --- | --- |
| `sourceSha256` | SHA-256 of the exact stored JPEG bytes decoded for this proposal |
| `width`, `height` | pixel size of that stored JPEG |
| `sourceQuad` | the persisted client quad, normalised 0..1 in the *uploaded* frame |
| `sourceRotationCw` | clockwise rotation the sanitizer baked into the stored image (0/90/180/270) |
| `quad` | the same quad mapped into **stored-image** space (`quadSpace: "stored"`) |
| `algorithmVersion` | `v1` for the phone path, `cv1` for CollectorVision |
| `configDigest` | phone: digest of the live straighten rules; CollectorVision: digest of `cvIdentity` |
| `cvIdentity` | library commit, detector/embedder file names and SHA-256, catalog key/version, crop aspect (CollectorVision only) |
| `cropRaster` | `native` (original pixels warped with detected corners) or `embedder` |

Reconstruction from persisted files (this is what the tests do):

1. Read the stored `<stem>.jpg`; its SHA-256 must equal `sourceSha256`.
2. Read `<stem>.geometry.json`; `sourceQuad` and `sourceRotationCw` come from it.
3. Map `sourceQuad` through `transform_quad_for_storage(quad, rotation, W, H)`
   (`backend/services/scan_straighten.py`) to get the quad in stored pixels.
4. Apply the producing path: `try_straighten(rgb, quad)` for the phone path, or
   CollectorVision's detection + native warp for `cv1`.
5. Encode with `STRAIGHTEN_JPEG_QUALITY` (92, optimise, progressive).

`backend/tests/test_live_scan_crop_provenance.py` asserts byte-identical
reconstruction from the persisted files for rotation 0 and 90, that replacing
the image bytes changes both the hash and the crop while metadata stays equal,
and that `cvIdentity`/`configDigest` are a verified pair.

**Two generations are not the same artefact.** The shadow upload path
(`backend/services/scan_storage.py`, `derive_straight_image`) derives a crop from
the pre-encode RGB and writes `.straight-<version>-<digest>.jpg` plus a manifest.
The proposal route recomputes from the *stored JPEG*, so its bytes can differ
slightly (extra decode/encode). The manifest names its own artefact and digest;
the route names the stored source and its own recomputation. Do not claim the two
are byte-equal; compare their dimensions and identities instead.

## Card motion (shadow)

**The problem.** After a capture the page latches, and every automatic way out has
asked "has the captured card gone?":
- absence by `no-quad`: an empty desk reports `soft`, not `no-quad`;
- a padded-box appearance change: a moved card looks new;
- corner-tracker exit: corners cannot be followed off-frame.

On a phone panning across cards that lie still, the old card never visibly leaves.
On a fixed webcam the collector slides the next card in beside the captured one,
then removes the captured one, so two cards are in view for a while.

**What runs instead.** `frontend/src/utils/cardMotion.js` asks a
different question: "is the card in front of the camera the one already captured?"
After a capture it follows the captured card's own texture:
- it tracks about 40 interior points with pyramidal Lucas–Kanade, keeping only those
  that pass a forward–backward check;
- a similarity transform fitted to the survivors moves an *unclamped* card quad, so
  its visible fraction can fall to zero;
- LK starts from a coarse whole-pixel shift, searched at 1/8 scale and refined at 1/4,
  so a pan of ~50–80 px between steps still converges;
- points on the surroundings carry the quad when the camera is what moves. That is
  either when the card has been moving with them, or when the room moves and the card
  has not recently moved on its own;
- 24 small patches cut from the card re-identify it after an occlusion. They are also
  an identity guard: they are checked at the predicted position every 5 steps and
  before any re-seed, while the camera is steady. A decisive mismatch means the points
  followed another card, and the track is declared lost rather than handed to it.

**Verdicts.**
- `gone`: at most a quarter of the predicted card is still in view, on two steps in
  a row.
- A detector result is judged against the prediction for the frame the detector saw:
  - IoU ≥ 0.5 is `same`;
  - IoU ≤ 0.2 is `new`: anywhere the captured card is not, which covers both the pan
    and the side-by-side swap;
  - anything in between is `unknown`.
- After tracking is lost, the stored patches decide: ≥ 50 % matching is `same`,
  ≤ 20 % is `new`.
- If the patches are not decisive and the camera has been still, position decides: a
  card detected clearly elsewhere (IoU ≤ 0.2) is `new`. Patches outrank position, so a
  captured card that was put down somewhere else stays `same`.
- A short loss (≤ 4 steps) or a blurred frame (under half the capture's texture
  energy) can never produce `new`.

**On the page.** `frontend/src/utils/cardMotionShadow.js` runs the tracker after every
capture, and its verdict releases the latch (one of the three ways to the next card
since 2026-12-02):
- it has its own frame loop, because the box tracker's loop stops after repeated
  misses;
- the loop is capped at 20 fps and held to 20 % of wall time. A step measured
  10–14 ms on the collector's phone, so a slow step waits longer before the next one;
- it records `motion-seed`, `motion-state`, `motion-verdict`, `motion-would-rearm`
  (once per capture, `by: gone|new-card`) and `motion-stop`;
- its "would advance" stands in for the collector's Next press: the same guards
  (`motionAdvanceDecision` in `frontend/src/utils/captureHandoff.js`) and the same
  re-arm, recorded as `auto-rearm` with `reason: card-motion`; it acts once per
  capture, and waits rather than giving up when a capture is still staging, the tray
  is full or the review sheet is open;
- it is always on;
- the collector's own Next presses (`auto-rearm`, `reason: explicit`) are the labels
  it is judged against.

**Evidence.** Synthetic scenes (`frontend/scripts/check-card-motion.mjs`, 59
checks) cover a pan, a whip pan (~50 px per frame), tremor, a focus hunt after a
blown-out frame, two cards in view with the captured one slid out or lifted under a
hand, full occlusion, in-place replacement, and a lost card on a still camera. Every
mechanism has a deliberately broken variant that fails at least one check.

On the collector's first five clips (2026-12-01, replayed outside the repository,
14 captures) the tracker advanced correctly 8/14 times before the motion prior,
identity guard and still-camera rule, and 14/14 after; removing the motion prior
alone gives 11/14. Those fixes were made against the same clips, so the held-out
test matters more: two plain 30 fps phone videos, simulated closed-loop with the
live detector run on every 24th frame, captured all 12 cards with no duplicates
and nothing taken mid-pan, which equals an oracle that advances the moment each
card is in place. The tracker stepping at 7.5–15 fps gave the same result; at 5 fps
it missed cards. Caveats: native camera video is stabilised and the lab feed is
not, the simulated capture rule is simplified, and phone clips recorded in Firefox
hold only 6–7 fps.

A step takes ~3 ms on a desktop, against ~2 ms before the motion prior; the 20 %
budget absorbs it on a phone.

## Live card identity

While a card is in view, the page sends a padded crop of it from the
full-resolution video to `POST /api/live-scan/identify`. CollectorVision's milo
embedder then matches it against its Pokémon catalogues (English and, where synced,
Japanese; see **CollectorVision catalogues** below).

- The page shows the accepted card above the preview ("card: …", with "new
  card" once it has released the latch).
- It records each answer as a diagnostics event. A new card it names releases the
  latch after a capture (see **Advancing** below); it never captures.
- The pure logic is in `frontend/src/utils/cardIdentity.js`, and the route is
  `backend/api/live_scan.py`. The identification itself is
  `cv_crop.identify_with_collectorvision` (`backend/services/cv_crop.py`): the
  proposal's detection chain, then both half turns embedded, top 3 records.

**Sending:**
- On its own clock, not the detector's: one request in flight, at most one
  every 400 ms, and the next one as soon as an answer is back. On the phone the
  detector finishes a frame only about once a second, and waiting for it made
  answers 1.15 s apart.
- The crop follows the tracker's quad while it follows the card, else the
  latest usable detector result from the last 1.5 s. With neither, nothing is
  sent.
- The crop is the card's box padded 25 % on each side, long edge ≤ 512 px, JPEG
  at 0.85. On 376 phone frames, 512 px gave the same confident answers as
  640 px with a quarter fewer bytes; 448 px lost too many clear answers.
- The target is the tracker's padded box, not a whole-frame detection. An offline
  comparison (2026-12-02, 17 frozen cases) found that unrestricted full-frame
  detection named a neighbouring card in 7 of the 14 multi-card cases, while the
  padded box named none; a frozen anchor was wrong in 2 of 2 stale-anchor probes,
  so it is not used as the selector.
- The server re-detects the card inside the crop, so a quad slightly behind
  the video does not matter.
- The server runs one identification at a time. A request that arrives while
  another runs gets a 503 straight away, and the page skips it: a late answer
  about a frame the camera has left is worse than none.
- `status: unavailable` (no matcher in this image) stops the page sending
  until live detection restarts.
- Frames are decoded, identified and dropped. Nothing is stored. The route is
  behind `LIVE_SCAN_ENABLED` and login, and exempt from the app-wide rate
  limit (`backend/tests/test_rate_limit_live_scan.py`).

**Accepting:**
- An identity is a card key: the name without TCGplayer's " - 006/088
  (Non-Holo)" tail or parenthetical, plus the printed number without leading
  zeros.
- TCGplayer lists one card as several products (holo and non-holo, stamped
  promos), so product ids would flicker within one card.
- A new identity needs two consecutive answers scoring ≥ 0.7. Lower answers
  neither confirm nor break a pending one.
- One answer is enough when it scores ≥ 0.85 and leads the runner-up by ≥ 0.05
  (`identity-change` with `by: 'clear'`, rule `identity-v2`). Reprints with
  identical art come with a lead of about 0.00, because the other printing is
  the runner-up: in the first live sessions Potion 177 was read once as Potion
  139 at 0.90, and real cards led by 0.07 or more.
- At a capture, the captured card is the latest confident answer from the last
  1.5 s. The accepted identity can still be the previous card while the new
  one is being confirmed. Without a recent answer, the first identity accepted
  after the capture is taken as the captured card, if its crop was sent within
  1.5 s of the shutter (`IDENTITY_LATE_NAME_MS`) and before the latch was
  released for the next card. A later answer may already show the next card
  (2026-12-28: Trevenant took the name of Minior, the card after it, and Minior
  was held back as already captured), so it leaves the capture unnamed and the
  scanner's reading names it. The same applies to a capture whose
  latest answer names the previous capture's card: that answer is stale (or
  this is the same card again), and taking it would make the real name that
  follows look like a new card.
- `identity-would-rearm` fires once per capture, when an accepted identity
  differs from the captured card. It also fires at the next capture if that
  capture's card differs and no earlier answer had confirmed it.

**Advancing** (`identityAdvanceDecision` in `frontend/src/utils/captureHandoff.js`):
- An `identity-would-rearm` releases the latch exactly as card motion's
  advance does: the same re-arm as Next card, the same
  guards (a capture still staging, a full tray or the review sheet make it
  wait, retried with each later answer), and one shared once-per-capture
  marker, so whichever of identity and card motion sees the new card first
  releases it. Recorded as `auto-rearm` with `reason: 'card-identity'`;
  `identity-advance-held` records a wait. The `next-capture` form never
  releases anything.
- Replayed over every session of 2026-12-02 (21 identity advances): 20 named
  the card captured next. The other was a pan back (Golbat, Potion, Golbat),
  where card motion also advanced and Golbat was captured twice. Where card
  motion also advanced, identity was first in 13 of 19, by 0.25–2.4 s (once
  7 s), 25 s in all.
- Limits: two identical copies in a row look like one card (card motion or
  Next card still advance), and a pan back over a captured card advances onto
  it, as card motion does.

**Events:** `identity-result` (every answer: key, name, number, set, score,
margin over the second record, crop size and bytes, where the corners came
from (`source`), and the time to draw (`drawMs`), encode (`encodeMs`), post
(`postMs`), on the server (`serverMs`) and in all (`rttMs`)),
`identity-change` and `identity-would-rearm`, recorded as diagnostics events.

**Evidence (2026-12-02, offline, outside the repository):**
- **77 collection photos (73 English):** 66/73 English top-1 by name and printed
  number. The app's DINOv2 artwork index managed 36/73, and its scores did not
  separate right from wrong.
  - Misses: four of the newest secret rares (scores 0.47–0.58), plus two
    alternate prints and one wrong card.
  - Japanese cards return the right Pokémon's English print.
- **Real frames:** 1,171 frames at 5 fps from two held-out phone videos and
  seven lab clips.
  - 98–99 % of in-window frames were named correctly, at full size, 640 and
    480 px alike.
  - Every answer scoring ≥ 0.7 was the right card. That was checked by eye on
    the clips, webcam included.
  - The first correct name came 0.0–0.4 s after a card arrived. No pan frame
    gave a confident wrong name.
- **The acceptance rule above** gave exactly the right card order on all nine
  recordings, including the webcam slide-in swap.
- **Speed:** about 110 ms per identification on the Dev CPU, detection included.
- `frontend/scripts/check-card-identity.mjs` replays real answers from four of
  those recordings and from the first two live sessions
  (`frontend/scripts/fixtures/identity-sequences.json`).
- **First live sessions (2026-12-02, identity-v1):** on the phone, answers came
  every 1.15 s (round trip 510 ms, of which 88 ms on the server) and a new card
  settled 0.75–1.8 s after its first confident answer; on the webcam PC, 0.6 s
  and 0.3–0.6 s. Replayed with the one-answer rule, 5 of the webcam's 8 cards
  were accepted 0.5–2.5 s sooner, with the same cards in the same order. The
  phone's first confident answers were below 0.85, so there the gain has to
  come from the send clock.

**Limits:**
- The catalogue is English only in the first sessions; Japanese naming came
  later (see **Mixed-language sessions** below).
- The newest secret rares miss.
- Near-identical reprints still need the scanner's set number.
- Two identical copies in a row, or a pan back over a captured card, look like
  the same or a new card exactly as they do to the tracker.
- Webcam clips recorded at 640×338 leave cards about 100 px tall, where answers
  are confident on about a third of frames. Live crops come from the full
  camera frame instead.
- CollectorVision is AGPL-3.0. Check its weights' licence before anything is
  distributed.

## Frame reads and the half-card guard (2026-12-02)

**One read per camera frame.** Scaling the 12 MP phone stream to the
tracker's 480 px frame costs about 57 ms on the test phone (Firefox for Android).
The box tracker, the card-motion shadow (after every capture) and the 100 ms
motion sampler each did it themselves, every animation frame, so the tracker
and with it the gold outline ran at about 7 fps (p90 11), against 19–33 fps
before the card-motion shadow existed and 90–150 fps on the webcam PC.
- `readTrackerGray` now returns the previous read when the video's
  `currentTime` (the frame identity the exposure clock already uses) has not
  changed, for at most 250 ms. Callers only read the buffer; the ones that keep
  it copy it.
- The motion sampler scales its 128 px sample from that shared 480 px frame
  instead of from the full video.
- The diagnostics sample records `frameReads` since the previous sample:
  `reads`, `reuses`, mean `readMs` and `readMaxMs`.
- Not changed: the detector input, the identity crop and captures still draw
  from the full-resolution video. A smaller live stream would make every read
  cheaper but would lower capture resolution (cards are 2,000–2,500 px today).

**Half-card guard** (`frontend/src/utils/captureVerify.js`). On 2026-12-02 a
live detection put its corners around the left half of a Tyrantrum (aspect
0.56; a whole card is about 0.72). The frozen frame's detection was the whole
card at 1.79× the area, still agreeing with the padded region (IoU 0.53), so
the half card was staged and cropped.
- A frozen verification whose agreeing card is at least 1.5× the intended
  quad's area now refuses with `partial-card` and re-arms, so the next hold
  tries again. `verify-result` records `areaRatio`.
- Of 73 verified captures, the three partial or malformed ones measured 1.79,
  2.39 and 2.78; all others but one (1.62) were at most 1.32.
- Not added: an aspect gate for the framing policy. Below 0.62 it would also
  refuse three captures whose cards cannot be checked from the diagnostics.

**Compositor ring** (`frontend/src/components/CaptureOverlay.jsx`,
`frontend/src/utils/ringTransform.js`). The goal is how the ring *feels*: it
should glide at the display's refresh rate even when the tracker can only
place the card a few times a second.
- The gold ring is one HTML box placed on the card's corners by a single CSS
  `matrix3d` (the projective map from the box to the quad, so tilt and
  perspective are followed). Each new quad starts a linear transform animation
  from wherever the ring is to the smoothed target, lasting 1.2 × the running
  gap between quads (40–260 ms). Browsers run transform animations on the
  compositor, so the ring keeps moving while the page's thread is busy.
- The box takes the quad's own side lengths and is re-sized (one placement,
  no glide) when the card's size on screen drifts outside 0.6–1.7×, so the
  stroke keeps its width.
- The dim outside the card is a box shadow on the same box, as wide as the
  preview's diagonal, so its edge moves with the ring.
- The soft-focus blur (and its toggle) is gone, as are the backdrop blurs
  behind the hint pill and the "taken" badge. A backdrop filter over live
  video is recomputed on every camera frame, its hole could not move on the
  compositor, and the collector found it jarring. The dim outside the card is
  0.3 (it was 0.5 without soft focus, 0.125 under the blur).
- The green capture ring settles 5 % larger, holds 700 ms and fades over
  300 ms (the page keeps the 'captured' phase for 1 s); it used to fade within
  120 ms, too quickly to register.
- Cuts, the capture settle and the first placement still set the transform
  directly. Capture, holds and verification read the raw quad, as before.
- Checked in headless Chromium (2026-12-02) with the page's thread blocked
  57 ms out of every 70 ms and a card sliding at 10 quads/s: the old ring moved
  on about half of the recorded frames, in ~4 px jumps; the compositor ring
  moved on all but one of ~68, in 1–2 px steps. A tilted card's ring corners
  landed on the outset quad to 0.01 px. On the phone (2026-12-02, with the
  blur still on) it felt "a bit better, not a generational jump"; tracking ran
  at a median 9 fps with frame reads of ~28 ms, about half of them reused.

## One path to the next card (2026-12-02)

After a capture the presentation latches, and three things release it, whichever
comes first: **Next card**, **card motion** and **live identity** naming a new
card. There is no setting for it. The earlier advance modes, the fixed-camera
absence rule, the device-motion veto, the appearance re-arm and the capture
selectors were removed because the recorded sessions never used them.

## Capture defaults on the phone and desktop (2026-12-02)

Three candidate optimisations are fixed defaults in `frontend/src/utils/perfFlags.js`:
`cam5mp` (ask the phone camera for ~5 MP instead of its maximum), `encodeWorker`
(the identity crop is encoded to JPEG in `frontend/src/workers/jpegEncode.worker.js`)
and `detFromRetained` (the 384 px detector input is drawn from the retained 640 px
copy, so a detection reads the full video once). A phone gets all three; a desktop
gets `encodeWorker` and `detFromRetained`. Nothing is read from storage or the
address any more, and each capture records the set in force (`perf`).

They came from interleaved A/B runs on the real phone and the desktop webcam
(2026-12-02). On the phone, `cam5mp` roughly doubled the frame rate (8.5 → 18.5 per
second with all three) and cut the identity round trip from 622 to 374 ms, with
every card still above the 1,400 px own-photo ceiling. `encodeWorker` helps on both
devices, but only pays off with smaller frames. A desktop keeps its camera at full
size, because 5 MP shrank its card to ~1,030 px.

A phone is a coarse primary pointer or a mobile browser (`isPhoneLike`). The phone's
detector slows over a five-minute session whatever the configuration (thermal
throttling), so compare configurations within a round, not across rounds.

## Hold restarts on the phone (2026-12-03)

With the perf defaults on, a phone session named each card ~0.1–0.5 s after
the swap but captured it 1.4–4 s later: 37 hold restarts in 43 s. The tracker
drifts 8–16 % from the card and the detector re-anchors it about once a second
(the same in every A/B configuration, so not caused by the switches). The
observation rule already exempted that handoff, but the hold's anchor stayed
in the old tracker's frame, so the fire gate counted the correction as `total`
movement and discarded holds that had already run their 400 ms (6 of the 17
`total` restarts). `rebaseHoldAnchor` (`frontend/src/utils/autoHold.js`) now shifts the
anchor by the same correction on adoption; each one is a `hold-rebase` event
with its shift.

The other `total` restarts were the tracker, not the hand. Two phone clips
were measured frame against frame (phase correlation on the card region,
aligned to the diagnostics by staged-capture times): restarted holds reported
6.4–8.2 % movement where the card had moved 0.6–3.8 %; only one restart (10 %)
was a real slide. The hold now judges the *average* corner movement of a lightly
smoothed tracked quad (`meanCornerMovement`, `smoothHoldQuad`,
`AUTO_HOLD_SMOOTHING` 0.35) instead of the worst corner of the raw quad. A slide
reads at its full size; single-corner wander averages out. `AUTO_TOTAL_MOVE`
stays 0.06. The per-step speed check stays on raw quads (averaged over corners,
not smoothed). Hold events carry `rawTotal`, the old measure, beside `total`, so
a recording shows what the change removed.

## Already got this one, the tray flight, and a lighter status line (2026-12-03)

- **Already got this one.** Automatic capture holds back from a card identity
  names as one of the last three different cards captured (`RECENT_CAPTURE_MEMORY`),
  so panning back over a card (A, B, A) or re-presenting the card just captured does
  not take it twice. Only an answer for a crop sent *after* the capture was armed
  counts, and it must be the accepted identity, so the card just captured never
  delays the next one (`alreadyCapturedDecision` in `frontend/src/utils/cardIdentity.js`).
  The hold keeps running, so a different card named a moment later fires at once.
  The ring gives a head-shake (the `translate` property, so it never fights the
  pop or charge-up transforms), a gold "Already got this one" label names the
  card, the charge-up does not build, and the hint says Next card takes it
  again: Next card overrides it once (a second copy, or a retake). Recorded as
  `already-captured`. A duplicate whose hold completes before any answer since
  arming is still captured.
- **The capture flies into the tray.** After the pop lands, the staged photo
  lifts off the card and shrinks into the card count in the top-right corner,
  which bumps as it arrives and now reads "N cards". Skipped with reduced motion.
- **Identity status line.** Every identity answer (~2.5 a second) re-rendered
  the whole page (~24 ms each on the test phone) only to update the "card: …"
  line. That line now reads its own small store (`useSyncExternalStore`), so an
  answer re-renders only it. Broader render restructuring was judged not worth
  the risk in a 7,400-line page; the perf samples' `renders` and `renderMs` show
  what this saved.
- **Isolation headers removed.** The nginx COOP/COEP experiment for threaded
  detection is gone, so `isolated` reads false on every browser.

## Duplicates the hold missed, and saying why an edge card waits (2026-12-03)

First real-device runs of the section above.

- **Phone, a loop of three cards (Tentacool, Inkay, Skarmory):** Inkay and then
  Tentacool were each captured twice; later passes were held back correctly.
  Inkay's answers since arming were 0.56, 0.59 and 0.84 (lead 0.25), all Inkay,
  but 0.84 is under the 0.85 that accepts an identity at once, so the hold
  completed with Inkay still pending and the old rule (accepted identity only)
  let it through. That second Inkay filled a slot of the "last three captures",
  Tentacool fell out, and was taken again.
  - The memory is now of the last three *different* cards: a repeat moves to the
    newest slot.
  - An unaccepted answer since arming also holds a duplicate back when it is
    clear on its own (lead ≥ `IDENTITY_FAST_MARGIN`) and is still the latest
    answer of any score. The second condition rejects the clear Tentacool answer
    for a crop sent as the captured card left, which later low Inkay answers
    contradicted. `already-captured` records `by: accepted | clear-answer`.
  - A refused attempt re-arms as a *retry* (`rearmAutoCapture({ retry: true })`):
    it keeps the arming time and Next card's one-off override, which a refusal
    used to clear, so a deliberate second copy refused once (say, at the edge)
    was then held back as a duplicate.
- **Desktop webcam: edge cards waited with "Card detected".** 37 holds were
  refused because the card was past the edge gate (`CAPTURE_EDGE_MIN`), and 41 of
  43 frozen-frame disagreements had the card within `CAPTURE_EDGE_ADVISORY` of
  the edge. Neither refusal set the pill. Now:
  - a card past the gate shows "Move the card away from the edge" live, before a
    hold is spent on it;
  - both refusals set the same pill (a disagreement only when the card was in the
    advisory band: `verifyRefusalNamesEdge`), and it ends as soon as the card is
    clearly inside (`edgeRefusalCue`, `frontend/src/utils/edgeAdvisory.js`);
  - `verify-refused` records `edgeMargin`.

## CollectorVision catalogues: daily updates and Japanese (2026-12-03)

- **Two catalogues.** The feed publishes `tcgplayer/pokemon` (English) and
  `tcgplayer/pokemon-japan` (vintage sets included). The engine loads those of
  the synced card languages (`tcgdex_sync_languages` in the settings; Dev `en,ja`),
  searches them together and tags every match with `lang`. The page sends the Live scan
  session's language (`?lang=en|ja`), so a Japanese session is named from the
  Japanese catalogue only, and never by an English printing.
- **Cache on a volume, seeded from the image.** The image bakes both catalogues
  and the models at `/opt/collectorvision-seed`; the runtime cache
  (`COLLECTORVISION_CACHE=/app/data/collectorvision`, Dev:
  `instances/dev/collectorvision`) is seeded from it when it has no snapshots.
- **Daily update job** (`run_cv_catalog_update_job`, `backend/services/scheduler.py`): the
  library's own verified delta update into the cache, the embedder weights a new
  snapshot names, then `cv_crop.refresh_catalogues` swaps the running engine over.
  Any failure keeps the current catalogues. Recorded in `sync_log` as `cv_catalog`.

## Already own it (2026-12-03)

Optional, on the Live scan setup sheet: tell me while scanning when I already
own the captured card, at one or more levels (this printing, another printing
of the same card, any card of the same Pokémon), in the whole collection or in
chosen binders and decks. The capture always happens; a violet cue says which
pile the card belongs on. Built on `POST /api/live-scan/owned`
(`backend/services/owned_cards.py`), `frontend/src/utils/ownedCue.js`, the overlay's
violet glow and pill, `playOwnedCue`, a tray badge, and an "Already own" group with
Skip all on the review page. Needs live naming (CollectorVision); the species level
mostly works for English cards, since many Japanese cards in the app have no species
numbers. Design and details: `docs/FORK_LIVE_CAPTURE_PLAN.md`.

## Mixed-language sessions: the vote (2026-12-03)

Searching both catalogues at once misnamed English cards: on the 327 English
scans of the Dev corpus (the corpus report), 63 came back as their Japanese
printing, the Japanese catalogue leading by 0.0004 to 0.055. Three real
Japanese cards led by 0.011 to 0.038 in Japanese, the same range, so no single
margin separates them.

- With no language asked for and more than one catalogue loaded, `/identify`
  also returns `byLanguage` (each catalogue's own best three).
- The page (`frontend/src/utils/identityLanguage.js`) keeps a vote of the raw winners of the
  last 12 confident answers (English until 3 have voted, ties lean English) and
  follows it unless the other catalogue leads by `LANGUAGE_SWITCH_MARGIN` (0.06,
  above the largest trapped lead). An English pile stays English; a Japanese
  pile switches within a few answers.
- `identity-result` records `chosenLang`, `rawWinner`, `languagePrior` and
  `languageLead`.
- Limit: in a finely shuffled half-and-half pile, a Japanese card whose lead
  is under 0.06 is named in the vote's language.

## Already got this one: the whole tray and the scan queue (2026-12-03)

The hold used to remember only the last three different cards captured since
the camera started. It now also holds back:

- **any unsent card in the tray**: each capture keeps its identity key
  (`cardKey`) once named, saved with the tray record so a restored tray keeps
  it;
- **any card waiting in the scan queue**: `GET /api/live-scan/queue-cards`
  lists the scanner's top pick for each unreviewed, recognised scan of the
  caller, re-read when the camera starts and every minute.

The gold notice says where ("Already in this tray", "Waiting in your scan
queue"); `already-captured` records `where`. Next card still overrides once.

Keys are name and number, so a reprint with the same name and number counts as
the same card. On Dev the admin account had 328 unreviewed test scans, so its
test cards are all "waiting in your scan queue" until reviewed or dismissed.

## A full tray sends and carries on (2026-12-03)

Captures are sent quietly as they are taken: the page sends them into the
sitting's one scan job, and they stay in the tray marked as sent. The send
excludes already-sent captures, so a second press cannot submit the same images
again. A send that fails keeps its captures in the tray; they go up again on
"Try sending again" or "Finish & review".

The tray holds at most 50 unsent captures (`TRAY_CAPACITY`, `frontend/src/utils/captureTray.js`).
At that count capture pauses with a "Tray full" notice while the batch is
uploaded ("Capture carries on as soon as they are sent"), and the notice offers
"Try sending again" and "Stop and review". "Stop and review" ends the sitting.
"Finish & review" (formerly "Review & send") sends what is left and opens the one batch, or the scan queue when
the sitting sent several. It stays enabled once anything has been sent: captures
go up on their own after 6 s, so at the end of a sitting there is usually nothing
left to send, and that is exactly when review is wanted. A failed upload keeps the tray and offers a retry.

## The labelled scan corpus (2026-12-03)

A scan's photo is deleted the moment it is reviewed, which is when it becomes
most useful: the reviewer has just said which card it is. With
`SCAN_CORPUS_DIR` set (not set by Compose; see [docs/FORK_DEPLOYMENT.md](FORK_DEPLOYMENT.md)),
`backend/services/scan_corpus.py` copies every scan just before its photo is deleted,
on review, dismissal, job deletion and the 14-day expiry:

    scan-corpus/u{user}/{item}/  original.jpg  geometry.json  straighten.json
                                 straight-*.jpg  frame-*.jpg/.json  label.json

`label.json` records the outcome (`confirmed`, `dismissed`, `job-deleted`,
`expired`), the confirmed card (id, name, set, number, language), the scanner's
reading and top five picks, and the capture's attempt id. Archiving never
blocks the review; unset, nothing changes.

**Label v2 (2026-12-03)**, so a frame with several cards still says which one
was captured and each entry can be judged later:

- `frame` (from the capture's geometry): the frame's native size, the uploaded
  photo's rectangle in it (`cropRect`) and the card's corners normalised to it
  (`quad`), which apply to the full-frame snapshot too (same aspect, scaled).
- `capture`: automatic or manual, hold time, CollectorVision's answer at that
  moment (name, set, number, language, score, lead, accepted, and `ageMs`, how
  old that answer was: an old one can name the card before this one), what
  happened by the time it was sent (`named`: the card live identity gave this
  capture and `afterMs` after the shutter; `alerts`: the own-it level, the
  set-aside reasons, the card they were for, `quiet` and `source`), the Live scan
  session (mode, language, finish, condition, list), the device (phone, camera
  facing and size) and the perf switches. Validated and bounded on upload
  (`_normalise_capture_frame`, `_normalise_capture_context`); a malformed block
  is dropped without losing the geometry.
- `review`: which candidate was confirmed, where it came from (`scanner`,
  `cv`, `manual`), how many were offered, recognition attempts, seconds from
  upload to review.
- `collection`: condition, finish, language and quantity when the review added
  the card (resolve-and-add).
- `system`: app version, CollectorVision catalogue versions, and the scanner
  provider and model configured when archived.

**What the corpus is for, and what serves each use:**

| Use | Served by |
|---|---|
| Accuracy of the scanner, CollectorVision at upload and live | `confirmed`, `scanner.matches`, `straighten.json`, `capture.identity` |
| The Auto-approved gate (phase 2-3) | the same, read by `backend/scripts/scan_corpus_eval.py` (agreement rate and precision, by confidence) |
| Re-running a new model, prompt or catalogue | `original.jpg` + `storedRotationCw`, the crops and frames; a replay is a script over the index |
| Capture tuning (crop, edge, hold) | `geometry.json`, `frame`, `capture` (refused captures stay in the diagnostics) |
| Training data, later | crops and frames with confirmed cards (corners are the tracker's, not hand-drawn) |

- `index.jsonl` at the corpus root holds one row per entry (outcome, truth,
  scanner top and whether it was right, where the confirmed card came from,
  live answer, trigger, mode, device); appended as entries are written,
  `scan_corpus.rebuild_index()` rewrites it.
- `backend/scripts/scan_corpus_eval.py` turns the corpus into those numbers (read-only),
  with breakdowns and entries worth a look. First run, 2026-12-03, 7 entries:
  scanner top pick 6/7, CollectorVision at upload 7/7, agreed 6/7 and all 6
  right.
- A custom card made from a scan keeps its photo until the job goes; it is then
  archived as `confirmed` (source `custom`), not as deleted.
- The scanner's own trace (prompt, raw answer, ranking) is copied in as
  `trace-*.json` where the user has scan diagnostics on (off on Dev so far).
- Not recorded: why a scan was dismissed (bad photo, duplicate, unwanted), so
  dismissed entries carry no truth.

The detector follows one card, so other cards in a frame are not labelled;
the frame and the captured card's corners make that possible later.

The full-frame witnesses are 1,600 px at q0.8 (see **Witness frames**), up to
2 MiB each and 16 MiB per upload, and Live scan sends them with each batch, so a
corpus entry can include its capture's whole frame.

**Label v3 and Debug Mode (2026-12-04).** All of this is debug data and sits
behind the admin's **Debug Mode** (Settings, `debug_mode`):

- The server archives only with `SCAN_CORPUS_DIR` set **and** Debug Mode on
  (`scan_corpus.collecting`, read from the database on each archive). Off, nothing
  is copied; the photo stays with the scan until the scan is deleted.
- The browser sends the capture context, the frame block and (Live scan) the
  per-batch full frames only with Debug Mode on. The geometry the crop needs is
  always sent.
- The label records what actually ran (`system`):
  - `scanner.used`: the provider and model that read the card, stamped on
    `item.recognized._scanner` at recognition (a cached read keeps the stamp of
    the model that made it; composite reads carry `composite: true`), plus
    `fallbackUsed` (the Gemini fallback) and `configured` (the setting at
    archive time, which may differ);
  - `cv.upload`: the CollectorVision identity that straightened and named the
    upload (algorithm, library commit, detector and embedder files with
    SHA-256, catalogue key and version), from the straighten manifest;
    `cv.now`: the catalogues installed at archive time;
  - `capture`: the browser's detector model (`cornelius-2.12`) and identity rule
    (`identity-v2`), from `capture.versions`.
- `index.jsonl` rows gain `scannerModel`, `fallbackUsed` and `cvCatalog`;
  `backend/scripts/scan_corpus_eval.py` breaks results down by scanner model.

Scans recognised before this change have no `_scanner` stamp; their labels
fall back to `configured`.

## Tray thumbnails: the corrected crop, straight away (2026-12-03)

- A second after each capture (once the pop and the flight have run), the page
  sends a 1,024 px copy of the photo to `POST /api/live-scan/preview-crop`,
  which runs `propose_with_collectorvision` (`backend/services/cv_crop.py`: the
  detector's own corners, the catalogue's half-turn) and returns a 480 px JPEG of the card,
  upright however the phone was held. Nothing is stored. Requests go one at a
  time; a restored tray asks too. 204 means no card; any failure keeps the photo.
- Until it arrives the tray shows the photo blurred (`previewPending`).
- The "CV" label is gone from the tray, the inspection sheet ("Straightened
  preview") and the pending list. The upload is still the full photo.
- **Clear tray** (beside the sound toggle) removes every capture not already
  uploading, after a confirmation, and resets the last-few-cards memory.
  Recorded as `tray-cleared`.
- An on-phone warp from the stored outline was tried first and dropped: it
  follows only the chosen rotation, while the server crop knows which way up
  the card is.

## Candidates the scanner did not offer (2026-12-03)

The scanner misread a Gumshoos (Obsidian Flames 177/197): it took the
Pokédex "No. 0735" for the card number and "STK" for OBF, so all eight
candidates were other Gumshoos and review could not add the right card (the
server only accepts a candidate). `backend/services/scan_candidates.py`:

- **CollectorVision's answer joins the candidates.** Its upload answer (the
  straighten sidecar's identification id) is looked up in the loaded catalogue
  (`cv_crop.catalog_record`), mapped to one app card (`owned_cards.map_match`)
  and, when the scanner did not offer that card, inserted second with
  `_source: "cv"`; a gold camera badge on the card that sparkles on a loop, still under reduced motion. When the scanner did list
  that card, it moves to second place (or stays first), and either way the
  camera's card carries `_camera: true` and wears the badge (2026-12-05). Done when recognition completes
  (a one-off backfill for older scans was removed on 2026-12-06). Retrying the Gumshoos
  read it the same wrong way and offered Obsidian Flames 177 second.
- **Not one of these? Find the card.** Under every open scan's candidates (and
  beside Retry when there are none): pick a set and type the number, in the
  scan's language. `GET /api/cards/recognize/jobs/{job_id}/items/{item_id}/lookup?set_id=&number=`
  finds catalogue cards (leading zeros ignored); `POST /api/cards/recognize/jobs/{job_id}/items/{item_id}/candidates`
  adds the pick first (`_source: "manual"`, a pointing-hand icon), and the ordinary add opens on it.
  The set starts from CollectorVision's pick, else the scanner's set code, else
  the one set with the printed total it read (`frontend/src/utils/findCardPrefill.js`).

## Set aside (2026-12-04)

Optional, on the setup sheet ("Tell me to set it aside"): mark captured cards
that belong on a set-aside pile. Two rules, OR'd: worth over an amount, or by
chosen artists. The capture always happens; a teal cue says which pile the card
belongs on. Pure logic in `frontend/src/utils/setAside.js`, driven by
`frontend/scripts/check-set-aside.mjs`. Card facts come from
`backend/services/card_facts.py`.

- **Rules.** Remembered with the Live scan setup, per user on the server
  (`GET`/`PUT /api/live-scan/setup`, user setting `live_scan_setup`,
  normalised the same way on both sides) since 2026-12-06, so a session
  started on the phone is reviewed with the same rules on the desktop. The
  browser keeps a copy (`live-scan-setup-v1`) for when the server cannot be
  reached; the server's copy wins, and a browser's rules saved before the
  server kept them are uploaded the first time it opens the setup sheet or a
  review page (`syncLiveScanSetup`). The rules in force are the collector's
  current ones, not a copy taken when the session started. Off by default.
  "Worth over" compares
  the card's highest price across Normal, Holo and Reverse Holo, converted to the
  display currency (`>=`, so a price exactly on the amount counts). "By these
  artists" matches a chosen name exactly after normalising case, accents and
  spaces, against the whole artist credit or one person in a split credit
  ("A & B", "A, B", "A / B", "A and B", "A、B"). "Arita" does not match
  "Mitsuhiro Arita". Up to 20 artists, names up to 100 characters; suggestions
  come from the existing artists index.
- **Capture.** `POST /api/live-scan/owned` takes `facts: true` when the rules are
  on, even with the own-it cue off; the response then gains `facts` (the card's
  price and artist fields). A match shows the teal pill ("Set-aside cue on" in
  the session chip), plays its own chime (`playSetAsideCue`, after the owned
  chime when both fire), adds a tray badge, and records a `set-aside` diag event.
  Both cues can show together. The alerts are bells, not the capture's short
  blip: own-it is a falling two-bell "ding-dong" (one bell for the looser
  levels), set aside a quick rising three-bell sparkle.
- **Review.** With the rules on and Live scan available, the scan queue asks
  `POST /api/live-scan/card-facts` (up to 200 ids a request, sent in batches
  for larger scans; visible cards only; unknown ids are left out) for each
  unreviewed item's top match. Matches go to a "Set aside (n)" group. Precedence: Set aside > Already own > Auto-approved > Needs
  review (2026-12-06; Auto-approved used to come first). So Add all never adds
  a card worth over the amount or by a chosen artist, even when the scanner and
  the camera agree, and "Skip all" on Already own never reaches one. Add all
  waits while ownership, the rules, their facts and any exchange rate the value
  rule needs load, so a card bound for Set aside or Already own is never added
  in the moment before it moves. If one of them fails, Add all stays off and the
  page offers a retry; single adds still work.
- **Limits.** The live identity is a guess, so review is the reliable list and
  the cue is a hint. A card with no price data never matches. Yen-only prices
  count only through their EUR equivalent. The camera cannot tell holo from
  reverse, so the value uses the highest finish, which can overstate a
  non-holo card.

## Alerts that arrive late, why a dot is there, and pause (2026-12-04)

- **Late and corrected alerts.** A capture is asked about once per card, not
  once per capture (`ownedAskMode` in `utils/ownedCue.js`). Named within
  `OWNED_CUE_WINDOW_MS` (2.5 s) it gets the full cue: pill, chime, buzz and
  tray dot. Named later it is still asked, but quietly: the tray dot only, no
  chime, since the card has usually left the hand. When the scanner's
  recognition finishes, its top match is checked too, by app card id
  (`card_id` on `POST /api/live-scan/owned`, a visible card only, no mapping),
  and quietly replaces the tray marks if it names a different card than live
  identity did. Found on Dev: a Raticate (artist rule "sowsow") captured right
  after the same card was never asked about, because its name arrived after
  the window.
- **Why a dot is there.** Tapping a tray thumbnail opens its sheet, which now
  lists each alert in its dot's colour with its reason ("Set aside · Over A$20 ·
  sowsow", "Already own ×1") and the card it was worked out for ("Matched as
  Raticate · sv03.5 020"), so a wrong live name is visible at a glance.
- **Sounds.** Every cue is scheduled 30 ms ahead of the audio clock (a cue at
  exactly `currentTime` can lose its start) and plays only on a running
  context: a suspended or interrupted one is woken first, and a cue that could
  not start within 600 ms is dropped. Any tap on the page re-wakes the audio,
  since only a gesture may resume it and captures are usually automatic. The
  `capture` diag event records `audio` (the context state, or `off`).
- **Pause.** A Pause button beside the sound toggle stops detection, tracking,
  live naming and auto-capture (`stopLiveDetection`); the camera stays on so
  resuming is instant. The preview is greyed under a pause icon, and tapping it
  resumes, as does the button. Manual Capture is disabled while paused.
  Stopping the camera ends a pause.

## Tight, straight crops: catalogue match, then card edges (2026-12-05)

CollectorVision's corners can sit a few percent inside the card or lean, so the
native warp keeps an 8% margin (`MARGIN_FRACTION`). That margin crop is now
tightened before it is used (`cv_crop._tightened`), and re-warped once from the
original photo so it is not resampled twice:

- **Catalogue match** (`services/card_register.py`), when the card is known: the
  crop route (`/api/live-scan/proposals/{stem}/crop`) passes the catalogue image
  of the scan's confirmed card, else the scanner's top match. SIFT matches, a
  RANSAC homography and an ECC polish map the catalogue image's corners onto
  the real card: exact, upright by construction, unaffected by sleeves, glare or
  faint silver borders. A wrong match finds few inliers and abstains.
- **Card edges** (`services/card_refine.py`) otherwise: straight lines near each
  side, chosen as a card-shaped set whose border colour matches round the card,
  then widened past the printed frame by one border width.

- **Colour** (`services/card_tone.py`), for the photo kept on a card only:
  `?tone=catalogue` on a crop matched to its catalogue image fits a 3x3 colour
  matrix plus offset (robust to glare and holo) and a smooth tone curve per
  channel against the aligned catalogue pixels, so white balance, brightness,
  contrast and saturation match the catalogue. Global only: the card's own
  wear and holo stay. `X-Crop-Tone` says whether it was applied. Review never
  asks for it: matching colours there would hide a real printing difference.
  **Fork-only, not for upstream:** where a catalogue image exists to match
  against, upstream would sooner show that image than recolour the photo to
  imitate it. The crop and straightening (catalogue match and edges) are
  independent of this and remain upstream candidates.

Either abstains rather than guess; the margin crop is then used as before. The
response says which with `X-Crop-Refine` (`reference`, `edges`, `none`). Both
rule versions are part of the crop identity (`cropRefine`, `cropRegister`), so
cached crops from older rules are remade. On the Dev corpus 106 of 107 cards
with a catalogue image matched (about 0.5 s a crop); the edge pass covers cards
without one. Saved card photos (`fetchScanPhotoToKeep`) use this crop, and the
Dev photos saved earlier were re-cropped this way (backups under
`instances/dev/backups/card-photos-*.json`).

- **Sleeved cards (2026-12-05).** When detection frames the sleeve, the
  margin crop is stretched to card shape. Two rescues, neither of which can
  take a crop away: the catalogue match's shape check gets a second try on the
  corners mapped back to the original photo, and the edge verdict reads
  `clear` when the tightened card's own outline (`ProposalCrop.card_quad`) is
  clear, even if the sleeve's is not. `X-Crop-Cut-Off` stays on the detected
  quad. Corpus (474 captures): 3 crops gained, none lost.

## Cut-off cards, languages and agreement (2026-12-05)

- **Cut off.** `X-Crop-Cut-Off: 1` when CollectorVision's detected quad comes
  within 0.6% of the photo's edge (`CUT_OFF_EDGE_FRACTION`): part of the card
  is probably missing from the photo itself. Review shows an amber "Cut off"
  badge on the photo and a note in the zoom suggesting a rescan (4 of 468
  captures).
- **The session's language, for the camera.** CollectorVision names the card
  only within the Live scan session's language (`capture.session.lang` in the
  geometry sidecar), so an English card is not named as its Japanese release.
  A stored answer in another language is neither offered nor agreement
  (`camera-other-language`). A one-off script that redid stored answers of
  pending scans was removed on 2026-12-06, once none were left.
- **The session's language, for the scanner's list.** After recognition,
  candidates in another language are dropped
  (`scan_candidates.drop_other_language_candidates`): not without a session
  language, not when the scanner read the card as another language itself,
  never when nothing would be left. Corpus: 148 removed from 103 scans, never
  the confirmed card.
- **A misread regulation mark** no longer keeps a scan out of Auto-approved
  when it is the scanner's only contradiction, the number and the set or
  printed total match, and the scanner's decision without the mark picks the
  same card (`agree-regulation-misread`). The local model read "G", "EN", "E",
  "1" or "0" for an "I"; all 31 such confirmed scans were right. *Superseded
  2026-12-06: the mark is now a soft signal in the matcher itself (below).*
- **Camera score from 0.70** (`AGREEMENT_MIN_CV_SCORE`, was 0.75; 0.60 since
  2026-12-06). The score
  alone says little (the camera was wrong 29 times in 284 at 0.75 and above),
  but when it names the scanner's top candidate it was right 254/254 at 0.75
  and above and 17/17 at 0.70-0.75.
- **A close second must be one the scanner could not tell apart.** A
  candidate with the top's name and number no longer blocks agreement when
  its printed set size contradicts the total the scanner read and the top's
  matches it (Sandile PFL 064/094 against DEX 64/108). 23 of 25 confirmed close
  seconds were told apart this way, all right; real reprints with the same set
  size still block.
- **More camera answers name an app card** (`owned_cards.map_match`). An
  English set the app does not know by code or name is found by its printed
  set size: the catalogue's "SV: Scarlet & Violet 151" is the app's "151", and
  Deck Exclusives, Battle Academy and Professor Program reprints keep the
  original set's number and size (`056/132` is Mega Evolution's Alakazam). The
  card must be the only one of that name at that number among sets of that
  size, and sets under 30 cards are skipped (McDonald's restarts at 1 each
  year). Names also match without accents ("Poke Pad") and without "Basic" on
  energy. Corpus: unmapped answers 50 → 9 of 474, none that mapped before
  changed; 38 more name the confirmed card, 3 name a reprint of it (review).
  The "already own it" cue maps the same way, so it answers for these too.
- **Add all fetches ahead.** Each card's catalogue entry is fetched up to three
  cards ahead (`utils/prefetchInOrder.js`); the adds stay in order, one at a
  time, and stop at the first failure. The photo kept on each card is fetched
  and uploaded in the background after its add.

## Matching from the corpus replay (2026-12-06)

The 468 confirmed corpus scans were replayed through the matcher with their
recorded readings (no photo, no live TCGdex search), then again with readings
corrupted on purpose and with the camera naming the wrong printing. Old → new
on clean readings: top candidate right 454 → 468, scanner confident 387 → 463
(none wrong), Auto-approved 419 → 456 (none wrong). Every corrupted variant
stayed at zero wrong Auto-approvals.

Shared with the photo-upload scanner (`recognize.match_card_info`):

- **The regulation mark only ranks.** It was the model's worst field (wrong on
  136 of 453 scans that read one) and a mismatch vetoed the scan's confidence;
  78 correct scans were sent through visual verification for it. Number,
  total and set already separate printings. `agree-regulation-misread` and
  `_sure_but_for_regulation` are gone.
- **Printings from a set of the read size are always candidates**
  (`TOTAL_MATCH_ROW_LIMIT`). The baseline window is the first rows by id, so
  a card with a misread number was found by luck among a name's printings.
- **No set-code shortlist.** Rows whose id did not start with the read set code
  were dropped; a misread code (85% right) hid the card.
- **Details are fetched for the best-ranked candidates**, not the first
  inserted, so a late candidate can win on artist and HP.
- **A number misread by one digit** named the card's neighbour, and the
  upload path was confident and wrong on 29 of 468 such readings. Three
  changes bring it to 2 (two Professor's Research printings that share an
  illustrator), with no clean scan lost:
  - printings of the read set size nearest the read number join as extras
    (`_nearest_numbers`), so the neighbour's true card is a candidate;
  - when the top card contradicts the read illustrator or HP and another
    candidate matches it, the scanner is not confident
    (`_read_details_point_elsewhere`);
  - a generic read name ("Basic Energy": the model never names the type, even
    when asked) is never confident from the number alone. Those 11 scans now
    use the photo or the camera; Live scan still auto-approves them through
    `agree-scanner-unsure`.
- **Fetched details are kept.** The sync leaves artist, HP and regulation mark
  empty for many cards (the replay fetched 1,950 cards' details), so every scan
  refetched them. `_persist_fetched_details` fills only empty fields, on the
  row of the fetched language, plus a set's printed total when it is 0, in its
  own transaction. That alone saved little (1,940 → 1,923 fetches over the
  corpus): most fetches asked for a regulation mark the card never had. A card
  from a set older than the first marks (November 2019 in western languages,
  December 2018 in Japanese and other Asian printings) is no longer fetched
  for one.
- **A gallery printing of another set size casts no doubt** on a number match
  (Orbeetle PAR 012/182 against TG12/TG30).
- **A Pokédex number read as the collector number** ("0735" for Gumshoos,
  "NO. 004" for Charmander) is searched again without the number, when it
  equals the species' Pokédex number, no candidate has both the read number
  and total, and the retry's card has the read illustrator while no card with
  the read number does (Pokémon 151 numbers cards by Pokédex number).
- **Prompt:** the regulation mark is a letter A-K (never "1", "EN"), many cards
  print no set code, no "/" means no total, a four-digit number is a Pokédex
  number. Rereading all 468 photos: number errors 4 → 2, total 6 → 1,
  regulation mark 136 → 79.

Live scan only (`scan_candidates.agreement_for_item`):

- **Camera score from 0.60.** Once answers were in the session's language, the
  score did not separate right from wrong; agreement with the scanner is the
  safeguard.
- **Another printing of the scanner's card agrees** (`agree-reprint`) when
  the scanner is confident, the camera's card is from another set, the top
  card has no same-name card in its own set, and the read total contradicts
  the camera card's set size without the read set code naming its set. 13
  scans (Potion, Judge, Professor's Research). Without the last three checks,
  readings with a number one off agreed on 14 wrong cards.
- **A sure camera settles an unsure scanner** (`agree-scanner-unsure`) at 0.85
  or more when the top card has the read number: Basic Energy read with a
  "165" total.

Upload path with corrupted readings: the top candidate is as good or better
in five of seven variants (a dropped number: 273 → 447 right) and slightly
worse when number and total are both wrong (233 → 226, 267 → 259); confident
and wrong never rises. Multi-card photos are not in the corpus. Gemma 4 12B
read three times faster but missed the illustrator three times as often; the
Qwen 3.5 9B scanner model stays.

## Duplicates in the tray or the queue are set aside (2026-12-06)

The hard hold ("Already got this one") now covers only the last three
different cards captured since the camera started. A card identity names as
already **in the tray** or **waiting in the scan queue** is captured anyway and
flagged as a duplicate to put aside:

- `alreadyCapturedDecision` (`utils/cardIdentity.js`) returns
  `{ hold: false, duplicate: true, reason: 'duplicate', where }` for those, and
  still holds (`reason: 'already-captured'`) for a recent one. Next card still
  overrides the hold once.
- The capture carries `duplicateOf: 'tray' | 'queue'` in its capture defaults,
  only when the arming and the named card are still the ones the check saw.
  The server keeps the value (`_requested_capture_defaults`, anything else is
  dropped) and returns it as `item.captureDefaults`.
- The capture shows the teal set-aside cue with "Duplicate", plays its chime,
  marks the tray item, and records a `duplicate-flagged` diag event. A later
  set-aside answer for the same capture keeps "Duplicate" in its text.
- Review: `groupScanItems` (`utils/scanGroups.js`) puts every unreviewed
  flagged scan in the "Set aside" group, even with no set-aside rule on, so
  "Add all" never adds it and Already own's "Skip all" can't reach it. The
  reason reads "Duplicate" (`liveScan.setAsideReasonDuplicate`) after any rule
  reason. The group's rules hint shows only for a rule match; a duplicate adds
  its own line (`scanner.setAsideGroupDuplicateHint`).

Keys are still name and number, so a reprint with the same name and number is
flagged too: review shows it, rather than the camera refusing it.

### Duplicate levels (2026-12-29)

The setup sheet's "Set aside duplicates" chooses Off, Exact printing (the
default), Same card, any printing (`playable_fingerprint`), or Any card of the
same Pokémon (`dex_ids`). The levels nest, and the camera and review share
`duplicateLevelBetween` / `findDuplicateMatch`: a repeat within the scan, or of a
card in the tray, sent, or waiting in the scan queue, is flagged with its
matched level and labelled Duplicate, Another printing, or Same Pokémon. At the
loose levels the page asks `/live-scan/identify` for `cards=1`, so the server
maps the top matches (`map_match`) on a short-lived session and returns
`{ id, playable_fingerprint, dex_ids }` with each match; the pre-shutter check
can then flag a reprint or same-Pokémon card at once (it only flags, never
holds — the recent-capture hold stays name|number). When identity could not map
the card, the `/owned` facts answer is the fallback; review is the final
backstop for anything that arrives too late. `/queue-cards` and `/card-facts`
carry the same fields, and `captureDefaults` carries `duplicateLevel` for the
loose levels (the server keeps it only with a known `duplicateOf`). Review asks
for card facts at the loose levels even with no set-aside rules, includes
resolved, added cards in that request, and blocks "Add all" while those facts
are loading or failed; without a Live scan server's facts endpoint it falls
back to exact.

## Deliberately not changed

- CollectorVision crops are still unverified proposals; recognition still reads
  the original.
- The low-detail texture score is advisory rather than a refusal gate; no other
  capture-gate, photo-resolution or product-policy change.
- The review page's visual design and copy are unchanged; the new provenance
  fields are API-only so far.

## Test environment notes

The backend image bakes `SCAN_CROP_SOURCE=collectorvision` (`backend/Dockerfile`),
and the image does not contain the repository's `backend/Dockerfile`. Running the
full backend suite inside that image therefore reports a small, stable set of
failures that are properties of the environment, not of the code:

| Module | Cause |
| --- | --- |
| `test_auth_oidc_routes` | reads `/backend/Dockerfile`, absent from the image |
| `test_scan_providers` | hosted-vs-local endpoint; a local endpoint correctly needs no credential |
| `test_scanner_settings` | same, via model validation |
| `test_recognize` (phash, preflight) | needs the released dependency set and app-patched `db` |

Run the suite in an environment matching `backend/requirements.txt` with those
variables unset for a meaningful result. Do not read the in-image run as a
regression signal, and do not silence these by changing the tests.

## History

The Dev-only capture lab (the `/capture-lab` page and `CaptureLab.jsx`, its
lab-only routes and captures, clip recording and replay, the diagnostics chunk
ledger, the target-selection and A/B tooling, and `export_card_corpus.py`) was
removed on 2026-12-04. Live scan kept the camera engine, its routes and the
witness frames. The sections above record how the engine was built.
