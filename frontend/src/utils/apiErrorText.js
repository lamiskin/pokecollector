export const formatApiErrorDetail = (detail) => {
  if (!detail) return ''
  if (typeof detail === 'string') return detail
  if (Array.isArray(detail)) {
    return detail.map(formatApiErrorDetail).filter(Boolean).join('; ')
  }
  if (typeof detail === 'object') {
    const message = detail.msg || detail.message || detail.detail
    const loc = Array.isArray(detail.loc)
      ? detail.loc.filter(part => part !== 'body').join('.')
      : ''
    if (message) return loc ? `${loc}: ${formatApiErrorDetail(message)}` : formatApiErrorDetail(message)
    try {
      return JSON.stringify(detail)
    } catch {
      return ''
    }
  }
  return String(detail)
}

/**
 * The server's reason for a failed request as text, or the fallback. A 422
 * answers with a list of objects, which React cannot render.
 */
export const apiErrorDetail = (error, fallback) => (
  formatApiErrorDetail(error?.response?.data?.detail) || fallback
)
