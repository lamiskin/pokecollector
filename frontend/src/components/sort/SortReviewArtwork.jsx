import { useState } from 'react'
import { Camera } from 'lucide-react'

import { useScanItemPhoto } from '../../hooks/useScanItemPhoto'
import { useCatalogueArt } from '../SortArtwork'
import ImageZoomOverlay from '../ImageZoomOverlay'
import { useSettings } from '../../contexts/SettingsContext'

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

function PhotoFrame({ photo, className }) {
  if (photo.status === 'ready' && photo.url) {
    return <img src={photo.url} alt="" className="h-full w-full object-contain" draggable={false} />
  }
  if (photo.status === 'loading') {
    return <span className="unified-card-skeleton block h-full w-full" aria-hidden="true" />
  }
  return <Camera size={16} className="text-text-muted" aria-hidden="true" />
}

/**
 * The review pair: the scan photo beside the card found for it, each opening
 * the full-screen zoom viewer.
 */
export function ReviewPhotoPair({ jobId, item, record = null, name = '', found = true }) {
  const { t } = useSettings()
  const photo = useScanItemPhoto(jobId, item || null)
  const catalogue = useCatalogueArt(record, 'large')
  const [zoom, setZoom] = useState(null)
  const photoReady = photo.status === 'ready' && Boolean(photo.url)
  const cardSrc = record ? (catalogue.src || (catalogue.loading ? null : null)) : null
  const label = name || record?.name || t('sortCards.guide.newCard')
  const photoLabel = fill(t('sortCards.review.zoomPhoto'), { name: label })
  const cardLabel = fill(t('sortCards.review.zoomCard'), { name: label })

  function openPhoto() {
    if (!photoReady) return
    photo.loadFull?.()
    setZoom({ kind: 'photo', src: photo.fullUrl || photo.url, alt: label })
  }

  function openCard() {
    if (!cardSrc) return
    setZoom({ kind: 'card', src: catalogue.url || cardSrc, alt: label })
  }

  return (
    <>
      <div className="grid grid-cols-2 items-start gap-3">
        <button
          type="button"
          data-review-photo="true"
          disabled={!photoReady}
          onClick={openPhoto}
          aria-label={photoLabel}
          title={photoLabel}
          className="flex min-w-0 flex-col items-center gap-1 rounded-xl border border-border bg-bg-primary/50 p-2 disabled:cursor-default"
        >
          <span className="flex aspect-[2.5/3.5] w-full items-center justify-center overflow-hidden rounded-lg border border-white/10 bg-black/40">
            <PhotoFrame photo={photo} />
          </span>
          <span className="text-[11px] text-text-muted">
            {t('sortCards.review.yourPhoto')} ⤢
          </span>
        </button>
        <button
          type="button"
          data-review-card="true"
          disabled={!cardSrc}
          onClick={openCard}
          aria-label={found && cardSrc ? cardLabel : t('sortCards.review.nothingFound')}
          title={found && cardSrc ? cardLabel : t('sortCards.review.nothingFound')}
          className="flex min-w-0 flex-col items-center gap-1 rounded-xl border border-border bg-bg-primary/50 p-2 disabled:cursor-default"
        >
          <span className="flex aspect-[2.5/3.5] w-full items-center justify-center overflow-hidden rounded-lg border border-white/10 bg-black/40">
            {cardSrc ? (
              <img src={cardSrc} alt={label} className="h-full w-full object-contain" draggable={false} />
            ) : catalogue.loading ? (
              <span className="unified-card-skeleton block h-full w-full" aria-hidden="true" />
            ) : (
              <span className="grid h-full w-full place-items-center text-2xl font-black text-text-muted" aria-hidden="true">?</span>
            )}
          </span>
          <span className="text-[11px] text-text-muted">
            {found && cardSrc ? `${t('sortCards.review.cardFound')} ⤢` : t('sortCards.review.nothingFound')}
          </span>
        </button>
      </div>
      {zoom ? (
        <ImageZoomOverlay
          src={zoom.src}
          alt={zoom.alt}
          onClose={() => setZoom(null)}
        />
      ) : null}
    </>
  )
}

/** Compact scan-photo and found-card thumbnails for a review row. */
export function ReviewThumbPair({ jobId, item, record = null, found = true }) {
  const { t } = useSettings()
  const photo = useScanItemPhoto(jobId, item || null)
  const catalogue = useCatalogueArt(record, 'small')
  const [zoom, setZoom] = useState(null)
  const photoReady = photo.status === 'ready' && Boolean(photo.url)
  const cardSrc = found ? (catalogue.src || null) : null
  const label = record?.name || ''
  const frame = 'flex h-[44px] w-[32px] flex-shrink-0 items-center justify-center overflow-hidden rounded-md border border-white/10 bg-black/40'
  return (
    <>
      <span className="flex flex-shrink-0 items-center gap-1">
        <button
          type="button"
          aria-label={photoReady
            ? fill(t('sortCards.review.zoomPhoto'), { name: label || t('sortCards.guide.newCard') })
            : t('sortCards.review.photoUnavailable')}
          disabled={!photoReady}
          onClick={event => {
            event.stopPropagation()
            photo.loadFull?.()
            setZoom({ src: photo.fullUrl || photo.url, alt: label })
          }}
          className={`${frame} ${photoReady ? 'cursor-zoom-in' : ''}`}
        >
          <PhotoFrame photo={photo} />
        </button>
        {cardSrc ? (
          <button
            type="button"
            aria-label={fill(t('sortCards.review.zoomCard'), { name: label || t('sortCards.guide.newCard') })}
            onClick={event => {
              event.stopPropagation()
              setZoom({ src: catalogue.url || cardSrc, alt: label })
            }}
            className={`${frame} cursor-zoom-in`}
          >
            <img src={cardSrc} alt="" className="h-full w-full object-contain" draggable={false} />
          </button>
        ) : null}
      </span>
      {zoom ? (
        <ImageZoomOverlay src={zoom.src} alt={zoom.alt} onClose={() => setZoom(null)} />
      ) : null}
    </>
  )
}

/** Small catalogue artwork for a question option (duplicate copies). */
export function ReviewOptionArt({ record, name = '' }) {
  const catalogue = useCatalogueArt(record, 'small')
  const src = catalogue.src || null
  if (!src) return null
  return (
    <img
      src={src}
      alt={name || record?.name || ''}
      className="mx-auto h-24 w-[68px] object-contain"
      draggable={false}
    />
  )
}
