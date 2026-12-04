import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import TrayItemSheet, { RotatedCardPreview } from './TrayItemSheet'

// The sheet's markup for a tray thumbnail: which rotation the capture shows,
// what the session will use for the next cards, and whether the straightened
// crop offers the phone photo. Clicks, Escape and focus are covered in the
// browser (tests/visual/tray-item-sheet.spec.js).

const phoneItem = {
  sequence: 3,
  previewUrl: 'blob:phone-preview',
  previewSource: 'phone',
  rotationCW: null,
  width: 1200,
  height: 1600,
}

const cvItem = {
  sequence: 4,
  previewUrl: 'blob:crop-preview',
  uploadPreviewUrl: 'blob:full-upload',
  previewSource: 'cv',
  rotationCW: 90,
  width: 1200,
  height: 1600,
}

const sheet = overrides => renderToStaticMarkup(createElement(TrayItemSheet, {
  item: phoneItem,
  sessionRotation: null,
  onClose() {},
  onRotate() {},
  onUseRotation() {},
  onRemove() {},
  ...overrides,
}))

describe('TrayItemSheet', () => {
  it('names the capture and says it is shown as photographed until rotated', () => {
    const markup = sheet()
    expect(markup).toContain('Capture #3')
    expect(markup).toContain('As photographed')
    expect(markup).toContain('role="dialog"')
    expect(markup).toContain('aria-labelledby="tray-item-sheet-title"')
  })

  it('shows the quarter-turn it was rotated to', () => {
    const markup = sheet({ item: { ...phoneItem, rotationCW: 270 } })
    expect(markup).toContain('270°')
    expect(markup).not.toContain('As photographed')
  })

  it('offers rotate, use-for-next-cards and remove, each named for assistive tech', () => {
    const markup = sheet()
    expect(markup).toContain('aria-label="Rotate 90 degrees clockwise"')
    expect(markup).toContain('Use this rotation for the next cards')
    expect(markup).toContain('Remove')
    expect(markup).toContain('aria-label="Close capture"')
  })

  it('reports the rotation the next cards will take, or none', () => {
    expect(sheet({ sessionRotation: null })).toContain('New cards: as photographed')
    expect(sheet({ sessionRotation: 180 })).toContain('New cards: 180°')
    expect(sheet({ sessionRotation: 45 })).toContain('New cards: as photographed')
  })

  it('explains a straightened crop and offers the upload only when one exists', () => {
    const withUpload = sheet({ item: cvItem })
    expect(withUpload).toContain('Straightened preview. The uploaded image is the full photo.')
    expect(withUpload).toContain('Show upload')
    expect(sheet({ item: { ...cvItem, uploadPreviewUrl: null } })).not.toContain('Show upload')
    expect(sheet({ item: phoneItem })).not.toContain('Straightened preview')
  })
})

describe('RotatedCardPreview', () => {
  it('turns a phone photo by its rotation', () => {
    const markup = renderToStaticMarkup(createElement(RotatedCardPreview, { item: { ...phoneItem, rotationCW: 90 } }))
    expect(markup).toContain('src="blob:phone-preview"')
    expect(markup).toContain('rotate(90deg)')
  })

  it('never turns a straightened crop again, whatever its stored rotation', () => {
    const markup = renderToStaticMarkup(createElement(RotatedCardPreview, { item: cvItem }))
    expect(markup).toContain('src="blob:crop-preview"')
    expect(markup).not.toContain('rotate(')
  })

  it('shows the phone upload with the phone rotation when comparing', () => {
    const markup = renderToStaticMarkup(createElement(RotatedCardPreview, { item: cvItem, viewingUpload: true }))
    expect(markup).toContain('src="blob:full-upload"')
    expect(markup).toContain('rotate(90deg)')
  })
})
