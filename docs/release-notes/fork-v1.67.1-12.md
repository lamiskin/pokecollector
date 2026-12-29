<!-- Fork release 1.67.1-12 -->
<!-- release-coverage: #167, #168, #169, #172 -->

This release lets scan review undo adds and restore dismissed scans, makes scan
and Card List feedback clearer, stops a price sync from holding up a restart,
and lets self-hosted installations show Advanced Holo effects on their own
domain.

### Features

**Undo and restore in scan review**

- Adding, "Add all", "Add selected" or dismissing a scan can be undone from a
  bar that stays on screen, including in full-screen review on a phone.
- Dismissed scans can be restored later from the scan or its summary, and
  dismissing no longer asks for confirmation first.
- Each add records the collection copies, binder copy and deck plan change it
  made. Undo reverses exactly those, and refuses with a reason if those copies
  have since changed, moved or been linked to a product.
- A restored scan keeps the condition, finish, destination and "Not this one"
  choices made on the page.

![Undo after Add all in scan review, desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-12/docs/release-notes/assets/fork-v1.67.1-12/undo-desktop.png)
![Undo after Add all in scan review, mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-12/docs/release-notes/assets/fork-v1.67.1-12/undo-mobile.png)

### Fixes and changes

**Scans, review and Card Lists**

- Scans and Card Lists now say when they could not load and offer Retry instead
  of looking empty. A failed reviewed-scans load has its own message and no
  longer hides pending scans.
- Card List Rename and Delete actions are visible on touch screens with 44 px
  targets, and appear on hover or keyboard focus with a mouse. The delete
  message says what is removed and that owned cards stay; long names wrap to
  two lines.
- Each pending scan in the inbox shows its date, time and card count.
- **Add all** shows the condition, finish and destination it will save.
- The scan summary links to the scan's binder, deck or collection, and labels
  unconfirmed cards "Possible match".

**Price syncs and restarts**

- Stopping the app no longer waits for a whole price sync. Stop signals ask
  active syncs to stop before the next card, prices and price history are saved
  every 20 cards in one short transaction, and syncs left marked as running are
  marked as interrupted at startup. The backend stop limit goes from 10 to 30
  seconds.

**Advanced Holo on self-hosted domains**

- Self-hosted installations can show approved Advanced Holo effects on their
  own domain. The frontend now loads the published effect catalogue, manifests
  and assets from the app's own address (`/api/holo/...`); the deployment
  proxies that path to the public publisher. Effect selection, fingerprint
  checks and rendering are unchanged.

### Limitations and notes

- Cards added before this update have no undo record, so they cannot be undone
  from scan review. Undo has not been run against PostgreSQL yet.
- Some new scan-review and Card List text is English only. Other languages
  still show the older Add all hint, and a catalogue-derived finish appears as
  "default finish" because it is looked up when the card is added.
- The scan summary links to where the scan is filed now; individual cards may
  have been filed elsewhere, and the summary says so.
- A price-sync request already in flight can still take up to 30 seconds for
  TCGdex or 70 seconds for Suruga-ya to finish; batches already saved are kept.
  Full syncs, the artwork sweep, the Pokédex backfill and the recognition
  catalogue update do not check the stop signal yet.
- Self-hosted Advanced Holo effects require a trusted HTTPS origin (or
  localhost) and a proxy route for `/api/holo/`. Without that route the cards
  keep their standard appearance.
- No database or schema changes. Screenshots show the undo bar; the other
  changes are small label, layout and action changes described above.
