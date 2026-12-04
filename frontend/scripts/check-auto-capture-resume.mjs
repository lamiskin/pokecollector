// Guards the background/resume transition for automatic capture. No DOM, no
// React and no timers: LiveScanCapture.jsx uses exactly these helper transitions on
// visibilitychange and on detector stop/start, so a failure here means a phone
// that was backgrounded (or had its detector toggled) re-arms a card it already
// captured and stages it a second time.
import {
  createAutoState,
  disarmedAfterCapture,
  rearmedAfterRefusal,
  resumeAutoState,
} from '../src/utils/autoCaptureResume.js'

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

// ── A page that had captured the card keeps the guard ──────────────────────
// Capture disarms the state and leaves the captured signature in place. A
// resume must not turn that back into an armed window.
{
  const captured = {
    ...createAutoState(),
    disarmed: true,
    anchorCorners: [[0, 0], [1, 0], [1, 1], [0, 1]],
    anchorTs: 1000,
    lastCorners: [[0, 0], [1, 0], [1, 1], [0, 1]],
    lastQualifyingTs: 1000,
    lastSource: 'model',
    absentSince: 500,
  }
  const before = JSON.stringify(captured)
  const resume = resumeAutoState(captured, { captured: true })

  equal('a captured card stays disarmed across resume', resume.state.disarmed, true)
  equal('the resume is reported as ignored for that reason', resume.ignored, true)
  equal('the stale hold window is dropped', {
    anchorCorners: resume.state.anchorCorners,
    anchorTs: resume.state.anchorTs,
    lastCorners: resume.state.lastCorners,
    lastQualifyingTs: resume.state.lastQualifyingTs,
    lastSource: resume.state.lastSource,
  }, {
    anchorCorners: null,
    anchorTs: null,
    lastCorners: null,
    lastQualifyingTs: null,
    lastSource: 'tracked',
  })
  // Absence must be able to re-arm from the resume, so its clock restarts.
  equal('the absence clock restarts', resume.state.absentSince, null)
  equal('the previous state is not mutated', JSON.stringify(captured), before)
}

// ── An armed page stays armed ─────────────────────────────────────────────
// Resuming before any capture is an ordinary fresh window, not an ignored one.
{
  const armed = {
    ...createAutoState(),
    anchorCorners: [[0.1, 0.1], [0.9, 0.1], [0.9, 0.9], [0.1, 0.9]],
    anchorTs: 1000,
    lastQualifyingTs: 1200,
  }
  const resume = resumeAutoState(armed, { captured: false })
  equal('an armed state resumes armed', resume.state.disarmed, false)
  equal('an armed resume is not an ignored resume', resume.ignored, false)
  equal('an armed resume still drops the stale window', resume.state.anchorTs, null)
}

// ── Disarmed without a capture is not the captured-card case ───────────────
// E.g. a full tray disarms the state without a presentation signature. The
// guard is still preserved, but no "unchanged presentation" event is claimed.
{
  const resume = resumeAutoState({ ...createAutoState(), disarmed: true }, { captured: false })
  equal('a disarmed state without a capture stays disarmed', resume.state.disarmed, true)
  equal('no presentation-unchanged event is claimed', resume.ignored, false)
}

// ── Missing state behaves like a fresh page ────────────────────────────────
{
  equal('undefined previous resumes armed',
    resumeAutoState(undefined, { captured: false }).state.disarmed, false)
  equal('undefined previous is not an ignored resume',
    resumeAutoState(undefined).ignored, false)
  equal('the default captured flag is false',
    resumeAutoState({ ...createAutoState(), disarmed: true }).ignored, false)
}

// ── A detector stop/start is not a new presentation ──────────────────────
// The detector toggle calls stopLiveDetection (which resumes the state) and
// setLiveDetectionEnabled (which resumes it again). Neither may clear the guard:
// capture → detector off → detector on must not stage the same card again.
{
  const captured = { ...disarmedAfterCapture(), absentSince: 100 }
  const stopped = resumeAutoState(captured, { captured: true })
  const restarted = resumeAutoState(stopped.state, { captured: true })
  equal('a detector stop preserves the captured card\'s guard', stopped.state.disarmed, true)
  equal('a detector restart preserves it too', restarted.state.disarmed, true)
  equal('the restart is reported as an ignored resume', restarted.ignored, true)
  equal('a restart still drops the stale hold window', restarted.state.anchorTs, null)
}

// ── A staged capture disarms, whichever path produced it ──────────────────
// A manual tap is a capture too: leaving the hold open lets auto fire again
// for the same card. The guard must also clear the hold window.
{
  const disarmed = disarmedAfterCapture()
  equal('a staged capture is disarmed', disarmed.disarmed, true)
  equal('a staged capture clears the hold window', {
    anchorCorners: disarmed.anchorCorners,
    anchorTs: disarmed.anchorTs,
    lastCorners: disarmed.lastCorners,
    lastQualifyingTs: disarmed.lastQualifyingTs,
  }, {
    anchorCorners: null,
    anchorTs: null,
    lastCorners: null,
    lastQualifyingTs: null,
  })
}

// ── A refusal is not a capture ────────────────────────────────────────────
// A full tray refuses without staging anything, so the card is still owed a
// capture and must be re-armed like every other refusal.
{
  const rearmed = rearmedAfterRefusal()
  equal('a refusal re-arms the presentation', rearmed.disarmed, false)
  equal('a refusal clears the hold window', rearmed.anchorTs, null)
}

if (failures) {
  console.error(`${failures} auto-capture resume check(s) failed`)
  process.exit(1)
}
console.log('auto-capture resume sanity check passed')
