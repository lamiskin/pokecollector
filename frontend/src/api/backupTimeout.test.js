import { beforeEach, expect, test, vi } from 'vitest'

const post = vi.fn(() => Promise.resolve({ data: {} }))
const get = vi.fn(() => Promise.reject(new Error('stop before saving the file')))

vi.mock('axios', () => ({
  default: {
    create: () => ({
      post,
      get,
      delete: vi.fn(),
      put: vi.fn(),
      interceptors: { request: { use: vi.fn() }, response: { use: vi.fn() } },
    }),
  },
}))

vi.stubGlobal('localStorage', { getItem: () => null })

const { downloadBackup, restoreBackup } = await import('./client')

beforeEach(() => { post.mockClear(); get.mockClear() })

test('a large backup is not cut off by the 30 s default in either direction', async () => {
  await restoreBackup(new File(['SELECT 1;'], 'backup.sql'))
  await downloadBackup('full').catch(() => {})
  expect(post.mock.calls[0][0]).toBe('/backup/restore')
  expect(post.mock.calls[0][2].timeout).toBeGreaterThanOrEqual(10 * 60 * 1000)
  expect(get.mock.calls[0][0]).toBe('/backup/download')
  expect(get.mock.calls[0][1].timeout).toBeGreaterThanOrEqual(10 * 60 * 1000)
})
