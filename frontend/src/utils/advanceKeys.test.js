import { describe, expect, it } from 'vitest'

import { ADVANCE_CODES, ADVANCE_KEYS, advanceIntent } from './advanceKeys'

const LIVE = { live: true }

// A stand-in for an element inside a focused control: `closest` answers the way
// the browser would for the selector the guard asks, so the test exercises the
// guard rather than a stub that always agrees.
const insideControl = (...tokens) => ({
  closest: selector => {
    const asked = selector.split(',').map(token => token.trim())
    return tokens.some(token => asked.includes(token)) ? { tagName: 'CONTROL' } : null
  },
})

// A key press whose target is the page body, not a control.
const plain = { closest: () => null }

const press = (fields = {}) => ({ key: '', code: '', target: plain, ...fields })

describe('mapped advance keys', () => {
  for (const code of ADVANCE_CODES) {
    it(`maps ${code} as a press for the next card`, () => {
      expect(advanceIntent(press({ code }), LIVE)).toBe('next')
    })
  }

  for (const key of ADVANCE_KEYS) {
    it(`maps the ${JSON.stringify(key)} key value as a press for the next card`, () => {
      expect(advanceIntent(press({ key }), LIVE)).toBe('next')
    })
  }

  it('maps Space by its key value or its code, whichever the event carries', () => {
    expect(advanceIntent(press({ key: ' ' }), LIVE)).toBe('next')
    expect(advanceIntent(press({ code: 'Space' }), LIVE)).toBe('next')
  })
})

describe('keys that are not an advance', () => {
  for (const fields of [
    { key: 'a', code: 'KeyA' },
    { key: 'Escape', code: 'Escape' },
    { key: 'Tab', code: 'Tab' },
    { key: 'ArrowLeft', code: 'ArrowLeft' },
    { key: 'ArrowUp', code: 'ArrowUp' },
    { key: 'Backspace', code: 'Backspace' },
    { key: 'MediaPlayPause', code: 'MediaPlayPause' },
    { key: 'Unidentified', code: 'Unidentified' },
  ]) {
    it(`ignores ${fields.key}`, () => {
      expect(advanceIntent(press(fields), LIVE)).toBeNull()
    })
  }

  it('ignores an empty or missing event', () => {
    expect(advanceIntent(press(), LIVE)).toBeNull()
    expect(advanceIntent(null, LIVE)).toBeNull()
  })
})

describe('the lab must be live', () => {
  it('ignores a mapped key when the page is not live', () => {
    expect(advanceIntent(press({ key: ' ', code: 'Space' }), { live: false })).toBeNull()
  })

  it('ignores a mapped key when no live state is given at all', () => {
    expect(advanceIntent(press({ key: ' ', code: 'Space' }))).toBeNull()
  })

  it('accepts the same key once live', () => {
    expect(advanceIntent(press({ key: ' ', code: 'Space' }), LIVE)).toBe('next')
  })
})

describe('modifier chords and held keys are not presses', () => {
  for (const modifier of ['altKey', 'ctrlKey', 'metaKey', 'shiftKey']) {
    it(`ignores Space with ${modifier}`, () => {
      expect(advanceIntent(press({ key: ' ', code: 'Space', [modifier]: true }), LIVE)).toBeNull()
    })

    it(`ignores PageDown with ${modifier}`, () => {
      expect(advanceIntent(press({ key: 'PageDown', code: 'PageDown', [modifier]: true }), LIVE)).toBeNull()
    })
  }

  it('ignores a key that is auto-repeating while held', () => {
    expect(advanceIntent(press({ key: ' ', code: 'Space', repeat: true }), LIVE)).toBeNull()
  })

  it('ignores an event another handler already consumed', () => {
    expect(advanceIntent(press({ key: ' ', code: 'Space', defaultPrevented: true }), LIVE)).toBeNull()
  })
})

describe('a focused control owns the keyboard', () => {
  for (const token of ['input', 'textarea', 'select', '[contenteditable]', 'button', 'a[href]', '[role="button"]']) {
    it(`ignores Space inside ${token}`, () => {
      expect(advanceIntent(press({ key: ' ', code: 'Space', target: insideControl(token) }), LIVE)).toBeNull()
    })
  }

  it('still advances when the target is the page itself', () => {
    expect(advanceIntent(press({ key: ' ', code: 'Space', target: plain }), LIVE)).toBe('next')
  })

  it('still advances when the target has no element API (window or document)', () => {
    expect(advanceIntent(press({ key: 'PageDown', code: 'PageDown', target: {} }), LIVE)).toBe('next')
  })
})
