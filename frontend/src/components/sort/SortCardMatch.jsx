import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQueryClient } from '@tanstack/react-query'
import { Check, Loader2, RefreshCw, Search } from 'lucide-react'

import CardImage from '../CardImage'
import { getApiErrorMessage, retryScanJobItem } from '../../api/client'
import { CardZoomModal, PhotoThumb } from '../ScanReview'
import { SortThumbnail, ZoomableImage } from '../SortArtwork'
import { useScanItemPhoto } from '../../hooks/useScanItemPhoto'
import { sortRecognizedSummary } from '../../utils/sortCards'
import AnsweredSummary from './AnsweredSummary'

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

function candidateImage(match) {
  if (!match) return null
  return match.image_hd
    || match.image
    || (match.id ? `/api/images/card/${encodeURIComponent(match.id)}/small` : null)
}

function matchMeta(match) {
  return [match?.set, match?.number ? `#${match.number}` : null, match?.rarity]
    .filter(Boolean)
    .join(' · ')
}

/**
 * One "Which card is this?" scan, built from the ordinary scan review's
 * comparison: the photo beside the candidate, full-screen linked zoom,
 * candidate switching, and the search/fix path. Once an answer is saved the
 * whole comparison collapses to a compact summary that can be reopened.
 */
export default function SortCardMatch({
  jobId,
  item,
  record = null,
  matches = [],
  choiceCardId = null,
  saving = false,
  onChoose,
  onSkip,
  onFindCard,
  t,
}) {
  const photo = useScanItemPhoto(jobId, item)
  const queryClient = useQueryClient()
  const context = sortRecognizedSummary(item)
  const list = Array.isArray(matches) ? matches : []
  const canRetry = item.status === 'failed' || (item.status === 'done' && list.length === 0)
  const initialIndex = Math.max(
    0,
    list.findIndex(match => String(match.id) === String(choiceCardId)),
  )
  const [activeIndex, setActiveIndex] = useState(initialIndex)
  const [reopened, setReopened] = useState(false)
  const [zoomOpen, setZoomOpen] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [retryError, setRetryError] = useState('')

  useEffect(() => {
    if (!choiceCardId) return
    const index = list.findIndex(match => String(match.id) === String(choiceCardId))
    if (index >= 0) setActiveIndex(index)
    // Only follow a changed saved answer; previewing another candidate while
    // editing must not be pulled back to the old one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [choiceCardId])

  const safeIndex = Math.min(Math.max(activeIndex, 0), Math.max(list.length - 1, 0))
  const currentMatch = list[safeIndex] || list[0] || null
  const currentImage = candidateImage(currentMatch)
  const zoomMatches = list.map(match => ({
    ...match,
    image: candidateImage(match),
  }))
  const zoomCard = currentMatch
    ? { ...currentMatch, image: currentImage }
    : null
  const answered = Boolean(choiceCardId)

  async function choose(match) {
    if (!match || saving) return
    const updated = await onChoose?.(match)
    if (updated) {
      setReopened(false)
      setZoomOpen(false)
    }
  }

  async function retryPhoto() {
    if (!canRetry || retrying || saving) return
    setRetrying(true)
    setRetryError('')
    try {
      await retryScanJobItem(jobId, item.id)
      await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
    } catch (error) {
      setRetryError(getApiErrorMessage(error, t('scanner.actionFailed')))
    } finally {
      setRetrying(false)
    }
  }

  if (answered && !reopened) {
    const chosenMatch = list.find(match => String(match.id) === String(choiceCardId))
    const chosenName = chosenMatch?.name || record?.name || t('sortCards.guide.newCard')
    const number = Number(item.position ?? 0) + 1
    return (
      <div data-sort-match={item.id} data-sort-match-answered="true">
        <AnsweredSummary
          thumbnail={(
            <SortThumbnail
              jobId={jobId}
              item={item}
              record={
                chosenMatch
                  ? {
                    ...record,
                    card_id: chosenMatch.id,
                    name: chosenName,
                    images_small: chosenMatch.image || chosenMatch.images_small || record?.images_small,
                    images_large: chosenMatch.image_hd || chosenMatch.image || chosenMatch.images_large || record?.images_large,
                  }
                  : record
              }
            />
          )}
          title={chosenName}
          subtitle={fill(t('sortCards.guide.photoNumber'), { number })}
          detail={matchMeta(chosenMatch)}
          onOpen={() => setReopened(true)}
          openLabel={fill(t('sortCards.guide.changeChosenCard'), { name: chosenName })}
        />
      </div>
    )
  }

  return (
    <article
      data-sort-match={item.id}
      data-sort-match-answered={answered ? 'true' : 'false'}
      className="space-y-3 rounded-2xl border border-border bg-bg-card p-3"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="text-xs font-bold uppercase tracking-[0.12em] text-text-muted">
            {fill(t('sortCards.guide.photoNumber'), { number: Number(item.position ?? 0) + 1 })}
          </p>
          {context.name ? (
            <p className="truncate text-sm font-semibold text-text-primary">
              {context.name}
            </p>
          ) : null}
          {context.meta ? (
            <p className="truncate text-[11px] text-text-muted">{context.meta}</p>
          ) : null}
        </div>
        {answered ? (
          <button
            type="button"
            disabled={saving}
            onClick={() => setReopened(false)}
            className="btn-ghost min-h-11 px-2 text-xs disabled:opacity-50"
          >
            {t('sortCards.guide.collapse')}
          </button>
        ) : null}
      </div>

      <div className={list.length === 0
        ? 'flex justify-center'
        : 'grid grid-cols-2 items-start gap-3'}
      >
        <figure className={list.length === 0
          ? 'flex w-full max-w-[190px] min-w-0 flex-col items-center'
          : 'flex min-w-0 flex-col items-center'}
        >
          <PhotoThumb
            url={photo.url}
            status={photo.status}
            source={photo.source}
            originalUrl={photo.originalUrl}
            cutOff={photo.cutOff}
            onZoom={() => setZoomOpen(true)}
            t={t}
            className="w-full"
          />
          <figcaption className="mt-1 text-center text-[11px] font-semibold text-text-muted">
            {t('scanner.yourPhoto')}
          </figcaption>
        </figure>
        {currentMatch ? (
          <figure className="flex min-w-0 flex-col items-center">
            <button
              type="button"
              onClick={() => setZoomOpen(true)}
              aria-label={fill(t('sortCards.guide.zoomMatch'), {
                name: currentMatch?.name || t('sortCards.guide.newCard'),
              })}
              title={fill(t('sortCards.guide.zoomMatch'), {
                name: currentMatch?.name || t('sortCards.guide.newCard'),
              })}
              className="relative block aspect-[2.5/3.5] w-full overflow-hidden rounded-xl border border-white/10 bg-bg-primary/50 text-left transition-colors hover:border-brand-red/40 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-brand-red"
            >
              {currentImage ? (
                <CardImage
                  src={currentImage}
                  alt={currentMatch?.name || ''}
                  className="h-full w-full object-contain"
                  compactError
                />
              ) : (
                <span className="flex h-full w-full flex-col items-center justify-center gap-2 p-2 text-center text-[10px] text-text-muted">
                  {t('scanner.noCatalogueImage')}
                </span>
              )}
            </button>
            <figcaption className="mt-1 w-full text-center">
              <b className="block truncate text-[11px] font-bold text-text-primary">
                {currentMatch?.name || currentMatch?.tcg_card_id}
              </b>
              <span className="block truncate text-[10px] text-text-muted">
                {matchMeta(currentMatch)}
              </span>
            </figcaption>
          </figure>
        ) : null}
      </div>

      {list.length === 0 ? (
        <p className="text-xs text-text-secondary" data-no-candidates="true">
          {t('sortCards.guide.noCandidates')}
        </p>
      ) : (
        <>
          <div className="space-y-1.5">
            <p className="text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
              {fill(t('sortCards.guide.otherMatches'), { count: list.length })}
            </p>
            <div
              role="group"
              aria-label={t('sortCards.guide.otherMatchesLabel')}
              className="grid grid-cols-1 gap-1.5 min-[390px]:grid-cols-2"
            >
              {list.map((match, index) => {
                const selected = index === safeIndex
                const name = match.name || match.tcg_card_id || t('sortCards.guide.newCard')
                return (
                  <div
                    key={`${match.id || index}-${match.lang || match._lang || 'en'}`}
                    className={`flex min-w-0 items-center gap-1.5 rounded-xl border p-1.5 ${
                      selected
                        ? 'border-brand-red/60 bg-brand-red/10'
                        : 'border-border bg-bg-elevated'
                    }`}
                  >
                    <ZoomableImage
                      src={candidateImage(match)}
                      alt={name}
                      zoomLabel={t('card.zoomImage')}
                      className="block h-12 w-9 flex-shrink-0 overflow-hidden rounded-md border border-white/10 bg-bg-surface"
                      imgClassName="h-full w-full object-cover"
                    />
                    <button
                      type="button"
                      onClick={() => setActiveIndex(index)}
                      aria-pressed={selected}
                      className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-semibold text-text-primary">
                          {name}
                        </span>
                        <span className="block truncate text-[10px] text-text-secondary">
                          {matchMeta(match)}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void choose(match)}
                      aria-label={fill(t('sortCards.guide.useCardNamed'), { name })}
                      title={fill(t('sortCards.guide.useCardNamed'), { name })}
                      className="inline-flex min-h-11 flex-shrink-0 items-center gap-1 rounded-lg border border-border bg-bg-card px-2 text-[11px] font-semibold text-text-secondary transition-colors hover:border-text-muted disabled:opacity-50"
                    >
                      <Check size={13} aria-hidden="true" />
                      <span>{t('sortCards.guide.use')}</span>
                    </button>
                  </div>
                )
              })}
            </div>
          </div>

          <button
            type="button"
            disabled={saving || !currentMatch}
            onClick={() => void choose(currentMatch)}
            className="btn-primary min-h-11 w-full justify-center text-sm disabled:opacity-50"
          >
            {saving ? <Loader2 size={14} className="animate-spin" aria-hidden="true" /> : null}
            {t('sortCards.guide.useThisCard')}
          </button>
        </>
      )}

      <div className="flex flex-wrap gap-2">
        {canRetry ? (
          <button
            type="button"
            disabled={saving || retrying || !item.has_image}
            onClick={() => void retryPhoto()}
            className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-50"
          >
            {retrying
              ? <Loader2 size={13} className="animate-spin" aria-hidden="true" />
              : <RefreshCw size={13} aria-hidden="true" />}
            {item.batch_mode ? t('scanner.retryIndividually') : t('common.retry')}
          </button>
        ) : null}
        {onFindCard ? (
          <button
            type="button"
            disabled={saving}
            onClick={() => onFindCard(item)}
            className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-50"
          >
            <Search size={13} aria-hidden="true" />
            {t('scanner.findCardNotListed')}
          </button>
        ) : null}
        <Link
          to={`/scans/${jobId}`}
          className="btn-secondary min-h-11 flex-1 justify-center text-xs"
        >
          {t('sortCards.guide.openReview')}
        </Link>
        <button
          type="button"
          disabled={saving}
          onClick={() => void onSkip?.()}
          className="btn-ghost min-h-11 flex-1 justify-center text-xs disabled:opacity-50"
        >
          {saving ? t('sortCards.guide.skipping') : t('sortCards.guide.skipPhoto')}
        </button>
      </div>

      {retryError ? (
        <p role="alert" className="text-xs text-brand-red">{retryError}</p>
      ) : null}

      {zoomOpen ? (
        <CardZoomModal
          card={zoomCard}
          photoUrl={photo.url}
          photoSource={photo.source}
          photoStatus={photo.status}
          photoCutOff={photo.cutOff}
          photoOriginalUrl={photo.originalUrl}
          photoOriginalStatus={photo.originalStatus}
          onLoadOriginal={photo.loadOriginal}
          photoFullUrl={photo.fullUrl}
          photoFullStatus={photo.fullStatus}
          onLoadFull={photo.loadFull}
          jobId={jobId}
          itemId={item.id}
          itemPosition={item.position}
          nameEn={item.recognized?.name_en}
          matches={zoomMatches}
          index={safeIndex}
          onIndex={setActiveIndex}
          onAccept={match => { if (match) void choose(match) }}
          onClose={() => setZoomOpen(false)}
          busy={saving}
          t={t}
        />
      ) : null}
    </article>
  )
}
