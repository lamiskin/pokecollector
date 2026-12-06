/**
 * Return an absolute HTTP(S) URL, or null for anything else.
 *
 * Third-party data (for example a scraped marketplace listing link) is rendered
 * as an anchor. `rel="noopener noreferrer"` does not neutralise a `javascript:`
 * or `data:` URL: the scheme itself executes in the app origin on click. Only
 * pass this helper's result to `href`.
 */
export function safeExternalHttpUrl(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  let url
  try {
    url = new URL(value.trim())
  } catch {
    return null
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
  if (!url.hostname) return null
  return url.href
}
