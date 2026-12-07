<!-- Fork release 1.65.0-1 -->
<!-- release-coverage: #77 #507 #75 #503 #72 #71 #70 #69 #68 #66 #481 #482 -->

### Features

**Find cards that are not in a list.** The collection filter now offers "Not in
a physical list" and "Has unfiled copies", and Binders shows a "Not in a list"
tile with item and copy counts that opens the filtered collection. Planned
binders and Real Decks reserve nothing, so they never count as filing (#72).

**Add a set selection to a binder or the wishlist.** Select cards on a set page
and add one copy of each to a binder or the wishlist in one step. A collection
binder asks which owned copy to use, keeping its variant and condition; planned
binders, existing entries and their quantities stay unchanged (#77, upstream
#507).

**Holo effects are on by default and cached offline.** The native holo
treatment now follows the catalogue for every finish and is cached for offline
viewing (#71, upstream #483).

**Set pages have bulk selection.** Selection works the same way on set,
collection and binder pages, including reviewing a selection into the
collection (#71, upstream #484).

**Version history and a more reliable update banner.** Settings > App version
opens the release history, and the update banner waits for the new build before
prompting a reload (#71, upstream #486).

### Fixes and changes

- Manual card values are now admin-only, and third-party listing links open only
  http(s) addresses (#70).
- Quantity editing and individual card values are fixed (#71, upstream #485).
- Search and set pages use the configured price source (#75, upstream #503).
- French and Danish translations were updated (#71, upstream #482), and the
  React Router dependency was bumped (#71, upstream #481).
- Removed the unused artwork index, spent backfills and the decision model
  (#66); the frontend test chain now runs four previously skipped checks (#69);
  work-in-progress branch tracking is documented (#68).

### Limitations and notes

- No screenshots: the new visual surfaces (holo effects, bulk selection, release
  history, set selection) are upstream-owned and carry screenshots in upstream
  PRs #483, #484, #486 and #507; the fork's two UI additions are described
  above. The candidate images are not deployed before tagging, so a safe local
  capture was not made.
- Holo effects now default to on. Turn them off in Settings.
- "What's new" reads Git-Romer's GitHub releases, so this fork shows upstream
  release notes in that panel.
- No database migration. The previous release can run on the same data, and
  rollback needs no schema work.
