<!-- Fork release 1.67.1-11 -->
<!-- release-coverage: #159, #160, #162, #163 -->

This release stops "Add all" in scan review from adding cards it should hold
back, and makes scan review simpler and quicker to use.

### Fixes and changes

**Adding cards**

- **Add all** and **Skip all** now wait until ownership and set-aside checks
  have loaded. If a check fails, the page says so and offers Retry. Before
  this, "Add all" could add cards that should have been held back. Adding
  single cards still works while the checks load.
- A second copy of the same printing in one scan is now set aside as a
  duplicate, even when the camera did not flag it, so "Add all" no longer adds
  it. Live scan also checks for a duplicate again once a capture has a name.
- Set-aside rules now cover every card in a scan of more than 200 cards.

![Add all paused with a Retry button, desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/paused-desktop.png)
![Add all paused with a Retry button, mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/paused-mobile.png)

- Adding a card no longer waits for its photo. If a photo cannot be fetched or
  saved, the page offers a retry. A scan cannot be discarded while its photos
  are still saving.

- The quick add button shows the condition and finish chosen for the scan, such
  as "Add as NM · Holo". Before, it always named NM and the catalogue's default
  finish, although it saved the chosen ones.
- The add form starts on the chosen condition, finish and printing details, and
  a change made there is no longer replaced by an earlier bulk edit.

**Review**

- "Add as extra" is now **Allow extra copy**, and **Hold back** undoes it.
- The owned count on each scan is for its best match only.
- Cards stay in scan order within each group.

![Allowed extra copy with Hold back, desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/extra-desktop.png)
![Allowed extra copy with Hold back, mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/extra-mobile.png)

**Summary**

- A finished scan stays open on its summary instead of returning to the list.
- Repeated cards are labelled **Multiple copies**. **Duplicate** is kept for
  cards the camera flagged while scanning.
- Newly reviewed cards record the right set and reason.
- Adding cards to a reviewed scan reopens it with a new 14-day expiry. The
  reviewed scans list stays up to date and shows its dates.

![Scan summary with Multiple copies and Duplicate labels, desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/summary-desktop.png)

### Limitations and notes

- No database changes; existing data is unchanged.
- Duplicates already added from earlier scans are not removed.
- Summaries already saved with a wrong set or reason are not corrected.
- Screenshots use demo cards and generated placeholder artwork.
