<!-- Fork release 1.67.1-13 -->
<!-- release-coverage: #178 -->

This release adds **Sort new cards**, a guided way to put a scanned pile into
your binders. It is off by default; turn it on in Settings.

### Features

**Sort new cards**

- Mark which binder pages hold each section, and which binders are never
  swapped from.
- A card is kept only if it is new or better than yours (rarity first, then
  finish). The card it replaces goes to your holding binder; nothing is deleted.
- Families are placed together. Lone cards wait in your Singles box, and wishes
  are added once a card reaches a binder.
- Tick each move as you make it, and undo it if needed. A stopped sort can be
  restarted.

![Binder sections](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-13/docs/release-notes/assets/fork-v1.67.1-13/binder-sections-phone.png)
![Which card to keep](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-13/docs/release-notes/assets/fork-v1.67.1-13/which-prefer-phone.png)
![Tick list](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-13/docs/release-notes/assets/fork-v1.67.1-13/tick-list-phone.png)

### Fixes and changes

- The scan list keeps working with the new scan data on PostgreSQL.

### Limitations and notes

- A better copy may take your copy's pocket even on an unmarked page. Unmarked
  pages never receive other cards and are not rearranged.
- Scanning for a sort uses Live scan, which needs HTTPS or localhost.
- Japanese name matching can miss or misname some cards.
- Sorting text is English only.
- New database columns are added at startup, including after restoring an older
  backup. If a restore reports an upgrade error, restart the app.
- Not yet tried with a real camera or a real collection.
- Screenshots use demo cards and generated placeholder artwork.
