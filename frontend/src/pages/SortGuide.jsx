import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Camera, Check, Loader2, RefreshCw } from 'lucide-react'
import toast from 'react-hot-toast'

import CardImage from '../components/CardImage'
import {
  beginSortJob,
  getApiErrorMessage,
  getSortBinders,
  getSortJob,
  getSortSetup,
  putSortChoices,
  resolveScanJobItem,
} from '../api/client'
import { useSettings } from '../contexts/SettingsContext'
import { useScanItemPhoto } from '../hooks/useScanItemPhoto'
import {
  chooseSortQuestions,
  finishSortQuestions,
  hasActiveSortItems,
  initialSortStage,
  nextSortStage,
  placeSortQuestions,
  previousSortStage,
  sortQuestions,
  sortVerdicts,
  stageBlocked,
  unsureSortItems,
  SORT_STAGE_STEP,
} from '../utils/sortCards'

const SECTIONS = [
  'grass', 'fire', 'water', 'lightning', 'psychic', 'fighting',
  'darkness', 'metal', 'dragon', 'colorless', 'ex', 'supporters',
  'items', 'tools', 'stadiums', 'energy',
]

const SECTION_COLORS = {
  grass: '#66bb6a', fire: '#ff6b35', water: '#4fc3f7', lightning: '#fdd835',
  psychic: '#ce93d8', fighting: '#ff7043', darkness: '#78909c',
  metal: '#b0bec5', dragon: '#9575cd', colorless: '#9e9e9e',
  ex: '#ff6b9d', supporters: '#14b8a6', items: '#5b8def',
  tools: '#38bdf8', stadiums: '#8fae3c', energy: '#b0b4c0',
}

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

function sectionLabel(t, key) {
  return key ? t(`sortCards.sections.${key}`) : '–'
}

function binderName(t, bindersById, binderId) {
  return bindersById.get(Number(binderId))?.name || t('sortCards.start.chooseBinder')
}

function locationText(t, bindersById, location) {
  if (!location || !location.kind) return t('sortCards.guide.copyNoBinder')
  if (location.kind === 'pocket') {
    return fill(t('sortCards.guide.copyPage'), {
      page: location.page,
      slot: location.slot,
      binder: binderName(t, bindersById, location.binder_id),
    })
  }
  if (location.kind === 'not_placed') {
    return fill(t('sortCards.guide.copyNotPlaced'), {
      binder: binderName(t, bindersById, location.binder_id),
    })
  }
  if (location.kind === 'protected') {
    return fill(t('sortCards.guide.copyProtected'), {
      binder: binderName(t, bindersById, location.binder_id),
    })
  }
  if (location.kind === 'real_deck') {
    return fill(t('sortCards.guide.copyRealDeck'), {
      binder: binderName(t, bindersById, location.binder_id),
    })
  }
  return t('sortCards.guide.copyNoBinder')
}

function placeText(t, bindersById, record) {
  const place = record?.place
  if (record?.verdict === 'swap') {
    const location = place?.location
    if (!location || !location.kind || location.kind === 'none') {
      return t('sortCards.guide.placeSwapNoBinder')
    }
    if (location.kind === 'pocket') {
      return fill(t('sortCards.guide.placeSwapPocket'), {
        binder: binderName(t, bindersById, location.binder_id),
        page: location.page,
        slot: location.slot,
      })
    }
    if (location.kind === 'not_placed') {
      return fill(t('sortCards.guide.placeSwapNotPlaced'), {
        binder: binderName(t, bindersById, location.binder_id),
      })
    }
    return locationText(t, bindersById, location)
  }
  if (!place || place.source === 'swap') return t('sortCards.guide.placeFull')
  if (place.binder_id == null || place.page == null) return t('sortCards.guide.placeNoBinder')
  const slots = Array.isArray(place.slots) ? place.slots : []
  const name = binderName(t, bindersById, place.binder_id)
  if (slots.length === 1) {
    return fill(t('sortCards.guide.placeFor'), {
      binder: name, page: place.page, slot: slots[0],
    })
  }
  return fill(t('sortCards.guide.placeForSlots'), {
    binder: name, page: place.page, slots: slots.join(', '),
  })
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
  }[verdict] || t('sortCards.guide.verdictAsk')
}

function StepHeader({ step, title, subtitle }) {
  const { t } = useSettings()
  return (
    <header className="space-y-2">
      <div className="flex items-center gap-2">
        <div className="flex flex-1 gap-1" aria-hidden="true">
          {[1, 2, 3, 4, 5, 6].map(number => (
            <span
              key={number}
              className={`h-1.5 flex-1 rounded-full ${number <= step ? 'bg-brand-red' : 'bg-border'}`}
            />
          ))}
        </div>
        <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-text-muted">
          {fill(t('sortCards.guide.stepOf'), { step })}
        </span>
      </div>
      <div className="space-y-1">
        <h1 tabIndex={-1} className="text-xl font-bold leading-tight text-text-primary">{title}</h1>
        {subtitle ? <p className="text-sm text-text-secondary">{subtitle}</p> : null}
      </div>
    </header>
  )
}

function PhotoThumb({ jobId, item, label }) {
  const photo = useScanItemPhoto(jobId, item)
  return (
    <div
      role="img"
      aria-label={label}
      className="grid h-24 w-[74px] flex-shrink-0 place-items-center overflow-hidden rounded-xl border border-border bg-bg-primary/60"
    >
      {photo.url && photo.status === 'ready' ? (
        <img src={photo.url} alt="" className="h-full w-full object-contain" />
      ) : photo.status === 'loading' ? (
        <span className="unified-card-skeleton block h-full w-full" />
      ) : (
        <Camera size={18} className="text-text-muted" aria-hidden />
      )}
    </div>
  )
}

function GuideFooter({ back, next, nextDisabled, nextLabel, note }) {
  const { t } = useSettings()
  return (
    <footer className="sticky bottom-0 -mx-4 mt-4 border-t border-border bg-bg-primary/95 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur">
      {note ? <p className="mb-2 text-center text-xs text-text-muted">{note}</p> : null}
      <div className="flex gap-2">
        {back ? (
          <button
            type="button"
            onClick={back.onClick}
            disabled={back.disabled}
            className="btn-secondary min-h-12 flex-1 justify-center"
          >
            <ArrowLeft size={16} aria-hidden />
            {t('sortCards.guide.back')}
          </button>
        ) : null}
        {next ? (
          <button
            type="button"
            onClick={next}
            disabled={nextDisabled}
            className="btn-primary min-h-12 flex-[2] justify-center"
          >
            {nextLabel || t('sortCards.guide.continue')}
          </button>
        ) : null}
      </div>
    </footer>
  )
}

export default function SortGuide() {
  const { t } = useSettings()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { jobId: rawJobId } = useParams()
  const [searchParams] = useSearchParams()
  const jobId = Number(rawJobId)
  const validJobId = Number.isInteger(jobId) && jobId > 0
  const requestedStage = searchParams.get('finish') === '1' ? 'check' : null

  const [starting, setStarting] = useState(true)
  const [block, setBlock] = useState(null) // {kind, message, openId}
  const [stage, setStage] = useState(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!validJobId) {
      setBlock({ kind: 'not_found' })
      setStarting(false)
      return undefined
    }
    let active = true
    setStarting(true)
    beginSortJob(jobId)
      .then(view => {
        if (!active) return
        queryClient.setQueryData(['sort-job', jobId], view)
        setStarting(false)
      })
      .catch(error => {
        if (!active) return
        const status = error?.response?.status
        const detail = error?.response?.data?.detail
        if (status === 404) {
          setBlock({ kind: 'not_found' })
        } else if (status === 409 && detail?.code === 'sort_open_exists') {
          setBlock({ kind: 'open_conflict', openId: detail.job_id })
        } else if (status === 409 && detail?.code === 'sort_job_closed') {
          setBlock({ kind: 'closed' })
        } else if (detail && typeof detail === 'object' && detail.message) {
          setBlock({ kind: 'error', message: detail.message })
        } else {
          setBlock({ kind: 'error', message: getApiErrorMessage(error, t('sortCards.guide.loadFailed')) })
        }
        setStarting(false)
      })
    return () => { active = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jobId, validJobId])

  const viewQuery = useQuery({
    queryKey: ['sort-job', jobId],
    queryFn: () => getSortJob(jobId),
    enabled: validJobId && !starting && !block,
    retry: false,
    staleTime: 0,
    refetchInterval: query => (
      hasActiveSortItems(query.state.data?.items) ? 2000 : false
    ),
  })
  const bindersQuery = useQuery({
    queryKey: ['sort-binders'],
    queryFn: getSortBinders,
    retry: false,
  })
  const setupQuery = useQuery({
    queryKey: ['sort-setup'],
    queryFn: getSortSetup,
    retry: false,
  })

  const view = viewQuery.data
  const bindersById = useMemo(() => new Map(
    (Array.isArray(bindersQuery.data?.binders) ? bindersQuery.data.binders : [])
      .map(binder => [binder.id, binder]),
  ), [bindersQuery.data])
  const setup = setupQuery.data || {}
  const holdName = binderName(t, bindersById, setup.holdBinderId)

  useEffect(() => {
    if (view && stage === null) setStage(initialSortStage(view, requestedStage))
  }, [view, stage, requestedStage])

  async function submitChoices(choices, nextStageValue = null) {
    if (!view || saving) return null
    setSaving(true)
    try {
      const updated = await putSortChoices(jobId, view.rev, choices)
      queryClient.setQueryData(['sort-job', jobId], updated)
      if (nextStageValue) setStage(nextStageValue)
      return updated
    } catch (error) {
      if (error?.response?.status === 409 && error?.response?.data?.detail?.code === 'stale_rev') {
        await viewQuery.refetch()
      }
      toast.error(getApiErrorMessage(error, t('sortCards.guide.answerFailed')))
      return null
    } finally {
      setSaving(false)
    }
  }

  async function skipItem(item) {
    if (saving) return
    setSaving(true)
    try {
      await resolveScanJobItem(jobId, item.id, null, {
        reviewGroup: item.matches?.length ? 'needsReview' : 'failed',
      })
      await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
      await viewQuery.refetch()
    } catch (error) {
      toast.error(getApiErrorMessage(error, t('sortCards.guide.answerFailed')))
    } finally {
      setSaving(false)
    }
  }

  function goStage(next) {
    void submitChoices({ _stage: next }, next)
  }

  if (starting) {
    return (
      <div className="mx-auto max-w-xl px-1 py-10 text-center space-y-3" role="status">
        <Loader2 size={26} className="mx-auto animate-spin text-brand-red" aria-hidden />
        <p className="text-sm text-text-secondary">{t('sortCards.guide.loading')}</p>
      </div>
    )
  }

  if (block) {
    if (block.kind === 'open_conflict') {
      return (
        <div className="mx-auto max-w-xl space-y-4 pb-6">
          <StepHeader step={2} title={t('sortCards.guide.openConflictTitle')} subtitle={t('sortCards.guide.openConflictBody')} />
          <div className="flex flex-col gap-2">
            <button
              type="button"
              className="btn-primary min-h-12 justify-center"
              onClick={() => navigate(`/sort/${block.openId}`)}
            >
              {t('sortCards.guide.continueOpen')}
            </button>
            <button
              type="button"
              className="btn-secondary min-h-12 justify-center"
              onClick={() => navigate(`/sort/${block.openId}?finish=1`)}
            >
              {t('sortCards.guide.finishOpen')}
            </button>
            <Link to="/sort" className="btn-ghost min-h-11 justify-center">
              {t('sortCards.guide.backToSort')}
            </Link>
          </div>
        </div>
      )
    }
    const message = block.kind === 'not_found'
      ? t('sortCards.guide.notFound')
      : block.kind === 'closed'
        ? t('sortCards.guide.closedTitle')
        : block.message || t('sortCards.guide.loadFailed')
    return (
      <div className="mx-auto max-w-xl space-y-3 py-6 text-center">
        <p role="alert" className="text-sm text-text-secondary">{message}</p>
        <div className="flex justify-center gap-2">
          <Link to="/sort" className="btn-secondary min-h-11 justify-center">
            {t('sortCards.guide.backToSort')}
          </Link>
          <button
            type="button"
            className="btn-primary min-h-11"
            onClick={() => {
              setBlock(null)
              setStarting(true)
              beginSortJob(jobId).then(data => {
                queryClient.setQueryData(['sort-job', jobId], data)
                setStarting(false)
              }).catch(() => setStarting(false))
            }}
          >
            <RefreshCw size={15} aria-hidden />
            {t('sortCards.guide.retry')}
          </button>
        </div>
      </div>
    )
  }

  if (viewQuery.isLoading && !view) {
    return (
      <div className="mx-auto max-w-xl px-1 py-10 text-center space-y-3" role="status">
        <Loader2 size={26} className="mx-auto animate-spin text-brand-red" aria-hidden />
        <p className="text-sm text-text-secondary">{t('sortCards.guide.loading')}</p>
      </div>
    )
  }

  if (viewQuery.isError && !view) {
    return (
      <div className="mx-auto max-w-xl space-y-3 py-6 text-center">
        <p role="alert" className="text-sm text-text-secondary">{t('sortCards.guide.loadFailed')}</p>
        <div className="flex justify-center gap-2">
          <Link to="/sort" className="btn-secondary min-h-11 justify-center">
            {t('sortCards.guide.backToSort')}
          </Link>
          <button type="button" className="btn-primary min-h-11" onClick={() => void viewQuery.refetch()}>
            {t('sortCards.guide.retry')}
          </button>
        </div>
      </div>
    )
  }

  if (!view) return null

  const items = Array.isArray(view.items) ? view.items : []
  const active = hasActiveSortItems(items)
  const processingDone = items.filter(item => ['done', 'failed'].includes(item?.status)).length
  const currentStage = stage || initialSortStage(view, requestedStage)
  const choices = view.choices && typeof view.choices === 'object' ? view.choices : {}
  const unsure = unsureSortItems(items, choices)
  const finishQuestions = finishSortQuestions(view)
  const chooseQuestions = chooseSortQuestions(view)
  const placeQuestions = placeSortQuestions(view)
  const verdicts = sortVerdicts(view)
  const duplicateQuestions = sortQuestions(view, ['duplicate'])
  const chooseCards = verdicts.filter(record => (
    record.reason !== 'duplicate'
    && !['finish', 'duplicate'].includes(record.question)
    && (Array.isArray(record.copies) && record.copies.length > 0
      || ['swap', 'keep', 'same', 'keep_both'].includes(record.verdict))
  ))
  const placeCards = verdicts.filter(record => ['new', 'swap', 'keep_both'].includes(record.verdict))

  const backToSort = (
    <div className="flex items-center gap-2">
      <Link to="/sort" className="btn-ghost min-h-11 px-3 text-xs">
        <ArrowLeft size={15} aria-hidden />
        {t('sortCards.guide.backToSort')}
      </Link>
    </div>
  )

  if (active) {
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={1}
          title={t('sortCards.guide.processingTitle')}
          subtitle={fill(t('sortCards.guide.processingSubtitle'), {
            done: processingDone, total: items.length,
          })}
        />
        <div className="rounded-2xl border border-border bg-bg-card p-6 text-center" role="status">
          <Loader2 size={28} className="mx-auto animate-spin text-brand-red" aria-hidden />
          <div className="mx-auto mt-4 h-2 w-full max-w-xs overflow-hidden rounded-full bg-border">
            <div
              className="h-full rounded-full bg-brand-red transition-all"
              style={{ width: `${items.length ? Math.round((processingDone / items.length) * 100) : 0}%` }}
            />
          </div>
        </div>
      </div>
    )
  }

  if (currentStage === 'which_card') {
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.which_card}
          title={t('sortCards.guide.whichCardTitle')}
          subtitle={t('sortCards.guide.whichCardSubtitle')}
        />
        {unsure.length === 0 ? (
          <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
            {t('sortCards.guide.whichCardEmpty')}
          </p>
        ) : (
          <div className="space-y-3">
            {unsure.map(item => {
              const matches = Array.isArray(item.matches) ? item.matches : []
              const number = Number(item.position ?? 0) + 1
              return (
                <article key={item.id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-3">
                  <div className="flex gap-3">
                    <PhotoThumb
                      jobId={jobId}
                      item={item}
                      label={fill(t('sortCards.guide.photoNumber'), { number })}
                    />
                    <div className="min-w-0 flex-1 space-y-1">
                      <p className="text-xs font-bold uppercase tracking-[0.12em] text-text-muted">
                        {fill(t('sortCards.guide.photoNumber'), { number })}
                      </p>
                      {matches.length === 0 ? (
                        <p className="text-xs text-text-secondary">{t('sortCards.guide.noCandidates')}</p>
                      ) : (
                        <div className="space-y-1.5">
                          {matches.slice(0, 4).map((match, index) => (
                            <button
                              key={`${match.id || index}`}
                              type="button"
                              disabled={saving}
                              onClick={() => void submitChoices({
                                [String(item.id)]: { card_id: match.id },
                              })}
                              className="flex min-h-11 w-full items-center gap-2 rounded-xl border border-border bg-bg-elevated px-2 py-1.5 text-left hover:border-text-muted disabled:opacity-50"
                            >
                              <span className="h-12 w-9 flex-shrink-0 overflow-hidden rounded-md border border-white/10 bg-bg-primary/60">
                                {match.image ? (
                                  <CardImage src={match.image} alt="" className="h-full w-full object-contain" compactError />
                                ) : null}
                              </span>
                              <span className="min-w-0 flex-1">
                                <span className="block truncate text-sm font-semibold text-text-primary">
                                  {match.name || match.tcg_card_id}
                                </span>
                                <span className="block truncate text-[11px] text-text-secondary">
                                  {[match.set, match.number ? `#${match.number}` : null].filter(Boolean).join(' · ')}
                                </span>
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Link to={`/scans/${jobId}`} className="btn-secondary min-h-11 flex-1 justify-center text-xs">
                      {t('sortCards.guide.openReview')}
                    </Link>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void skipItem(item)}
                      className="btn-ghost min-h-11 flex-1 justify-center text-xs"
                    >
                      {saving ? t('sortCards.guide.skipping') : t('sortCards.guide.skipPhoto')}
                    </button>
                  </div>
                </article>
              )
            })}
          </div>
        )}
        <GuideFooter
          next={() => goStage(nextSortStage('which_card'))}
          nextDisabled={saving || stageBlocked(view, 'which_card')}
          nextLabel={t('sortCards.guide.continue')}
        />
      </div>
    )
  }

  if (currentStage === 'finish') {
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.finish}
          title={t('sortCards.guide.finishTitle')}
          subtitle={t('sortCards.guide.finishSubtitle')}
        />
        {finishQuestions.length === 0 ? (
          <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
            {t('sortCards.guide.finishEmpty')}
          </p>
        ) : (
          <div className="space-y-3">
            {finishQuestions.map(question => (
              <article key={question.id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
                <h2 className="text-sm font-semibold text-text-primary">
                  {fill(t('sortCards.guide.finishQuestion'), {
                    name: verdicts.find(record => record.item_id === question.item_id)?.name
                      || t('sortCards.guide.photoNumber', { number: '' }),
                  })}
                </h2>
                <div className="grid grid-cols-2 gap-2">
                  {(question.options || []).map(option => (
                    <button
                      key={option.variant}
                      type="button"
                      disabled={saving}
                      onClick={() => void submitChoices({
                        [String(question.item_id)]: { variant: option.variant },
                      })}
                      className="min-h-11 rounded-xl border border-border bg-bg-elevated px-3 py-2 text-left text-xs font-semibold text-text-secondary hover:border-text-muted disabled:opacity-50"
                    >
                      <span className="block text-sm text-text-primary">
                        {finishLabel(t, option.variant)}
                      </span>
                      <span className="block text-[11px] font-normal text-text-muted">
                        {verdictLabel(t, option.verdict)}
                      </span>
                    </button>
                  ))}
                </div>
              </article>
            ))}
          </div>
        )}
        <GuideFooter
          back={{
            onClick: () => goStage(previousSortStage('finish')),
            disabled: saving,
          }}
          next={() => goStage(nextSortStage('finish'))}
          nextDisabled={saving || stageBlocked(view, 'finish')}
        />
      </div>
    )
  }

  if (currentStage === 'choose') {
    const decisionButtons = (record, options) => (
      <div className="grid gap-2 sm:grid-cols-2">
        {options.map(option => (
          <button
            key={option.decision}
            type="button"
            disabled={saving}
            aria-pressed={options.length === 1}
            onClick={() => void submitChoices({
              [String(record.item_id)]: { decision: option.decision },
            })}
            className="min-h-11 rounded-xl border border-border bg-bg-elevated px-3 py-2 text-xs font-semibold text-text-secondary hover:border-text-muted disabled:opacity-50"
          >
            {option.label}
          </button>
        ))}
      </div>
    )
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.choose}
          title={duplicateQuestions.length && chooseCards.length === 0
            ? t('sortCards.guide.chooseTitle')
            : chooseCards.length
              ? t('sortCards.guide.chooseTitle')
              : t('sortCards.guide.chooseEmpty')}
          subtitle={chooseCards.length
            ? (chooseCards[0]?.copies?.length
              ? fill(t('sortCards.guide.chooseTitleCopies'), { name: chooseCards[0].name })
              : null)
            : null}
        />

        {duplicateQuestions.map(question => {
          const record = verdicts[String(question.item_id)]
          return (
            <article key={question.id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
              <div>
                <h2 className="text-sm font-semibold text-text-primary">
                  {fill(t('sortCards.guide.duplicateTitle'), {
                    name: record?.name || t('sortCards.guide.newCard'),
                  })}
                </h2>
                <p className="text-xs text-text-secondary">
                  {fill(t('sortCards.guide.duplicateSubtitle'), { binder: holdName })}
                </p>
              </div>
              <div className="grid gap-2">
                {(question.options || []).map(option => {
                  const item = items.find(entry => entry.id === option.item_id)
                  return (
                    <button
                      key={option.item_id}
                      type="button"
                      disabled={saving}
                      onClick={() => void submitChoices({
                        [String(question.item_id)]: { duplicate_winner: option.item_id },
                      })}
                      className="min-h-11 rounded-xl border border-border bg-bg-elevated px-3 py-2 text-left text-xs font-semibold text-text-secondary hover:border-text-muted disabled:opacity-50"
                    >
                      <span className="block text-sm text-text-primary">
                        {fill(t('sortCards.guide.duplicateOption'), { position: Number(item?.position ?? 0) + 1 })}
                      </span>
                      <span className="block text-[11px] font-normal text-text-muted">
                        {[option.variant ? finishLabel(t, option.variant) : null, option.condition]
                          .filter(Boolean).join(' · ')}
                      </span>
                    </button>
                  )
                })}
              </div>
            </article>
          )
        })}

        {chooseCards.map(record => {
          const question = chooseQuestions.find(entry => entry.item_id === record.item_id && entry.type !== 'duplicate')
          const decisionMap = {
            swap: t('sortCards.guide.decisionSwap'),
            keep: t('sortCards.guide.decisionKeep'),
            keep_both: t('sortCards.guide.decisionKeepBoth'),
          }
          return (
            <article key={record.item_id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
              <div className="flex items-start justify-between gap-2">
                <h2 className="min-w-0 break-words text-sm font-semibold text-text-primary">
                  {record.name}
                </h2>
                <span className="flex-shrink-0 rounded-full border border-border bg-bg-elevated px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-text-secondary">
                  {verdictLabel(t, record.verdict)}
                </span>
              </div>
              <div className="flex flex-wrap gap-1.5 text-[11px] text-text-secondary">
                <span className="rounded-full border border-border bg-bg-primary px-2 py-0.5">
                  {record.rarity || '—'}
                </span>
                <span className="rounded-full border border-border bg-bg-primary px-2 py-0.5">
                  {finishLabel(t, record.variant)}
                </span>
                <span className="rounded-full border border-border bg-bg-primary px-2 py-0.5">
                  {record.condition}
                </span>
              </div>

              {question?.type === 'choose_copy' ? (
                <div className="space-y-2">
                  <p className="text-xs text-text-secondary">{t('sortCards.guide.chooseTitleCopies').replace('{name}', record.name)}</p>
                  <div className="space-y-2">
                    {(question.options || []).map(copyItem => (
                      <button
                        key={copyItem.copy_id}
                        type="button"
                        disabled={saving}
                        onClick={() => void submitChoices({
                          [String(record.item_id)]: {
                            copy_id: copyItem.copy_id,
                            decision: 'swap',
                          },
                        })}
                        className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl border border-border bg-bg-elevated px-3 py-2 text-left text-xs hover:border-text-muted disabled:opacity-50"
                      >
                        <span className="min-w-0">
                          <span className="block truncate text-sm font-semibold text-text-primary">
                            {copyItem.variant} · {copyItem.condition}
                          </span>
                          <span className="block truncate text-[11px] text-text-secondary">
                            {locationText(t, bindersById, copyItem.location)}
                          </span>
                        </span>
                        <span className="flex-shrink-0 font-semibold text-brand-red">
                          {t('sortCards.guide.decisionTakeThis')}
                        </span>
                      </button>
                    ))}
                  </div>
                  {decisionButtons(record, [
                    { decision: 'keep', label: t('sortCards.guide.decisionKeep') },
                    { decision: 'keep_both', label: t('sortCards.guide.decisionKeepBoth') },
                  ])}
                </div>
              ) : (
                <div className="space-y-2">
                  <div className="rounded-xl border border-border bg-bg-primary/60 p-2.5">
                    <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-text-muted">
                      {t('sortCards.guide.yours')}
                    </p>
                    <div className="mt-1 space-y-1">
                      {(record.copies || []).slice(0, 3).map(copyItem => (
                        <p key={copyItem.copy_id} className="text-xs text-text-secondary">
                          {[copyItem.variant, copyItem.rarity, copyItem.condition]
                            .filter(Boolean).join(' · ')}
                          {' — '}
                          {locationText(t, bindersById, copyItem.location)}
                        </p>
                      ))}
                    </div>
                  </div>
                  {question?.type === 'compare' || question?.type === 'keep_both'
                    ? decisionButtons(record, [
                      ...(question.type === 'compare'
                        ? [{ decision: 'swap', label: t('sortCards.guide.decisionSwap') }]
                        : []),
                      { decision: 'keep', label: t('sortCards.guide.decisionKeep') },
                      { decision: 'keep_both', label: question.type === 'keep_both'
                        ? t('sortCards.guide.decisionKeepThisToo')
                        : t('sortCards.guide.decisionKeepBoth') },
                    ])
                    : decisionButtons(record, [
                      { decision: 'swap', label: t('sortCards.guide.decisionSwap') },
                      { decision: 'keep', label: t('sortCards.guide.decisionKeep') },
                      { decision: 'keep_both', label: t('sortCards.guide.decisionKeepBoth') },
                    ])}
                  {!question && decisionMap[record.verdict] ? (
                    <p className="flex items-center gap-1 text-[11px] text-text-muted">
                      <Check size={13} aria-hidden />
                      {decisionMap[record.verdict]}
                    </p>
                  ) : null}
                </div>
              )}
            </article>
          )
        })}

        <GuideFooter
          back={{
            onClick: () => goStage(previousSortStage('choose')),
            disabled: saving,
          }}
          next={() => goStage(nextSortStage('choose'))}
          nextDisabled={saving || stageBlocked(view, 'choose')}
        />
      </div>
    )
  }

  if (currentStage === 'place') {
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.place}
          title={t('sortCards.guide.placeTitle')}
          subtitle={t('sortCards.guide.placeSubtitle')}
        />
        {placeQuestions.map(question => (
          <article key={question.id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
            <h2 className="text-sm font-semibold text-text-primary">
              {fill(t('sortCards.guide.sectionQuestion'), { name: question.name || t('sortCards.guide.newCard') })}
            </h2>
            <div
              className="grid grid-cols-3 gap-1.5"
              role="group"
              aria-label={fill(t('sortCards.guide.sectionQuestion'), { name: question.name || '' })}
            >
              {SECTIONS.map(key => (
                <button
                  key={key}
                  type="button"
                  disabled={saving}
                  onClick={() => void submitChoices({
                    [String(question.item_id)]: { section: key },
                  })}
                  className="flex min-h-11 min-w-0 items-center gap-2 rounded-xl border border-border bg-bg-elevated px-2 py-1.5 text-left text-xs font-semibold text-text-secondary hover:border-text-muted disabled:opacity-50"
                >
                  <span
                    className="h-2.5 w-2.5 flex-shrink-0 rounded-sm"
                    style={{ background: SECTION_COLORS[key] }}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 truncate">{sectionLabel(t, key)}</span>
                </button>
              ))}
            </div>
          </article>
        ))}

        {placeCards.length === 0 && placeQuestions.length === 0 ? (
          <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
            {t('sortCards.guide.placeEmpty')}
          </p>
        ) : (
          <div className="space-y-2">
            {placeCards.map(record => (
              <article key={record.item_id} className="rounded-2xl border border-border bg-bg-card p-3">
                <div className="flex items-start justify-between gap-2">
                  <h2 className="min-w-0 break-words text-sm font-semibold text-text-primary">
                    {record.name}
                  </h2>
                  <span className="flex-shrink-0 rounded-full border border-border bg-bg-elevated px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-text-secondary">
                    {verdictLabel(t, record.verdict)}
                  </span>
                </div>
                <p className="mt-1 text-xs text-text-secondary">
                  {placeText(t, bindersById, record)}
                </p>
              </article>
            ))}
          </div>
        )}

        <GuideFooter
          back={{
            onClick: () => goStage(previousSortStage('place')),
            disabled: saving,
          }}
          next={() => goStage(nextSortStage('place'))}
          nextDisabled={saving || stageBlocked(view, 'place')}
        />
      </div>
    )
  }

  const newCards = verdicts.filter(record => record.verdict === 'new' && record.place)
  const keepBoth = verdicts.filter(record => record.verdict === 'keep_both')
  const swaps = verdicts.filter(record => record.verdict === 'swap')
  const unplaced = verdicts.filter(record => (
    ['new', 'keep_both'].includes(record.verdict) && !record.place
  ))
  const staying = verdicts.filter(record => ['keep', 'same', 'stay'].includes(record.verdict))
  const summaryGroups = [
    { key: 'new', title: t('sortCards.guide.checkNew'), records: newCards },
    { key: 'keepBoth', title: t('sortCards.guide.checkKeepBoth'), records: keepBoth },
    { key: 'swap', title: t('sortCards.guide.checkSwap'), records: swaps },
    { key: 'unplaced', title: t('sortCards.guide.checkUnplaced'), records: unplaced },
  ]

  const stayingReason = record => {
    if (record.reason === 'duplicate') return t('sortCards.guide.stayReasonDuplicate')
    if (record.verdict === 'same') return t('sortCards.guide.stayReasonSame')
    return t('sortCards.guide.stayReasonKeep')
  }

  return (
    <div className="mx-auto max-w-xl space-y-4 pb-6">
      {backToSort}
      <StepHeader
        step={SORT_STAGE_STEP.check}
        title={t('sortCards.guide.checkTitle')}
        subtitle={fill(t('sortCards.guide.checkSubtitle'), {
          count: items.length,
          binder: holdName,
        })}
      />
      {summaryGroups.map(group => group.records.length === 0 ? null : (
        <section key={group.key} className="space-y-2">
          <h2 className="flex items-baseline gap-2 text-sm font-black uppercase tracking-[0.12em] text-text-primary">
            {group.title}
            <span className="text-xs font-semibold text-text-muted">{group.records.length}</span>
          </h2>
          <div className="space-y-2">
            {group.records.map(record => (
              <div key={record.item_id} className="rounded-2xl border border-border bg-bg-card p-3">
                <p className="text-sm font-semibold text-text-primary">{record.name}</p>
                <p className="text-xs text-text-secondary">
                  {placeText(t, bindersById, record)}
                </p>
              </div>
            ))}
          </div>
        </section>
      ))}
      {staying.length > 0 && (
        <section className="space-y-2">
          <h2 className="flex items-baseline gap-2 text-sm font-black uppercase tracking-[0.12em] text-text-primary">
            {fill(t('sortCards.guide.checkStay'), { binder: holdName })}
            <span className="text-xs font-semibold text-text-muted">{staying.length}</span>
          </h2>
          <div className="space-y-2">
            {staying.map(record => (
              <div key={record.item_id} className="rounded-2xl border border-border bg-bg-card p-3">
                <p className="text-sm font-semibold text-text-primary">{record.name}</p>
                <p className="text-xs text-text-secondary">{stayingReason(record)}</p>
              </div>
            ))}
          </div>
        </section>
      )}
      <GuideFooter
        back={{
          onClick: () => goStage(previousSortStage('check')),
          disabled: saving,
        }}
        next={() => {}}
        nextDisabled
        nextLabel={t('sortCards.guide.checkNextDisabled')}
        note={t('sortCards.guide.checkNextNote')}
      />
    </div>
  )
}
