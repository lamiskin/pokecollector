import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import CaptureOverlay from './CaptureOverlay'
import { OWNED_VIOLET } from '../utils/ownedCue'
import { SET_ASIDE_TEAL } from '../utils/setAside'

// The first paint of the camera overlay. The status pill's guidance sentences
// appear after a short delay in the browser (tests/visual/capture-overlay.spec.js
// covers them); the captured, duplicate, owned and tray-count states are shown
// at once and are checked here.

const decode = markup => markup
  .replace(/&#x27;/g, "'")
  .replace(/&amp;/g, '&')
  .replace(/&#x2F;/g, '/')

const overlay = (props = {}) => decode(renderToStaticMarkup(createElement(CaptureOverlay, {
  phase: 'none',
  ...props,
})))

// The text of the visible pill, found after the last sr-only status region's
// siblings: the pill is the only element with the tone dot before its label.
const pillText = markup => {
  const match = markup.match(/<span class="h-1\.5 w-1\.5[^"]*"><\/span><span>([^<]*)<\/span>/)
  return match ? match[1] : null
}

describe('CaptureOverlay first paint', () => {
  it('says nothing and draws no pill while no card is in view', () => {
    const markup = overlay({ phase: 'none' })
    expect(pillText(markup)).toBeNull()
    expect(markup).not.toContain('Already got this one')
    expect(markup).not.toContain('Captured')
  })

  it('reads a locked card as detected while the guidance waits its delay', () => {
    expect(pillText(overlay({ phase: 'locked', confirmed: true, tracked: true }))).toBe('Card detected')
  })

  it('shows "Captured" in the green tone when the capture lands', () => {
    const markup = overlay({ phase: 'captured', captureLabel: { title: 'Inkay', number: '137/197' } })
    expect(pillText(markup)).toBe('Captured')
    expect(markup).toContain('color:#22c55e')
    expect(markup).toContain('Card captured: Inkay.')
  })

  it('names the captured card above the ring, with its number', () => {
    const markup = overlay({ phase: 'captured', captureLabel: { title: 'Inkay', number: '137/197' } })
    expect(markup).toContain('>Inkay<')
    expect(markup).toContain('>137/197<')
  })

  it('does not name a card the identity has not settled', () => {
    const markup = overlay({ phase: 'captured', captureLabel: null })
    expect(markup).toContain('Card captured.')
    expect(markup).not.toContain('>Inkay<')
  })

  it('turns a capture whose card is already in the tray into the gold duplicate pill', () => {
    const markup = overlay({
      phase: 'locked',
      duplicate: { key: 'k1', title: 'Inkay', number: '137', where: 'tray' },
    })
    expect(pillText(markup)).toBe('Next card takes it again')
    expect(markup).toContain('Already got this one')
    expect(markup).toContain('Inkay 137')
    expect(markup).toContain('Already in this tray')
    expect(markup).toContain('Press Next card to take it again.')
  })

  it('says where a duplicate waits when it is in the scan queue', () => {
    const markup = overlay({
      phase: 'locked',
      duplicate: { key: 'k2', title: 'Inkay', number: '137', where: 'queue' },
    })
    expect(markup).toContain('Waiting in your scan queue')
    expect(markup).not.toContain('Already in this tray')
  })

  it('cues a card the collector already owns in violet, strong for the exact printing', () => {
    const strong = overlay({
      phase: 'captured',
      owned: { token: 't1', level: 'printing', strong: true, title: 'Already own it', detail: 'Obsidian Flames' },
    })
    expect(strong).toContain('Already own it')
    expect(strong).toContain('Obsidian Flames')
    expect(strong).toContain(`background-color:${OWNED_VIOLET}`)

    const soft = overlay({
      phase: 'captured',
      owned: { token: 't2', level: 'name', strong: false, title: 'You have another printing', detail: '' },
    })
    expect(soft).toContain('You have another printing')
    expect(soft).toContain('background-color:rgba(76,29,149,.88)')
    expect(soft).not.toContain(`background-color:${OWNED_VIOLET}`)
  })

  it('shows a teal set-aside pill on its own', () => {
    const markup = overlay({
      phase: 'captured',
      setAsideNotice: { token: 's1', title: 'Set aside', detail: 'Over $20 · Mitsuhiro Arita' },
    })
    expect(markup).toContain('capture-set-aside-pill')
    expect(markup).toContain('Set aside')
    expect(markup).toContain('Over $20 · Mitsuhiro Arita')
    expect(markup).toContain(`background-color:${SET_ASIDE_TEAL}`)
    expect(markup).not.toContain('capture-owned-pill')
    expect(markup).toContain('Set aside, Over $20 · Mitsuhiro Arita.')
  })

  it('shows the teal and the violet pills together, neither hiding the other', () => {
    const markup = overlay({
      phase: 'captured',
      owned: { token: 't3', level: 'exact', strong: true, title: 'Already own it', detail: 'Obsidian Flames' },
      setAsideNotice: { token: 't3', title: 'Set aside', detail: 'Over $20' },
    })
    expect(markup).toContain('capture-owned-pill')
    expect(markup).toContain('capture-set-aside-pill')
    expect(markup).toContain(`background-color:${OWNED_VIOLET}`)
    expect(markup).toContain(`background-color:${SET_ASIDE_TEAL}`)
    expect(markup).toContain('Already own it, Obsidian Flames. Set aside, Over $20.')
  })

  it('draws no set-aside pill when nothing matched', () => {
    const markup = overlay({ phase: 'captured', setAsideNotice: null })
    expect(markup).not.toContain('capture-set-aside-pill')
    expect(markup).not.toContain(SET_ASIDE_TEAL)
  })

  it('counts the tray in singular and plural, and hides the count when empty', () => {
    expect(overlay({ pendingCount: 1 })).toContain('>1 card<')
    expect(overlay({ pendingCount: 4 })).toContain('>4 cards<')
    expect(overlay({ pendingCount: 0 })).not.toMatch(/ cards?<\/p>/)
  })

  it('keeps the pill silent for a landed capture when the tray is full', () => {
    const markup = overlay({ phase: 'none', reason: 'disarmed', trayFull: true })
    expect(markup).not.toContain('clear the card from view')
    expect(pillText(markup)).toBeNull()
  })
})
