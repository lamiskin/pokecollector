import { describe, expect, it } from 'vitest'
import {
  RETAKE_EMPTY_COPY,
  RETAKE_IN_FLIGHT_COPY,
  STALL_FALLBACK_COPY,
  STALL_FALLBACK_MS,
  createStallFallback,
  retakeDecision,
  retakeRefusalCopy,
  retakeReplacement,
} from './captureRecovery.js'

const itemFor = (id, sequence, overrides = {}) => ({
  id,
  sequence,
  scanStatus: 'idle',
  status: 'pending',
  ...overrides,
})

const stagedFor = (id, overrides = {}) => ({
  id,
  sequence: 99,
  file: new File(['new-photo'], 'new.jpg', { type: 'image/jpeg' }),
  previewUrl: 'blob:new-photo',
  previewSource: 'phone',
  width: 600,
  height: 800,
  rotationCW: 90,
  geometry: { v: 1 },
  route: 'Phone browser',
  stagedAt: 5000,
  ...overrides,
})

describe('retake decision', () => {
  it('targets the newest unsent capture, the same rule "Undo last" uses', () => {
    const items = [
      itemFor('sent', 1, { scanStatus: 'done' }),
      itemFor('older', 2),
      itemFor('newest', 3),
      itemFor('uploading', 4, { scanStatus: 'uploading' }),
    ]
    const decision = retakeDecision({ items })
    expect(decision.allowed).toBe(true)
    expect(decision.reason).toBe('retake')
    expect(decision.item.id).toBe('newest')
  })

  it('refuses while a capture is in flight instead of queueing the retake', () => {
    const decision = retakeDecision({
      items: [itemFor('newest', 3)],
      captureInFlight: true,
    })
    expect(decision).toMatchObject({ allowed: false, reason: 'capture-in-flight', item: null })
    expect(retakeRefusalCopy(decision.reason)).toBe(RETAKE_IN_FLIGHT_COPY)
  })

  it('refuses when nothing unsent is staged', () => {
    expect(retakeDecision({ items: [] })).toMatchObject({
      allowed: false,
      reason: 'nothing-staged',
      item: null,
    })
    expect(retakeDecision({ items: [itemFor('uploading', 1, { scanStatus: 'uploading' })] }).allowed).toBe(false)
    expect(retakeRefusalCopy('nothing-staged')).toBe(RETAKE_EMPTY_COPY)
  })

  it('falls back to the latest sent capture: Live scan sends before Retake is reached', () => {
    const items = [
      itemFor('sent-old', 1, { scanStatus: 'done', scanJobId: 9 }),
      itemFor('sent-new', 2, { scanStatus: 'done', scanJobId: 9 }),
    ]
    expect(retakeDecision({ items })).toMatchObject({ allowed: true, reason: 'retake-sent', item: { id: 'sent-new' } })
    // An unsent capture still wins: it is replaced in its own slot.
    expect(retakeDecision({ items: [...items, itemFor('staged', 3)] }).reason).toBe('retake')
  })
})

describe('retake replacement', () => {
  const previous = () => ({
    ...itemFor('slot', 4),
    file: new File(['old-photo'], 'old.jpg', { type: 'image/jpeg' }),
    previewUrl: 'blob:old-photo',
    uploadPreviewUrl: 'blob:old-upload',
    previewSource: 'cv',
    width: 480,
    height: 640,
    rotationCW: 270,
    geometry: { v: 1, old: true },
    attemptId: 'att-old',
    condition: 'Penny sleeve',
    card_label: 'Base Set Charizard',
    note: 'dim room',
    route: 'Phone native',
    savedName: 'old.jpg',
    progress: 40,
  })

  it('keeps the slot id and sequence and takes the new photo', () => {
    const plan = retakeReplacement({ previous: previous(), staged: stagedFor('slot') })
    expect(plan).not.toBeNull()
    expect(plan.item.id).toBe('slot')
    expect(plan.item.sequence).toBe(4)
    expect(plan.item.file.name).toBe('new.jpg')
    expect(plan.item.previewUrl).toBe('blob:new-photo')
    expect(plan.item.previewSource).toBe('phone')
    expect(plan.item.rotationCW).toBe(90)
    expect(plan.item.geometry).toEqual({ v: 1 })
    expect(plan.item.stagedAt).toBe(5000)
  })

  it('keeps the collector\'s card metadata but drops state about the old bytes', () => {
    const plan = retakeReplacement({ previous: previous(), staged: stagedFor('slot') })
    expect(plan.item).toMatchObject({
      condition: 'Penny sleeve',
      card_label: 'Base Set Charizard',
      note: 'dim room',
      status: 'pending',
      progress: 0,
      error: '',
      savedName: '',
      scanStatus: 'idle',
      scanProgress: 0,
      scanError: '',
      scanJobId: '',
      uploadPreviewUrl: null,
      attemptId: null,
    })
  })

  it('stages nothing and revokes nothing when no replacement was staged', () => {
    expect(retakeReplacement({ previous: previous() })).toBeNull()
    expect(retakeReplacement({ previous: previous(), staged: null })).toBeNull()
    expect(retakeReplacement({ previous: null, staged: stagedFor('slot') })).toBeNull()
    // A staged item with no preview URL is not a replacement: there is nothing
    // to show and nothing to revoke.
    expect(retakeReplacement({ previous: previous(), staged: stagedFor('slot', { previewUrl: null }) })).toBeNull()
  })

  it('revokes the old photo only through the plan the caller applies after staging', () => {
    const plan = retakeReplacement({ previous: previous(), staged: stagedFor('slot') })
    expect(plan.revoke).toEqual(['blob:old-photo', 'blob:old-upload'])
    expect(plan.revoke).not.toContain(plan.item.previewUrl)
  })

  it('does not revoke the same URL twice', () => {
    const shared = { ...previous(), uploadPreviewUrl: 'blob:old-photo' }
    const plan = retakeReplacement({ previous: shared, staged: stagedFor('slot') })
    expect(plan.revoke).toEqual(['blob:old-photo'])
  })
})

describe('stalled-attempt fallback', () => {
  const armedWithCard = { armed: true, cardPresent: true, captureInFlight: false }

  it('waits two seconds before saying anything', () => {
    const watch = createStallFallback()
    expect(STALL_FALLBACK_MS).toBe(2000)
    expect(STALL_FALLBACK_COPY).toBe('Still moving — hold the card flat')
    expect(watch.update({ ...armedWithCard, now: 0 })).toMatchObject({ show: false, justFired: false })
    expect(watch.update({ ...armedWithCard, now: 1999 })).toMatchObject({ show: false, justFired: false })
  })

  it('appears once and stays for the rest of the stall', () => {
    const watch = createStallFallback()
    watch.update({ ...armedWithCard, now: 0 })
    const fired = watch.update({ ...armedWithCard, now: 2000 })
    expect(fired).toMatchObject({ show: true, justFired: true, copy: STALL_FALLBACK_COPY })

    const later = watch.update({ ...armedWithCard, now: 5000 })
    expect(later).toMatchObject({ show: true, justFired: false, copy: STALL_FALLBACK_COPY })
  })

  it('never fires while unarmed', () => {
    const watch = createStallFallback()
    for (const now of [0, 2000, 5000]) {
      expect(watch.update({ ...armedWithCard, armed: false, now }).show).toBe(false)
    }
  })

  it('never fires when no card is detected', () => {
    const watch = createStallFallback()
    for (const now of [0, 2000, 5000]) {
      expect(watch.update({ ...armedWithCard, cardPresent: false, now }).show).toBe(false)
    }
  })

  it('never fires while a capture is in flight, and needs a fresh two seconds after it', () => {
    const watch = createStallFallback()
    watch.update({ ...armedWithCard, now: 0 })
    // A capture starts just before the line would fire.
    expect(watch.update({ ...armedWithCard, captureInFlight: true, now: 1900 }).show).toBe(false)
    // The stall clock restarted when the capture cleared.
    expect(watch.update({ ...armedWithCard, now: 2000 }).show).toBe(false)
    expect(watch.update({ ...armedWithCard, now: 3900 }).show).toBe(false)
    expect(watch.update({ ...armedWithCard, now: 4000 })).toMatchObject({ show: true, justFired: true })
  })

  it('gives the next stall its own line', () => {
    const watch = createStallFallback()
    watch.update({ ...armedWithCard, now: 0 })
    expect(watch.update({ ...armedWithCard, now: 2000 }).justFired).toBe(true)
    // Disarm (Cancel) ends the episode.
    watch.update({ ...armedWithCard, armed: false, now: 2100 })
    // A new attempt starts from its own clock.
    watch.update({ ...armedWithCard, now: 3000 })
    expect(watch.update({ ...armedWithCard, now: 4999 }).show).toBe(false)
    expect(watch.update({ ...armedWithCard, now: 5000 })).toMatchObject({ show: true, justFired: true })
  })
})
