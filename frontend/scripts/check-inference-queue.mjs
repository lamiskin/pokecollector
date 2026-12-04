// Two queued inference tasks must never overlap: one ORT session cannot run
// concurrently under asyncify. This imports the worker module itself - not a
// copy of its queue - so breaking the worker's queue fails this check. The
// worker is emitted verbatim as a blob-worker asset (see check-worker-imports),
// so it cannot import a shared helper; the queue lives there and is exported.
import assert from 'node:assert/strict'

// The worker installs its message handler on `self` at module scope. Nothing
// else at module scope touches a worker global, so a bare stub is enough.
globalThis.self = { onmessage: null }
const { createSerialQueue } = await import('../src/workers/cardDetector.worker.js')

const deferred = () => {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// The second task may not start until the first resolves, even when the first
// is held open indefinitely; the queue then drains in order.
async function assertSerial(queue, label) {
  const events = []
  const gate = deferred()
  const first = queue(async () => {
    events.push('first:start')
    await gate.promise
    events.push('first:end')
    return 'first'
  })
  const second = queue(async () => {
    events.push('second:start')
    return 'second'
  })

  // Give an unserialised queue every chance to start the second task early.
  await wait(20)
  assert.deepEqual(
    events,
    ['first:start'],
    `${label}: the second task started before the first resolved`,
  )

  gate.resolve()
  assert.deepEqual(
    await Promise.all([first, second]),
    ['first', 'second'],
    `${label}: each task must resolve to its own result`,
  )
  assert.deepEqual(
    events,
    ['first:start', 'first:end', 'second:start'],
    `${label}: two tasks overlapped`,
  )
}

// A rejection must surface to its caller and must not break the chain for the
// next task.
async function assertDrainsAfterRejection(queue, label) {
  const events = []
  const failing = queue(async () => {
    events.push('fail:start')
    throw new Error('boom')
  })
  await assert.rejects(failing, /boom/, `${label}: the task's rejection must surface`)

  const after = queue(async () => {
    events.push('after:start')
    return 'after'
  })
  let result
  try {
    result = await after
  } catch (error) {
    assert.fail(
      `${label}: the queue must drain after a rejection (next task failed: ${error.message})`,
    )
  }
  assert.equal(result, 'after', `${label}: the queue must drain after a rejection`)
  assert.deepEqual(events, ['fail:start', 'after:start'], `${label}: order after a rejection`)
}

const queue = createSerialQueue()
await assertSerial(queue, 'worker queue')
await assertDrainsAfterRejection(queue, 'worker queue')

// Sensitivity proof, harness-only: the same assertions must fail for a queue
// that does not chain, and for one whose tail is left rejected. If either
// negative control passes, this check could not catch the regression it exists
// for. Production code is untouched here.
const unserialised = task => Promise.resolve().then(task)
await assert.rejects(
  assertSerial(unserialised, 'negative control'),
  /negative control: the second task started before the first resolved/,
  'the overlap assertion cannot fail, so it proves nothing',
)

const brokenTail = (() => {
  let tail = Promise.resolve()
  return task => {
    const next = tail.then(task)
    tail = next // no .catch: the tail stays rejected
    return next
  }
})()
await assert.rejects(
  assertDrainsAfterRejection(brokenTail, 'negative control'),
  /negative control: the queue must drain after a rejection/,
  'the drain assertion cannot fail, so it proves nothing',
)

console.log('inference queue sanity check passed')
