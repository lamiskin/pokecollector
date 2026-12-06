// Capture-attempt timeline: the pure half of the session outcome log.
//
// LiveScanCapture.jsx owns the browser state (camera, detector, tray); this module
// owns the arithmetic that turns one record per trigger into a per-card
// timeline and a session summary. Keeping it here means the honest-numbers
// rules are testable without a DOM: a refusal is an outcome, not a missing
// sample, and a median is never taken over successes while claiming to
// describe every attempt.

// Derived timings are computed at send time from the stored ISO timestamps, so
// a record that was logged before a later field existed still yields a number
// when the evidence is there.
const parseIso = value => {
  if (!value) return NaN
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : NaN
}



// The recognition block for one attempt, read from the scan job item the
// enqueue created. `previous` keeps fields that only appear once (a corrected
// flag, an earlier decision time) across polls.
export function recognitionFromJobItem({ job = null, item, previous = null, startedAt = null } = {}) {
  if (!item) return previous
  const matches = Array.isArray(item.matches) ? item.matches : []
  const top = matches[0] || null
  const terminal = item.status === 'done' || item.status === 'failed'
  const createdAt = parseIso(item.created_at)
  const updatedAt = parseIso(item.updated_at)
  const cardId = top ? (top.tcg_card_id || top.id || null) : null
  const parsedSetId = typeof cardId === 'string' && cardId.includes('-')
    ? cardId.slice(0, cardId.lastIndexOf('-'))
    : null
  // Server-side recognition duration: item creation (upload) to its last
  // update. The client-side wait is longer and includes queue time.
  const durationMs = terminal && Number.isFinite(createdAt) && Number.isFinite(updatedAt)
    ? Math.max(0, Math.round(updatedAt - createdAt))
    : (previous?.durationMs ?? null)
  const decidedAt = terminal
    ? (Number.isFinite(updatedAt) ? new Date(updatedAt).toISOString() : (previous?.decidedAt ?? null))
    : null
  return {
    jobId: job?.id ?? previous?.jobId ?? null,
    itemId: item.id ?? previous?.itemId ?? null,
    status: item.status ?? 'pending',
    decidedCardId: cardId,
    // The reviewer's ground truth, once the item is settled. The payload names
    // it in camelCase and it is a stored `cards.id`, not a TCGdex id.
    confirmedCardId: item.confirmedCardId ?? previous?.confirmedCardId ?? null,
    decidedName: top?.name ?? null,
    setId: parsedSetId ?? top?.set_abbreviation ?? null,
    number: top?.number ?? null,
    // The job payload does not expose a calibrated confidence today; record
    // whatever the candidate carries rather than inventing a number.
    confidence: top?.confidence ?? top?.score ?? null,
    durationMs,
    corrected: previous?.corrected ?? null,
    resolved: item.resolved === true,
    decidedAt: decidedAt ?? previous?.decidedAt ?? null,
    startedAt: previous?.startedAt ?? startedAt ?? null,
  }
}

// ── Re-arm geometry ────────────────────────────────────────────────────────
//
// The appearance signature answers "did the picture change" from a thumbnail of
// the padded box, which is blind to a similar card taking the tracker's place
// when most of that box is unchanged background. These helpers measure the
// quad itself instead: overlap, how far its centre moved, and how its size
// changed. They are pure so the failure can be reproduced from a report without
// a camera, and they never decide anything — the re-arm gate is untouched.








// ── Re-arm report block ────────────────────────────────────────────────────

// The six totals the report carries. A session counter holds them; the report
// copies them and names itself as the source, so a number can never be mistaken
// for a count of the bounded event buffer.
const REARM_COUNT_KEYS = ['checks', 'checksWithQuad', 'suppressed', 'rearmed', 'byChange', 'byAbsence']


// SHA-256 of the staged JPEG, hex. Best effort: a browser without SubtleCrypto
// (or a non-secure context) leaves the field null rather than blocking staging.
export async function sha256Hex(input) {
  const subtle = globalThis.crypto?.subtle
  if (!subtle || !input) return null
  try {
    const buffer = input instanceof Uint8Array
      ? input
      : new Uint8Array(await input.arrayBuffer())
    const digest = await subtle.digest('SHA-256', buffer)
    return Array.from(new Uint8Array(digest))
      .map(byte => byte.toString(16).padStart(2, '0'))
      .join('')
  } catch {
    return null
  }
}
