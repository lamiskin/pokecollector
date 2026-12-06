import 'fake-indexeddb/auto'
import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it, vi } from 'vitest'
import {
  TRAY_DB_NAME,
  TRAY_FALLBACK_COPY,
  createTrayStore,
  isUsableTrayRecord,
  trayDatabaseName,
  trayRecordForItem,
} from './captureTrayStore.js'

const itemFor = ({ id, sequence, rotationCW = null, geometry = null, width = 640, height = 480 }) => ({
  id,
  sequence,
  rotationCW,
  geometry,
  width,
  height,
  stagedAt: 1000 + sequence,
  file: new File([`photo-${id}`], `${id}.jpg`, { type: 'image/jpeg' }),
})

const recordFor = (overrides, extra = {}) => trayRecordForItem({
  item: itemFor(overrides),
  ...extra,
})

const fresh = (options = {}) => createTrayStore({ indexedDB: new IDBFactory(), ...options })

describe('capture tray store', () => {
  it('round-trips a record with blobs through write, read and delete', async () => {
    const store = fresh({ userId: 7 })
    const record = recordFor(
      { id: 'a', sequence: 1, rotationCW: 90, geometry: { v: 1 } },
      { attemptId: 'att-1' },
    )

    expect(await store.persist(record)).toBe(true)
    const [restored] = await store.restore()

    expect(restored).toMatchObject({
      v: 1,
      id: 'a',
      sequence: 1,
      rotationCW: 90,
      ptr: { rotationCW: 90, previewSource: 'phone' },
      stagedAt: 1001,
      attemptId: 'att-1',
      width: 640,
      height: 480,
      fileName: 'a.jpg',
      fileType: 'image/jpeg',
    })
    expect(restored.geometry).toEqual({ v: 1 })
    expect(restored.fileBlob).toBeInstanceOf(Blob)
    expect(restored.previewBlob).toBeInstanceOf(Blob)
    // The phone preview is the staged file's own bytes; structured clone keeps
    // the two record fields pointing at one blob, so a write does not double the
    // space a capture takes.
    expect(restored.previewBlob).toBe(restored.fileBlob)
    expect(await restored.fileBlob.text()).toBe('photo-a')
    expect(await restored.previewBlob.text()).toBe('photo-a')

    expect(await store.forget(['a'])).toBe(true)
    expect(await store.restore()).toEqual([])
  })

  it('restores the staging order, not the write order', async () => {
    const store = fresh()
    await store.persist(recordFor({ id: 'c', sequence: 3 }))
    await store.persist(recordFor({ id: 'a', sequence: 1 }))
    await store.persist(recordFor({ id: 'b', sequence: 2 }))

    expect((await store.restore()).map(record => record.sequence)).toEqual([1, 2, 3])
    expect((await store.restore()).map(record => record.id)).toEqual(['a', 'b', 'c'])
  })

  it('deletes only the submitted ids and leaves the rest untouched', async () => {
    const store = fresh()
    for (const [id, sequence] of [['a', 1], ['b', 2], ['c', 3]]) {
      await store.persist(recordFor({ id, sequence }))
    }

    expect(await store.forget(['b'])).toBe(true)
    expect((await store.restore()).map(record => record.id)).toEqual(['a', 'c'])

    expect(await store.forget(['a', 'c'])).toBe(true)
    expect(await store.restore()).toEqual([])
  })

  it('treats a repeated write of one id as an update, never a second record', async () => {
    const store = fresh()
    const record = recordFor({ id: 'a', sequence: 1 })

    expect(await store.persist(record)).toBe(true)
    expect(await store.persist(record)).toBe(true)
    expect(await store.restore()).toHaveLength(1)

    // A later write of the same slot updates it in place (a rotation change on a
    // staged item must not fork the record).
    await store.persist({ ...record, rotationCW: 180, width: 700 })
    const [restored] = await store.restore()
    expect(restored).toMatchObject({ id: 'a', rotationCW: 180, width: 700 })
  })

  it('refuses an unusable record without writing a partial one', async () => {
    const store = fresh()
    const record = recordFor({ id: 'a', sequence: 1 })

    expect(await store.persist({ ...record, fileBlob: null })).toBe(false)
    expect(await store.restore()).toEqual([])

    expect(await store.persist(record)).toBe(true)
    expect(await store.restore()).toHaveLength(1)
  })

  it('falls back to memory and reports once when IndexedDB is unavailable', async () => {
    const onUnavailable = vi.fn()
    // null, not undefined: a default parameter would substitute the global
    // factory this suite's fake-indexeddb/auto installed.
    const store = createTrayStore({ indexedDB: null, onUnavailable })
    const record = recordFor({ id: 'a', sequence: 1 })

    expect(await store.restore()).toEqual([])
    expect(await store.persist(record)).toBe(false)
    expect(await store.forget(['a'])).toBe(false)
    expect(onUnavailable).toHaveBeenCalledTimes(1)
    expect(onUnavailable).toHaveBeenCalledWith(TRAY_FALLBACK_COPY)
    expect(TRAY_FALLBACK_COPY).toBe('Captures will be lost if you leave this page')
    expect(store.unavailable).toBe(true)
  })

  it('reports once when opening the database throws', async () => {
    const onUnavailable = vi.fn()
    const store = createTrayStore({
      indexedDB: {
        open() {
          throw new DOMException('Quota exceeded', 'QuotaExceededError')
        },
      },
      onUnavailable,
    })

    expect(await store.persist(recordFor({ id: 'a', sequence: 1 }))).toBe(false)
    expect(await store.persist(recordFor({ id: 'b', sequence: 2 }))).toBe(false)
    expect(onUnavailable).toHaveBeenCalledTimes(1)
  })

  it('keeps identities in separate databases', async () => {
    expect(trayDatabaseName(null)).toBe(TRAY_DB_NAME)
    expect(trayDatabaseName('')).toBe(TRAY_DB_NAME)
    expect(trayDatabaseName(7)).toBe(`${TRAY_DB_NAME}-u7`)

    const factory = new IDBFactory()
    const anonymous = createTrayStore({ indexedDB: factory })
    const alice = createTrayStore({ indexedDB: factory, userId: 7 })

    await anonymous.persist(recordFor({ id: 'anon', sequence: 1 }))
    await alice.persist(recordFor({ id: 'alice', sequence: 1 }))

    expect((await anonymous.restore()).map(record => record.id)).toEqual(['anon'])
    expect((await alice.restore()).map(record => record.id)).toEqual(['alice'])
  })

  it('only accepts records this version can rebuild', () => {
    const record = recordFor({ id: 'a', sequence: 1 })
    expect(isUsableTrayRecord(record)).toBe(true)
    expect(isUsableTrayRecord({ ...record, v: 999 })).toBe(false)
    expect(isUsableTrayRecord({ ...record, id: '' })).toBe(false)
    expect(isUsableTrayRecord({ ...record, sequence: null })).toBe(false)
    expect(isUsableTrayRecord({ ...record, fileBlob: undefined })).toBe(false)
    expect(isUsableTrayRecord(null)).toBe(false)
  })
})
