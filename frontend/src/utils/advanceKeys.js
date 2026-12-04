// Physical advance inputs for Live scan's capture page.
//
// The two equally valid setups are a fixed PC webcam and a handheld phone. On a
// phone the next card is moved by hand, so an automatic advance cannot be
// detected — but a Bluetooth shutter remote, a page turner, a foot pedal and a
// plain keyboard all deliver ordinary key events. This module maps the keys a
// collector would press for "next" onto the same explicit action the Next card
// button performs.
//
// It is a deliberately small allow-list and it decides nothing about the
// capture: no key outside it is consumed, and the page still applies its own
// explicit-rearm guard, so a key can never capture, bypass a gate or advance
// anything the button could not. Pure and DOM-free apart from asking the event
// target whether it is a focused control; scripts/check-advance-keys.mjs and
// src/utils/advanceKeys.test.js drive it without a camera.

// `event.code` values. A remote or pedal commonly sends Enter (often NumpadEnter
// on a full keyboard), PageDown (a presentation clicker) or MediaTrackNext (a
// shutter remote's "next" button); Space, Enter and ArrowRight are what a
// keyboard and a simple page turner send.
export const ADVANCE_CODES = Object.freeze([
  'Space',
  'Enter',
  'NumpadEnter',
  'ArrowRight',
  'PageDown',
  'MediaTrackNext',
])

// `event.key` values for Space. Older browsers report 'Spacebar'; keeping both
// means the binding does not depend on how the page was built.
export const ADVANCE_KEYS = Object.freeze([' ', 'Spacebar'])

// A focused control owns the keyboard. Typing must never advance, a focused
// button or link already activates itself on Space/Enter (advancing here too
// would fire the action twice), and an open dialog's controls stay theirs.
const CONTROL_SELECTOR = [
  'input',
  'textarea',
  'select',
  '[contenteditable]',
  'button',
  'a[href]',
  '[role="button"]',
].join(', ')

// `event.target` is an Element for a real key press and Document/Window for a
// synthetic one; only an element can be inside a control.
function isControlTarget(target) {
  if (!target || typeof target.closest !== 'function') return false
  return target.closest(CONTROL_SELECTOR) != null
}

/**
 * What a keydown means on Live scan's capture page.
 *
 * Returns `'next'` when the key should perform exactly what the Next card button
 * does, and `null` otherwise — so the page can consume the key only when the
 * intent actually triggers and leave every other press to the browser.
 *
 * `live` is the page's own state: the lab listens only while the camera is live,
 * and every other state (setup, stopped, an error) must leave the key to the
 * browser. A held key (`repeat`) is one press, not many; a modifier chord is a
 * browser shortcut; and a press inside a focused control belongs to that
 * control.
 *
 * Whether the re-arm is allowed is deliberately not decided here: the page
 * applies the same explicitRearmDecision guard as the button, including the
 * capture-in-flight and tray-full refusals.
 */
export function advanceIntent(event, { live = false } = {}) {
  if (!live || !event) return null
  if (event.defaultPrevented) return null
  if (event.repeat) return null
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null
  if (isControlTarget(event.target)) return null
  if (ADVANCE_KEYS.includes(event.key)) return 'next'
  if (ADVANCE_CODES.includes(event.code)) return 'next'
  return null
}
