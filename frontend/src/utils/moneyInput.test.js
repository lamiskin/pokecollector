import { describe, expect, it } from 'vitest'
import { formatMoneyInputValue, parseEditedMoneyInputValue, parseMoneyInputValue } from './moneyInput'

describe('editing a stored amount', () => {
  it('keeps the stored value while the shown amount is unchanged', () => {
    const shown = formatMoneyInputValue(3.33, 1.6789)
    expect(parseMoneyInputValue(shown, 1.6789)).not.toBe(3.33)
    expect(parseEditedMoneyInputValue(shown, 1.6789, 3.33)).toBe(3.33)
    expect(parseEditedMoneyInputValue('0.00', 1.6789, 0)).toBe(0)
  })

  it('converts a changed amount and clears an emptied one', () => {
    expect(parseEditedMoneyInputValue('10', 2, 3.33)).toBe(5)
    expect(parseEditedMoneyInputValue('10', 2, null)).toBe(5)
    expect(parseEditedMoneyInputValue('', 2, 3.33, null)).toBeNull()
    expect(parseEditedMoneyInputValue('', null, 3.33, null)).toBeNull()
  })
})

describe('money input with unavailable conversion', () => {
  it('does not show a canonical amount under the selected currency symbol', () => {
    expect(formatMoneyInputValue(10, null)).toBe('')
  })

  it('does not convert or submit a value when no rate is available', () => {
    expect(parseMoneyInputValue('10', null)).toBeUndefined()
    expect(parseMoneyInputValue('10', null, null)).toBeNull()
  })
})
