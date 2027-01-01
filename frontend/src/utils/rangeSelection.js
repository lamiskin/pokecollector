const FOCUSABLE_SELECTOR = 'button, a[href], input, select, textarea, [tabindex], [role="button"]'

/**
 * The items between two ids in the current displayed order, both inclusive and
 * in either direction. Works on the filtered and sorted array a surface shows,
 * never on the DOM, so a virtualized grid can range over offscreen cards.
 * Returns null when either id is missing.
 */
export function itemsBetween(items, getId = item => item?.id, anchorId, targetId) {
  if (!Array.isArray(items) || anchorId == null || targetId == null) return null
  const anchorKey = String(anchorId)
  const targetKey = String(targetId)
  let from = -1
  let to = -1
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]
    if (item == null) continue
    const id = getId(item)
    if (id == null) continue
    const key = String(id)
    if (from < 0 && key === anchorKey) from = index
    if (to < 0 && key === targetKey) to = index
    if (from >= 0 && to >= 0) break
  }
  if (from < 0 || to < 0) return null
  const [low, high] = from <= to ? [from, to] : [to, from]
  return items.slice(low, high + 1)
}

/** Whether a click or mousedown is a Shift-click, React synthetic or native. */
export function isRangeEvent(event) {
  return Boolean(event?.shiftKey || event?.nativeEvent?.shiftKey)
}

/**
 * Keep a Shift-click from extending the page's text selection. Preventing the
 * mousedown also suppresses the browser's default focus move, so the control
 * under the pointer is focused explicitly.
 */
export function preventShiftTextSelection(mousedown) {
  if (!isRangeEvent(mousedown)) return false
  mousedown.preventDefault?.()
  const target = mousedown.target
  const current = mousedown.currentTarget
  const fromTarget = typeof target?.closest === 'function' ? target.closest(FOCUSABLE_SELECTOR) : null
  const fromCurrent = typeof current?.closest === 'function' ? current.closest(FOCUSABLE_SELECTOR) : null
  const control = fromTarget
    || fromCurrent
    || (current && typeof current.focus === 'function' ? current : null)
    || (target && typeof target.focus === 'function' ? target : null)
  if (control && typeof control.focus === 'function') control.focus({ preventScroll: true })
  return true
}
