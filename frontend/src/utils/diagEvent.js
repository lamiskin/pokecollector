// One recorded live-detection event, with the recorder's own fields reserved.
//
// The chunk transport deduplicates by `seq` and acknowledges with a
// `receivedUpTo` watermark over the same counter, so `seq` belongs to the
// recorder and to nothing else. A payload that carried its own `seq` — a
// detector frame number, for example — used to be spread after that assignment
// and silently replaced the transport sequence. Two different events then
// shared one identity: the sender dropped the second as already queued, the
// server stored only the first, and the reported `recorded` count came from the
// detector's frame number. A detector frame in a payload is `frameSeq`.
//
// Payload fields are therefore applied first and the recorder's fields last,
// and a reserved key left in a payload is dropped rather than allowed to
// shadow one of them. `buildDiagEvent` is the only place an event is assembled,
// which keeps that guarantee in one reviewable function.

// Fields the recorder owns. A payload may not set any of them.
export const DIAG_EVENT_RESERVED_KEYS = Object.freeze([
  'id',
  'seq',
  't',
  'type',
  'session',
  'presentation',
  'rearmPolicy',
  'policy',
])

export function buildDiagEvent({
  seq,
  t,
  type,
  session,
  presentation = null,
  rearmPolicy = null,
  policy = null,
  payload = {},
} = {}) {
  if (!Number.isInteger(seq) || seq < 0) {
    throw new TypeError('buildDiagEvent needs a non-negative integer transport seq')
  }
  const fields = {}
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    for (const [key, value] of Object.entries(payload)) {
      if (!DIAG_EVENT_RESERVED_KEYS.includes(key)) fields[key] = value
    }
  }
  return {
    ...fields,
    // Recorded last, so neither a payload spread nor a future field ordering
    // change can overwrite the identity the transport dedupes by.
    id: seq,
    seq,
    t,
    type,
    session,
    presentation,
    rearmPolicy,
    ...(policy == null ? {} : { policy }),
  }
}
