<!-- Fork release 1.67.1-12 -->
<!-- release-coverage: #167, #168, #169, #170, #171, #172, #174, #175 -->

This release gives scan review a new layout on phones, lets you undo adds and
dismissals, and makes confirmation dialogs easier to read.

### Fixes and changes

**Scan review on a phone**

- Review uses tabs with live counts, and **Needs review** opens first, so cards
  are visible straight away.
- Tap a card to compare it with your photo, and tap a picture to zoom.
- **Add all** and Undo sit in a bar at the bottom. Auto-approved shows four
  cards per row.
- Messages no longer block taps. Desktop review keeps its layout.

![Needs review on a phone](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-12/docs/release-notes/assets/fork-v1.67.1-12/phone-review.png)
![Compare sheet](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-12/docs/release-notes/assets/fork-v1.67.1-12/phone-compare.png)
![Auto-approved](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-12/docs/release-notes/assets/fork-v1.67.1-12/phone-auto-approved.png)

**Undo and restore**

- Adds and dismissals can be undone from a bar that stays on screen.
- Dismissed scans can be restored later, and dismissing no longer asks first.

![Undo after Add all](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-12/docs/release-notes/assets/fork-v1.67.1-12/undo-add-all.png)

**Scans and Card Lists**

- A failed load says so and offers Retry instead of looking empty.
- Rename and Delete are visible on touch screens, and the delete message says
  what is removed.
- Each pending scan shows its date, time and card count.
- **Add all** shows the condition, finish and destination it will save.
- The scan summary links to where the scan was filed, and labels unconfirmed
  cards as possible matches.

**Dialogs**

- Confirmations show counts and places as rows, and each consequence on its own
  line.
- Pressing Escape right after closing an enlarged picture closes the dialog
  behind it.

![Removal confirmation with counts as rows](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-12/docs/release-notes/assets/fork-v1.67.1-12/confirm-rows.png)

**Other**

- Restarting the app no longer waits for a whole price sync, and prices already
  fetched are kept where possible.
- The PDF export shows Eastern European and Greek letters instead of black
  boxes.
- Advanced Holo effects load from the app's own address.

### Limitations and notes

- No database changes; existing data is unchanged.
- **Advanced Holo needs a proxy route** from `/api/holo/` to the publisher, as
  described in `docs/FORK_DEPLOYMENT.md`. Addresses without it show no effects.
- Cards added before this release cannot be undone automatically.
- The phone layout has not yet been tried on a real phone.
- Some new strings are English only.
- Screenshots use demo cards and generated placeholder artwork.
