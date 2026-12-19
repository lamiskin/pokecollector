<!-- Fork release 1.67.1-2 -->
<!-- release-coverage: #80 #81 #82 #83 #84 #487 #488 #493 #496 #497 #498 #500 #501 #502 #504 #505 #508 #515 #519 #520 #522 #523 #525 #527 #528 #529 #530 #532 #85 -->

### Features

**Act on cards from the binder.** Edit an owned card from its binder card
dialog, open any equivalent print you own and jump to its binder page and slot.
Jump links cover physical binders only, not Real Decks.

![Binder card dialog with the edit action](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-2/docs/release-notes/assets/fork-v1.67.1-2/edit-card.png)

![Equivalent prints with links to their binder slots](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-2/docs/release-notes/assets/fork-v1.67.1-2/prints.png)

**See Not placed cards properly.** Tap a Not placed thumbnail to view it full
screen, including while arranging. "Large images" makes each card fill the
column.

![Large Not placed images on desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-2/docs/release-notes/assets/fork-v1.67.1-2/tray-desktop.png)

![Large Not placed images on mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-2/docs/release-notes/assets/fork-v1.67.1-2/tray-mobile.png)

**Binders and decks keep finishes and quantities.** Each card appears once, with
finish-specific requirements and missing copies in its details, and planned
lists show progress on the card artwork.

**Scan with Anthropic Claude.** Use a personal API key once an administrator
enables the provider and approves a model.

**Printing details choose holo effects.** Cosmos, Striped and standard reverse
treatments stay separate collection entries, and published effects are
discovered automatically.

**More from upstream.** Scanner card-list destination and quick add, per-user
images for cards without official artwork, a filter for unfiled copies, and
recovery of artwork published after a set was synced.

### Fixes and changes

- Opening a publicly shared deck no longer fails.
- Purchase prices and sources are hidden on shared collections.
- Private custom-card artwork requires sign-in, and is kept offline per account.
- Sync rescheduling is admin-only, CSV exports neutralise spreadsheet formulas,
  and Telegram tokens are no longer exposed.
- Scanner completion, finish selection and Japanese/Korean name matching are
  fixed, as are rate limiting, database connection use, download recovery and
  several layout and focus problems.
- The app no longer sometimes fails to start under Podman.
- French translations and frontend dependencies are updated.

### Limitations and notes

- **Before upgrading:** the database password must be set and must not be the
  default. An existing default-password install has to rotate the PostgreSQL
  role password first, or startup is refused.
- The backend now listens only on the local machine by default.
- A local Compose override that lists `networks` for a service differently
  from the new base file can stop Compose from reading the configuration. Check
  the rendered configuration before upgrading.
- Database migrations add columns and a table, and replace one binder uniqueness
  rule. Back up first: rolling back after using finish-specific binder entries
  may need that backup.
