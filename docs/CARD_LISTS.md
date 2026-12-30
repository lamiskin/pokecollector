# Card Lists and Decks

PokéCollector uses one Card List system for collection organization and deck
building. Binders, Planned Binders, Planned Decks, and Real Decks share the
`binders` and `binder_cards` tables and the same frontend building blocks.

## List types

| UI type | `binder_type` | Purpose | Uses owned-copy allocation? |
| --- | --- | --- | --- |
| Binder | `collection` | Physical cards placed in a binder or other location | Yes |
| Planned Binder | `wishlist` | A future collection project that may include missing cards | No |
| Planned Deck | `deck` | A deck list that may exceed current ownership | No |
| Real Deck | `physical_deck` | A built deck containing exact owned copies | Yes |

Planned rows reference the localized catalogue `Card.id` and store a required
quantity. A physical Binder represents each allocation with a row linked to the
exact `CollectionItem`; a Real Deck keeps its requirement rows and stores exact
allocations as additional linked rows. Quantity totals and unique-card totals
are reported separately.

## Shared allocation rules

Physical Binders and Real Decks draw from the same inventory capacity. One
owned copy cannot be assigned to multiple physical lists. Allocation checks are
user-scoped, row-locked, and performed in a consistent order so concurrent
requests cannot over-allocate the same collection row.

Planned Binders and Planned Decks do not reserve cards. Their shortages compare
required quantities with owned quantities and copies already reserved in other
physical lists.

Deleting a physical list or converting a Real Deck back to a Planned Deck
releases its allocations; it does not delete cards from the collection.

## Binder workflows

Binders support:

- adding exact owned collection rows;
- Planned Binder catalogue entries and requested quantities;
- switching an entry to an equivalent printing;
- removing one selected copy from the physical workspace, optionally deleting the matching owned collection copy in the same step (a last copy linked to a product is refused);
- previewing and applying equivalent-print optimization;
- sending one entry or all missing entries to the global Wishlist;
- converting a Planned Binder into a physical Binder when the required copies
  are available;
- converting a physical Binder back into a Planned Binder and releasing its
  exact-copy allocations;
- creating or populating a physical Binder from every available owned card in
  a set; and
- CSV import/export.

A collection Binder or Deck may be shared publicly only when the administrator
enables public profiles, its owner publishes a public profile, and that
individual list has `is_public=true`. Existing Decks and every newly created
list are private by default. A Deck containing a private custom card cannot be
shared, and a private custom card cannot be added while the Deck is public.

The global Wishlist has a separate profile-wide visibility setting:

- **Private** (default) never shares Wishlist data.
- **Trade matches** lets authenticated comparisons use only relevant matches;
  it never returns the complete Wishlist.
- **Public wishlist** exposes a paginated, searchable and filterable catalogue
  projection at `/u/:handle/wishlist`.

Public Wishlist responses contain card identity, artwork, set, number, rarity,
language, requested quantity, and date added. Alert thresholds, notification
history, internal row IDs, owner photos, and private custom cards are excluded.
Market values and price sorting follow the profile's separate public-values
preference.

## Sorting new cards

The optional **Sort new cards** feature (`sort_cards_enabled`, off by default)
guides a newly scanned pile into marked physical binder pages. Turning it off
leaves binder lists, layouts, public payloads and Live scan behaviour as they
were; `/sort/*` redirects to `/binders`.

### Sections and room

Each collection Binder can mark pages with one section (Grass, Fire, …,
Supporters, Items, Energy) and can be protected: cards in a protected binder
still count as owned but are never swapped out. Marking never moves cards and
unmarked pages are never filled. The Sections screen also shows **Room to grow**:
for the ten Pokémon types it counts free whole-family places from the same
family-shape rules as sorting, compares them with the chosen target (4, 8 or 12
families per type), warns about low types and offers the next empty spare page
for a type when one exists. When no spare page is left, the warning points to
the existing **Add a binder** create form. The setup screen saves the same room
target with the starting binder, Singles box, finish and condition.

### Guided sort

Setup saves `{holdBinderId, boxBinderId, variant, condition, room}`. A sort
starts a scan job with `POST /api/sort/jobs/{job}/begin`; the guided screens
settle uncertain scans first, ask only about finish/compare/copy/trainer/unknown
questions that change the answer, and then file the cards into the starting
binder through the normal scan resolve-and-add flow. Planning freezes a list of
`swap`, `put`, `move` and `box` tasks for the pile, with optional spare-page
acceptance. A changed task is flagged until re-planned for that unit.

Ticking a task moves real copies in one transaction with the same locking order
as scan undo (user allocation lock, job, binders by id, collection rows). Swaps
are two moves in that one transaction, so a failure between them leaves both
binders unchanged. Untick is available only while every touched row, pocket and
ticked copy is unchanged; it restores deleted `binder_cards` rows with their
original id and `added_at`, restores dropped wishes and removes only unchanged
wishes the tick created. Untick is refused, with nothing changed, if the target
page lost its section mark, a later tick touched the same binder/card, a wish
for another member now occupies the target pocket, or the copy cap of 99 would be
exceeded. Missing family members create normal (base form) or name (regional)
wishes in their reserved pockets; owned members and protected copies are
skipped. **Finish** closes the sort: unticked cards stay in the starting binder
and ticks remain recorded but can no longer be undone from the list. **Stop this
sort** stops it instead: the sort is listed again and can be restarted from its
current choices, plan and ticks, or finished later. Whole-pile undo, inserting
pages, moving whole sections and offline sorting are not part of this feature.

## Adding a set selection

On a set page, **Select cards** lets you add selected cards to the Wishlist or an
existing/new Binder. Open **Review selected**, then use the arrow beside
**Add to collection** to choose Wishlist or Binder. **Select filtered** also works with the Missing or Owned
filter. Planned Binders accept missing cards. Collection Binders require an
explicit owned collection entry for every selected card. Adding to these lists
never creates ownership or changes existing destination quantities.

The same operation is available through authenticated
`POST /api/sets/{set_id}/selection`. Use the localized set and card IDs returned
by the catalogue APIs, and send an `Idempotency-Key` header when you may need to
retry a lost response, particularly when creating a Binder. Reuse the same key
and identical request for that retry; changing the payload with a used key
returns HTTP 422 (`idempotency_key_reused`).

```json
{
  "target": "binder",
  "new_binder": {"name": "My set plan", "binder_type": "wishlist"},
  "items": [{"card_id": "sv01-001_en"}, {"card_id": "sv01-002_en"}]
}
```

For an existing Binder, replace `new_binder` with `binder_id`. For a collection
Binder, set its type to `collection` and include the exact `collection_item_id`
for each item. For the global Wishlist, use `target: "wishlist"` and omit both
Binder fields and collection-entry IDs. Requests accept 1 to 500 distinct cards.

The complete selection is validated before any list entries or a new Binder
are written. An HTTP 409 blocker response contains `detail.changed: false` and
`detail.blockers`, each with the affected card/Binder ID and a `reason` such as
`choose_owned_copy` or `no_unallocated_copies`. Resolve the listed blockers and
submit a corrected request. Success returns `added`, `skipped`, both card-ID
lists and `binder_id` when applicable. Already-present entries are skipped,
not incremented; physical Binder entries are identified by their exact owned
collection entry.

## Deck workflows

Decks use target sizes of 20, 40, or 60 cards (60 by default) and formats
`Standard`, `Expanded`, `Unlimited`, or `Casual` (`Casual` by default).

The editor provides:

- catalogue search and quantity editing;
- owned, available, reserved, and shortage counts per entry;
- composition totals for Pokémon, Trainer, Energy, and other cards;
- deck-size validation, at least one Basic Pokémon, and the four-copy limit by
  card name (Basic Energy is exempt);
- Standard legality checks using regulation/printing equivalence metadata;
  Expanded and Unlimited legality are reported as unavailable rather than
  guessed;
- opening-hand/draw/prize probability calculations;
- duplicate-as-new-plan behavior; and
- side-by-side deck comparison.

A Planned Deck converts atomically to a Real Deck only if every required copy
is owned and unassigned. The conversion reserves exact collection rows. A
duplicate is always a new Planned Deck; the source Real Deck keeps its physical
allocations.

The `/decks` and `/decks/inventory` frontend paths redirect to `/binders`, where
all lists are managed. `/decks/:deckId` opens the Deck editor and
`/decks/compare` opens comparison. The `/api/decks` compatibility API provides
Deck-specific CRUD, conversion, validation, allocation, comparison, and
probability responses.

Shared Planned and Real Decks appear under `/u/:handle/decks`; their details are
available at `/u/:handle/deck/:deckId`. The public projection reuses Deck
composition, rules validation, analytics, and probability calculations, but
omits collection ownership, shortages, exact allocations, conditions, purchase
prices, and collection-row IDs.

## Printing identity and details

A list entry points to a specific localized printing, not just a translated
card name. Equivalent-print tools deliberately control when another printing
may be substituted.

Reusable printing-detail tags are owner-scoped labels for properties not
represented by the fixed variant field, such as signed, stamped, altered, or a
known misprint. The same tag records can be attached to collection copies,
product-card history, product ledger entries, and trade items so those physical
details survive lifecycle changes.
