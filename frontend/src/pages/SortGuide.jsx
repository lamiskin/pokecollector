import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, Camera, Check, Loader2, RefreshCw, Trash2 } from 'lucide-react'
import toast from 'react-hot-toast'

import { uploadScanFallbackPhoto } from '../components/CardScanner'
import ImageZoomOverlay from '../components/ImageZoomOverlay'
import Modal from '../components/ui/Modal'
import SortSpreadBoard from '../components/sort/SortSpreadBoard'
import SortReviewScreen from '../components/sort/SortReviewScreen'
import SortSections from './SortSections'
import { SortThumbnail, useCatalogueArt } from '../components/SortArtwork'
import {
  beginSortJob,
  closeSortJob,
  createSortPlan,
  getApiErrorMessage,
  getSortBinders,
  getSortJob,
  getSortSetup,
  postSortTick,
  postSortTicks,
  putSortChoices,
  reopenScanJobItem,
  resolveAndAddScanJobItem,
  resolveScanJobItem,
  retryScanJobItem,
} from '../api/client'
import { useConfirmDialog } from '../contexts/ConfirmDialogContext'
import { useSettings } from '../contexts/SettingsContext'
import { fetchScanPhotoToKeep, useScanItemPhoto } from '../hooks/useScanItemPhoto'
import {
  invalidateBinderState,
  invalidateCardState,
  invalidateCollectionPhotoState,
} from '../utils/queryInvalidation'
import {
  hasActiveSortItems,
  isStayingSortRecord,
  orderedHoldSortRecord,
  sortFilingPayload,
  sortItemsToFile,
  sortVerdicts,
  SORT_ACTIVE_STATUSES,
} from '../utils/sortCards'
import { tickSet } from '../utils/sortOrganise'
import { adaptGuideTasks, planSpreadTicks, spreadUntickTaskIds } from '../utils/sortSpreads'
import { formatSortAnswerErrorInfo, sortAnswerErrorInfo } from '../utils/sortAnswers'
import { formatPlaceText } from '../utils/sortPlace'
import { buildSortPiles, pileEntryCheckKey, pileEntryCounts } from '../utils/sortPiles'
import {
  formatSortLocation,
  formatSortPage,
  formatSortPocket,
} from '../utils/sortLocation'
import {
  REVIEW_STEP_LABELS,
  REVIEW_STEP_NUMBER,
  REVIEW_STEP_TOTAL,
  initialReviewStep,
  answerChoices,
  continueAnywayPlan,
  mergeChoicePatches,
  questionDismissesOnSkip,
  questionSuggestion,
  questionUnanswered,
  reviewChoices,
  reviewItemSkipped,
  reviewItems,
  reviewQuestionStats,
  reviewQuestions,
  skippedQuestionChoices,
} from '../utils/sortReview'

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

function binderName(t, bindersById, binderId) {
  return bindersById.get(Number(binderId))?.name || t('sortCards.start.chooseBinder')
}

function locationText(t, bindersById, location) {
  return formatSortLocation(t, location, { bindersById })
}

function boxReasonText(t, bindersById, record, fallbackBox) {
  const boxBinder = record?.box_binder_id != null
    ? bindersById.get(Number(record.box_binder_id))
    : null
  const box = boxBinder?.name || fallbackBox
  switch (record?.box_reason) {
    case 'blocked':
      return fill(t('sortCards.guide.placeBlocked'), { box })
    case 'lone':
      return fill(t('sortCards.guide.placeBoxLone'), { box })
    case 'declined':
      return fill(t('sortCards.guide.placeBoxDeclined'), { box })
    case 'swap_copy_missing':
      return fill(t('sortCards.guide.placeBoxSwapMissing'), { box })
    case 'full':
      return fill(t('sortCards.guide.placeBoxFull'), { box })
    default:
      return fill(t('sortCards.guide.placeBox'), { box })
  }
}

function placeText(t, bindersById, record, { places = {}, choices = {}, boxName = '', holdName = '' } = {}) {
  if (record?.question === 'colour') return t('sortCards.guide.colourFirst')
  const ordered = record?.ordered
  const place = record?.place
  if (record?.box_reason && !place) {
    return boxReasonText(t, bindersById, record, boxName || holdName)
  }
  const orderedLocation = ordered && ordered.page != null && ordered.slot != null
    ? formatSortPocket(
      t,
      binderName(t, bindersById, ordered.binder_id),
      ordered.page,
      ordered.slot,
    )
    : formatSortLocation(t, ordered, { bindersById })
  if (ordered && ordered.upgrade) {
    return fill(t('sortCards.guide.placeOrderedUpgrade'), {
      label: ordered.label || `${ordered.dex}`,
      location: orderedLocation,
      hold: holdName || boxName,
    })
  }
  if (ordered && ordered.action === 'hold') {
    return fill(t('sortCards.guide.placeOrderedHold'), {
      binder: holdName || boxName,
    })
  }
  if (ordered && !place && ordered.action !== 'hold') {
    return fill(t('sortCards.guide.placeOrderedAsk'), {
      label: ordered.label || `${ordered.dex}`,
      location: orderedLocation,
    })
  }
  if (ordered && place) {
    return fill(t('sortCards.guide.placeOrdered'), {
      label: ordered.label || `${ordered.dex}`,
      location: formatSortPocket(
        t,
        binderName(t, bindersById, place.binder_id),
        place.page,
        place.slot ?? (place.slots || [])[0],
      ),
    })
  }
  if (record?.verdict === 'swap') {
    const location = place?.location
    if (!location || !location.kind || location.kind === 'none') {
      return t('sortCards.guide.placeSwapNoBinder')
    }
    if (location.kind === 'pocket') {
      return fill(t('sortCards.guide.placeSwapPocket'), {
        location: formatSortPocket(
          t,
          binderName(t, bindersById, location.binder_id),
          location.page,
          location.slot,
        ),
      })
    }
    if (location.kind === 'not_placed') {
      return fill(t('sortCards.guide.placeSwapNotPlaced'), {
        location: formatSortLocation(t, location, { bindersById }),
      })
    }
    if (location.kind === 'box') {
      return fill(t('sortCards.guide.placeSwapBox'), {
        location: formatSortLocation(t, location, { bindersById }),
      })
    }
    return locationText(t, bindersById, location)
  }
  if (!place || place.source === 'swap') {
    const unitResult = places[record?.unit_key] || {}
    const choice = choices[String(record?.item_id)] || {}
    if (unitResult.full && unitResult.spare) {
      if (choice.accept_spare === true) {
        return fill(t('sortCards.guide.placeSpareAccepted'), {
          location: formatSortPage(
            t,
            binderName(t, bindersById, unitResult.spare.binder_id),
            unitResult.spare.page,
          ),
        })
      }
      return fill(t('sortCards.guide.placeBox'), { box: boxName || holdName })
    }
    if (unitResult.blocked_by) {
      return fill(t('sortCards.guide.placeBlocked'), { box: boxName || holdName })
    }
    if (unitResult.full) return fill(t('sortCards.guide.placeBox'), { box: boxName || holdName })
    return fill(t('sortCards.guide.placeBox'), { box: boxName || holdName })
  }
  if (place.binder_id == null || place.page == null) return t('sortCards.guide.placeNoBinder')
  return formatPlaceText(t, binderName(t, bindersById, place.binder_id), record, place)
}

function verdictLabel(t, verdict, record = null) {
  if (verdict === 'keep_both' && record?.ordered?.upgrade) {
    return t('sortCards.guide.verdictSwap')
  }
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

function PileCatalogueArtwork({ jobId, item, record, name, zoomLabel }) {
  const catalogue = useCatalogueArt(record, 'small')
  const [failedCatalogueSrc, setFailedCatalogueSrc] = useState(null)
  const [zoom, setZoom] = useState(false)
  const catalogueFailed = Boolean(catalogue.failed)
    || Boolean(catalogue.src && failedCatalogueSrc === catalogue.src)
  const catalogueUsable = Boolean(catalogue.url) && !catalogueFailed
  const needsPhoto = !catalogueUsable && Boolean(item)
  const photo = useScanItemPhoto(jobId, needsPhoto ? item : null)
  const photoReady = needsPhoto && photo.status === 'ready' && photo.url
  const showPhoto = !catalogueUsable && Boolean(photoReady)
  const showCatalogue = catalogueUsable && Boolean(catalogue.src)
  const loading = (catalogueUsable && !catalogue.src) || (needsPhoto && photo.status === 'loading')
  const src = showPhoto ? photo.url : (showCatalogue ? catalogue.src : null)
  const zoomSrc = showPhoto ? (photo.fullUrl || photo.url) : src
  const artwork = showPhoto ? 'photo' : showCatalogue ? 'catalogue' : 'none'
  const frameClass = 'relative block aspect-[2.5/3.5] w-full overflow-hidden rounded-md border border-white/10 bg-bg-primary/60'
  const content = src ? (
    <img
      src={src}
      alt={name || ''}
      className="h-full w-full object-contain"
      draggable={false}
      onError={() => { if (showCatalogue) setFailedCatalogueSrc(src) }}
    />
  ) : loading ? (
    <span className="unified-card-skeleton absolute inset-0 block" aria-hidden="true" />
  ) : (
    <Camera size={14} className="absolute inset-0 m-auto text-text-muted" aria-hidden="true" />
  )
  return (
    <>
      {zoomSrc ? (
        <button
          type="button"
          data-pile-artwork={artwork}
          aria-label={`${zoomLabel} — ${name || ''}`}
          onClick={event => {
            event.stopPropagation()
            if (showPhoto) photo.loadFull?.()
            setZoom(true)
          }}
          className={`${frameClass} cursor-zoom-in`}
        >
          {content}
        </button>
      ) : (
        <span data-pile-artwork={artwork} className={frameClass}>{content}</span>
      )}
      {zoom && zoomSrc ? (
        <ImageZoomOverlay src={zoomSrc} alt={name || ''} onClose={() => setZoom(false)} />
      ) : null}
    </>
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
            aria-label={t('sortCards.guide.back')}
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

function SortStepsHeader({
  current,
  activeScan = false,
  hasPlan = false,
  closed = false,
  stepOf,
  onStep,
}) {
  const { t } = useSettings()
  const currentKey = activeScan ? 'scan' : current
  const currentNumber = REVIEW_STEP_NUMBER[currentKey] || 1
  return (
    <header className="space-y-2">
      <nav
        aria-label={t('sortCards.review.stepsLabel')}
        data-sort-steps="true"
        className="grid grid-cols-4 gap-1.5"
      >
        {REVIEW_STEP_NUMBER && ['scan', 'review', 'piles', 'put_away'].map(key => {
          const number = REVIEW_STEP_NUMBER[key]
          const active = currentKey === key
          const done = number < currentNumber
          const disabled = activeScan
            || (key === 'put_away' && !hasPlan)
            || (closed && key !== currentKey && false)
          return (
            <button
              key={key}
              type="button"
              data-sort-step={key}
              aria-current={active ? 'step' : undefined}
              disabled={disabled}
              onClick={() => {
                if (active) return
                onStep?.(key)
              }}
              className={`flex min-h-11 min-w-0 flex-col justify-end gap-1 rounded-lg px-1 pb-1 text-left text-[11px] disabled:opacity-50 ${
                active ? 'text-text-primary' : 'text-text-muted'
              }`}
            >
              <span
                aria-hidden="true"
                className={`block h-1 w-full rounded ${
                  active || done ? 'bg-brand-red' : 'bg-border'
                }`}
              />
              <span className="block break-words font-semibold">
                {number} · {t(REVIEW_STEP_LABELS[key])}
              </span>
            </button>
          )
        })}
      </nav>
      <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-text-muted">
        {fill(t('sortCards.guide.stepOf'), {
          step: currentNumber,
          total: REVIEW_STEP_TOTAL,
        })}
      </span>
    </header>
  )
}

function SortGuideInner() {
  const { t } = useSettings()
  const confirmDialog = useConfirmDialog()
  const tRef = useRef(t)
  tRef.current = t
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const { jobId: rawJobId } = useParams()
  const [searchParams] = useSearchParams()
  const jobId = Number(rawJobId)
  const validJobId = Number.isInteger(jobId) && jobId > 0
  const finishRequested = searchParams.get('finish') === '1'

  const [starting, setStarting] = useState(true)
  const [block, setBlock] = useState(null)
  const [step, setStep] = useState(null)
  const [saving, setSaving] = useState(false)
  const [filing, setFiling] = useState(false)
  const [filingProgress, setFilingProgress] = useState(null)
  const [filingError, setFilingError] = useState('')
  const [tickError, setTickError] = useState('')
  const [rowErrors, setRowErrors] = useState({})
  const [ticking, setTicking] = useState(null)
  const [bulkTicking, setBulkTicking] = useState(false)
  const [closing, setClosing] = useState(false)
  const [replanning, setReplanning] = useState(null)
  const [checkedPiles, setCheckedPiles] = useState(() => new Set())
  const [findCardItem, setFindCardItem] = useState(null)
  const [retryErrors, setRetryErrors] = useState({})
  const [warningOpen, setWarningOpen] = useState(false)
  const [whereOpen, setWhereOpen] = useState(false)
  const [selectedQuestionKey, setSelectedQuestionKey] = useState(null)
  const [revisit, setRevisit] = useState(false)
  const [showAllRows, setShowAllRows] = useState(true)
  const [stackCount, setStackCount] = useState('')

  useEffect(() => {
    if (!validJobId) {
      setBlock({ kind: 'not_found' })
      setStarting(false)
      return undefined
    }
    let active = true
    setStarting(true)
    setSelectedQuestionKey(null)
    setRevisit(false)
    setWarningOpen(false)
    setRetryErrors({})
    setStep(null)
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
          setBlock({ kind: 'error', message: getApiErrorMessage(error, tRef.current('sortCards.guide.loadFailed')) })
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
  const boxName = binderName(t, bindersById, setup.boxBinderId)
  const pileStorageKey = view?.plan
    ? `sort-pile-checks:${jobId}:${view.plan.frozen_at || 'plan'}`
    : ''
  const stackStorageKey = `sort-stack-count:${jobId}`

  useEffect(() => {
    if (!pileStorageKey) {
      setCheckedPiles(new Set())
      return
    }
    try {
      const parsed = JSON.parse(window.localStorage.getItem(pileStorageKey) || '[]')
      setCheckedPiles(new Set(Array.isArray(parsed) ? parsed.map(String) : []))
    } catch {
      setCheckedPiles(new Set())
    }
  }, [pileStorageKey])

  useEffect(() => {
    try {
      setStackCount(window.localStorage.getItem(stackStorageKey) || '')
    } catch {
      setStackCount('')
    }
  }, [stackStorageKey])

  useEffect(() => {
    if (!view || step !== null) return
    setStep(initialStep(view, finishRequested))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, step, finishRequested])

  function updateStackCount(value) {
    setStackCount(value)
    try {
      window.localStorage.setItem(stackStorageKey, value)
    } catch {
      // The stack count is a local convenience only.
    }
  }

  function answerItemName(itemId) {
    if (itemId === null || itemId === undefined) return ''
    const entries = Array.isArray(view?.answers) ? view.answers : []
    const entry = entries.find(row => Number(row?.item_id) === Number(itemId))
    if (entry?.name) return entry.name
    const record = view?.verdicts && typeof view.verdicts === 'object'
      ? view.verdicts[String(itemId)] : null
    if (record?.name) return record.name
    const item = (Array.isArray(view?.items) ? view.items : [])
      .find(row => Number(row?.id) === Number(itemId))
    return item?.matches?.[0]?.name || ''
  }

  async function submitChoices(choices, nextStepValue = null) {
    if (!view || saving) return null
    setSaving(true)
    try {
      const updated = await putSortChoices(jobId, view.rev, choices)
      queryClient.setQueryData(['sort-job', jobId], updated)
      if (nextStepValue) setStep(nextStepValue)
      return updated
    } catch (error) {
      if (error?.response?.status === 409 && error?.response?.data?.detail?.code === 'stale_rev') {
        await viewQuery.refetch()
      }
      const rawInfo = sortAnswerErrorInfo(error)
      const info = sortAnswerErrorInfo(error, { itemName: answerItemName(rawInfo.itemId) })
      toast.error(formatSortAnswerErrorInfo(info, tRef.current) || tRef.current('sortCards.guide.answerFailed'))
      return null
    } finally {
      setSaving(false)
    }
  }

  async function dismissItems(list) {
    for (const item of Array.isArray(list) ? list : []) {
      if (!item) continue
      await resolveScanJobItem(jobId, item.id, null, {
        reviewGroup: item.matches?.length ? 'needsReview' : 'failed',
      })
    }
  }

  async function removeItem(item) {
    if (saving || !item?.id) return
    setSaving(true)
    try {
      await dismissItems([item])
    } catch (error) {
      toast.error(getApiErrorMessage(error, tRef.current('sortCards.guide.answerFailed')))
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
      try {
        await viewQuery.refetch()
      } catch {
        // The view still refreshes on the next poll or reload.
      }
      setSaving(false)
    }
  }

  async function reopenSkippedItem(item) {
    if (saving || !item?.id) return null
    setSaving(true)
    let updated = null
    try {
      updated = await reopenScanJobItem(jobId, item.id)
    } catch (error) {
      toast.error(getApiErrorMessage(error, tRef.current('sortCards.guide.answerFailed')))
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
      try {
        await viewQuery.refetch()
      } catch {
        // The view still refreshes on the next poll or reload.
      }
      setSaving(false)
    }
    return updated
  }

  async function putBackItem(item) {
    if (saving || !item?.id) return
    const wasSkipped = reviewItemSkipped(view, item.id)
    const reopened = await reopenSkippedItem(item)
    if (wasSkipped && reopened) {
      const current = queryClient.getQueryData(['sort-job', jobId])
      if (current?.rev != null) {
        try {
          const updated = await putSortChoices(jobId, current.rev, {
            [String(item.id)]: { skipped: null, skipped_question: null },
          })
          queryClient.setQueryData(['sort-job', jobId], updated)
        } catch (error) {
          if (error?.response?.status === 409 && error?.response?.data?.detail?.code === 'stale_rev') {
            await viewQuery.refetch()
          }
          toast.error(getApiErrorMessage(error, tRef.current('sortCards.guide.answerFailed')))
        }
      }
    }
  }

  function clearRetryError(itemId) {
    const key = String(itemId)
    setRetryErrors(previous => {
      if (!Object.prototype.hasOwnProperty.call(previous, key)) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
  }

  async function retryItem(item) {
    if (saving || !item?.id) return
    clearRetryError(item.id)
    setSaving(true)
    try {
      await retryScanJobItem(jobId, item.id)
    } catch (error) {
      setRetryErrors(previous => ({
        ...previous,
        [String(item.id)]: getApiErrorMessage(error, tRef.current('scanner.actionFailed')),
      }))
    } finally {
      await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
      try {
        await viewQuery.refetch()
      } catch {
        // The view still refreshes on the next poll or reload.
      }
      setSaving(false)
    }
  }

  function openFixCard(item) {
    if (saving || !item) return
    if (item.reviewOutcome?.result !== 'dismissed') {
      setFindCardItem(item)
      return
    }
    void reopenSkippedItem(item).then(reopened => {
      setFindCardItem(reopened || { ...item, resolved: false, reviewOutcome: null })
    })
  }

  function advanceAfter(updatedView, entry) {
    const nextQuestions = reviewQuestions(updatedView)
    const currentIndex = nextQuestions.findIndex(question => question.key === entry.key)
    const open = () => nextQuestions.findIndex(question => questionUnanswered(question))
    let nextIndex = nextQuestions.findIndex(
      (question, index) => index > currentIndex && questionUnanswered(question),
    )
    if (nextIndex < 0) nextIndex = open()
    if (nextIndex >= 0) {
      setSelectedQuestionKey(nextQuestions[nextIndex].key)
    } else {
      setSelectedQuestionKey(null)
      setRevisit(false)
    }
  }

  async function answerQuestion(entry, value) {
    if (saving || !view || !entry) return
    const updated = await submitChoices(answerChoices(entry, value))
    if (updated) advanceAfter(updated, entry)
  }

  async function skipQuestion(entry) {
    if (saving || !view || !entry) return
    const patch = skippedQuestionChoices(entry)
    const dismissNeeded = questionDismissesOnSkip(entry)
    const ids = entry.itemIds || [entry.itemId]
    setSaving(true)
    let updated = null
    try {
      if (dismissNeeded) {
        const itemsById = new Map(reviewItems(view).map(item => [Number(item.id), item]))
        const list = ids.map(id => itemsById.get(Number(id))).filter(Boolean)
        await dismissItems(list)
      }
      updated = await putSortChoices(jobId, view.rev, patch)
      queryClient.setQueryData(['sort-job', jobId], updated)
    } catch (error) {
      if (error?.response?.status === 409 && error?.response?.data?.detail?.code === 'stale_rev') {
        await viewQuery.refetch()
      }
      const message = getApiErrorMessage(error, tRef.current('sortCards.guide.answerFailed'))
      toast.error(message)
      if (dismissNeeded) {
        await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
        try { await viewQuery.refetch() } catch { /* keep plain message */ }
      }
    } finally {
      setSaving(false)
    }
    if (updated) advanceAfter(updated, entry)
  }

  async function acceptSuggestions() {
    if (saving || !view) return
    const questions = reviewQuestions(view)
    let patch = {}
    for (const question of questions) {
      if (question.answered || question.skipped) continue
      const suggestion = questionSuggestion(question)
      if (suggestion == null) continue
      patch = mergeChoicePatches(patch, answerChoices(question, suggestion))
    }
    if (Object.keys(patch).length === 0) return
    const updated = await submitChoices(patch)
    if (!updated) return
    const nextQuestions = reviewQuestions(updated)
    const firstOpen = nextQuestions.find(question => questionUnanswered(question))
    if (firstOpen) setSelectedQuestionKey(firstOpen.key)
    else {
      setSelectedQuestionKey(null)
      setRevisit(false)
    }
  }

  function goToFirstUnanswered() {
    const questions = reviewQuestions(view)
    const first = questions.find(question => questionUnanswered(question))
    setWarningOpen(false)
    if (!first) return
    setSelectedQuestionKey(first.key)
    setRevisit(true)
    setShowAllRows(true)
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 })
  }

  function goToReviewQuestion(entry) {
    if (!entry) return
    setSelectedQuestionKey(entry.key)
    setRevisit(true)
    if (typeof window !== 'undefined') window.scrollTo({ top: 0 })
  }

  function goQuestionByOffset(offset) {
    if (!view) return
    const questions = reviewQuestions(view)
    if (!questions.length) return
    const currentIndex = questions.findIndex(question => question.key === selectedQuestionKey)
    const baseIndex = currentIndex >= 0 ? currentIndex : (
      questions.findIndex(question => questionUnanswered(question))
    )
    const nextIndex = Math.min(
      questions.length - 1,
      Math.max(0, (baseIndex < 0 ? 0 : baseIndex) + offset),
    )
    if (nextIndex !== currentIndex) setSelectedQuestionKey(questions[nextIndex].key)
  }

  useEffect(() => {
    const onKeyDown = event => {
      if (!view || block || warningOpen || whereOpen || findCardItem) return
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      if (event.target instanceof HTMLElement) {
        if (['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) return
        if (event.target.isContentEditable) return
      }
      if (typeof document !== 'undefined' && document.querySelector('[role="dialog"]')) return
      if (hasActiveSortItems(view.items)) return
      const currentStep = step || initialStep(view, finishRequested)
      if (currentStep !== 'review') return
      const stats = reviewQuestionStats(view)
      if (!(stats.unanswered > 0 || revisit)) return
      event.preventDefault()
      goQuestionByOffset(event.key === 'ArrowRight' ? 1 : -1)
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, block, warningOpen, whereOpen, findCardItem, step, revisit, selectedQuestionKey])

  function stageValue(next) {
    return next === 'put_away' ? 'list' : next
  }

  function goStep(next) {
    if (!view) return
    if (next === 'put_away' && !hasPlanNow(view)) return
    setStep(next)
    if (view.status === 'closed') return
    void submitChoices({ _stage: stageValue(next) })
  }

  function handleStepClick(key) {
    if (!view) return
    if (key === 'scan') {
      navigate('/sort')
      return
    }
    if (key === 'review') {
      goStep('review')
      return
    }
    if (key === 'piles') {
      requestMakePiles()
      return
    }
    if (key === 'put_away') {
      if (hasPlanNow(view)) goStep('put_away')
    }
  }

  function requestMakePiles() {
    if (!view || saving || filing) return
    if (reviewQuestionStats(view).unanswered > 0) {
      setWarningOpen(true)
      return
    }
    void enterPiles(view)
  }

  async function continueAnyway() {
    setWarningOpen(false)
    if (!view || saving || filing) return
    const plan = continueAnywayPlan(view)
    setSaving(true)
    let updated = null
    try {
      if (plan.dismiss.length) {
        const itemsById = new Map(reviewItems(view).map(item => [Number(item.id), item]))
        await dismissItems(plan.dismiss.map(id => itemsById.get(Number(id))).filter(Boolean))
      }
      updated = await putSortChoices(jobId, view.rev, plan.choices)
      queryClient.setQueryData(['sort-job', jobId], updated)
    } catch (error) {
      if (error?.response?.status === 409 && error?.response?.data?.detail?.code === 'stale_rev') {
        await viewQuery.refetch()
      }
      toast.error(getApiErrorMessage(error, tRef.current('sortCards.guide.answerFailed')))
      await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
      try { await viewQuery.refetch() } catch { /* keep message */ }
    } finally {
      setSaving(false)
    }
    if (updated) {
      setSelectedQuestionKey(null)
      setRevisit(false)
      await enterPiles(updated)
    }
  }

  async function enterPiles(sourceView = view) {
    if (!sourceView || filing) return
    if (sourceView.plan && Array.isArray(sourceView.plan.tasks)) {
      setStep('piles')
      if (sourceView.status !== 'closed') {
        try {
          const staged = await putSortChoices(jobId, sourceView.rev, { _stage: 'piles' })
          queryClient.setQueryData(['sort-job', jobId], staged)
        } catch {
          // The piles step is still reachable if saving the stage failed.
        }
      }
      return
    }
    setFilingError('')
    setFiling(true)
    const toFile = sortItemsToFile(sourceView)
    try {
      let index = 0
      for (const entry of toFile) {
        if (!entry.record) {
          setFilingError(tRef.current('sortCards.guide.fileUnsettled'))
          return
        }
        index += 1
        setFilingProgress({ done: index - 1, total: toFile.length })
        const payload = sortFilingPayload(entry.record, entry.item, setup)
        if (!payload.card_id || !payload.confirmed_card_id || payload.binder_id == null) {
          setFilingError(tRef.current('sortCards.guide.fileUnsettled'))
          return
        }
        let result = null
        try {
          result = await resolveAndAddScanJobItem(jobId, entry.item.id, payload)
        } catch (error) {
          const status = error?.response?.status
          const detail = String(error?.response?.data?.detail || '')
          if (status === 409 && /already been handled/i.test(detail)) {
            continue
          }
          throw error
        }
        const allocated = Number(result?.binder_allocation?.allocated ?? 0)
        if (!(allocated > 0)) {
          setFilingError(fill(tRef.current('sortCards.guide.notInHold'), {
            name: entry.record.name || entry.record.card_id,
          }))
          await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
          await viewQuery.refetch()
          return
        }
        if (result?.collection_item?.id) {
          const scanSource = {
            id: entry.item.id,
            has_image: entry.item.has_image,
            imageStem: entry.item.imageStem,
          }
          void uploadScanFallbackPhoto({
            created: result.collection_item,
            getPhoto: () => fetchScanPhotoToKeep(jobId, scanSource, { throwOnError: true }),
          }).catch(() => {})
        }
      }
      if (toFile.length) {
        invalidateCardState(queryClient)
        invalidateBinderState(queryClient)
        invalidateCollectionPhotoState(queryClient)
      }
      setFilingProgress({ done: toFile.length, total: toFile.length, planning: true })
      try {
        const planned = await createSortPlan(jobId)
        queryClient.setQueryData(['sort-job', jobId], planned)
        try {
          const staged = await putSortChoices(jobId, planned.rev, { _stage: 'piles' })
          queryClient.setQueryData(['sort-job', jobId], staged)
        } catch {
          // The piles step is still reachable if saving the stage failed.
        }
        setStep('piles')
      } catch (error) {
        const detail = error?.response?.data?.detail
        if (error?.response?.status === 409 && detail?.code === 'sort_not_in_hold') {
          setFilingError(tRef.current('sortCards.guide.notInHoldGeneric'))
        } else if (error?.response?.status === 409 && detail?.code === 'sort_not_filed') {
          setFilingError(tRef.current('sortCards.guide.notFiled'))
        } else if (error?.response?.status === 409 && detail?.code === 'sort_questions_unanswered') {
          setFilingError(tRef.current('sortCards.guide.questionsUnanswered'))
        } else {
          setFilingError(getApiErrorMessage(error, tRef.current('sortCards.guide.planFailed')))
        }
        await viewQuery.refetch()
      }
    } catch (error) {
      setFilingError(getApiErrorMessage(error, tRef.current('sortCards.guide.fileFailed')))
      await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
      await viewQuery.refetch()
    } finally {
      setFiling(false)
      setFilingProgress(null)
    }
  }

  function afterBlockerMessage(blocker) {
    if (!blocker) return ''
    const to = blocker.to && typeof blocker.to === 'object' ? blocker.to : {}
    const location = to.kind === 'pocket' && to.binder_id != null && to.page != null
      ? formatSortPocket(
        t,
        binderName(t, bindersById, to.binder_id),
        to.page,
        to.slot,
      )
      : formatSortLocation(t, to, { bindersById })
    return fill(t('sortCards.spread.afterAt'), {
      name: blocker.name || blocker.card?.name || t('sortCards.guide.newCard'),
      location,
    })
  }

  async function findAnotherPlace(task) {
    if (replanning || filing || !task?.unit_key) return
    setReplanning(task.unit_key)
    setFilingError('')
    try {
      const updated = await createSortPlan(jobId, task.unit_key)
      queryClient.setQueryData(['sort-job', jobId], updated)
      invalidateBinderState(queryClient)
    } catch (error) {
      toast.error(getApiErrorMessage(error, tRef.current('sortCards.guide.replanFailed')))
      await viewQuery.refetch()
    } finally {
      setReplanning(null)
    }
  }

  async function toggleTick(task) {
    if (ticking || bulkTicking || closing || saving || !view || view.status === 'closed') return
    const taskId = String(task?.id ?? '')
    if (!taskId) return
    const ticks = view.ticks && typeof view.ticks === 'object' ? view.ticks : {}
    const currentlyTicked = Object.prototype.hasOwnProperty.call(ticks, taskId)
    setTicking(taskId)
    setTickError('')
    setRowErrors(previous => {
      if (!Object.prototype.hasOwnProperty.call(previous, taskId)) return previous
      const next = { ...previous }
      delete next[taskId]
      return next
    })
    try {
      const updated = await postSortTick(jobId, taskId, !currentlyTicked, view.rev)
      queryClient.setQueryData(['sort-job', jobId], updated)
      invalidateBinderState(queryClient)
    } catch (error) {
      const message = getApiErrorMessage(
        error,
        tRef.current(currentlyTicked ? 'sortCards.plan.untickFailed' : 'sortCards.plan.tickFailed'),
      )
      setTickError('')
      setRowErrors(previous => ({ ...previous, [taskId]: message }))
      try {
        await viewQuery.refetch()
      } catch {
        // Keep the plain error visible even if the refresh also fails.
      }
    } finally {
      setTicking(null)
    }
  }

  function normalisedPlanTasks() {
    const planTasks = Array.isArray(view?.plan?.tasks) ? view.plan.tasks : []
    const plan = view?.plan && typeof view.plan === 'object' ? view.plan : {}
    const itemList = Array.isArray(view?.items) ? view.items : []
    const itemsMap = new Map(itemList.map(item => [item.id, item]))
    const holdId = plan.holdBinderId ?? setup.holdBinderId
    const boxId = plan.boxBinderId ?? setup.boxBinderId
    const planHoldName = binderName(tRef.current, bindersById, holdId)
    const planBoxName = binderName(tRef.current, bindersById, boxId)
    const normalized = adaptGuideTasks(planTasks, {
      itemsById: itemsMap,
      jobId,
      holdId,
      holdName: planHoldName || holdName,
      boxId,
      boxName: planBoxName || boxName,
    })
    return new Map(normalized.map(task => [String(task.id), task]))
  }

  function bulkTickFailureMessage(error, { on, tasksById }) {
    const status = error?.response?.status
    const detail = error?.response?.data?.detail
    const code = detail && typeof detail === 'object' ? detail.code : null
    if (status === 409 && code === 'stale_rev') {
      return { taskId: '', message: tRef.current('sortCards.plan.staleReloaded') }
    }
    const taskId = detail && typeof detail === 'object' && detail.task_id != null
      ? String(detail.task_id)
      : ''
    const serverMessage = typeof detail === 'string'
      ? detail
      : (detail && typeof detail === 'object' ? detail.message : '')
    const generic = tRef.current(on ? 'sortCards.plan.tickFailed' : 'sortCards.plan.untickFailed')
    if (taskId) {
      const task = tasksById?.get(taskId)
      const name = task?.name || tRef.current('sortCards.guide.newCard')
      return {
        taskId,
        message: fill(tRef.current(on
          ? 'sortCards.plan.bulkFailedCard'
          : 'sortCards.plan.bulkUntickFailedCard'), {
          name,
          message: serverMessage || generic,
        }),
      }
    }
    return { taskId: '', message: serverMessage || getApiErrorMessage(error, generic) }
  }

  async function bulkTick(taskIds, on, tasksById) {
    if (bulkTicking || ticking || closing || saving || filing || !view || view.status === 'closed') {
      return { ok: false, ticks: tickSet(view?.ticks || {}) }
    }
    if (taskIds.length === 0) return { ok: true, ticks: tickSet(view.ticks || {}) }
    setBulkTicking(true)
    setTickError('')
    setRowErrors(previous => {
      const next = { ...previous }
      for (const taskId of taskIds) delete next[String(taskId)]
      return next
    })
    try {
      const updated = await postSortTicks(jobId, taskIds.map(String), on, view.rev)
      queryClient.setQueryData(['sort-job', jobId], updated)
      invalidateBinderState(queryClient)
      return { ok: true, ticks: tickSet(updated.ticks || {}) }
    } catch (error) {
      const failure = bulkTickFailureMessage(error, { on, tasksById })
      setTickError(failure.message)
      if (failure.taskId) {
        setRowErrors(previous => ({ ...previous, [failure.taskId]: failure.message }))
      }
      const code = error?.response?.data?.detail?.code
      if (error?.response?.status === 409 && code === 'stale_rev') {
        try {
          await viewQuery.refetch()
        } catch {
          // Keep the plain message visible even if reloading also fails.
        }
      }
      return { ok: false, ticks: tickSet(view.ticks || {}) }
    } finally {
      setBulkTicking(false)
    }
  }

  async function fillSpread(spread) {
    if (bulkTicking || ticking || closing || saving || filing || !view || view.status === 'closed') {
      return { ok: false }
    }
    const byId = normalisedPlanTasks()
    const currentTicks = tickSet(view.ticks || {})
    const plan = planSpreadTicks(spread, currentTicks, byId)
    if (plan.blocked.length > 0) {
      const first = plan.blocked[0]
      setTickError(afterBlockerMessage(first.blocker))
      return { ok: false, ticks: currentTicks }
    }
    const taskIds = plan.ordered.map(task => String(task.id))
    const result = await bulkTick(taskIds, true, byId)
    return { ok: result.ok, ticks: result.ticks }
  }

  async function untickSpread(spread) {
    if (bulkTicking || ticking || closing || saving || filing || !view || view.status === 'closed') {
      return
    }
    const taskIds = spreadUntickTaskIds(spread, view.ticks || {})
    if (taskIds.length === 0) return
    await bulkTick(taskIds, false, normalisedPlanTasks())
  }

  async function finishSort() {
    if (closing || !view) return
    if (view.status === 'closed') {
      invalidateBinderState(queryClient)
      toast.success(tRef.current('sortCards.guide.finishedToast'))
      navigate('/binders', { replace: true })
      return
    }
    const planTasks = Array.isArray(view.plan?.tasks) ? view.plan.tasks : []
    const ticks = view.ticks && typeof view.ticks === 'object' ? view.ticks : {}
    const unticked = planTasks.filter(task => !Object.prototype.hasOwnProperty.call(ticks, String(task.id)))
    if (unticked.length > 0) {
      const confirmed = await confirmDialog({
        title: tRef.current('sortCards.plan.finishConfirmTitle'),
        message: tRef.current('sortCards.plan.finishConfirmMessage'),
        confirmLabel: tRef.current('sortCards.plan.finish'),
        cancelLabel: tRef.current('common.cancel'),
      })
      if (!confirmed) return
    }
    setClosing(true)
    setTickError('')
    try {
      const updated = await closeSortJob(jobId)
      queryClient.setQueryData(['sort-job', jobId], updated)
      invalidateBinderState(queryClient)
      toast.success(tRef.current('sortCards.guide.finishedToast'))
      navigate('/binders', { replace: true })
    } catch (error) {
      const message = getApiErrorMessage(error, tRef.current('sortCards.plan.finishFailed'))
      setTickError(message)
      toast.error(message)
    } finally {
      setClosing(false)
    }
  }

  async function stopSort() {
    if (closing) return
    const items = Array.isArray(view?.items) ? view.items : []
    const hasFiled = Boolean(view?.plan || view?.ticks && Object.keys(view.ticks).length)
      || items.some(item => item?.resolved || item?.reviewOutcome?.result === 'added')
    const confirmed = await confirmDialog({
      title: tRef.current('sortCards.guide.stopTitle'),
      message: tRef.current(hasFiled
        ? 'sortCards.guide.stopConfirmFiled'
        : 'sortCards.guide.stopConfirmNothing'),
      confirmLabel: tRef.current('sortCards.guide.stopSort'),
      cancelLabel: tRef.current('sortCards.guide.back'),
    })
    if (!confirmed) return
    if (view && view.status === 'closed') {
      toast.success(tRef.current('sortCards.guide.stopDone'))
      navigate('/sort')
      return
    }
    setClosing(true)
    try {
      await closeSortJob(jobId, true)
      invalidateBinderState(queryClient)
      toast.success(tRef.current('sortCards.guide.stopDone'))
      navigate('/sort')
    } catch (error) {
      const message = getApiErrorMessage(error, tRef.current('sortCards.plan.finishFailed'))
      setTickError(message)
      toast.error(message)
    } finally {
      setClosing(false)
    }
  }

  function persistCheckedPiles(next) {
    if (!pileStorageKey) return
    try {
      window.localStorage.setItem(pileStorageKey, JSON.stringify(Array.from(next)))
    } catch {
      // Checklist ticks are a local convenience only.
    }
  }

  function togglePileChecked(group, entry) {
    const key = pileEntryCheckKey(group, entry)
    setCheckedPiles(previous => {
      const next = new Set(previous)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      persistCheckedPiles(next)
      return next
    })
  }

  function togglePileGroup(group) {
    const keys = (group?.entries || []).map(entry => pileEntryCheckKey(group, entry))
    if (keys.length === 0) return
    setCheckedPiles(previous => {
      const next = new Set(previous)
      const allChecked = keys.every(key => next.has(key))
      for (const key of keys) {
        if (allChecked) next.delete(key)
        else next.add(key)
      }
      persistCheckedPiles(next)
      return next
    })
  }

  function closeWhereDialog() {
    setWhereOpen(false)
    void queryClient.invalidateQueries({ queryKey: ['sort-binders'] })
    void queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
    try { void viewQuery.refetch() } catch { /* ignore */ }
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
          <SortStepsHeader current="review" stepOf={t('sortCards.guide.stepOf')} onStep={() => {}} />
          <h1 tabIndex={-1} className="text-xl font-bold leading-tight text-text-primary">
            {t('sortCards.guide.openConflictTitle')}
          </h1>
          <p className="text-sm text-text-secondary">{t('sortCards.guide.openConflictBody')}</p>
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
        <div className="flex flex-wrap justify-center gap-2">
          <Link to="/sort" className="btn-secondary min-h-11 justify-center">
            {t('sortCards.guide.backToSort')}
          </Link>
          {block.kind !== 'closed' && block.kind !== 'not_found' ? (
            <button
              type="button"
              disabled={closing}
              className="btn-secondary min-h-11 text-brand-red"
              onClick={() => void stopSort()}
            >
              {closing ? t('sortCards.plan.finishing') : t('sortCards.guide.stopSort')}
            </button>
          ) : null}
          {block.kind !== 'closed' ? (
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
          ) : null}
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
  const computedStep = step || initialStep(view, finishRequested)
  const hasPlan = hasPlanNow(view)
  const choices = view.choices && typeof view.choices === 'object' ? view.choices : {}
  const placeResults = view.places && typeof view.places === 'object' ? view.places : {}
  const placeContext = { places: placeResults, choices, boxName, holdName }
  const verdicts = sortVerdicts(view)
  const verdictsById = new Map(verdicts.map(record => [String(record.item_id), record]))
  const itemsById = new Map(items.map(entry => [entry.id, entry]))
  const questions = reviewQuestions(view)
  const stats = reviewQuestionStats(view)
  const pileGroups = buildSortPiles({
    tasks: Array.isArray(view.plan?.tasks) ? view.plan.tasks : [],
    verdicts,
    itemsById,
    bindersById,
    holdId: view.plan?.holdBinderId ?? setup.holdBinderId,
    holdName,
    boxId: view.plan?.boxBinderId ?? setup.boxBinderId,
    boxName,
  })

  const backToSort = (
    <div className="flex flex-wrap items-center gap-2">
      <Link to="/sort" className="btn-ghost min-h-11 px-3 text-xs">
        <ArrowLeft size={15} aria-hidden />
        {t('sortCards.guide.backToSort')}
      </Link>
      {view.status !== 'closed' ? (
        <button
          type="button"
          disabled={closing}
          onClick={() => void stopSort()}
          className="btn-ghost ml-auto min-h-11 px-3 text-xs text-brand-red"
        >
          {closing ? t('sortCards.plan.finishing') : t('sortCards.guide.stopSort')}
        </button>
      ) : null}
    </div>
  )

  function reviewDestinationText(row) {
    if (row.dismissed) return t('sortCards.guide.scanCheckRemoved')
    const record = row.record
    if (!record) return ''
    if (row.skipped || record.reason === 'skipped') {
      return fill(t('sortCards.review.keptAsideAt'), {
        binder: holdName || t('sortCards.start.chooseBinder'),
      })
    }
    if (record.verdict === 'missing') {
      return fill(t('sortCards.review.keptAsideAt'), {
        binder: holdName || t('sortCards.start.chooseBinder'),
      })
    }
    if (['keep', 'same', 'stay'].includes(record.verdict) || record.ordered?.action === 'hold') {
      return formatSortLocation(
        t,
        { kind: 'not_placed', binder_id: setup.holdBinderId },
        { bindersById, fallbackBinder: holdName },
      )
    }
    return placeText(t, bindersById, record, placeContext)
  }

  const warningCount = stats.unanswered

  if (active) {
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        <SortStepsHeader
          current="scan"
          activeScan
          stepOf={t('sortCards.guide.stepOf')}
          onStep={() => {}}
        />
        {backToSort}
        <h1 tabIndex={-1} className="text-xl font-bold leading-tight text-text-primary">
          {t('sortCards.guide.processingTitle')}
        </h1>
        <p className="text-sm text-text-secondary">
          {fill(t('sortCards.guide.processingSubtitle'), {
            done: processingDone, total: items.length,
          })}
        </p>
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

  if (computedStep === 'review' || (computedStep !== 'piles' && computedStep !== 'put_away')) {
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        <SortStepsHeader
          current="review"
          hasPlan={hasPlan}
          closed={view.status === 'closed'}
          stepOf={t('sortCards.guide.stepOf')}
          onStep={handleStepClick}
        />
        {backToSort}
        <SortReviewScreen
          jobId={jobId}
          view={view}
          bindersById={bindersById}
          holdId={view.plan?.holdBinderId ?? setup.holdBinderId}
          holdName={holdName}
          boxId={view.plan?.boxBinderId ?? setup.boxBinderId}
          boxName={boxName}
          saving={saving}
          planFrozen={Boolean(view.plan)}
          filingProgress={filingProgress}
          filingError={filingError}
          selectedQuestionKey={selectedQuestionKey}
          revisit={revisit}
          stackCount={stackCount}
          showAllRows={showAllRows}
          placeTextFor={reviewDestinationText}
          findCardItem={findCardItem}
          retryErrors={retryErrors}
          onSelectQuestion={goToReviewQuestion}
          onAnswer={answerQuestion}
          onSkip={skipQuestion}
          onAcceptAll={() => void acceptSuggestions()}
          onPrevious={() => goQuestionByOffset(-1)}
          onNext={() => goQuestionByOffset(1)}
          onJump={key => setSelectedQuestionKey(key)}
          onDone={() => {
            setRevisit(false)
            setSelectedQuestionKey(null)
          }}
          onFix={openFixCard}
          onRemove={item => void removeItem(item)}
          onPutBack={item => void putBackItem(item)}
          onFinishVariant={(item, variant) => void submitChoices({
            [String(item.id)]: { variant, skipped: null, skipped_question: null },
          })}
          onRetryItem={item => void retryItem(item)}
          onFindCard={item => openFixCard(item)}
          onFindCardClose={() => setFindCardItem(null)}
          onFindCardPicked={(item, _updatedItem, match) => {
            const itemId = item.id
            setFindCardItem(null)
            void submitChoices({
              [String(itemId)]: { card_id: match.id, skipped: null, skipped_question: null },
            })
          }}
          onMissedUploaded={async () => {
            await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
            await viewQuery.refetch()
          }}
          onOpenWhere={() => setWhereOpen(true)}
          onStackCountChange={updateStackCount}
          onToggleShowAll={() => setShowAllRows(previous => !previous)}
        />
        <GuideFooter
          back={hasPlan ? {
            onClick: () => goStep('piles'),
            disabled: saving || filing,
          } : undefined}
          next={() => requestMakePiles()}
          nextDisabled={saving || filing || (hasPlan && view.status === 'closed')}
          nextLabel={hasPlan
            ? t('sortCards.review.goToPiles')
            : (stats.unanswered > 0
              ? fill(t(stats.unanswered === 1
                ? 'sortCards.review.makePilesSkipOne'
                : 'sortCards.review.makePilesSkip'), {
                count: stats.unanswered,
              })
              : t('sortCards.review.makePiles'))}
          note={filingError || (filingProgress
            ? fill(t('sortCards.guide.puttingAway'), {
              done: filingProgress.done,
              total: Math.max(filingProgress.total, 1),
            })
            : null)}
        />
        <Modal
          isOpen={warningOpen}
          onClose={() => setWarningOpen(false)}
          title={t('sortCards.review.warningTitle')}
          size="sm"
        >
          <div className="space-y-3 p-4" data-review-warning="true">
            <p className="text-sm text-text-secondary">
              {warningCount === 1
                ? t('sortCards.review.warningBodyOne')
                : fill(t('sortCards.review.warningBody'), { count: warningCount })}
            </p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                data-review-go-to-them="true"
                onClick={goToFirstUnanswered}
                className="btn-primary min-h-11 justify-center text-sm"
              >
                {t('sortCards.review.goToThem')}
              </button>
              <button
                type="button"
                data-review-continue-anyway="true"
                onClick={() => void continueAnyway()}
                className="btn-secondary min-h-11 justify-center text-sm"
              >
                {t('sortCards.review.continueAnyway')}
              </button>
            </div>
          </div>
        </Modal>
        <Modal
          isOpen={whereOpen}
          onClose={closeWhereDialog}
          title={t('sortCards.review.whereTitle')}
          size="xl"
          fullHeight
        >
          <div className="max-h-[78dvh] overflow-y-auto p-3">
            <SortSections />
          </div>
        </Modal>
      </div>
    )
  }

  if (computedStep === 'piles') {
    const counts = pileEntryCounts(pileGroups)
    const totalPileCards = counts.cards
    const checkedCount = pileGroups.reduce((sum, group) => (
      sum + group.entries.filter(entry => checkedPiles.has(pileEntryCheckKey(group, entry))).length
    ), 0)
    const allPilesChecked = pileGroups.length > 0 && pileGroups.every(group => (
      group.entries.every(entry => checkedPiles.has(pileEntryCheckKey(group, entry)))
    ))
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        <SortStepsHeader
          current="piles"
          hasPlan={hasPlan}
          closed={view.status === 'closed'}
          stepOf={t('sortCards.guide.stepOf')}
          onStep={handleStepClick}
        />
        {backToSort}
        <div className="space-y-1">
          <h1 tabIndex={-1} className="text-xl font-bold leading-tight text-text-primary">
            {t('sortCards.review.pilesTitle')}
          </h1>
          <p className="text-sm text-text-secondary">{t('sortCards.guide.pilesSubtitle')}</p>
        </div>
        {!hasPlan ? (
          <p role="alert" className="rounded-2xl border border-yellow/40 bg-yellow/10 p-4 text-sm text-text-secondary">
            {t('sortCards.review.pilesNeedPlan')}
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-card px-3 py-2">
              <p data-piles-summary="true" className="text-sm font-semibold text-text-primary">
                {fill(t('sortCards.guide.pilesSummary'), {
                  cards: totalPileCards,
                  groups: counts.groups,
                  checked: checkedCount,
                })}
              </p>
            </div>
            {pileGroups.length === 0 ? (
              <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
                {t('sortCards.guide.pilesEmpty')}
              </p>
            ) : (
              pileGroups.map(group => (
                <section
                  key={group.key}
                  data-pile-destination={group.key}
                  className="space-y-2"
                  aria-label={fill(t('sortCards.guide.pilesDestination'), { name: group.name })}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h2 className="flex items-baseline gap-2 text-sm font-black uppercase tracking-[0.12em] text-text-primary">
                      {group.name}
                      <span className="text-xs font-semibold text-text-muted">{group.entries.length}</span>
                      {group.kind === 'box' ? (
                        <span className="rounded-full border border-border bg-bg-elevated px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-text-secondary">
                          {t('sortCards.spread.boxCheckTitle')}
                        </span>
                      ) : null}
                    </h2>
                    <button
                      type="button"
                      data-pile-check-all="true"
                      aria-pressed={group.entries.length > 0 && group.entries.every(entry => (
                        checkedPiles.has(pileEntryCheckKey(group, entry))
                      ))}
                      onClick={() => togglePileGroup(group)}
                      className="btn-secondary min-h-11 px-3 text-xs"
                    >
                      {group.entries.length > 0 && group.entries.every(entry => (
                        checkedPiles.has(pileEntryCheckKey(group, entry))
                      ))
                        ? t('sortCards.guide.pilesAllChecked')
                        : t('sortCards.guide.pilesCheckAll')}
                    </button>
                  </div>
                  <ul className="space-y-2">
                    {group.entries.map(entry => {
                      const key = pileEntryCheckKey(group, entry)
                      const checked = checkedPiles.has(key)
                      const item = entry.item || itemsById.get(entry.itemId) || null
                      const photoNumber = item?.position != null ? Number(item.position) + 1 : entry.itemId
                      const name = entry.name || entry.record?.name || t('sortCards.guide.newCard')
                      const wanted = entry.wanted === true || entry.record?.wanted === true
                      const wishlisted = (entry.wishlisted === true || entry.record?.wishlisted === true)
                        && !wanted
                      const skipped = entry.record?.reason === 'skipped'
                      return (
                        <li
                          key={`${group.key}:${key}`}
                          data-pile-item={entry.itemId}
                          data-pile-checked={checked ? 'true' : 'false'}
                        >
                          <div
                            className={`flex min-h-16 w-full items-center gap-2 rounded-2xl border p-2 transition-colors ${
                              checked
                                ? 'border-green bg-green/10'
                                : 'border-border bg-bg-card hover:border-text-muted'
                            }`}
                          >
                            <button
                              type="button"
                              aria-pressed={checked}
                              aria-label={`${checked ? '✓ ' : ''}${name}`}
                              onClick={() => togglePileChecked(group, entry)}
                              className="flex min-h-12 min-w-0 flex-1 items-center gap-2 text-left"
                            >
                              <span
                                className={`grid h-6 w-6 flex-shrink-0 place-items-center rounded-md border-2 transition-colors ${
                                  checked ? 'border-green bg-green text-white' : 'border-border'
                                }`}
                                aria-hidden="true"
                              >
                                {checked ? <Check size={14} /> : null}
                              </span>
                              <span className="min-w-0 flex-1 space-y-0.5">
                                <span className="flex flex-wrap items-center gap-1.5">
                                  <span className="block break-words text-sm font-semibold text-text-primary">
                                    {name}
                                  </span>
                                  {entry.duplicate ? (
                                    <span
                                      data-pile-duplicate="true"
                                      className="rounded-full border border-amber-400/50 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-amber-200"
                                    >
                                      {t('sortCards.guide.pilesDuplicate')}
                                    </span>
                                  ) : null}
                                  {wanted ? (
                                    <span
                                      data-pile-wanted="true"
                                      className="rounded-full border border-yellow/50 bg-yellow/15 px-1.5 py-0.5 text-[10px] font-bold text-yellow"
                                    >
                                      {t('sortCards.review.wanted')}
                                    </span>
                                  ) : null}
                                </span>
                                <span className="block text-[11px] text-text-muted">
                                  {fill(t('sortCards.guide.photoNumber'), { number: photoNumber })}
                                  {entry.duplicate
                                    ? (entry.cardMeta ? ` · ${entry.cardMeta}` : '')
                                    : (skipped
                                      ? ` · ${t('sortCards.review.keptAside')}`
                                      : (entry.staying ? ` · ${t('sortCards.guide.pilesStaying')}` : ''))}
                                </span>
                                {wishlisted ? (
                                  <span data-pile-wishlisted="true" className="block text-[11px] text-text-muted">
                                    {t('sortCards.review.wishlistNote')}
                                  </span>
                                ) : null}
                              </span>
                            </button>
                            <span className="w-10 flex-shrink-0">
                              <PileCatalogueArtwork
                                jobId={jobId}
                                item={item}
                                record={entry.record}
                                name={name}
                                zoomLabel={t('card.zoomImage')}
                              />
                            </span>
                          </div>
                        </li>
                      )
                    })}
                  </ul>
                </section>
              ))
            )}
          </>
        )}
        <GuideFooter
          back={{
            onClick: () => goStep('review'),
            disabled: saving,
          }}
          next={() => goStep('put_away')}
          nextDisabled={saving || !hasPlan}
          nextLabel={allPilesChecked
            ? t('sortCards.review.putCardsAway')
            : t('sortCards.review.skipChecklist')}
        />
      </div>
    )
  }

  // Put away: the existing spread ticking over the frozen plan.
  const plan = view.plan && typeof view.plan === 'object' ? view.plan : null
  const tasks = Array.isArray(plan?.tasks) ? plan.tasks : []
  const taskCount = tasks.length
  const ticks = view.ticks && typeof view.ticks === 'object' ? view.ticks : {}
  const tickedCount = tasks.filter(task => Object.prototype.hasOwnProperty.call(ticks, String(task.id))).length
  const closed = view.status === 'closed'
  const busy = Boolean(ticking) || bulkTicking || closing || saving || filing
  const holdId = plan?.holdBinderId ?? setup.holdBinderId
  const boxId = plan?.boxBinderId ?? setup.boxBinderId
  const planHoldName = binderName(t, bindersById, holdId)
  const planBoxName = binderName(t, bindersById, boxId)
  const flaggedTasks = tasks.map(task => {
    const record = verdictsById.get(String(task.item_id))
    if (!record) return task
    return {
      ...task,
      wanted: task.wanted ?? record.wanted,
      wishlisted: task.wishlisted ?? record.wishlisted,
    }
  })
  const normalisedTasks = adaptGuideTasks(flaggedTasks, {
    itemsById,
    jobId,
    holdId,
    holdName: planHoldName || holdName,
    boxId,
    boxName: planBoxName || boxName,
  })
  const stayingReason = record => {
    if (record.reason === 'duplicate_owned') return t('sortCards.guide.stayReasonDuplicateOwned')
    if (record.reason === 'duplicate') return t('sortCards.guide.stayReasonDuplicate')
    if (record.reason === 'duplicate_other') return t('sortCards.guide.stayReasonDuplicateOther')
    if (record.reason === 'skipped') return t('sortCards.review.keptAside')
    if (orderedHoldSortRecord(record)) return t('sortCards.guide.stayReasonOrderedHold')
    if (record.verdict === 'same') return t('sortCards.guide.stayReasonSame')
    return t('sortCards.guide.stayReasonKeep')
  }
  const staying = verdicts
    .filter(record => isStayingSortRecord(record))
    .sort((left, right) => compareStaying(left, right, itemsById))
    .map(record => ({
      key: String(record.item_id),
      name: record.name,
      card: record,
      scanItem: itemsById.get(record.item_id) || null,
      scanPosition: itemsById.get(record.item_id)?.position ?? null,
      jobId,
      reason: stayingReason(record),
      location: { kind: 'not_placed', binder_id: holdId, binder_name: planHoldName || holdName },
      locationText: formatSortLocation(
        t,
        { kind: 'not_placed', binder_id: holdId, binder_name: planHoldName || holdName },
        { bindersById, fallbackBinder: planHoldName || holdName },
      ),
    }))

  return (
    <div className="mx-auto max-w-5xl space-y-4 pb-6">
      <SortStepsHeader
        current="put_away"
        hasPlan={hasPlan}
        closed={closed}
        stepOf={t('sortCards.guide.stepOf')}
        onStep={handleStepClick}
      />
      {backToSort}
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <h1 tabIndex={-1} className="text-xl font-bold leading-tight text-text-primary">
            {t('sortCards.plan.title')}
          </h1>
          <p className="text-sm text-text-secondary">
            {fill(t(taskCount === 1 ? 'sortCards.plan.subtitleOne' : 'sortCards.plan.subtitle'), { count: taskCount })}
          </p>
        </div>
        {!closed ? (
          <button
            type="button"
            data-change-answers="true"
            disabled={busy || Boolean(replanning)}
            onClick={() => goStep('review')}
            className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
          >
            {t('sortCards.review.backToReview')}
          </button>
        ) : null}
      </div>
      <SortSpreadBoard
        tasks={normalisedTasks}
        binders={Array.from(bindersById.values())}
        ticks={tickSet(ticks)}
        busyTaskId={ticking}
        bulkBusy={bulkTicking}
        busy={saving || filing || closing}
        errors={rowErrors}
        notice={tickError || filingError}
        noticeRole="alert"
        closed={closed}
        closedNote={closed ? t('sortCards.plan.finishedNote') : ''}
        progress={{ done: tickedCount, total: taskCount }}
        staying={staying}
        holdName={planHoldName || holdName}
        boxName={planBoxName || boxName}
        onToggleTask={task => void toggleTick(task.raw || task)}
        onFillSpread={fillSpread}
        onUntickSpread={spread => void untickSpread(spread)}
        onReplan={task => void findAnotherPlace(task.raw || task)}
        replanning={replanning}
        changedMessage={t('sortCards.plan.changed')}
        emptyText={t('sortCards.plan.empty')}
        finishLabel={closed ? t('sortCards.plan.finished') : t('sortCards.plan.finish')}
        onFinish={() => void finishSort()}
        finishDisabled={busy || Boolean(replanning)}
        finishNote={closed ? t('sortCards.plan.finishedNote') : t('sortCards.plan.finishNote')}
        finishing={closing}
        backLabel={t('sortCards.guide.back')}
        onBack={() => goStep('piles')}
        backDisabled={closed || busy || Boolean(replanning)}
      />
    </div>
  )
}

function hasPlanNow(view) {
  return Boolean(view?.plan && typeof view.plan === 'object' && Array.isArray(view.plan.tasks))
}

function initialStep(view, finishRequested = false) {
  const next = initialReviewStep(view, { finishRequested })
  return next === 'scan' ? 'review' : next
}

function compareStaying(left, right, itemsById) {
  const leftPos = itemsById.get(left.item_id)?.position
  const rightPos = itemsById.get(right.item_id)?.position
  if (leftPos != null || rightPos != null) {
    if (leftPos == null) return 1
    if (rightPos == null) return -1
    if (leftPos !== rightPos) return rightPos - leftPos
  }
  return String(left.item_id).localeCompare(String(right.item_id))
}

export default function SortGuide() {
  const { jobId } = useParams()
  return <SortGuideInner key={jobId} />
}
