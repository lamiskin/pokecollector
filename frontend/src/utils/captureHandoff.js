// The hand-over from one captured card to the next.
//
// After a capture the presentation is latched. Three things release it, through
// the same guards and the same re-arm: the collector's Next card, card motion
// (the captured card has left, or a different card is detected elsewhere) and
// live identity naming a new card. None of them is a gate or bypasses one: the
// hold, presence, edge containment, minimum area, pixel binding and the tray
// limit all still run inside the capture path.
//
// Pure and DOM-free: scripts/check-auto-hold.mjs and check-advance-mode.mjs
// drive it without a camera.

/**
 * May the explicit "Next card" action release the presentation latch now?
 *
 * `disarmed` is the latch itself: the page only shows the action while a
 * captured presentation still owns the camera. `captureInFlight` is the capture
 * path's own busy flag — releasing the latch mid-capture would let a completed
 * hold fire for a card whose photo is still being encoded, staging a second item
 * for one presentation. `trayFull` is the same capacity the fire gate checks: the
 * action must not promise a capture the tray cannot accept.
 *
 * Returns `{ rearm, reason }` with reasons `explicit`, `capture-in-flight`,
 * `tray-full` and `armed`. The refusal reasons are recorded by the page, so a
 * recording shows an action that was pressed and could not be honoured.
 *
 * Nothing else is consulted, and nothing else is cleared: the caller re-arms
 * through its normal re-arm transition, so every capture gate still applies.
 */
export function explicitRearmDecision({
  disarmed = false,
  captureInFlight = false,
  trayFull = false,
} = {}) {
  if (captureInFlight) return { rearm: false, reason: 'capture-in-flight' }
  if (trayFull) return { rearm: false, reason: 'tray-full' }
  if (!disarmed) return { rearm: false, reason: 'armed' }
  return { rearm: true, reason: 'explicit' }
}

/**
 * Whether the card-motion tracker may release the latch now.
 *
 * The tracker says "would advance" once per capture (`wouldRearm`, tied to the
 * capture's `attemptId`). That is the collector's Next press made for them, so it runs through exactly the same guards as the
 * button: a capture still staging, a full tray or an open review sheet make it
 * wait (and it is tried again on the next frame), and a latch that is already
 * open needs nothing. `markApplied` tells the caller this capture's advance is
 * spent, so one capture can never release the latch twice.
 */
export function motionAdvanceDecision({
  wouldRearm = null,
  attemptId = null,
  appliedFor = null,
  autoCapture = false,
  sheetOpen = false,
  disarmed = false,
  captureInFlight = false,
  trayFull = false,
} = {}) {
  if (!wouldRearm) return { rearm: false, markApplied: false, reason: 'tracker-waiting' }
  if (attemptId != null && attemptId === appliedFor) return { rearm: false, markApplied: false, reason: 'already-applied' }
  if (!autoCapture) return { rearm: false, markApplied: false, reason: 'auto-capture-off' }
  if (sheetOpen) return { rearm: false, markApplied: false, reason: 'sheet-open' }
  const explicit = explicitRearmDecision({ disarmed, captureInFlight, trayFull })
  if (explicit.reason === 'armed') return { rearm: false, markApplied: true, reason: 'armed' }
  if (!explicit.rearm) return { rearm: false, markApplied: false, reason: explicit.reason }
  return { rearm: true, markApplied: true, reason: 'card-motion' }
}

/**
 * Whether live card identity may release the latch now.
 *
 * Identity says "would advance" when an accepted card differs from the one
 * just captured (utils/cardIdentity.js, `identity-would-rearm`). It is a second
 * route to the same release as card motion, through the
 * same guards and the same once-per-capture marker (`appliedFor`, shared with
 * card motion, so whichever sees the new card first releases it and the other
 * finds it spent). The `next-capture` form is reported at the following
 * capture, when the latch has already been released by that capture's own
 * path; it never releases anything.
 *
 * Measured on every recorded session of 2026-12-02: 22 identity advances, all
 * to the card captured next; where card motion also advanced, identity was
 * first in 11 of 17, by 0.25-2.4 s (once 7 s).
 */
export function identityAdvanceDecision({ wouldRearm = null, ...rest } = {}) {
  if (wouldRearm?.by === 'next-capture') return { rearm: false, markApplied: false, reason: 'next-capture' }
  const decision = motionAdvanceDecision({ ...rest, wouldRearm })
  return decision.rearm ? { ...decision, reason: 'card-identity' } : decision
}
