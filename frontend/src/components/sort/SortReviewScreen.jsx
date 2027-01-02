import { useSettings } from '../../contexts/SettingsContext'
import FindCardDialog from '../FindCardDialog'
import ScanMissedCardAction from '../ScanMissedCardAction'
import SortReviewCarousel from './SortReviewCarousel'
import SortReviewRows from './SortReviewRows'
import {
  hasReviewSuggestions,
  questionUnanswered,
  reviewDestinationSummary,
  reviewLiveCount,
  reviewQuestionStats,
  reviewQuestions,
  reviewRows,
} from '../../utils/sortReview'

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

export default function SortReviewScreen({
  jobId,
  view,
  bindersById = new Map(),
  holdId = null,
  holdName = '',
  boxId = null,
  boxName = '',
  saving = false,
  planFrozen = false,
  finding = false,
  filingProgress = null,
  filingError = '',
  selectedQuestionKey = null,
  revisit = false,
  stackCount = '',
  showAllRows = true,
  placeTextFor = null,
  findCardItem = null,
  retryErrors = {},
  onSelectQuestion,
  onSelectKey,
  onAnswer,
  onSkip,
  onAcceptAll,
  onPrevious,
  onNext,
  onJump,
  onDone,
  onFix,
  onRemove,
  onPutBack,
  onFinishVariant,
  onRetryItem,
  onFindCard,
  onFindCardClose,
  onFindCardPicked,
  onMissedUploaded,
  onOpenWhere,
  onStackCountChange,
  onToggleShowAll,
}) {
  const { t } = useSettings()
  const questions = reviewQuestions(view)
  const rows = reviewRows(view)
  const stats = reviewQuestionStats(view)
  const liveCount = reviewLiveCount(view)
  const asking = stats.unanswered > 0 || revisit
  const selectedEntry = questions.find(entry => entry.key === selectedQuestionKey)
    || questions.find(questionUnanswered)
    || questions[0]
    || null
  const index = selectedEntry
    ? Math.max(0, questions.findIndex(entry => entry.key === selectedEntry.key))
    : 0
  const diff = stackCount === '' || stackCount == null
    ? null
    : Number(stackCount) - liveCount
  const countChip = diff === null
    ? fill(t('sortCards.review.foundSoFar'), { count: liveCount })
    : diff === 0
      ? fill(t('sortCards.review.matches'), { count: liveCount })
      : diff > 0
        ? fill(t('sortCards.review.missing'), { count: diff })
        : fill(t('sortCards.review.extra'), { count: -diff })
  const destinations = reviewDestinationSummary(rows, {
    bindersById, holdId, holdName, boxId, boxName,
  })
  const counts = filingProgress
    ? fill(t('sortCards.guide.puttingAway'), {
      done: filingProgress.done,
      total: Math.max(filingProgress.total, 1),
    })
    : null

  return (
    <div data-sort-review="true" className="space-y-3">
      {asking && selectedEntry ? (
        <SortReviewCarousel
          jobId={jobId}
          view={view}
          entry={selectedEntry}
          entries={questions}
          index={index}
          bindersById={bindersById}
          holdName={holdName}
          boxName={boxName}
          saving={saving}
          revisiting={revisit}
          onAnswer={onAnswer}
          onSkip={onSkip}
          onPrevious={onPrevious}
          onNext={onNext}
          onJump={onJump}
          onDone={onDone}
          onAcceptAll={onAcceptAll}
          hasSuggestions={hasReviewSuggestions(view)}
          onFindCard={onFindCard}
          onRetryItem={onRetryItem}
          onRemoveItem={onRemove}
          retryErrors={retryErrors}
        />
      ) : (
        <div className="space-y-1 rounded-2xl border border-border bg-bg-card p-3">
          <h1 tabIndex={-1} className="text-xl font-bold leading-tight text-text-primary">
            {t('sortCards.review.title')}
          </h1>
          <div className="mt-2 flex items-center gap-2 rounded-xl border border-border bg-bg-primary/50 p-2">
            <span
              className="grid h-6 w-6 flex-shrink-0 place-items-center rounded-md bg-green text-white"
              aria-hidden="true"
            >
              ✓
            </span>
            <div className="min-w-0 flex-1">
              <p data-review-all-answered={stats.skipped > 0 ? 'skipped' : 'true'} className="text-sm font-semibold text-text-primary">
                {stats.skipped > 0
                  ? fill(t('sortCards.review.answeredSkipped'), {
                    answered: stats.answered,
                    skipped: stats.skipped,
                    left: stats.unanswered,
                  })
                  : fill(t('sortCards.review.allAnswered'), { count: stats.total })}
              </p>
              <p className="text-xs text-text-muted">{t('sortCards.review.tapAnyCard')}</p>
            </div>
          </div>
        </div>
      )}

      <div className="space-y-2 rounded-2xl border border-border bg-bg-card p-3">
        <div className="flex flex-wrap items-center gap-2">
          <label className="flex min-h-11 min-w-[170px] flex-1 items-center gap-2 text-xs text-text-secondary">
            <span className="flex-1">
              {t('sortCards.review.stackCount')}{' '}
              <span className="text-text-muted">({t('sortCards.review.optional')})</span>
            </span>
            <input
              type="text"
              inputMode="numeric"
              data-review-stack-count="true"
              value={stackCount}
              placeholder={t('sortCards.review.stackCountPlaceholder')}
              onChange={event => {
                const digits = String(event.target.value || '').replace(/\D/g, '')
                onStackCountChange?.(digits)
              }}
              className="w-20 rounded-lg border border-border bg-bg-primary px-2 py-1.5 text-sm text-text-primary"
            />
          </label>
          <span
            data-review-stack-diff={diff === null ? 'none' : diff === 0 ? 'match' : diff > 0 ? 'missing' : 'extra'}
            className={`rounded-full border px-2 py-0.5 text-xs font-semibold ${
              diff === 0
                ? 'border-green/50 text-green'
                : diff === null
                  ? 'border-border text-text-muted'
                  : 'border-yellow/50 text-yellow'
            }`}
          >
            {countChip}
          </span>
          {!planFrozen ? (
            <ScanMissedCardAction
              jobId={jobId}
              disabled={saving || finding}
              onUploaded={onMissedUploaded}
              className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
              label={t('scanner.scanMissedCard')}
            />
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {destinations.map(destination => (
            <span
              key={destination.key}
              data-review-summary={destination.key}
              className="rounded-full border border-border bg-bg-primary px-2 py-0.5 text-xs text-text-secondary"
            >
              {destination.name} · {destination.count}
            </span>
          ))}
          {destinations.length === 0 ? (
            <span className="text-xs text-text-muted">{t('sortCards.review.noDestinations')}</span>
          ) : null}
          <button
            type="button"
            data-review-where="true"
            onClick={() => onOpenWhere?.()}
            className="btn-ghost min-h-9 px-2 text-xs"
          >
            {t('sortCards.review.changeWhere')}
          </button>
        </div>
        <p className="text-[11px] text-text-muted">{t('sortCards.review.reuseNote')}</p>
        {filingError ? (
          <p role="alert" className="rounded-xl border border-brand-red/40 bg-brand-red/10 px-3 py-2 text-sm text-brand-red-light">
            {filingError}
          </p>
        ) : null}
        {counts ? (
          <p role="status" className="text-xs text-text-secondary">{counts}</p>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 flex-1 text-sm font-black uppercase tracking-[0.12em] text-text-primary">
          {t('sortCards.review.allCards')}{' '}
          <small className="text-xs font-semibold normal-case tracking-normal text-text-muted">
            {fill(t('sortCards.review.allCardsCount'), { count: rows.length })}
          </small>
        </h2>
        <button
          type="button"
          data-review-show-all="true"
          onClick={() => onToggleShowAll?.()}
          className="btn-ghost min-h-9 px-2 text-xs"
        >
          {showAllRows ? t('sortCards.review.hide') : t('sortCards.review.show')}
        </button>
      </div>

      {showAllRows ? (
        <SortReviewRows
          jobId={jobId}
          view={view}
          rows={rows}
          bindersById={bindersById}
          holdId={holdId}
          holdName={holdName}
          boxId={boxId}
          boxName={boxName}
          placeFn={placeTextFor}
          saving={saving}
          planFrozen={planFrozen}
          onSelectQuestion={onSelectQuestion}
          onFix={onFix}
          onRemove={onRemove}
          onPutBack={onPutBack}
          onFinishVariant={onFinishVariant}
          onMissedUploaded={onMissedUploaded}
          onRetryItem={onRetryItem}
          retryErrors={retryErrors}
        />
      ) : null}

      {findCardItem ? (
        <FindCardDialog
          jobId={jobId}
          item={findCardItem}
          t={t}
          onClose={() => onFindCardClose?.()}
          onPicked={(updatedItem, match) => onFindCardPicked?.(findCardItem, updatedItem, match)}
        />
      ) : null}
    </div>
  )
}
