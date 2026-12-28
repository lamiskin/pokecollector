<!-- Fork release 1.67.1-6 -->
<!-- release-coverage: #102 #103 #104 #105 #106 #107 #108 #109 #110 #111 #112 #113 #114 #115 #116 #117 #118 #120 #121 #122 #123 #124 #125 #126 #127 #128 #129 #130 #131 -->

This release fixes bugs in backups, imports, prices, trades and accounts.

### Features

- **Debug frame limits.** Live scan debug frames are stored only while Debug Mode
  is on, up to 2 GB and 30 uploads a minute per account. Change the size with
  `LIVE_SCAN_FRAME_QUOTA_MB`. Set `LIVE_SCAN_FRAME_RETENTION_DAYS` to delete old
  frames automatically; this is off by default.
- **Unfinished update warning.** If an update could not finish its database
  changes, administrators see a warning in Settings.

![Warning about an unfinished update](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-6/docs/release-notes/assets/fork-v1.67.1-6/unfinished-update.png)

### Fixes and changes

**Backups and imports**

- Restoring a full backup from Settings works again, including backups over
  100 MB.
- Settings makes clear that only full backups can be restored. New exports are
  refused on restore, and nothing is changed.
- Downloading a backup no longer leaves a copy on the server.
- Choosing a CSV file again after a timeout no longer adds its cards twice. Large
  imports have five minutes to finish and no longer hold up the rest of the app.

![The export warning in Settings](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-6/docs/release-notes/assets/fork-v1.67.1-6/export-warning.png)

**Collection and prices**

- Adding the same card from two places at once keeps every copy.
- Replacing a custom card with the official one keeps its history and known
  prices. Custom cards in a binder can be deleted, and a match you dismissed stays
  dismissed.
- Price alerts no longer fire for cards without a price.
- Price filters use the currency you see, and saving a form no longer shifts
  amounts you did not change.
- Negative or unusable amounts, unknown conditions and empty quantities are
  refused.

**Trades, wishlist and card lists**

- Editing a trade can no longer reset its cash to 0 while the exchange rate loads.
  Trades use the price type you chose in Settings.
- Trade suggestions count cards you hold in several conditions or finishes.
- Planned lists keep different finishes apart when adding missing cards to the
  wishlist or optimising prints.

**Search and scanning**

- Card Search no longer repeats or skips cards between pages, its series filter
  works, and cards without a price come last when sorting by price.
- Live scan no longer adds a card twice when a capture is sent again.
- The scanner no longer picks the first candidate when none match, and set codes
  narrow the search for sets such as 151.
- Two devices can add to the same scan job at once.

**Accounts**

- Changing a password signs out your other devices.
- New passwords need at least 8 characters. Existing passwords keep working.
- After an administrator resets a password, the user is asked to choose a new one.
  The administrator can turn this off.

![The temporary password option](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.67.1-6/docs/release-notes/assets/fork-v1.67.1-6/admin-reset.png)

**Display**

- Server errors show as readable text, with the detail in the server log.
- Default dates, period filters and scan expiry use your local day.
- The PDF export shows Japanese, Korean and Chinese card names.
- Card lists in dialogs no longer jump to the top while loading.

### Limitations and notes

- Back up before upgrading. Startup adds database columns and clears unusable
  amounts saved earlier, such as negative purchase prices. The automatic
  pre-upgrade backup does not run when the app version is unchanged, as it is when
  coming from another 1.67.1 release.
- Backup copies left on the server by earlier downloads stay until you delete them.
- Exports made before this release are not marked, so the server cannot refuse
  them in advance.
- A proxy or tunnel in front of the app may still limit the size of a restore.
- The PDF export still misses some Eastern European letters.
- The new wording is English only.
