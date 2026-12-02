<!-- Fork release 1.62.1-1 -->
<!-- release-coverage: #54 #55 #57 #58 #59 -->

### Features

**Upstream 1.62.1, with every fork feature intact.** This release moves the fork
from upstream 1.60.0 to 1.62.1. The user-visible additions are upstream's:

- A card now warns when its stored price may be a Cardmarket mismatch, so a
  figure whose source changed is not presented as current market data (#477).
- Holo card artwork layers align correctly, and the public gallery's phone tilt
  is enabled (#480).

Native sign-in is unchanged: upstream 1.61.0 took the fork's OIDC
implementation (#471), so the same behaviour now ships as upstream code. Every
fork feature listed in `docs/FORK_FEATURE_REGISTRY.md` is unchanged, and no fork
feature behaviour changed in this release.

### Fixes and changes

- Auth-adjacent dependencies moved to `backend/requirements-fork.txt`, and
  English strings duplicated by upstream's sign-in UI were removed.
- Added `docs/FORK_FEATURE_REGISTRY.md`: the single current inventory of how the
  fork differs from upstream, with an upstream status and next action per patch.
- Added a contract-focused PR checklist and registered `fork-v1.60.0-1`.
- Removed the draft `fork-v1.57.9-12` release notes: that release was never
  tagged, and its content shipped in `fork-v1.58.4-1`.

### Limitations and notes

- No database migration: this release adds no schema change and startup remains
  additive.
- No screenshot for the holo/gallery change: it is upstream's visual fix
  (#480), it needs a holo card in a public gallery on a phone, and no safe demo
  capture was available here. Upstream covers the geometry with
  `frontend/tests/visual/holo-geometry.spec.js`.
- Public card browsing (PR #56) is not part of this release.
