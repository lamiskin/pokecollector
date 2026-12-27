// The calendar day on the user's own clock. `toISOString()` gives the UTC day,
// which is still yesterday during a morning in Australia or Asia.
export function localDateString(date = new Date()) {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}
