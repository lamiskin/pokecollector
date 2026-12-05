// Recovery paths for a capture that should not stand as staged, and for an
// attempt that is not finishing at all.
//
// Two actions share the tray's newest item and must never be confused:
//
//   Retake — discard that item's photo and shoot the same card again. The slot,
//            its sequence and the collector's notes stay; the replacement stages
//            into the same record.
//   Undo   — remove the item from the tray entirely (the dock's "Undo last").
//
// Separately, a stalled automatic attempt is not allowed to be a silent wait:
// after ~2 s with a card detected and nothing staged, the page says what to
// change and offers the two ways out (take the photo now, or disarm).
//
// Pure and DOM-free: the page owns the camera, the tray and the object URLs, this
// owns what each path may do. Covered by src/utils/captureRecovery.test.js.

import { latestSentItem, latestUnsentItem, normalizeRotation } from './captureTray.js'

// Long enough that a normal attempt has finished (hold 400/700 ms, then frozen
// verification up to ~1 s), short enough that the collector is still holding the
// card. "About 2 s" is the review's number, not a tuned threshold.
export const STALL_FALLBACK_MS = 2000
export const STALL_FALLBACK_COPY = 'Still moving — hold the card flat'

export const RETAKE_IN_FLIGHT_COPY = 'A capture is still finishing — retake when it has staged.'
export const RETAKE_EMPTY_COPY = 'Nothing is staged to retake.'

export function retakeRefusalCopy(reason) {
  if (reason === 'capture-in-flight') return RETAKE_IN_FLIGHT_COPY
  return RETAKE_EMPTY_COPY
}

/**
 * May a retake replace the newest unsent capture right now?
 *
 * The target is the dock's "latest unsent" item, the same rule "Undo last" uses,
 * so the two actions always talk about the same card. A capture in flight owns
 * the presentation until it stages: accepting a retake then would queue a second
 * shot for a presentation that is still being encoded, so it is refused with a
 * reason instead.
 *
 * Live scan sends each capture a few seconds after it is taken, usually before
 * the collector reaches for Retake. With nothing unsent, the latest sent capture
 * is the target instead (`reason: 'retake-sent'`): the page takes it back out of
 * the scan queue, like "Undo last", and the next photo is a new capture.
 *
 * Returns `{ allowed, reason, item }` with reasons `retake`, `retake-sent`,
 * `capture-in-flight` and `nothing-staged`. A refusal never names an item, so a
 * caller cannot stage the retake anyway by reading `item`.
 */
export function retakeDecision({ items = [], captureInFlight = false } = {}) {
  if (captureInFlight) return { allowed: false, reason: 'capture-in-flight', item: null }
  const item = latestUnsentItem(items)
  if (item) return { allowed: true, reason: 'retake', item }
  const sent = latestSentItem(items)
  if (sent) return { allowed: true, reason: 'retake-sent', item: sent }
  return { allowed: false, reason: 'nothing-staged', item: null }
}

/**
 * The staged replacement for a retake.
 *
 * The replacement keeps the slot's `id` and `sequence` — that is what makes it a
 * replacement rather than a new capture — and takes every photo field from the
 * new staging while keeping the collector's card metadata (condition, label,
 * route, note). Upload and scan state reset because they described bytes that no
 * longer exist.
 *
 * `revoke` lists the previous item's object URLs for the caller to revoke *after*
 * the replacement is in the tray. Revoking before that would blank the slot the
 * collector is still looking at; a refused staging returns null and therefore
 * revokes nothing.
 */
export function retakeReplacement({ previous, staged } = {}) {
  if (!previous || !staged || !staged.previewUrl) return null
  const revoke = [previous.previewUrl, previous.uploadPreviewUrl].filter(
    (url, index, all) => Boolean(url) && all.indexOf(url) === index && url !== staged.previewUrl,
  )
  return {
    item: {
      ...previous,
      file: staged.file,
      previewUrl: staged.previewUrl,
      previewSource: staged.previewSource || 'phone',
      // The persisted preview is the phone capture; the "Show upload" compare
      // has nothing older to compare with until this photo is sent.
      uploadPreviewUrl: null,
      width: staged.width ?? previous.width ?? null,
      height: staged.height ?? previous.height ?? null,
      rotationCW: normalizeRotation(staged.rotationCW),
      geometry: staged.geometry ?? null,
      route: staged.route || previous.route,
      stagedAt: staged.stagedAt ?? previous.stagedAt ?? null,
      // The previous attempt id named the old photo's witness frame; the same
      // slot's new photo gets its own attempt when the capture path stages it.
      attemptId: staged.attemptId ?? null,
      status: 'pending',
      progress: 0,
      error: '',
      savedName: '',
      scanStatus: 'idle',
      scanProgress: 0,
      scanError: '',
      scanJobId: '',
    },
    revoke,
  }
}

/**
 * The stalled-attempt watch.
 *
 * It answers one question per tick: is this attempt stalled, and has that already
 * been said? The line is due only while the page is armed with a card detected
 * and no capture in flight — an unarmed page is not waiting for a capture, and a
 * capture in flight is not a stall. Once due it stays due for as long as those
 * conditions hold (`show: true`, `justFired` true exactly once), so the collector
 * sees one actionable line per stalled attempt rather than a reappearing toast.
 * Any condition changing resets the watch: the next stall gets its own line.
 */
export function createStallFallback({
  thresholdMs = STALL_FALLBACK_MS,
  copy = STALL_FALLBACK_COPY,
} = {}) {
  let startedAt = null
  let announced = false

  const reset = () => {
    startedAt = null
    announced = false
  }

  return {
    reset,
    update({ armed = false, cardPresent = false, captureInFlight = false, now = 0 } = {}) {
      if (!armed || !cardPresent || captureInFlight) {
        reset()
        return { show: false, justFired: false, copy }
      }
      if (startedAt == null) startedAt = now
      if (now - startedAt < thresholdMs) return { show: false, justFired: false, copy }
      const justFired = !announced
      announced = true
      return { show: true, justFired, copy }
    },
  }
}
