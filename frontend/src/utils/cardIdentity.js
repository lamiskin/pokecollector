// Live card identity, in shadow.
//
// While the camera is live the capture page sends a small crop around the card
// to `POST /api/live-scan/identify` (CollectorVision on the server), on its
// own clock: at most every IDENTITY_INTERVAL_MS and one request at a time, from
// the tracker's corners when it is following the card, else from the latest
// detector result. It shows the answer beside the preview. This module holds
// the pure parts: the crop rectangle, which corners to crop, the card key, and
// the shadow that turns a stream of answers into "this is a different card
// from the one just captured". It never captures or re-arms; the page records
// what it would have done.
//
// Measured offline on real lab clips and phone videos (2026-12-02): every
// answer scoring >= 0.7 was the right card, and accepting a new identity after
// two consecutive confident answers gave exactly the right card order on all
// nine recordings. TCGplayer lists one card as several products (holo and
// non-holo, stamped promos), so identities are compared by name and printed
// number, not by product id.
//
// identity-v2 (2026-12-02, from the first live phone and webcam sessions): a
// single answer is enough when it scores >= IDENTITY_FAST_SCORE and leads the
// runner-up by IDENTITY_FAST_MARGIN. The only single high answers that were not
// the next card were reprints with identical art (Potion 177 read once as
// Potion 139 at 0.90), and those come with a margin of about 0.00 because the
// other printing is the runner-up; real cards led by 0.07 or more.

import { findDuplicateMatch } from './setAside.js'

export const IDENTITY_RULE = 'identity-v2'
export const IDENTITY_MIN_SCORE = 0.7
export const IDENTITY_CONFIRM = 2
export const IDENTITY_FAST_SCORE = 0.85
export const IDENTITY_FAST_MARGIN = 0.05
export const IDENTITY_INTERVAL_MS = 400
// Without a tracked quad, a detector result this old still places the crop.
export const IDENTITY_MODEL_MAX_AGE_MS = 1500
// The crop sent to the server. CollectorVision re-detects the card inside it,
// so it is padded generously. On 376 phone frames (2026-12-02) a 512 px long
// edge gave the same confident answers as 640 px with a quarter fewer bytes,
// and kept 50 of 57 clear answers; 448 px kept only 34.
export const IDENTITY_CROP_PAD = 0.25
export const IDENTITY_CROP_LONG_EDGE = 512
export const IDENTITY_CROP_QUALITY = 0.85
// A capture names the card from the latest confident answer, if it is this
// recent; otherwise from the first identity accepted after the capture.
export const IDENTITY_CAPTURE_FRESH_MS = 1500
// ... but only from a crop sent this soon after the shutter, and before the
// latch was released for the next card. A later answer may already show the next
// card (2026-12-28 webcam: Trevenant was captured unnamed and took the name
// Minior, the card after it, which was then held back as already captured).
export const IDENTITY_LATE_NAME_MS = 1500


/**
 * One physical card regardless of finish or stamp: the name without TCGplayer's
 * " - 006/088 (Non-Holo)" tail or parenthetical, plus the printed number before
 * the slash without leading zeros. `null` without both.
 */
export function cardKey(match) {
  if (!match || typeof match !== 'object') return null
  const name = String(match.name ?? '')
    .split(' - ')[0]
    .replace(/\([^)]*\)/g, ' ')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
  const number = String(match.number ?? '')
    .split('/')[0]
    .trim()
    .toLowerCase()
    .replace(/^([a-z]*)0+(?=\d)/, '$1')
  if (!name || !number) return null
  return `${name}|${number}`
}

/**
 * How a matched card is shown to the collector: the name without TCGplayer's
 * " - 028/198" tail or parenthetical variants, and the printed number. `null`
 * without a name.
 */
export function cardDisplayLabel(match) {
  const raw = typeof match?.name === 'string' ? match.name : ''
  const title = raw.split(' - ')[0].replace(/\s*\([^)]*\)/g, '').replace(/\s+/g, ' ').trim()
  if (!title) return null
  const number = typeof match?.number === 'string' && match.number.trim() ? match.number.trim() : null
  return { title, number }
}

/**
 * The source rectangle of the video to send, around normalised `corners`,
 * padded by `pad` of the card's box on every side and clamped to the frame, and
 * the canvas size to draw it at (long edge at most `longEdge`, never upscaled).
 */
export function identityCropRect(corners, videoWidth, videoHeight, {
  pad = IDENTITY_CROP_PAD,
  longEdge = IDENTITY_CROP_LONG_EDGE,
} = {}) {
  if (!Array.isArray(corners) || corners.length !== 4) return null
  if (!(videoWidth > 0) || !(videoHeight > 0)) return null
  const xs = []
  const ys = []
  for (const point of corners) {
    if (!Array.isArray(point) || !Number.isFinite(point[0]) || !Number.isFinite(point[1])) return null
    xs.push(point[0] * videoWidth)
    ys.push(point[1] * videoHeight)
  }
  const minX = Math.min(...xs)
  const maxX = Math.max(...xs)
  const minY = Math.min(...ys)
  const maxY = Math.max(...ys)
  const boxW = maxX - minX
  const boxH = maxY - minY
  if (!(boxW > 1) || !(boxH > 1)) return null
  const sx = Math.max(0, Math.floor(minX - boxW * pad))
  const sy = Math.max(0, Math.floor(minY - boxH * pad))
  const ex = Math.min(videoWidth, Math.ceil(maxX + boxW * pad))
  const ey = Math.min(videoHeight, Math.ceil(maxY + boxH * pad))
  const sw = ex - sx
  const sh = ey - sy
  if (!(sw > 1) || !(sh > 1)) return null
  const scale = Math.min(1, longEdge / Math.max(sw, sh))
  return {
    sx, sy, sw, sh,
    dw: Math.max(1, Math.round(sw * scale)),
    dh: Math.max(1, Math.round(sh * scale)),
  }
}

/**
 * Where the card is, for the crop: the tracker's quad while it follows the
 * card (it updates every animation frame), else the latest detector result if
 * it found a usable card within `maxAgeMs`. `null` when neither knows.
 */
export function identityCorners({
  tracked, trackerLost, model, modelAgeMs, maxAgeMs = IDENTITY_MODEL_MAX_AGE_MS,
}) {
  if (Array.isArray(tracked) && tracked.length === 4 && !trackerLost) {
    return { corners: tracked, source: 'tracked' }
  }
  if (model?.usable && Array.isArray(model.corners) && model.corners.length === 4
    && Number.isFinite(modelAgeMs) && modelAgeMs <= maxAgeMs) {
    return { corners: model.corners, source: 'model' }
  }
  return null
}

/** Whether to send another crop now. `usable`: a card's corners are known. */
export function shouldSendIdentify({
  on, live, usable, inFlight, now, lastSentAt, unavailable, intervalMs = IDENTITY_INTERVAL_MS,
}) {
  if (!on || !live || !usable || inFlight || unavailable) return false
  return lastSentAt == null || now - lastSentAt >= intervalMs
}

/**
 * How long the send clock waits after an answer before it looks again: no
 * wait once the interval since the last send has passed, so a slow round trip
 * is followed straight away by the next crop.
 */
export function nextIdentifyDelay({ now, lastSentAt, intervalMs = IDENTITY_INTERVAL_MS }) {
  if (lastSentAt == null) return 0
  return Math.max(0, Math.ceil(lastSentAt + intervalMs - now))
}

/** How often the send clock looks for a card while it has none. */
export const IDENTITY_IDLE_MS = 100

// "Already got this one" (2026-12-03): automatic capture holds back from a card
// identity names as one of the last RECENT_CAPTURE_MEMORY *different* cards
// captured (older tray and queue cards are flagged instead, see
// alreadyCapturedDecision), so panning back over a card (A, B, then A again) or re-presenting
// the one just captured does not take it twice. Next card still captures it on
// purpose. Counting distinct cards matters: in the 2026-12-03 phone loop of
// three cards one missed duplicate (Inkay) filled a slot, pushed Tentacool out
// of a memory of the last three *captures*, and Tentacool was taken twice too.
export const RECENT_CAPTURE_MEMORY = 3

/**
 * May an armed automatic capture fire, given what identity says is in view?
 *
 * Only an answer for a crop taken *after* the capture was armed counts
 * (`lastConfident.at` is the crop's send time): an earlier one describes the
 * card that was just captured, and blocking on it would delay every ordinary
 * next card. That answer must be the accepted identity, or clear on its own: a
 * lead of at least `minMargin` over the runner-up. No answer since arming, a
 * close call, or an answer naming a new card lets the capture fire as before.
 *
 * Why a clear answer is enough (2026-12-03 phone): the second Inkay's answers
 * since arming were 0.56, 0.59 and 0.84 (lead 0.25), all Inkay. 0.84 is just
 * under the 0.85 that accepts an identity at once, so the hold completed while
 * Inkay was still pending and the duplicate was taken. A clear answer counts
 * only while it is also the latest answer of any score (`latestKey`): the same
 * run began with a clear Tentacool answer for a crop sent as the captured card
 * left, and the low-scoring Inkay answers after it show it was out of date.
 */
export function alreadyCapturedDecision({
  accepted = null,
  lastConfident = null,
  latestKey = null,
  recentKeys = [],
  // Other cards already taken, keyed by cardKey: where each one is ('tray' for
  // an unsent capture of this sitting, 'queue' for a scan waiting in review).
  otherKeys = null,
  // The named card's mapped fields and the other copies' fields, for the
  // looser levels when name|number finds nothing. A loose match only flags;
  // the recent-capture hold stays name|number only.
  card = null,
  otherCards = null,
  duplicateLevel = 'exact',
  armedAt = 0,
  override = false,
  minMargin = IDENTITY_FAST_MARGIN,
} = {}) {
  if (override) return { hold: false, reason: 'override' }
  const key = lastConfident?.key ?? null
  if (!key || !Number.isFinite(lastConfident.at) || lastConfident.at < armedAt) {
    return { hold: false, reason: 'no-answer-since-armed' }
  }
  const clear = latestKey === key
    && Number.isFinite(lastConfident.margin) && lastConfident.margin >= minMargin
  if (accepted?.key !== key && !clear) return { hold: false, reason: 'not-accepted' }
  const where = recentKeys.includes(key)
    ? 'recent'
    : (otherKeys && typeof otherKeys.get === 'function' ? otherKeys.get(key) : otherKeys?.[key]) ?? null
  const by = accepted?.key === key ? 'accepted' : 'clear-answer'
  if (!where) {
    const loose = card && otherCards
      ? findDuplicateMatch(card, otherCards, duplicateLevel)
      : null
    if (loose) {
      return {
        hold: false,
        reason: 'duplicate',
        duplicate: true,
        level: loose.level,
        where: loose.where,
        by,
        key,
        name: lastConfident.name ?? null,
        number: lastConfident.number ?? null,
      }
    }
    return { hold: false, reason: 'new-card' }
  }
  const found = {
    where,
    by,
    key,
    name: lastConfident.name ?? null,
    number: lastConfident.number ?? null,
  }
  // Only the last few captures hold back (panning back, the card just taken).
  // A card already in the tray or the scan queue is captured and flagged as a
  // duplicate to set aside (2026-12-06): it is most often a real second copy,
  // and the collector sorts the pile in review instead of losing the capture.
  if (where !== 'recent') return { hold: false, reason: 'duplicate', duplicate: true, level: 'exact', ...found }
  return { hold: true, reason: 'already-captured', ...found }
}

/**
 * Where a capture's card already was, asked once the capture has a name. The
 * check before the shutter needs a sure answer; a card whose two best matches
 * score alike is often only accepted while its photo is being taken, and was
 * then never flagged. Only an automatic, unsent capture nobody asked for with
 * Next card is flagged. `otherKeys` must leave out the capture itself.
 */
export function namedCaptureDuplicate({
  key = null, otherKeys = null, auto = false, override = false, sent = false, flagged = false,
  duplicate = undefined,
} = {}) {
  if (!auto || override || sent || flagged) return null
  if (duplicate !== undefined) return duplicate ?? null
  if (!key) return null
  return otherKeys?.get(key) ?? null
}

/**
 * Turns server answers into accepted identities and, after a capture, into
 * "would advance: a different card is in view". `onEvent(type, payload)`
 * receives `identity-change` and `identity-would-rearm` (once per capture).
 */
export function createIdentityShadow({
  onEvent = () => {},
  minScore = IDENTITY_MIN_SCORE,
  confirm = IDENTITY_CONFIRM,
  fastScore = IDENTITY_FAST_SCORE,
  fastMargin = IDENTITY_FAST_MARGIN,
  freshMs = IDENTITY_CAPTURE_FRESH_MS,
  lateNameMs = IDENTITY_LATE_NAME_MS,
} = {}) {
  let accepted = null
  let lastConfident = null
  let pending = null
  // { attemptId, key, at, releasedAt, doubtful } — key null until the captured
  // card is known. A doubtful key is only what was in view well after the
  // shutter: it lets a different card advance, but never names the capture.
  let captured = null
  let wouldRearm = null
  let last = null
  // The last few different cards captured, newest last: { attemptId, key }. A
  // card captured again moves to the newest slot instead of taking a second one.
  let recent = []

  const nameCaptured = key => {
    if (!captured || !key) return
    captured.key = key
    recent = [
      ...recent.filter(entry => entry.attemptId !== captured.attemptId && entry.key !== key),
      { attemptId: captured.attemptId, key },
    ].slice(-RECENT_CAPTURE_MEMORY)
  }

  // Name an unnamed capture from an answer for a crop sent at `at`.
  const nameLate = (key, at) => {
    if (captured.releasedAt != null && at >= captured.releasedAt) return
    if (at - captured.at <= lateNameMs) {
      nameCaptured(key)
      return
    }
    captured.key = key
    captured.doubtful = true
  }

  const summary = (match, runnerUp) => {
    const score = Number.isFinite(match?.score) ? match.score : null
    return {
      key: cardKey(match),
      // The catalogue record and its card language, for the owned check.
      id: match?.id ?? null,
      lang: match?.lang ?? null,
      name: match?.name ?? null,
      number: match?.number ?? null,
      set: match?.set ?? null,
      score,
      // Without a runner-up the lead is unknown, so it never counts as clear.
      margin: score != null && Number.isFinite(runnerUp?.score) ? score - runnerUp.score : null,
      // The mapped app card when /identify asked for it (duplicate levels).
      card: match?.card ?? null,
    }
  }

  const accept = (entry, at, by) => {
    const from = accepted
    accepted = { ...entry, since: at }
    pending = null
    onEvent('identity-change', { from: from?.key ?? null, to: entry.key, name: entry.name, number: entry.number, set: entry.set, score: entry.score, ...(by ? { by } : {}) })
    if (!captured) return
    if (captured.key == null) {
      // The captured card was never named while it was in view: the first
      // identity accepted soon after the capture is taken to be it.
      nameLate(entry.key, at)
      return
    }
    if (entry.key !== captured.key && wouldRearm?.attemptId !== captured.attemptId) {
      wouldRearm = { attemptId: captured.attemptId, from: captured.key, to: entry.key, at }
      onEvent('identity-would-rearm', { attemptId: captured.attemptId, from: captured.key, to: entry.key, name: entry.name, number: entry.number, at })
    }
  }

  return {
    get status() {
      return {
        accepted,
        pending: pending ? { ...pending } : null,
        captured: captured ? { ...captured } : null,
        wouldRearm,
        last,
        lastConfident: lastConfident ? { ...lastConfident } : null,
        recentCaptured: recent.map(entry => entry.key),
      }
    },
    /**
     * One server answer. Low scores and failures neither confirm nor break a
     * pending identity. A clear answer (high score, well ahead of the
     * runner-up) is accepted at once; others need `confirm` in a row.
     */
    observe(response, at = 0) {
      const matches = Array.isArray(response?.matches) ? response.matches : []
      const entry = response?.status === 'ok' && matches[0] ? summary(matches[0], matches[1]) : null
      last = entry ? { ...entry, at } : { key: null, status: response?.status ?? 'error', at }
      if (!entry?.key || entry.score == null || entry.score < minScore) return { accepted, changed: false }
      lastConfident = { ...entry, at }
      if (accepted && entry.key === accepted.key) {
        pending = null
        // A capture taken while no answer was recent is named by the first
        // confident answer sent after it. When that answer re-confirms the card
        // already accepted, nothing changes, so the capture is named here; left
        // unnamed, the next card would be taken as the captured one and never
        // advance (2026-12-02 webcam: Drapion captured 1.6 s after its last
        // answer, then Sliggoo was taken as the captured card).
        if (captured && captured.key == null && at >= captured.at) nameLate(entry.key, at)
        return { accepted, changed: false }
      }
      pending = pending && pending.key === entry.key
        ? { ...pending, count: pending.count + 1 }
        : { key: entry.key, count: 1 }
      if (pending.count >= confirm) {
        accept(entry, at)
        return { accepted, changed: true }
      }
      if (entry.score >= fastScore && entry.margin != null && entry.margin >= fastMargin) {
        accept(entry, at, 'clear')
        return { accepted, changed: true }
      }
      return { accepted, changed: false }
    },
    /**
     * A capture happened: the card in view now is the one to move away from.
     * It is the latest confident answer, not the accepted identity, which can
     * still be the previous card while a new one is being confirmed.
     */
    noteCapture(attemptId, at = 0) {
      // The latest answer naming the card captured last time is not evidence
      // about this capture: either it is stale (the new card arrived and was
      // captured before it was named) or this is the same card again. Taking
      // it as this capture's card would make the next answer, the real one,
      // look like a new card and release the latch onto it again. Such a
      // capture is unnamed: the next accepted identity is taken as its card.
      const fresh = lastConfident && at - lastConfident.at <= freshMs
        && !(captured?.key && !captured.doubtful && lastConfident.key === captured.key)
        ? lastConfident
        : null
      // The previous capture's card was replaced before an identity could be
      // confirmed for the new one: that is still a different card in view.
      if (fresh && captured?.key && fresh.key !== captured.key && wouldRearm?.attemptId !== captured.attemptId) {
        wouldRearm = { attemptId: captured.attemptId, from: captured.key, to: fresh.key, at }
        onEvent('identity-would-rearm', { attemptId: captured.attemptId, from: captured.key, to: fresh.key, name: fresh.name, number: fresh.number, at, by: 'next-capture' })
      }
      captured = { attemptId: attemptId ?? null, key: null, at, releasedAt: null, doubtful: false }
      nameCaptured(fresh?.key ?? null)
      // The captured card is, by definition, the one in view.
      if (fresh && accepted?.key !== fresh.key) {
        const { at: _seenAt, ...entry } = fresh
        const from = accepted
        accepted = { ...entry, since: at }
        pending = null
        onEvent('identity-change', { from: from?.key ?? null, to: entry.key, name: entry.name, number: entry.number, set: entry.set, score: entry.score, by: 'capture' })
      }
    },
    /**
     * The latch was released for the next card. Crops sent from now on may show
     * that card, so they no longer name the capture.
     */
    noteRelease(at = 0) {
      if (captured && captured.releasedAt == null) captured.releasedAt = at
    },
    /**
     * A capture was undone or taken back (Undo last, Retake of a sent capture,
     * removed from the queue): it no longer counts as "already got this one",
     * so the same card can be shot again. `key` also drops a card whose slot
     * a later capture of it took over.
     */
    forgetCapture({ attemptId = null, key = null } = {}) {
      recent = recent.filter(entry => (
        !(attemptId != null && entry.attemptId === attemptId) && !(key && entry.key === key)
      ))
      if (captured && ((attemptId != null && captured.attemptId === attemptId) || (key && captured.key === key))) {
        captured = null
        wouldRearm = null
      }
    },
    reset() {
      accepted = null
      lastConfident = null
      pending = null
      captured = null
      wouldRearm = null
      last = null
      recent = []
    },
  }
}
