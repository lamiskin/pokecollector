import { useCallback, useEffect, useRef, useState } from 'react'
import { fetchScanCrop, fetchScanJobItemImage, fetchScanJobItemImageBlob } from '../api/client'
import { SCAN_PHOTO_COLLECTORVISION, SCAN_PHOTO_PHONE, cropCutOffFromHeaders, cropSourceFromHeaders } from '../utils/scanPhotoSource'

// `status` is what separates "still loading" from "this scan has no photo":
// 'loading' | 'ready' | 'missing' (the item never had one) | 'failed' (the
// fetch or the decode did not produce a picture). `url` alone cannot, because
// it is null in three of those states.
const NO_PHOTO = { url: null, source: null, status: 'missing', cutOff: false }
const LOADING_PHOTO = { url: null, source: null, status: 'loading', cutOff: false }
const FAILED_PHOTO = { url: null, source: null, status: 'failed', cutOff: false }
const IDLE_ORIGINAL = { url: null, status: 'idle' }
const IDLE_FULL = { url: null, status: 'idle' }

// ─── Repeat-fetch cache within a page ───────────────────────────────────────
// Several components can mount for the same item (the review list row, the
// sort thumbnail, the compare sheet, the summary), and each mount used to
// request the same crop again. The route is cached on the server now, but
// deduplicating the request here means one component mount does not even wait
// on the network for bytes another mount already fetched. Thumbnails are tiny
// and kept generously; full crops are larger and kept only for the handful of
// pictures a page has actually opened.
const CROP_CACHE_LIMITS = { thumb: 160, full: 24 }
const cropCache = new Map()
const cropCacheBuckets = { thumb: [], full: [] }

function cacheKey(stem, size, tone) {
  return `${stem}|${size}|${tone || 'photo'}`
}

function dropCached(key) {
  const entry = cropCache.get(key)
  if (!entry) return
  cropCache.delete(key)
  const bucket = cropCacheBuckets[entry.size]
  const index = bucket.indexOf(key)
  if (index >= 0) bucket.splice(index, 1)
}

export function fetchScanCropCached(stem, { size = 'thumb', tone = null } = {}) {
  const key = cacheKey(stem, size, tone)
  const existing = cropCache.get(key)
  if (existing) {
    const bucket = cropCacheBuckets[size]
    const index = bucket.indexOf(key)
    if (index >= 0) {
      bucket.splice(index, 1)
      bucket.push(key)
    }
    return existing.promise
  }
  let request
  try {
    request = Promise.resolve(fetchScanCrop(stem, { ...(tone ? { tone } : {}), size }))
  } catch (error) {
    request = Promise.reject(error)
  }
  cropCache.set(key, { promise: request, size })
  cropCacheBuckets[size].push(key)
  while (cropCacheBuckets[size].length > (CROP_CACHE_LIMITS[size] || 32)) {
    dropCached(cropCacheBuckets[size][0])
  }
  // A failed fetch is not cached: the next mount may retry.
  request.catch(() => {
    if (cropCache.get(key)?.promise === request) dropCached(key)
  })
  return request
}

// Test hook; also lets a caller drop remembered crops after a server-side rule
// change without a reload.
export function clearScanCropCache() {
  cropCache.clear()
  cropCacheBuckets.thumb.length = 0
  cropCacheBuckets.full.length = 0
}

// The stored photo for a queued item, as an object URL.
//
// Fetched as a blob because the endpoint is authenticated (an <img src>
// cannot send the bearer token), which also means it survives a reload where
// a local blob: URL would not. Lives in its own module so the review panels,
// the full-screen comparison and the manual-card dialog can share it without
// importing each other.
//
// Returns `{ url, source, status, cutOff, originalUrl, originalStatus,
// loadOriginal, fullUrl, fullStatus, loadFull }`.
// `cutOff` is true when the crop route measured the card running off the edge
// of the stored photo (`X-Crop-Cut-Off: 1`), whichever picture is shown: the
// upload itself is missing part of the card, so review suggests a rescan.
// `status` is 'loading' | 'ready' | 'missing' | 'failed' and is already keyed
// to the item, so a thumbnail never shows the previous item's picture while the
// next one is in flight.
//
// `url`/`source` are the default picture: the rectified, upright crop when the
// crop route derived one and the card is not cut off, and the raw upload
// otherwise. A `flush` edge on a complete card still shows the crop; only
// `X-Crop-Cut-Off: 1` or an unmeasured `unknown` edge keeps the raw upload. The
// crop is an upgrade, never a dependency — the crop route answers 404 when Live
// scan is off, 409 when CollectorVision abstains, and a phone header when it
// falls back itself; all three, an unverified edge (`unknown`), a cut-off card
// and any network failure keep the raw upload.
// One request per item, no retry and no polling.
//
// `url` is the small thumbnail (`size=thumb`) for lists and review rows.
// `fullUrl` is the full-size crop (`size=full`), fetched only when a zoom or
// compare surface calls `loadFull`; until it arrives callers show `url` (the
// thumbnail), and `fullStatus` is 'idle' | 'loading' | 'ready' | 'failed'.
// When the default picture is the raw upload it is already full size, so
// `fullUrl` is that same URL and `loadFull` resolves immediately.
//
// The original is not fetched up front. A queue of crops would otherwise cost
// twice the authenticated blob downloads for every thumbnail, and most items
// are never opened. `loadOriginal` fetches it once, when the comparison opens
// (or the reviewer toggles), and then `originalUrl` holds it; `originalStatus`
// is 'idle' | 'loading' | 'ready' | 'failed' so the viewer can show a skeleton
// (or a retry) rather than a blank frame. Calling it again after 'failed' is the
// retry. There is nothing to load when `source` is already the upload.
//
// Both states are keyed to the item exactly alike, so neither can show the
// previous item's picture for a frame. Each effect run also starts a new
// request generation: a lazy original or full crop that lands after the viewer
// has moved on — including a move back to the same item — is revoked instead of
// accepted.
export function useScanItemPhoto(jobId, item) {
  const itemId = item?.id ?? null
  const stem = item?.imageStem || null
  const hasImage = Boolean(item?.has_image)
  const [photo, setPhoto] = useState(NO_PHOTO)
  const [original, setOriginal] = useState({ key: null, ...IDLE_ORIGINAL })
  const [full, setFull] = useState({ key: null, ...IDLE_FULL })

  // Read through the item key rather than trusting the stored state, so a
  // different item reads as loading from its very first render instead of
  // inheriting the picture (or the 'missing') of the one before it.
  const key = itemId == null ? null : `${jobId}:${itemId}`
  const current = photo.key === key
    ? photo
    : { key, url: null, source: null, status: hasImage ? 'loading' : 'missing', cutOff: false }
  // The original and full crop are keyed the same way; leaving an item
  // therefore drops both lazy pictures immediately rather than after the next
  // effect commit.
  const currentOriginal = original.key === key ? original : { key, ...IDLE_ORIGINAL }
  const currentFull = full.key === key ? full : { key, ...IDLE_FULL }

  // Object URLs created for the item currently on screen. The effect below
  // owns the set: leaving the item revokes all of them at once, including a
  // lazy original or full crop that lands after the viewer has moved on.
  const urlsRef = useRef(null)
  const originalStatusRef = useRef('idle')
  const fullStatusRef = useRef('idle')
  const fullUrlRef = useRef(null)
  const fullPromiseRef = useRef(null)
  // Incremented by every effect run, so a response carries the visit it was
  // requested under. An item id alone is not enough: leaving and returning to
  // the same item reuses it, and a late response from the first visit would
  // then look current.
  const generationRef = useRef(0)

  const loadOriginal = useCallback(() => {
    if (itemId == null || !hasImage) return
    const status = originalStatusRef.current
    if (status === 'loading' || status === 'ready') return
    const generation = generationRef.current
    // The effect has not run yet, so there is no owner set to hold the URL.
    if (generation === 0) return
    originalStatusRef.current = 'loading'
    setOriginal({ key, url: null, status: 'loading' })
    fetchScanJobItemImage(jobId, itemId)
      .then(url => {
        const urls = urlsRef.current
        // The viewer moved on while this was in flight: the URL belongs to
        // nothing on screen, and no cleanup will ever see it.
        if (!urls || generationRef.current !== generation) {
          URL.revokeObjectURL(url)
          return
        }
        urls.add(url)
        originalStatusRef.current = 'ready'
        setOriginal({ key, url, status: 'ready' })
      })
      .catch(() => {
        if (generationRef.current !== generation) return
        originalStatusRef.current = 'failed'
        setOriginal({ key, url: null, status: 'failed' })
      })
  }, [jobId, itemId, hasImage, key])

  const loadFull = useCallback(() => {
    if (itemId == null || !hasImage) return Promise.resolve(null)
    if (photo.key !== key || photo.status !== 'ready' || !photo.url) {
      return Promise.resolve(null)
    }
    if (photo.source !== SCAN_PHOTO_COLLECTORVISION || !stem) {
      return Promise.resolve(photo.source === SCAN_PHOTO_PHONE ? photo.url : null)
    }
    if (fullStatusRef.current === 'ready') return Promise.resolve(fullUrlRef.current)
    if (fullStatusRef.current === 'loading' && fullPromiseRef.current) {
      return fullPromiseRef.current
    }
    const generation = generationRef.current
    if (generation === 0) return Promise.resolve(null)
    fullStatusRef.current = 'loading'
    setFull({ key, url: null, status: 'loading' })
    const request = fetchScanCropCached(stem, { size: 'full' })
      .then(headers => {
        if (
          cropSourceFromHeaders(headers) !== SCAN_PHOTO_COLLECTORVISION
          || !headers.blob
        ) {
          throw new Error('full crop unavailable')
        }
        const url = URL.createObjectURL(headers.blob)
        const urls = urlsRef.current
        // The viewer moved on while this was in flight: the URL belongs to
        // nothing on screen, and no cleanup will ever see it.
        if (!urls || generationRef.current !== generation) {
          URL.revokeObjectURL(url)
          return null
        }
        urls.add(url)
        fullUrlRef.current = url
        fullStatusRef.current = 'ready'
        setFull({ key, url, status: 'ready' })
        return url
      })
      .catch(() => {
        if (generationRef.current !== generation) return null
        fullUrlRef.current = null
        fullPromiseRef.current = null
        fullStatusRef.current = 'failed'
        setFull({ key, url: null, status: 'failed' })
        return null
      })
    fullPromiseRef.current = request
    return request
  }, [jobId, itemId, hasImage, stem, key, photo.key, photo.status, photo.url, photo.source])

  // `item` can be null — ScanQueue's review session calls this before a
  // photo is chosen, and hooks cannot sit behind a conditional.
  useEffect(() => {
    // A new visit is a new generation, even for the same item: a lazy original
    // or full crop from the previous visit must not be accepted into this
    // one's URL set.
    generationRef.current += 1
    originalStatusRef.current = 'idle'
    fullStatusRef.current = 'idle'
    fullUrlRef.current = null
    fullPromiseRef.current = null
    setPhoto({ key, ...(hasImage ? LOADING_PHOTO : NO_PHOTO) })
    setOriginal({ key, ...IDLE_ORIGINAL })
    setFull({ key, ...IDLE_FULL })

    const urls = new Set()
    urlsRef.current = urls
    const release = () => {
      for (const url of urls) URL.revokeObjectURL(url)
      urls.clear()
      if (urlsRef.current === urls) urlsRef.current = null
    }

    if (!hasImage) return release

    let disposed = false
    let settled = false

    // The crop route's cut-off verdict travels with whichever picture settles:
    // a cut card is cut in the upload too.
    let cutOff = false

    const settle = (nextUrl, source) => {
      // A late response for a superseded item, or a second one, is dropped
      // without leaking the object URL it created.
      if (disposed || settled) {
        URL.revokeObjectURL(nextUrl)
        return
      }
      settled = true
      urls.add(nextUrl)
      setPhoto({ key, url: nextUrl, source, status: 'ready', cutOff })
    }

    const useUpload = () => fetchScanJobItemImage(jobId, itemId)
      .then(nextUrl => settle(nextUrl, SCAN_PHOTO_PHONE))
      .catch(() => {
        // Authenticated bytes that never arrived. Distinct from 'missing' so
        // the thumbnail can say "unavailable" instead of "no photo taken".
        if (!disposed) setPhoto({ key, ...FAILED_PHOTO })
      })

    // Resolve to a blob only for a real CollectorVision crop that is not cut
    // off; every failure — including the expected 404 of a deployment without
    // the lab, and an abstention — resolves to null and leaves the upload to
    // be fetched instead. The thumbnail is the small size; full size loads on
    // demand through `loadFull`.
    const tryCrop = stem
      ? fetchScanCropCached(stem, { size: 'thumb' })
        .then(headers => {
          cutOff = cropCutOffFromHeaders(headers)
          return cropSourceFromHeaders(headers) === SCAN_PHOTO_COLLECTORVISION
            ? headers.blob
            : null
        })
        .catch(() => null)
      : Promise.resolve(null)

    tryCrop.then(blob => {
      if (disposed) return
      if (!blob) {
        useUpload()
        return
      }
      settle(URL.createObjectURL(blob), SCAN_PHOTO_COLLECTORVISION)
    })

    return () => {
      disposed = true
      release()
    }
  }, [jobId, itemId, hasImage, stem])

  const isCrop = current.source === SCAN_PHOTO_COLLECTORVISION
  return {
    url: current.url,
    source: current.source,
    status: current.status,
    cutOff: Boolean(current.cutOff),
    originalUrl: currentOriginal.url,
    originalStatus: currentOriginal.status,
    loadOriginal,
    // A raw upload is already full size; a crop only loads its full version on
    // demand, while callers show `url` (the thumbnail) until then.
    fullUrl: isCrop
      ? currentFull.url
      : (current.status === 'ready' ? current.url : null),
    fullStatus: isCrop
      ? currentFull.status
      : (current.status === 'ready' ? 'ready' : current.status === 'failed' ? 'failed' : 'idle'),
    loadFull,
  }
}

// The picture a scan leaves on the card it was added as (attachScanFallbackPhoto):
// the same choice review shows by default, with its colour matched to the card's
// catalogue image where the server could match the crop to it. The straightened,
// upright full-size crop when CollectorVision derived one with the card not cut
// off, otherwise the raw upload. The scan photo stays with the record until the
// scan is deleted, so callers fetch it whenever they need it. Always requests
// the full crop (`size=full`): the saved photo must not be the thumbnail.
// Null when the scan has no photo or the server reports it absent (404).
// With `throwOnError`, any other fetch failure rejects so a queued upload can
// offer Retry instead of quietly dropping the photo.
export async function fetchScanPhotoToKeep(jobId, item, { throwOnError = false } = {}) {
  if (!item?.has_image) return null
  const stem = item.imageStem || null
  if (stem) {
    // Its colour matched to the catalogue image when the crop was matched to it.
    const crop = await fetchScanCrop(stem, { tone: 'catalogue', size: 'full' }).catch(() => null)
    if (crop && cropSourceFromHeaders(crop) === SCAN_PHOTO_COLLECTORVISION && crop.blob) return crop.blob
  }
  try {
    return await fetchScanJobItemImageBlob(jobId, item.id)
  } catch (error) {
    if (throwOnError && error?.response?.status !== 404) throw error
    return null
  }
}
