const HISTORY_FIELDS = ['price_market', 'price_trend', 'price_low']

const usable = value => {
  if (value == null || typeof value === 'boolean') return null
  const price = Number(value)
  return Number.isFinite(price) && price > 0 ? price : null
}

export function historyPriceField(pricePrimaryField) {
  return HISTORY_FIELDS.includes(pricePrimaryField) ? pricePrimaryField : 'price_market'
}

// The original history columns: the card's standard Cardmarket price, in EUR.
function cardmarketHistory(history, { priceField }) {
  return { finish: '', values: history.map(day => usable(day[historyPriceField(priceField)])) }
}

// A market recorded in the generic `quotes` list. Prefers the viewed finish and
// otherwise uses one the market does have, which the caller must then name.
// The whole line uses its latest rate, so currency movements do not look like
// changes in the card's price.
export function quoteHistory(source) {
  return (history, { variant }) => {
    const quotes = history.map(day => (day.quotes || []).filter(quote => (
      quote.source === source && usable(quote.amount) != null && usable(quote.eur_rate) != null
    )))
    const recorded = quotes.flat()
    if (!recorded.length) return { finish: '', values: [] }
    const finish = recorded.some(quote => quote.finish === variant) ? variant : recorded.at(-1).finish
    const byDay = quotes.map(day => day.find(quote => quote.finish === finish))
    const rate = Number(byDay.filter(Boolean).at(-1).eur_rate)
    return { finish, values: byDay.map(quote => (quote ? Number(quote.amount) * rate : null)) }
  }
}

// One chart line per entry. A new market only needs another entry here.
export const PRICE_HISTORY_SOURCES = [
  { key: 'cardmarket', label: 'Cardmarket', color: '#22c55e', read: cardmarketHistory },
  { key: 'tcgplayer', label: 'TCGPlayer', color: '#60a5fa', read: quoteHistory('tcgplayer') },
  { key: 'suruga_ya', label: 'Suruga-ya', color: '#f59e0b', read: quoteHistory('suruga_ya') },
]

// Chart rows plus one series per market that has something to plot, in EUR.
export function buildPriceHistory(history, options, sources = PRICE_HISTORY_SOURCES) {
  const days = Array.isArray(history) ? history : []
  const rows = days.map(day => ({ date: day.date }))
  const series = []
  for (const { read, ...source } of sources) {
    const { finish, values } = read(days, options)
    const points = values.filter(value => value != null)
    if (!points.length) continue
    values.forEach((value, index) => { rows[index][source.key] = value })
    series.push({
      ...source,
      finish,
      points: points.length,
      change: points.length > 1 ? ((points.at(-1) - points[0]) / points[0]) * 100 : null,
    })
  }
  return { rows: rows.filter(row => series.some(({ key }) => row[key] != null)), series }
}
