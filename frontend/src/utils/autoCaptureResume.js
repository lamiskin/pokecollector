// Auto-capture state and the background/resume transition.
//
// A phone browser freezes timers and animation frames while the page is hidden,
// so on return the hold window, motion baseline and last observation are stale.
// What is *not* stale is the presentation: a card that was already captured is
// still the same card. Resuming therefore has to keep the one-capture guard,
// or another hold would stage the same card again. Only absence, or a changed
// look inside the same quad, may re-arm it.
//
// This is pure so the transition can be checked without a DOM (see
// scripts/check-auto-capture-resume.mjs).

export function createAutoState() {
  return {
    anchorCorners: null,
    anchorTs: null,
    lastCorners: null,
    lastQualifyingTs: null,
    lastSource: 'tracked',
    // Consecutive tracked observations whose step exceeded the speed limit.
    // One is a strike; only the second restarts the window (see autoHold.js).
    stepStrikes: 0,
    // The cumulative-pan guard's baseline, one quad per geometry source
    // (`{ tracked, model }`, see autoHold.js). Each source is measured in its
    // own frame so a detector/tracker handoff is not charged as movement, so
    // this is not the window's anchor and has to be carried with the rest of
    // the window state.
    panBaseline: null,
    disarmed: false,
    absentSince: null,
  }
}

/**
 * State for a page that has just become visible again.
 *
 * `previous` is the state the hidden page had. `captured` says whether the
 * page still holds the signature of the presentation it captured. The returned
 * `state` clears the stale window and motion bookkeeping but preserves
 * `disarmed`, so an already-captured card stays disarmed until absence or an
 * appearance change re-arms it. `ignored` is true when this resume deliberately
 * kept the disarmed guard for an already-captured presentation, so the caller
 * can record one diagnostic event.
 */
export function resumeAutoState(previous, { captured = false } = {}) {
  const wasDisarmed = Boolean(previous && previous.disarmed)
  return {
    state: {
      ...createAutoState(),
      disarmed: wasDisarmed,
    },
    ignored: wasDisarmed && Boolean(captured),
  }
}

/**
 * State after a capture that staged an item, manual or automatic.
 *
 * A staged capture owns its presentation regardless of which path produced it,
 * so the one-capture guard applies to both: the window is cleared and the card
 * stays disarmed until absence or a changed look re-arms it. Without this a
 * manual tap followed by the still-open hold would stage the same card twice.
 */
export function disarmedAfterCapture() {
  return {
    ...createAutoState(),
    disarmed: true,
  }
}

/**
 * State after a refusal that staged nothing.
 *
 * Every refusal, including a full tray, leaves the presentation still owed a
 * capture, so the guard is released and the next observation may open a new
 * window. A tray-full refusal must not behave like a completed capture.
 */
export function rearmedAfterRefusal() {
  return createAutoState()
}
