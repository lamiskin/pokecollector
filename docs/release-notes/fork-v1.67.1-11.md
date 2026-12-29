<!-- Fork release 1.67.1-11 -->
<!-- release-coverage: #159, #160, #162, #163, #164, #165 -->

This release stops "Add all" in scan review from adding cards it should hold
back, makes scan review simpler and quicker to use, and makes loose copies easier
to find and delete.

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

**Choosing what counts as a duplicate**

- The Live scan setup sheet has a **Set aside duplicates** dropdown: Off, Exact
  printing (default), Same card in any printing, or Any card of the same
  Pokémon. The camera and scan review both follow it, and each card set aside
  says which match it was.
- The "already got this one" hold is separate and still works when this is Off.

![Set aside duplicates dropdown, desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/dropdown-desktop.png)
![Set aside duplicates dropdown, mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/dropdown-mobile.png)

**Loose copies**

- **Not in a list** now counts every copy that is not in a binder or Real Deck.
  Before, one filed copy hid all the loose copies of that card.
- Deleting from that view deletes from your collection, and only the loose
  copies. Copies in binders and decks stay.
- Removing cards from a binder offers **Also delete these copies from my
  collection**, off by default.
- The card window says how many copies are not in a binder or deck.

![Deleting loose copies from the collection, desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/loose-desktop.png)
![Deleting loose copies from the collection, mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/loose-mobile.png)

**Duplicates page**

- Split entries of the same printing are added together, so counts are no longer
  too low. The Collection duplicates filter counts the same way.
- A **Where** column links to the binders and decks holding each copy and shows
  how many are loose.

![Duplicates with the Where column, desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/duplicates-desktop.png)
![Duplicates with the Where column, mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-11/docs/release-notes/assets/fork-v1.67.1-11/duplicates-mobile.png)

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
- Deleted copies cannot be restored in the app. Copies linked to a product must
  be sold or unlinked first.
- Cards with no reprint or Pokémon details in the catalogue, including many
  Japanese cards, cannot match at the two looser duplicate settings.
- Summaries already saved with a wrong set or reason are not corrected.
- Screenshots use demo cards and generated placeholder artwork.
