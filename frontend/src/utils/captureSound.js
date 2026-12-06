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
// The alerts (already own it, set aside) are bells, not triangle notes; see
// playBell below.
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
  // 'interrupted' is Safari's state after a call or another app's audio.
  if (ctx.state !== 'running') {
    ctx.resume().catch(() => {})
  }
}

// Every cue starts this far ahead of the audio clock. Scheduled at exactly
// `currentTime`, the first render quantum can already be past the start, so the
// attack (and on a short blip, most of the note) is lost.
const SCHEDULE_LEAD_S = 0.03
// A cue that could only start this long after it was asked for (the context
// had to be woken) describes a moment that has passed: it is dropped.
const LATE_CUE_MS = 600

// Run `play` on a running context. A suspended context (the screen was locked,
// another app took the audio) is woken first and the cue plays once it runs;
// scheduling on a suspended context would leave the cue queued on a stopped
// clock until some later wake, or lost.
function withRunningContext(play) {
  const ctx = audioContext()
  if (!ctx) return
  if (ctx.state === 'running') {
    try {
      play(ctx)
    } catch {
      // Audio is feedback, never a prerequisite.
    }
    return
  }
  const askedAt = Date.now()
  ctx.resume()
    .then(() => {
      if (ctx.state !== 'running' || Date.now() - askedAt > LATE_CUE_MS) return
      try {
        play(ctx)
      } catch {
        // Audio is feedback, never a prerequisite.
      }
    })
    .catch(() => {})
}

/** The audio context's state, for diagnostics: running, suspended, interrupted, closed or none. */
export function captureAudioState() {
  return context ? context.state : 'none'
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
  const start = ctx.currentTime + SCHEDULE_LEAD_S + at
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
  withRunningContext(ctx => {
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
  })
}

// The alerts use a different instrument from the capture blip: a struck bell.
// The capture is a short, filtered triangle note that stops almost at once; a
// bell is a sine with inharmonic partials (×2, ×2.76, ×5.4, the classic struck-
// bar ratios) and a long ring. So the ear hears "an alert" and not "another
// capture" even before it hears which alert. Higher partials die faster, as on
// a real bell, and a 5 kHz lowpass keeps the strike from turning shrill.
const BELL_PARTIALS = Object.freeze([
  { ratio: 1, gain: 1, decay: 1 },
  { ratio: 2, gain: 0.3, decay: 0.6 },
  { ratio: 2.76, gain: 0.22, decay: 0.4 },
  { ratio: 5.4, gain: 0.08, decay: 0.2 },
])

function playBell(ctx, { at, frequency, duration, peak }) {
  const start = ctx.currentTime + SCHEDULE_LEAD_S + at
  const filter = ctx.createBiquadFilter()
  filter.type = 'lowpass'
  filter.frequency.setValueAtTime(5000, start)
  filter.connect(ctx.destination)

  BELL_PARTIALS.forEach(({ ratio, gain: level, decay }) => {
    const end = start + duration * decay
    const oscillator = ctx.createOscillator()
    const gain = ctx.createGain()
    oscillator.type = 'sine'
    oscillator.frequency.setValueAtTime(frequency * ratio, start)
    gain.gain.setValueAtTime(0.0001, start)
    gain.gain.exponentialRampToValueAtTime(peak * level, start + 0.005)
    gain.gain.exponentialRampToValueAtTime(0.0001, end)
    oscillator.connect(gain)
    gain.connect(filter)
    oscillator.start(start)
    oscillator.stop(end + 0.03)
  })
}

// "Already own it" (utils/ownedCue.js): a falling two-bell "ding-dong" (G5 then
// E5), like a doorbell, read as "you've got this one". The looser levels
// (another printing, the same Pokémon) ring only the second, softer bell, so the
// ear can tell "this very card" from "something like it" without looking.
export const OWNED_BELLS = Object.freeze([783.99, 659.25])

export function playOwnedCue(level = 'exact') {
  if (!soundEnabled()) return
  withRunningContext(ctx => {
    const strong = level === 'exact'
    const notes = strong ? OWNED_BELLS : OWNED_BELLS.slice(1)
    notes.forEach((frequency, index) => {
      playBell(ctx, {
        at: 0.05 + index * 0.17,
        frequency,
        duration: 0.7,
        peak: strong ? 0.07 : 0.04,
      })
    })
  })
}

// "Set aside" (utils/setAside.js): a quick rising three-bell sparkle (C6, E6,
// G6), brighter and faster than the owned ding-dong, read as "this one is
// special". `after` delays it in seconds so it follows an owned cue that lands
// at the same time instead of ringing over it.
export const SET_ASIDE_BELLS = Object.freeze([1046.5, 1318.51, 1567.98])
export const SET_ASIDE_AFTER_OWNED = 0.6

export function playSetAsideCue({ after = 0 } = {}) {
  if (!soundEnabled()) return
  const start = Math.max(0, Number(after) || 0)
  withRunningContext(ctx => {
    SET_ASIDE_BELLS.forEach((frequency, index) => {
      playBell(ctx, {
        at: start + 0.05 + index * 0.075,
        frequency,
        duration: 0.55,
        peak: 0.045,
      })
    })
  })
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
