# Personal patch register

This register tracks fork-specific behavior accepted into `fork/main`, including
its source commits, validation, and overlap with upstream. Retire or revise an
entry when the behavior is replaced or accepted upstream.

## Batch-scan Binder and Real Deck destinations

- **Purpose:** Let users optionally file confirmed cards from a batch scan into
  an owned physical Binder or Real Deck. Allocation is best-effort; adding the
  card to the collection still succeeds if the destination is unavailable or
  cannot accept another copy.
- **Fork source:** `personal/scan-binder-destination`, commits `b3320ef`
  (destination selection, persistence and allocation) and `72d5824` (shorter
  destination hint). Both are included in `fork/main` at `72d5824`.
- **Touched areas:** scan-job API, persistence and allocation; the scanner
  staging flows and queue; API client, English locale strings, and focused
  backend/frontend tests.
- **Validation:** The earlier original-branch run recorded focused backend and
  frontend tests, translation checks and the production build passing with Bun;
  no Playwright visual test was run. The clean-main port passed 26 focused
  backend tests, the translation check and 11 frontend script tests, and its
  changed frontend sources parsed with Bun. Vitest and the production build
  remain unverified on that port because its worktree lacks frontend
  dependencies and the host Node runtime cannot load `libsimdjson.so.36`.
- **Upstream overlap:** The feature relies on the existing Binder and Real Deck
  model/allocation support already present in upstream `main`. A clean-main
  port is on `feature/scan-binder-destination` (`9d6d9b9`, `020c763`), based on
  upstream `main` at `56cc1bb`; no upstream PR or merge is recorded here.
- **Intentional behavior:** Planned lists are not destinations. Collection add
  and allocation run in one transaction, but allocation is best-effort and a
  shortage does not prevent the collection add. Allocation may be partial or
  skipped when copies are unavailable or the per-card allocation limit of 99
  copies is reached. Real Deck allocations also update the deck plan.
