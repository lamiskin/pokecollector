// Checks for the staged-capture witness ring.
//
// The point of a witness is pairing: a downscaled full frame must belong to
// exactly one capture, stay small enough to upload, and a long session must not
// grow without bound. The refused-frame ring has the same job from the other
// side: a frame the detector rejected is still evidence of what it saw, so it
// must keep its own identity, its reason and its own cap. These are pure
// helpers, so a failure here means the phone would upload a witness it cannot
// pair or blow the heap with canvases.
//
// The last section asserts the page's wiring where it lives, because "the crop
// and the witness came from one snapshot" is a property of LiveScanCapture.jsx, not
// of a pure helper.
import { readFileSync } from 'node:fs'
import {
  REJECTED_LIMIT,
  WITNESS_LIMIT,
  WITNESS_MAX_IMAGE_BYTES,
  addRejectedFrame,
  addWitnessFrame,
  base64Bytes,
  buildWitnessRequests,
  createWitnessStore,
  encodeWitnessJpeg,
  rejectedAttemptId,
  summarizeWitnesses,
  witnessKey,
} from '../src/utils/captureWitness.js'

let failures = 0
const check = (name, ok, detail = '') => {
  if (!ok) {
    failures += 1
    console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const equal = (name, actual, expected) => {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  check(name, a === e, `${a} !== ${e}`)
}

const frameOf = (attemptId, frameKey, length = 800) => ({
  attemptId,
  frameKey,
  capturedAt: '2026-11-29T10:00:00.000Z',
  jpegBase64: 'A'.repeat(length),
})

const rejectedOf = (seq, reason = 'model-unusable', length = 800) => ({
  session: '3f2a1c9e-8b7d-4a6f-9c0e-1d2b3a4c5e6f',
  seq,
  reason,
  detectorReason: 'soft',
  capturedAt: '2026-11-29T10:00:00.000Z',
  jpegBase64: 'R'.repeat(length),
})

// ── Identity ───────────────────────────────────────────────────────────────
{
  equal('a UUID attempt id is accepted',
    witnessKey('3f2a1c9e-8b7d-4a6f-9c0e-1d2b3a4c5e6f'),
    '3f2a1c9e-8b7d-4a6f-9c0e-1d2b3a4c5e6f')
  equal('a numeric frame identity is stringified', witnessKey(1000123), '1000123')
  equal('a fractional camera frame time is stringified', witnessKey(12.345), '12.345')
  equal('an empty id is refused', witnessKey('   '), null)
  equal('a boolean is not an id', witnessKey(true), null)
  equal('a non-finite number is not an id', witnessKey(Infinity), null)
  equal('path traversal is refused, not rewritten', witnessKey('../../etc/passwd'), null)
  equal('a leading hyphen is refused', witnessKey('-leading'), null)
  equal('an overlong id is refused', witnessKey('a'.repeat(129)), null)

  equal('a rejected frame gets a distinct, derived identity',
    rejectedAttemptId('sess-1', 1000456), 'rej-sess-1-1000456')
  equal('a rejected identity without a session is refused',
    rejectedAttemptId(null, 1000456), null)
  equal('a rejected identity without a sequence is refused',
    rejectedAttemptId('sess-1', null), null)
  equal('a rejected identity keeps a fractional frame time',
    rejectedAttemptId('sess-1', 12.345), 'rej-sess-1-12.345')
  check('a rejected identity stays inside the filename budget',
    (rejectedAttemptId('s'.repeat(60), '999999999') || '').length <= 64)
}

// ── Base64 sizing ──────────────────────────────────────────────────────────
{
  equal('base64 sizing excludes padding', base64Bytes('YWJj'), 3)
  equal('base64 padding is not counted as data', base64Bytes('YQ=='), 1)
  equal('an empty payload is zero bytes', base64Bytes(''), 0)
}

// ── Ring behaviour ─────────────────────────────────────────────────────────
{
  const store = createWitnessStore()
  equal('a new store is empty', summarizeWitnesses(store),
    { frames: 0, rejected: 0, bytes: 0 })
  check('a valid frame is stored', addWitnessFrame(store, frameOf('att-1', '123')))
  equal('the stored frame keeps its identity', {
    attemptId: store.frames[0].attemptId,
    frameKey: store.frames[0].frameKey,
  }, { attemptId: 'att-1', frameKey: '123' })

  check('the same attempt and frame replaces, not duplicates',
    addWitnessFrame(store, { ...frameOf('att-1', '123'), jpegBase64: 'B'.repeat(900) }))
  equal('replacing keeps one frame', store.frames.length, 1)
  check('the replaced bytes are the newer encode', store.frames[0].jpegBase64.startsWith('B'))

  equal('a frame with no attempt id is refused', addWitnessFrame(store, frameOf(null, '1')), false)
  equal('a frame with no frame key is refused', addWitnessFrame(store, frameOf('att-2', null)), false)
  equal('a frame with no image is refused',
    addWitnessFrame(store, { ...frameOf('att-2', '2'), jpegBase64: '' }), false)
  const oversized = 'A'.repeat(Math.ceil((WITNESS_MAX_IMAGE_BYTES * 4) / 3) + 8)
  equal('a frame over the size limit is refused',
    addWitnessFrame(store, frameOf('att-3', '3', oversized.length)), false)
  equal('a refused frame does not enter the ring', store.frames.length, 1)

  const ring = createWitnessStore(3)
  for (let index = 0; index < 5; index += 1) {
    addWitnessFrame(ring, frameOf(`att-${index}`, String(index)))
  }
  equal('the ring keeps only its limit', ring.frames.length, 3)
  equal('the ring keeps the newest captures', ring.frames.map(frame => frame.attemptId),
    ['att-2', 'att-3', 'att-4'])
  equal('the default limit is the documented 60', WITNESS_LIMIT, 60)
}

// ── Rejected detector frames ───────────────────────────────────────────────
{
  const store = createWitnessStore()
  equal('a new store holds no rejected frames', summarizeWitnesses(store).rejected, 0)
  const oversizedRejected = 'R'.repeat(Math.ceil((WITNESS_MAX_IMAGE_BYTES * 4) / 3) + 8)

  check('a refused frame is kept', addRejectedFrame(store, rejectedOf(1000456)))
  const kept = store.rejected[0]
  equal('the refused frame is tagged rejected', kept.kind, 'rejected')
  equal('the refused frame carries its reason and the detector’s word',
    [kept.reason, kept.detectorReason], ['model-unusable', 'soft'])
  equal('the refused frame is keyed by session and sequence',
    [kept.attemptId, kept.frameKey], ['rej-3f2a1c9e-8b7d-4a6f-9c0e-1d2b3a4c5e6f-1000456', '1000456'])
  check('a refused frame never enters the staged ring', store.frames.length === 0)

  equal('the same detector sequence replaces, not duplicates',
    addRejectedFrame(store, { ...rejectedOf(1000456), jpegBase64: 'S'.repeat(900) }), true)
  equal('replacing keeps one rejected frame', store.rejected.length, 1)
  check('the replaced bytes are the newer encode', store.rejected[0].jpegBase64.startsWith('S'))

  equal('a refused frame without a reason is refused',
    addRejectedFrame(store, { ...rejectedOf(1000457), reason: null }), false)
  equal('a refused frame with an unusable reason is refused',
    addRejectedFrame(store, { ...rejectedOf(1000457), reason: 'has spaces' }), false)
  equal('a refused frame without a session is refused',
    addRejectedFrame(store, { ...rejectedOf(1000457), session: null }), false)
  equal('a refused frame without an image is refused',
    addRejectedFrame(store, { ...rejectedOf(1000457), jpegBase64: '' }), false)
  equal('a refused frame over the size limit is refused',
    addRejectedFrame(store, rejectedOf(1000457, 'model-unusable', oversizedRejected.length)), false)
  equal('none of those enter the ring', store.rejected.length, 1)

  const capped = createWitnessStore()
  for (let seq = 0; seq < REJECTED_LIMIT + 5; seq += 1) {
    addRejectedFrame(capped, rejectedOf(1000000 + seq))
  }
  equal('the rejected ring keeps only its cap', capped.rejected.length, REJECTED_LIMIT)
  equal('the rejected ring keeps the newest refusals',
    capped.rejected.at(-1).frameKey, String(1000000 + REJECTED_LIMIT + 4))
  equal('the rejected cap is the documented 20', REJECTED_LIMIT, 20)

  const mixed = createWitnessStore()
  addWitnessFrame(mixed, frameOf('att-1', '77'))
  addRejectedFrame(mixed, rejectedOf(77))
  equal('a staged and a refused frame may share a frame key', {
    frames: mixed.frames.length,
    rejected: mixed.rejected.length,
  }, { frames: 1, rejected: 1 })
  equal('the summary counts both rings and their bytes', summarizeWitnesses(mixed), {
    frames: 1,
    rejected: 1,
    bytes: mixed.frames[0].bytes + mixed.rejected[0].bytes,
  })
}

// ── Request shaping ────────────────────────────────────────────────────────
{
  const store = createWitnessStore()
  for (let index = 0; index < 5; index += 1) {
    addWitnessFrame(store, frameOf('att-shared', String(index % 2), 400_000))
  }
  // Two distinct frame identities for one attempt: 2 witnesses remain.
  equal('repeated identities collapse to one witness each', store.frames.length, 2)

  const many = createWitnessStore()
  for (let index = 0; index < 5; index += 1) {
    addWitnessFrame(many, frameOf(`att-${index}`, '7', 400_000))
  }
  const requests = buildWitnessRequests(many, { maxBytes: 1_000_000 })
  check('a request never exceeds its byte budget',
    requests.every(request => JSON.stringify(request).length <= 1_000_000))
  equal('every frame is carried exactly once',
    requests.flatMap(request => request.captures).length, many.frames.length)
  const flattened = requests.flatMap(request => request.captures)
  equal('the request order matches the ring order',
    flattened.map(entry => entry.attemptId), many.frames.map(frame => frame.attemptId))
  equal('each entry carries the pairing keys', {
    attemptId: flattened[0].attemptId,
    frameKey: flattened[0].frameKey,
    capturedAt: flattened[0].capturedAt,
  }, { attemptId: 'att-0', frameKey: '7', capturedAt: '2026-11-29T10:00:00.000Z' })

  const empty = buildWitnessRequests(createWitnessStore())
  equal('an empty ring sends nothing', empty, [])

  // Rejected frames ride the same endpoint and the same request, tagged.
  const withRejected = createWitnessStore()
  addWitnessFrame(withRejected, frameOf('att-1', '88'))
  addRejectedFrame(withRejected, rejectedOf(1000456, 'too-soft'))
  const tagged = buildWitnessRequests(withRejected).flatMap(request => request.captures)
  equal('both rings are sent by the same action', tagged.length, 2)
  const rejectedEntry = tagged.find(entry => entry.kind === 'rejected')
  equal('a rejected entry declares its kind, reason and detector word', {
    kind: rejectedEntry.kind,
    reason: rejectedEntry.reason,
    detectorReason: rejectedEntry.detectorReason,
    attemptId: rejectedEntry.attemptId,
    frameKey: rejectedEntry.frameKey,
  }, {
    kind: 'rejected',
    reason: 'too-soft',
    detectorReason: 'soft',
    attemptId: 'rej-3f2a1c9e-8b7d-4a6f-9c0e-1d2b3a4c5e6f-1000456',
    frameKey: '1000456',
  })
  equal('the staged entry is untouched', {
    attemptId: tagged[0].attemptId,
    hasKind: 'kind' in tagged[0],
  }, { attemptId: 'att-1', hasKind: false })

  const withoutRejected = buildWitnessRequests(withRejected, { includeRejected: false })
    .flatMap(request => request.captures)
  equal('rejected frames can be left out of a send', withoutRejected.length, 1)
  equal('... and the kept entry is the staged one', withoutRejected[0].attemptId, 'att-1')
}

// ── Encoding helper ────────────────────────────────────────────────────────
{
  equal('an absent canvas encodes nothing', await encodeWitnessJpeg(null), null)
  equal('an object without toBlob encodes nothing', await encodeWitnessJpeg({}), null)
}

// ── The page keeps the record these rules need ─────────────────────────────
// A witness that is not provably the crop's frame is not evidence, so the page
// must take one snapshot per capture and record it on the attempt.
{
  const source = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
  check('the page takes one snapshot of the decoded frame',
    source.includes('const snapshot = snapshotVideoFrame(video)'))
  check('the crop is drawn from the snapshot, not the live element',
    /canvas\.getContext\('2d'\)\.drawImage\(\s*snapshot\.canvas,/.test(source))
  check('the witness is drawn from the same snapshot',
    /const witnessCanvas = drawWitnessCanvas\(\s*snapshot\.canvas,/.test(source))
  check('the attempt records the snapshot it came from',
    source.includes('record.witnessSnapshot = acquisition.witnessSnapshot ?? null'))
  check('a staged attempt states the snapshot was shared',
    source.includes('witnessSnapshot: acquisition.witnessSnapshot ?? null')
      && source.includes('shared: true'))
  check('the retained detector frame declares itself the snapshot',
    source.includes("source: 'retained-frame'"))
  check('a frame transition during the copy is refused, not accepted',
    source.includes("reason: 'frame-transition'"))
  check('a missing snapshot refuses the capture',
    source.includes("reason: 'no-snapshot'"))

  // Rejected frames: kept on a refused automatic attempt whose detector result
  // was unusable, and uploaded only by the Send witnesses action.
  check('a refused automatic attempt keeps the detector frame',
    /const finishRefusal = \(reason, extra = \{\}\) => \{[\s\S]*?retainRejectedFrame\(reason\)/
      .test(source))
  check('only an unusable detector result is kept',
    /const retainRejectedFrame = reason => \{[\s\S]*?if \(!result \|\| result\.usable\) return/
      .test(source))
  check('the refused frame is filed under its own identity',
    source.includes('addRejectedFrame(witnessStoreRef.current, {')
      && source.includes('seq: result.seq,'))
  check('Send witnesses is the only upload path for them',
    source.includes('buildWitnessRequests(store, { includeRejected: true })'))
  check('the rejected ring size is reported in the run metadata',
    source.includes('rejected_limit: REJECTED_LIMIT'))
}

if (failures) {
  console.error(`${failures} capture witness check(s) failed`)
  process.exit(1)
}
console.log('capture witness sanity check passed')
