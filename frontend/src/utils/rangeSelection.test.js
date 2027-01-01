import { describe, expect, it, vi } from 'vitest'
import { isRangeEvent, itemsBetween, preventShiftTextSelection } from './rangeSelection'

const items = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }, { id: 'e' }]
const getId = item => item.id
const ids = list => list?.map(item => item.id)

describe('itemsBetween', () => {
  it('is inclusive and follows the array order in both directions', () => {
    expect(ids(itemsBetween(items, getId, 'b', 'd'))).toEqual(['b', 'c', 'd'])
    expect(ids(itemsBetween(items, getId, 'd', 'b'))).toEqual(['b', 'c', 'd'])
  })

  it('includes the single item when both ids match', () => {
    expect(ids(itemsBetween(items, getId, 'c', 'c'))).toEqual(['c'])
  })

  it('ignores ids that are not in the current items', () => {
    expect(itemsBetween(items, getId, 'missing', 'd')).toBeNull()
    expect(itemsBetween(items, getId, 'b', 'missing')).toBeNull()
    expect(itemsBetween(items, getId, null, 'd')).toBeNull()
    expect(itemsBetween(items, getId, 'b', undefined)).toBeNull()
  })

  it('matches numeric and string ids consistently', () => {
    const rows = [{ id: 1 }, { id: 2 }, { id: 3 }]
    expect(ids(itemsBetween(rows, item => item.id, '1', 3))).toEqual([1, 2, 3])
  })

  it('uses the supplied id getter', () => {
    const rows = [{ key: { id: 'one' } }, { key: { id: 'two' } }, { key: { id: 'three' } }]
    expect(itemsBetween(rows, row => row?.key?.id, 'one', 'three').map(row => row.key.id)).toEqual(['one', 'two', 'three'])
  })
})

describe('isRangeEvent', () => {
  it('accepts a React synthetic event or its native event', () => {
    expect(isRangeEvent({ shiftKey: true })).toBe(true)
    expect(isRangeEvent({ shiftKey: false, nativeEvent: { shiftKey: true } })).toBe(true)
    expect(isRangeEvent({ shiftKey: false })).toBe(false)
    expect(isRangeEvent(null)).toBe(false)
  })
})

describe('preventShiftTextSelection', () => {
  it('prevents the shift mousedown and focuses the control under it', () => {
    const focus = vi.fn()
    const preventDefault = vi.fn()
    const control = { focus }
    const mousedown = {
      shiftKey: true,
      preventDefault,
      target: { closest: vi.fn(() => control) },
      currentTarget: { focus: vi.fn() },
    }
    expect(preventShiftTextSelection(mousedown)).toBe(true)
    expect(preventDefault).toHaveBeenCalledTimes(1)
    expect(control.focus).toHaveBeenCalledWith({ preventScroll: true })
  })

  it('leaves a plain mousedown alone', () => {
    const preventDefault = vi.fn()
    const focus = vi.fn()
    const mousedown = {
      shiftKey: false,
      preventDefault,
      target: { closest: vi.fn(() => ({ focus })) },
      currentTarget: { focus },
    }
    expect(preventShiftTextSelection(mousedown)).toBe(false)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
  })

  it('falls back to the current target when the target has no control', () => {
    const focus = vi.fn()
    const preventDefault = vi.fn()
    const currentTarget = { closest: vi.fn(() => null), focus }
    expect(preventShiftTextSelection({
      shiftKey: true,
      preventDefault,
      target: { closest: vi.fn(() => null) },
      currentTarget,
    })).toBe(true)
    expect(focus).toHaveBeenCalledWith({ preventScroll: true })
  })
})
