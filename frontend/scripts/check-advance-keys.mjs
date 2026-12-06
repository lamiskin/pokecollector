// Guards the physical advance binding for Live scan's capture page: a Bluetooth shutter
// remote, a page turner, a foot pedal and a keyboard all send ordinary key
// events, and the capture page must turn exactly those into the same explicit "Next
// card" action. A key may never capture, bypass a gate, or consume a press the
// page is not waiting for.
//
// The listener lives in the page's live camera effect, so it is asserted by
// source shape; the pure mapping is imported and driven directly.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ADVANCE_CODES, ADVANCE_KEYS, advanceIntent } from '../src/utils/advanceKeys.js'
import { explicitRearmDecision } from '../src/utils/captureHandoff.js'

const root = fileURLToPath(new URL('..', import.meta.url))
const read = (...parts) => readFileSync(join(root, ...parts), 'utf8')

const failures = []
const expect = (condition, message) => {
  if (!condition) failures.push(message)
}

const LIVE = { live: true }
const press = (fields = {}) => ({ key: '', code: '', target: { closest: () => null }, ...fields })
const inside = token => ({
  closest: selector => (selector.split(',').map(part => part.trim()).includes(token) ? {} : null),
})

// ── The mapped keys are the documented set and nothing else ────────────────
expect(
  JSON.stringify([...ADVANCE_CODES])
    === JSON.stringify(['Space', 'Enter', 'NumpadEnter', 'ArrowRight', 'PageDown', 'MediaTrackNext']),
  'ADVANCE_CODES must be exactly the documented six codes',
)
expect(
  JSON.stringify([...ADVANCE_KEYS]) === JSON.stringify([' ', 'Spacebar']),
  "ADVANCE_KEYS must be Space's two key values",
)
for (const code of ADVANCE_CODES) {
  expect(advanceIntent(press({ code }), LIVE) === 'next', `${code} must advance`)
}
for (const key of ADVANCE_KEYS) {
  expect(advanceIntent(press({ key }), LIVE) === 'next', `key ${JSON.stringify(key)} must advance`)
}

// ── Everything else stays the page's or the browser's ─────────────────────
expect(advanceIntent(press({ key: 'a', code: 'KeyA' }), LIVE) === null, 'typing must not advance')
expect(advanceIntent(press({ key: 'Escape', code: 'Escape' }), LIVE) === null, 'Escape must not advance')
expect(
  advanceIntent(press({ key: 'MediaPlayPause', code: 'MediaPlayPause' }), LIVE) === null,
  'an unmapped media key must not advance',
)
expect(
  advanceIntent(press({ key: ' ', code: 'Space' }), { live: false }) === null,
  'a page that is not live must not advance',
)
expect(
  advanceIntent(press({ key: ' ', code: 'Space', repeat: true }), LIVE) === null,
  'a held key is one press, not many',
)
for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
  expect(
    advanceIntent(press({ key: ' ', code: 'Space', [modifier]: true }), LIVE) === null,
    `${modifier} must stay a browser shortcut`,
  )
}
for (const token of ['input', 'textarea', 'select', '[contenteditable]', 'button', 'a[href]', '[role="button"]']) {
  expect(
    advanceIntent(press({ key: ' ', code: 'Space', target: inside(token) }), LIVE) === null,
    `a press inside ${token} must belong to that control`,
  )
}

// The guards live in the helper, not in the page, so no call site can skip them.
const keys = read('src', 'utils', 'advanceKeys.js')
for (const guard of ['repeat', 'defaultPrevented', 'altKey', 'ctrlKey', 'metaKey', 'shiftKey', 'CONTROL_SELECTOR']) {
  expect(keys.includes(guard), `advanceKeys.js must apply the ${guard} guard`)
}

// ── The page wires the binding to the button's own path ───────────────────
const page = read('src', 'pages', 'LiveScanCapture.jsx')
expect(
  page.includes("import { advanceIntent } from '../utils/advanceKeys'"),
  'LiveScanCapture.jsx must import the advance binding',
)

const listenerStarts = [...page.matchAll(/const onKeyDown = event => \{/g)].map(match => match.index)
expect(listenerStarts.length === 1, 'LiveScanCapture.jsx must register exactly one advance key handler')
const listenerStart = listenerStarts.length === 1 ? listenerStarts[0] : -1
const effectStart = listenerStart >= 0 ? page.lastIndexOf('useEffect(() => {', listenerStart) : -1
const effectEnd = listenerStart >= 0 ? page.indexOf('}, [status])', listenerStart) : -1
expect(effectStart >= 0 && effectEnd > listenerStart, 'the key listener must live in a [status] effect')
const effect = page.slice(Math.max(0, effectStart), Math.max(0, effectEnd))
const listener = page.slice(Math.max(0, listenerStart), Math.max(0, effectEnd))

expect(
  effect.includes("if (status !== 'live') return undefined"),
  'the key listener must exist only while the camera is live',
)
expect(
  effect.includes("window.addEventListener('keydown', onKeyDown)"),
  'the key listener must be on the window',
)
expect(
  effect.includes("return () => window.removeEventListener('keydown', onKeyDown)"),
  'the key listener must be removed when the camera stops',
)
expect(
  listener.includes("advanceIntent(event, { live: status === 'live' })"),
  'the handler must ask advanceIntent for the live page',
)
expect(
  listener.includes('if (!nextCardAvailable()) return'),
  'the key must be ignored exactly where the Next card button is unavailable',
)
expect(
  listener.includes("nextCardSourceRef.current = 'key'")
    && listener.includes('rearmNextCard()'),
  "the key must run the Next card action itself, recorded with source 'key'",
)
expect(!listener.includes("rearmNextCard('"), 'the key must call the same no-argument action as the button')
expect(
  !listener.includes('recordDiagEvent('),
  'the key path must not invent events or refusal reasons of its own',
)
expect(
  !/(captureFrame|captureWithFreshGeometry)\(/.test(listener),
  'the key listener must never capture directly',
)
expect(
  !listener.includes('autoStateRef.current ='),
  'the key listener must not bypass the re-arm transition',
)

// preventDefault may appear once in the whole page, after the intent check, so
// Space still scrolls and PageDown still pages whenever the lab is not waiting
// for a card.
const prevented = listener.indexOf('event.preventDefault()')
const intentCheck = listener.indexOf("if (intent !== 'next') return")
expect(prevented >= 0, 'the key path must prevent the browser default when it acts')
expect(
  intentCheck >= 0 && intentCheck < prevented,
  'preventDefault must follow the intent check, so unmapped keys stay the browser\'s',
)
expect((listener.match(/preventDefault/g) || []).length === 1, 'the handler must prevent the default at most once')
expect(
  (page.match(/\.preventDefault\(/g) || []).length === 1,
  'no other key or event in the page may be prevented',
)

// One guard, one transition: the button and the key share both. The page's
// auto-hold check also asserts this shape, so it is written the way that check
// sees it (one no-argument action containing the whole explicit path).
const blockOf = marker => {
  const start = page.indexOf(marker)
  if (start < 0) return ''
  const open = page.indexOf('{', start)
  let depth = 0
  for (let i = open; i < page.length; i += 1) {
    if (page[i] === '{') depth += 1
    else if (page[i] === '}') {
      depth -= 1
      if (depth === 0) return page.slice(open, i + 1)
    }
  }
  return ''
}

const availableAt = page.indexOf('const nextCardAvailable = () =>')
const actionAt = page.indexOf('const rearmNextCard = () =>')
expect(availableAt >= 0 && actionAt > availableAt, 'the key must ask the same availability helper as the button')
const available = page.slice(Math.max(0, availableAt), Math.max(0, actionAt))
const action = blockOf('const rearmNextCard = () =>')
expect(action.length > 0, 'the explicit action must stay the one no-argument function')
for (const body of [available, action]) {
  expect(body.includes('explicitRearmDecision({'), 'the guard must be the tested helper')
  expect(body.includes('disarmed: autoStateRef.current.disarmed'), 'the guard must consult the latch')
  expect(body.includes('captureInFlight: captureInFlightRef.current'), 'the guard must consult the busy flag')
  expect(body.includes('trayFull: trayBlocked()'), 'the guard must consult the tray')
}
expect(
  available.includes('autoCaptureRef.current') && available.includes('!sheetOpenRef.current'),
  'the key must also require auto capture and a closed review drawer',
)
expect(
  action.includes("const source = nextCardSourceRef.current")
    && action.includes("nextCardSourceRef.current = 'button'"),
  'the action must consume the press origin and reset it to the button default',
)
expect(
  action.includes("recordDiagEvent('rearm-refused', { reason: decision.reason, source: 'explicit' })"),
  'the button refusal must keep its recorded reason and source',
)
expect(action.includes('rearmAutoCapture()'), 'the action must re-arm through the same presentation transition')
expect(
  action.includes("recordDiagEvent('rearm-check', {") && /reason: 'explicit',\s*source,/.test(action),
  "a re-arm check must name reason 'explicit' and the press source",
)
expect(
  action.includes("recordDiagEvent('auto-rearm', { reason: 'explicit' })"),
  'the auto-rearm event must keep its existing shape',
)
expect(page.includes('onClick={rearmNextCard}'), 'the Next card button must use the shared action')

// The refusal reasons the key can reach are the button's own, defined once in
// captureHandoff.js; the key is ignored before the refused states.
expect(explicitRearmDecision({ captureInFlight: true }).reason === 'capture-in-flight', 'the busy refusal must be unchanged')
expect(explicitRearmDecision({ trayFull: true }).reason === 'tray-full', 'the tray-full refusal must be unchanged')
expect(explicitRearmDecision({}).reason === 'armed', 'the armed refusal must be unchanged')
expect(explicitRearmDecision({ disarmed: true }).reason === 'explicit', 'the accepted reason must be unchanged')
const refused = [...page.matchAll(/recordDiagEvent\('rearm-refused', \{([^}]*)\}\)/g)]
expect(refused.length === 1, 'the re-arm refusal must be recorded from one place')
expect(
  refused[0]?.[1].includes('reason: decision.reason'),
  "a refusal must use the decision's own reason",
)
expect(
  !/reason: ['"]/.test(refused[0]?.[1] ?? ''),
  'no new refusal reason literal may be invented for the key path',
)

// The binding is visible on the action itself.
const titleAt = page.indexOf('const nextCardTitle =')
const title = page.slice(Math.max(0, titleAt), page.indexOf('const nextCardNoticeState', Math.max(0, titleAt)))
expect(titleAt >= 0, 'the page must own the Next card title')
expect(/Space/.test(title), 'the Next card title must name Space')
expect(/remote/i.test(title), 'the Next card title must name a remote')

if (failures.length) {
  console.error('advance-keys check failed:')
  for (const failure of failures) console.error(`- ${failure}`)
  process.exit(1)
}
console.log('advance-keys check passed')
