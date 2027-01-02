import { useRef } from 'react'
import { Check, ChevronLeft, ChevronRight, RefreshCw, Search, Trash2 } from 'lucide-react'

import { useSettings } from '../../contexts/SettingsContext'
import { CopyArtwork } from '../SortArtwork'
import { formatSortLocation } from '../../utils/sortLocation'
import { SORT_SECTION_COLORS } from '../../utils/sortSections'
import {
  questionUnanswered,
  questionStackPercent,
  reviewAnswerLabel,
  reviewRows,
  reviewQuestionOptionMeta,
} from '../../utils/sortReview'
import { ReviewOptionArt, ReviewPhotoPair } from './SortReviewArtwork'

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

function verdictLabel(t, verdict) {
  return {
    new: t('sortCards.guide.verdictNew'),
    swap: t('sortCards.guide.verdictSwap'),
    keep: t('sortCards.guide.verdictKeep'),
    same: t('sortCards.guide.verdictSame'),
    keep_both: t('sortCards.guide.verdictKeepBoth'),
    ask: t('sortCards.guide.verdictAsk'),
    stay: t('sortCards.guide.verdictStay'),
    missing: t('sortCards.guide.verdictAsk'),
  }[verdict] || t('sortCards.guide.verdictAsk')
}

function decisionLabel(t, decision, orderedUpgrade = false) {
  if (decision === 'keep_both' && orderedUpgrade) return t('sortCards.guide.decisionOrderedSwap')
  return {
    swap: t('sortCards.guide.decisionSwap'),
    keep: t('sortCards.guide.decisionKeep'),
    keep_both: t('sortCards.guide.decisionKeepBoth'),
  }[decision] || verdictLabel(t, decision)
}

function binderName(t, bindersById, binderId) {
  const lookup = bindersById instanceof Map
    ? bindersById.get(Number(binderId)) ?? bindersById.get(String(binderId))
    : bindersById?.[Number(binderId)] ?? bindersById?.[String(binderId)]
  return lookup?.name || t('sortCards.start.chooseBinder')
}

function sectionLabel(t, key) {
  if (!key) return ''
  try {
    return t(`sortCards.sections.${key}`)
  } catch {
    return key
  }
}

function retryLabel(t, item) {
  return item?.status === 'failed'
    ? t('common.retry')
    : t('sortCards.review.rescan')
}

function optionName(t, option) {
  const meta = reviewQuestionOptionMeta(option)
  const name = option?.name || option?.tcg_card_id || t('sortCards.guide.newCard')
  return meta ? `${name} · ${meta}` : name
}

function candidateRecord(entry) {
  if (entry.type === 'which_card') {
    const matches = Array.isArray(entry.matches) ? entry.matches : []
    const chosen = matches.find(match => String(match.id) === String(entry.choice?.card_id))
      || matches[0]
    if (chosen) {
      return {
        card_id: chosen.id || null,
        name: chosen.name || chosen.tcg_card_id || '',
        set_id: chosen.set_id || chosen.set,
        number: chosen.number,
        rarity: chosen.rarity,
        images_small: chosen.images_small || chosen.image || null,
        images_large: chosen.images_large || chosen.image_hd || chosen.image || null,
      }
    }
  }
  if (entry.type === 'duplicate') {
    const options = Array.isArray(entry.options) ? entry.options : []
    const chosen = options.find(option => String(option.item_id) === String(entry.answerValue))
      || options.find(option => String(option.item_id) === String(entry.suggestedValue))
      || options[0]
    return chosen || null
  }
  return entry.record || null
}

function destinationOptionLabel(t, entry, bindersById, boxName) {
  if (entry.type === 'spare') {
    const spare = entry.spare
    return {
      use: spare
        ? fill(t('sortCards.guide.useSpare'), {
          binder: binderName(t, bindersById, spare.binder_id),
          page: spare.page,
        })
        : t('sortCards.answers.useSpare'),
      keep: boxName
        ? fill(t('sortCards.guide.keepInBox'), { box: boxName })
        : t('sortCards.review.keepInBoxSimple'),
    }
  }
  return null
}

function questionTitle(t, entry, bindersById, boxName) {
  const name = entry.record?.name || entry.choiceCardName || entry.name || t('sortCards.guide.newCard')
  switch (entry.type) {
    case 'which_card':
      return t('sortCards.review.whichCardTitle')
    case 'empty':
      return t('sortCards.review.emptyTitle')
    case 'missing_card':
      return t('sortCards.review.noMatchTitle')
    case 'finish':
      return t('sortCards.review.finishTitle')
    case 'holo':
      return t('sortCards.review.holoTitle')
    case 'duplicate':
      return t('sortCards.review.duplicateTitle')
    case 'keep_both':
      return t('sortCards.review.keepBothTitle')
    case 'choose_copy':
      return t('sortCards.review.chooseCopyTitle')
    case 'compare':
      return t('sortCards.review.chooseTitle')
    case 'colour':
      return fill(t('sortCards.guide.colourTitle'), { name })
    case 'trainer_kind':
    case 'unknown':
      return fill(t('sortCards.guide.sectionQuestion'), { name })
    case 'spare':
      return t('sortCards.guide.spareTitle')
    case 'ordered_slot':
      return t('sortCards.guide.orderedTitle')
    default:
      return ''
  }
}

function questionDescription(t, entry, bindersById, boxName) {
  const name = entry.record?.name || entry.choiceCardName || entry.name || t('sortCards.guide.newCard')
  switch (entry.type) {
    case 'which_card':
      return fill(t('sortCards.review.whichCardBody'), { name })
    case 'empty':
    case 'missing_card':
      return t('sortCards.review.emptyBody')
    case 'finish':
      return t('sortCards.guide.finishSubtitle')
    case 'holo':
      return t('sortCards.review.holoBody')
    case 'duplicate': {
      const duplicateName = entry.question?.card_name || entry.record?.name || entry.name
      return duplicateName
        ? fill(t('sortCards.guide.duplicateTitle'), { name: duplicateName })
        : t('sortCards.guide.duplicateSubtitle')
    }
    case 'keep_both':
    case 'compare':
    case 'choose_copy':
      return t('sortCards.review.chooseBody')
    case 'colour':
      return t('sortCards.guide.colourBody')
    case 'trainer_kind':
    case 'unknown':
      return t('sortCards.guide.placeSubtitle')
    case 'spare':
      return fill(t('sortCards.guide.spareBody'), {
        section: sectionLabel(t, entry.section) || '–',
      })
    case 'ordered_slot':
      return t('sortCards.guide.orderedBody')
    default:
      return ''
  }
}

export default function SortReviewCarousel({
  jobId,
  view,
  entry,
  entries = [],
  index = 0,
  bindersById = new Map(),
  holdName = '',
  boxName = '',
  saving = false,
  revisiting = false,
  onAnswer,
  onSkip,
  onPrevious,
  onNext,
  onJump,
  onDone,
  onAcceptAll,
  hasSuggestions = false,
  onFindCard,
  onRetryItem,
  onRemoveItem,
  retryErrors = {},
}) {
  const { t } = useSettings()
  const swipe = useRef(null)
  const suppressClick = useRef(false)
  if (!entry) return null
  const contexts = {
    bindersById,
    holdName,
    boxName,
  }
  const rows = reviewRows(view)
  const livePositions = rows.filter(row => row.live && row.position != null).map(row => row.position)
  const row = rows.find(item => Number(item.id) === Number(entry.itemId))
  const stackIndex = row?.stackIndex ?? 0
  const photoNumber = row?.photoNumber ?? (Number(entry.item?.position ?? 0) + 1)
  const record = candidateRecord(entry)
  const found = Boolean(record && (record.card_id || record.name)) && entry.type !== 'empty'
    && entry.type !== 'missing_card'
  const answered = entry.answered === true
  const skipped = entry.skipped === true
  const retryError = retryErrors[String(entry.itemId)] || ''
  const unansweredCount = entries.filter(questionUnanswered).length
  const answerLabel = reviewAnswerLabel(t, entry, contexts)
  const positionText = stackIndex === 0
    ? t('sortCards.review.topCard')
    : fill(t('sortCards.review.cardsDown'), { count: stackIndex })
  const title = questionTitle(t, entry, bindersById, boxName)
  const description = questionDescription(t, entry, bindersById, boxName)
  const isSuggested = value => entry.suggestedValue != null
    && String(entry.suggestedValue) === String(value)
  const isSelected = value => entry.answerValue != null
    && String(entry.answerValue) === String(value)
  const statusText = answered
    ? fill(t('sortCards.review.yourAnswer'), { answer: answerLabel })
    : skipped
      ? t('sortCards.review.skippedStatus')
      : ''
  const decisionOptionList = (() => {
    if (entry.orderedUpgrade) {
      return [
        { value: 'keep_both', label: t('sortCards.guide.decisionOrderedSwap') },
        { value: 'keep', label: t('sortCards.guide.decisionKeep') },
      ]
    }
    if (entry.type === 'keep_both') {
      return [
        { value: 'keep_both', label: t('sortCards.guide.decisionKeepThisToo') },
        { value: 'keep', label: t('sortCards.guide.decisionKeep') },
      ]
    }
    if (entry.type === 'choose_copy') {
      return [
        { value: 'keep_both', label: t('sortCards.guide.decisionKeepBoth') },
        { value: 'keep', label: t('sortCards.guide.decisionKeep') },
      ]
    }
    return [
      ...(entry.canSwap ? [{ value: 'swap', label: t('sortCards.guide.decisionSwap') }] : []),
      { value: 'keep_both', label: t('sortCards.guide.decisionKeepBoth') },
      { value: 'keep', label: t('sortCards.guide.decisionKeep') },
    ]
  })()
  function pointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    swipe.current = { x: event.clientX, y: event.clientY }
  }

  function pointerUp(event) {
    if (!swipe.current) return
    const dx = event.clientX - swipe.current.x
    const dy = event.clientY - swipe.current.y
    swipe.current = null
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      suppressClick.current = true
      window.setTimeout(() => { suppressClick.current = false }, 0)
      if (dx < 0) onNext?.()
      else onPrevious?.()
    }
  }

  return (
    <section
      data-review-carousel="true"
      data-review-question-type={entry.type}
      className="space-y-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h1 tabIndex={-1} className="min-w-0 flex-1 text-lg font-bold leading-tight text-text-primary">
          {fill(t('sortCards.review.questionOf'), {
            number: index + 1,
            total: entries.length,
          })}
        </h1>
        {hasSuggestions && unansweredCount > 0 ? (
          <button
            type="button"
            data-review-accept-suggestions="true"
            disabled={saving}
            onClick={() => onAcceptAll?.()}
            className="btn-ghost min-h-11 px-3 text-xs disabled:opacity-50"
          >
            {t('sortCards.review.acceptSuggestions')}
          </button>
        ) : null}
      </div>
      <p className="text-xs text-text-muted">
        {fill(t('sortCards.review.progress'), {
          answered: entries.filter(item => item.answered).length,
          left: unansweredCount,
        })}
      </p>
      <div className="flex items-center gap-2 text-[11px] text-text-muted">
        <span>{t('sortCards.review.top')}</span>
        <div className="relative h-7 flex-1" aria-hidden="false">
          <span className="absolute left-0 right-0 top-3 h-0.5 bg-border" aria-hidden="true" />
          {entries.map((item, position) => {
            const percent = questionStackPercent(view, item, livePositions)
            const itemName = item.record?.name || item.choiceCardName || item.name
              || t('sortCards.guide.newCard')
            return (
              <button
                key={item.key}
                type="button"
                data-review-question-dot={item.key}
                onClick={() => onJump?.(item.key)}
                style={{ left: `${percent}%` }}
                aria-label={fill(
                  item.answered
                    ? t('sortCards.review.dotAnswered')
                    : item.skipped
                      ? t('sortCards.review.dotSkipped')
                      : t('sortCards.review.dotUnanswered'),
                  { number: position + 1, name: itemName },
                )}
                aria-current={item.key === entry.key ? 'true' : undefined}
                className={`absolute top-0.5 -ml-3 grid h-6 w-6 place-items-center disabled:opacity-50 ${
                  item.key === entry.key ? 'text-text-primary' : 'text-text-muted'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`block rounded-full ${
                    item.key === entry.key
                      ? 'h-4 w-4 border-[3px] border-text-primary bg-bg-primary'
                      : item.answered
                        ? 'h-2.5 w-2.5 bg-green'
                        : item.skipped
                          ? 'h-2.5 w-2.5 bg-yellow'
                          : 'h-2.5 w-2.5 bg-yellow/70'
                  }`}
                />
              </button>
            )
          })}
        </div>
        <span>{t('sortCards.review.bottom')}</span>
      </div>

      <div
        data-review-question-card="true"
        onPointerDown={pointerDown}
        onPointerUp={pointerUp}
        onClickCapture={event => {
          if (suppressClick.current) {
            event.preventDefault()
            event.stopPropagation()
          }
        }}
        className="space-y-3 rounded-2xl border border-yellow/50 bg-bg-card p-3"
        style={{ touchAction: 'pan-y' }}
      >
        <div className="text-center text-xs text-text-muted">
          <b className="text-text-primary">#{photoNumber}</b>
          {' · '}
          {positionText}
        </div>
        <ReviewPhotoPair
          jobId={jobId}
          item={entry.item}
          record={record}
          name={record?.name || entry.record?.name || entry.choiceCardName || entry.name || ''}
          found={found}
        />
        {retryError ? (
          <p role="alert" data-review-retry-error="true" className="text-center text-xs text-brand-red">
            {retryError}
          </p>
        ) : null}
        <div className="text-center">
          <h2 className="text-base font-bold text-text-primary">{title}</h2>
          {description ? <p className="mt-0.5 text-xs text-text-muted">{description}</p> : null}
          {entry.type !== 'empty' && entry.type !== 'missing_card' ? (
            <p className="mt-0.5 text-xs text-text-secondary">
              {record?.name || entry.record?.name || entry.name
                || t('sortCards.guide.newCard')}
              {record?.set_id || record?.set || entry.record?.set_id
                ? ` · ${record?.set_id || record?.set || entry.record?.set_id}`
                : ''}
            </p>
          ) : (entry.name || entry.context?.name || entry.context?.meta) ? (
            <p className="mt-0.5 text-xs text-text-secondary">
              {[entry.name || entry.context?.name, entry.context?.meta]
                .filter(Boolean).join(' · ')}
            </p>
          ) : null}
          {statusText ? (
            <p
              data-review-status={answered ? 'answered' : 'skipped'}
              className={`mt-1 text-xs font-semibold ${
                answered ? 'text-green' : 'text-yellow'
              }`}
            >
              {statusText}
            </p>
          ) : null}
        </div>

        {entry.type === 'which_card' ? (
          <div className="space-y-2">
            <div className="grid grid-cols-1 gap-1.5 min-[390px]:grid-cols-2" role="group">
              {(Array.isArray(entry.matches) ? entry.matches : []).map((match, position) => {
                const selected = isSelected(match.id)
                const suggested = !selected && isSuggested(match.id)
                const name = match.name || match.tcg_card_id || t('sortCards.guide.newCard')
                return (
                  <button
                    key={`${match.id || position}`}
                    type="button"
                    data-review-option={match.id}
                    aria-pressed={selected}
                    disabled={saving}
                    onClick={() => onAnswer?.(entry, match.id)}
                    className={`flex min-h-11 min-w-0 flex-col items-start gap-0.5 rounded-xl border px-2 py-1.5 text-left text-xs font-semibold disabled:opacity-50 ${
                      selected
                        ? 'border-2 border-green bg-green/15 text-text-primary'
                        : suggested
                          ? 'border-2 border-brand-red bg-brand-red/10 text-text-primary'
                          : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                    }`}
                  >
                    <span className="break-words text-sm text-text-primary">{name}</span>
                    <span className="break-words text-[11px] font-normal text-text-muted">
                      {reviewQuestionOptionMeta(match) || t('sortCards.review.candidate')}
                    </span>
                    {selected ? (
                      <span className="text-[9px] font-black uppercase tracking-[0.08em] text-green">
                        {t('sortCards.review.yourAnswerBadge')}
                      </span>
                    ) : suggested ? (
                      <span className="text-[9px] font-black uppercase tracking-[0.08em] text-brand-red-light">
                        {t('sortCards.review.suggested')}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-review-action="search"
                disabled={saving}
                onClick={() => onFindCard?.(entry.item)}
                className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-50"
              >
                <Search size={13} aria-hidden="true" />
                {t('scanner.findCardNotListed')}
              </button>
              {entry.canRetry ? (
                <button
                  type="button"
                  data-review-action="retry"
                  disabled={saving || !entry.item?.has_image}
                  onClick={() => onRetryItem?.(entry.item)}
                  className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-50"
                >
                  <RefreshCw size={13} aria-hidden="true" />
                  {retryLabel(t, entry.item)}
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {entry.type === 'empty' || entry.type === 'missing_card' ? (
          <div className="grid grid-cols-1 gap-2 min-[390px]:grid-cols-3">
            <button
              type="button"
              data-review-action="retry"
              disabled={saving || entry.item?.has_image === false}
              onClick={() => onRetryItem?.(entry.item)}
              className="btn-secondary min-h-11 justify-center text-xs disabled:opacity-50"
            >
              <RefreshCw size={13} aria-hidden="true" />
              {retryLabel(t, entry.item)}
            </button>
            <button
              type="button"
              data-review-action="search"
              disabled={saving}
              onClick={() => onFindCard?.(entry.item)}
              className="btn-secondary min-h-11 justify-center text-xs disabled:opacity-50"
            >
              <Search size={13} aria-hidden="true" />
              {t('scanner.findCardNotListed')}
            </button>
            <button
              type="button"
              data-review-action="remove"
              disabled={saving}
              onClick={() => onRemoveItem?.(entry.item)}
              className="btn-secondary min-h-11 justify-center text-xs text-brand-red disabled:opacity-50"
            >
              <Trash2 size={13} aria-hidden="true" />
              {t('sortCards.guide.scanCheckRemove')}
            </button>
          </div>
        ) : null}

        {entry.type === 'finish' ? (
          <div className="grid grid-cols-2 gap-2 min-[360px]:grid-cols-3" role="group">
            {(entry.options.length ? entry.options : entry.answered || entry.skipped
              ? ['Normal', 'Reverse Holo', 'Holo'].map(variant => ({ variant, verdict: null }))
              : []).map(option => {
              const value = option.variant || option
              const selected = isSelected(value)
              const suggested = !selected && isSuggested(value)
              return (
                <button
                  key={value}
                  type="button"
                  data-review-option={value}
                  aria-pressed={selected}
                  disabled={saving}
                  onClick={() => onAnswer?.(entry, value)}
                  className={`flex min-h-11 flex-col items-center justify-center gap-0.5 rounded-xl border px-2 py-1.5 text-xs font-semibold disabled:opacity-50 ${
                    selected
                      ? 'border-2 border-green bg-green/15 text-text-primary'
                      : suggested
                        ? 'border-2 border-brand-red bg-brand-red/10 text-text-primary'
                        : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                  }`}
                >
                  <span className="break-words">{finishLabel(t, value)}</span>
                  {option.verdict ? (
                    <span className="text-[10px] font-normal text-text-muted">
                      {verdictLabel(t, option.verdict)}
                    </span>
                  ) : null}
                  {selected ? (
                    <span className="text-[9px] font-black uppercase tracking-[0.08em] text-green">
                      {t('sortCards.review.yourAnswerBadge')}
                    </span>
                  ) : suggested ? (
                    <span className="text-[9px] font-black uppercase tracking-[0.08em] text-brand-red-light">
                      {t('sortCards.review.suggested')}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>
        ) : null}

        {entry.type === 'holo' ? (
          <div className="grid grid-cols-2 gap-2" role="group">
            {[true, false].map(value => {
              const selected = entry.answerValue === value
              return (
                <button
                  key={String(value)}
                  type="button"
                  data-review-option={String(value)}
                  aria-pressed={selected}
                  disabled={saving}
                  onClick={() => onAnswer?.(entry, value)}
                  className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold disabled:opacity-50 ${
                    selected
                      ? 'border-2 border-green bg-green/15 text-text-primary'
                      : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                  }`}
                >
                  {value
                    ? t('sortCards.answers.specialYes')
                    : t('sortCards.answers.specialNo')}
                </button>
              )
            })}
          </div>
        ) : null}

        {entry.type === 'duplicate' ? (
          <div className="space-y-2">
            <div className="grid grid-cols-2 gap-2" role="group">
              {(Array.isArray(entry.options) && entry.options.length
                ? entry.options
                : (Array.isArray(entry.question?.options) ? entry.question.options : [])
              ).map((option, position) => {
                const selected = isSelected(option.item_id)
                const suggested = !selected && isSuggested(option.item_id)
                const name = option.name || t('sortCards.guide.newCard')
                return (
                  <button
                    key={option.item_id || position}
                    type="button"
                    data-review-option={option.item_id}
                    data-recommended={suggested ? 'true' : undefined}
                    data-chosen={selected ? 'true' : undefined}
                    aria-pressed={selected}
                    aria-label={suggested
                      ? `${optionName(t, option)} — ${t('sortCards.guide.recommended')}`
                      : undefined}
                    disabled={saving}
                    onClick={() => onAnswer?.(entry, option.item_id)}
                    className={`flex min-w-0 flex-col items-center gap-1 rounded-xl border p-2 text-center text-xs font-semibold disabled:opacity-50 ${
                      selected
                        ? 'border-2 border-green bg-green/15 text-text-primary'
                        : suggested
                          ? 'border-2 border-brand-red bg-brand-red/10 text-text-primary'
                          : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                    }`}
                  >
                    <ReviewOptionArt record={option} name={name} />
                    <span className="break-words text-text-primary">{optionName(t, option)}</span>
                    <span className="text-[11px] font-normal text-text-muted">
                      {[option.variant ? finishLabel(t, option.variant) : null, option.condition]
                        .filter(Boolean).join(' · ')}
                    </span>
                    {selected ? (
                      <span className="text-[9px] font-black uppercase tracking-[0.08em] text-green">
                        {t('sortCards.review.yourAnswerBadge')}
                      </span>
                    ) : suggested ? (
                      <span className="text-[9px] font-black uppercase tracking-[0.08em] text-brand-red-light">
                        {t('sortCards.review.suggested')}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          </div>
        ) : null}

        {['compare', 'keep_both', 'choose_copy'].includes(entry.type) ? (
          <div className="space-y-3">
            <div
              data-review-decision-row="true"
              className="grid gap-2"
              style={{ gridTemplateColumns: `repeat(${Math.max(decisionOptionList.length, 1)}, minmax(0, 1fr))` }}
            >
              {decisionOptionList.map(option => {
                const selected = isSelected(option.value)
                const suggested = !selected && isSuggested(option.value)
                const label = decisionLabel(t, option.value, entry.orderedUpgrade)
                return (
                  <button
                    key={option.value}
                    type="button"
                    data-review-option={option.value}
                    data-recommended={suggested ? 'true' : undefined}
                    data-chosen={selected ? 'true' : undefined}
                    aria-pressed={selected}
                    aria-label={suggested
                      ? `${option.label || label} — ${t('sortCards.guide.recommended')}`
                      : undefined}
                    disabled={saving}
                    onClick={() => onAnswer?.(entry, option.value)}
                    className={`flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 break-words rounded-xl px-2 py-1.5 text-center text-xs font-semibold leading-tight disabled:opacity-50 ${
                      selected
                        ? 'border-2 border-green bg-green/15 text-text-primary'
                        : suggested
                          ? 'border-2 border-brand-red bg-brand-red/10 text-text-primary'
                          : 'border border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                    }`}
                  >
                    <span className="break-words">{option.label || label}</span>
                    {selected ? (
                      <span className="text-[9px] font-black uppercase tracking-[0.08em] text-green">
                        {t('sortCards.review.yourAnswerBadge')}
                      </span>
                    ) : suggested ? (
                      <span className="text-[9px] font-black uppercase tracking-[0.08em] text-brand-red-light">
                        {t('sortCards.review.suggested')}
                      </span>
                    ) : null}
                  </button>
                )
              })}
            </div>
            {entry.orderedUpgrade ? (
              <p
                data-ordered-upgrade-note="true"
                className="rounded-xl border border-border bg-bg-primary/50 px-3 py-2 text-xs text-text-secondary"
              >
                {fill(t('sortCards.guide.orderedSwapMoves'), { binder: holdName || boxName })}
              </p>
            ) : null}
            {(entry.copies || []).length > 0 ? (
              <div className="space-y-1.5">
                <p className="text-[10px] font-black uppercase tracking-[0.12em] text-text-muted">
                  {t('sortCards.guide.yours')}
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {(entry.copies || []).map(copyItem => {
                    const selectedCopy = String(entry.copyId || '') === String(copyItem.copy_id)
                    const canTake = canTakeCopy(entry, copyItem)
                    return (
                      <div
                        key={copyItem.copy_id}
                        data-review-copy={copyItem.copy_id}
                        className={`space-y-1.5 rounded-xl border p-2 ${
                          selectedCopy
                            ? 'border-2 border-green bg-green/10'
                            : 'border-border bg-bg-primary/60'
                        }`}
                      >
                        <CopyArtwork copy={copyItem} zoomLabel={t('card.zoomImage')} />
                        <div className="flex flex-wrap justify-center gap-1 text-[10px] text-text-secondary">
                          <span className="rounded-full border border-border bg-bg-primary px-1.5 py-0.5">
                            {copyItem.variant ? finishLabel(t, copyItem.variant) : finishLabel(t, 'Normal')}
                          </span>
                          <span className="rounded-full border border-border bg-bg-primary px-1.5 py-0.5">
                            {copyItem.condition || 'NM'}
                          </span>
                        </div>
                        <p className="text-center text-[11px] text-text-secondary">
                          {formatSortLocation(t, copyItem.location, { bindersById })}
                        </p>
                        {canTake ? (
                          <button
                            type="button"
                            data-review-option={`copy:${copyItem.copy_id}`}
                            disabled={saving}
                            onClick={() => onAnswer?.(entry, {
                              copy_id: copyItem.copy_id,
                              decision: 'swap',
                            })}
                            className="min-h-11 w-full rounded-xl border border-border bg-bg-elevated px-2 py-2 text-xs font-semibold text-brand-red hover:border-text-muted disabled:opacity-50"
                          >
                            {t('sortCards.guide.decisionTakeThis')}
                          </button>
                        ) : null}
                      </div>
                    )
                  })}
                </div>
              </div>
            ) : null}
          </div>
        ) : null}

        {['trainer_kind', 'unknown', 'colour'].includes(entry.type) ? (
          <div
            className="grid grid-cols-2 gap-1.5 min-[360px]:grid-cols-3"
            role="group"
            aria-label={title}
          >
            {(Array.isArray(entry.sections) && entry.sections.length
              ? entry.sections
              : []
            ).map(key => {
              const selected = entry.answerValue === key
              return (
                <button
                  key={key}
                  type="button"
                  data-review-option={key}
                  aria-pressed={selected}
                  disabled={saving}
                  onClick={() => onAnswer?.(entry, key)}
                  className={`flex min-h-11 min-w-0 items-center gap-1.5 rounded-xl border px-1.5 py-1.5 text-left text-xs font-semibold disabled:opacity-50 ${
                    selected
                      ? 'border-2 border-green bg-green/15 text-text-primary'
                      : 'border border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                  }`}
                >
                  <span
                    className="h-2.5 w-2.5 flex-shrink-0 rounded-sm"
                    style={{ background: SORT_SECTION_COLORS[key] || '#94a3b8' }}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 break-words leading-tight">
                    {sectionLabel(t, key) || key}
                  </span>
                  {selected ? <Check size={13} aria-hidden="true" /> : null}
                </button>
              )
            })}
          </div>
        ) : null}

        {entry.type === 'spare' ? (
          <div className="grid gap-2">
            {(() => {
              const labels = destinationOptionLabel(t, entry, bindersById, boxName)
              return [true, false].map(value => {
                const selected = entry.answerValue === value
                return (
                  <button
                    key={String(value)}
                    type="button"
                    data-review-option={String(value)}
                    aria-pressed={selected}
                    disabled={saving}
                    onClick={() => onAnswer?.(entry, value)}
                    className={`min-h-11 rounded-xl border px-3 py-2 text-left text-xs font-semibold disabled:opacity-50 ${
                      selected
                        ? 'border-2 border-green bg-green/15 text-text-primary'
                        : 'border-border bg-bg-elevated text-text-primary hover:border-text-muted'
                    }`}
                  >
                    {value ? labels.use : labels.keep}
                    {selected ? (
                      <span className="ml-2 text-[9px] font-black uppercase tracking-[0.08em] text-green">
                        {t('sortCards.review.yourAnswerBadge')}
                      </span>
                    ) : null}
                  </button>
                )
              })
            })()}
          </div>
        ) : null}

        {entry.type === 'ordered_slot' ? (
          <div className="space-y-2">
            {entry.row ? (
              <p className="text-center text-xs text-text-secondary">
                {entry.row.name || ''}
                {entry.row.label || entry.row.page != null ? (
                  <span className="block text-[11px] text-text-muted">
                    {fill(t('sortCards.guide.orderedRowSlot'), {
                      label: entry.row.label || `${entry.row.dex ?? ''}`,
                      page: entry.row.page ?? '—',
                      slot: entry.row.slot ?? '—',
                    })}
                  </span>
                ) : null}
              </p>
            ) : null}
            <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-3" role="group">
              {['hold', 'after', 'skip'].map(action => {
                const selected = entry.answerValue === action
                const unavailable = action === 'after' && entry.afterAvailable === false
                const label = action === 'hold'
                  ? t('sortCards.guide.orderedHold')
                  : action === 'after'
                    ? t('sortCards.guide.orderedAfter')
                    : t('sortCards.guide.orderedSkip')
                return (
                  <button
                    key={action}
                    type="button"
                    data-review-option={action}
                    aria-pressed={selected}
                    disabled={saving || unavailable}
                    onClick={() => onAnswer?.(entry, action)}
                    className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold disabled:opacity-40 ${
                      selected
                        ? 'border-2 border-green bg-green/15 text-text-primary'
                        : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                    }`}
                  >
                    {label}
                  </button>
                )
              })}
            </div>
            {entry.afterAvailable === false ? (
              <p className="text-[11px] text-text-muted">
                {t('sortCards.guide.orderedAfterUnavailable')}
              </p>
            ) : null}
          </div>
        ) : null}

      </div>

      <div data-review-question-nav="true" className="flex gap-2">
        <button
          type="button"
          data-review-previous="true"
          disabled={index <= 0 || saving}
          onClick={() => onPrevious?.()}
          className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-40"
        >
          <ChevronLeft size={14} aria-hidden="true" />
          {t('sortCards.review.previous')}
        </button>
        {entry.answered || entry.skipped ? (
          <button
            type="button"
            data-review-next="true"
            disabled={index >= entries.length - 1 || saving}
            onClick={() => onNext?.()}
            className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-40"
          >
            {t('sortCards.review.next')}
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        ) : (
          <button
            type="button"
            data-review-skip="true"
            disabled={saving}
            onClick={() => onSkip?.(entry)}
            className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-40"
          >
            {saving ? t('sortCards.guide.skipping') : t('sortCards.review.skip')}
            <ChevronRight size={14} aria-hidden="true" />
          </button>
        )}
        {unansweredCount === 0 && (entry.answered || entry.skipped) ? (
          <button
            type="button"
            data-review-done="true"
            onClick={() => onDone?.()}
            className="btn-primary min-h-11 flex-1 justify-center text-xs"
          >
            {t('sortCards.review.done')}
          </button>
        ) : null}
      </div>
    </section>
  )
}

function canTakeCopy(entry, copyItem) {
  if (copyItem?.movable !== true) return false
  if (entry.orderedUpgrade) return false
  if (entry.type === 'choose_copy') return true
  if ((entry.movableCopies || []).length > 1) return true
  return false
}
