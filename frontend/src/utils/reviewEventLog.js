// Local instrumentation for the scan-review study.
//
// The study measures time to a correct explicit decision, including the time
// the picture itself takes to arrive and the time spent switching views. The
// review surface therefore records, per item, when it was presented, when its
// photo became usable, which picture it opened on, every toggle/rotation, how
// many zoom/pan gestures happened, whether a search download was made, and the
// decision with a monotonic duration.
//
// Nothing is sent anywhere. Records live in memory, keyed by job and item, and
// the reviewer downloads one job as JSON when the block is finished. Timing is
// `performance.now()` (a monotonic clock, unaffected by wall-clock adjustments);
// `Date.now()` is stored beside it only so a log can be joined with server
// events and other machines.
//
// This module deliberately holds no React state: the log must survive walking
// from one review item to the next (and a remount of the comparison), so the
// buffer lives at module scope behind a small class that can be constructed
// with fake clocks in tests.

import { SCAN_PHOTO_VIEW_CROP, SCAN_PHOTO_VIEW_ORIGINAL } from './scanPhotoSource'

export const REVIEW_LOG_SCHEMA = 'scan-review-log/1'

export const REVIEW_DECISION = Object.freeze({
  ACCEPT: 'accept',
  ADD: 'add',
  DISMISS: 'dismiss',
  CUSTOM: 'custom',
  ABSTAIN: 'abstain',
})

const EXPLICIT_DECISIONS = new Set([
  REVIEW_DECISION.ACCEPT,
  REVIEW_DECISION.ADD,
  REVIEW_DECISION.DISMISS,
  REVIEW_DECISION.CUSTOM,
])

const ALL_DECISIONS = new Set([...EXPLICIT_DECISIONS, REVIEW_DECISION.ABSTAIN])

const defaultMonotonic = () => (
  typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now()
)

const defaultWall = () => Date.now()

// ─── The buffer ─────────────────────────────────────────────────────────────
// One record per item. A record keeps the measurement window of its latest
// presentation in the flat fields the study consumes, plus an ordered `events`
// array holding every presentation of that item, so a reviewer who closes and
// reopens a card is still visible in the audit trail.
export class ReviewLogBook {
  constructor({ monotonic = defaultMonotonic, wall = defaultWall } = {}) {
    this.monotonic = monotonic
    this.wall = wall
    this.jobs = new Map()
  }

  _job(jobId) {
    let job = this.jobs.get(jobId)
    if (!job) {
      job = { jobId, items: new Map() }
      this.jobs.set(jobId, job)
    }
    return job
  }

  _record(jobId, itemId, position = null) {
    const job = this._job(jobId)
    const key = String(itemId)
    let record = job.items.get(key)
    if (!record) {
      record = {
        item_id: itemId,
        position: Number.isFinite(position) ? position : null,
        presentation_count: 0,
        open: false,
        // The arm the sheet was configured to open on. `initial_view` is the
        // picture that was actually shown first, which differs when the item
        // has no crop to open on.
        arm_view: SCAN_PHOTO_VIEW_CROP,
        initial_view: SCAN_PHOTO_VIEW_CROP,
        review_start_ms: null,
        review_start_wall_ms: null,
        image_ready: null,
        image_ready_views: [],
        original_toggle: [],
        rotation: [],
        zoom_pan_count: 0,
        search_used: false,
        search_view: null,
        decision: null,
        decision_card_id: null,
        decision_tcg_card_id: null,
        decision_t_ms: null,
        decision_time_ms: null,
        events: [],
      }
      job.items.set(key, record)
    } else if (position != null && !Number.isFinite(record.position)) {
      record.position = position
    }
    return record
  }

  // The item has appeared in the comparison. A repeat call while the same
  // presentation is still open (React re-renders, StrictMode's double effect)
  // is a no-op; reopening after the sheet was closed starts a new measurement
  // window. A record that already carries an explicit decision is left alone —
  // the item has been decided, and the walk should not revisit it.
  start(jobId, { itemId, position = null, initialView = SCAN_PHOTO_VIEW_CROP } = {}) {
    if (jobId == null || itemId == null) return null
    const record = this._record(jobId, itemId, position)
    if (record.open) return record
    if (record.decision && EXPLICIT_DECISIONS.has(record.decision)) return record

    const t = this.monotonic()
    const w = this.wall()
    record.presentation_count += 1
    record.open = true
    record.arm_view = initialView
    record.initial_view = initialView
    record.review_start_ms = t
    record.review_start_wall_ms = w
    record.image_ready = null
    record.image_ready_views = []
    record.original_toggle = []
    record.rotation = []
    record.zoom_pan_count = 0
    record.search_used = false
    record.search_view = null
    record.decision = null
    record.decision_card_id = null
    record.decision_tcg_card_id = null
    record.decision_t_ms = null
    record.decision_time_ms = null
    record.events.push({
      type: 'review_start',
      presentation: record.presentation_count,
      initial_view: initialView,
      t_ms: t,
      wall_ms: w,
    })
    return record
  }

  // The photo (crop or upload) has decoded and is usable. The first usable
  // picture of a presentation also fills the flat `image_ready` field; later
  // ones (the lazily fetched original after a toggle) live in `events` and
  // `image_ready_views`.
  imageReady(jobId, itemId, view) {
    const record = this._record(jobId, itemId)
    if (record.image_ready_views.includes(view)) return record
    const t = this.monotonic()
    const w = this.wall()
    record.image_ready_views.push(view)
    // The first picture to decode is what the reviewer actually started on. A
    // configured "original" arm on a card with no crop, or a crop that never
    // arrived, must not be reported as a crop presentation.
    if (record.image_ready_views.length === 1) record.initial_view = view
    if (!record.image_ready) record.image_ready = { view, t_ms: t, wall_ms: w }
    record.events.push({
      type: 'image_ready',
      view,
      presentation: record.presentation_count,
      t_ms: t,
      wall_ms: w,
    })
    return record
  }

  toggleOriginal(jobId, itemId, view) {
    const record = this._record(jobId, itemId)
    const t = this.monotonic()
    const w = this.wall()
    record.original_toggle.push({ view, t_ms: t, wall_ms: w })
    record.events.push({ type: 'original_toggle', view, t_ms: t, wall_ms: w })
    return record
  }

  rotation(jobId, itemId, rotation) {
    const record = this._record(jobId, itemId)
    const t = this.monotonic()
    const w = this.wall()
    record.rotation.push({ rotation, t_ms: t, wall_ms: w })
    record.events.push({ type: 'rotation', rotation, t_ms: t, wall_ms: w })
    return record
  }

  zoomPan(jobId, itemId) {
    const record = this._record(jobId, itemId)
    const t = this.monotonic()
    const w = this.wall()
    record.zoom_pan_count += 1
    record.events.push({ type: 'zoom_pan', t_ms: t, wall_ms: w })
    return record
  }

  search(jobId, itemId, view) {
    const record = this._record(jobId, itemId)
    const t = this.monotonic()
    const w = this.wall()
    record.search_used = true
    record.search_view = view
    record.events.push({ type: 'search_used', view, t_ms: t, wall_ms: w })
    return record
  }

  // The explicit decision. First one wins: a later confirm from a different
  // surface (say, the add form after Accept was already pressed) is recorded in
  // `events` but does not move the measured decision or its duration. An
  // `abstain` is not final — closing without deciding is not a decision about
  // the card, so reopening the item starts a fresh measurement window.
  decide(jobId, itemId, type, { cardId = null, tcgCardId = null, position = null } = {}) {
    if (!ALL_DECISIONS.has(type)) {
      throw new TypeError(`Unknown review decision type: ${String(type)}`)
    }
    if (jobId == null || itemId == null) return null
    const record = this._record(jobId, itemId, position)
    if (record.decision && EXPLICIT_DECISIONS.has(record.decision)) {
      record.events.push({
        type: 'decision_ignored',
        decision: type,
        card_id: cardId,
        t_ms: this.monotonic(),
        wall_ms: this.wall(),
      })
      return record
    }
    const t = this.monotonic()
    const w = this.wall()
    record.decision = type
    record.decision_card_id = cardId == null ? null : String(cardId)
    record.decision_tcg_card_id = tcgCardId == null ? null : String(tcgCardId)
    record.decision_t_ms = t
    record.decision_time_ms = record.review_start_ms == null
      ? null
      : Math.max(0, t - record.review_start_ms)
    record.open = false
    record.events.push({
      type: 'decision',
      decision: type,
      card_id: record.decision_card_id,
      tcg_card_id: record.decision_tcg_card_id,
      t_ms: t,
      wall_ms: w,
    })
    return record
  }

  // The sheet went away without a decision. Recorded as `abstain` so a
  // presentation that staged nothing is still in the log; reopening can replace
  // it (see decide()).
  abstain(jobId, itemId) {
    if (jobId == null || itemId == null) return null
    const job = this.jobs.get(jobId)
    const record = job?.items.get(String(itemId))
    if (!record || !record.open) return record || null
    return this.decide(jobId, itemId, REVIEW_DECISION.ABSTAIN)
  }

  // A plain, JSON-safe copy of one job. Items keep job order (position) and,
  // within one position, the order they were presented in.
  snapshot(jobId) {
    const job = this.jobs.get(jobId)
    const records = job ? [...job.items.values()] : []
    const ordered = records
      .map((record, index) => ({ record, index }))
      .sort((a, b) => {
        const pa = a.record.position == null ? Infinity : a.record.position
        const pb = b.record.position == null ? Infinity : b.record.position
        return pa - pb || a.index - b.index
      })
    return {
      schema: REVIEW_LOG_SCHEMA,
      job_id: jobId,
      generated_wall_ms: this.wall(),
      clock: 't_ms is performance.now() (monotonic); wall_ms is Date.now()',
      item_count: ordered.length,
      items: ordered.map(({ record }) => ({
        item_id: record.item_id,
        position: record.position,
        presentation_count: record.presentation_count,
        arm_view: record.arm_view,
        initial_view: record.initial_view,
        review_start_ms: record.review_start_ms,
        review_start_wall_ms: record.review_start_wall_ms,
        image_ready: record.image_ready,
        image_ready_views: [...record.image_ready_views],
        original_toggle: record.original_toggle.map(entry => ({ ...entry })),
        rotation: record.rotation.map(entry => ({ ...entry })),
        zoom_pan_count: record.zoom_pan_count,
        search_used: record.search_used,
        search_view: record.search_view,
        decision: record.decision,
        decision_card_id: record.decision_card_id,
        decision_tcg_card_id: record.decision_tcg_card_id,
        decision_t_ms: record.decision_t_ms,
        decision_time_ms: record.decision_time_ms,
        events: record.events.map(entry => ({ ...entry })),
      })),
    }
  }

  toJson(jobId, space = 2) {
    return JSON.stringify(this.snapshot(jobId), null, space)
  }

  // Test hook; the singleton is shared by every mounted comparison.
  reset() {
    this.jobs.clear()
  }
}

// The process-wide buffer. Keyed by job, so stepping between items (or leaving
// and returning to the job in the same page session) keeps accumulating.
export const reviewLog = new ReviewLogBook()

export function downloadReviewLog(jobId, { book = reviewLog, filename = null } = {}) {
  if (typeof document === 'undefined' || typeof URL === 'undefined') return null
  const json = book.toJson(jobId)
  const blob = new Blob([json], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename || `scan-review-log-job-${jobId}.json`
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
  return json
}

// ─── The Dev-only study switches ────────────────────────────────────────────
// "Dev-only" here means: compiled into Vite dev builds, and on a built Dev
// instance opted in per browser with the storage key below. Neither switch is
// shown or honoured on an ordinary production build.
export const REVIEW_STUDY_STORAGE_KEY = 'scan-review-study-enabled'
export const REVIEW_DEFAULT_VIEW_STORAGE_KEY = 'scan-review-default-view'

function defaultStorage() {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    // Storage can be unavailable (private mode, blocked cookies).
    return null
  }
}

export function isReviewStudyEnabled({
  env = import.meta.env,
  storage = defaultStorage(),
} = {}) {
  if (env && env.DEV) return true
  try {
    return storage?.getItem(REVIEW_STUDY_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

// The view a new comparison opens on. Defaults to the processed crop; only a
// study-enabled browser may have persisted Otherwise.
export function readReviewDefaultView(options = {}) {
  if (!isReviewStudyEnabled(options)) return SCAN_PHOTO_VIEW_CROP
  try {
    const storage = options.storage ?? defaultStorage()
    return storage?.getItem(REVIEW_DEFAULT_VIEW_STORAGE_KEY) === SCAN_PHOTO_VIEW_ORIGINAL
      ? SCAN_PHOTO_VIEW_ORIGINAL
      : SCAN_PHOTO_VIEW_CROP
  } catch {
    return SCAN_PHOTO_VIEW_CROP
  }
}

export function writeReviewDefaultView(view, options = {}) {
  const next = view === SCAN_PHOTO_VIEW_ORIGINAL
    ? SCAN_PHOTO_VIEW_ORIGINAL
    : SCAN_PHOTO_VIEW_CROP
  try {
    const storage = options.storage ?? defaultStorage()
    storage?.setItem(REVIEW_DEFAULT_VIEW_STORAGE_KEY, next)
  } catch {
    // A preference that cannot be stored simply does not persist.
  }
  return next
}
