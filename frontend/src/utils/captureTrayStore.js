// Unsent capture-tray items live in IndexedDB so leaving Live scan — or a
// phone reloading the tab — no longer throws away photos that were never sent.
//
// Records keep blobs, not data URLs: the staged JPEG still has to upload after a
// reload, and a data URL would double its size in the database. One database per
// identity: an anonymous page gets a single store, and a signed-in collector gets
// their own, so two users on one device never see each other's tray.
//
// Every access is guarded. A missing, blocked or full database leaves the page on
// its in-memory tray and reports once, because the collector must know the
// difference between "this survives a reload" and "this does not".
//
// Pure enough to drive with fake-indexeddb without a browser; see
// src/utils/captureTrayStore.test.js.

import { normalizeRotation } from './captureTray.js'

export const TRAY_DB_NAME = 'pokecollector-capture-tray'
export const TRAY_DB_VERSION = 1
export const TRAY_STORE = 'items'
export const TRAY_SEQUENCE_INDEX = 'by_sequence'
export const TRAY_RECORD_VERSION = 1
// Said once, when persistence cannot be offered. It names the consequence, not
// the browser mechanism: the collector can still capture, they just cannot leave.
export const TRAY_FALLBACK_COPY = 'Captures will be lost if you leave this page'

// Identity is part of the database name, so a different user cannot open, list
// or clear another user's unsent captures by accident.
export function trayDatabaseName(userId) {
  const id = userId == null ? '' : String(userId).trim()
  return id ? `${TRAY_DB_NAME}-u${id}` : TRAY_DB_NAME
}

// ── Record contract ────────────────────────────────────────────────────────
// One record is one tray slot. `id` is the slot identity — a retake replaces the
// record with the same id, never adds a second one — and `sequence` is the
// immutable staging order the tray sorts and submits by.
export function trayRecordForItem({ item, attemptId = null, stagedAt = null } = {}) {
  if (!item || !item.id || !item.file) return null
  const rotationCW = normalizeRotation(item.rotationCW)
  const staged = Number.isFinite(stagedAt)
    ? stagedAt
    : (Number.isFinite(item.stagedAt) ? item.stagedAt : Date.now())
  const attempt = typeof attemptId === 'string' && attemptId
    ? attemptId
    : (typeof item.attemptId === 'string' && item.attemptId ? item.attemptId : null)
  return {
    v: TRAY_RECORD_VERSION,
    id: String(item.id),
    sequence: Number(item.sequence) || 0,
    // The submission value: null is "no choice", 0 is an explicit orientation.
    rotationCW,
    // The presentation transform a restored thumbnail needs to look the way it
    // was staged. Only the phone capture is persisted, so a restored item always
    // previews from the phone capture even if a CollectorVision crop was shown.
    ptr: { rotationCW, previewSource: 'phone' },
    stagedAt: staged,
    attemptId: attempt,
    width: Number(item.width) || null,
    height: Number(item.height) || null,
    geometry: item.geometry ?? null,
    // The finish and condition in force when the card was taken (Live scan).
    captureDefaults: item.captureDefaults && typeof item.captureDefaults === 'object' ? { ...item.captureDefaults } : null,
    // The captured card's identity key, once named ("Already got this one").
    cardKey: typeof item.cardKey === 'string' && item.cardKey ? item.cardKey : null,
    fileName: item.file.name || `capture-${item.id}.jpg`,
    fileType: item.file.type || 'image/jpeg',
    fileBlob: item.file,
    // Same bytes as the staged file today; kept separate because the visible
    // preview may later be replaced by a rectified crop while the upload itself
    // must stay the phone capture.
    previewBlob: item.file,
  }
}

// A record is only restored when it is one this version can honestly rebuild.
// Anything else is left where it is rather than rendered as a broken slot.
export function isUsableTrayRecord(record) {
  if (!record || typeof record !== 'object') return false
  if (record.v !== TRAY_RECORD_VERSION) return false
  if (typeof record.id !== 'string' || !record.id) return false
  if (!Number.isFinite(record.sequence)) return false
  if (!record.fileBlob || typeof record.fileBlob !== 'object') return false
  return true
}

// ── IndexedDB plumbing ─────────────────────────────────────────────────────
export const promisify = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

export const txDone = tx => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve()
  tx.onabort = () => reject(tx.error || new DOMException('Transaction aborted', 'AbortError'))
  tx.onerror = () => reject(tx.error)
})

export function openTrayDb({ indexedDB = globalThis.indexedDB, name = TRAY_DB_NAME } = {}) {
  return new Promise((resolve, reject) => {
    if (!indexedDB) {
      reject(new Error('IndexedDB is not available'))
      return
    }
    let request
    try {
      request = indexedDB.open(name, TRAY_DB_VERSION)
    } catch (error) {
      reject(error)
      return
    }
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(TRAY_STORE)) {
        const store = db.createObjectStore(TRAY_STORE, { keyPath: 'id' })
        store.createIndex(TRAY_SEQUENCE_INDEX, 'sequence')
      }
    }
    request.onsuccess = () => {
      const db = request.result
      db.onversionchange = () => db.close()
      resolve(db)
    }
    request.onerror = event => {
      event?.preventDefault?.()
      reject(request.error)
    }
  })
}

// ── Store lifecycle ────────────────────────────────────────────────────────
// `persist` is a `put` in one readwrite transaction: writing one item twice is an
// update of the same key, never a second record, and a transaction that fails
// leaves no half-written item behind. `forget` deletes every listed id in one
// transaction, so a submit removes exactly the submitted items and nothing else.
export function createTrayStore({
  indexedDB = globalThis.indexedDB,
  userId = null,
  onUnavailable = null,
} = {}) {
  const name = trayDatabaseName(userId)
  let dbPromise = null
  let reported = false

  const reportUnavailable = () => {
    if (reported) return
    reported = true
    try {
      onUnavailable?.(TRAY_FALLBACK_COPY)
    } catch {
      // The notice is best effort; it must not make the store throw.
    }
  }

  const open = () => {
    if (!dbPromise) {
      dbPromise = openTrayDb({ indexedDB, name }).catch(error => {
        reportUnavailable()
        throw error
      })
    }
    return dbPromise
  }

  return {
    get databaseName() {
      return name
    },
    get unavailable() {
      return reported
    },
    // Oldest first: the tray is a staging order, not a recency list.
    async restore() {
      try {
        const db = await open()
        const store = db.transaction(TRAY_STORE, 'readonly').objectStore(TRAY_STORE)
        let records
        try {
          records = await promisify(store.index(TRAY_SEQUENCE_INDEX).getAll())
        } catch {
          records = await promisify(store.getAll())
        }
        return records
          .filter(isUsableTrayRecord)
          .sort((a, b) => a.sequence - b.sequence)
      } catch {
        return []
      }
    },
    async persist(record) {
      if (!isUsableTrayRecord(record)) return false
      try {
        const db = await open()
        const tx = db.transaction(TRAY_STORE, 'readwrite')
        const done = txDone(tx)
        tx.objectStore(TRAY_STORE).put(record)
        await done
        return true
      } catch {
        reportUnavailable()
        return false
      }
    },
    async forget(ids) {
      const list = [...new Set(
        (Array.isArray(ids) ? ids : [ids]).filter(id => typeof id === 'string' && id),
      )]
      if (list.length === 0) return true
      try {
        const db = await open()
        const tx = db.transaction(TRAY_STORE, 'readwrite')
        const done = txDone(tx)
        const store = tx.objectStore(TRAY_STORE)
        // In the caller's order; one transaction means a failure removes none.
        for (const id of list) store.delete(id)
        await done
        return true
      } catch {
        reportUnavailable()
        return false
      }
    },
    async clear() {
      try {
        const db = await open()
        const tx = db.transaction(TRAY_STORE, 'readwrite')
        const done = txDone(tx)
        tx.objectStore(TRAY_STORE).clear()
        await done
        return true
      } catch {
        reportUnavailable()
        return false
      }
    },
  }
}
