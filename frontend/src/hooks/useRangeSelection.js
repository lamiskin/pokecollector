import { useCallback, useEffect, useRef } from 'react'
import { isRangeEvent, itemsBetween } from '../utils/rangeSelection'

/**
 * Shift-click range selection over the current filtered and sorted item array.
 *
 * `resetKey` must change whenever filter, sort, source or page changes; a new
 * key ignores (and clears) the anchor. A refetch with the same key keeps it, so
 * polling or loading more cards does not break a range.
 *
 * `pick(item, event, isSelected)` is called directly in an event handler (never
 * inside a state updater) and returns the items the click changes along with
 * the clicked card's new selected state. `clear()` drops the anchor, for
 * example when leaving select mode.
 */
export function useRangeSelection({ items = [], getId = item => item?.id, canSelect = () => true, resetKey } = {}) {
  const anchorRef = useRef({ key: resetKey, id: null })
  const itemsRef = useRef(items)
  const getIdRef = useRef(getId)
  const canSelectRef = useRef(canSelect)
  itemsRef.current = items
  getIdRef.current = getId
  canSelectRef.current = canSelect

  useEffect(() => {
    anchorRef.current = { key: resetKey, id: null }
  }, [resetKey])

  const clear = useCallback(() => {
    anchorRef.current = { key: resetKey, id: null }
  }, [resetKey])

  const pick = useCallback((item, event, isSelected = false) => {
    const idOf = getIdRef.current
    const selectable = canSelectRef.current || (() => true)
    const key = idOf ? idOf(item) : item?.id
    if (key == null || !selectable(item)) return { targets: [], selected: false }
    const currentItems = itemsRef.current || []
    const anchor = anchorRef.current?.key === resetKey ? anchorRef.current.id : null
    anchorRef.current = { key: resetKey, id: key }
    const nextSelected = !isSelected
    if (isRangeEvent(event) && anchor != null) {
      const between = itemsBetween(currentItems, idOf, anchor, key)
      if (between) return { targets: between.filter(item => selectable(item)), selected: nextSelected }
    }
    return { targets: [item], selected: nextSelected }
  }, [resetKey])

  return { pick, clear }
}
