# Requirements — live capture and the evidence behind it

Status: living document, 2026-11-28. Checked against the branch before any release
decision. Each item carries the status it had when this was written; update it rather
than letting it drift.

Legend: **met** — verified, with the evidence named; **partial** — true but not yet
covered by a check; **open** — not done.

## A. What the capture feature must do

1. **met** — On-device card-boundary detection with continuous feedback (ring, blur,
   phase), so the collector can see what will be captured.
2. **met** — Capture stages a **padded photograph** of the card, not a rectified crop, and
   the UI must show that this is what uploads. Crop views stay in the lab.
3. **partial** — One capture per presentation; a new card re-arms by absence or by appearance
   change. Measured: 12 re-arms across 12 presentations on the collector's phone. A
   background/resume defect re-armed a stationary card that had already been captured; the
   state transition is fixed and covered by `scripts/check-auto-capture-resume.mjs`, but the
   fixed path has not yet been exercised on a device.
4. **met** — Manual capture is always available and is never blocked by an advisory metric.
5. **met** — Tray → explicit batch submit → the existing recognition and review. Nothing
   auto-adds to a collection.
6. **partial** — Works without cross-origin isolation (Firefox), single-threaded. The
   single-thread path is measured (~311 ms in the SPA) and the served-page check runs in
   Chromium; there is no Firefox regression check.
7. **open** — Offline/outbox behaviour preserved, or capture explicitly unavailable offline
   without losing staged work.
8. **open** — Auth expiry, upload failure, background/resume and camera denial never lose
   staged work.

## B. How a claim may be made

9. **met** — Every claim carries a command result or a measured artifact; negative results
   are recorded rather than dropped.
10. **met** — Tests must be able to fail: negative controls and mutants, not only passing
    assertions. See the event-loop test (fails at 760 ms when inference is forced inline)
    and the worker-queue check with two mutant harnesses.
11. **met** — Accuracy claims name their unit (capture vs card) and print denominators.
12. **partial** — Tuning data is kept separate from evaluation data; evaluation is frozen
    before tuning. **Not established.** The target-selection criteria were written before the
    run, but the artefacts are gitignored, so the chronology is narrative rather than provable
    preregistration, and there is no separate held-out set. The consensus inputs are frozen
    with hashes and a script version, which freezes the calculation but does not show that
    labelling was blind or that a protocol was precommitted — the same person labelled and
    analysed, and the mapping was written against the same database that defines truth.
    Treat both sets of results as exploratory, not as independent validation.
13. **met** — Real-device measurements, not only desktop.
14. **met** — Reproducible evidence: committed evaluator, frozen inputs, manifest with
    hashes.

## C. Data and safety

15. **met** — The padded original is authoritative; crops are derived and never the only
    copy.
16. **met** — The confirmed card is persisted (`scan_job_items.confirmed_card_id`) and is
    distinct from the scanner's suggestion.
17. **met** — Evaluation bundles are frozen **before** resolving, because resolving deletes
    the image. Corpus subset: `scans/2026-11-27-live-capture/`.
18. **met** — No auto-add; no suppression of repeated printings — two copies are legitimate.
    The signal is reported, never acted on.
19. **open** — No silent language fallback. The catalogue maps English only, and a German
    or Japanese card would silently resolve to the English printing. **Not enforced in
    code**; any consensus gate must abstain outside supported languages.
20. **met** — Privacy: no private hostnames or identifying data in the public repository;
    scan photos stay local, locked read-only, and out of Git.

## D. Process

21. **met, then changed (2026-12-04)** — Fork workflow respected: `personal/*` branch. Lab-only
    dependencies were confined to the removed lab's own backend Dockerfile; with the lab removed,
    CollectorVision now ships in `backend/Dockerfile` behind `WITH_LIVE_SCAN` (on by default),
    the in-process packaging decided for Live scan, and `requirements.txt` stays untouched.
22. **partial** — Local commits only, nothing pushed. This reflects an instruction for the
    current work, not a permanent rule; pushing requires the usual privacy review.
23. **met** — Findings are dated in the vault, and stale claims are superseded explicitly
    rather than quietly contradicted.

## E. Parked deliberately

Adaptive / server-owned ring and assist polling; the standalone cross-origin-isolated page;
CollectorVision comparison, proposals and the crop-review workflow in the shipped product;
anchored-neighbourhood and unrestricted full-frame target selection; thread and resolution
sweeps; the `quad`/`framing` policy switch; consensus badges and auto-add; own-card
photo-resolution changes (ceiling stays 1400 px / q88).

## F. Open decisions owned by the collector

- **Graduate to the real scanner or keep measuring.** Gated on hands-on time per correctly
  reviewed distinct card, current flow versus the proposed mode.
- **Own-card photo ceiling.** 1400 now; 2000 is the next defensible step; 3200 rejected as a
  default.
- **Language scope.** English-only with an explicit refusal, or build the mapping.
- **Proposals API.** Never ships without ownership scoping.

## G. Refusals

Not to be shipped even with everything above green: auto-add based on recogniser agreement;
automatic suppression of repeated printings; a ring that implies a crop the pipeline never
uses; silent fallback to another card or the English printing; default automatic capture
justified by a single favourable session; experimental endpoints or indefinite image
retention kept alive to make research convenient.

## H. Where we may still disagree

- **A6** — whether ~311 ms single-threaded on Firefox is acceptable for capture, or whether
  the mode should wait for isolation to be viable there.
- **C19** — whether English-only with a hard refusal is acceptable for this collection.
