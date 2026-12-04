import { useEffect, useRef, useState } from 'react'
import { RotateCw, Trash2, X } from 'lucide-react'
import {
  containedRotatedBox,
  normalizeRotation,
  previewRotationDegrees,
} from '../utils/captureTray'
import { OWNED_VIOLET } from '../utils/ownedCue'
import { SET_ASIDE_TEAL } from '../utils/setAside'

// The capture's contained photo, previewed with CSS rotation. At 90°/270° the
// contained box is swapped before rotating so no corner is clipped; the layout
// box is sized to the rotated bounding box rather than relying on overflow.
//
// A CollectorVision crop is already upright, so it is never rotated again, and
// its dimensions are not the phone capture's: the square fallback frame holds
// it without pretending to know its aspect. `viewingUpload` swaps back to the
// staged phone capture (with its rotation and sizing) for comparison.
export function RotatedCardPreview({ item, maxHeight = '46vh', viewingUpload = false }) {
  const frameRef = useRef(null)
  const [frame, setFrame] = useState({ width: 0, height: 0 })
  const previewUrl = viewingUpload && item.uploadPreviewUrl
    ? item.uploadPreviewUrl
    : item.previewUrl
  const previewSource = viewingUpload ? 'phone' : item.previewSource
  const degrees = previewRotationDegrees({
    rotationCW: item.rotationCW,
    previewSource,
  })

  useEffect(() => {
    const node = frameRef.current
    if (!node) return undefined
    if (typeof ResizeObserver === 'undefined') {
      setFrame({ width: node.clientWidth, height: node.clientHeight })
      return undefined
    }
    const observer = new ResizeObserver(entries => {
      const box = entries[0]?.contentRect
      if (box) setFrame({ width: box.width, height: box.height })
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const geometry = previewSource === 'cv'
    ? null
    : item.width && item.height
      ? containedRotatedBox({
        width: item.width,
        height: item.height,
        rotationCW: degrees,
        maxWidth: frame.width,
        maxHeight: frame.height,
      })
      : null

  const imageStyle = geometry
    ? {
      position: 'absolute',
      left: '50%',
      top: '50%',
      width: `${geometry.imageWidth}px`,
      height: `${geometry.imageHeight}px`,
      transform: `translate(-50%, -50%) rotate(${degrees}deg)`,
    }
    : {
      width: '100%',
      height: '100%',
      objectFit: 'contain',
      transform: degrees ? `rotate(${degrees}deg)` : undefined,
    }

  return (
    <div
      ref={frameRef}
      className="relative flex w-full items-center justify-center overflow-hidden rounded border border-border bg-black"
      style={{ height: maxHeight, maxHeight: '440px', minHeight: '200px' }}
    >
      {geometry ? (
        <div
          className="relative shrink-0"
          style={{ width: `${geometry.width}px`, height: `${geometry.height}px` }}
        >
          <img
            src={previewUrl}
            alt={`Capture ${item.sequence}`}
            draggable={false}
            className="max-w-none object-contain"
            style={imageStyle}
          />
        </div>
      ) : (
        // Unknown phone dimensions, or a rectified crop whose aspect is not the
        // phone capture's: a square frame contains either without a false aspect.
        <div
          className="relative shrink-0"
          style={{ width: 'min(100%, 46vh)', height: 'min(100%, 46vh)' }}
        >
          <img
            src={previewUrl}
            alt={`Capture ${item.sequence}`}
            draggable={false}
            className="block"
            style={imageStyle}
          />
        </div>
      )}
    </div>
  )
}

const FOCUSABLE = 'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'

// Why the tray thumbnail carries a dot: one line per alert, in the dot's own
// colour, and the card the alert was worked out for. A capture named as the
// wrong card shows it here, so a surprising alert can be checked at a glance.
export function TrayItemAlerts({ item, labels = {} }) {
  const owned = item?.owned ?? null
  const setAside = item?.setAside ?? null
  if (!owned && !setAside) return null
  const card = owned?.card || setAside?.card || null
  return (
    <div className="tray-item-alerts mt-2 rounded border border-border bg-bg-elevated/60 p-2 text-xs">
      <ul className="space-y-1.5">
        {setAside ? (
          <li className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full"
              style={{ backgroundColor: SET_ASIDE_TEAL }}
            />
            <span className="text-text-primary">
              <span className="font-semibold">{labels.setAside || 'Set aside'}</span>
              {setAside.text ? <span className="text-text-secondary">{` · ${setAside.text}`}</span> : null}
            </span>
          </li>
        ) : null}
        {owned ? (
          <li className="flex items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-0.5 h-2.5 w-2.5 shrink-0 rounded-full"
              style={owned.level === 'exact'
                ? { backgroundColor: OWNED_VIOLET }
                : { boxShadow: `inset 0 0 0 2px ${OWNED_VIOLET}` }}
            />
            <span className="font-semibold text-text-primary">{owned.text || labels.owned || 'Already own'}</span>
          </li>
        ) : null}
      </ul>
      {card ? (
        <p className="mt-1.5 text-[11px] text-text-muted">
          {(labels.matchedAs || 'Matched as {card}').replace('{card}', card)}
        </p>
      ) : null}
    </div>
  )
}

export default function TrayItemSheet({
  item,
  alertLabels = {},
  sessionRotation = null,
  onClose,
  onRotate,
  onUseRotation,
  onRemove,
}) {
  const panelRef = useRef(null)
  const closeRef = useRef(null)
  const restoreRef = useRef(null)
  const [showUpload, setShowUpload] = useState(false)
  const closeHandlerRef = useRef(onClose)
  closeHandlerRef.current = onClose

  useEffect(() => {
    const active = typeof document !== 'undefined' ? document.activeElement : null
    restoreRef.current = active instanceof HTMLElement ? active : null
    closeRef.current?.focus()

    const onKeyDown = event => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        closeHandlerRef.current?.()
        return
      }
      if (event.key !== 'Tab') return
      const panel = panelRef.current
      if (!panel) return
      const focusable = Array.from(panel.querySelectorAll(FOCUSABLE))
      if (focusable.length === 0) return
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      // Only return focus to the card that opened the sheet if it still exists.
      // A card removed from the sheet must not pull focus to a stale node.
      const target = restoreRef.current
      if (target?.isConnected) target.focus()
    }
  }, [])

  const rotation = normalizeRotation(item.rotationCW)
  const rotationLabel = rotation == null ? 'As photographed' : `${rotation}°`
  const newCardsRotation = normalizeRotation(sessionRotation)
  // Only the rectified preview has a phone upload worth comparing against.
  const viewingUpload = Boolean(
    showUpload && item.previewSource === 'cv' && item.uploadPreviewUrl,
  )

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/75 p-3 sm:items-center"
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="tray-item-sheet-title"
        className="w-full max-w-md rounded-lg border border-border bg-bg-card p-3 shadow-2xl max-h-[92vh] overflow-y-auto"
      >
        <div className="flex items-center gap-2">
          <h2
            id="tray-item-sheet-title"
            className="mr-auto text-sm font-semibold text-text-primary"
          >
            Capture #{item.sequence}
          </h2>
          <span className="text-[11px] text-text-secondary">{rotationLabel}</span>
          <button
            ref={closeRef}
            type="button"
            className="btn-ghost-sm h-9 w-9 shrink-0 p-0"
            aria-label="Close capture"
            onClick={onClose}
          >
            <X size={16} aria-hidden />
          </button>
        </div>

        <div className="mt-2">
          <RotatedCardPreview item={item} viewingUpload={viewingUpload} />
        </div>

        <TrayItemAlerts item={item} labels={alertLabels} />

        {item.previewSource === 'cv' ? (
          <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-text-muted">
            <span>
              {viewingUpload
                ? 'Showing the full photo that is uploaded.'
                : 'Straightened preview. The uploaded image is the full photo.'}
            </span>
            {item.uploadPreviewUrl ? (
              <button
                type="button"
                className="underline decoration-dotted underline-offset-2 text-text-primary"
                onClick={() => setShowUpload(value => !value)}
              >
                {viewingUpload ? 'Show crop' : 'Show upload'}
              </button>
            ) : null}
          </div>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn-ghost-sm min-h-11 gap-1.5"
            onClick={onRotate}
            aria-label="Rotate 90 degrees clockwise"
          >
            <RotateCw size={16} aria-hidden />
            90°
          </button>
          <button
            type="button"
            className="btn-ghost-sm min-h-11 gap-1.5"
            onClick={onUseRotation}
          >
            Use this rotation for the next cards
          </button>
          <button
            type="button"
            className="btn-ghost-sm ml-auto min-h-11 gap-1.5 text-brand-red"
            onClick={onRemove}
          >
            <Trash2 size={16} aria-hidden />
            Remove
          </button>
        </div>

        <p className="mt-2 text-[11px] text-text-muted">
          {newCardsRotation == null
            ? 'New cards: as photographed'
            : `New cards: ${newCardsRotation}°`}
        </p>
      </div>
    </div>
  )
}
