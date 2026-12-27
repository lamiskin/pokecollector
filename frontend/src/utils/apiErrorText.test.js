import { describe, expect, it } from 'vitest'
import { apiErrorDetail } from './apiErrorText'

const failure = detail => ({ response: { data: { detail } } })

describe('server error text', () => {
  it('is always text, so a toast can show it', () => {
    expect(apiErrorDetail(failure('No.'), 'Failed')).toBe('No.')
    expect(apiErrorDetail(failure([{ loc: ['body', 'quantity'], msg: 'Too low', type: 'x' }]), 'Failed')).toBe('quantity: Too low')
    expect(apiErrorDetail(failure({ code: 'busy', message: 'Busy' }), 'Failed')).toBe('Busy')
  })

  it('falls back without a server reason', () => {
    for (const error of [undefined, new Error('Network Error'), failure(''), failure([])]) {
      expect(apiErrorDetail(error, 'Failed')).toBe('Failed')
    }
  })
})
