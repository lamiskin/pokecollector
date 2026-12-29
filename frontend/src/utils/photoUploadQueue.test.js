import { describe, expect, it } from 'vitest'
import { createPhotoUploadQueue } from './photoUploadQueue'

const tick = () => new Promise(resolve => setTimeout(resolve, 0))

describe('createPhotoUploadQueue', () => {
  it('runs at most two uploads at once and drains in order', async () => {
    const queue = createPhotoUploadQueue({ concurrency: 2 })
    const started = []
    const releases = []
    for (const id of [1, 2, 3, 4]) {
      queue.enqueue(() => new Promise(resolve => {
        started.push(id)
        releases.push(resolve)
      }))
    }
    await tick()
    expect(started).toEqual([1, 2])
    expect(queue.snapshot()).toEqual({ pending: 4, failed: 0 })
    releases.shift()()
    await tick()
    expect(started).toEqual([1, 2, 3])
    expect(queue.snapshot()).toEqual({ pending: 3, failed: 0 })
    while (releases.length) {
      releases.shift()()
      await tick()
    }
    expect(queue.snapshot()).toEqual({ pending: 0, failed: 0 })
  })

  it('tracks failures and retries them without surfacing an unhandled rejection', async () => {
    const queue = createPhotoUploadQueue({ concurrency: 2 })
    let attempts = 0
    queue.enqueue(() => {
      attempts += 1
      return attempts === 1 ? Promise.reject(new Error('offline')) : Promise.resolve(true)
    })
    await tick()
    expect(queue.snapshot()).toEqual({ pending: 0, failed: 1 })
    queue.retryFailed()
    await tick()
    expect(attempts).toBe(2)
    expect(queue.snapshot()).toEqual({ pending: 0, failed: 0 })
  })

  it('notifies subscribers until they unsubscribe and keeps draining quietly after', async () => {
    const queue = createPhotoUploadQueue({ concurrency: 1 })
    const seen = []
    const unsubscribe = queue.subscribe(state => seen.push(state))
    let release
    queue.enqueue(() => new Promise(resolve => { release = resolve }))
    await tick()
    expect(seen.at(-1)).toEqual({ pending: 1, failed: 0 })
    unsubscribe()
    release()
    await tick()
    expect(seen.at(-1)).toEqual({ pending: 1, failed: 0 })
    expect(queue.snapshot()).toEqual({ pending: 0, failed: 0 })
  })

  it('cancels a waiting upload for one key without touching others', async () => {
    const queue = createPhotoUploadQueue({ concurrency: 1 })
    const started = []
    let release
    queue.enqueue(() => new Promise(resolve => { started.push(1); release = resolve }), { key: 1 })
    queue.enqueue(() => { started.push(2); return Promise.resolve() }, { key: 2 })
    queue.enqueue(() => { started.push(3); return Promise.resolve() }, { key: 3 })
    await tick()
    expect(started).toEqual([1])

    await queue.cancel(2)
    expect(queue.snapshot()).toEqual({ pending: 2, failed: 0 })
    release()
    await tick()
    expect(started).toEqual([1, 3])
    expect(queue.snapshot()).toEqual({ pending: 0, failed: 0 })
  })

  it('cancels a failed upload so retryFailed never reruns it', async () => {
    const queue = createPhotoUploadQueue({ concurrency: 1 })
    let attempts = 0
    queue.enqueue(() => {
      attempts += 1
      return Promise.reject(new Error('offline'))
    }, { key: 7 })
    await tick()
    expect(queue.snapshot()).toEqual({ pending: 0, failed: 1 })

    await queue.cancel(7)
    expect(queue.snapshot()).toEqual({ pending: 0, failed: 0 })
    queue.retryFailed()
    await tick()
    expect(attempts).toBe(1)
  })

  it('waits for an active upload and suppresses its failure when cancelled', async () => {
    const queue = createPhotoUploadQueue({ concurrency: 1 })
    let reject
    let settled = false
    queue.enqueue(() => new Promise((_resolve, fail) => { reject = fail }), { key: 5 })
    await tick()

    const cancelling = queue.cancel(5).then(() => { settled = true })
    await tick()
    expect(settled).toBe(false)
    reject(new Error('photo failed while undoing'))
    await cancelling
    expect(settled).toBe(true)
    expect(queue.snapshot()).toEqual({ pending: 0, failed: 0 })
    queue.retryFailed()
    expect(queue.snapshot()).toEqual({ pending: 0, failed: 0 })
  })
})
