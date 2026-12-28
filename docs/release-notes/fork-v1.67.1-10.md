<!-- Fork release 1.67.1-10 -->
<!-- release-coverage: #150, #151, #153, #154, #155, #156 -->

This release keeps scan photos until you delete the scan, shows card artwork in
the reviewed scan summary, gets photo uploads out of the way of adding cards,
and lets already-owned cards be added on request.

### Features

**Scans**

- The reviewed scan summary now shows each capture's **card artwork** as a
  small thumbnail beside the card name, and beside the duplicate-card heading.
  Cards without catalogue artwork show a neutral placeholder tile.

![Scan summary showing card artwork thumbnails on desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-10/docs/release-notes/assets/fork-v1.67.1-10/thumbs-desktop.png)
![Scan summary showing card artwork thumbnails on mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-10/docs/release-notes/assets/fork-v1.67.1-10/thumbs-mobile.png)

- **Scan photos stay with the scan** until you delete the scan, instead of
  being deleted as each card is reviewed. A card you added can be reopened in
  review with its photo, and deleting a reviewed scan removes its photos.
  Unfinished scans still expire after 14 days.

**Review**

- Adding cards in scan review is **faster**: the card is saved immediately and
  its photo uploads in the background (two at a time, in add order), instead of
  holding up the next add. A failed upload shows a Retry notice without
  blocking review, and a "Saving N card photo(s)…" status shows uploads still
  draining after the adds finish. "Add all" no longer waits on each photo.
- Scan review can add copies of cards you already own: turn on **Include cards
  I already own in Auto-approved** for the whole scan, or press **Add as extra**
  on one card in Already own. Both are for that scan only (the switch starts
  off). Set-aside rules and duplicate flags still hold those cards back, and
  cards let through show an **Own×N** badge. "Not this one" still takes a card
  out of Auto-approved.

![Already own card with the Add as extra action, desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-10/docs/release-notes/assets/fork-v1.67.1-10/owned-held-desktop.png)
![Include cards I already own switch on, owned card in Auto-approved, desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-10/docs/release-notes/assets/fork-v1.67.1-10/owned-included-desktop.png)
![Include cards I already own switch on, owned card in Auto-approved, mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-10/docs/release-notes/assets/fork-v1.67.1-10/owned-included-mobile.png)

### Fixes and changes

- Review confirmations, the summary footer and the reviewed-scans hint now say
  photos stay until the scan is deleted (they previously said photos are
  deleted at review).

### Limitations and notes

- No database changes; existing data is unchanged.
- Photos already deleted before this release are not restored. Scans reviewed
  earlier keep their record and summary, but their photos are gone.
- Retained scan photos take disk space until the scan is deleted (roughly
  0.4–0.6 MB per scan).
- The "include cards I already own" switch is per scan and does not change the
  Live scan own-it cue or duplicate flags.
- No screenshot for the faster adds: the change is timing plus a small status
  line. Screenshots use demo cards and generated placeholder artwork.
