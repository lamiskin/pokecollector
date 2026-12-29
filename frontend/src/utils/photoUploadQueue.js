// Background own-photo uploads for the scan review page: two at a time, in
// the order the adds happened, while the add flow keeps moving. A failed job
// stays queued for an explicit retry; the queue never rejects and never
// touches component state itself, so a page that unmounts simply stops
// listening while the uploads it already queued finish quietly.
//
// Jobs may carry a key (the scan item id) so an undo can cancel that item's
// waiting or failed upload without touching other items, and wait for an
// upload that is already running before the server reverses the add.
export const PHOTO_UPLOAD_CONCURRENCY = 2

export function createPhotoUploadQueue({ concurrency = PHOTO_UPLOAD_CONCURRENCY } = {}) {
  const limit = Math.max(1, Math.floor(concurrency) || 1)
  const waiting = []
  const active = new Set()
  const failed = []
  const listeners = new Set()

  const snapshot = () => ({ pending: waiting.length + active.size, failed: failed.length })
  const notify = () => {
    const state = snapshot()
    for (const listener of [...listeners]) listener(state)
  }

  const pump = () => {
    while (active.size < limit && waiting.length) {
      const job = waiting.shift()
      active.add(job)
      let finish
      job.done = new Promise(resolve => { finish = resolve })
      Promise.resolve()
        .then(() => job.run())
        .then(() => {
          active.delete(job)
          notify()
          pump()
          finish()
        }, () => {
          active.delete(job)
          if (!job.cancelled) failed.push(job)
          notify()
          pump()
          finish()
        })
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      listener(snapshot())
      return () => { listeners.delete(listener) }
    },
    enqueue(run, { key = null } = {}) {
      const job = { run, key, cancelled: false, done: Promise.resolve() }
      waiting.push(job)
      notify()
      pump()
      return job
    },
    // Cancel every waiting or failed upload for one key and wait for any
    // upload already running for it to settle. A cancelled running upload that
    // fails is not shown as a retryable failure.
    async cancel(key) {
      if (key == null) return
      for (let index = waiting.length - 1; index >= 0; index -= 1) {
        if (waiting[index].key !== key) continue
        waiting[index].cancelled = true
        waiting.splice(index, 1)
      }
      for (let index = failed.length - 1; index >= 0; index -= 1) {
        if (failed[index].key !== key) continue
        failed[index].cancelled = true
        failed.splice(index, 1)
      }
      const running = [...active].filter(job => job.key === key)
      for (const job of running) job.cancelled = true
      notify()
      await Promise.all(running.map(job => job.done))
    },
    // Re-run every failed upload, keeping their original order.
    retryFailed() {
      if (!failed.length) return
      waiting.push(...failed.splice(0))
      notify()
      pump()
    },
    snapshot,
  }
}
