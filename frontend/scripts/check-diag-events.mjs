// Guards the recorder's event identity: `seq` belongs to the chunk transport.
//
// The defect this asserts against is a payload spread over the recorded event:
// a detector frame number sent as `seq` replaced the transport sequence after
// it was assigned. Two events for one detector frame then shared an identity,
// the sender dropped the second as already queued, the server deduplicated the
// pair, and the reported `recorded` count came from the frame number (one
// recording reported 1000088). The checks below hold the two ends of the fix:
//
// * `buildDiagEvent` keeps `id`/`seq`/`t`/`type`/`session`/... even when a
//   payload tries to set them, and keeps a payload's `frameSeq` untouched;
// * two different event types about the same detector frame have different
//   transport sequences, so neither is deduplicated away;
// * every `recordDiagEvent` call in LiveScanCapture.jsx is assembled through
//   `buildDiagEvent` and none of its payloads carries a `seq` key.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DIAG_EVENT_RESERVED_KEYS,
  buildDiagEvent,
} from '../src/utils/diagEvent.js'
// The event sequence the diagnostics transport deduplicated by; events keep the field.
function eventSeq(event) {
  const value = Number.isInteger(event?.seq) ? event.seq : event?.id
  return Number.isInteger(value) && value >= 0 ? value : null
}

const root = fileURLToPath(new URL('..', import.meta.url))
const page = readFileSync(join(root, 'src', 'pages', 'LiveScanCapture.jsx'), 'utf8')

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

const event = (seq, type, payload) => buildDiagEvent({
  seq,
  t: seq * 10,
  type,
  session: 'session-test',
  presentation: 3,
  rearmPolicy: 'absence',
  payload,
})

// ── The transport keys are the recorder's ─────────────────────────────────
{
  const built = event(7, 'model', { seq: 1_000_088, frameSeq: 1_000_088 })
  equal('a payload seq never replaces the transport seq', eventSeq(built), 7)
  equal('the transport id follows the transport seq', built.id, 7)
  equal('a payload frameSeq is kept', built.frameSeq, 1_000_088)
  equal('a payload cannot relocate the frame to seq', built.seq, 7)
}

{
  const payload = {
    id: 999,
    seq: 1_000_088,
    t: 999,
    type: 'spoofed',
    session: 'other-session',
    presentation: 99,
    rearmPolicy: 'spoofed',
    policy: 'spoofed',
    frameSeq: 1_000_088,
  }
  const built = buildDiagEvent({
    seq: 2,
    t: 20,
    type: 'confirm',
    session: 'session-test',
    presentation: 1,
    rearmPolicy: 'absence',
    policy: null,
    payload,
  })
  equal('a payload cannot overwrite id', built.id, 2)
  equal('a payload cannot overwrite seq', built.seq, 2)
  equal('a payload cannot overwrite t', built.t, 20)
  equal('a payload cannot overwrite type', built.type, 'confirm')
  equal('a payload cannot overwrite session', built.session, 'session-test')
  equal('a payload cannot overwrite presentation', built.presentation, 1)
  equal('a payload cannot overwrite rearmPolicy', built.rearmPolicy, 'absence')
  equal('a payload cannot add a policy the recorder did not attach', 'policy' in built, false)
  check('the reserved key list covers id and seq', DIAG_EVENT_RESERVED_KEYS.includes('id')
    && DIAG_EVENT_RESERVED_KEYS.includes('seq'))
}

// ── One detector frame, two event types: both keep their own identity ─────
{
  const model = event(11, 'model', { frameSeq: 1_000_088, usable: true })
  const confirm = event(12, 'confirm', { frameSeq: 1_000_088, state: 'accepted' })
  equal('the model event keeps its transport seq', eventSeq(model), 11)
  equal('the confirm event keeps its transport seq', eventSeq(confirm), 12)
  check('the two events describing one frame are not one identity', eventSeq(model) !== eventSeq(confirm))
  equal('both still name the same detector frame', [model.frameSeq, confirm.frameSeq], [1_000_088, 1_000_088])
}

// A sequence is required and must be the recorder's own counter.
{
  let accepted = true
  try {
    buildDiagEvent({ seq: 1_000_088, t: 0, type: 'model', session: 's' })
  } catch {
    accepted = false
  }
  check('an integer transport seq is accepted', accepted)
  let rejected = false
  try {
    buildDiagEvent({ seq: undefined, t: 0, type: 'model', session: 's' })
  } catch {
    rejected = true
  }
  check('a missing transport seq is rejected instead of defaulting to a payload value', rejected)
}

// ── Source guard: no recordDiagEvent payload can carry `seq` ─────────────
// Every call is assembled by buildDiagEvent, which is what makes the reserved
// fields untouchable. The scan then proves no payload tries to send one.
check(
  'LiveScanCapture assembles recorded events through buildDiagEvent',
  page.includes('const event = buildDiagEvent({'),
)

// Extract each recordDiagEvent(...) call by balancing parentheses, then assert
// its argument text has no `seq:` object key. A detector frame in a payload is
// `frameSeq`; a stray `seq:` is the collision this check exists to prevent.
// Strings, templates and comments are skipped while balancing, so copy such as
// "hold still (400 ms)" cannot end the scan early.
function callEnd(text, open) {
  let depth = 0
  let state = 'code'
  for (let index = open; index < text.length; index += 1) {
    const char = text[index]
    const next = text[index + 1]
    if (state === 'line') {
      if (char === '\n') state = 'code'
      continue
    }
    if (state === 'block') {
      if (char === '*' && next === '/') {
        state = 'code'
        index += 1
      }
      continue
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      const quote = state === 'single' ? "'" : state === 'double' ? '"' : '`'
      if (char === '\\') index += 1
      else if (char === quote) state = 'code'
      continue
    }
    if (char === '/' && next === '/') {
      state = 'line'
      index += 1
      continue
    }
    if (char === '/' && next === '*') {
      state = 'block'
      index += 1
      continue
    }
    if (char === "'") {
      state = 'single'
      continue
    }
    if (char === '"') {
      state = 'double'
      continue
    }
    if (char === '`') {
      state = 'template'
      continue
    }
    if (char === '(') depth += 1
    else if (char === ')') {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return text.length - 1
}

const callSites = []
const opener = 'recordDiagEvent('
let from = 0
while (true) {
  const start = page.indexOf(opener, from)
  if (start === -1) break
  const open = start + opener.length - 1
  const end = callEnd(page, open)
  callSites.push(page.slice(start, end + 1))
  from = end + 1
}

check('the source scan found the recorder call sites', callSites.length >= 20, `${callSites.length} found`)
for (const call of callSites) {
  const payloadSeq = /\bseq\s*:/.exec(call)
  check(
    'no recordDiagEvent payload carries a seq key',
    payloadSeq == null,
    `${call.split('\n')[0]} → ${payloadSeq ? payloadSeq[0] : ''}`,
  )
}

// The two events that name a detector frame must say so with frameSeq: a
// missing rename is exactly how the transport sequence was overwritten.
const acceptedIndex = page.indexOf("state: 'accepted'")
const acceptedConfirm = page.slice(Math.max(0, acceptedIndex - 160), acceptedIndex + 400)
check(
  'the accepted confirm event names its detector frame frameSeq',
  acceptedIndex !== -1 && /frameSeq: result\.seq \?\? null/.test(acceptedConfirm),
)
const modelIndex = page.indexOf("recordDiagEvent('model', {")
const modelEvent = page.slice(modelIndex, modelIndex + 700)
check(
  'the model event names its detector frame frameSeq',
  modelIndex !== -1 && /frameSeq: message\.seq \?\? null/.test(modelEvent),
)

if (failures) {
  console.error(`${failures} diag event check(s) failed`)
  process.exit(1)
}
console.log('diag event identity sanity check passed')
