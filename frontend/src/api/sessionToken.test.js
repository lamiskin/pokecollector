// A password change signs out every session and hands this one a new token.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const http = vi.hoisted(() => ({ put: vi.fn(), rejected: null }))
vi.mock('axios', () => ({
  default: {
    isCancel: () => false,
    create: () => ({
      put: http.put, get: vi.fn(), post: vi.fn(), delete: vi.fn(),
      interceptors: {
        request: { use: vi.fn() },
        response: { use: (_ok, rejected) => { http.rejected = rejected } },
      },
    }),
  },
}))

const { changePassword, forceChangePassword, updateUser } = await import('./client')

let store
beforeEach(() => {
  store = new Map([['token', 'old']])
  vi.stubGlobal('localStorage', {
    getItem: key => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, value),
    removeItem: key => store.delete(key),
  })
  vi.stubGlobal('window', { location: { pathname: '/settings', href: '' } })
  http.put.mockResolvedValue({ data: { access_token: 'new' } })
})
afterEach(() => vi.unstubAllGlobals())

const unauthorized = token => http.rejected({
  response: { status: 401 }, config: { headers: { Authorization: `Bearer ${token}` } },
}).catch(() => {})

describe('session token after a password change', () => {
  it.each([
    ['own password', () => changePassword({})],
    ['forced change', () => forceChangePassword('x')],
    ['admin editing their own account', () => updateUser(1, {})],
  ])('keeps this session: %s', async (_name, change) => {
    await change()
    expect(store.get('token')).toBe('new')
  })

  it('stores no token in single-user mode', async () => {
    store.clear()
    await changePassword({})
    expect(store.has('token')).toBe(false)
  })

  it('ignores a late 401 for the replaced token, but not one for the current token', async () => {
    store.set('token', 'new')
    await unauthorized('old')
    expect(store.get('token')).toBe('new')
    await unauthorized('new')
    expect(store.has('token')).toBe(false)
    expect(window.location.href).toBe('/login')
  })
})
