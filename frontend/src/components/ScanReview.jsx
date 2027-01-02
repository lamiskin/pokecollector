import WindowedCardGrid from './WindowedCardGrid'
import { useState, useEffect, useCallback, useRef } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, Camera, Check, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Layers, Loader2, Maximize2, Minimize2, Plus, Pointer, RefreshCw, RotateCw, Search, Sparkles, Trash2, X } from 'lucide-react'
import toast from 'react-hot-toast'
import { fetchScanCandidateImage } from '../api/client'
import CardImage from './CardImage'
import ScanReopenButton from './ScanReopenButton'
import { useDialogBehavior } from './ui/dialogBehavior'
import { useScanItemPhoto } from '../hooks/useScanItemPhoto'
import { formatRetryCountdown } from '../utils/retryCountdown'
import { cardLookupLinks, searchGoogleByPhoto } from '../utils/cardLookup'
import {
  SCAN_PANEL_BOTH,
  SCAN_PANEL_CARD,
  SCAN_PANEL_PHOTO,
  SCAN_PHOTO_COLLECTORVISION,
  SCAN_PHOTO_DOWNLOAD_LABEL_KEYS,
  SCAN_PHOTO_PHONE,
  SCAN_PHOTO_VIEW_CROP,
  SCAN_PHOTO_VIEW_ORIGINAL,
  cycleScanPhotoPanel,
  initialScanPhotoDisplay,
  resolveScanPhotoDisplay,
  rotateScanPhotoDisplay,
  scanPhotoDownloadName,
  scanPhotoShownView,
  toggleScanPhotoDisplay,
} from '../utils/scanPhotoSource'
import {
  IDENTITY_ZOOM,
  beginPinch,
  clamp01,
  focusOn as focusOnPoint,
  pan as panState,
  updatePinch,
  zoomAt as zoomAtPoint,
} from '../utils/linkedZoom'
import {
  isReviewStudyEnabled,
  readReviewDefaultView,
  reviewLog,
  writeReviewDefaultView,
} from '../utils/reviewEventLog'
import { getDefaultVariant } from '../utils/cardVariants'

// Shared between the queue page (ScanQueue) and, previously, the capture
// modal — the capture modal now has its own inline results grid and its own
// ScanAddModal in CardScanner.jsx, so everything below is specific to the
// persistent batch review page.

// The stored photo lives in its own hook module so the review panels, the
// full-screen comparison and the manual-card dialog can share it. Re-exported
// here because ScanQueue and the panels below have always imported it from
// this module.
export { useScanItemPhoto } from '../hooks/useScanItemPhoto'

// ─── Linked pan/zoom comparison ─────────────────────────────────────────────
// Full-screen look at a candidate next to the user's own photo where we have
// it. Comparing the two at real size is the decision the reviewer is
// actually making, so the modal shows both rather than the candidate alone.
//
// With `matches` supplied this becomes the review surface itself: arrow keys
// step through the candidates for one photo, and accepting hands the chosen
// card to the add modal. Without them it is just a zoom, which is what
// clicking the photo thumbnail does.
//
// Both halves of the comparison show their own picture whole. The old rule —
// one fixed 5:7 card window, both pictures drawn to fill it — kept the panels
// aligned, but it did so by cropping: a stored photo is whatever shape the
// camera or the rectifier produced (63:88 for a treated crop, 4:3 or 16:9 for a
// raw upload, 1:1 for a square), so anything that was not 5:7 lost its edges.
// The case it hurts is the one this view exists for: a landscape photo of a card
// has its set symbol at the edge the window cuts off, and a photo taken upside
// down lost its whole bottom row.
//
// So each panel is sized by its picture instead: the panel takes the picture's
// aspect, and the two panels share one height. Equal height is what keeps the
// pair comparable — the eye travels across without rescaling — while the widths
// follow the pictures' own shapes and are allowed to differ.
//
// The shared height has two bounds:
//   * --pair-cap, the vertical room this view has always given the cards (the
//     dvh/px half of the old width classes), which keeps the captions and the
//     accept row on screen;
//   * --pair-avail / (sum of the two aspects), the height at which the two
//     panels side by side exactly fill the width the modal has. A wide photo
//     therefore makes the pair shorter instead of pushing it off the right
//     edge, and the panel beside it keeps the same height.
// --pair-avail is expressed in vw so the first paint — before either picture has
// decoded — is already the right size; until then each panel falls back to the
// 5:7 card.
//
// Because the picture fills its panel exactly there is no letterboxing for the
// linked zoom to drift in: a frame fraction is an image point, which is the
// assumption ../utils/linkedZoom.js is built on. A fixed frame with
// object-contain inside it would have broken that near the edges, which is why
// the frame follows the picture rather than the other way round.
//
// Phone first: the collector reviews on a phone, in portrait, so the pair is
// side by side there too. At 360px that means panels about 130px wide for a
// card-shaped photo — the honest cost of "nothing cropped, one height, one row".
const CARD_ASPECT = 5 / 7
// 100vw minus the modal's own p-4 and the gap between the panels (gap-2, or
// gap-8 from the tablet breakpoint), plus two pixels of headroom so sub-pixel
// rounding cannot make the row a hair too wide for the surface.
const PAIR_AVAIL = '[--pair-avail:calc(100vw_-_42px)] md:[--pair-avail:calc(100vw_-_66px)]'
const COMPARISON_GEOMETRY = `[--pair-cap:min(33.6dvh,308px)] md:[--pair-cap:min(62dvh,588px)] ${PAIR_AVAIL}`
// The review surface carries one extra action beneath the accept row (the
// quick add). Rather than let that taller chrome push the pair into a scroll
// on a phone, the figures give up just enough height to keep both visible —
// which is the whole point of this view. The read-only comparison and the
// photo-only viewer keep the roomier bound.
const REVIEW_GEOMETRY = `[--pair-cap:min(30.8dvh,308px)] md:[--pair-cap:min(62dvh,588px)] ${PAIR_AVAIL}`
const SOLO_GEOMETRY = '[--pair-cap:min(77dvh,784px)] [--pair-avail:calc(100vw_-_34px)]'
const CARD_FRAME = 'flex items-center justify-center rounded-xl'
// object-contain rather than object-cover: the panel already has the picture's
// aspect, so the two agree — but if a rounded panel is off by a sub-pixel the
// picture is centred rather than sliced. Nothing is ever cropped.
const CARD_IMAGE = 'h-full w-full object-contain rounded-xl'

// Progressive load for one candidate scan.
//
// The thumbnail is already on screen in the grid, so it is in cache and
// paints instantly; blurring and upscaling it gives the eye something
// card-shaped in the right colours while the real scan arrives. Without it,
// an expanded candidate is a blank rectangle beside the user's photo, which
// reads as the wrong card having opened rather than as loading.
//
// The full-resolution image comes from our own cache, not the TCGdex CDN —
// the top candidates are pre-fetched during recognition (see
// backend/services/scan_candidate_images.py), so this is usually a local
// read.
function useCandidateFullImage(jobId, itemId, index, fallbackUrl) {
  const [url, setUrl] = useState(null)

  useEffect(() => {
    setUrl(null)
    let revoked = false
    let objectUrl = null

    // Only announce an image once it has actually decoded. Handing the <img>
    // a URL it has not fetched yet clears the "still loading" state — which
    // drops the blurred stand-in and the spinner — and then leaves a blank
    // frame for as long as the download takes. On a cold CDN fetch that is
    // ~5 seconds of nothing, which is precisely the symptom this stand-in
    // exists to prevent.
    const announceWhenDecoded = candidate => new Promise((resolve, reject) => {
      const probe = new Image()
      probe.onload = () => resolve(candidate)
      probe.onerror = reject
      probe.src = candidate
    })

    // Falling back to the CDN keeps a cache miss working, just without the
    // speed-up.
    const useFallback = () => fallbackUrl && announceWhenDecoded(fallbackUrl)
      .then(ready => { if (!revoked) setUrl(ready) })
      .catch(() => {})

    if (jobId == null || itemId == null || index == null) {
      useFallback()
      return () => { revoked = true }
    }

    fetchScanCandidateImage(jobId, itemId, index)
      .then(next => {
        if (revoked) return URL.revokeObjectURL(next)
        objectUrl = next
        return announceWhenDecoded(next)
          .then(ready => { if (!revoked) setUrl(ready) })
          .catch(() => {
            URL.revokeObjectURL(next)
            objectUrl = null
            return useFallback()
          })
      })
      .catch(useFallback)
    return () => {
      revoked = true
      if (objectUrl) URL.revokeObjectURL(objectUrl)
    }
  }, [jobId, itemId, index, fallbackUrl])

  return url
}

// Shared zoom state for the comparison.
//
// Deliberately one transform for both cards rather than one each. What the
// reviewer is doing is holding two images against each other, so zooming the
// photo has to take the candidate with it — a per-image zoom would show two
// different parts of two different cards and answer nothing. It also
// survives stepping between candidates, so you can settle on the set symbol
// once and then arrow through the rest comparing the same corner.
//
// The two images are not pixel-aligned — a phone photo and a flatbed scan
// differ in crop, perspective and a degree or two of rotation — so "the same
// region" is proportional, not exact. That is enough to compare a corner; it
// is not an overlay and should not be sold as one.

// The arithmetic — scale from a factor, the focus point that keeps what is
// under the finger under the finger, drag travel, pinch anchoring and the
// MIN_ZOOM/MAX_ZOOM clamps — lives in ../utils/linkedZoom.js so it can be
// checked without a touchscreen. This hook only owns the state.
function useLinkedZoom() {
  const [zoom, setZoom] = useState(IDENTITY_ZOOM)

  const zoomAt = useCallback((factor, originX, originY) => {
    setZoom(prev => zoomAtPoint(prev, factor, originX, originY))
  }, [])

  const focusOn = useCallback((factor, clickX, clickY) => {
    setZoom(prev => focusOnPoint(prev, factor, clickX, clickY))
  }, [])

  const panBy = useCallback((dxFraction, dyFraction) => {
    setZoom(prev => panState(prev, dxFraction, dyFraction))
  }, [])

  // One pinch is one gesture with one fixed reference: the session is captured
  // when the second finger lands and every move is measured against it. Fewer
  // than two pointers produces no state at all, which is what stops a lifted
  // finger from jumping the image.
  const pinchTo = useCallback((session, a, b) => {
    setZoom(prev => updatePinch(session, a, b) ?? prev)
  }, [])

  const reset = useCallback(() => setZoom(IDENTITY_ZOOM), [])

  return { zoom, zoomAt, focusOn, panBy, pinchTo, reset }
}

// A zoomed image is scaled about the shared focus point. transform-origin
// does the work, so no arithmetic is needed to keep the two cards agreeing.
const zoomStyle = ({ scale, x, y }) => scale === 1 ? undefined : {
  transform: `scale(${scale})`,
  transformOrigin: `${x * 100}% ${y * 100}%`,
}

export function CardZoomModal({
  card, photoUrl, photoSource = null, photoStatus = null, photoCutOff = false, onClose, t, matches, index = 0, onIndex, onAccept, onQuickAdd, quickAddPending = false,
  quickAddVariant = getDefaultVariant(card), quickAddCondition = 'NM', quickAddChosen = false, quickAddLoading = false,
  photoOriginalUrl = null, photoOriginalStatus = 'idle', onLoadOriginal = null,
  photoFullUrl = null, photoFullStatus = 'idle', onLoadFull = null,
  jobId, itemId, itemPosition = null, nameEn, footer, undoBar = null, busy = false,
  // Only the decision surfaces (the matched comparison and the no-match
  // review) opt in. The photo-only zoom opened from a thumbnail uses the same
  // modal but is not a presentation of an item to decide on, so it stays out
  // of the study log.
  reviewLogging = false,
}) {
  const canNavigate = Array.isArray(matches) && matches.length > 1 && onIndex
  const blocked = quickAddPending || busy
  const step = useCallback(delta => {
    // Stepping away mid-add would show a different card than the one being filed.
    if (!canNavigate || blocked) return
    // Wrap, so holding an arrow cycles rather than dead-ending on the last card.
    onIndex((index + delta + matches.length) % matches.length)
  }, [canNavigate, blocked, index, matches, onIndex])

  const { zoom, zoomAt, focusOn, panBy, pinchTo, reset } = useLinkedZoom()
  // Which picture the comparison is showing, and its display-only rotation.
  // Keyed by item, so walking to the next photo starts back on its crop and
  // upright even though this component stays mounted. Declared here because the
  // drag handler below has to know whether the picture is turned before it pans.
  const photoItemKey = itemId ?? null
  // The study arm for this session. Defaults to the processed crop everywhere;
  // only a study-enabled browser may have persisted "original". Changing it
  // here takes effect on the next item presented, not on the one already open —
  // flipping the arm mid-presentation would contaminate the measured time.
  const [defaultView, setDefaultView] = useState(readReviewDefaultView)
  const studyEnabled = isReviewStudyEnabled()
  const [photoDisplay, setPhotoDisplay] = useState(() => initialScanPhotoDisplay(photoItemKey, defaultView))
  const hasCrop = photoSource === SCAN_PHOTO_COLLECTORVISION
  // A source that has not resolved yet is still a photo on its way; the item's
  // stored upload is always there when `hasImage` is. A photo still loading (the
  // crop takes a moment) or one that failed keeps its panel: laying the card out
  // alone and then pushing the photo in beside it reads as the view jumping.
  const photoPending = !photoUrl && (photoStatus === 'loading' || photoStatus === 'failed')
  const hasPhoto = Boolean(photoUrl) || photoPending
  const display = resolveScanPhotoDisplay(photoItemKey, photoDisplay, {
    hasCrop, hasPhoto, hasCard: Boolean(card), defaultView,
  })
  const showingOriginal = display.view === SCAN_PHOTO_VIEW_ORIGINAL
  // Study log: a presentation starts when the comparison opens on an item. The
  // configured arm is passed through; the log refines `initial_view` to the
  // first picture that actually decodes. `display.view` is deliberately not a
  // dependency: a toggle must be recorded as a toggle, not as a new
  // presentation. Re-renders and StrictMode's double effect are absorbed by the
  // log itself (start is a no-op while the same presentation is open).
  useEffect(() => {
    if (!reviewLogging || itemId == null) return
    reviewLog.start(jobId, { itemId, position: itemPosition, initialView: defaultView })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reviewLogging, jobId, itemId, itemPosition, defaultView])
  // A single-panel inspection: one picture at the full width the modal has,
  // chosen when the pair's shared height makes it too small to read a number
  // from. Only offered when both pictures exist; a solo view is already single.
  const focusedPanel = hasPhoto && card && display.panel !== SCAN_PANEL_BOTH ? display.panel : null
  const zoomed = zoom.scale > 1
  const drag = useRef(null)
  // The panel the current gesture started on, and the last panel mounted as a
  // fallback for gestures that begin outside either panel (the gap, a caption).
  // The panels no longer share a width — each follows its picture — so a drag
  // measured against the other panel would move the picture by the wrong
  // distance.
  const frameRef = useRef(null)
  const gestureFrame = useRef(null)

  // ── Touch gestures ───────────────────────────────────────────────────────
  // Mouse keeps the instant click toggle it has always had. Touch cannot,
  // because a double tap has to be told apart from a single one first: a touch
  // tap waits out a short double-tap window, and the click the browser
  // synthesises afterwards is ignored (the recorded pointer type says it was
  // already handled). Without that delay the first tap of a double tap would
  // zoom and the second would undo it.
  const DOUBLE_TAP_MS = 300
  const DOUBLE_TAP_SLOP = 0.06 // of a frame; a wandering second tap is a new tap
  const DOUBLE_TAP_ZOOM = 3
  const SINGLE_TAP_ZOOM = 2
  const TAP_SLOP_PX = 10
  const isTapInput = pointerType => pointerType === 'touch' || pointerType === 'pen'
  // Every pointer currently down, by id: a second finger has to be recognised
  // as a pinch rather than as a second drag.
  const pointers = useRef(new Map())
  const pinchRef = useRef(null)
  const pendingTap = useRef(null)
  const gesture = useRef(null)
  const lastPointerType = useRef('mouse')
  // A drag (or pinch) ends by firing a click. Remembered past pointerup so
  // that click can be swallowed — otherwise finishing a pan would zoom, or
  // close the comparison.
  const draggedRef = useRef(false)
  // Study log: one zoom/pan gesture, not one pointer event. A trackpad wheel
  // burst arrives as dozens of events, so consecutive wheel events count once
  // until the burst pauses.
  const wheelGestureAt = useRef(0)
  const noteGesture = useCallback(() => {
    if (!reviewLogging || itemId == null) return
    reviewLog.zoomPan(jobId, itemId)
  }, [reviewLogging, jobId, itemId])

  const clearPendingTap = useCallback(() => {
    if (!pendingTap.current) return
    clearTimeout(pendingTap.current.timer)
    pendingTap.current = null
  }, [])
  // A tap still waiting out its double-tap window must not fire into a modal
  // that has already gone.
  useEffect(() => clearPendingTap, [clearPendingTap])

  // Closing without deciding is still a presentation that has to be in the
  // ledger, so the log records an abstain. `decide()` has already locked an
  // explicit decision, in which case this is ignored.
  const closeReview = useCallback(() => {
    if (reviewLogging && itemId != null) reviewLog.abstain(jobId, itemId)
    onClose()
  }, [reviewLogging, jobId, itemId, onClose])
  const closeOrReset = useCallback(() => {
    clearPendingTap()
    return zoomed ? reset() : closeReview()
  }, [clearPendingTap, closeReview, reset, zoomed])
  const { dialogRef, onDialogKeyDown } = useDialogBehavior(true, closeOrReset, { restoreFocus: false })
  const onModalKeyDown = e => {
    if (e.key === 'ArrowLeft') { e.preventDefault(); if (!blocked) step(-1); return }
    if (e.key === 'ArrowRight') { e.preventDefault(); if (!blocked) step(1); return }
    onDialogKeyDown(e)
  }

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousOverflow }
  }, [])

  // Wheel handling is attached natively rather than via onWheel: React's
  // wheel listener is passive, so preventDefault there is ignored and the
  // page scrolls behind the modal while zooming.
  const surface = useRef(null)
  useEffect(() => {
    const node = surface.current
    if (!node) return undefined
    const onWheel = e => {
      e.preventDefault()
      const box = node.getBoundingClientRect()
      zoomAt(
        e.deltaY < 0 ? 1.15 : 1 / 1.15,
        clamp01((e.clientX - box.left) / box.width),
        clamp01((e.clientY - box.top) / box.height),
      )
      // A wheel burst is one gesture. 400 ms of quiet starts the next one.
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
      if (nowMs - wheelGestureAt.current > 400) {
        wheelGestureAt.current = nowMs
        noteGesture()
      }
    }
    node.addEventListener('wheel', onWheel, { passive: false })
    return () => node.removeEventListener('wheel', onWheel)
  }, [zoomAt, noteGesture])

  // Drag to pan. Tracked from pointer-down so a stationary press remains a
  // card click while real movement is not mistaken for the zoom toggle.
  const onPointerDown = e => {
    lastPointerType.current = e.pointerType || 'mouse'
    // A mouse press always precedes its own click, so it is safe to forget any
    // stale swallow here: a pinch whose click never arrived must not eat the
    // next deliberate click.
    if (!isTapInput(e.pointerType)) draggedRef.current = false
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY })

    const frame = e.target.closest?.('[data-zoom-frame]') || frameRef.current
    if (pointers.current.size === 1) gestureFrame.current = frame

    // The second finger is a pinch, never a drag: the drag in progress is
    // dropped rather than blended in. Capturing both pointers keeps their
    // moves arriving if a finger slides off the card — the click that follows
    // is swallowed at the end of the pinch.
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()]
      // Measured against the panel the gesture began on: with two fingers
      // straddling the gap, the second one's panel would scale the pinch by the
      // wrong width.
      const box = (gestureFrame.current || frame || e.currentTarget).getBoundingClientRect()
      pinchRef.current = beginPinch(zoom, a, b, box)
      drag.current = null
      gesture.current = null
      clearPendingTap()
      noteGesture()
      for (const id of pointers.current.keys()) e.currentTarget.setPointerCapture?.(id)
      return
    }
    if (pointers.current.size > 2) return

    gesture.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      moved: false,
      touch: isTapInput(e.pointerType),
      // Only a tap that starts on a card is a zoom tap; the captions and the
      // gap between the cards keep behaving as they do today.
      frame: e.target.closest?.('[data-zoom-frame]') || null,
    }

    if (!zoomed) return
    // Do not capture yet. Capturing an ordinary click retargets its click
    // event from the card to this full comparison surface, where it bubbles
    // to the backdrop and closes the viewer instead of resetting the zoom.
    drag.current = {
      x: e.clientX,
      y: e.clientY,
      distance: 0,
      moved: false,
      pointerId: e.pointerId,
      captured: false,
      frame: gestureFrame.current,
    }
  }
  const onPointerMove = e => {
    const tracked = pointers.current.get(e.pointerId)
    if (tracked) {
      tracked.x = e.clientX
      tracked.y = e.clientY
    }

    // A pinch owns the gesture outright: nothing below may pan while two
    // fingers are down, which is exactly what stops the second finger being
    // read as a drag.
    if (pinchRef.current) {
      const [a, b] = [...pointers.current.values()]
      if (!a || !b) return
      pinchTo(pinchRef.current, a, b)
      return
    }

    if (gesture.current && !gesture.current.moved
      && Math.hypot(e.clientX - gesture.current.startX, e.clientY - gesture.current.startY) > TAP_SLOP_PX) {
      gesture.current.moved = true
    }

    if (!drag.current) return
    // Measure against the panel the gesture is on, not the surface. The surface
    // spans both panels and the gap between them — roughly three times a panel's
    // width — so dividing by it made every drag about a third of the distance it
    // should be.
    const box = (drag.current.frame || frameRef.current || e.currentTarget).getBoundingClientRect()
    const deltaX = e.clientX - drag.current.x
    const deltaY = e.clientY - drag.current.y
    const dx = deltaX / box.width
    const dy = deltaY / box.height
    // Pointer events can arrive in many tiny increments. Measure the whole
    // gesture rather than each event independently, otherwise a slow drag
    // can pan visibly but still be mistaken for a click on pointer-up.
    drag.current.distance += Math.hypot(deltaX, deltaY)
    if (drag.current.distance / Math.min(box.width, box.height) > 0.005) {
      // One drag is one pan gesture, counted when it first becomes a drag.
      if (!drag.current.moved) noteGesture()
      drag.current.moved = true
      if (!drag.current.captured) {
        e.currentTarget.setPointerCapture?.(drag.current.pointerId)
        drag.current.captured = true
      }
    }
    drag.current.x = e.clientX
    drag.current.y = e.clientY
    panBy(dx, dy)
  }
  // A drag ends by firing a click, which `draggedRef` (declared with the
  // gesture refs) lets the capture-phase handler swallow.
  const endDrag = () => {
    draggedRef.current = Boolean(drag.current?.moved)
    drag.current = null
  }
  const swallowClickAfterDrag = e => {
    if (draggedRef.current) {
      draggedRef.current = false
      e.stopPropagation()
    }
  }

  // A double tap is "look here, closer": the tapped point becomes the fixed
  // point of the magnification, and a second double tap returns to the whole
  // card. A single tap keeps the older behaviour — a 2x look, or a reset when
  // already zoomed — and is deferred by one double-tap window so the two can
  // coexist.
  const handleTouchTap = point => {
    const previous = pendingTap.current
    if (previous && Math.hypot(point.x - previous.x, point.y - previous.y) <= DOUBLE_TAP_SLOP) {
      clearPendingTap()
      noteGesture()
      if (zoomed) reset()
      else focusOn(DOUBLE_TAP_ZOOM, point.x, point.y)
      return
    }
    clearPendingTap()
    pendingTap.current = {
      x: point.x,
      y: point.y,
      timer: setTimeout(() => {
        pendingTap.current = null
        noteGesture()
        if (zoomed) reset()
        else focusOn(SINGLE_TAP_ZOOM, point.x, point.y)
      }, DOUBLE_TAP_MS),
    }
  }

  // One pointer going up (or being cancelled) ends whichever gesture it was
  // part of. Lifting one finger of a pinch must not move the image: the pinch
  // simply stops producing state, and the remaining finger continues as a pan
  // anchored where it already is — not where it was when the pinch began.
  const endPointer = (e, cancelled = false) => {
    pointers.current.delete(e.pointerId)

    if (pinchRef.current) {
      if (pointers.current.size >= 2) return
      pinchRef.current = null
      // A pinch ends by firing a click. Swallow it, or finishing a zoom would
      // also toggle the zoom or dismiss the comparison.
      draggedRef.current = true
      clearPendingTap()
      gesture.current = null
      const [id, remaining] = [...pointers.current.entries()][0] || []
      drag.current = remaining && zoomed
        ? {
            x: remaining.x,
            y: remaining.y,
            distance: 0,
            moved: true,
            pointerId: id,
            captured: true,
            frame: gestureFrame.current,
          }
        : null
      return
    }

    const wasDrag = Boolean(drag.current?.moved)
    endDrag()

    const tap = gesture.current
    gesture.current = null
    if (!tap || tap.pointerId !== e.pointerId) return
    // A drag is not a tap, and neither is a cancelled pointer (the browser
    // taking over the gesture to scroll, for instance), nor a press that
    // wandered off the card before it lifted.
    if (wasDrag || tap.moved || cancelled || !tap.touch || !tap.frame
      || !tap.frame.contains(e.target)) {
      clearPendingTap()
      return
    }
    const box = tap.frame.getBoundingClientRect()
    handleTouchTap({
      x: clamp01((e.clientX - box.left) / box.width),
      y: clamp01((e.clientY - box.top) / box.height),
    })
  }

  // A card click is a simple fit/zoom toggle: the first click gives a clear
  // 2x close-up around that point and the next click returns to the complete
  // card. Keeping this binary avoids later clicks merely shifting the focus
  // (which reads as panning) and works the same in comparison and photo-only
  // views. The backdrop remains the explicit close target.
  const onCardClick = e => {
    e.stopPropagation()
    if (draggedRef.current) return
    // A touch tap was handled at pointer-up, where a double tap could still be
    // recognised. The click the browser synthesises afterwards is a duplicate,
    // and acting on it would undo the double tap. (A mouse click is always
    // preceded by its own pointerdown, so this never blocks one.)
    if (isTapInput(lastPointerType.current)) return
    noteGesture()
    if (zoomed) return reset()
    const box = e.currentTarget.getBoundingClientRect()
    focusOn(
      2,
      clamp01((e.clientX - box.left) / box.width),
      clamp01((e.clientY - box.top) / box.height),
    )
  }

  // Prefer the explicit high-res URL, but derive it for matches stored
  // before that field existed — otherwise zooming an old job shows a 245px
  // thumbnail, which is exactly what this modal is meant to avoid.
  // Thumbnail as a last resort: a small image beats a broken one.
  const cdnFull = card?.image_hd || card?.image?.replace('/low.webp', '/high.webp') || card?.image
  // Served from our cache when we can; the thumbnail stands in until it
  // lands. Above the early return: hooks cannot sit behind a conditional.
  const full = useCandidateFullImage(jobId, itemId, card ? index : null, cdnFull)

  // useCandidateFullImage already falls back thumbnail-URL-if-cache-miss, but
  // if that URL itself 404s or errors out there was nothing downstream to
  // catch it — a bare <img> just renders broken, permanently under the
  // "still loading" spinner below since `full` never arrives either. Keyed
  // on the candidate so stepping to the next one doesn't inherit a stale
  // failure.
  const [imageFailed, setImageFailed] = useState(false)
  const [retryAttempt, setRetryAttempt] = useState(0)
  // The catalogue scan's own shape, measured from the decoded image. Kept for
  // the comparison's geometry: TCGdex's scans are 5:7, but a cached or unusual
  // image is not forced into a card's shape either.
  const [cardShape, setCardShape] = useState(null)
  useEffect(() => {
    setImageFailed(false)
    setRetryAttempt(0)
    setCardShape(null)
  }, [card?.id])
  // A failed thumbnail must not permanently hide a valid cached high-res
  // image that completes moments later.
  useEffect(() => {
    if (full) setImageFailed(false)
  }, [full])
  const retrySrc = full || (card?.image && retryAttempt > 0
    ? `${card.image}${card.image.includes('?') ? '&' : '?'}retry=${retryAttempt}`
    : card?.image)

  // The original and the full-size crop are fetched as soon as the comparison
  // opens, not on the first toggle: thumbnails and list rows use the small
  // crop, while zooming must show the full one, with the thumbnail standing in
  // until it lands. The original waits until the crop arrives because until
  // then the source is unknown and it may turn out to be the upload itself;
  // both only fire for the comparison, never for the queue's thumbnails.
  useEffect(() => {
    if (!photoUrl || photoSource === SCAN_PHOTO_PHONE) return
    onLoadOriginal?.()
    onLoadFull?.()
  }, [photoItemKey, photoUrl, photoSource, onLoadOriginal, onLoadFull])

  // The shown picture is the full crop unless the reviewer asked for the raw
  // upload; the list's thumbnail stands in while the full crop loads.
  const cropPhotoUrl = hasCrop ? (photoFullUrl || photoUrl) : photoUrl
  const shownPhotoUrl = hasCrop && showingOriginal ? photoOriginalUrl : cropPhotoUrl
  const photoPresent = hasPhoto

  // Our own photo gets the same treatment as the candidate above: until its
  // blob is on screen, the frame shows the skeleton shimmer rather than an
  // empty black card — on a phone an empty frame beside a loading candidate is
  // exactly what reads as a broken scan. Both states are keyed to the URL
  // rather than merely cleared on change, so a new photo is "not loaded" from
  // its very first render instead of inheriting the previous one's state for
  // a frame. Keyed to the *shown* URL, so toggling crop ↔ original cannot
  // inherit the other picture's load state.
  const [loadedPhotoUrl, setLoadedPhotoUrl] = useState(null)
  const [failedPhotoUrl, setFailedPhotoUrl] = useState(null)
  // The photo's own shape, keyed to the URL it was measured from: the rectified
  // crop and the raw upload are different shapes, and stepping to the next item
  // must not lay the new photo out in the old one's.
  const [photoShape, setPhotoShape] = useState(null)
  const photoImgRef = useRef(null)
  useEffect(() => {
    setLoadedPhotoUrl(null)
    setFailedPhotoUrl(null)
    // A blob already decoded in the browser's cache can finish before React
    // attaches onLoad, which would otherwise leave the shimmer running forever.
    const node = photoImgRef.current
    if (node?.complete) {
      if (node.naturalWidth > 0) {
        setLoadedPhotoUrl(shownPhotoUrl)
        setPhotoShape({ url: shownPhotoUrl, width: node.naturalWidth, height: node.naturalHeight })
      } else setFailedPhotoUrl(shownPhotoUrl)
    }
  }, [shownPhotoUrl])
  const photoReady = Boolean(shownPhotoUrl) && loadedPhotoUrl === shownPhotoUrl
  // A failed lazy fetch leaves no URL to key on, so it is reported by status.
  const photoFailed = (showingOriginal && hasCrop && photoOriginalStatus === 'failed')
    || (Boolean(shownPhotoUrl) && failedPhotoUrl === shownPhotoUrl)
    || (!photoUrl && photoStatus === 'failed')

  // Study log: the item's picture (crop first, then the lazily fetched upload)
  // has decoded. The log keeps one entry per view per presentation, so toggling
  // back to a picture that was already warm does not add a second mark.
  useEffect(() => {
    if (!reviewLogging || itemId == null || !photoReady) return
    reviewLog.imageReady(jobId, itemId, display.view)
  }, [reviewLogging, jobId, itemId, photoReady, shownPhotoUrl, display.view])

  const togglePhotoView = () => {
    if (!hasCrop) return
    // Usually already in flight from the prefetch above; calling it again is a
    // no-op unless the first attempt failed.
    if (!showingOriginal) onLoadOriginal?.()
    const next = toggleScanPhotoDisplay(photoItemKey, display, defaultView)
    if (reviewLogging) reviewLog.toggleOriginal(jobId, itemId, next.view)
    setPhotoDisplay(next)
  }
  const rotatePhoto = () => {
    const next = rotateScanPhotoDisplay(photoItemKey, display, defaultView)
    if (reviewLogging) reviewLog.rotation(jobId, itemId, next.rotation)
    setPhotoDisplay(next)
  }
  // Both → photo → card → both. `hasPhoto`/`hasCard` keep the cycle on the
  // panels that are actually on screen.
  const cyclePanel = () => setPhotoDisplay(cycleScanPhotoPanel(
    photoItemKey, display, { hasPhoto, hasCard: Boolean(card), defaultView },
  ))
  const nextPanelLabelKey = display.panel === SCAN_PANEL_PHOTO
    ? 'scanner.showCardOnly'
    : display.panel === SCAN_PANEL_CARD
      ? 'scanner.showBothPictures'
      : 'scanner.showPhotoOnly'

  // Rotation is display-only. It lives on the image itself while the shared
  // zoom is applied by a wrapper around it, so the viewer's maths still sees
  // one scale-about-a-point transform: a tap, wheel or pinch keeps working on
  // the picture as it is shown, and a drag still follows the finger.
  const photoRotationStyle = display.rotation
    ? { transform: `rotate(${display.rotation}deg)` }
    : undefined

  // Each panel's shape comes from its picture, not from a card template. While
  // a picture is still decoding the panel keeps the card's own aspect, so the
  // shimmer sits where the picture will land instead of resizing under it.
  const photoAspect = photoShape && photoShape.url === shownPhotoUrl && photoShape.height > 0
    ? photoShape.width / photoShape.height
    : CARD_ASPECT
  const cardAspect = cardShape && cardShape.height > 0
    ? cardShape.width / cardShape.height
    : CARD_ASPECT
  // One height for the pair. Dividing the width the modal can give the row by
  // the width both panels need per unit of height is what keeps the two panels
  // inside the viewport while their widths differ: a wide photo shortens the
  // pair rather than pushing it off the edge, and the card keeps its 5:7 shape.
  const pairAspect = Math.max((photoPresent ? photoAspect : 0) + (card ? cardAspect : 0), 0.05)
  // The same height written as a panel's width. The figure takes it so the
  // caption wraps inside the panel instead of widening it — a caption is
  // allowed to be as wide as its picture, not to stretch the picture's box.
  const panelWidth = aspect => 'min('
    + `calc(var(--pair-cap) * ${aspect.toFixed(4)}), `
    + `calc(var(--pair-avail) * ${(aspect / pairAspect).toFixed(6)}))`
  const photoPanelWidth = panelWidth(photoAspect)
  const cardPanelWidth = panelWidth(cardAspect)

  // A single panel gets the room the pair gave up: `--pair-avail` (the whole
  // width the modal can use) rather than its share of it, so a 5:7 card is as
  // wide as a phone allows instead of 91 px beside a landscape photo.
  const soloWidth = aspect => 'min('
    + `calc(var(--pair-cap) * ${aspect.toFixed(4)}), `
    + 'var(--pair-avail))'
  const soloHeight = aspect => `min(var(--pair-cap), calc(var(--pair-avail) / ${aspect.toFixed(4)}))`
  const frameHeight = focusedPanel === SCAN_PANEL_PHOTO
    ? soloHeight(photoAspect)
    : focusedPanel === SCAN_PANEL_CARD
      ? soloHeight(cardAspect)
      : `min(var(--pair-cap), calc(var(--pair-avail) / ${pairAspect.toFixed(4)}))`
  const photoFigureWidth = focusedPanel === SCAN_PANEL_PHOTO ? soloWidth(photoAspect) : photoPanelWidth
  const cardFigureWidth = focusedPanel === SCAN_PANEL_CARD ? soloWidth(cardAspect) : cardPanelWidth

  const pairGeometry = focusedPanel
    ? SOLO_GEOMETRY
    : photoPresent && card
      ? (onQuickAdd ? REVIEW_GEOMETRY : COMPARISON_GEOMETRY)
      : SOLO_GEOMETRY

  // `footer` keeps the modal meaningful even without a card or a photo — the
  // no-match review surface renders its message and actions there, and a scan
  // item whose stored image is missing still needs those actions reachable.
  if (!card && !photoPresent && !footer) return null

  return createPortal(
    // The backdrop closes the viewer. Card clicks deliberately stop here so
    // they can toggle zoom without dismissing the comparison.
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={t('scanner.compareCandidate')}
      tabIndex={-1}
      onKeyDown={onModalKeyDown}
      // Pointer releases are heard here rather than on the comparison surface:
      // a finger that lifts outside the surface (on a caption, the close
      // button, the backdrop) still has to end its gesture, otherwise a stale
      // entry in the pointer map would make the next single finger look like a
      // pinch.
      onPointerUp={endPointer}
      onPointerCancel={e => endPointer(e, true)}
      // Extra top padding, floored at the existing p-4: on some mobile
      // browsers a fixed, full-screen overlay can render partly behind the
      // address bar rather than below it, and safe-area-inset-top is the
      // platform's own answer for "how much is currently covered up top."
      className="fixed inset-0 z-[400] flex cursor-default flex-col bg-black/90 p-4 [padding-top:max(1rem,env(safe-area-inset-top))]"
      onClick={closeReview}>
      <div className="flex flex-shrink-0 items-center justify-end gap-2">
        {/* Study arm switch. Dev-only, persisted per browser, and never shown
            on an ordinary production build. It changes what the *next*
            comparison opens on, so flipping it cannot contaminate the item
            already being timed. */}
        {studyEnabled && (
          <button type="button"
            onClick={event => {
              event.stopPropagation()
              const next = defaultView === SCAN_PHOTO_VIEW_ORIGINAL
                ? SCAN_PHOTO_VIEW_CROP
                : SCAN_PHOTO_VIEW_ORIGINAL
              setDefaultView(writeReviewDefaultView(next))
            }}
            aria-pressed={defaultView === SCAN_PHOTO_VIEW_ORIGINAL}
            aria-label={t('scanner.reviewStudyDefaultView')}
            title={t('scanner.reviewStudyDefaultViewHint')}
            className={`mr-auto flex h-9 cursor-pointer items-center rounded-full border px-3 text-xs font-semibold transition-colors ${
              defaultView === SCAN_PHOTO_VIEW_ORIGINAL
                ? 'border-amber-400/60 bg-amber-400/20 text-amber-100'
                : 'border-white/20 bg-white/5 text-white/60 hover:bg-white/10'
            }`}>
            {t('scanner.reviewStudyDefaultView')}
          </button>
        )}
        {/* Picture controls, above the surface so a tap here never becomes a
            zoom tap. The crop is the processed default; the original is one
            tap away and the label above the picture says which is shown. */}
        {photoPresent && (
          <div role="group" aria-label={t('scanner.photoView')} className="flex items-center gap-2"
            onClick={e => e.stopPropagation()}>
            {hasCrop && (
              <button type="button" onClick={togglePhotoView}
                aria-pressed={showingOriginal}
                aria-label={showingOriginal ? t('scanner.showProcessedCrop') : t('scanner.showOriginalPhoto')}
                title={showingOriginal ? t('scanner.showProcessedCrop') : t('scanner.showOriginalPhoto')}
                className="flex h-9 cursor-pointer items-center rounded-full bg-white/10 px-3 text-xs font-semibold text-white transition-colors hover:bg-white/20">
                {showingOriginal ? t('scanner.processedCrop') : t('scanner.originalPhoto')}
              </button>
            )}
            <button type="button" onClick={rotatePhoto}
              aria-label={t('scanner.rotatePhoto')} title={t('scanner.rotatePhotoHint')}
              aria-pressed={display.rotation === 180}
              className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-white/10 transition-colors hover:bg-white/20">
              <RotateCw size={16} className="text-white" />
            </button>
            {/* One picture at the full width the modal has. The pair's shared
                height is what keeps it comparable, but a wide photo can leave
                the card too narrow to read a number from — so the inspection
                trades the pair for one readable panel and back. */}
            {hasPhoto && card && (
              <button type="button" onClick={cyclePanel}
                aria-label={t(nextPanelLabelKey)} title={t(nextPanelLabelKey)}
                className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-white/10 transition-colors hover:bg-white/20">
                {display.panel === SCAN_PANEL_BOTH
                  ? <Maximize2 size={16} className="text-white" />
                  : <Minimize2 size={16} className="text-white" />}
              </button>
            )}
          </div>
        )}
        <button type="button" onClick={closeReview} aria-label={t('common.close')}
          className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full bg-white/10 transition-colors hover:bg-white/20">
          <X size={18} className="text-white" />
        </button>
      </div>
      {/* The pair is centred as a block, and both panels share one height so
          their top and bottom edges line up. Centring each figure instead
          would let the captions decide the layout — one line under the photo
          against three under the candidate — and push the two panels out of
          line with each other, which is the one thing this view exists to
          avoid. */}
      <div
        ref={surface}
        // select-none: a drag over images and captions otherwise runs the
        // browser's native selection, painting everything blue mid-pan.
        // There is nothing here worth selecting — it is a comparison, not a
        // document.
        // overflow-y-auto is a safety net: the pair is sized to fit a typical
        // phone viewport, but a taller translated caption or a very short
        // screen should remain reachable instead of being silently clipped.
        className="flex min-h-0 flex-1 select-none items-start justify-center overflow-y-auto py-2 md:items-center md:py-3"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onClickCapture={swallowClickAfterDrag}
        onDragStart={e => e.preventDefault()}
        // Pan-y rather than none while at 1x: the browser must not treat a
        // two-finger pinch as a page zoom (pan-y forbids pinch-zoom, so the
        // pointers reach us), the page behind the modal cannot scroll (its
        // body is locked), and the surface keeps its overflow-y-auto fallback
        // for very short screens. Zoomed, none is required: otherwise a drag
        // pans the surface instead of the card, and a pinch could still be
        // stolen by the scroller.
        style={{ touchAction: zoomed ? 'none' : 'pan-y' }}
      >
        <div className={`flex flex-row items-start justify-center gap-2 md:gap-8 ${pairGeometry}`}>
          {photoPresent && focusedPanel !== SCAN_PANEL_CARD && (
            <figure className="flex min-w-0 flex-col items-center" style={{ width: photoFigureWidth }}>
              <div ref={frameRef} onClick={onCardClick} data-zoom-frame
                className={`${CARD_FRAME} relative w-full overflow-hidden ${zoomed ? 'cursor-grab' : 'cursor-zoom-in'}`}
                style={{ height: frameHeight, aspectRatio: photoAspect }}>
                {shownPhotoUrl && !photoFailed && (
                  <div className="h-full w-full" style={zoomStyle(zoom)}>
                    <img ref={photoImgRef} src={shownPhotoUrl} alt={t(display.labelKey)} className={CARD_IMAGE}
                      style={photoRotationStyle} draggable={false}
                      onLoad={event => {
                        const node = event.currentTarget
                        setLoadedPhotoUrl(shownPhotoUrl)
                        setPhotoShape({ url: shownPhotoUrl, width: node.naturalWidth, height: node.naturalHeight })
                      }}
                      onError={() => setFailedPhotoUrl(shownPhotoUrl)} />
                  </div>
                )}
                {/* The same shimmer the card tiles use, filling the photo's
                    own clipping frame so the two halves of the comparison
                    pulse together and the frame keeps its size when the image
                    lands. pointer-events-none keeps tap-to-zoom and pinch
                    working through it. It also covers the moment after the
                    original toggle, while that lazily fetched photo lands. */}
                {!photoReady && !photoFailed && (
                  <div className="unified-card-skeleton pointer-events-none absolute inset-0" aria-hidden />
                )}
                {/* A blob that fails to decode is rare (the hook already turns
                    a failed fetch into "no photo"), but a shimmer that never
                    resolves is worse than a plain statement. Mirrors the
                    candidate's quiet unavailable state rather than inventing
                    another one. */}
                {photoFailed && (
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-xl bg-black/55 p-3 text-center"
                    onClick={e => e.stopPropagation()}>
                    <span className="grid h-10 w-10 place-items-center rounded-full border border-brand-red/40 bg-brand-red/15 text-brand-red">
                      <AlertTriangle size={18} aria-hidden />
                    </span>
                    <strong className="text-xs text-text-primary">{t('scanner.photoUnavailable')}</strong>
                    {/* A lazy original that never arrived: the toggle is still
                        there, but toggling away and back was the only retry.
                        This is an explicit one. */}
                    {showingOriginal && hasCrop && photoOriginalStatus === 'failed' && onLoadOriginal && (
                      <>
                        <span className="text-[10px] leading-tight text-text-muted">{t('scanner.originalPhotoUnavailableHint')}</span>
                        <button type="button" className="btn-ghost min-h-8 px-3 py-1.5 text-xs"
                          onClick={event => { event.stopPropagation(); onLoadOriginal() }}
                          aria-label={t('scanner.retryOriginalPhoto')}>
                          <RefreshCw size={13} aria-hidden />{t('common.retry')}
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
              {/* "Your photo" is the upload, not the crop: a processed view must
                  say so, or the reviewer cannot tell which picture they are
                  comparing set numbers against. */}
              <figcaption className="mt-2 w-full text-center text-sm font-semibold text-white/85">{t(display.labelKey)}</figcaption>
              {/* The server measured the card running off the photo's edge, so
                  part of it is missing from the upload itself and neither view
                  can show it. Say so beside the picture, with what to do. */}
              {photoCutOff && (
                <p role="note" className="mt-1.5 flex w-full items-start justify-center gap-1.5 text-center text-[11px] font-semibold leading-snug text-amber-200">
                  <AlertTriangle size={13} className="mt-px flex-shrink-0" aria-hidden />
                  <span>{t('scanner.cardCutOffHint')}</span>
                </p>
              )}
              {/* Provenance, not a second caption: the picture above may be the
                  rectified crop rather than what the phone uploaded, and a
                  reviewer deciding on a match should know which they see. */}
              {hasCrop && !showingOriginal && (
                <>
                  <p className="mt-1 w-full text-center text-[11px] leading-snug text-white/45">
                    {t('scanner.rectifiedCropNote')}
                  </p>
                  {/* What to do with the processed view, right where it is
                      labelled: the crop is the default, so the reviewer needs
                      to know when to distrust it. */}
                  <p className="mt-1 w-full text-center text-[11px] font-semibold leading-snug text-white/65">
                    {t('scanner.processedCropHint')}
                  </p>
                </>
              )}
            </figure>
          )}
          {card && focusedPanel !== SCAN_PANEL_PHOTO && (
            <figure className="flex min-w-0 flex-col items-center" style={{ width: cardFigureWidth }}>
              {/* Structurally identical to the photo above, deliberately.
                  The clipping box has to be the frame on both sides: when it
                  was the image's own box here and the frame there, zooming
                  let one side expand into its letterboxing while the other
                  stayed pinned, and the two cards visibly diverged in size.
                  overflow-hidden also does the job an inner wrapper would
                  otherwise need — without it the blurred stand-in spreads
                  past the card edge into the black overlay and fades to
                  nothing. */}
              {/* Nothing to compare against: TCGdex has no scan of this
                  printing. Say so and offer somewhere to go, rather than
                  showing a broken frame — this is the case the reviewer most
                  needs help with. */}
              {!card.image && !full ? (
                <div className={`${CARD_FRAME} aspect-[5/7] w-full flex-col justify-center gap-3 overflow-hidden px-4 text-center`}
                  style={{ height: frameHeight, aspectRatio: CARD_ASPECT, background: 'rgba(255,255,255,0.03)', border: '1px dashed rgba(255,255,255,0.14)' }}
                  onClick={e => e.stopPropagation()}>
                  <p className="text-xs text-text-muted">{t('scanner.noCatalogueImage')}</p>
                  <div className="flex flex-col gap-2">
                    {cardLookupLinks(card, nameEn).map(link => (
                      <a key={link.key} href={link.url} target="_blank" rel="noopener noreferrer"
                        className="btn-ghost inline-flex items-center justify-center gap-1.5 text-xs">
                        <Search size={13} />{t(`scanner.lookup_${link.key}`)}
                      </a>
                    ))}
                  </div>
                </div>
              ) : (
              <div ref={frameRef} onClick={onCardClick} data-zoom-frame
                className={`${CARD_FRAME} relative w-full overflow-hidden ${zoomed ? 'cursor-grab' : 'cursor-zoom-in'}`}
                style={{ height: frameHeight, aspectRatio: cardAspect }}>
                {!imageFailed && (
                  <img src={retrySrc} alt={card?.name}
                    // The loading placeholder is oversized via width/height,
                    // not transform: transform is reserved for pan/zoom, and a
                    // transition on it would make every pan lag a frame behind
                    // the pointer. Sizing this way still lets the oversize
                    // animate away smoothly instead of snapping the instant
                    // the high-res image lands — the snap otherwise landed
                    // mid-blur-fade and read as the candidate briefly being a
                    // different scale from the photo beside it.
                    className={`${CARD_IMAGE} transition-[filter,width,height] duration-300 ${full ? '' : 'blur-md'}`}
                    style={{ ...zoomStyle(zoom), ...(full ? null : { width: '105%', height: '105%' }) }}
                    draggable={false}
                    onLoad={event => setCardShape({
                      width: event.currentTarget.naturalWidth,
                      height: event.currentTarget.naturalHeight,
                    })}
                    onError={() => setImageFailed(true)} />
                )}
                {/* Centred over the card it belongs to: tucked in a corner
                    it read as page furniture rather than as this image still
                    loading. */}
                {!full && !imageFailed && (
                  <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
                    <span className="rounded-full bg-black/55 p-3">
                      <Loader2 size={28} className="animate-spin text-white/90" />
                    </span>
                  </span>
                )}
                {/* The candidate URL 404'd or errored out -- same failure
                    this card would hit anywhere else in the app, so the
                    same "artwork unavailable, retry" state rather than a
                    permanently blurred placeholder with a spinner that
                    never resolves. */}
                {imageFailed && (
                  // Not bg-bg-elevated (a flat grey fill reads as a broken
                  // layout against this modal's dark background, not as a
                  // card-shaped placeholder). Same bg-black/55 the loading
                  // spinner circle above already uses.
                  <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 rounded-xl bg-black/55 p-3 text-center"
                    onClick={e => e.stopPropagation()}>
                    <span className="grid h-10 w-10 place-items-center rounded-full border border-brand-red/40 bg-brand-red/15 text-brand-red">
                      <AlertTriangle size={18} aria-hidden />
                    </span>
                    <strong className="text-xs text-text-primary">{t('card.artworkUnavailable')}</strong>
                    <span className="text-[10px] leading-tight text-text-muted">{t('card.artworkUnavailableHint')}</span>
                    <button type="button" className="btn-ghost mt-1 min-h-8 px-3 py-1.5 text-xs"
                      onClick={() => { setImageFailed(false); setRetryAttempt(a => a + 1) }}
                      aria-label={t('card.retryImage')}>
                      <RefreshCw size={13} aria-hidden />{t('common.retry')}
                    </button>
                  </div>
                )}
              </div>
              )}
              <figcaption className="mt-2 w-full space-y-0.5 text-center">
                <p className="text-base font-bold text-white">{card?.name}</p>
                <p className="text-sm font-mono font-semibold text-brand-red">
                  {`${(card?.set_abbreviation || '').toUpperCase()} ${card?.number || ''}`.trim()}
                </p>
                <p className="text-sm leading-snug text-white/75">
                  {[card?.set, card?.rarity, (card?.lang || card?._lang || '').toUpperCase()]
                    .filter(Boolean).join(' · ')}
                </p>
              </figcaption>
            </figure>
          )}
        </div>
      </div>

      {/* Accept bar. stopPropagation because the overlay itself closes on
          click, and a mis-aimed tap next to Accept should not dismiss the
          comparison.

          The row wraps rather than shrinks. Arrows plus Accept already fill a
          phone's width, so a second action drops onto its own line instead of
          squeezing the primary button or pushing an arrow out of reach. The
          quick add is deliberately quiet — outlined on the dark overlay — so
          it reads as "the same card, just without the details" rather than as
          a second way to accept. */}
      {card && (onAccept || onQuickAdd) && (
        <div className="flex flex-shrink-0 cursor-default flex-wrap items-center justify-center gap-x-3 gap-y-1.5 pb-1"
          onClick={e => e.stopPropagation()}>
          <div className="flex items-center justify-center gap-3">
            {canNavigate && (
              <button type="button" onClick={() => step(-1)} aria-label={t('scanner.previousMatch')}
                disabled={blocked}
                className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-white/10 transition-colors hover:bg-white/20 disabled:cursor-default disabled:opacity-60">
                <ChevronLeft size={20} className="text-white" />
              </button>
            )}
            {onAccept && (
              <button
                type="button"
                onClick={() => onAccept(card)}
                disabled={blocked}
                className="flex cursor-pointer items-center gap-2 rounded-xl px-6 py-3 font-black text-white transition-all disabled:cursor-default disabled:opacity-60"
                style={{ background: '#e3000b', boxShadow: '0 0 16px rgba(227,0,11,0.35)' }}
              >
                <Check size={18} />{t('scanner.acceptMatch')}
              </button>
            )}
            {canNavigate && (
              <button type="button" onClick={() => step(1)} aria-label={t('scanner.nextMatch')}
                disabled={blocked}
                className="flex h-10 w-10 cursor-pointer items-center justify-center rounded-full bg-white/10 transition-colors hover:bg-white/20 disabled:cursor-default disabled:opacity-60">
                <ChevronRight size={20} className="text-white" />
              </button>
            )}
          </div>
          {/* One tap, no add form: use the same catalogue collection-variant
              default as the form, with NM still assumed. On a wide screen the hairline
              separates it from the stepper so the two read as different
              kinds of action rather than one cluster. */}
          {onQuickAdd && (
            <span aria-hidden="true" className="hidden h-6 w-px self-center bg-white/15 md:block" />
          )}
          {onQuickAdd && (
            <button
              type="button"
              onClick={() => onQuickAdd(card)}
              disabled={blocked || quickAddLoading || !quickAddVariant}
              aria-busy={blocked || quickAddLoading || undefined}
              title={t(quickAddChosen ? 'scanner.quickAddChosenHint' : 'scanner.quickAddHint')}
              className="flex cursor-pointer items-center gap-1.5 rounded-xl border border-white/25 bg-white/[0.06] px-3.5 py-2 text-sm font-semibold text-white/90 transition-colors hover:border-white/40 hover:bg-white/15 disabled:cursor-default disabled:opacity-60"
            >
              {quickAddPending || quickAddLoading
                ? <Loader2 size={15} className="animate-spin" aria-hidden />
                : <Plus size={15} aria-hidden />}
              {t('scanner.quickAdd').replace('{condition}', quickAddCondition).replace('{variant}', quickAddLoading ? '…' : (quickAddVariant || ''))}
            </button>
          )}
        </div>
      )}
      {canNavigate && (
        <p className="flex-shrink-0 pt-2 text-center text-sm text-white/70">
          {index + 1} / {matches.length} · {t('scanner.arrowKeyHint')} · {t('scanner.zoomHint')}
        </p>
      )}
      {footer && (
        // stopPropagation so a mis-aimed tap next to an action doesn't dismiss
        // the comparison, matching the accept bar above.
        <div className="flex flex-shrink-0 cursor-default flex-col pt-3"
          onClick={e => e.stopPropagation()}>
          {footer}
        </div>
      )}
      {undoBar && (
        <div className="flex w-full flex-shrink-0 cursor-default pt-2" onClick={e => e.stopPropagation()}>
          {undoBar}
        </div>
      )}
    </div>,
    document.body
  )
}

// ─── Progressive / prefetched candidate images ──────────────────────────────
// Warm the browser cache for a candidate image before it is needed.
//
// Two delays are worth removing. Opening a scan item shows up to eight
// thumbnails from the TCGdex CDN, which is noticeably slower than its API;
// and the zoom modal then asks for the *high-res* version, which has never
// been fetched at that point, so an expanded card appears blank for a moment
// beside the user's photo and reads as the wrong card having opened.
//
// Decoding is left to the browser: this only needs the bytes in cache, and
// the requests are ordinary GETs the <img> tag will hit again and find warm.
// The seen set keeps a re-render from re-requesting.
const prefetched = new Set()
const MAX_PREFETCHED_IMAGES = 64

function prefetchImage(url) {
  if (!url || prefetched.has(url)) return
  if (prefetched.size >= MAX_PREFETCHED_IMAGES) {
    prefetched.delete(prefetched.values().next().value)
  }
  prefetched.add(url)
  const img = new Image()
  img.decoding = 'async'
  img.onerror = () => prefetched.delete(url)
  img.src = url
}

// Thumbnails are small and always shown, so fetch them all as soon as the
// matches arrive. The high-res versions are ~10x larger and most are never
// opened, so those wait for intent — a hover or a touch on the tile.
export function usePrefetchMatchImages(matches) {
  useEffect(() => {
    (matches || []).forEach(m => prefetchImage(m.image))
  }, [matches])
}

// ─── The candidate grid — the "which of these DB candidates is it" picker ──
const CANDIDATE_SOURCES = {
  // Gold, so the camera's own answer stands out among the scanner's picks.
  cv: {
    Icon: Camera,
    key: 'scanner.candidateFromCamera',
    className: 'cv-sparkle h-7 w-7 border-[#fff3c4] bg-[#f5c842] text-[#1a1405] shadow-[0_0_10px_rgba(245,200,66,0.75)]',
    // A looping sparkle (index.css: pulse, shine, twinkle); still with reduced motion.
    sparkle: true,
  },
  // Looked up from Live scan's set hint and the number the scanner read.
  set: {
    Icon: Layers,
    key: 'scanner.candidateFromSet',
    className: 'h-6 w-6 border-white/30 bg-black/70 text-white shadow-md',
  },
  manual: {
    Icon: Pointer,
    key: 'scanner.candidateFromYou',
    className: 'h-6 w-6 border-white/30 bg-black/70 text-white shadow-md',
  },
}

// The badge a candidate wears. The camera's card is marked (`_camera`) even when
// the scanner offered it too, including as its top pick, so the reviewer can
// see what the camera said without a separate entry.
export function candidateSource(match) {
  if (match?._camera) return 'cv'
  return match?._source
}

export function CandidateGrid({ matches, onSelect, onZoom, nameEn, t }) {  usePrefetchMatchImages(matches)

  if (!matches?.length) return null

  return (
    <WindowedCardGrid measureRows getKey={match => `${match.id}-${match.lang || match._lang || 'en'}`} className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4" items={matches} renderItem={(match, matchIndex) => {
        const language = match.lang || match._lang || 'en'
        const hdImage = match.image_hd || match.image?.replace('/low.webp', '/high.webp') || match.image
        return (
          <div
            key={`${match.id}-${language}`}
            // Intent to look closely: pull the high-res now so the zoom
            // modal already has a fallback ready when the cache endpoint is
            // still warming up.
            onMouseEnter={() => prefetchImage(hdImage)}
            onTouchStart={() => prefetchImage(hdImage)}
            className="group relative flex flex-col transition-all duration-200 hover:rotate-1 hover:shadow-glow"
          >
            <div className="relative">
              <button
                type="button"
                onClick={() => onZoom(match, matchIndex)}
                aria-label={t('scanner.compareCandidate')}
                title={t('scanner.compareCandidate')}
                className="relative aspect-[2.5/3.5] w-full overflow-hidden rounded-xl text-left ring-1 ring-white/5 transition-all duration-200 group-hover:ring-2 group-hover:ring-brand-red/30 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-brand-red"
              >
                {match.image ? (
                  // CardImage, not a bare <img>: a candidate URL failing to load
                  // (not just being absent) needs the same "artwork unavailable,
                  // retry" state every other card image gets — a broken image
                  // with no explanation is a worse result than the "no image at
                  // all" branch below, which at least offers a way out. Full
                  // (non-compact) error state, not compactError: these tiles
                  // are large enough that the icon-only compact mode used for
                  // small thumbnails elsewhere reads as unexplained, same
                  // complaint this is fixing in the first place.
                  <CardImage src={match.image} alt={match.name}
                    className="h-full w-full object-cover shadow-lg transition-transform duration-300 group-hover:scale-[1.02]" />
                ) : (
                  <div className="h-full w-full rounded-xl bg-bg-surface" />
                )}
                {/* Where a candidate came from: the camera (CollectorVision),
                    also when the scanner offered the same card, or the
                    reviewer's own pick.
                    An icon on the card, with its words for the tooltip and
                    screen readers. */}
                {CANDIDATE_SOURCES[candidateSource(match)] && (() => {
                  const { Icon, key, className, sparkle } = CANDIDATE_SOURCES[candidateSource(match)]
                  return (
                    <span
                      className={`absolute right-1 top-1 flex items-center justify-center rounded-full border-2 ${className}`}
                      title={t(key)}
                      aria-label={t(key)}
                    >
                      {sparkle ? <span className="cv-sparkle-shine" aria-hidden="true" /> : null}
                      <Icon size={14} strokeWidth={2.4} aria-hidden className="relative" />
                      {sparkle ? <span className="cv-sparkle-star" aria-hidden="true">✦</span> : null}
                    </span>
                  )
                })()}
                {match.printed_total_mismatch && (
                  <span
                    className="absolute left-1 top-1 rounded border border-amber-400 bg-amber-500/90 px-1 py-0.5 text-[8px] font-black leading-none text-black"
                    title={t('scanner.printedTotalMismatch')}
                    aria-label={t('scanner.printedTotalMismatch')}
                  >
                    ⚠
                  </span>
                )}
              </button>

              {/* "find image" shortcut: a sibling of the button, never nested
                  inside an interactive element. The overlay ignores pointer
                  events so clicks on the card name fall through to the button
                  (opening the comparison); the link alone re-enables them. */}
              {!match.image && (
                <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-1 p-1">
                  <span aria-hidden="true" className="text-center text-[9px] leading-tight text-text-muted">{match.name}</span>
                  <a
                    href={cardLookupLinks(match, nameEn)[0].url}
                    target="_blank" rel="noopener noreferrer"
                    title={t('scanner.lookup_images')}
                    aria-label={t('scanner.lookup_images')}
                    className="pointer-events-auto inline-flex items-center gap-0.5 rounded-sm text-[9px] text-brand-red/90 hover:text-brand-red focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-red"
                  >
                    <Search size={9} />{t('scanner.lookupShort')}
                  </a>
                </div>
              )}
            </div>

            <div className="flex items-start gap-1 pt-1">
              <div className="min-w-0 flex-1">
                <p className="line-clamp-2 text-[10px] font-bold leading-tight text-white">{match.name}</p>
                {(match.set_abbreviation || match.number) && (
                  <p className="text-[9px] font-mono font-semibold text-brand-red/80">
                    {`${(match.set_abbreviation || '').toUpperCase()} ${match.number || ''}`.trim()}
                  </p>
                )}
                {match.rarity && <p className="truncate text-[9px] text-text-muted">{match.rarity}</p>}
              </div>
              {onSelect && (
                <button
                  type="button"
                  onClick={() => onSelect(match)}
                  title={t('scanner.addToCollection')}
                  aria-label={t('scanner.addToCollection')}
                  className="flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-brand-red"
                  style={{ background: '#e3000b', boxShadow: '0 0 12px rgba(227,0,11,0.5)' }}
                >
                  <Plus size={15} className="text-white" />
                </button>
              )}
            </div>
          </div>
        )
}} />
  )
}

// ─── Per-field provenance ──────────────────────────────────────────────────
// One chip per field, never an aggregate: "NM · individual", "Holo · bulk".
// Sources name actions the collector took (individual, bulk, adopting a
// suggestion) or where an inherited value came from (session, api).
const SCAN_SOURCE_KEYS = {
  individual: 'scanner.provenanceIndividual',
  bulk: 'scanner.provenanceBulk',
  session: 'scanner.provenanceSession',
  suggestion: 'scanner.provenanceSuggestion',
  api: 'scanner.provenanceApi',
}

function ProvenanceFields({ provenance, t }) {
  if (!Array.isArray(provenance) || !provenance.length) return null
  return (
    <span className="flex flex-wrap items-center gap-1">
      {provenance.map(entry => {
        const sourceKey = SCAN_SOURCE_KEYS[entry.source] || SCAN_SOURCE_KEYS.api
        return (
          <span
            key={entry.field}
            className="inline-flex max-w-full items-center gap-1 rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-text-secondary"
          >
            <span className="truncate">{entry.label}</span>
            <span aria-hidden className="text-text-muted">·</span>
            <span className="lowercase text-text-muted">{t(sourceKey)}</span>
          </span>
        )
      })}
    </span>
  )
}

// ─── One queued photo in the review list ────────────────────────────────────
// `w-24` matches the layout used elsewhere in the batch list: the thumbnail
// and status sit in a row, with the (much wider) candidate grid below.
//
// The frame distinguishes three states that all used to render as a camera
// icon, which read as "this scan has no photo" while the picture was simply
// still arriving:
//
//   loading    the same `unified-card-skeleton` shimmer the candidate tiles
//              use, so the row reads as one thing loading, not two different
//              things;
//   missing    no photo on this item at all — the camera icon;
//   failed     bytes we asked for and did not get (or a blob that will not
//              decode) — a quiet "unavailable", because a shimmer that never
//              resolves is the worst of the three.
//
// `source` says which picture `url` is — the processed crop or the upload —
// because the thumbnail must not call a rectified crop "your photo".
// `originalUrl` is the lazily fetched upload when the comparison already loaded
// one; it then joins the download as a second, explicitly named choice.
export function PhotoThumb({
  url, status = url ? 'ready' : 'missing', source = null, originalUrl = null, cutOff = false,
  onZoom, onSearchPhoto, t, className = 'w-24',
}) {
  // Load state is keyed to the URL so a new photo starts "not loaded" instead
  // of inheriting the previous one's for a frame. A blob URL is usually hot by
  // the time it reaches the <img>, but a cold one still has to decode.
  const [loadedUrl, setLoadedUrl] = useState(null)
  const [failedUrl, setFailedUrl] = useState(null)
  const imageRef = useRef(null)

  useEffect(() => {
    // A cached blob can attach the <img> before React's onLoad handler does.
    const node = imageRef.current
    if (!url || !node?.complete) return
    if (node.naturalWidth > 0) setLoadedUrl(url)
    else setFailedUrl(url)
  }, [url])

  const unavailable = status === 'failed' || (Boolean(url) && failedUrl === url)
  const missing = status === 'missing'
  const loaded = Boolean(url) && loadedUrl === url
  const loading = !unavailable && !missing && !loaded
  const isCrop = source === SCAN_PHOTO_COLLECTORVISION
  // The upload is the only other picture there can be, and only once it has
  // actually been fetched — offering it before that would download nothing.
  const downloadViews = isCrop && originalUrl
    ? [SCAN_PHOTO_VIEW_CROP, SCAN_PHOTO_VIEW_ORIGINAL]
    : [scanPhotoShownView(source)]

  return (
    <div className={`${className} flex-shrink-0 self-start space-y-1.5`}>
      <button type="button" onClick={onZoom} disabled={!url}
        title={t('scanner.expandCard')} aria-label={t('scanner.expandCard')}
        className="relative grid aspect-[2.5/3.5] w-full place-items-center overflow-hidden rounded-xl border border-white/10 bg-bg-primary/50 ring-1 ring-transparent transition-all hover:ring-brand-red/40 disabled:cursor-default">
        {url && !unavailable && (
          <img ref={imageRef} src={url} alt={t(isCrop ? 'scanner.processedCrop' : 'scanner.yourPhoto')}
            className="h-full w-full object-contain"
            onLoad={() => setLoadedUrl(url)}
            onError={() => setFailedUrl(url)} />
        )}
        {/* The candidate tiles' shimmer, filling the thumbnail's own frame so
            it keeps its size when the picture lands. */}
        {loading && (
          <div className="unified-card-skeleton pointer-events-none absolute inset-0" aria-hidden />
        )}
        {missing && <Camera size={28} className="text-text-muted opacity-50" />}
        {unavailable && (
          <span title={t('scanner.photoUnavailable')}
            className="flex flex-col items-center gap-1 px-1 text-center text-text-muted">
            <AlertTriangle size={20} aria-hidden />
            <span className="text-[9px] font-semibold leading-tight">{t('scanner.photoUnavailable')}</span>
          </span>
        )}
        {/* Part of the card is missing from the photo itself: flag it on the
            thumbnail so a cut scan stands out before it is opened. */}
        {cutOff && loaded && (
          <span title={t('scanner.cardCutOffHint')}
            className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-amber-500/90 px-1 py-0.5 text-[9px] font-black uppercase leading-tight tracking-wide text-black">
            <AlertTriangle size={10} aria-hidden />{t('scanner.cardCutOff')}
          </span>
        )}
      </button>
      {/* Reverse image search on the photo itself — the most direct way to
          identify a card no catalogue has a scan of, since it is the one
          image we definitely have. The label names the file the reviewer will
          end up with, so two downloads from one queue can be told apart. */}
      {onSearchPhoto && (
        <div className="flex flex-col gap-1">
          {downloadViews.map(view => (
            <button
              key={view}
              type="button"
              onClick={() => onSearchPhoto(view)}
              title={t(SCAN_PHOTO_DOWNLOAD_LABEL_KEYS[view])}
              aria-label={t(SCAN_PHOTO_DOWNLOAD_LABEL_KEYS[view])}
              className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-lg border border-white/10 bg-white/5 py-1 text-[9px] font-semibold uppercase tracking-wide text-text-muted transition-colors hover:border-white/20 hover:text-white"
            >
              <Search size={11} aria-hidden />
              <span className="truncate">{t(view === SCAN_PHOTO_VIEW_CROP ? 'scanner.downloadCropShort' : 'scanner.downloadOriginalShort')}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function ScanItemPanel({
  jobId, item, onAdd, onRetry, onDismiss, onReview, onCustomCard, onFindCard, customCardHandled = false, onModalChange, retryNow, t,
  selectMode = false, selected = false, onToggleSelect,
  provenance = null, ownedQuantity = 0, onHoldBackExtra = null,
  suggestion = null, suggestionSummary = '', suggestionDiffers = false, onUseSuggestion,
  onReopen = null, reopening = false, busy = false,
  // "Move to list": where this card will be filed when it is not the job's list
  // (a list name, or the collection only). Empty: the job's list.
  destinationLabel = '',
  // Drag-to-select (select mode, phones): a press on the box starts it.
  onSelectDragStart,
}) {
  const photo = useScanItemPhoto(jobId, item)
  // Photo-only zoom stays local. Expanding a *candidate* starts a review,
  // which the page owns because accepting can walk on into the next photo
  // (see openNextReview in ScanQueue.jsx) — no single panel can see past its
  // own item.
  const [photoExpanded, setPhotoExpanded] = useState(false)
  // Only meaningful once resolved; an unreviewed item is always expanded.
  const [expanded, setExpanded] = useState(false)

  const active = ['pending', 'processing', 'retrying'].includes(item.status)
  const noMatches = item.status === 'done' && !item.matches?.length

  // The browser downloads one stored picture and the reviewer drops it into
  // Lens; that download is never automatic, so the label and filename must say
  // which picture it is. `view` comes from the thumbnail's buttons, which offer
  // the upload only once the comparison has actually loaded it.
  const searchByPhoto = async (view = scanPhotoShownView(photo.source)) => {
    const useOriginal = view === SCAN_PHOTO_VIEW_ORIGINAL && photo.originalUrl
    let url = useOriginal ? photo.originalUrl : photo.url
    if (!useOriginal && photo.source === SCAN_PHOTO_COLLECTORVISION) {
      url = await photo.loadFull() || photo.fullUrl || photo.url
    }
    if (!url) return
    const shownView = useOriginal ? SCAN_PHOTO_VIEW_ORIGINAL : scanPhotoShownView(photo.source)
    const filename = scanPhotoDownloadName(item.position, shownView)
    searchGoogleByPhoto(url, filename)
    toast(t('scanner.searchByPhotoSavedSource').replace('{filename}', `${filename}.jpg`), { duration: 6000 })
  }

  // A resolved item is finished business. Left expanded it takes as much
  // room as one still needing a decision. Collapsed to a line, the list stays
  // a list of things still to do; the stored photo stays with the scan until
  // the scan is deleted.
  //
  // The label uses what recognition itself read off the card — usually the
  // same name, without the guarantee that it is the exact printing the
  // reviewer picked among several candidates.
  if (item.resolved && !expanded) {
    const label = item.reviewOutcome?.name || item.recognized?.name || item.recognized?.name_en
      || `${t('scanner.photoNumber')} ${item.position + 1}`
    const numberLabel = item.recognized?.number ? `Nr. ${item.recognized.number}` : ''
    return (
      <div className="flex items-center gap-1.5 rounded-2xl border border-white/[0.06] bg-white/[0.02] transition-colors hover:bg-white/[0.06]">
        <button
          type="button"
          onClick={() => setExpanded(true)}
          title={t('scanner.showDetails')}
          className="flex min-h-[44px] min-w-0 flex-1 items-center gap-3 px-3 py-2 text-left"
        >
          <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-full border border-green/40 bg-green/20">
            <Check size={13} className="text-green" />
          </span>
          <span className="flex min-w-0 flex-1 items-baseline gap-2">
            <span className="truncate text-sm font-bold text-white">{label}</span>
            {numberLabel && <span className="font-mono text-[11px] text-brand-red/80">{numberLabel}</span>}
            {provenance?.length > 0 && (
              <span className="flex-shrink-0"><ProvenanceFields provenance={provenance} t={t} /></span>
            )}
          </span>
          <ChevronDown size={15} className="flex-shrink-0 text-text-muted" />
        </button>
        <ScanReopenButton
          result={item.reviewOutcome?.result || (item.confirmedCardId ? 'added' : 'dismissed')}
          name={label}
          canReopen={item.can_reopen}
          onReopen={onReopen ? () => onReopen(item) : null}
          disabled={reopening}
          t={t}
          className="mr-1.5 flex-shrink-0"
        />
      </div>
    )
  }

  return (
    <article className="rounded-2xl border border-white/10 bg-white/[0.04] p-4" data-scan-item-id={item.id}>
      {photoExpanded && (
        <CardZoomModal card={null} photoUrl={photo.url} photoSource={photo.source} photoStatus={photo.status}
          photoCutOff={photo.cutOff}
          photoOriginalUrl={photo.originalUrl} photoOriginalStatus={photo.originalStatus}
          onLoadOriginal={photo.loadOriginal}
          photoFullUrl={photo.fullUrl} photoFullStatus={photo.fullStatus}
          onLoadFull={photo.loadFull}
          jobId={jobId} itemId={item.id}
          onClose={() => {
            setPhotoExpanded(false)
            onModalChange?.(false)
          }} t={t} />
      )}
      <div className="flex gap-4">
        {selectMode && !item.resolved && (
          <label
            className="flex flex-shrink-0 cursor-pointer items-start pt-1"
            title={t('scanner.selectItem')}
            // A press here can slide down the list to select a run of scans,
            // so the box column does not scroll the page under the finger.
            style={{ touchAction: 'none' }}
            onPointerDown={event => onSelectDragStart?.(item, event)}
          >
            <input
              type="checkbox"
              checked={selected}
              onChange={event => onToggleSelect?.(item, { range: Boolean(event.nativeEvent?.shiftKey) })}
              aria-label={`${t('scanner.selectItem')} ${item.position + 1}`}
              className="h-4 w-4 cursor-pointer accent-brand-red"
            />
          </label>
        )}
        <PhotoThumb
          url={photo.url}
          status={photo.status}
          source={photo.source}
          originalUrl={photo.originalUrl}
          cutOff={photo.cutOff}
          onZoom={() => {
            if (!photo.url) return
            setPhotoExpanded(true)
            onModalChange?.(true)
          }}
          onSearchPhoto={photo.url ? searchByPhoto : undefined}
          t={t}
        />

        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
                {t('scanner.photoNumber')} {item.position + 1}
              </p>
              {item.recognized?.name && (
                <p className="truncate text-base font-bold text-white">{item.recognized.name}</p>
              )}
              {item.recognized?.number && (
                <p className="text-xs text-text-muted">Nr. {item.recognized.number}</p>
              )}
              {!item.resolved && item.recognized?._agreement?.agrees && (
                // Phase 2: the scanner's first candidate is the printing
                // CollectorVision named too (backend/services/scan_candidates.py).
                <span
                  className="mt-1 mr-1 inline-flex items-center gap-1 rounded-full border border-green/40 bg-green/15 px-2 py-0.5 text-[10px] font-semibold text-green"
                  title={t('scanner.agreesBadgeHint')}
                >
                  <Check size={10} aria-hidden /> {t('scanner.agreesBadge')}
                </span>
              )}
              {!item.resolved && destinationLabel && (
                <span className="mt-1 mr-1 inline-flex max-w-full items-center gap-1 rounded-full border border-border bg-bg-card px-2 py-0.5 text-[10px] text-text-secondary">
                  <span className="truncate">{destinationLabel}</span>
                </span>
              )}
              {item.recognized?._gemini_fallback_used && (
                <span className="mt-1 inline-flex items-center gap-1 rounded-full border border-blue/30 bg-blue-subtle px-2 py-0.5 text-[10px] font-semibold text-blue">
                  <Sparkles size={10} /> {t('scanner.geminiFallbackUsed')}
                </span>
              )}
              {provenance?.length > 0 && (
                <div className="mt-2">
                  <ProvenanceFields provenance={provenance} t={t} />
                </div>
              )}
              {!item.resolved && suggestionSummary && (
                <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-2 py-1.5">
                  <span className="text-[10px] leading-snug text-text-muted">
                    {t('scanner.previouslyRecorded').replace('{values}', suggestionSummary)}
                  </span>
                  {ownedQuantity > 0 && (
                    <span className="rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-text-secondary">
                      {t('scanner.ownedCopies').replace('{count}', String(ownedQuantity))}
                    </span>
                  )}
                  {suggestionDiffers && onUseSuggestion && (
                    <button
                      type="button"
                      onClick={() => onUseSuggestion(item, suggestion)}
                      title={t('scanner.useTheseValuesHint')}
                      className="inline-flex items-center gap-1 rounded-full border border-brand-red/40 bg-brand-red/10 px-2 py-0.5 text-[10px] font-semibold text-brand-red transition-colors hover:bg-brand-red/20"
                    >
                      <Sparkles size={10} aria-hidden /> {t('scanner.useTheseValues')}
                    </button>
                  )}
                </div>
              )}
              {!item.resolved && !suggestionSummary && ownedQuantity > 0 && (
                <span className="mt-2 inline-flex rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold text-text-secondary">
                  {t('scanner.ownedCopies').replace('{count}', String(ownedQuantity))}
                </span>
              )}
            </div>
            <div className="flex flex-shrink-0 items-center gap-1.5">
              {item.resolved && onReopen && (
                <ScanReopenButton
                  result={item.reviewOutcome?.result || (item.confirmedCardId ? 'added' : 'dismissed')}
                  name={item.reviewOutcome?.name || item.recognized?.name || item.recognized?.name_en || `${t('scanner.photoNumber')} ${item.position + 1}`}
                  canReopen={item.can_reopen}
                  onReopen={() => onReopen(item)}
                  disabled={reopening}
                  t={t}
                />
              )}
              {item.resolved && (
                <button type="button" onClick={() => setExpanded(false)}
                  title={t('scanner.hideDetails')} aria-label={t('scanner.hideDetails')}
                  className="btn-ghost px-2 py-1 text-xs text-text-muted hover:text-white">
                  <ChevronUp size={14} />
                </button>
              )}
              {!active && !item.resolved && onHoldBackExtra && (
                <button type="button" onClick={onHoldBackExtra}
                  className="btn-ghost px-2 py-1 text-xs text-text-secondary hover:text-white">
                  {t('scanner.ownedHoldBackExtra')}
                </button>
              )}
              {!active && !item.resolved && (
                <button type="button" onClick={() => onDismiss(item)} disabled={busy}
                  className="btn-ghost border-brand-red/30 px-2 py-1 text-xs text-brand-red hover:bg-brand-red/10 disabled:cursor-default disabled:opacity-60">
                  <Trash2 size={14} /> {t('scanner.dismissScan')}
                </button>
              )}
            </div>
          </div>

          {active && (
            <p className="mt-3 flex items-center gap-2 text-sm text-text-muted">
              <Loader2 size={14} className="animate-spin" />
              {item.status === 'retrying'
                ? formatRetryCountdown(item.next_attempt_at, t, retryNow, item.retry_reason)
                : t('scanner.itemProcessing')}
            </p>
          )}

          {(item.status === 'failed' || noMatches) && (
            <div className="mt-3 space-y-3">
              <p role="alert" className={`rounded-xl border px-3 py-2 text-sm ${
                item.status === 'failed'
                  ? 'border-brand-red/20 bg-brand-red/10 text-brand-red'
                  : 'border-border bg-bg-card text-text-muted'
              }`}>
                {item.error || t(noMatches ? 'scanner.noMatches' : 'scanner.recognitionFailed')}
              </p>
              {customCardHandled ? (
                <p className="flex items-center gap-1.5 text-sm font-semibold text-green">
                  <Check size={14} aria-hidden /> {t('scanner.manualCardHandled')}
                </p>
              ) : !item.resolved && (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    {/* The way forward for a card the catalogue does not have
                        yet: create it from this photo and add the physical
                        card, rather than retrying a recognition that can only
                        fail again. */}
                    {onCustomCard && (
                      <button type="button" onClick={() => onCustomCard(item)} disabled={busy}
                        className="btn-primary justify-center disabled:cursor-default disabled:opacity-60">
                        <Plus size={14} aria-hidden /> {t('scanner.addCardManually')}
                      </button>
                    )}
                    {onFindCard && (noMatches || item.status === 'failed') && (
                      <button type="button" onClick={() => onFindCard(item)} className="btn-secondary justify-center">
                        <Search size={14} aria-hidden /> {t('scanner.findCard')}
                      </button>
                    )}
                    <button type="button" onClick={() => onRetry(item)} disabled={!item.has_image || busy}
                      className="btn-secondary justify-center disabled:cursor-default disabled:opacity-60">
                    {/* Retrying always drops the item out of a composite grid onto
                        its own request — "individually" only describes something
                        actually changing when the item was composited to begin
                        with. An item that was already individual (the reviewer's
                        own choice, or the only option under a single-image-only
                        provider) just gets a plain retry. */}
                      <RefreshCw size={14} /> {item.batch_mode ? t('scanner.retryIndividually') : t('common.retry')}
                    </button>
                  </div>
                  {onCustomCard && (
                    <p className="text-xs leading-relaxed text-text-muted">{t('scanner.addCardManuallyHint')}</p>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>

      {item.status === 'done' && item.matches?.length > 0 && (
        <div className="mt-4">
          <p className="mb-3 text-[10px] font-black uppercase tracking-[0.2em] text-text-muted">
            {t('scanner.bestMatches')} ({item.matches.length})
          </p>
          <CandidateGrid
            matches={item.matches}
            nameEn={item.recognized?.name_en}
            onSelect={item.resolved || busy ? undefined : match => onAdd(item, match)}
            onZoom={(match, matchIndex) => onReview(item, matchIndex)}
            t={t}
          />
          {!item.resolved && onFindCard && (
            <button
              type="button"
              onClick={() => onFindCard(item)}
              className="mt-3 inline-flex items-center gap-1.5 text-xs font-semibold text-text-secondary underline decoration-dotted underline-offset-2 hover:text-white"
            >
              <Search size={13} aria-hidden /> {t('scanner.findCardNotListed')}
            </button>
          )}
        </div>
      )}
    </article>
  )
}
