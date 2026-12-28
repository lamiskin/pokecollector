import { describe, expect, it } from 'vitest'
import { buildPriceHistory, PRICE_HISTORY_SOURCES, quoteHistory } from './priceHistory'

const quote = (amount, finish = 'Normal', extra = {}) => ({
  source: 'tcgplayer', finish, amount, currency: 'USD', eur_rate: 0.5, ...extra,
})
const options = { variant: 'Normal', priceField: 'price_trend' }

describe('buildPriceHistory', () => {
  it('gives each market its own line', () => {
    const { rows, series } = buildPriceHistory([
      { date: '2026-01-01', price_trend: 10, quotes: [quote(30)] },
      { date: '2026-01-02', price_trend: 12, quotes: [quote(15)] },
    ], options)
    expect(rows).toEqual([
      { date: '2026-01-01', cardmarket: 10, tcgplayer: 15 },
      { date: '2026-01-02', cardmarket: 12, tcgplayer: 7.5 },
    ])
    expect(series.map(({ key, change }) => [key, Math.round(change)])).toEqual([['cardmarket', 20], ['tcgplayer', -50]])
  })

  it('charts a card that only one market prices', () => {
    const { series } = buildPriceHistory([{ date: '2026-01-01', price_trend: null, quotes: [quote(30)] }], options)
    expect(series).toMatchObject([{ key: 'tcgplayer', points: 1, change: null }])
  })

  it('has nothing to plot for rows without usable prices', () => {
    expect(buildPriceHistory([{ date: '2026-01-01', price_trend: null, price_market: 0 }], options)).toEqual({ rows: [], series: [] })
    expect(buildPriceHistory(undefined, options)).toEqual({ rows: [], series: [] })
  })

  it('does not show a currency movement as a price movement', () => {
    const { series } = buildPriceHistory([
      { date: '2026-01-01', quotes: [quote(10, 'Normal', { eur_rate: 0.5 })] },
      { date: '2026-01-02', quotes: [quote(10, 'Normal', { eur_rate: 0.9 })] },
    ], options)
    expect(series[0].change).toBe(0)
  })

  it('follows the viewed finish, and names the finish it falls back to', () => {
    const history = [{ date: '2026-01-01', quotes: [quote(2), quote(4, 'Holo')] }]
    expect(buildPriceHistory(history, { ...options, variant: 'Holo' })).toMatchObject({ rows: [{ tcgplayer: 2 }], series: [{ finish: 'Holo' }] })
    expect(buildPriceHistory([{ date: '2026-01-01', quotes: [quote(4, 'Holo')] }], options).series[0].finish).toBe('Holo')
  })

  it('never joins two finishes into one line', () => {
    const { rows } = buildPriceHistory([
      { date: '2026-01-01', quotes: [quote(2)] },
      { date: '2026-01-02', quotes: [quote(40, 'Holo')] },
    ], options)
    expect(rows).toEqual([{ date: '2026-01-01', tcgplayer: 1 }])
  })

  it('charts Suruga-ya yen prices in EUR', () => {
    const yen = amount => ({ source: 'suruga_ya', finish: 'Normal', amount, currency: 'JPY', eur_rate: 0.005 })
    const { rows, series } = buildPriceHistory([
      { date: '2026-01-01', quotes: [yen(1000)] },
      { date: '2026-01-08', quotes: [yen(1200)] },
    ], options)
    expect(rows.map(row => row.suruga_ya)).toEqual([5, 6])
    expect(series).toMatchObject([{ key: 'suruga_ya', label: 'Suruga-ya', finish: 'Normal' }])
  })

  it('accepts another market as one more entry', () => {
    const sources = [...PRICE_HISTORY_SOURCES, { key: 'example', label: 'Example', color: '#fff', read: quoteHistory('example') }]
    const history = [{ date: '2026-01-01', quotes: [{ source: 'example', finish: '', amount: 1000, currency: 'JPY', eur_rate: 0.006 }] }]
    expect(buildPriceHistory(history, options, sources).series).toMatchObject([{ key: 'example', finish: '' }])
  })
})
