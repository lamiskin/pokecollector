import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, ChevronDown, ChevronUp, Search } from 'lucide-react'

import FindCardDialog from '../FindCardDialog'
import { CopyArtwork, SortThumbnail } from '../SortArtwork'
import { useSettings } from '../../contexts/SettingsContext'
import { formatSortLocation } from '../../utils/sortLocation'
import { SORT_SECTION_COLORS, sortSectionLabel } from '../../utils/sortSections'
import {
  formatSortAnswerErrorInfo,
  groupSortAnswers,
  sortAnswerControlForTypes,
  sortAnswerControlModel,
  sortAnswerErrorInfo,
  sortAnswerStageForTypes,
} from '../../utils/sortAnswers'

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
    missing: t('sortCards.answers.verdictMissing'),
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
  return bindersById?.get(Number(binderId))?.name || t('sortCards.start.chooseBinder')
}

function stageLabelKey(stage) {
  return {
    which_card: 'sortCards.guide.checkBlockedStageWhichCard',
    finish: 'sortCards.guide.checkBlockedStageFinish',
    choose: 'sortCards.guide.checkBlockedStageChoose',
    place: 'sortCards.guide.checkBlockedStagePlace',
  }[stage] || null
}

function AnswerControl({ control, title, className = '', children }) {
  return (
    <section
      data-answer-control={control}
      tabIndex={-1}
      aria-label={title}
      className={`space-y-2 rounded-xl border border-border bg-bg-primary/50 p-2 focus:outline-none focus-visible:ring-2 focus-visible:ring-brand-red ${className}`}
    >
      <h4 className="text-[10px] font-black uppercase tracking-[0.12em] text-text-muted">
        {title}
      </h4>
      {children}
    </section>
  )
}

export default function SortAnswersScreen({
  view,
  bindersById = new Map(),
  holdName = '',
  boxName = '',
  placeTextFor = null,
  saving = false,
  onSaveChoices,
  onBack,
  onOpenStage,
}) {
  const { t } = useSettings()
  const [filter, setFilter] = useState('all')
  const [expanded, setExpanded] = useState({})
  const [findCard, setFindCard] = useState(null)
  const [error, setError] = useState(null)
  const [focus, setFocus] = useState(null)
  const focusToken = useRef(0)
  const jobId = Number(view?.job_id)

  const answers = Array.isArray(view?.answers) ? view.answers : []
  const itemsById = useMemo(() => new Map(
    (Array.isArray(view?.items) ? view.items : [])
      .filter(item => item && item.id != null)
      .map(item => [Number(item.id), item]),
  ), [view?.items])
  const verdictsById = useMemo(() => new Map(
    Object.values(view?.verdicts && typeof view.verdicts === 'object' ? view.verdicts : {})
      .filter(record => record && record.item_id != null)
      .map(record => [String(record.item_id), record]),
  ), [view?.verdicts])
  const questions = Array.isArray(view?.questions) ? view.questions : []
  const places = view?.places && typeof view.places === 'object' ? view.places : {}
  const holos = Array.isArray(view?.holos) ? view.holos : []
  const sections = Array.isArray(view?.sections) ? view.sections : []
  const choices = view?.choices && typeof view.choices === 'object' ? view.choices : {}

  const grouped = useMemo(() => groupSortAnswers(answers, filter), [answers, filter])

  useEffect(() => {
    if (!focus) return
    const itemKey = String(focus.itemId)
    const article = Array.from(document.querySelectorAll('[data-answer-item]'))
      .find(node => node.getAttribute('data-answer-item') === itemKey)
    if (!article) return
    const control = article.querySelector(`[data-answer-control="${focus.control}"]`)
    if (!control) return
    control.scrollIntoView?.({ block: 'center' })
    const target = control.querySelector('button:not([disabled]), input, select') || control
    target?.focus?.({ preventScroll: true })
  }, [focus, expanded, filter])

  const answerName = entry => {
    const item = itemsById.get(Number(entry?.item_id))
    const record = verdictsById.get(String(entry?.item_id))
    return entry?.name
      || record?.name
      || item?.matches?.[0]?.name
      || t('sortCards.guide.newCard')
  }

  async function runChange(entry, changes) {
    if (saving || !entry) return false
    setError(null)
    const result = await onSaveChoices?.(changes)
    if (!result || result.ok) {
      if (result?.ok) setFocus(null)
      return Boolean(result?.ok)
    }
    if (result.busy) return false
    const rawInfo = sortAnswerErrorInfo(result.error)
    const targetId = rawInfo.itemId ?? entry.item_id
    const targetEntry = answers.find(answer => Number(answer.item_id) === Number(targetId)) || entry
    const info = sortAnswerErrorInfo(result.error, { itemName: answerName(targetEntry) })
    const record = verdictsById.get(String(targetId))
    if (info.code === 'sort_answer_needs_question') {
      const control = sortAnswerControlForTypes(
        info.questionTypes,
        sortAnswerControlForTypes([record?.question || targetEntry?.question]),
      ) || 'card'
      setExpanded(previous => ({ ...previous, [String(targetId)]: true }))
      focusToken.current += 1
      setFocus({ itemId: String(targetId), control, token: focusToken.current })
    }
    setError({ info, itemId: targetId })
    return false
  }

  function toggleEntry(entry) {
    const key = String(entry.item_id)
    setExpanded(previous => ({ ...previous, [key]: !previous[key] }))
  }

  function renderEntry(entry) {
    const itemKey = String(entry.item_id)
    const item = itemsById.get(Number(entry.item_id)) || null
    const record = verdictsById.get(String(entry.item_id)) || null
    const name = answerName(entry)
    const editable = entry.editable !== false && entry.locked !== true
    const open = editable && expanded[itemKey] === true
    const model = sortAnswerControlModel(entry, {
      record,
      questions,
      places,
      holos,
      sections,
      choices,
    })
    const summaryBits = [
      model.decision.effective
        ? decisionLabel(t, model.decision.effective, model.decision.orderedUpgrade)
        : null,
      entry.variant ? finishLabel(t, entry.variant) : null,
      entry.condition || null,
      entry.section ? sortSectionLabel(t, entry.section) : null,
    ].filter(Boolean)
    const placeText = placeTextFor ? placeTextFor(entry, record) : ''
    const lockReason = entry.ticked
      ? t('sortCards.answers.lockTicked')
      : t('sortCards.answers.lockShared')
    const decisions = model.decision.options.map(value => ({
      value,
      label: decisionLabel(t, value, model.decision.orderedUpgrade),
    }))
    const submit = changes => runChange(entry, { [String(entry.item_id)]: changes })
    return (
      <article
        key={entry.item_id}
        data-answer-item={entry.item_id}
        data-answer-editable={editable ? 'true' : 'false'}
        data-answer-locked={editable ? undefined : 'true'}
        className={`space-y-3 rounded-2xl border p-3 ${
          editable ? 'border-border bg-bg-card' : 'border-border/70 bg-bg-card/60'
        }`}
      >
        <div className="flex items-start gap-2">
          <div className="w-12 flex-shrink-0">
            <SortThumbnail jobId={jobId} item={item} record={record || entry} />
          </div>
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-text-muted">
              {fill(t('sortCards.guide.photoNumber'), { number: Number(entry.position ?? 0) + 1 })}
            </p>
            <div className="flex flex-wrap items-center gap-1.5">
              <h3 className="min-w-0 break-words text-sm font-semibold text-text-primary">
                {name}
              </h3>
              <span className="rounded-full border border-border bg-bg-elevated px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-text-secondary">
                {verdictLabel(t, entry.verdict)}
              </span>
              {entry.ticked ? (
                <span
                  data-answer-ticked="true"
                  className="rounded-full border border-green/50 bg-green/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-green"
                >
                  {t('sortCards.plan.ticked')}
                </span>
              ) : null}
            </div>
            {summaryBits.length ? (
              <p className="break-words text-xs text-text-secondary">
                {summaryBits.join(' · ')}
              </p>
            ) : null}
            {placeText ? (
              <p data-answer-place="true" className="break-words text-[11px] text-text-muted">
                {placeText}
              </p>
            ) : null}
            {!editable ? (
              <p
                data-answer-why-locked="true"
                className="break-words rounded-lg border border-border bg-bg-primary/40 px-2 py-1 text-[11px] font-semibold text-text-secondary"
              >
                {lockReason}
              </p>
            ) : (
              <button
                type="button"
                data-answer-toggle="true"
                aria-expanded={open}
                disabled={saving}
                onClick={() => toggleEntry(entry)}
                className="btn-secondary mt-1 min-h-11 px-3 text-xs disabled:opacity-50"
              >
                {open ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
                {open ? t('sortCards.guide.collapse') : t('sortCards.guide.changeAnswer')}
              </button>
            )}
          </div>
        </div>

        {open ? (
          <div data-answer-controls="true" className="space-y-3 border-t border-border pt-3">
            {model.decision.show ? (
              <AnswerControl control="decision" title={t('sortCards.answers.decision')}>
                <div className="grid grid-cols-2 gap-2 min-[360px]:grid-cols-3">
                  {decisions.map(option => {
                    const chosen = model.decision.effective === option.value
                    return (
                      <button
                        key={option.value}
                        type="button"
                        disabled={saving}
                        aria-pressed={chosen}
                        onClick={() => void submit({ decision: option.value })}
                        className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold disabled:opacity-50 ${
                          chosen
                            ? 'border-2 border-green bg-green/15 text-text-primary'
                            : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                        }`}
                      >
                        {option.label}
                      </button>
                    )
                  })}
                </div>
                {entry.decision ? (
                  <p className="text-[11px] text-text-muted">
                    {t('sortCards.answers.savedChoice')}
                  </p>
                ) : null}
              </AnswerControl>
            ) : null}

            {model.copies.show ? (
              <AnswerControl control="copies" title={t('sortCards.answers.whichCopy')}>
                <div className="space-y-2">
                  {model.copies.options.map(copy => {
                    const chosen = model.copies.chosen != null
                      && String(model.copies.chosen) === String(copy.copy_id)
                    return (
                      <button
                        key={copy.copy_id}
                        type="button"
                        disabled={saving}
                        aria-pressed={chosen}
                        onClick={() => void submit({
                          copy_id: copy.copy_id,
                          decision: 'swap',
                        })}
                        className={`flex min-h-11 w-full items-center gap-2 rounded-xl border px-2 py-2 text-left text-xs disabled:opacity-50 ${
                          chosen
                            ? 'border-2 border-green bg-green/15 text-text-primary'
                            : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                        }`}
                      >
                        <span className="w-9 flex-shrink-0">
                          <CopyArtwork copy={copy} size="small" zoomable={false} />
                        </span>
                        <span className="min-w-0 flex-1 space-y-0.5">
                          <span className="block break-words font-semibold text-text-primary">
                            {[copy.name, copy.variant ? finishLabel(t, copy.variant) : null, copy.condition]
                              .filter(Boolean).join(' · ')}
                          </span>
                          <span className="block break-words text-[11px] text-text-muted">
                            {formatSortLocation(t, copy.location, { bindersById })}
                          </span>
                        </span>
                        {chosen ? <Check size={15} className="flex-shrink-0 text-green" aria-hidden="true" /> : null}
                      </button>
                    )
                  })}
                </div>
              </AnswerControl>
            ) : null}

            {model.duplicate.show ? (
              <AnswerControl control="duplicate" title={t('sortCards.answers.duplicate')}>
                <div className="grid gap-2">
                  {model.duplicate.options.map(option => {
                    const optionItem = itemsById.get(Number(option.item_id))
                    const optionName = option.name
                      || verdictsById.get(String(option.item_id))?.name
                      || answerName({ item_id: option.item_id })
                    const bits = [option.set_id, option.number].filter(Boolean).join(' · ')
                    const chosen = model.duplicate.winner != null
                      && Number(model.duplicate.winner) === Number(option.item_id)
                    return (
                      <button
                        key={option.item_id}
                        type="button"
                        disabled={saving}
                        aria-pressed={chosen}
                        onClick={() => void runChange(entry, {
                          [String(model.duplicate.question.item_id)]: {
                            duplicate_winner: option.item_id,
                          },
                        })}
                        className={`min-h-11 rounded-xl border px-3 py-2 text-left text-xs disabled:opacity-50 ${
                          chosen
                            ? 'border-2 border-green bg-green/15 text-text-primary'
                            : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                        }`}
                      >
                        <span className="block font-semibold text-text-primary">
                          {bits || fill(t('sortCards.guide.duplicateOption'), {
                            position: Number(optionItem?.position ?? 0) + 1,
                          })}
                        </span>
                        <span className="block text-[11px] text-text-muted">
                          {[optionName, option.variant ? finishLabel(t, option.variant) : null, option.condition]
                            .filter(Boolean).join(' · ')}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </AnswerControl>
            ) : null}

            {model.variant.show ? (
              <AnswerControl control="variant" title={t('sortCards.answers.finish')}>
                <div className="grid grid-cols-2 gap-2 min-[360px]:grid-cols-4">
                  {model.variant.options.map(option => {
                    const chosen = entry.variant === option
                    return (
                      <button
                        key={option}
                        type="button"
                        disabled={saving}
                        aria-pressed={chosen}
                        onClick={() => void submit({ variant: option })}
                        className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold disabled:opacity-50 ${
                          chosen
                            ? 'border-2 border-green bg-green/15 text-text-primary'
                            : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                        }`}
                      >
                        {finishLabel(t, option)}
                      </button>
                    )
                  })}
                </div>
              </AnswerControl>
            ) : null}

            {model.condition.show ? (
              <AnswerControl control="condition" title={t('sortCards.answers.condition')}>
                <div className="grid grid-cols-3 gap-2 min-[360px]:grid-cols-5">
                  {model.condition.options.map(option => {
                    const chosen = entry.condition === option
                    return (
                      <button
                        key={option}
                        type="button"
                        disabled={saving}
                        aria-pressed={chosen}
                        onClick={() => void submit({ condition: option })}
                        className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold disabled:opacity-50 ${
                          chosen
                            ? 'border-2 border-green bg-green/15 text-text-primary'
                            : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                        }`}
                      >
                        {option}
                      </button>
                    )
                  })}
                </div>
              </AnswerControl>
            ) : null}

            {model.section.show ? (
              <AnswerControl control="section" title={t('sortCards.answers.section')}>
                <div className="grid grid-cols-2 gap-1.5 min-[360px]:grid-cols-3">
                  {model.section.options.map(option => {
                    const chosen = entry.section === option
                    return (
                      <button
                        key={option}
                        type="button"
                        disabled={saving}
                        aria-pressed={chosen}
                        onClick={() => void submit({ section: option })}
                        className={`flex min-h-11 min-w-0 items-center gap-1.5 rounded-xl border px-1.5 py-1.5 text-left text-xs font-semibold disabled:opacity-50 ${
                          chosen
                            ? 'border-2 border-green bg-green/15 text-text-primary'
                            : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                        }`}
                      >
                        <span
                          className="h-2.5 w-2.5 flex-shrink-0 rounded-sm"
                          style={{ background: SORT_SECTION_COLORS[option] }}
                          aria-hidden="true"
                        />
                        <span className="min-w-0 flex-1 break-words leading-tight">
                          {sortSectionLabel(t, option)}
                        </span>
                      </button>
                    )
                  })}
                </div>
              </AnswerControl>
            ) : null}

            {model.ordered.show ? (
              <AnswerControl control="ordered" title={t('sortCards.answers.ordered')}>
                <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-3">
                  {['hold', 'after', 'skip'].map(action => {
                    const chosen = model.ordered.value === action
                    const unavailable = action === 'after' && model.ordered.afterAvailable === false
                    const label = action === 'hold'
                      ? t('sortCards.guide.orderedHold')
                      : action === 'after'
                        ? t('sortCards.guide.orderedAfter')
                        : t('sortCards.guide.orderedSkip')
                    return (
                      <button
                        key={action}
                        type="button"
                        disabled={saving || unavailable}
                        aria-pressed={chosen}
                        onClick={() => void submit({ ordered_action: action })}
                        className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold disabled:opacity-40 ${
                          chosen
                            ? 'border-2 border-green bg-green/15 text-text-primary'
                            : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                        }`}
                      >
                        {label}
                      </button>
                    )
                  })}
                </div>
                {model.ordered.afterAvailable === false ? (
                  <p className="text-[11px] text-text-muted">
                    {t('sortCards.guide.orderedAfterUnavailable')}
                  </p>
                ) : null}
              </AnswerControl>
            ) : null}

            {model.spare.show ? (
              <AnswerControl control="spare" title={t('sortCards.answers.spare')}>
                <div className="grid gap-2">
                  <button
                    type="button"
                    disabled={saving}
                    aria-pressed={model.spare.value === true}
                    onClick={() => void submit({ accept_spare: true })}
                    className={`min-h-11 rounded-xl border px-3 py-2 text-left text-xs font-semibold disabled:opacity-50 ${
                      model.spare.value === true
                        ? 'border-2 border-green bg-green/15 text-text-primary'
                        : 'border-border bg-bg-elevated text-text-primary hover:border-text-muted'
                    }`}
                  >
                    {model.spare.spare
                      ? fill(t('sortCards.guide.useSpare'), {
                        binder: binderName(t, bindersById, model.spare.spare.binder_id),
                        page: model.spare.spare.page,
                      })
                      : t('sortCards.answers.useSpare')}
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    aria-pressed={model.spare.value === false}
                    onClick={() => void submit({ accept_spare: false })}
                    className={`min-h-11 rounded-xl border px-3 py-2 text-left text-xs font-semibold disabled:opacity-50 ${
                      model.spare.value === false
                        ? 'border-2 border-green bg-green/15 text-text-primary'
                        : 'border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                    }`}
                  >
                    {fill(t('sortCards.guide.keepInBox'), {
                      box: boxName || binderName(
                        t,
                        bindersById,
                        model.spare.boxBinderId ?? view?.plan?.boxBinderId,
                      ),
                    })}
                  </button>
                </div>
              </AnswerControl>
            ) : null}

            {model.special.show ? (
              <AnswerControl control="special" title={t('sortCards.answers.special')}>
                <div className="grid grid-cols-2 gap-2">
                  {[true, false].map(value => {
                    const chosen = model.special.value === value
                    return (
                      <button
                        key={String(value)}
                        type="button"
                        disabled={saving}
                        aria-pressed={chosen}
                        onClick={() => void submit({ special: value })}
                        className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold disabled:opacity-50 ${
                          chosen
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
              </AnswerControl>
            ) : null}

            <AnswerControl control="card" title={t('sortCards.answers.card')}>
              <button
                type="button"
                disabled={saving || !item}
                data-answer-find-card="true"
                onClick={() => setFindCard(entry)}
                className="btn-secondary min-h-11 w-full justify-center text-xs disabled:opacity-50"
              >
                <Search size={14} aria-hidden="true" />
                {fill(t('sortCards.guide.changeChosenCard'), { name })}
              </button>
            </AnswerControl>
          </div>
        ) : null}
      </article>
    )
  }

  const activeError = error?.info || null
  const errorStage = activeError?.code === 'sort_answer_needs_question'
    ? sortAnswerStageForTypes(
      activeError.questionTypes,
      (() => {
        const record = verdictsById.get(String(error.itemId))
        return record?.question || null
      })(),
    )
    : null
  const errorStageKey = stageLabelKey(errorStage)

  return (
    <div data-sort-answers="true" className="mx-auto max-w-xl space-y-4 pb-6">
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-answers-back="true"
          onClick={onBack}
          className="btn-ghost min-h-11 px-3 text-xs"
        >
          <ArrowLeft size={15} aria-hidden="true" />
          {t('sortCards.answers.back')}
        </button>
      </div>
      <header className="space-y-1">
        <h1 tabIndex={-1} className="text-xl font-bold leading-tight text-text-primary">
          {t('sortCards.answers.title')}
        </h1>
        <p className="text-sm text-text-secondary">{t('sortCards.answers.subtitle')}</p>
      </header>

      <div
        role="group"
        aria-label={t('sortCards.answers.filtersLabel')}
        className="flex flex-wrap gap-1.5"
      >
        {[
          ['all', t('sortCards.answers.filterAll'), grouped.counts.all],
          ['look', t('sortCards.answers.filterLook'), grouped.counts.look],
          ['locked', t('sortCards.answers.filterLocked'), grouped.counts.locked],
        ].map(([key, label, count]) => (
          <button
            key={key}
            type="button"
            data-answers-filter={key}
            aria-pressed={filter === key}
            onClick={() => setFilter(key)}
            className={`inline-flex min-h-11 items-center gap-1 rounded-xl border px-2.5 text-xs font-semibold ${
              filter === key
                ? 'border-brand-red bg-brand-red/10 text-text-primary'
                : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
            }`}
          >
            {label}
            <span className="text-[10px] text-text-muted">{count}</span>
          </button>
        ))}
      </div>

      {activeError ? (
        <div
          role="alert"
          data-answer-error={activeError.code || 'error'}
          className="space-y-2 rounded-xl border border-brand-red/40 bg-brand-red/10 px-3 py-2 text-xs text-brand-red-light"
        >
          <p>{formatSortAnswerErrorInfo(activeError, t)}</p>
          {activeError.code === 'sort_answer_needs_question' && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                data-answer-retry-focus="true"
                onClick={() => {
                  focusToken.current += 1
                  setFocus({
                    itemId: String(error.itemId ?? ''),
                    control: sortAnswerControlForTypes(activeError.questionTypes) || 'card',
                    token: focusToken.current,
                  })
                  setExpanded(previous => ({
                    ...previous,
                    [String(error.itemId ?? '')]: true,
                  }))
                }}
                className="btn-secondary min-h-11 px-3 text-xs"
              >
                {t('sortCards.answers.showQuestion')}
              </button>
              {errorStage ? (
                <button
                  type="button"
                  data-answer-open-stage="true"
                  onClick={() => onOpenStage?.(errorStage, error.itemId)}
                  className="btn-primary min-h-11 px-3 text-xs"
                >
                  {errorStageKey
                    ? fill(t('sortCards.answers.openStage'), { stage: t(errorStageKey) })
                    : t('sortCards.answers.openStageGeneric')}
                </button>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {answers.length === 0 ? (
        <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
          {t('sortCards.answers.empty')}
        </p>
      ) : null}

      {grouped.groups.map(group => (
        <section
          key={group.key}
          data-answer-group={group.key}
          aria-label={t(group.key === 'look'
            ? 'sortCards.answers.groupLook'
            : group.key === 'locked'
              ? 'sortCards.answers.groupLocked'
              : 'sortCards.answers.groupRest')}
          className="space-y-2"
        >
          <h2 className="flex items-baseline gap-2 text-sm font-black uppercase tracking-[0.12em] text-text-primary">
            {t(group.key === 'look'
              ? 'sortCards.answers.groupLook'
              : group.key === 'locked'
                ? 'sortCards.answers.groupLocked'
                : 'sortCards.answers.groupRest')}
            <span className="text-xs font-semibold text-text-muted">{group.entries.length}</span>
          </h2>
          <div className="space-y-2">
            {group.entries.map(entry => renderEntry(entry))}
          </div>
        </section>
      ))}

      {findCard ? (
        <FindCardDialog
          jobId={jobId}
          item={itemsById.get(Number(findCard.item_id)) || findCard}
          t={t}
          onClose={() => setFindCard(null)}
          onPicked={(_updatedItem, match) => {
            const entry = findCard
            setFindCard(null)
            void runChange(entry, { [String(entry.item_id)]: { card_id: match.id } })
          }}
        />
      ) : null}
    </div>
  )
}
