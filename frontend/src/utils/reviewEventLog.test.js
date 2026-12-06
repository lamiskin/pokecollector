import { describe, expect, it } from 'vitest'
import {
  isReviewStudyEnabled,
  readReviewDefaultView,
  REVIEW_DECISION,
  REVIEW_DEFAULT_VIEW_STORAGE_KEY,
  REVIEW_LOG_SCHEMA,
  REVIEW_STUDY_STORAGE_KEY,
  ReviewLogBook,
  writeReviewDefaultView,
} from './reviewEventLog'
import { SCAN_PHOTO_VIEW_CROP, SCAN_PHOTO_VIEW_ORIGINAL } from './scanPhotoSource'

// A clock the test moves by hand, so decision durations are exact.
function makeBook() {
  let now = 1000
  const book = new ReviewLogBook({
    monotonic: () => now,
    wall: () => 1_700_000_000_000 + now,
  })
  return { book, tick: ms => { now += ms }, at: () => now }
}

function makeStorage(entries = []) {
  const data = new Map(entries)
  return {
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => { data.set(key, String(value)) },
    removeItem: key => { data.delete(key) },
    data,
  }
}

const item = { itemId: 42, position: 3 }

describe('ReviewLogBook', () => {
  it('measures the decision from the presentation on the monotonic clock', () => {
    const { book, tick } = makeBook()
    book.start(7, { ...item, initialView: SCAN_PHOTO_VIEW_CROP })
    tick(250)
    book.imageReady(7, 42, SCAN_PHOTO_VIEW_CROP)
    tick(500)
    book.decide(7, 42, REVIEW_DECISION.ACCEPT, { cardId: 1234, tcgCardId: 'sv1-4' })

    const record = book.snapshot(7).items[0]
    expect(record.position).toBe(3)
    expect(record.initial_view).toBe(SCAN_PHOTO_VIEW_CROP)
    expect(record.arm_view).toBe(SCAN_PHOTO_VIEW_CROP)
    expect(record.decision).toBe(REVIEW_DECISION.ACCEPT)
    expect(record.decision_card_id).toBe('1234')
    expect(record.decision_tcg_card_id).toBe('sv1-4')
    expect(record.decision_time_ms).toBe(750)
    expect(record.image_ready).toMatchObject({ view: SCAN_PHOTO_VIEW_CROP })
    expect(record.review_start_ms).toBe(1000)
  })

  it('reports the picture the reviewer actually started on, not just the arm', () => {
    const { book } = makeBook()
    // The arm asks for the crop, but this item has no crop, so the upload shows.
    book.start(7, { ...item, initialView: SCAN_PHOTO_VIEW_CROP })
    book.imageReady(7, 42, SCAN_PHOTO_VIEW_ORIGINAL)

    const record = book.snapshot(7).items[0]
    expect(record.arm_view).toBe(SCAN_PHOTO_VIEW_CROP)
    expect(record.initial_view).toBe(SCAN_PHOTO_VIEW_ORIGINAL)
  })

  it('records toggles, rotations, zoom/pan gestures and the search download', () => {
    const { book, tick } = makeBook()
    book.start(7, { ...item, initialView: SCAN_PHOTO_VIEW_CROP })
    tick(10)
    book.imageReady(7, 42, SCAN_PHOTO_VIEW_CROP)
    tick(10)
    book.toggleOriginal(7, 42, SCAN_PHOTO_VIEW_ORIGINAL)
    tick(10)
    book.rotation(7, 42, 180)
    tick(10)
    book.zoomPan(7, 42)
    book.zoomPan(7, 42)
    tick(10)
    book.toggleOriginal(7, 42, SCAN_PHOTO_VIEW_CROP)
    tick(10)
    book.search(7, 42, SCAN_PHOTO_VIEW_ORIGINAL)
    tick(10)
    book.decide(7, 42, REVIEW_DECISION.ADD, { cardId: 9 })

    const record = book.snapshot(7).items[0]
    expect(record.original_toggle.map(entry => entry.view))
      .toEqual([SCAN_PHOTO_VIEW_ORIGINAL, SCAN_PHOTO_VIEW_CROP])
    expect(record.original_toggle.map(entry => entry.t_ms)).toEqual([1020, 1050])
    expect(record.rotation).toHaveLength(1)
    expect(record.rotation[0]).toMatchObject({ rotation: 180, t_ms: 1030 })
    expect(record.zoom_pan_count).toBe(2)
    expect(record.search_used).toBe(true)
    expect(record.search_view).toBe(SCAN_PHOTO_VIEW_ORIGINAL)
    expect(record.decision_time_ms).toBe(70)
  })

  it('counts an image view once per presentation, however often it is shown', () => {
    const { book } = makeBook()
    book.start(7, { ...item, initialView: SCAN_PHOTO_VIEW_CROP })
    book.imageReady(7, 42, SCAN_PHOTO_VIEW_CROP)
    book.imageReady(7, 42, SCAN_PHOTO_VIEW_CROP)
    book.toggleOriginal(7, 42, SCAN_PHOTO_VIEW_ORIGINAL)
    book.imageReady(7, 42, SCAN_PHOTO_VIEW_ORIGINAL)

    const record = book.snapshot(7).items[0]
    expect(record.image_ready_views).toEqual([SCAN_PHOTO_VIEW_CROP, SCAN_PHOTO_VIEW_ORIGINAL])
    expect(record.events.filter(event => event.type === 'image_ready')).toHaveLength(2)
  })

  it('keeps the first explicit decision and its measured time', () => {
    const { book, tick } = makeBook()
    book.start(7, { ...item })
    tick(100)
    book.decide(7, 42, REVIEW_DECISION.ACCEPT, { cardId: 'a' })
    tick(900)
    book.decide(7, 42, REVIEW_DECISION.ADD, { cardId: 'a' })

    const record = book.snapshot(7).items[0]
    expect(record.decision).toBe(REVIEW_DECISION.ACCEPT)
    expect(record.decision_time_ms).toBe(100)
    const ignored = record.events.filter(event => event.type === 'decision_ignored')
    expect(ignored).toHaveLength(1)
    expect(ignored[0].decision).toBe(REVIEW_DECISION.ADD)
  })

  it('records a close without a decision as an abstain, which a reopen replaces', () => {
    const { book, tick } = makeBook()
    book.start(7, { ...item })
    tick(40)
    book.abstain(7, 42)

    let record = book.snapshot(7).items[0]
    expect(record.decision).toBe(REVIEW_DECISION.ABSTAIN)
    expect(record.decision_time_ms).toBe(40)

    book.start(7, { ...item })
    record = book.snapshot(7).items[0]
    expect(record.presentation_count).toBe(2)
    expect(record.decision).toBeNull()

    tick(20)
    book.decide(7, 42, REVIEW_DECISION.DISMISS)
    record = book.snapshot(7).items[0]
    expect(record.decision).toBe(REVIEW_DECISION.DISMISS)
    expect(record.decision_time_ms).toBe(20)
  })

  it('treats a repeated start while the sheet is open as the same presentation', () => {
    const { book } = makeBook()
    book.start(7, { ...item })
    book.start(7, { ...item })
    const record = book.snapshot(7).items[0]
    expect(record.presentation_count).toBe(1)
    expect(record.events.filter(event => event.type === 'review_start')).toHaveLength(1)
  })

  it('does not reopen an item that already carries an explicit decision', () => {
    const { book } = makeBook()
    book.start(7, { ...item })
    book.decide(7, 42, REVIEW_DECISION.CUSTOM)
    book.start(7, { ...item })
    const record = book.snapshot(7).items[0]
    expect(record.presentation_count).toBe(1)
    expect(record.decision).toBe(REVIEW_DECISION.CUSTOM)
  })

  it('keeps jobs apart and orders items by their position in the job', () => {
    const { book } = makeBook()
    book.start(7, { itemId: 2, position: 1 })
    book.start(7, { itemId: 1, position: 0 })
    book.start(8, { itemId: 99, position: 0 })

    const job7 = book.snapshot(7)
    expect(job7.schema).toBe(REVIEW_LOG_SCHEMA)
    expect(job7.item_count).toBe(2)
    expect(job7.items.map(record => record.item_id)).toEqual([1, 2])
    expect(book.snapshot(8).items.map(record => record.item_id)).toEqual([99])
    expect(JSON.parse(book.toJson(7)).items).toHaveLength(2)
  })

  it('records a decision made outside the sheet with no invented duration', () => {
    const { book } = makeBook()
    book.decide(7, 42, REVIEW_DECISION.DISMISS, { position: 5 })
    const record = book.snapshot(7).items[0]
    expect(record.presentation_count).toBe(0)
    expect(record.position).toBe(5)
    expect(record.review_start_ms).toBeNull()
    expect(record.decision_time_ms).toBeNull()
    expect(record.decision).toBe(REVIEW_DECISION.DISMISS)
  })

  it('rejects an unknown decision type', () => {
    const { book } = makeBook()
    expect(() => book.decide(7, 42, 'maybe')).toThrow(TypeError)
  })
})

describe('study switches', () => {
  const dev = { DEV: true }
  const release = { DEV: false }

  it('defaults the comparison to the processed crop', () => {
    expect(readReviewDefaultView({ env: dev, storage: makeStorage() })).toBe(SCAN_PHOTO_VIEW_CROP)
    expect(readReviewDefaultView({ env: release, storage: makeStorage() })).toBe(SCAN_PHOTO_VIEW_CROP)
  })

  it('only honours a stored original when the study is enabled', () => {
    const storage = makeStorage([[REVIEW_DEFAULT_VIEW_STORAGE_KEY, SCAN_PHOTO_VIEW_ORIGINAL]])
    expect(readReviewDefaultView({ env: dev, storage })).toBe(SCAN_PHOTO_VIEW_ORIGINAL)
    expect(readReviewDefaultView({ env: release, storage })).toBe(SCAN_PHOTO_VIEW_CROP)
  })

  it('is enabled by a dev build or by the per-browser study switch', () => {
    expect(isReviewStudyEnabled({ env: dev, storage: makeStorage() })).toBe(true)
    expect(isReviewStudyEnabled({ env: release, storage: makeStorage() })).toBe(false)
    expect(isReviewStudyEnabled({
      env: release,
      storage: makeStorage([[REVIEW_STUDY_STORAGE_KEY, '1']]),
    })).toBe(true)
  })

  it('persists only the two valid views', () => {
    const storage = makeStorage()
    expect(writeReviewDefaultView(SCAN_PHOTO_VIEW_ORIGINAL, { storage })).toBe(SCAN_PHOTO_VIEW_ORIGINAL)
    expect(storage.getItem(REVIEW_DEFAULT_VIEW_STORAGE_KEY)).toBe(SCAN_PHOTO_VIEW_ORIGINAL)
    expect(writeReviewDefaultView('sideways', { storage })).toBe(SCAN_PHOTO_VIEW_CROP)
    expect(storage.getItem(REVIEW_DEFAULT_VIEW_STORAGE_KEY)).toBe(SCAN_PHOTO_VIEW_CROP)
  })
})
