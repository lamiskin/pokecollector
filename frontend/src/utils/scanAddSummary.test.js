import { describe, expect, it } from 'vitest'
import { resolveScanItemAddValues } from './scanDefaults'
import { formatScanAddSummary, scanAddSummary } from './scanAddSummary'

const t = key => ({
  'scanner.autoAddSummary': 'Will save {values}',
  'scanner.addSummaryDefaultFinish': 'default finish',
  'scanner.fileIntoNone': 'Collection only',
}[key])

describe('scanAddSummary', () => {
  it('uses the same per-field resolver as the save path', () => {
    const resolution = resolveScanItemAddValues({
      overrides: { condition: { value: 'LP', source: 'individual' } },
      snapshot: { values: { condition: 'MP', variant: 'Reverse Holo' } },
      catalogueVariant: 'Normal',
      lang: 'en',
    })
    expect(resolution.values).toMatchObject({
      condition: 'LP', variant: 'Reverse Holo', printingDetails: [], lang: 'en',
    })
    expect(resolution.sources).toMatchObject({
      condition: 'individual', variant: 'session',
    })
  })

  it('summarises the default NM and default finish when nothing is chosen', () => {
    const summary = scanAddSummary({
      items: [{ id: 1 }, { id: 2 }],
      jobBinder: { id: 4, name: 'Sitting binder' },
    })
    expect(summary.total).toBe(2)
    expect(summary.conditions).toEqual([{ value: 'NM', count: 2 }])
    expect(summary.finishes).toEqual([{ value: null, isDefault: true, count: 2 }])
    expect(summary.destinations).toEqual([{ id: 4, count: 2 }])
    expect(formatScanAddSummary(summary, { t, destinationName: () => 'Sitting binder' }))
      .toBe('Will save NM · default finish · Sitting binder')
  })

  it('shows counts for mixed choices and per-card destinations', () => {
    const summary = scanAddSummary({
      items: [{ id: 1 }, { id: 2 }, { id: 3 }],
      itemDecisions: { 2: { condition: { value: 'LP', source: 'individual' } } },
      stagedSnapshots: {
        1: { values: { variant: 'Holo' } },
        2: { values: { variant: 'Holo' } },
      },
      itemDestinations: { 3: null },
      jobBinder: { id: 4, name: 'Sitting binder' },
    })
    expect(summary.conditions).toEqual([
      { value: 'NM', count: 2 }, { value: 'LP', count: 1 },
    ])
    expect(summary.finishes).toEqual([
      { value: 'Holo', isDefault: false, count: 2 },
      { value: null, isDefault: true, count: 1 },
    ])
    expect(summary.destinations).toEqual([
      { id: 4, count: 2 }, { id: null, count: 1 },
    ])
    expect(formatScanAddSummary(summary, { t, destinationName: () => 'Sitting binder' }))
      .toBe('Will save 2 NM, 1 LP · 2 Holo, 1 default finish · 2 Sitting binder, 1 Collection only')
  })

  it('is empty when there is nothing to add', () => {
    const summary = scanAddSummary({ items: [] })
    expect(summary.total).toBe(0)
    expect(formatScanAddSummary(summary, { t })).toBe('')
  })
})
