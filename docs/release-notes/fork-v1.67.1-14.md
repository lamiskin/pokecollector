<!-- Fork release 1.67.1-14 -->
<!-- release-coverage: #181 #182 #183 #185 #186 #187 -->

This release extends **Sort new cards** with everything learned from the
first round of sorting feedback, and adds a one-off **Organise my cards**
pass for cards you already own. Sorting itself stays off by default.

### Features

**Sorting by the card's own colour**

- Pokémon are filed by the colour printed on the card, not the video-game
  type: a Psychic Meloetta now goes to Psychic, a Darkness Spiritomb to
  Darkness, a Fire Reshiram to Fire.
- A family stays together under the colour of its earliest stage you own,
  and a family already on a reserved page keeps its section.
- A card with no colour in the catalogue asks you, and remembers your
  answer for that sort.

**Optional Special cards section**

- Turn on **Keep special cards separate** to give ex/V/GX, Double, Ultra,
  Hyper and Secret rares, Illustration and Special illustration rares,
  ACE SPEC and Pikachu Rare cards their own pages — for example in a
  top-loader binder that is never swapped from.
- Each kind has its own switch. Plain promos and ordinary rares stay with
  their family. Holos that are not automatic get one tick list per scanned
  pile. You keep the special copy and the ordinary copy.
- Pages marked **ex, V** count as Special cards while this is on, and go
  back when it is off.

**Optional Character Pokémon section**

- Hop's, Team Rocket's, Misty's and other owned Pokémon (including
  Japanese の names) can get their own section. Their ex and art copies go
  to Special cards or ex instead, and their Trainer cards stay with
  Supporters and Items.

**Ordered sections that are never pulled from**

- Mark pages as **Ordered** with a Pokédex range, such as Kanto 1–151.
  Cards in them are never moved out by a sort and the section never
  reflows.
- A new card fills its empty slot in Pokédex order; a better copy upgrades
  in place (the old copy goes to your holding binder, with the same
  ask-first as a protected binder). When a slot is taken by a different
  card, the sort asks: hold it, place it after the section, or skip it.

**Organise my cards**

- A one-off pass for cards you already own: choose source binders and
  sections, see a preview of where everything would go, then move cards
  one at a time from a tick list grouped by where they are now. Each tick
  is one move with undo, and you can stop and resume.
- Protected binders are never a source, sections without pages are
  untouched, no copy is ever deleted, and a pocket emptied by the list is
  not reused by the same list.

**Binder screens**

- Page sections can be set and seen inside a binder: a coloured label on
  each reserved page opens the sections dialog.
- On phones, the card-list edit form uses the full width, and on/off
  settings use the standard toggle with their dependent options hidden
  while off.

![Binder page section labels](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-14/docs/release-notes/assets/fork-v1.67.1-14/binder-sections-phone.png)
![Sort options](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-14/docs/release-notes/assets/fork-v1.67.1-14/sort-options-phone.png)
![Ordered section marking](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-14/docs/release-notes/assets/fork-v1.67.1-14/ordered-marking-phone.png)
![Organise tick list](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-14/docs/release-notes/assets/fork-v1.67.1-14/organise-ticklist-phone.png)

### Fixes and changes

- Pull request checks run much faster: the browser suites are split across
  parallel jobs, an older run is cancelled when a pull request gets a new
  push, and backend tests now run on pull requests too (they previously
  ran only at release).
- The known Fit width test flake is fixed.
- The organise preview lists ordered-section cards as "never moved".

### Limitations and notes

- Sorting and its new options are off by default; nothing changes for
  existing users until they are turned on.
- Organise cannot ask questions: cards it cannot place are left where
  they are with the reason shown.
- Sorting text is English only.
- No schema change in this release.
- Screenshots use demo cards and generated placeholder artwork.
