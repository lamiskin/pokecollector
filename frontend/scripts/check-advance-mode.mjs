// Guards the one way from a captured card to the next (since 2026-12-02).
//
// After a capture the presentation is latched. Next card, card motion (the
// captured card has left, or a different card is detected elsewhere) and live
// identity naming a new card each release it, through the same guards and one
// once-per-capture marker, whichever comes first. There is no advance mode,
// fixed-camera absence rule or camera-motion pause any more; this check also
// asserts they stay gone from the page.
//
// Run with: node scripts/check-advance-mode.mjs
import { readFileSync } from 'node:fs'

import { TRACKING_ADVANCE_NOTICE_COPY } from '../src/utils/autoHold.js'
import { identityAdvanceDecision, motionAdvanceDecision } from '../src/utils/captureHandoff.js'

let failures = 0
let checks = 0
const check = (name, ok, detail = '') => {
  checks += 1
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
// `pageBodyOf` returns the brace-balanced body of the first `{ ... }` after
// `marker`, which is enough to inspect one handler.
const pageSource = readFileSync(new URL('../src/pages/LiveScanCapture.jsx', import.meta.url), 'utf8')
const pageBodyOf = marker => {
  const start = pageSource.indexOf(marker)
  if (start < 0) return ''
  const open = pageSource.indexOf('{', start)
  let depth = 0
  for (let i = open; i < pageSource.length; i += 1) {
    if (pageSource[i] === '{') depth += 1
    else if (pageSource[i] === '}') {
      depth -= 1
      if (depth === 0) return pageSource.slice(open, i + 1)
    }
  }
  return ''
}

const ready = {
  wouldRearm: { by: 'gone', sinceSeedMs: 1400 },
  attemptId: 'att-1',
  appliedFor: null,
  autoCapture: true,
  sheetOpen: false,
  disarmed: true,
  captureInFlight: false,
  trayFull: false,
}

// ── Card motion releases the latch like a Next press ─────────────────────
{
  const decide = patch => motionAdvanceDecision({ ...ready, ...patch })
  equal('a captured card the tracker says has gone is released', decide({}), { rearm: true, markApplied: true, reason: 'card-motion' })
  equal('not before the tracker says so', decide({ wouldRearm: null }), { rearm: false, markApplied: false, reason: 'tracker-waiting' })
  equal('one capture releases the latch once', decide({ appliedFor: 'att-1' }), { rearm: false, markApplied: false, reason: 'already-applied' })
  equal('a later capture is its own advance', decide({ appliedFor: 'att-0' }).rearm, true)
  equal('waits while a capture is staging, without spending the advance',
    decide({ captureInFlight: true }), { rearm: false, markApplied: false, reason: 'capture-in-flight' })
  equal('waits while the tray is full', decide({ trayFull: true }).markApplied, false)
  equal('waits while the review sheet is open', decide({ sheetOpen: true }), { rearm: false, markApplied: false, reason: 'sheet-open' })
  equal('needs automatic capture on', decide({ autoCapture: false }).rearm, false)
  equal('a latch already released (Next pressed first) spends it without re-arming',
    decide({ disarmed: false }), { rearm: false, markApplied: true, reason: 'armed' })
  equal('the latched notice says to move on', TRACKING_ADVANCE_NOTICE_COPY, 'Move on to the next card.')

  const advanceBody = pageBodyOf('const tryMotionAdvance = () =>')
  check('the page releases through the same re-arm as Next card', advanceBody.includes('rearmAutoCapture()'))
  check('the page records the advance as card-motion', advanceBody.includes("reason: 'card-motion'"))
  check('the page spends the advance only when the decision says so',
    advanceBody.includes('if (decision.markApplied) motionAdvanceAppliedRef.current = current.attemptId'))
  check('card motion is always on', pageSource.includes('const motionShadowOnRef = useRef(true)'))
}

// ── Live identity is a second route to the same release ──────────────────
{
  const byIdentity = patch => identityAdvanceDecision({ ...ready, wouldRearm: { attemptId: 'att-1', from: 'mareep|27', to: 'shinx|26' }, ...patch })
  equal('a new card named by identity is released', byIdentity({}), { rearm: true, markApplied: true, reason: 'card-identity' })
  equal('... once: card motion having released it first spends it', byIdentity({ appliedFor: 'att-1' }).reason, 'already-applied')
  equal('... through the same guards (a capture still staging waits)', byIdentity({ captureInFlight: true }),
    { rearm: false, markApplied: false, reason: 'capture-in-flight' })
  equal('... and the review sheet', byIdentity({ sheetOpen: true }).rearm, false)
  equal('the next-capture report never releases anything',
    byIdentity({ wouldRearm: { attemptId: 'att-1', by: 'next-capture' } }), { rearm: false, markApplied: false, reason: 'next-capture' })
  equal('nothing without an identity change', byIdentity({ wouldRearm: null }).rearm, false)

  const identityBody = pageBodyOf('const tryIdentityAdvance = wouldRearm =>')
  check('identity releases through the same re-arm as Next card', identityBody.includes('rearmAutoCapture()'))
  check('identity records the advance as card-identity', identityBody.includes("reason: 'card-identity'"))
  check('identity and card motion share one once-per-capture marker',
    identityBody.includes('appliedFor: motionAdvanceAppliedRef.current')
      && identityBody.includes('motionAdvanceAppliedRef.current = wouldRearm.attemptId'))
  check('identity speaks when its shadow says a new card is in view',
    pageSource.includes("if (type === 'identity-would-rearm') identityAdvanceRef.current?.(payload)"))
  check('a held identity advance is retried with later answers',
    pageSource.includes('if (waitingAdvance.attemptId === identityShadow().status.captured?.attemptId) tryIdentityAdvance(waitingAdvance)'))
}

// ── A detector result never releases the latch ───────────────────────────
{
  const evaluateBody = pageBodyOf('const evaluateAutoCapture = result =>')
  const latched = evaluateBody.slice(evaluateBody.indexOf('if (state.disarmed) {'))
  check('a latched presentation ignores detector results',
    /^if \(state\.disarmed\) \{\s*(\/\/[^\n]*\n\s*)*return\s*\}/.test(latched), latched.slice(0, 200))
  for (const gone of ['setAdvanceMode', 'ADVANCE_MODE_', 'advanceSuspended', 'fixedCameraAbsenceStep',
    'absenceEvidenceStep', 'sceneMotionStep', 'devicemotion', 'checkSignatureRearm']) {
    check(`the page no longer has ${gone}`, !pageSource.includes(gone))
  }
}

if (failures) {
  console.error(`${failures} advance check(s) failed`)
  process.exit(1)
}
console.log(`advance sanity check passed (${checks} checks)`)
