import { useState } from 'react'
import { Camera } from 'lucide-react'

import { useCollectionPhotoUrl } from './CollectionCardImage'
import { useCardImageSource } from './useCardImageSource'
import ImageZoomOverlay from './ImageZoomOverlay'
import { useScanItemPhoto } from '../hooks/useScanItemPhoto'
import { resolveCardImageUrl } from '../utils/imageUrl'

const CARD_BACK = '/cardback.jpg'

function cardIdentity(card) {
  if (!card) return null
  return {
    card_id: card.card_id || (typeof card.id === 'string' ? card.id : null),
    images_small: card.images_small || card.images?.small || null,
    images_large: card.images_large || card.images?.large || null,
  }
}

export function useCatalogueArt(card, size) {
  const identity = cardIdentity(card)
  const url = identity?.card_id ? resolveCardImageUrl(identity, size) : null
  const { src, failed } = useCardImageSource(url, Boolean(url))
  return {
    url,
    src: src || (failed ? CARD_BACK : null),
    loading: Boolean(url) && !src && !failed,
    failed,
  }
}

export function useNewCardArtSource(jobId, item, record, size = 'large') {
  const photo = useScanItemPhoto(jobId, item)
  const catalogue = useCatalogueArt(record, size)
  const photoLoading = Boolean(item?.has_image) && photo.status === 'loading'
  const photoReady = photo.status === 'ready' && photo.url
  const src = photoReady
    ? photo.url
    : (photoLoading ? null : (catalogue.src || (!catalogue.loading ? CARD_BACK : null)))
  return {
    src,
    // Zoom loads the full-size crop when the picture is the scan photo; a
    // catalogue fallback defines its own size so it just zooms what is shown.
    fullSrc: photoReady ? (photo.fullUrl || photo.url) : src,
    loadFull: photoReady ? photo.loadFull : null,
    alt: record?.name || '',
    loading: photoLoading || catalogue.loading,
  }
}

export function useCopyArtSource(copy, size = 'large') {
  const ownPhoto = useCollectionPhotoUrl({
    id: copy?.item_id,
    card_id: copy?.card_id,
    has_scan_photo: Boolean(copy?.has_scan_photo),
  }, { eager: true })
  const catalogue = useCatalogueArt(copy, size)
  return {
    src: ownPhoto || catalogue.src || (!catalogue.loading ? CARD_BACK : null),
    alt: copy?.name || '',
    loading: !ownPhoto && catalogue.loading,
    onOwnPhoto: Boolean(ownPhoto),
  }
}

export function ZoomableImage({
  src, alt = '', zoomLabel = 'Zoom', className = '', imgClassName = 'h-full w-full object-contain', children,
}) {
  const [zoom, setZoom] = useState(null)
  if (!src) return children ? <span className={className}>{children}</span> : null
  return (
    <>
      <button
        type="button"
        onClick={event => {
          event.stopPropagation()
          setZoom({ src, alt })
        }}
        aria-label={`${zoomLabel} — ${alt}`}
        className={`${className} cursor-zoom-in`}
      >
        {children || <img src={src} alt={alt} loading="lazy" className={imgClassName} draggable={false} />}
      </button>
      {zoom ? (
        <ImageZoomOverlay src={zoom.src} alt={zoom.alt} onClose={() => setZoom(null)} />
      ) : null}
    </>
  )
}

function ArtFrame({
  src, alt, loading, zoomable = true, zoomLabel = 'Zoom', className = '', onOwnPhoto = false,
  zoomSrc = null, onZoom = null,
}) {
  const [open, setOpen] = useState(false)
  const zoomImageSrc = zoomSrc || src
  const image = src ? (
    <img src={src} alt={alt} className="h-full w-full object-contain" draggable={false} />
  ) : loading ? (
    <span className="unified-card-skeleton absolute inset-0 block" aria-hidden="true" />
  ) : (
    <span className="flex h-full w-full flex-col items-center justify-center gap-1 text-text-muted">
      <Camera size={18} aria-hidden="true" />
    </span>
  )
  const content = (
    <>
      {image}
      {onOwnPhoto ? (
        <span className="absolute bottom-1 right-1 grid h-5 w-5 place-items-center rounded-full border border-white/30 bg-bg/85 text-white shadow-lg backdrop-blur-xs" aria-hidden="true">
          <Camera size={11} />
        </span>
      ) : null}
    </>
  )
  return (
    <>
      {zoomable && src ? (
        <button
          type="button"
          onClick={event => {
            event.stopPropagation()
            onZoom?.()
            setOpen(true)
          }}
          aria-label={`${zoomLabel} — ${alt}`}
          className={`relative block aspect-[2.5/3.5] w-full overflow-hidden rounded-xl border border-white/10 bg-black/40 ${className}`}
        >
          {content}
        </button>
      ) : (
        <span className={`relative block aspect-[2.5/3.5] w-full overflow-hidden rounded-xl border border-white/10 bg-black/40 ${className}`}>
          {content}
        </span>
      )}
      {open && zoomImageSrc ? (
        <ImageZoomOverlay src={zoomImageSrc} alt={alt} onClose={() => setOpen(false)} />
      ) : null}
    </>
  )
}

/** A new scanned card: the scan photo when present, else its catalogue art. */
export function NewCardArtwork({
  jobId, item, record, size = 'large', zoomable = true, zoomLabel = 'Zoom', className = '',
}) {
  const { src, fullSrc, loadFull, alt, loading } = useNewCardArtSource(jobId, item, record, size)
  return (
    <ArtFrame
      src={src}
      alt={alt}
      loading={loading}
      zoomable={zoomable && Boolean(src)}
      zoomLabel={zoomLabel}
      className={className}
      zoomSrc={fullSrc}
      onZoom={loadFull}
    />
  )
}

/** An owned copy: its own photo when the app has one, else catalogue art of its printing. */
export function CopyArtwork({
  copy, size = 'large', zoomable = true, zoomLabel = 'Zoom', className = '',
}) {
  const { src, alt, loading, onOwnPhoto } = useCopyArtSource(copy, size)
  return (
    <ArtFrame
      src={src}
      alt={alt}
      loading={loading}
      zoomable={zoomable && Boolean(src)}
      zoomLabel={zoomLabel}
      className={className}
      onOwnPhoto={onOwnPhoto}
    />
  )
}

/** Catalogue-only artwork for a chosen record or list thumbnail. */
export function CatalogueArtwork({
  record, size = 'small', zoomable = false, zoomLabel = 'Zoom', className = '',
}) {
  const catalogue = useCatalogueArt(record, size)
  const src = catalogue.src || (catalogue.loading ? null : CARD_BACK)
  return (
    <ArtFrame
      src={src}
      alt={record?.name || ''}
      loading={catalogue.loading}
      zoomable={zoomable && Boolean(src)}
      zoomLabel={zoomLabel}
      className={className}
    />
  )
}

/** Small list thumbnail: scan photo for a new card, else catalogue art. */
export function SortThumbnail({
  jobId, item, record, className = '', zoomable = true, zoomLabel = 'Zoom',
}) {
  const catalogue = useCatalogueArt(record, 'small')
  const photo = useScanItemPhoto(jobId, item || null)
  const [open, setOpen] = useState(false)
  const photoLoading = Boolean(item?.has_image) && photo.status === 'loading'
  const photoReady = photo.status === 'ready' && photo.url
  const src = photoReady
    ? photo.url
    : (photoLoading ? null : (catalogue.src || (!catalogue.loading ? CARD_BACK : null)))
  const zoomSrc = photoReady ? (photo.fullUrl || photo.url) : src
  const alt = record?.name || ''
  const frame = `relative flex h-[52px] w-[44px] min-h-11 flex-shrink-0 items-center justify-center overflow-hidden rounded-lg border border-white/10 bg-black/40 ${className}`
  const inner = src ? (
    <img src={src} alt={zoomable ? alt : ''} className="h-full w-[37px] object-contain" draggable={false} />
  ) : photoLoading || catalogue.loading ? (
    <span className="unified-card-skeleton absolute inset-0 block" aria-hidden="true" />
  ) : (
    <Camera size={14} className="text-text-muted" aria-hidden="true" />
  )
  if (!zoomable || !src) return <span className={frame}>{inner}</span>
  return (
    <>
      <button
        type="button"
        onClick={event => {
          event.stopPropagation()
          if (photoReady) photo.loadFull?.()
          setOpen(true)
        }}
        aria-label={`${zoomLabel} — ${alt}`}
        title={`${zoomLabel} — ${alt}`}
        className={`${frame} cursor-zoom-in`}
      >
        {inner}
      </button>
      {open && zoomSrc ? (
        <ImageZoomOverlay src={zoomSrc} alt={alt} onClose={() => setOpen(false)} />
      ) : null}
    </>
  )
}
