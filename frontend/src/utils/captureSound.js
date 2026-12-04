// Live scan's earcons, synthesised with WebAudio so there is no asset to ship.
//
// Both cues are deliberately quiet and short: the phone is held a hand's width
// from the user's face, so a bright notification chime would be startling and
// would read as a system alert rather than as feedback for their own action.
//
// Success: a soft triangle-wave rise of a perfect fifth (F4 349.23 Hz for 85 ms,
// then C5 523.25 Hz for 120 ms, starting 70 ms in). Triangle's odd harmonics
// only carry the fundamental through a small phone speaker — sine alone gets
// lost over a room's noise floor — and the ~1.5 kHz lowpass keeps the upper
// partials from turning shrill. Both notes decay to near silence instead of
// being cut, so the capture feels finished rather than clipped.
//
// Refusal: one low triangle note (E3 164.81 Hz) gliding down to C3 130.81 Hz
// over 140 ms, lowpassed at 480 Hz and peaking at roughly half the success
// gain. Lower and duller, so it reads as "nothing happened" without sounding
// like an error.
//
// The AudioContext is only ever created or resumed from a user gesture. If the
// browser has no WebAudio, or denies it, every cue is a silent no-op.

const STORAGE_KEY = 'live-scan-sound'

let context = null
let enabled = null
let lastRefusalAt = -Infinity


function soundEnabled() {
  if (enabled == null) {
    try {
      enabled = typeof window === 'undefined'
        ? true
        : window.localStorage.getItem(STORAGE_KEY) !== 'off'
    } catch {
      // Storage can be unavailable (private mode, blocked cookies): default on.
      enabled = true
    }
  }
  return enabled
}

export function isCaptureSoundEnabled() {
  return soundEnabled()
}

export function setCaptureSoundEnabled(value) {
  enabled = Boolean(value)
  try {
    window.localStorage.setItem(STORAGE_KEY, enabled ? 'on' : 'off')
  } catch {
    // The choice still holds for this page even if it cannot be persisted.
  }
}

function audioContext() {
  // The browser can close the context after an audio interruption; a closed
  // context cannot be reused, but the next gesture can unlock a new one.
  if (context && context.state !== 'closed') return context
  context = null
  const Ctor = typeof window === 'undefined'
    ? null
    : (window.AudioContext || window.webkitAudioContext)
  if (!Ctor) return null
  try {
    context = new Ctor()
  } catch {
    context = null
  }
  return context
}

// Call from a click handler (starting the camera counts). Creating an
// AudioContext outside a gesture leaves it suspended, and a suspended context
// cannot be resumed later from the capture path's async callback.
export function primeCaptureAudio() {
  const ctx = audioContext()
  if (!ctx) return
  if (ctx.state === 'suspended') {
    ctx.resume().catch(() => {})
  }
}

function playTone(ctx, {
  at,
  frequency,
  toFrequency = frequency,
  duration,
  peak,
  cutoff,
  attack,
}) {
  const start = ctx.currentTime + at
  const end = start + duration
  const oscillator = ctx.createOscillator()
  const filter = ctx.createBiquadFilter()
  const gain = ctx.createGain()

  oscillator.type = 'triangle'
  oscillator.frequency.setValueAtTime(frequency, start)
  if (toFrequency !== frequency) {
    oscillator.frequency.exponentialRampToValueAtTime(toFrequency, end)
  }

  filter.type = 'lowpass'
  filter.frequency.setValueAtTime(cutoff, start)
  filter.Q.setValueAtTime(0.7, start)

  // Exponential ramps cannot touch zero, so the envelope runs between tiny
  // positive values; starting at -80 dB and fading back to it avoids clicks.
  gain.gain.setValueAtTime(0.0001, start)
  gain.gain.exponentialRampToValueAtTime(peak, start + attack)
  gain.gain.exponentialRampToValueAtTime(0.0001, end)

  oscillator.connect(filter)
  filter.connect(gain)
  gain.connect(ctx.destination)
  oscillator.start(start)
  oscillator.stop(end + 0.03)
}

export function playCaptureSuccess() {
  if (!soundEnabled()) return
  const ctx = audioContext()
  if (!ctx) return
  if (ctx.state === 'suspended') ctx.resume().catch(() => {})
  try {
    // F4 → C5, a perfect fifth: consonant and low enough to stay warm.
    playTone(ctx, {
      at: 0,
      frequency: 349.23,
      duration: 0.085,
      peak: 0.08,
      cutoff: 1500,
      attack: 0.012,
    })
    playTone(ctx, {
      at: 0.07,
      frequency: 523.25,
      duration: 0.12,
      peak: 0.065,
      cutoff: 1600,
      attack: 0.012,
    })
  } catch {
    // Audio is feedback, never a prerequisite for a capture.
  }
}

// "Already own it" (utils/ownedCue.js): a different voice from the capture's
// F4→C5. The exact printing gets a bright rising A major arpeggio; the looser
// levels (another printing, the same Pokémon) a softer two-note version, so the
// ear can tell "this very card" from "something like it" without looking.
export function playOwnedCue(level = 'exact') {
  if (!soundEnabled()) return
  const ctx = audioContext()
  if (!ctx) return
  if (ctx.state === 'suspended') ctx.resume().catch(() => {})
  try {
    // Starts just after the capture chime, so the two never blur together.
    const strong = level === 'exact'
    const notes = strong ? [440, 554.37, 659.25] : [440, 554.37]
    notes.forEach((frequency, index) => {
      playTone(ctx, {
        at: 0.05 + index * 0.085,
        frequency,
        duration: 0.11,
        peak: strong ? 0.075 : 0.04,
        cutoff: strong ? 2400 : 1400,
        attack: 0.01,
      })
    })
  } catch {
    // Audio is feedback, never a prerequisite.
  }
}

// "Set aside" (utils/setAside.js): a third voice, a rising open fifth (D5 then
// A5) that is neither the capture's F4→C5 nor the owned arpeggio. `after` delays
// it in seconds, so it does not blur into an owned cue that lands at the same time.
export function playSetAsideCue({ after = 0 } = {}) {
  if (!soundEnabled()) return
  const ctx = audioContext()
  if (!ctx) return
  if (ctx.state === 'suspended') ctx.resume().catch(() => {})
  try {
    const start = Math.max(0, Number(after) || 0)
    ;[587.33, 880].forEach((frequency, index) => {
      playTone(ctx, {
        at: start + 0.05 + index * 0.09,
        frequency,
        duration: 0.13,
        peak: 0.06,
        cutoff: 1800,
        attack: 0.01,
      })
    })
  } catch {
    // Audio is feedback, never a prerequisite.
  }
}

// Felt as three quick taps, unlike the capture's double buzz.
export const OWNED_VIBRATION_PATTERN = Object.freeze([20, 40, 20, 40, 20])

// A short double buzz on capture where the device can vibrate (Android
// browsers). It is felt in the hand holding the phone, so it is on regardless
// of the sound toggle; a browser without the Vibration API ignores it.
export const CAPTURE_VIBRATION_PATTERN = Object.freeze([16, 45, 26])

export function vibrateCaptureSuccess(nav = typeof navigator === 'undefined' ? null : navigator) {
  try {
    if (typeof nav?.vibrate !== 'function') return false
    return Boolean(nav.vibrate([...CAPTURE_VIBRATION_PATTERN]))
  } catch {
    return false
  }
}
