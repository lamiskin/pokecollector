import { describe, expect, it } from 'vitest'

import {
  SCAN_PHOTO_COLLECTORVISION,
  SCAN_PHOTO_PHONE,
  cropCutOffFromHeaders,
  cropEdgeIsMeasured,
  cropSourceFromHeader,
  cropSourceFromHeaders,
} from './scanPhotoSource.js'

describe('the scan photo source rule', () => {
  it('shows a CollectorVision crop for both measured edge verdicts unless it is cut off', () => {
    expect(cropSourceFromHeaders({ source: 'collectorvision', edge: 'clear', cutOff: '0' }))
      .toBe(SCAN_PHOTO_COLLECTORVISION)
    // A complete card 1.5% from the photo edge reads `flush`; it is still shown
    // cropped, with the original one toggle away.
    expect(cropSourceFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '0' }))
      .toBe(SCAN_PHOTO_COLLECTORVISION)
    expect(cropSourceFromHeaders({ source: 'collectorvision', edge: 'flush' }))
      .toBe(SCAN_PHOTO_COLLECTORVISION)
  })

  it('keeps the raw upload when the card is cut off, whatever the edge says', () => {
    expect(cropSourceFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '1' }))
      .toBe(SCAN_PHOTO_PHONE)
    expect(cropSourceFromHeaders({ source: 'collectorvision', edge: 'clear', cutOff: '1' }))
      .toBe(SCAN_PHOTO_PHONE)
  })

  it('keeps the raw upload when the edge was not measured or the source is not CollectorVision', () => {
    for (const headers of [
      { source: 'collectorvision', edge: 'unknown', cutOff: '0' },
      { source: 'collectorvision', cutOff: '0' },
      { source: 'collectorvision', edge: '', cutOff: '0' },
      { source: 'collectorvision', edge: 'touching', cutOff: '0' },
      { source: 'phone', edge: 'clear', cutOff: '0' },
      { edge: 'clear', cutOff: '0' },
      undefined,
    ]) {
      expect(cropSourceFromHeaders(headers)).toBe(SCAN_PHOTO_PHONE)
    }
  })

  it('measures only the two known edge verdicts', () => {
    expect(cropEdgeIsMeasured('clear')).toBe(true)
    expect(cropEdgeIsMeasured(' FLUSH ')).toBe(true)
    expect(cropEdgeIsMeasured('unknown')).toBe(false)
    expect(cropEdgeIsMeasured('')).toBe(false)
    expect(cropEdgeIsMeasured(undefined)).toBe(false)
  })

  it('keeps the source and cut-off header helpers narrow', () => {
    expect(cropSourceFromHeader('CollectorVision')).toBe(SCAN_PHOTO_COLLECTORVISION)
    expect(cropSourceFromHeader('phone')).toBe(SCAN_PHOTO_PHONE)
    expect(cropCutOffFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '1' })).toBe(true)
    expect(cropCutOffFromHeaders({ source: 'collectorvision', edge: 'flush', cutOff: '0' })).toBe(false)
    expect(cropCutOffFromHeaders({ source: 'phone', edge: 'flush', cutOff: '1' })).toBe(false)
  })
})
