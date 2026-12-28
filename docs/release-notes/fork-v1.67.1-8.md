<!-- Fork release 1.67.1-8 -->
<!-- release-coverage: #143 -->

This release fixes Live scan telling you a new card was already captured.

### Fixes and changes

**Live scan**

- A card captured before Live scan could name it no longer takes the name of
  the next card you show the camera. Previously the late name was applied to the
  earlier photo, so the card you were actually holding was reported as "Already
  got this one" and never captured. The unnamed photo still goes to review and
  is identified there as before.

### Limitations and notes

- No database changes, and no changes to review, pricing or collection data.
- No screenshots: this changes when a capture is blocked, not how anything looks.
- A very fast card swap can still be named wrongly within 1.5 seconds. A card
  that was never named may be captured again if you show it twice; remove the
  extra copy in review.
