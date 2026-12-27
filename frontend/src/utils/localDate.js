/** Server timestamps are UTC, usually without saying so; `new Date` would read those as local time. */
export function parseUtcTimestamp(value) {
  if (!value) return Number.NaN
  return Date.parse(/(?:Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`)
}

// The calendar day on the user's own clock. `toISOString()` gives the UTC day,
// which is still yesterday during a morning in Australia or Asia.
export function localDateString(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}
