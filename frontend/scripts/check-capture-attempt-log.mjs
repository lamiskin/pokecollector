// Checks for the capture-attempt helpers Live scan still uses: the recognition
// state read back from a polled scan job item, and the staged JPEG's digest.
import {
  recognitionFromJobItem,
  sha256Hex,
} from '../src/utils/captureAttemptLog.js'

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
const near = (name, actual, expected, tolerance = 1e-9) => {
  check(name, Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${actual} !~ ${expected}`)
}

// ── Recognition from a polled job item ─────────────────────────────────────
{
  const job = { id: 42 }
  const item = {
    id: 7,
    position: 0,
    status: 'done',
    resolved: false,
    created_at: '2026-01-01T10:00:00.000Z',
    updated_at: '2026-01-01T10:00:04.500Z',
    matches: [
      { id: 'swsh4-25_en', tcg_card_id: 'swsh4-25', name: 'Pikachu VMAX', number: '44', set: 'Vivid Voltage', set_abbreviation: 'VIV' },
      { id: 'swsh4-44_en', tcg_card_id: 'swsh4-44', name: 'Charizard', number: '25' },
    ],
  }
  const recognition = recognitionFromJobItem({ job, item, startedAt: '2026-01-01T09:59:00.000Z' })
  equal('the decided card is the top candidate', {
    card: recognition.decidedCardId,
    name: recognition.decidedName,
    set: recognition.setId,
    number: recognition.number,
  }, { card: 'swsh4-25', name: 'Pikachu VMAX', set: 'swsh4', number: '44' })
  equal('the job and item are identified', { job: recognition.jobId, item: recognition.itemId }, { job: 42, item: 7 })
  equal('duration is the server-side creation to terminal update', recognition.durationMs, 4500)
  equal('a terminal item has a decision timestamp', recognition.decidedAt, '2026-01-01T10:00:04.500Z')
  equal('an unresolved item is not reported as resolved', recognition.resolved, false)
  equal('no confidence is invented when the payload has none', recognition.confidence, null)
  equal('correction starts unknown', recognition.corrected, null)
  equal('an unconfirmed item records no confirmed card', recognition.confirmedCardId, null)

  // The reviewer's settlement is ground truth and travels with the record.
  const settled = recognitionFromJobItem({ job, item: { ...item, confirmedCardId: 'swsh4-25_en' } })
  equal('the confirmed card is recorded', settled.confirmedCardId, 'swsh4-25_en')
  equal('a poll that omits the confirmation keeps it',
    recognitionFromJobItem({ job, item, previous: settled }).confirmedCardId, 'swsh4-25_en')

  // A pending item carries no decision yet.
  const pending = recognitionFromJobItem({
    job,
    item: { id: 8, position: 1, status: 'processing', matches: null, created_at: '2026-01-01T10:00:00.000Z' },
  })
  equal('a pending item has no decided card', pending.decidedCardId, null)
  equal('a pending item has no confirmed card', pending.confirmedCardId, null)
  equal('a pending item has no decision time', pending.decidedAt, null)
  equal('a pending item has no duration', pending.durationMs, null)

  // A later poll keeps what only the first one knew.
  const corrected = recognitionFromJobItem({
    job,
    item: { ...item, resolved: true },
    previous: { ...recognition, corrected: true },
  })
  equal('a poll keeps the corrected flag', corrected.corrected, true)
  equal('a poll observes the resolve', corrected.resolved, true)
  equal('a poll keeps the decision time', corrected.decidedAt, '2026-01-01T10:00:04.500Z')

  // No candidates at all is a decision outcome, not a crash.
  const none = recognitionFromJobItem({ job, item: { ...item, matches: [] } })
  equal('a scan with no candidates still reports its status', {
    status: none.status, card: none.decidedCardId,
  }, { status: 'done', card: null })
}

// ── Staged JPEG digest ─────────────────────────────────────────────────────
{
  // FIPS 180-2 vector for "abc".
  const digest = await sha256Hex(new TextEncoder().encode('abc'))
  equal('sha256 matches the standard vector',
    digest, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
  equal('an empty input has no digest', await sha256Hex(null), null)
}

if (failures) {
  console.error(`${failures} capture attempt log check(s) failed`)
  process.exit(1)
}
console.log('capture attempt log sanity check passed')
