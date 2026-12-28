<!-- Fork release 1.67.1-9 -->
<!-- release-coverage: #144, #147 -->

This release gives every processed scan a summary you can come back to.

### Fixes and changes

**Scans**

- A finished scan now keeps a **summary**: totals, the duplicate cards with each
  copy's outcome, and every capture grouped under the reason it was handled
  that way — auto-approved, needed review, set aside (including duplicates),
  already owned, or no match. Reasons are recorded when you review, so they
  stay true after the cards are added.
- Reviewed scans are **kept** in a "Reviewed scans" list instead of being
  deleted after 14 days; their photos are still removed as you review, and a
  reviewed scan can still be deleted on purpose.
- Scans reviewed before this release show as "Reviewed before summaries"
  rather than a guessed reason.

### Limitations and notes

- Two nullable database columns are added (`scan_jobs.reviewed_at`,
  `scan_job_items.review_outcome`); existing data is unchanged. Take a backup
  before upgrading, as with any release that changes the schema.
- The summary shows what the reviewer saw at the time, not a recomputation
  against your current collection.

### Screenshots

![Reviewed scan summary on desktop](https://raw.githubusercontent.com/lamiskin/pokecollector/assets/scan-summary-ui/ui-desktop.png)
![Reviewed scan summary on mobile](https://raw.githubusercontent.com/lamiskin/pokecollector/assets/scan-summary-ui/ui-mobile.png)
