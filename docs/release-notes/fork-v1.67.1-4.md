<!-- Fork release 1.67.1-4 -->
<!-- release-coverage: #95 #96 -->

### Features

**Let several cards fill one wanted slot.** An empty binder slot can now wait
for any of several cards. Pick a card, then add every printing with the same
name in one tap, or choose the cards yourself.

![Choosing which cards will do on a phone](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-4/docs/release-notes/assets/fork-v1.67.1-4/mobile-choose-cards.png)

![A wanted slot that four cards would fill, one of them owned](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-4/docs/release-notes/assets/fork-v1.67.1-4/desktop-group-slot.png)

**Leave out ex, GX and V cards.** A slot waiting for any card of a Pokémon can
be limited to normal cards. Full-art versions of normal cards still fit, and
future sets are covered.

![The Normal cards only option](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-4/docs/release-notes/assets/fork-v1.67.1-4/mobile-normal-only.png)

### Fixes and changes

- Fitted binder pages no longer scroll when there is nothing more to see. On
  wide screens they keep their size when you choose Arrange or select a card.
- Fit width keeps a wider, more readable Not placed column.
- On wide screens, Fit page, Fit width, Arrange and Undo sit next to Layout
  settings.

![Arranging with a card selected, at full page size](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-4/docs/release-notes/assets/fork-v1.67.1-4/desktop-arrange.png)

### Limitations and notes

- Startup adds two columns for wanted cards. Back up before upgrading.
- A slot with several cards shows once under Wanted in binders. Its cards are
  not added to your wishlist, so they get no price alerts.
- A slot can wait for up to 60 cards. Public binders that show wanted cards also
  show visitors the full choice.
- Prime, SP, Radiant and Star cards count as normal cards.
- The new labels are English only.
