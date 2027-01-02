import { useState } from 'react'
import { ChevronDown, ChevronUp, RefreshCw, Search, Trash2, Undo2 } from 'lucide-react'

import { useSettings } from '../../contexts/SettingsContext'
import ScanMissedCardAction from '../ScanMissedCardAction'
import { nextFinishVariant, reviewAnswerLabel, rowDestination } from '../../utils/sortReview'
import { SORT_SECTION_COLORS } from '../../utils/sortSections'
import { ReviewThumbPair } from './SortReviewArtwork'

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

function finishLabel(t, value) {
  return {
    Normal: t('sortCards.start.finishNormal'),
    'Reverse Holo': t('sortCards.start.finishReverse'),
    Holo: t('sortCards.start.finishHolo'),
    'First Edition': t('sortCards.start.finishFirstEdition'),
  }[value] || t('sortCards.start.finishMixed')
}

function destinationColor(destination, bindersById) {
  if (!destination?.binderId) return SORT_SECTION_COLORS.colorless
  const lookup = bindersById instanceof Map
    ? bindersById.get(Number(destination.binderId))
    : bindersById?.[Number(destination.binderId)]
  return lookup?.color || (destination.kind === 'hold'
    ? SORT_SECTION_COLORS.items
    : destination.kind === 'box'
      ? SORT_SECTION_COLORS.colorless
      : SORT_SECTION_COLORS.grass)
}

export default function SortReviewRows({
  jobId,
  view,
  rows = [],
  bindersById = new Map(),
  holdId = null,
  holdName = '',
  boxId = null,
  boxName = '',
  placeFn = null,
  saving = false,
  planFrozen = false,
  onSelectQuestion,
  onFix,
  onRemove,
  onPutBack,
  onFinishVariant,
  onMissedUploaded,
  onRetryItem,
  retryErrors = {},
}) {
  const { t } = useSettings()
  const [expanded, setExpanded] = useState(() => new Set())

  function toggleExpanded(id) {
    setExpanded(previous => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  function destinationFor(row) {
    return rowDestination(row, { bindersById, holdId, holdName, boxId, boxName })
  }

  function metaText(row) {
    const record = row.record || {}
    const parts = [
      record.set_id || record.set || row.chosenMatch?.set_id || row.chosenMatch?.set || '',
      record.number || row.chosenMatch?.number
        ? `#${record.number || row.chosenMatch?.number}`
        : '',
      (record.variant || row.chosenMatch?.variant || row.item?.captureDefaults?.variant)
        ? finishLabel(t, record.variant || row.chosenMatch?.variant || row.item?.captureDefaults?.variant)
        : '',
    ].filter(Boolean)
    return parts.join(' · ')
  }

  return (
    <div className="space-y-1.5">
      {rows.map(row => {
        const id = String(row.id)
        const open = expanded.has(Number(row.id))
        const destination = destinationFor(row)
        const primary = row.primaryQuestion
        const answer = primary
          ? reviewAnswerLabel(t, primary, { bindersById })
          : ''
        const meta = metaText(row)
        const record = row.record || {}
        const currentVariant = record.variant
          || row.chosenMatch?.variant
          || row.item?.captureDefaults?.variant
          || 'Normal'
        const destinationText = placeFn ? placeFn(row) : destination.name
        const questionSummary = primary
          ? (primary.answered
            ? answer
            : primary.skipped
              ? t('sortCards.review.answerSkipped')
              : t('sortCards.review.notAnswered'))
          : ''
        const canAct = !saving
        const canRefile = !planFrozen && !saving
        const canRetry = (row.item?.status === 'failed'
          || (row.item?.status === 'done' && (row.matches || []).length === 0))
          && row.item?.has_image !== false
        const retryError = retryErrors[id] || ''
        return (
          <article
            key={id}
            data-review-row={id}
            data-review-row-question={primary ? 'true' : 'false'}
            data-review-row-skipped={row.skipped ? 'true' : 'false'}
            data-review-row-dismissed={row.dismissed ? 'true' : 'false'}
            data-review-row-live={row.live ? 'true' : 'false'}
            className={`rounded-xl border border-border bg-bg-card transition-colors ${
              row.dismissed ? 'opacity-60' : ''
            }`}
          >
            <div className="flex min-h-14 items-center gap-2 p-2">
              <span className="w-7 flex-shrink-0 text-right text-[11px] text-text-muted" aria-hidden="true">
                #{row.photoNumber}
              </span>
              <ReviewThumbPair
                jobId={jobId}
                item={row.item}
                record={row.record || row.chosenMatch}
                found={Boolean(row.record || row.chosenMatch) && !row.dismissed}
              />
              {row.dismissed ? (
                <span className="min-w-0 flex-1 space-y-0.5">
                  <span className="block break-words text-sm font-semibold text-text-muted">
                    {t('sortCards.guide.scanCheckRemoved')}
                  </span>
                  <span className="block break-words text-[11px] text-text-secondary">
                    {[row.name, row.context?.name, row.context?.meta].filter(Boolean).join(' · ')}
                  </span>
                </span>
              ) : primary ? (
                <button
                  type="button"
                  data-review-change-answer={primary.key}
                  disabled={saving}
                  onClick={() => onSelectQuestion?.(primary)}
                  className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left disabled:opacity-50"
                >
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="block break-words text-sm font-semibold text-text-primary">
                        {row.name || t('sortCards.guide.newCard')}
                      </span>
                      {row.wanted ? (
                        <span data-review-wanted="true" className="rounded-full border border-yellow/50 bg-yellow/15 px-1.5 py-0.5 text-[10px] font-bold text-yellow">
                          {t('sortCards.review.wanted')}
                        </span>
                      ) : null}
                    </span>
                    <span className="block break-words text-[11px] text-text-secondary">
                      {questionSummary}
                    </span>
                    {row.wishlisted ? (
                      <span data-review-wishlisted="true" className="block text-[11px] text-text-muted">
                        {t('sortCards.review.wishlistNote')}
                      </span>
                    ) : null}
                  </span>
                  <span className="flex-shrink-0 text-xs font-semibold text-brand-red">
                    {t('sortCards.review.change')}
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  data-review-row-open={id}
                  onClick={() => toggleExpanded(Number(row.id))}
                  aria-expanded={open}
                  className="flex min-h-11 min-w-0 flex-1 flex-col justify-center text-left"
                >
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="block break-words text-sm font-semibold text-text-primary">
                      {row.name || t('sortCards.guide.newCard')}
                    </span>
                    {row.wanted ? (
                      <span data-review-wanted="true" className="rounded-full border border-yellow/50 bg-yellow/15 px-1.5 py-0.5 text-[10px] font-bold text-yellow">
                        {t('sortCards.review.wanted')}
                      </span>
                    ) : null}
                  </span>
                  <span className="block break-words text-[11px] text-text-secondary">
                    {row.skipped
                      ? t('sortCards.review.answerSkipped')
                      : (meta || row.context?.meta || '')}
                  </span>
                  {row.wishlisted ? (
                    <span data-review-wishlisted="true" className="block text-[11px] text-text-muted">
                      {t('sortCards.review.wishlistNote')}
                    </span>
                  ) : null}
                </button>
              )}
              {!row.dismissed && destination.kind !== 'removed' && destination.name ? (
                <span
                  data-review-destination={destination.key}
                  className="grid h-6 w-6 flex-shrink-0 place-items-center rounded-md text-[11px] font-bold text-white"
                  style={{ background: destinationColor(destination, bindersById) }}
                  title={destination.name}
                  aria-label={destination.name}
                >
                  {destination.name.slice(0, 1).toUpperCase()}
                </span>
              ) : null}
              {!row.dismissed ? (
                <button
                  type="button"
                  data-review-row-actions={id}
                  aria-label={fill(t('sortCards.review.rowActions'), {
                    name: row.name || t('sortCards.guide.newCard'),
                  })}
                  aria-expanded={open}
                  onClick={() => toggleExpanded(Number(row.id))}
                  className="btn-ghost min-h-11 flex-shrink-0 px-1.5 text-text-secondary"
                >
                  {open ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
                </button>
              ) : null}
            </div>

            {row.dismissed ? (
              <div className="flex flex-wrap gap-2 px-2 pb-2">
                <button
                  type="button"
                  data-review-put-back={id}
                  disabled={!canAct}
                  onClick={() => onPutBack?.(row.item)}
                  className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-50"
                >
                  <Undo2 size={13} aria-hidden="true" />
                  {t('sortCards.guide.scanCheckPutBack')}
                </button>
              </div>
            ) : null}

            {open && !row.dismissed ? (
              <div data-review-row-detail={id} className="space-y-2 border-t border-border p-2">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-sm font-semibold text-text-primary">
                      {row.name || t('sortCards.guide.newCard')}
                    </p>
                    <p className="break-words text-[11px] text-text-muted">
                      #{row.photoNumber}
                      {meta ? ` · ${meta}` : ''}
                      {record.condition || row.item?.captureDefaults?.condition
                        ? ` · ${record.condition || row.item?.captureDefaults?.condition}`
                        : ''}
                    </p>
                    {destinationText ? (
                      <p className="break-words text-xs text-text-secondary">
                        → {destinationText}
                      </p>
                    ) : null}
                    {record.box_reason === 'blocked' ? (
                      <p className="text-[11px] text-text-muted">
                        {t('sortCards.guide.blockedNote')}
                      </p>
                    ) : null}
                    {row.wanted ? (
                      <p data-review-wanted-detail="true" className="text-xs font-semibold text-yellow">
                        {t('sortCards.review.wantedDetail')}
                      </p>
                    ) : null}
                    {row.wishlisted ? (
                      <p data-review-wishlisted-detail="true" className="text-[11px] text-text-muted">
                        {t('sortCards.review.wishlistNote')}
                      </p>
                    ) : null}
                    {row.skipped ? (
                      <p className="text-[11px] font-semibold text-yellow">
                        {t('sortCards.review.keptAside')}
                      </p>
                    ) : null}
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  {canRetry ? (
                    <button
                      type="button"
                      data-review-retry={id}
                      disabled={!canRefile}
                      onClick={() => onRetryItem?.(row.item)}
                      className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
                    >
                      <RefreshCw size={12} aria-hidden="true" />
                      {row.item?.status === 'failed'
                        ? t('common.retry')
                        : t('sortCards.review.rescan')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    data-review-fix={id}
                    disabled={!canRefile}
                    onClick={() => onFix?.(row.item)}
                    className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
                  >
                    <Search size={12} aria-hidden="true" />
                    {t('sortCards.guide.fixCard')}
                  </button>
                  <button
                    type="button"
                    data-review-finish={id}
                    disabled={!canAct}
                    onClick={() => onFinishVariant?.(row.item, nextFinishVariant(currentVariant))}
                    className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
                  >
                    {fill(t('sortCards.review.finishCycle'), {
                      finish: finishLabel(t, currentVariant),
                    })}
                  </button>
                  <button
                    type="button"
                    data-review-remove={id}
                    disabled={!canRefile}
                    onClick={() => onRemove?.(row.item)}
                    className="btn-secondary min-h-11 px-3 text-xs text-brand-red disabled:opacity-50"
                  >
                    <Trash2 size={12} aria-hidden="true" />
                    {t('sortCards.guide.scanCheckRemove')}
                  </button>
                  <ScanMissedCardAction
                    jobId={jobId}
                    disabled={!canRefile}
                    onUploaded={onMissedUploaded}
                    className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
                    label={t('sortCards.review.missedCardHere')}
                  />
                </div>
                {retryError ? (
                  <p role="alert" data-review-retry-error="true" className="text-xs text-brand-red">
                    {retryError}
                  </p>
                ) : null}
              </div>
            ) : null}
          </article>
        )
      })}
    </div>
  )
}
