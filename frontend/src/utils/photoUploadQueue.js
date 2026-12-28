// Background own-photo uploads for the scan review page: two at a time, in
// the order the adds happened, while the add flow keeps moving. A failed job
// stays queued for an explicit retry; the queue never rejects and never
// touches component state itself, so a page that unmounts simply stops
// listening while the uploads it already queued finish quietly.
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
      Promise.resolve()
        .then(() => job.run())
        .then(() => {
          active.delete(job)
          notify()
          pump()
        }, () => {
          active.delete(job)
          failed.push(job)
          notify()
          pump()
        })
    }
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      listener(snapshot())
      return () => { listeners.delete(listener) }
    },
    enqueue(run) {
      const job = { run }
      waiting.push(job)
      notify()
      pump()
      return job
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
