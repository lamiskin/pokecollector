# frontend/src/components/binders/

## Responsibility

This folder hosts physical binder layouts, card-location links, and CSV import.
`BinderCsvImportModal` is a **presentational modal** that
onboards the user onto the CSV-import flow: it explains the expected column
schema, offers a downloadable template, and exposes the two actions (choose a
file / download the template). It does **not** own the file input, the upload,
or the API call — those live in the parent pages. It is the "explainer and
gateway" between the user and the binder CSV import endpoint.

## Design

### Physical pages and locations

- `BinderLayoutPanel` is the private integration boundary: a fresh React Query
  layout snapshot, revision-checked move/layout/undo mutations, Cards/Pages URL
  state, conflict refresh, and layout settings. `BinderDetail` retains ordinary
  gallery, membership editing, allocation, and card-detail behaviour.
- `BinderWishForm` picks what an empty slot waits for: a card or a species, then a
  preset (this card, its name, its Pokémon, normal or special cards, its set, or a
  hand-picked list shown by `BinderWishChoices`). It remembers the last preset.
- `BinderWorkspace` is shared by private and public pages. It receives snapshots
  and optional mutation callbacks; it does not fetch. Exported `BinderPage`
  renders all 9/12 numbered pockets, including gaps, through card-system artwork;
  each page carries an uppercase heading and an occupancy meter. Pocket artwork
  mirrors a collection tile: the copy's variant drives the holo/first-edition
  effect and a variant pill (with quantity deliberately suppressed — a pocket is
  one copy), and private view routes through `CollectionCardDisplay` so the
  owner's photo and its badge follow the normal preference rules. Public view
  uses `CardDisplay` and a sanitized snapshot, so no photo wrapper, scan flag or
  variant marker can appear. Only occupied pockets (or every pocket while
  arranging) are buttons, so browsing and the public page never expose empty
  controls. *Fit page* (default from 700px) sizes pages from the window height
  left under the controls, so the whole spread is on screen, and gives spare
  width to the tray; *Fit width* fills the column and gives the tray at most half
  of that spare width. Fitted pages cancel the shell's bottom padding, so there is
  nothing left to scroll. The choice is remembered per browser. From 1100px
  (`WIDE`) the fit, Arrange and Undo controls are portalled into the panel's top
  row beside *Layout settings* (`controlsSlot`); narrower and public views keep
  them in the toolbar. Container width determines readable two-page spreads versus
  one-page viewing; `layout.first_page_single` makes page 1 stand alone and
  pairs 2|3, 4|5 afterwards (see `utils/binderLayout.js`). A single visible page
  (the cover, or a lone final page) is sized to one page and centred in the
  spread column — there is no decorative facing panel. The Not placed tray is
  alongside wide workspaces or expandable below a page, and doubles as a drop
  zone for returning a placed copy.
- Phones (below `sm`) keep the controls to four short rows: title with *Add* and
  a "More actions" sheet, view switch, page navigation, and find/Arrange.
  Arranging swaps find for *Next empty slot*; the gesture hints are screen-reader
  text only there.
- The tray names set, number, printing and condition (`withPrintDetails` joins
  them from the card list; the layout snapshot has none) and its filter matches
  set and number too. Placing a tapped tray copy selects the next one
  (`nextTrayEntry`), and *Place in next empty slot* / *Next empty slot* use
  `nextEmptySlot`; a drag never advances the selection. `onEdit` opens the
  collection editor from tray rows and the selection bar. `BinderMiniGrid` draws
  miniature pages for the overview and the layout preview.
- Arrange mode separates browsing from selection. Its gestures are advertised
  as three hint chips (select-then-slot, drag, hold-arrow paging) with the full
  sentence kept for assistive tech. One-copy tap/place, a spatial destination
  grid (page selector plus real pockets, with the source's own slot marked as
  current and not selectable), deliberate dwell paging, occupied destination
  confirmation, save/error status, and conflict-safe Undo share one mutation
  path. A placed copy is dragged by the whole card with a mouse (`draggable` on
  the pocket action button) and by the grip on touch (pointer events with
  `touch-action: none` on the grip alone, so the card body still scrolls); the
  grip stays visible as the affordance and the mouse cursor is `grab`. Tray rows
  are whole-row mouse drag sources too. While a copy is held, a fixed,
  `pointer-events: none` card ghost follows the pointer and tilts with the
  horizontal direction of travel, the source pocket and tray row dim, and the
  current pocket or tray target is highlighted; reduced motion keeps the lift
  and shadow without rotation. The tray accepts drops from both drag paths with
  the same return-to-tray mutation and saved flash, and its dragover handling
  stops the filter input from ever receiving the drag payload. Grips keep a 44px
  hit area while showing a smaller chip, and the destination pocket flashes
  after a successful save. Native buttons support keyboard moves and arrow-key
  slot focus; the chooser's grid supports arrow keys too. Entering Arrange
  or selecting a card never resizes fitted pages on a wide workspace: the hints
  and *Next empty slot* replace the tray's help text, and the selection bar sits
  in the toolbar in place of the search (beside it from 1650px). Otherwise the
  selection bar is fixed (the app shell's overflow makes `sticky` inert): bounded
  and centred over the pages column, its measured insets keep it clear of the
  shell padding and the side tray, it is hidden while a copy is held, and the
  workspace reserves scrollable space beneath it so no pocket is trapped behind
  it.
- Removal is an explicit action, never a drop target: dropping on Not placed
  already means "keep this copy in the binder, just unplaced". The selection bar
  adds a destructive-toned **Remove…** control (private view only) and carries no
  cross-breakpoint order utilities: `Move to…` → `Return to Not placed` →
  `Remove…` is both the DOM and the rendered sequence, wrapping on a phone as
  Move | Return and then a full-width Remove, so Tab never jumps against the eye.
  `BinderRemoveDialog`
  follows the chooser's rhythm: the card row repeats the copy's position plus its
  counts in this binder and in the collection, then whole-row actions carry their
  own consequences. *Remove from this binder* takes one copy out of the binder
  (the last copy leaves the binder). *Remove from collection* renders only for an
  entry linked to owned inventory (`collection_item_id`), is danger-styled, and
  needs a second focused step before it deletes one owned copy; that step opens
  with focus on **Back** and stacks Back above the delete on phones, so a second
  Enter can never confirm the delete. A product-linked
  last copy is refused by the server, and its `detail` is surfaced inside the
  dialog with a hint to re-select after a stale revision. The binder only changes
  from the returned snapshot (invalidate the `binder-cards` prefix, `binders`,
  `card-locations`, plus `collection` when an owned copy went); nothing is
  removed locally, and Arrange receives focus afterwards. Save, undo and error
  outcomes are toasts; a saved move carries its own Undo.
- `BinderLayoutSettings` requires a server preview before saving. The preview's
  revision and exact affected placement IDs accompany confirmation; geometry
  changes and disabling pages return occupied copies to Not placed, never repack.
  Preview is a review step: its own footer keeps Update preview, a neutral or
  warning-toned summary, and a separately labelled save button.
  `BinderLayoutComparison` draws the current and resulting pages side by side
  from the snapshot and the server's affected IDs, outlining cards that leave. The
  first-page-single option is presentation only, so it is sent with both the
  preview and save bodies and never adds to the affected list.
- `CardLocations` fetches all placed copies and grouped unplaced memberships for
  card dialogs. A public handle switches to the anonymous public client; private
  collection dialogs additionally scope by collection item. Links carry expected
  card/membership and placement identity, not coordinates alone, and show the
  location as a compact pill beside the binder name.
  Private rows add a sibling remove control that takes exactly one copy out of
  that binder (destructive confirm naming the binder, and the pocket for a placed
  copy); it uses the explicit copy-removal route without a layout revision, keeps
  the collection copy, and refetches the panel from the server. Rows keep the
  binder link as the tap target; the button is never nested inside it, and the
  public view renders no removal at all. The non-compact owner view states how
  many owned copies are not in a binder or deck from the same scoped response;
  public handles never expose that count.
  Ordinary binders without layouts retain Cards view; linked unplaced entries
  receive an explicit explanation and an action opening the associated card.
- `utils/binderLayout.js` owns spread calculations, translated interpolation,
  location URLs and safe stale-target resolution. `visibleBinderPages` takes the
  layout's `first_page_single` flag: off pairs odd|even (1|2, 3|4), on shows page
  1 alone and pairs even|odd (2|3, 4|5); neither manufactures a page. Fresh
  snapshots resolve moved targets before focus/highlight; ambiguous remaining
  copies get explicit links.
- `binder-layout.css` adds themed pockets (sleeve sheen, dashed empty recess),
  page headers and occupancy meters, selection/focus states, a destination grid,
  a short directional page reveal and a save flash. Reduced motion disables
  workspace motion and chooser transitions. Shared `Modal`/`ConfirmDialog`
  provide focus trapping and responsive overlays.
- Public callers provide sanitized snapshots and no mutation callbacks. Public
  artwork never passes through private collection-photo wrappers.

### CSV import

- **Pure presentation, no data fetching.** The modal receives everything it
  needs as props and renders against them; it holds no local state beyond the
  markup. This keeps it reusable across three distinct list contexts.
- **`listType` drives content, not behaviour.** The single component adapts its
  copy to the list type via a small key-selection map:
  - `'deck'` → `binderTypes.csvImportDeckDescription/Behavior`
  - `'collection'` (default) → `binderTypes.csvImportCollectionDescription/Behavior`
  - anything else (the wishlist case, passed as `'planned'`) →
    `binderTypes.csvImportWishlistDescription/Behavior`
  The `isCollection` flag additionally gates a `printingDetails.csvHelp` hint.
- **Schema lives in one place.** `BINDER_CSV_IMPORT_HEADER` is the single
  source of truth for the accepted column order, exported for reuse, and
  rendered verbatim in the modal so the user sees the exact expected header.
- **Template is client-side only.** `BINDER_CSV_IMPORT_TEMPLATE` is a one-row
  sample (a `BLK/057/Holo` example) downloaded via `downloadBinderCsvTemplate`,
  which builds a `Blob`, creates an object URL, clicks a temporary anchor, and
  cleans up — no server round-trip.
- **Controlled by callbacks.** `onChooseFile`, `onClose`, `onDownloadTemplate`
  and the `isImporting` flag are all injected. This is a classic
  "dumb component + smart parent" split: the modal cannot trigger the file
  picker or mutation itself; the parent wires `onChooseFile` to a hidden
  `<input type="file">`.
- **Responsive sheet/modal pattern.** On mobile it renders as a bottom sheet
  (`fixed bottom-0`, rounded top, drag-handle strip, `max-h-[90dvh]`); on
  `md:` and up it becomes a centered dialog (`max-w-lg`, full border). The
  backdrop click closes, while the panel stops propagation.

## Flow

1. A parent page sets a `showCsvImportModal` state to `true` (from an "Import
   CSV" button).
2. The modal renders its header, the two action buttons, and the three
   help sections (card code format, column list, allowed/default values),
   plus an error-behaviour warning.
3. The user clicks **Choose CSV file** → `onChooseFile()` → the parent calls
   `csvInputRef.current?.click()` (or `fileInputRef` in `BinderDetail`) on a
   hidden file input.
4. The file input's `onChange` reads `event.target.files[0]` and calls the
   parent's `importMutation.mutate(file)`, then clears the input value so the
   same file can be re-selected.
5. `importMutation.mutationFn` calls `importBinderCsv(id, file)`, which builds
   `FormData` and `POST`s to `/binders/{id}/import-csv`.
6. While pending, `isImporting` disables the Choose button and swaps its label
   to `importingCsv`.
7. On success the parent shows a toast from the returned summary
   (`added`/`updated`/`skipped`/`failed`/`errors`), invalidates the relevant
   React Query caches, and closes the modal by clearing the show state.
8. The **Download template** button is independent and always available; it
   triggers the client-side blob download without touching the mutation.

## Integration

- **Pages** (`frontend/src/pages/`):
  - `BinderDetail.jsx` — imports the component plus `downloadBinderCsvTemplate`.
    Passes `listType={isWishlist ? 'planned' : 'collection'}`, wires
    `onChooseFile` to `fileInputRef`, and supplies `isImporting` from its
    `importMutation`. Its `importMutation` posts to the current binder and, on
    success, invalidates `binder-cards`, `binders`, and TCGDEX filter-language
    caches before closing.
  - `DeckEditor.jsx` — reuses the same modal with `listType="deck"` (a planned
    deck), wiring `onChooseFile` to its own `csvInputRef` and `isImporting` from
    its own `importMutation` (which targets `deckId`). It does not pass
    `onDownloadTemplate`, so the component falls back to its default
    `downloadBinderCsvTemplate`.
- **API** (`frontend/src/api/client.js`):
  - `importBinderCsv(binderId, file)` → `POST /binders/{binderId}/import-csv`
    with `multipart/form-data`; returns the per-row summary object.
  - `exportBinderCsv(binderId)` → `GET /binders/{binderId}/export-csv` as a
    blob; the sibling of the import flow (not rendered by this modal).
- **Backend** (`backend/api/binders.py`):
  - `POST /{binder_id}/import-csv` validates the `.csv` extension, size and
    UTF-8 encoding, accepts several historical header variants
    (`BINDER_CSV_COLUMNS*`, `BINDER_CSV_PHYSICAL_COLUMNS*`, `BINDER_CSV_LEGACY_COLUMNS`),
    enforces row limits, and returns `added/updated/skipped/failed/errors`
    counts plus per-row error strings. It rejects `physical_deck` binders
    (must convert to planned first) and takes row locks for collection binders.
- **i18n** — all visible strings go through the `t` translation function under
  the `binderTypes.csvImport*` and `common.*` namespaces; the modal itself
  holds no hard-coded user-facing copy beyond the raw column header.
