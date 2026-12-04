// Witness frames for staged captures.
//
// A staged capture keeps only its padded crop, so the frame it came from is
// gone. This module owns the bounded ring of downscaled full-frame witnesses
// and the upload shaping: one small JPEG per capture, linked by attempt id and
// frame identity, newest N only. It also owns the smaller ring of *rejected*
// detector frames: when an automatic attempt is refused because the detector's
// result was unusable, the frame the detector saw is kept so the seconds the
// card sat in view can be investigated later. It is pure state and arithmetic
// (the encoding call at the end is the one browser API), so the caps and
// pairing rules are testable without a camera.

// A 1,600 px long edge at JPEG q0.8 (a few hundred KB) keeps each capture's
// full frame good enough to re-run detection and crops on later: the scan
// corpus (backend/services/scan_corpus.py) files it beside the reviewed scan.
// It was 640 px / q0.7 while it only had to tell a neighbouring card apart.
export const WITNESS_EDGE = 1600
export const WITNESS_QUALITY = 0.8
// Keep only the most recent captures so a long session cannot grow the heap.
export const WITNESS_LIMIT = 60
// Refused automatic attempts keep the detector's own input frame so the seconds
// a card sat in view can be reviewed. Fewer than witnesses: a refusal is
// investigated by spot-checking, not by archiving every miss.
export const REJECTED_LIMIT = 20
// Server contract: one JPEG at most 2 MiB, one request at most 16 MiB.
export const WITNESS_MAX_IMAGE_BYTES = 2 * 1024 * 1024
export const WITNESS_MAX_REQUEST_BYTES = 16 * 1024 * 1024

// 64 characters accepts a UUID attempt id or a video frame time while keeping
// `{attemptId}-{frameKey}.jpg` inside the server's filename budget.
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/

// Decoded byte count of a base64 string without decoding it. Padding is
// excluded before the 3/4 conversion so the estimate is not inflated.
export function base64Bytes(value) {
  if (typeof value !== 'string' || !value) return 0
  const trimmed = value.replace(/=+$/, '')
  return Math.floor((trimmed.length * 3) / 4)
}

// A frame identity or attempt id, validated rather than rewritten: silently
// replacing characters could change the id the attempt was logged under, which
// is exactly the pairing this module exists to guarantee.
export function witnessKey(value) {
  if (value == null || typeof value === 'boolean') return null
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    value = String(value)
  }
  if (typeof value !== 'string') return null
  const text = value.trim()
  return KEY_PATTERN.test(text) ? text : null
}

export function createWitnessStore(limit = WITNESS_LIMIT, rejectedLimit = REJECTED_LIMIT) {
  return {
    limit: Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : WITNESS_LIMIT,
    rejectedLimit: Number.isFinite(rejectedLimit) && rejectedLimit > 0
      ? Math.floor(rejectedLimit)
      : REJECTED_LIMIT,
    frames: [],
    rejected: [],
  }
}

const storeLimit = (store, key, fallback) => (
  Number.isFinite(store?.[key]) && store[key] > 0 ? Math.floor(store[key]) : fallback
)

// The storage identity of a refused frame: `rej-{session}-{seq}`. The session
// token keeps two sessions' sequence numbers apart, and the whole token still
// fits the server's 64-character filename budget.
export function rejectedAttemptId(session, seq) {
  const sessionKey = witnessKey(session)
  const seqKey = witnessKey(seq)
  if (!sessionKey || !seqKey) return null
  const attemptId = `rej-${sessionKey}-${seqKey}`
  return attemptId.length <= 64 ? attemptId : null
}

// Store one witness. Returns false when the frame cannot be uploaded or cannot
// be paired, so the caller never keeps a witness it could not send.
export function addWitnessFrame(store, frame) {
  if (!store || !Array.isArray(store.frames) || !frame) return false
  const attemptId = witnessKey(frame.attemptId)
  const frameKey = witnessKey(frame.frameKey)
  const jpegBase64 = typeof frame.jpegBase64 === 'string' ? frame.jpegBase64.trim() : ''
  if (!attemptId || !frameKey || !jpegBase64) return false
  const bytes = base64Bytes(jpegBase64)
  if (bytes <= 0 || bytes > WITNESS_MAX_IMAGE_BYTES) return false
  const entry = {
    attemptId,
    frameKey,
    capturedAt: typeof frame.capturedAt === 'string' ? frame.capturedAt : null,
    jpegBase64,
    bytes,
  }
  // The same attempt's frame identity is one capture. A re-encode replaces it
  // rather than becoming a second witness for the same moment.
  const existing = store.frames.findIndex(candidate => (
    candidate.attemptId === attemptId && candidate.frameKey === frameKey
  ))
  if (existing >= 0) store.frames.splice(existing, 1)
  store.frames.push(entry)
  const limit = storeLimit(store, 'limit', WITNESS_LIMIT)
  while (store.frames.length > limit) store.frames.shift()
  return true
}

// Keep one refused automatic attempt's detector input frame. `reason` is why
// the attempt was refused (the policy's verdict, e.g. `model-unusable`) and
// `detectorReason` the detector's own word for the unusable result (`soft`,
// `no-quad`). The identity is derived, never supplied, so a caller cannot file
// a rejected frame under a staged capture's name.
export function addRejectedFrame(store, frame) {
  if (!store || !Array.isArray(store.rejected) || !frame) return false
  const attemptId = rejectedAttemptId(frame.session, frame.seq)
  const frameKey = witnessKey(frame.seq)
  const reason = witnessKey(frame.reason)
  if (!attemptId || !frameKey || !reason) return false
  const detectorReason = frame.detectorReason == null
    ? null
    : witnessKey(frame.detectorReason)
  const jpegBase64 = typeof frame.jpegBase64 === 'string' ? frame.jpegBase64.trim() : ''
  if (!jpegBase64) return false
  const bytes = base64Bytes(jpegBase64)
  if (bytes <= 0 || bytes > WITNESS_MAX_IMAGE_BYTES) return false
  const entry = {
    kind: 'rejected',
    attemptId,
    frameKey,
    reason,
    detectorReason,
    capturedAt: typeof frame.capturedAt === 'string' ? frame.capturedAt : null,
    jpegBase64,
    bytes,
  }
  // One frame per detector sequence: a re-encode replaces it instead of
  // counting the same refusal twice.
  const existing = store.rejected.findIndex(candidate => (
    candidate.attemptId === attemptId && candidate.frameKey === frameKey
  ))
  if (existing >= 0) store.rejected.splice(existing, 1)
  store.rejected.push(entry)
  const limit = storeLimit(store, 'rejectedLimit', REJECTED_LIMIT)
  while (store.rejected.length > limit) store.rejected.shift()
  return true
}

export function summarizeWitnesses(store) {
  const frames = Array.isArray(store?.frames) ? store.frames : []
  const rejected = Array.isArray(store?.rejected) ? store.rejected : []
  return {
    frames: frames.length,
    rejected: rejected.length,
    bytes: [...frames, ...rejected]
      .reduce((total, frame) => total + (Number(frame.bytes) || 0), 0),
  }
}

// Split the ring into requests the server will accept: each image is already
// under the per-image cap, so only the request total needs shaping. Oldest
// first keeps a partial send's order stable, and a frame that cannot fit on its
// own is skipped rather than sent to fail.
//
// Rejected frames travel through the same endpoint and the same request, tagged
// `kind: "rejected"` with the reason. They are only ever built into a request
// by the Send witnesses action, which is their opt-in; nothing uploads them on
// its own.
export function buildWitnessRequests(
  store,
  { maxBytes = WITNESS_MAX_REQUEST_BYTES, includeRejected = true } = {},
) {
  const frames = Array.isArray(store?.frames) ? store.frames : []
  const rejected = includeRejected && Array.isArray(store?.rejected)
    ? store.rejected
    : []
  const cap = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : WITNESS_MAX_REQUEST_BYTES
  const requests = []
  let current = []
  // The `{"captures":[...]}` envelope, plus a little room per entry.
  let size = 64
  const entryOverhead = 192
  const rejectedOverhead = 256
  for (const frame of [...frames, ...rejected]) {
    const isRejected = frame.kind === 'rejected'
    const cost = frame.jpegBase64.length + (isRejected ? rejectedOverhead : entryOverhead)
    if (cost + 64 > cap) continue
    if (current.length && size + cost > cap) {
      requests.push({ captures: current })
      current = []
      size = 64
    }
    current.push({
      attemptId: frame.attemptId,
      frameKey: frame.frameKey,
      capturedAt: frame.capturedAt,
      jpegBase64: frame.jpegBase64,
      ...(isRejected
        ? {
          kind: 'rejected',
          reason: frame.reason,
          ...(frame.detectorReason ? { detectorReason: frame.detectorReason } : {}),
        }
        : {}),
    })
    size += cost
  }
  if (current.length) requests.push({ captures: current })
  return requests
}

// Encode one already-downscaled canvas as a bare base64 JPEG body. Kept out of
// the callers so the capture path never holds more than one extra canvas.
export function encodeWitnessJpeg(canvas, quality = WITNESS_QUALITY) {
  return new Promise(resolve => {
    if (!canvas || typeof canvas.toBlob !== 'function') {
      resolve(null)
      return
    }
    canvas.toBlob(blob => {
      if (!blob) {
        resolve(null)
        return
      }
      const reader = new FileReader()
      reader.onload = () => {
        const dataUrl = String(reader.result || '')
        const comma = dataUrl.indexOf(',')
        resolve(comma >= 0 ? dataUrl.slice(comma + 1) : null)
      }
      reader.onerror = () => resolve(null)
      reader.readAsDataURL(blob)
    }, 'image/jpeg', quality)
  })
}
