<!-- Fork release 1.62.1-2 -->
<!-- release-coverage: #61 #62 #63 -->

### Features

**Live scan, off until an instance enables it.** Point a phone or a webcam at a
pile of cards. The page finds each card, captures it once it is steady and
named, and sends every capture into one scan job for the sitting. Review then
adds what the scanner and the camera agree on with one tap (#63).

- A card among the last three captured is held back ("Already got this one").
  A card already in the tray or waiting in the scan queue is captured and set
  aside as a duplicate.
- Capture-time alerts: "Already own it", and set-aside rules for cards worth
  over an amount or by artists you choose.
- Review has Auto-approved, Set aside and Already own groups. Set aside wins, so
  "Add all" never adds a card you asked to stop for.

  ![Scan review with the Auto-approved and Set aside groups, demo data](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.62.1-2/docs/release-notes/assets/fork-v1.62.1-2/review-groups-desktop.png)

  ![A duplicate capture set aside on a phone, demo data](https://raw.githubusercontent.com/lamiskin/pokecollector/fork-v1.62.1-2/docs/release-notes/assets/fork-v1.62.1-2/duplicate-mobile.png)

### Fixes and changes

- Better matching for Live scan and photo upload alike: on 468 real scans the
  right card is now the top candidate every time (454 before), with no wrong
  auto-approve in any stress test. Card details the matcher fetches are kept,
  and regulation marks are no longer fetched for sets that predate them (#63).
- Scans filed into a binder join its unplaced tray in scanning order (#63).
- The image build context leaves local instance state out (#62).
- Registered `fork-v1.62.1-1` (#61).

### Limitations and notes

- Enable Live scan with `LIVE_SCAN_ENABLED=true` in the instance env file. Set
  `COLLECTORVISION_HOST_DIR` and `LIVE_SCAN_FRAMES_HOST_DIR` and create both
  directories before the first deploy: Podman will not start a container whose
  bind-mount source is missing. See `docs/FORK_DEPLOYMENT.md`, "Live scan".
- The backend image now bundles CollectorVision (AGPL-3.0-or-later) and its
  English and Japanese catalogues, about 908 MB instead of 680 MB. Build with
  `WITH_LIVE_SCAN=false` to leave it out.
- Database: additive only. Four nullable `scan_job_items` columns and one index
  are added at startup; the previous release ignores them.
- No screenshot of the camera page: it needs a real camera and real cards.
- Public card browsing (PR #56) is not part of this release.
