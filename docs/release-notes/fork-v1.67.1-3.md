<!-- Fork release 1.67.1-3 -->
<!-- release-coverage: #88 #89 #90 #91 #92 -->

### Features

**Binder pages fit your screen.** On larger screens both pages now fit beside
the Not placed cards. A Fit page / Fit width switch brings back larger cards.
On phones the controls are more compact, so cards are visible straight away.

![Desktop binder with both pages beside the Not placed cards](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-3/docs/release-notes/assets/fork-v1.67.1-3/desktop-pages.png)

![Phone binder pages, selected card actions and page overview](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-3/docs/release-notes/assets/fork-v1.67.1-3/mobile.png)

**See changes before you make them.** Layout settings shows your pages before
and after a change, and Page overview shows the cards on each page.

![Layout settings comparing pages now and after saving](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-3/docs/release-notes/assets/fork-v1.67.1-3/desktop-layout-preview.png)

**Fill and move cards directly.** Tap an empty slot to fill it from Not placed
or your collection, or place cards one after another into the next empty slot.
You can move a card from its dialog, and undo a move or a removal from a binder.

**Keep a slot for a card you want.** Mark an empty slot as wanted, for one card
or any card of a Pokémon, with an optional finish and lowest condition. When you
get the card, the app offers to put it in the slot and clear your wishlist.

![Wanted cards shown faded in their binder slots](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-3/docs/release-notes/assets/fork-v1.67.1-3/desktop-wanted-slots.png)

![Adding a wish to an empty slot](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-3/docs/release-notes/assets/fork-v1.67.1-3/desktop-add-wish.png)

![Phone prompts for wanted cards after scans, trades and wishlist changes](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-3/docs/release-notes/assets/fork-v1.67.1-3/mobile-flows.png)

**Manage wishes from the Wishlist page.** Add cards there directly, see the
cards wanted in your binders, and use Got it when a card arrives.

**Sort Card Search by release date**, newest or oldest first.

### Fixes and changes

- The Card Search rarity filter shows only the rarity you pick, and lists every
  rarity in the chosen language's catalogue.
- Rarity sorts run from common to rare, with cards that have no rarity last.
  German names, and some French ones, count as the same rarity as the English.
- Lowering a count, switching prints, bulk removal, trading, and converting or
  deleting a binder now ask once when cards are in slots, instead of refusing.
- Add cards hides copies already used elsewhere until you choose Show
  unavailable, and skips the quantity step when each card has one free copy.
- "All slots are occupied" no longer appears while a binder has empty slots.
- Location links in public binders now close the card dialog and show the slot.

### Limitations and notes

- **Public binders show wanted cards by default.** You can turn this off for
  each binder on the Card Lists page.
- Startup adds a table for wanted cards and a column on binders. Back up before
  upgrading.
- Changing the grid size still returns every placed card to Not placed.
- "Any card of a Pokémon" wishes only match cards with Pokédex data in the
  catalogue.
- New binder and wishlist labels are English only.
