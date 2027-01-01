<!-- Fork release 1.67.1-18 -->
<!-- release-coverage: #203 -->

This release makes filing sorted cards visual.

### Features

- Sort new cards and Organise show each binder spread by spread, with the
  pockets to fill glowing and a button to confirm the whole spread, followed by
  a check of cards staying or leaving.

  ![Organise spread with glowing pockets](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-18/docs/release-notes/assets/fork-v1.67.1-18/spread.png)

- Answered sorting questions collapse, uncertain scans can be compared side by
  side, and card thumbnails open full screen.

### Fixes and changes

- Exact duplicates are marked as duplicates instead of asking which to keep.
- The pocket shown while sorting now matches the pocket on the tick list, and a
  family card shows only its own pocket.
- A card is no longer compared with its own copy after it has been ticked.
- Questions and binder work follow a fixed order.

### Limitations and notes

- No schema change in this release.
