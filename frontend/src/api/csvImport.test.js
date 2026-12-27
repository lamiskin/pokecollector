import { expect, test, vi } from 'vitest'
import { CSV_IMPORT_TIMEOUT_MS, sendCsvImport } from './csvImport'

const csv = name => new File(['a'], name, { lastModified: 1 })
const failure = status => Object.assign(new Error('failed'), status ? { response: { status } } : {})
const keys = send => send.mock.calls.map(([config]) => config.headers['Idempotency-Key'])

test.each([undefined, 409, 502])('an unknown outcome (%s) is retried with the same key', async status => {
  const file = csv(`unknown-${status}.csv`)
  const send = vi.fn().mockRejectedValueOnce(failure(status)).mockResolvedValue('ok')
  await expect(sendCsvImport('collection', file, send)).rejects.toThrow('failed')
  await sendCsvImport('collection', file, send)
  await sendCsvImport('collection', file, send)
  const [first, retry, later] = keys(send)
  expect(retry).toBe(first)
  expect(later).not.toBe(first)
  expect(send.mock.calls[0][0].timeout).toBe(CSV_IMPORT_TIMEOUT_MS)
})

test('a refused import and another list each get a new key', async () => {
  const file = csv('refused.csv')
  const send = vi.fn().mockRejectedValue(failure(422))
  await sendCsvImport('collection', file, send).catch(() => {})
  await sendCsvImport('collection', file, send).catch(() => {})
  await sendCsvImport('binder-1', file, send).catch(() => {})
  expect(new Set(keys(send)).size).toBe(3)
})
