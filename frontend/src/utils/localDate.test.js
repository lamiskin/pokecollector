import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getPeriodCutoff } from '../components/PeriodSelector'
import { localDateString } from './localDate'

describe('local dates', () => {
  const zone = process.env.TZ
  beforeEach(() => {
    process.env.TZ = 'Australia/Brisbane'
    vi.useFakeTimers()
    // 08:30 on 2 March in Brisbane, still 1 March in UTC.
    vi.setSystemTime(new Date('2026-03-01T22:30:00Z'))
  })
  afterEach(() => {
    vi.useRealTimers()
    if (zone === undefined) delete process.env.TZ
    else process.env.TZ = zone
  })

  it('uses the day on the user\'s clock', () => {
    expect(localDateString()).toBe('2026-03-02')
  })

  it('counts periods back from that day', () => {
    expect(getPeriodCutoff('1d')).toBe('2026-03-01')
    expect(getPeriodCutoff('7d')).toBe('2026-02-23')
    expect(getPeriodCutoff('total')).toBeNull()
  })
})
