<!-- Fork release 1.67.1-4 -->
<!-- release-coverage: #95 #96 -->

### Features

**Choose what fills a wanted slot.** Pick a card for an empty binder slot, then
choose what else would do:

- only this card
- any card with the same name
- any normal card of that Pokémon, leaving out ex, GX, V and other special kinds
- any card of that Pokémon
- cards you choose yourself

More options adds any card of that Pokémon from the same set, or only its
special cards. The next slot starts on the preset you used last.

![Presets for what would fill a wanted slot](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-4/docs/release-notes/assets/fork-v1.67.1-4/mobile-presets.png)

![Choosing which cards will do on a phone](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-4/docs/release-notes/assets/fork-v1.67.1-4/mobile-choose-cards.png)

![A wanted slot that several cards would fill](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-4/docs/release-notes/assets/fork-v1.67.1-4/desktop-group-slot.png)

### Fixes and changes

- Fitted binder pages no longer scroll when there is nothing more to see. On
  wide screens they keep their size when you choose Arrange or select a card.
- Fit width keeps a wider, more readable Not placed column.
- On wide screens, Fit page, Fit width, Arrange and Undo sit next to Layout
  settings.

![Arranging with a card selected, at full page size](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-4/docs/release-notes/assets/fork-v1.67.1-4/desktop-arrange.png)

### Limitations and notes

- Startup adds two columns for wanted cards. Back up before upgrading.
- Only "Only this card" adds the card to your wishlist. Other presets show once
  under Wanted in binders and get no price alerts.
- Presets also cover printings added to the catalogue later. A list you choose
  yourself is fixed and holds up to 60 cards.
- Public binders that show wanted cards also show visitors the preset or the
  chosen cards.
- Full-art versions, Prime, SP, Radiant and Star cards count as normal cards.
- The new labels are English only.
