<!-- Fork release 1.67.1-5 -->
<!-- release-coverage: #99 -->

### Features

**Everything you want in one list.** The Wishlist page now shows wishlist cards
and wanted binder slots together. Show all of them, only those in binders, or
only those not in a binder. Switch between pictures and rows, and search by name
or set. The page remembers the layout you chose.

![The wishlist as pictures](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-5/docs/release-notes/assets/fork-v1.67.1-5/desktop-list-pictures.png)

![The wishlist as rows](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-5/docs/release-notes/assets/fork-v1.67.1-5/desktop-list-rows.png)

![The wishlist on a phone](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-5/docs/release-notes/assets/fork-v1.67.1-5/mobile-list-pictures.png)

**Wish for any card that fits, without a binder.** Add a wish now offers the same
presets as a binder slot, such as any normal card of a Pokémon or any card with
that name.

![Adding a wish for any normal card of a Pokémon](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-5/docs/release-notes/assets/fork-v1.67.1-5/mobile-wish-add.png)

### Fixes and changes

- Got it works on every entry. For a wish that several cards would settle, it
  asks which card you got, then offers to clear the wish if the card fits.
- A slot waiting for exactly a card on your wishlist is listed once, with that
  card.
- The wishlist count on the tabs includes wanted binder slots.

### Limitations and notes

- Startup adds one table for the new wishes. Existing data is not changed. Back
  up before upgrading.
- Quantities and price alerts still need one exact card. The set, rarity, price
  and alert filters show only exact cards.
- Adding one exact card takes one more tap, because the presets come first.
- Wishes for any card that fits are not shown on your public wishlist.
- The new labels are English only.
