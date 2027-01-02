<!-- Fork release 1.67.1-20 -->
<!-- release-coverage: #207 #208 -->

This release makes sorting easier to check and stops Live scan capturing an
empty table.

### Features

- Sort new cards lists every scanned card in order, so a missed card is easy to
  spot and can be scanned into the same sort. The normal scan review can also
  add a missed card.

  ![Check your scanned cards, with demo data](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-20/docs/release-notes/assets/fork-v1.67.1-20/scan-check.png)

- An optional checklist shows each destination pile in stack order, and the tick
  pages let you peek at neighbouring spreads to find your place.

  ![Pile checklist, with demo data](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-20/docs/release-notes/assets/fork-v1.67.1-20/piles.png)

- Answers can be changed after the list is made, as long as they do not affect a
  ticked card.
- When different new copies compete for one pocket you choose which goes in, and
  ordered sections offer to swap in a better copy.

### Fixes and changes

- Live scan no longer captures a blank, textured table as a card.
- Unmatched scans show your photo and can be skipped together.
- Sorting names the binder with each pocket, shows wanted pockets for context,
  marks the recommended answer and returns to your binders when finished.

### Limitations and notes

- No schema change in this release.
- The Live scan fix was checked against saved captures only; very soft or
  blurred cards may need the manual capture button.
