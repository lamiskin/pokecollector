<!-- Fork release 1.67.1-15 -->
<!-- release-coverage: #190 #191 #192 #193 -->

This release fixes where **Sort new cards** and **Organise my cards** file
some families, and makes adding and selecting many cards easier.

### Features

- **Fossils:** a species fossil such as Antique Jaw Fossil is filed as the
  first step of its family, so Jaw Fossil, Tyrunt and Tyrantrum form a full
  column. Spare fossils, and fossils with none of their Pokémon, stay with
  Items.
- **Optional Regional forms section:** Alolan, Galarian, Hisuian and Paldean
  Pokémon can get their own pages. It is off by default.
- **Adding cards is its own mode:** the binder's own cards are hidden until
  you press Close, and the picker has Select all and Clear.
- **Shift-click** selects everything between two cards in binders, decks,
  Collection, Sets, Card Search, Wishlist and Products.

![Add cards mode on a phone](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-15/docs/release-notes/assets/fork-v1.67.1-15/add-cards-mode-phone.png)

### Fixes

- A family is no longer treated as belonging to whatever page one of its
  cards happens to sit on; the page must match that card's printed colour.
- Adding more than 60 cards to a binder no longer fails part way. Up to 500
  can be added at a time.

### Limitations and notes

- Only English fossil names are recognised.
- After upgrading, run Organise with both the binder holding the fossils and
  the binder holding their Pokémon as sources.
- No schema change in this release.
- The screenshot uses demo data.
