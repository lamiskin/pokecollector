import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, ArrowUpDown, Camera, Check, Loader2, RefreshCw, Search, Trash2, Undo2 } from 'lucide-react'
import toast from 'react-hot-toast'

import { uploadScanFallbackPhoto } from '../components/CardScanner'
import FindCardDialog from '../components/FindCardDialog'
import ImageZoomOverlay from '../components/ImageZoomOverlay'
import ScanMissedCardAction from '../components/ScanMissedCardAction'
import AnsweredSummary from '../components/sort/AnsweredSummary'
import SortAnswersScreen from '../components/sort/SortAnswersScreen'
import SortCardMatch from '../components/sort/SortCardMatch'
import SortSpreadBoard from '../components/sort/SortSpreadBoard'
import { CatalogueArtwork, CopyArtwork, NewCardArtwork, SortThumbnail, useCatalogueArt } from '../components/SortArtwork'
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
  checkBlockers,
  chooseSortQuestions,
  finishSortQuestions,
  hasActiveSortItems,
  initialSortStage,
  isStayingSortRecord,
  nextSortStage,
  noSuggestionSortItems,
  orderedHoldSortRecord,
  placeSortQuestions,
  previousSortStage,
  sortCheckCardCount,
  sortFilingPayload,
  sortItemsToFile,
  sortQuestions,
  sortRecognizedSummary,
  sortScanCheckRows,
  sortVerdicts,
  stageBlocked,
  unsureSortItems,
  SORT_STAGE_STEP,
  SORT_STAGE_TOTAL,
} from '../utils/sortCards'
import { tickSet } from '../utils/sortOrganise'
import { adaptGuideTasks, planSpreadTicks, spreadUntickTaskIds } from '../utils/sortSpreads'
import { formatSortAnswerErrorInfo, sortAnswerErrorInfo } from '../utils/sortAnswers'
import {
  sortByIdReverseScan,
  sortItemsReverseScan,
  sortQuestionsReverseScan,
  sortVerdictsReverseScan,
} from '../utils/sortOrder'
import { formatPlaceText } from '../utils/sortPlace'
import { buildSortPiles, pileEntryCheckKey, pileEntryCounts } from '../utils/sortPiles'
import {
  formatSortLocation,
  formatSortPage,
  formatSortPocket,
} from '../utils/sortLocation'
import { isAutoApproved } from '../utils/scanGroups'
import { SORT_SECTIONS, SORT_SECTION_COLORS, sortSectionLabel } from '../utils/sortSections'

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

function decisionLabel(t, record, decision) {
  if (decision === 'keep_both' && record?.ordered?.upgrade) {
    return t('sortCards.guide.decisionOrderedSwap')
  }
  return {
    swap: t('sortCards.guide.decisionSwap'),
    keep: t('sortCards.guide.decisionKeep'),
    keep_both: t('sortCards.guide.decisionKeepBoth'),
  }[decision] || verdictLabel(t, decision, record)
}

function StepHeader({ step, title, subtitle }) {
  const { t } = useSettings()
  return (
    <header className="space-y-2">
      <div className="flex items-center gap-2">
        <div className="flex flex-1 gap-1" aria-hidden="true">
          {Array.from({ length: SORT_STAGE_TOTAL }, (_, index) => index + 1).map(number => (
            <span
              key={number}
              className={`h-1.5 flex-1 rounded-full ${number <= step ? 'bg-brand-red' : 'bg-border'}`}
            />
          ))}
        </div>
        <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-text-muted">
          {fill(t('sortCards.guide.stepOf'), { step, total: SORT_STAGE_TOTAL })}
        </span>
      </div>
      <div className="space-y-1">
        <h1 tabIndex={-1} className="text-xl font-bold leading-tight text-text-primary">{title}</h1>
        {subtitle ? <p className="text-sm text-text-secondary">{subtitle}</p> : null}
      </div>
    </header>
  )
}

function PhotoThumb({ jobId, item, label, className = 'h-24 w-[74px]' }) {
  const photo = useScanItemPhoto(jobId, item)
  const [zoom, setZoom] = useState(false)
  const ready = photo.url && photo.status === 'ready'
  const frame = ready ? (
    <img src={photo.url} alt="" className="h-full w-full object-contain" />
  ) : photo.status === 'loading' ? (
    <span className="unified-card-skeleton block h-full w-full" />
  ) : (
    <Camera size={18} className="text-text-muted" aria-hidden />
  )
  return (
    <>
      {ready ? (
        <button
          type="button"
          aria-label={label}
          title={label}
          onClick={event => {
            event.stopPropagation()
            photo.loadFull?.()
            setZoom(true)
          }}
          className={`grid ${className} flex-shrink-0 cursor-zoom-in place-items-center overflow-hidden rounded-xl border border-border bg-bg-primary/60`}
        >
          {frame}
        </button>
      ) : (
        <div
          role="img"
          aria-label={label}
          className={`grid ${className} flex-shrink-0 place-items-center overflow-hidden rounded-xl border border-border bg-bg-primary/60`}
        >
          {frame}
        </div>
      )}
      {zoom && ready ? (
        <ImageZoomOverlay src={photo.fullUrl || photo.url} alt={label} onClose={() => setZoom(false)} />
      ) : null}
    </>
  )
}

function PileCatalogueArtwork({ jobId, item, record, name, zoomLabel }) {
  const catalogue = useCatalogueArt(record, 'small')
  const [failedCatalogueSrc, setFailedCatalogueSrc] = useState(null)
  const [zoom, setZoom] = useState(false)
  const catalogueFailed = Boolean(catalogue.failed)
    || Boolean(catalogue.src && failedCatalogueSrc === catalogue.src)
  const catalogueUsable = Boolean(catalogue.url) && !catalogueFailed
  // Only fetch the scan photo when the catalogue art is missing or failed, so
  // a pile row with artwork never pulls the scan beside it.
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
        <span data-pile-artwork={artwork} className={frameClass}>
          {content}
        </span>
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
  const requestedStage = searchParams.get('finish') === '1' ? 'check' : null

  const [starting, setStarting] = useState(true)
  const [block, setBlock] = useState(null) // {kind, message, openId}
  const [stage, setStage] = useState(null)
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
  const [holoTicks, setHoloTicks] = useState({})
  const [expandedChoices, setExpandedChoices] = useState({})
  const [scanCheckReverse, setScanCheckReverse] = useState(false)
  const [planEditMode, setPlanEditMode] = useState(false)
  const [checkedPiles, setCheckedPiles] = useState(() => new Set())
  const [findCardItem, setFindCardItem] = useState(null)
  const [answersOpen, setAnswersOpen] = useState(false)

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
  const pileStorageKey = view?.plan
    ? `sort-pile-checks:${jobId}:${view.plan.frozen_at || 'plan'}`
    : ''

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
    const entries = Array.isArray(view?.holos) ? view.holos : []
    const next = {}
    for (const entry of entries) {
      if (entry && entry.item_id != null) next[entry.item_id] = entry.special === true
    }
    setHoloTicks(next)
  }, [view?.rev, jobId])

  useEffect(() => {
    if (view && stage === null) setStage(initialSortStage(view, requestedStage))
  }, [view, stage, requestedStage])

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

  async function saveAnswerChoices(choices) {
    if (!view || saving) return { ok: false, busy: true }
    setSaving(true)
    try {
      const updated = await putSortChoices(jobId, view.rev, choices)
      queryClient.setQueryData(['sort-job', jobId], updated)
      return { ok: true, updated }
    } catch (error) {
      if (error?.response?.status === 409
        && error?.response?.data?.detail?.code === 'stale_rev') {
        try {
          await viewQuery.refetch()
        } catch {
          // Keep the plain refusal visible even if the refresh also fails.
        }
      }
      return { ok: false, error }
    } finally {
      setSaving(false)
    }
  }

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
      const rawInfo = sortAnswerErrorInfo(error)
      const info = sortAnswerErrorInfo(error, { itemName: answerItemName(rawInfo.itemId) })
      toast.error(formatSortAnswerErrorInfo(info, t) || t('sortCards.guide.answerFailed'))
      return null
    } finally {
      setSaving(false)
    }
  }

  async function skipPhotos(targetItems) {
    const list = (Array.isArray(targetItems) ? targetItems : []).filter(Boolean)
    if (saving || list.length === 0) return
    setSaving(true)
    try {
      for (const item of list) {
        await resolveScanJobItem(jobId, item.id, null, {
          reviewGroup: item.matches?.length ? 'needsReview' : 'failed',
        })
      }
    } catch (error) {
      toast.error(getApiErrorMessage(error, t('sortCards.guide.answerFailed')))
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

  async function skipItem(item) {
    await skipPhotos([item])
  }

  async function reopenSkippedItem(item) {
    if (saving || !item?.id) return null
    setSaving(true)
    let updated = null
    try {
      updated = await reopenScanJobItem(jobId, item.id)
    } catch (error) {
      toast.error(getApiErrorMessage(error, t('sortCards.guide.answerFailed')))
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

  async function openFixCard(item) {
    if (saving || !item) return
    if (item.reviewOutcome?.result !== 'dismissed') {
      setFindCardItem(item)
      return
    }
    const reopened = await reopenSkippedItem(item)
    setFindCardItem(reopened || {
      ...item, resolved: false, reviewOutcome: null,
    })
  }

  function goStage(next, { keepEditMode = false } = {}) {
    setPlanEditMode(previous => ((next === 'place' || keepEditMode) ? previous : false))
    void submitChoices({ _stage: next }, next)
  }

  function openQuestionStage(next, itemId = null) {
    setAnswersOpen(false)
    if (!next) return
    if (view?.plan && typeof view.plan === 'object' && !['list', 'check', 'piles'].includes(next)) {
      setPlanEditMode(true)
      goStage(next, { keepEditMode: true })
    } else {
      goStage(next)
    }
    if (itemId != null) {
      window.setTimeout(() => {
        const article = Array.from(document.querySelectorAll('[data-scan-check], [data-sort-item], article'))
          .find(node => node.textContent?.includes(answerItemName(itemId)))
        article?.scrollIntoView?.({ block: 'center' })
      }, 0)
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

  async function putCardsAway() {
    if (filing || saving || !view) return
    if (view.plan && Array.isArray(view.plan.tasks)) {
      void goStage('piles')
      return
    }
    setFilingError('')
    setFiling(true)
    const toFile = sortItemsToFile(view)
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
        setStage('piles')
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

  async function continueHolos() {
    if (saving || !view) return
    const entries = (Array.isArray(view.holos) ? view.holos : [])
      .filter(entry => entry && entry.item_id != null)
    const nextStage = nextSortStage('finish')
    const allDecided = entries.every(entry => entry.special === true || entry.special === false)
    const unchanged = entries.every(entry => (
      (holoTicks[entry.item_id] === true) === (entry.special === true)
    ))
    if (allDecided && unchanged) {
      setStage(nextStage)
      return
    }
    const choices = {}
    for (const entry of entries) {
      choices[String(entry.item_id)] = { special: holoTicks[entry.item_id] === true }
    }
    await submitChoices(choices, nextStage)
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
  const rawStage = stage || initialSortStage(view, requestedStage)
  const hasPlan = Boolean(view.plan && typeof view.plan === 'object' && Array.isArray(view.plan.tasks))
  const currentStage = hasPlan && !['list', 'check', 'piles'].includes(rawStage) && !planEditMode
    ? 'list'
    : rawStage
  const choices = view.choices && typeof view.choices === 'object' ? view.choices : {}
  const answers = Array.isArray(view.answers) ? view.answers : []
  const itemsById = new Map(items.map(entry => [entry.id, entry]))
  const placeResults = view.places && typeof view.places === 'object' ? view.places : {}
  const boxName = binderName(t, bindersById, setup.boxBinderId)
  const placeContext = { places: placeResults, choices, boxName, holdName }
  const unsure = unsureSortItems(items, choices)
  const finishQuestions = finishSortQuestions(view)
  const chooseQuestions = chooseSortQuestions(view)
  const placeQuestions = placeSortQuestions(view)
  const verdicts = sortVerdicts(view)
  const duplicateQuestions = sortQuestions(view, ['duplicate'])
  const missingQuestions = sortQuestions(view, ['missing_card'])
  const verdictsById = new Map(verdicts.map(record => [String(record.item_id), record]))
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
  const chooseCards = verdicts.filter(record => (
    record.reason !== 'duplicate'
    && record.reason !== 'duplicate_other'
    && record.reason !== 'duplicate_owned'
    && !['finish', 'duplicate'].includes(record.question)
    && (Array.isArray(record.copies) && record.copies.length > 0
      || ['swap', 'keep', 'same', 'keep_both'].includes(record.verdict))
  ))
  const placeCards = verdicts.filter(record => ['new', 'swap', 'keep_both'].includes(record.verdict))
  const orderedFinishQuestions = sortQuestionsReverseScan(finishQuestions, itemsById)
  const orderedChooseQuestions = sortQuestionsReverseScan(chooseQuestions, itemsById)
  const orderedPlaceQuestions = sortQuestionsReverseScan(placeQuestions, itemsById)
  const orderedDuplicateQuestions = sortQuestionsReverseScan(duplicateQuestions, itemsById)
  const orderedMissingQuestions = sortQuestionsReverseScan(missingQuestions, itemsById)
  const orderedChooseCards = sortVerdictsReverseScan(chooseCards, itemsById)
  const orderedPlaceCards = sortVerdictsReverseScan(placeCards, itemsById)

  const backToSort = (
    <div className="flex flex-wrap items-center gap-2">
      <Link to="/sort" className="btn-ghost min-h-11 px-3 text-xs">
        <ArrowLeft size={15} aria-hidden />
        {t('sortCards.guide.backToSort')}
      </Link>
      {answers.length > 0 && currentStage !== 'list' ? (
        <button
          type="button"
          data-your-answers="true"
          onClick={() => setAnswersOpen(true)}
          className="btn-secondary min-h-11 px-3 text-xs"
        >
          {t('sortCards.guide.yourAnswers')}
        </button>
      ) : null}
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

  if (answersOpen) {
    return (
      <SortAnswersScreen
        view={view}
        bindersById={bindersById}
        holdName={holdName}
        boxName={boxName}
        placeTextFor={entry => placeText(t, bindersById, entry, placeContext)}
        saving={saving}
        onSaveChoices={saveAnswerChoices}
        onBack={() => setAnswersOpen(false)}
        onOpenStage={openQuestionStage}
      />
    )
  }

  if (currentStage === 'which_card') {
    const whichCardItems = sortItemsReverseScan(items.filter(item => {
      if (!item || item.resolved) return false
      if (item.status !== 'done' && item.status !== 'failed') return false
      if (isAutoApproved(item)) return false
      const choice = choices[String(item.id)]
      const answered = Boolean(choice && typeof choice.card_id === 'string' && choice.card_id)
      return answered || unsure.includes(item)
    }))
    const noSuggestionTargets = noSuggestionSortItems(items, choices)
    const skippedPhotos = sortItemsReverseScan(items.filter(item => (
      item?.resolved && item?.reviewOutcome?.result === 'dismissed'
    )))
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.which_card}
          title={t('sortCards.guide.whichCardTitle')}
          subtitle={t('sortCards.guide.whichCardSubtitle')}
        />
        {whichCardItems.length === 0 && orderedMissingQuestions.length === 0 ? (
          <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
            {t('sortCards.guide.whichCardEmpty')}
          </p>
        ) : null}
        {noSuggestionTargets.length >= 2 ? (
          <button
            type="button"
            data-skip-no-suggestions="true"
            disabled={saving}
            onClick={() => void skipPhotos(noSuggestionTargets)}
            className="btn-secondary min-h-11 w-full justify-center text-xs disabled:opacity-50"
          >
            {saving ? t('sortCards.guide.skipping') : t('sortCards.guide.skipAllNoSuggestions')}
          </button>
        ) : null}
        {whichCardItems.length > 0 ? (
          <div className="space-y-3">
            {whichCardItems.map(item => (
              <SortCardMatch
                key={item.id}
                jobId={jobId}
                item={item}
                record={verdictsById.get(String(item.id)) || null}
                matches={Array.isArray(item.matches) ? item.matches : []}
                choiceCardId={
                  typeof choices[String(item.id)]?.card_id === 'string'
                    ? choices[String(item.id)].card_id
                    : null
                }
                saving={saving}
                onChoose={match => submitChoices({
                  [String(item.id)]: { card_id: match.id },
                })}
                onSkip={() => skipItem(item)}
                onFindCard={() => setFindCardItem(item)}
                t={t}
              />
            ))}
          </div>
        ) : null}
        {skippedPhotos.length > 0 ? (
          <section className="space-y-2" aria-label={t('sortCards.guide.skippedPhotos')}>
            <h2 className="text-xs font-black uppercase tracking-[0.12em] text-text-muted">
              {t('sortCards.guide.skippedPhotos')}
            </h2>
            <div className="space-y-2">
              {skippedPhotos.map(item => {
                const context = sortRecognizedSummary(item)
                return (
                  <div
                    key={item.id}
                    data-sort-skipped={item.id}
                    className="flex items-center gap-2 rounded-2xl border border-border bg-bg-card p-2"
                  >
                    <SortThumbnail jobId={jobId} item={item} record={null} />
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-bold uppercase tracking-[0.1em] text-text-muted">
                        {fill(t('sortCards.guide.photoNumber'), { number: Number(item.position ?? 0) + 1 })}
                      </p>
                      <p className="truncate text-sm font-semibold text-text-primary">
                        {context.name || t('sortCards.guide.noSuggestions')}
                      </p>
                      {context.meta ? (
                        <p className="truncate text-[11px] text-text-muted">{context.meta}</p>
                      ) : null}
                    </div>
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => void reopenSkippedItem(item)}
                      className="btn-secondary min-h-11 flex-shrink-0 px-3 text-xs disabled:opacity-50"
                    >
                      {t('sortCards.guide.showAgain')}
                    </button>
                  </div>
                )
              })}
            </div>
          </section>
        ) : null}
        {orderedMissingQuestions.length > 0 ? (
          <div className="space-y-3">
            {orderedMissingQuestions.map(question => (
              <article key={question.id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-3">
                <div className="flex items-center gap-3">
                  <PhotoThumb
                    jobId={jobId}
                    item={itemsById.get(question.item_id)}
                    label={fill(t('sortCards.guide.photoNumber'), { number: Number(itemsById.get(question.item_id)?.position ?? 0) + 1 })}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-text-primary">{question.name}</p>
                    <p className="text-xs text-text-secondary">{t('sortCards.guide.missingCardBody')}</p>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Link to={`/scans/${jobId}`} className="btn-secondary min-h-11 flex-1 justify-center text-xs">
                    {t('sortCards.guide.openReview')}
                  </Link>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void skipItem(itemsById.get(question.item_id))}
                    className="btn-ghost min-h-11 flex-1 justify-center text-xs"
                  >
                    {saving ? t('sortCards.guide.skipping') : t('sortCards.guide.skipPhoto')}
                  </button>
                </div>
              </article>
            ))}
          </div>
        ) : null}
        {findCardItem ? (
          <FindCardDialog
            jobId={jobId}
            item={findCardItem}
            t={t}
            onClose={() => setFindCardItem(null)}
            onPicked={(updatedItem, match) => {
              const itemId = findCardItem.id
              setFindCardItem(null)
              void submitChoices({ [String(itemId)]: { card_id: match.id } })
            }}
          />
        ) : null}
        <GuideFooter
          next={() => goStage(nextSortStage('which_card'))}
          nextDisabled={saving || stageBlocked(view, 'which_card')}
          nextLabel={t('sortCards.guide.continue')}
        />
      </div>
    )
  }

  if (currentStage === 'finish') {
    const holoEntries = sortByIdReverseScan(
      (Array.isArray(view.holos) ? view.holos : [])
        .filter(entry => entry && entry.item_id != null),
      itemsById,
      entry => entry.item_id,
    )
    const showHoloList = orderedFinishQuestions.length === 0 && holoEntries.length > 0
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.finish}
          title={showHoloList ? t('sortCards.guide.holoTitle') : t('sortCards.guide.finishTitle')}
          subtitle={showHoloList ? t('sortCards.guide.holoBody') : t('sortCards.guide.finishSubtitle')}
        />
        {showHoloList ? (
          <div className="space-y-2">
            {holoEntries.map(holo => {
              const itemId = holo.item_id
              const record = verdictsById.get(String(itemId))
              const item = itemsById.get(itemId)
              const name = record?.name || t('sortCards.guide.newCard')
              const meta = [record?.set || record?.set_name, record?.rarity]
                .filter(Boolean)
                .join(' · ')
              const ticked = holoTicks[itemId] === true
              return (
                <div
                  key={itemId}
                  className={`flex min-h-[64px] w-full items-center gap-2 rounded-2xl border p-2 transition-colors ${
                    saving ? 'opacity-60' : ''
                  } ${
                    ticked
                      ? 'border-green bg-green/10'
                      : 'border-border bg-bg-card hover:border-text-muted'
                  }`}
                >
                  <SortThumbnail jobId={jobId} item={item} record={record} />
                  <button
                    type="button"
                    aria-pressed={ticked}
                    disabled={saving}
                    onClick={() => setHoloTicks(previous => ({
                      ...previous,
                      [itemId]: previous[itemId] !== true,
                    }))}
                    className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3 text-left disabled:cursor-default"
                  >
                    <span className="min-w-0 flex-1 space-y-0.5">
                      <span className="block break-words text-sm font-semibold text-text-primary">
                        {name}
                      </span>
                      {meta ? (
                        <span className="block truncate text-xs text-text-secondary">{meta}</span>
                      ) : null}
                    </span>
                    <span
                      className={`grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl border-2 transition-colors ${
                        ticked ? 'border-green bg-green text-white' : 'border-border'
                      }`}
                      aria-hidden="true"
                    >
                      {ticked ? <Check size={22} /> : null}
                    </span>
                  </button>
                </div>
              )
            })}
          </div>
        ) : orderedFinishQuestions.length === 0 ? (
          <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
            {t('sortCards.guide.finishEmpty')}
          </p>
        ) : (
          <div className="space-y-3">
            {orderedFinishQuestions.map(question => {
              const record = verdicts.find(entry => entry.item_id === question.item_id)
              const item = itemsById.get(question.item_id)
              return (
                <article key={question.id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
                  <div className="flex gap-3">
                    <div className="w-24 flex-shrink-0">
                      <NewCardArtwork
                        jobId={jobId}
                        item={item}
                        record={record}
                        zoomLabel={t('card.zoomImage')}
                      />
                    </div>
                    <div className="min-w-0 flex-1 space-y-2">
                      <h2 className="text-sm font-semibold text-text-primary">
                        {fill(t('sortCards.guide.finishQuestion'), {
                          name: record?.name || fill(t('sortCards.guide.photoNumber'), { number: Number(record?.position ?? 0) + 1 }),
                        })}
                      </h2>
                      <div className="grid grid-cols-1 gap-2 min-[360px]:grid-cols-2">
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
                    </div>
                  </div>
                </article>
              )
            })}
          </div>
        )}
        {showHoloList ? (
          <GuideFooter
            back={{
              onClick: () => goStage(previousSortStage('finish')),
              disabled: saving,
            }}
            next={() => void continueHolos()}
            nextDisabled={saving}
          />
        ) : (
          <GuideFooter
            back={{
              onClick: () => goStage(previousSortStage('finish')),
              disabled: saving,
            }}
            next={() => goStage(nextSortStage('finish'))}
            nextDisabled={saving || stageBlocked(view, 'finish')}
          />
        )}
      </div>
    )
  }

  if (currentStage === 'scan_check') {
    const scanRows = sortScanCheckRows(items, verdictsById)
    const orderedScanRows = scanCheckReverse ? [...scanRows].reverse() : scanRows
    const detectedCount = scanRows.filter(row => row.detected).length
    const removedCount = scanRows.filter(row => row.dismissed).length
    const withoutCount = scanRows.length - detectedCount - removedCount
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.scan_check}
          title={t('sortCards.guide.scanCheckTitle')}
          subtitle={t('sortCards.guide.scanCheckSubtitle')}
        />
        <div className="space-y-2 rounded-2xl border border-border bg-bg-card p-3">
          <p
            data-scan-check-summary="true"
            className="text-sm font-semibold text-text-primary"
          >
            {fill(t('sortCards.guide.scanCheckSummary'), {
              photos: scanRows.length,
              cards: detectedCount,
              without: withoutCount,
            })}
            {removedCount > 0
              ? ` · ${fill(t('sortCards.guide.scanCheckRemovedCount'), { removed: removedCount })}`
              : ''}
          </p>
          <button
            type="button"
            data-scan-order-toggle="true"
            aria-pressed={scanCheckReverse}
            onClick={() => setScanCheckReverse(previous => !previous)}
            className="btn-secondary min-h-11 w-full justify-center text-xs"
          >
            <ArrowUpDown size={14} aria-hidden="true" />
            {scanCheckReverse
              ? t('sortCards.guide.scanCheckPileOrder')
              : t('sortCards.guide.scanCheckScanOrder')}
          </button>
          {!view.plan ? (
            <ScanMissedCardAction
              jobId={jobId}
              disabled={saving}
              className="btn-secondary min-h-11 w-full justify-center text-xs disabled:opacity-50"
              onUploaded={async () => {
                await queryClient.invalidateQueries({ queryKey: ['sort-job', jobId] })
                await viewQuery.refetch()
              }}
            />
          ) : null}
        </div>
        {scanRows.length === 0 ? (
          <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
            {t('sortCards.guide.scanCheckEmpty')}
          </p>
        ) : (
          <div className="space-y-2">
            {orderedScanRows.map(row => {
              const item = row.item
              const finishText = row.variant ? finishLabel(t, row.variant) : ''
              const details = [row.meta, finishText, row.condition].filter(Boolean).join(' · ')
              const contextText = [row.contextName, row.contextMeta].filter(Boolean).join(' · ')
              return (
                <article
                  key={item.id}
                  data-scan-check={item.id}
                  data-scan-check-detected={row.detected ? 'true' : 'false'}
                  className={`flex items-start gap-2 rounded-2xl border p-2 ${
                    row.dismissed
                      ? 'border-border bg-bg-card opacity-60'
                      : row.detected
                        ? 'border-border bg-bg-card'
                        : 'border-yellow/50 bg-yellow/10'
                  }`}
                >
                  <PhotoThumb
                    jobId={jobId}
                    item={item}
                    label={fill(t('sortCards.guide.photoNumber'), { number: row.photoNumber })}
                    className="h-20 w-[58px]"
                  />
                  {row.detected ? (
                    <div className="w-10 flex-shrink-0">
                      <CatalogueArtwork
                        record={row.record}
                        size="small"
                        zoomable
                        zoomLabel={t('card.zoomImage')}
                      />
                    </div>
                  ) : null}
                  <div className="min-w-0 flex-1 space-y-1">
                    <p className="text-[10px] font-bold uppercase tracking-[0.1em] text-text-muted">
                      {fill(t('sortCards.guide.photoNumber'), { number: row.photoNumber })}
                    </p>
                    <p className={`break-words text-sm font-semibold ${
                      row.detected ? 'text-text-primary' : row.dismissed ? 'text-text-muted' : 'text-yellow'
                    }`}
                    >
                      {row.dismissed
                        ? t('sortCards.guide.scanCheckRemoved')
                        : row.detected
                          ? row.name
                          : t('sortCards.guide.scanCheckNoCard')}
                    </p>
                    {details ? (
                      <p className="break-words text-xs text-text-secondary">{details}</p>
                    ) : null}
                    {!row.detected && contextText ? (
                      <p className="break-words text-[11px] text-text-muted">{contextText}</p>
                    ) : null}
                    {!view.plan ? (
                      <div className="mt-1 flex flex-wrap gap-2">
                        {row.dismissed ? (
                          <button
                            type="button"
                            data-scan-put-back={item.id}
                            disabled={saving}
                            onClick={() => void reopenSkippedItem(item)}
                            className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
                          >
                            <Undo2 size={12} aria-hidden="true" />
                            {t('sortCards.guide.scanCheckPutBack')}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          disabled={saving}
                          onClick={() => void openFixCard(item)}
                          className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
                        >
                          <Search size={12} aria-hidden="true" />
                          {t('sortCards.guide.fixCard')}
                        </button>
                        {!row.dismissed && !item.resolved && (item.status === 'done' || item.status === 'failed') ? (
                          <button
                            type="button"
                            data-scan-remove={item.id}
                            disabled={saving}
                            onClick={() => void skipItem(item)}
                            className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
                          >
                            <Trash2 size={12} aria-hidden="true" />
                            {t('sortCards.guide.scanCheckRemove')}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </article>
              )
            })}
          </div>
        )}
        {findCardItem ? (
          <FindCardDialog
            jobId={jobId}
            item={findCardItem}
            t={t}
            onClose={() => setFindCardItem(null)}
            onPicked={(_updatedItem, match) => {
              const itemId = findCardItem.id
              setFindCardItem(null)
              void submitChoices({ [String(itemId)]: { card_id: match.id } })
            }}
          />
        ) : null}
        <GuideFooter
          back={{
            onClick: () => goStage(previousSortStage('scan_check')),
            disabled: saving,
          }}
          next={() => goStage(nextSortStage('scan_check'))}
          nextDisabled={saving}
        />
      </div>
    )
  }

  if (currentStage === 'choose') {
    const collapseChoice = key => setExpandedChoices(previous => ({ ...previous, [key]: false }))
    const reopenChoice = key => setExpandedChoices(previous => ({ ...previous, [key]: true }))
    const decisionButtons = (record, options, { recommended = null, chosen = null } = {}) => (
      <div
        data-decision-row="true"
        className="grid gap-2"
        style={{ gridTemplateColumns: `repeat(${Math.max(options.length, 1)}, minmax(0, 1fr))` }}
      >
        {options.map(option => {
          const isRecommended = recommended === option.decision
          const isChosen = chosen === option.decision
          return (
            <button
              key={option.decision}
              type="button"
              disabled={saving}
              aria-pressed={options.length === 1}
              aria-label={isRecommended
                ? `${option.label} — ${t('sortCards.guide.recommended')}`
                : undefined}
              data-recommended={isRecommended ? 'true' : undefined}
              data-chosen={isChosen ? 'true' : undefined}
              onClick={() => {
                collapseChoice(`choose:${record.item_id}`)
                void submitChoices({
                  [String(record.item_id)]: { decision: option.decision },
                })
              }}
              className={`flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 break-words rounded-xl px-2 py-1.5 text-center text-xs font-semibold leading-tight disabled:opacity-50 ${
                isChosen
                  ? 'border-2 border-green bg-green/15 text-text-primary'
                  : isRecommended
                    ? 'border-2 border-brand-red bg-brand-red/10 text-text-primary'
                    : 'border border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
              }`}
            >
              <span className="break-words">{option.label}</span>
              {isRecommended ? (
                <span className="text-[9px] font-black uppercase tracking-[0.08em] text-brand-red-light">
                  {t('sortCards.guide.recommended')}
                </span>
              ) : null}
            </button>
          )
        })}
      </div>
    )
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.choose}
          title={orderedChooseCards.length
            ? t('sortCards.guide.chooseTitle')
            : orderedDuplicateQuestions.length
              ? t('sortCards.guide.chooseTitleNewOnly')
              : t('sortCards.guide.chooseEmpty')}
          subtitle={orderedChooseCards.length
            ? (() => {
              const cardsWithCopies = orderedChooseCards.filter(record => (
                Array.isArray(record.copies) && record.copies.length > 0
              ))
              if (cardsWithCopies.length > 1) {
                return fill(t('sortCards.guide.chooseTitleCopiesMany'), {
                  count: cardsWithCopies.length,
                })
              }
              if (cardsWithCopies.length === 1) {
                return fill(t('sortCards.guide.chooseTitleCopies'), {
                  name: cardsWithCopies[0].name,
                })
              }
              return null
            })()
            : null}
        />

        {orderedDuplicateQuestions.map(question => {
          const record = verdictsById.get(String(question.item_id))
          const duplicateKey = `duplicate:${question.id}`
          const winnerId = choices[String(question.item_id)]?.duplicate_winner ?? null
          const answered = winnerId != null
          const open = expandedChoices[duplicateKey] ?? !answered
          const optionPrinting = option => {
            const bits = [option?.set_id, option?.number].filter(Boolean)
            if (bits.length) return bits.join(' · ')
            const item = itemsById.get(option?.item_id)
            return fill(t('sortCards.guide.duplicateOption'), {
              position: Number(item?.position ?? 0) + 1,
            })
          }
          if (answered && !open) {
            const winnerOption = (question.options || [])
              .find(option => option.item_id === winnerId)
            const winnerItem = itemsById.get(winnerId)
            const winnerRecord = verdictsById.get(String(winnerId))
            return (
              <AnsweredSummary
                key={question.id}
                dataAttribute={{ 'data-sort-answered': `duplicate:${question.item_id}` }}
                thumbnail={(
                  <SortThumbnail jobId={jobId} item={winnerItem} record={winnerRecord} />
                )}
                title={winnerRecord?.name || record?.name || t('sortCards.guide.newCard')}
                subtitle={winnerOption ? optionPrinting(winnerOption) : ''}
                detail={winnerOption
                  ? [winnerOption.variant ? finishLabel(t, winnerOption.variant) : null, winnerOption.condition]
                    .filter(Boolean).join(' · ')
                  : ''}
                onOpen={() => reopenChoice(duplicateKey)}
                openLabel={t('sortCards.guide.changeAnswer')}
              />
            )
          }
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
              <div className="grid grid-cols-2 gap-2">
                {sortByIdReverseScan(question.options || [], itemsById, option => option.item_id)
                  .map(option => {
                  const item = itemsById.get(option.item_id)
                  const optionRecord = verdictsById.get(String(option.item_id))
                  const recommended = question.recommended_item_id != null
                    && String(question.recommended_item_id) === String(option.item_id)
                  return (
                    <div
                      key={option.item_id}
                      data-duplicate-option={option.item_id}
                      data-recommended={recommended ? 'true' : undefined}
                      className={`space-y-2 rounded-xl border p-2 ${
                        recommended
                          ? 'border-2 border-brand-red bg-brand-red/10'
                          : 'border-border bg-bg-elevated'
                      }`}
                    >
                      <NewCardArtwork
                        jobId={jobId}
                        item={item}
                        record={optionRecord}
                        zoomLabel={t('card.zoomImage')}
                      />
                      <p className="text-center text-xs font-semibold text-text-primary">
                        {optionPrinting(option)}
                      </p>
                      <p className="text-center text-[11px] text-text-muted">
                        {[option.variant ? finishLabel(t, option.variant) : null, option.condition]
                          .filter(Boolean).join(' · ')}
                      </p>
                      <button
                        type="button"
                        disabled={saving}
                        aria-label={recommended
                          ? `${t('sortCards.guide.duplicateUseThisOne')} — ${t('sortCards.guide.duplicateRecommended')}`
                          : undefined}
                        onClick={() => {
                          collapseChoice(duplicateKey)
                          void submitChoices({
                            [String(question.item_id)]: { duplicate_winner: option.item_id },
                          })
                        }}
                        className={`flex min-h-11 w-full flex-col items-center justify-center gap-0.5 rounded-xl border px-2 py-2 text-xs font-semibold disabled:opacity-50 ${
                          recommended
                            ? 'border-brand-red bg-bg-card text-text-primary hover:border-text-muted'
                            : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
                        }`}
                      >
                        <span>{t('sortCards.guide.duplicateUseThisOne')}</span>
                        {recommended ? (
                          <span className="text-[9px] font-black uppercase tracking-[0.08em] text-brand-red-light">
                            {t('sortCards.guide.duplicateRecommended')}
                          </span>
                        ) : null}
                      </button>
                    </div>
                  )
                  })}
              </div>
            </article>
          )
        })}

        {orderedChooseCards.map(record => {
          const question = orderedChooseQuestions.find(entry => entry.item_id === record.item_id && entry.type !== 'duplicate')
          const chooseKey = `choose:${record.item_id}`
          const answer = choices[String(record.item_id)] || {}
          const answered = !question && typeof answer.decision === 'string'
          const open = expandedChoices[chooseKey] ?? !answered
          const orderedUpgrade = (question?.type === 'keep_both' && question.ordered_upgrade === true)
            || record.ordered?.upgrade === true
          const orderedUpgradeNote = orderedUpgrade
            ? fill(t('sortCards.guide.orderedSwapMoves'), { binder: holdName || boxName })
            : ''
          if (answered && !open) {
            const chosenCopy = (record.copies || [])
              .find(copyItem => copyItem.copy_id === answer.copy_id)
            const summaryDetail = [
              chosenCopy ? locationText(t, bindersById, chosenCopy.location) : '',
              orderedUpgrade && answer.decision === 'keep_both' ? orderedUpgradeNote : '',
            ].filter(Boolean).join(' · ')
            return (
              <AnsweredSummary
                key={record.item_id}
                dataAttribute={{ 'data-sort-answered': `choose:${record.item_id}` }}
                thumbnail={(
                  <SortThumbnail
                    jobId={jobId}
                    item={itemsById.get(record.item_id)}
                    record={record}
                  />
                )}
                title={record.name}
                subtitle={decisionLabel(t, record, answer.decision)}
                detail={summaryDetail}
                onOpen={() => reopenChoice(chooseKey)}
                openLabel={t('sortCards.guide.changeAnswer')}
              />
            )
          }
          const movableCopies = (record.copies || []).filter(copyItem => copyItem?.movable === true)
          const canSwap = movableCopies.length === 1
            || (movableCopies.length > 1 && Boolean(answer.copy_id))
            || (record.copies || []).some(copyItem => copyItem?.location?.reason === 'ordered')
          const decisionOptions = (() => {
            if (orderedUpgrade) {
              return [
                { decision: 'keep_both', label: t('sortCards.guide.decisionOrderedSwap') },
                { decision: 'keep', label: t('sortCards.guide.decisionKeep') },
              ]
            }
            if (question?.type === 'choose_copy') {
              return [
                { decision: 'keep_both', label: t('sortCards.guide.decisionKeepBoth') },
                { decision: 'keep', label: t('sortCards.guide.decisionKeep') },
              ]
            }
            if (question?.type === 'compare') {
              return [
                ...(canSwap ? [{ decision: 'swap', label: t('sortCards.guide.decisionSwap') }] : []),
                { decision: 'keep_both', label: t('sortCards.guide.decisionKeepBoth') },
                { decision: 'keep', label: t('sortCards.guide.decisionKeep') },
              ]
            }
            if (question?.type === 'keep_both') {
              return [
                { decision: 'keep_both', label: t('sortCards.guide.decisionKeepThisToo') },
                { decision: 'keep', label: t('sortCards.guide.decisionKeep') },
              ]
            }
            return [
              ...(canSwap ? [{ decision: 'swap', label: t('sortCards.guide.decisionSwap') }] : []),
              { decision: 'keep_both', label: t('sortCards.guide.decisionKeepBoth') },
              { decision: 'keep', label: t('sortCards.guide.decisionKeep') },
            ]
          })()
          const recommendedDecision = (() => {
            if (orderedUpgrade) return 'keep_both'
            if (!question && ['swap', 'keep', 'keep_both'].includes(record.verdict)
              && decisionOptions.some(option => option.decision === record.verdict)) {
              return record.verdict
            }
            return null
          })()
          const chosenDecision = answered ? answer.decision : null
          const recommendedLabel = recommendedDecision
            ? decisionOptions.find(option => option.decision === recommendedDecision)?.label || ''
            : ''
          return (
            <article key={record.item_id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <h2 className="min-w-[8rem] flex-1 break-words text-sm font-semibold text-text-primary">
                  {record.name}
                </h2>
                <div className="flex flex-shrink-0 items-center gap-1">
                  <span className="rounded-full border border-border bg-bg-elevated px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-text-secondary">
                    {verdictLabel(t, record.verdict, record)}
                  </span>
                  {answered ? (
                    <button
                      type="button"
                      onClick={() => collapseChoice(chooseKey)}
                      className="btn-ghost min-h-9 px-2 text-[11px]"
                    >
                      {t('sortCards.guide.collapse')}
                    </button>
                  ) : null}
                </div>
              </div>
              {(() => {
                const item = itemsById.get(record.item_id)
                const copyOptions = question?.type === 'choose_copy' ? (question.options || []) : (record.copies || [])
                const factsFor = (value) => (
                  <div className="flex flex-wrap justify-center gap-1 text-[10px] text-text-secondary">
                    <span className="rounded-full border border-border bg-bg-primary px-1.5 py-0.5">
                      {value.rarity || '—'}
                    </span>
                    <span className="rounded-full border border-border bg-bg-primary px-1.5 py-0.5">
                      {finishLabel(t, value.variant)}
                    </span>
                    <span className="rounded-full border border-border bg-bg-primary px-1.5 py-0.5">
                      {value.condition}
                    </span>
                  </div>
                )
                return (
                  <div className="space-y-3">
                    {question?.type === 'choose_copy' ? (
                      <p className="text-xs text-text-secondary">{t('sortCards.guide.chooseTitleCopies').replace('{name}', record.name)}</p>
                    ) : null}
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1.5 rounded-xl border border-border bg-bg-primary/60 p-2">
                        <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-text-muted">
                          {t('sortCards.guide.newCard')}
                        </p>
                        <NewCardArtwork
                          jobId={jobId}
                          item={item}
                          record={record}
                          zoomLabel={t('card.zoomImage')}
                        />
                        {factsFor(record)}
                      </div>
                      {copyOptions.map(copyItem => (
                        <div key={copyItem.copy_id} className="space-y-1.5 rounded-xl border border-border bg-bg-primary/60 p-2">
                          <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-text-muted">
                            {t('sortCards.guide.yours')}
                          </p>
                          <CopyArtwork copy={copyItem} zoomLabel={t('card.zoomImage')} />
                          {factsFor(copyItem)}
                          <p className="text-center text-[11px] text-text-secondary">
                            {locationText(t, bindersById, copyItem.location)}
                          </p>
                          {question?.type === 'choose_copy' ? (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => {
                                collapseChoice(chooseKey)
                                void submitChoices({
                                  [String(record.item_id)]: {
                                    copy_id: copyItem.copy_id,
                                    decision: 'swap',
                                  },
                                })
                              }}
                              className="min-h-11 w-full rounded-xl border border-border bg-bg-elevated px-2 py-2 text-xs font-semibold text-brand-red hover:border-text-muted disabled:opacity-50"
                            >
                              {t('sortCards.guide.decisionTakeThis')}
                            </button>
                          ) : null}
                        </div>
                      ))}
                    </div>
                    {orderedUpgradeNote ? (
                      <p
                        data-ordered-upgrade-note="true"
                        className="rounded-xl border border-border bg-bg-primary/50 px-3 py-2 text-xs text-text-secondary"
                      >
                        {orderedUpgradeNote}
                      </p>
                    ) : null}
                    {decisionButtons(record, decisionOptions, {
                      recommended: recommendedDecision,
                      chosen: chosenDecision,
                    })}
                    {recommendedDecision ? (
                      <p className="flex items-center gap-1 text-[11px] text-text-muted">
                        <Check size={13} aria-hidden />
                        {fill(t('sortCards.guide.recommendedHint'), {
                          choice: recommendedLabel,
                        })}
                      </p>
                    ) : null}
                  </div>
                )
              })()}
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
        {orderedPlaceQuestions.map(question => {
          if (question.type === 'ordered_slot') {
            return (
              <article key={question.id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
                <div className="space-y-1">
                  <h2 className="text-sm font-semibold text-text-primary">{t('sortCards.guide.orderedTitle')}</h2>
                  <p className="text-xs text-text-secondary">{t('sortCards.guide.orderedBody')}</p>
                </div>
                <div className="space-y-2">
                  {sortByIdReverseScan(question.rows || [], itemsById, row => row.item_id).map(row => (
                    <div key={row.item_id} className="space-y-2 rounded-xl border border-border bg-bg-elevated p-2">
                      <div className="flex gap-2">
                        <SortThumbnail
                          jobId={jobId}
                          item={itemsById.get(row.item_id)}
                          record={verdictsById.get(String(row.item_id))}
                        />
                        <div className="min-w-0 flex-1">
                          <p className="break-words text-sm font-semibold text-text-primary">{row.name}</p>
                          <p className="text-xs text-text-secondary">
                            {fill(t('sortCards.guide.orderedRowSlot'), {
                              label: row.label || `${row.dex}`,
                              page: row.page ?? '—',
                              slot: row.slot ?? '—',
                            })}
                          </p>
                        </div>
                      </div>
                      <div className="grid grid-cols-1 min-[360px]:grid-cols-3 gap-2">
                        {['hold', 'after', 'skip'].map(action => (
                          <button
                            key={action}
                            type="button"
                            disabled={saving}
                            aria-pressed={row.chosen === action}
                            onClick={() => void submitChoices({
                              [String(row.item_id)]: { ordered_action: action },
                            })}
                            className={`min-h-11 rounded-xl border px-2 py-2 text-xs font-semibold disabled:opacity-50 ${
                              row.chosen === action
                                ? 'border-brand-red bg-brand-red/10 text-text-primary'
                                : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
                            }`}
                          >
                            {action === 'hold'
                              ? t('sortCards.guide.orderedHold')
                              : action === 'after'
                                ? t('sortCards.guide.orderedAfter')
                                : t('sortCards.guide.orderedSkip')}
                          </button>
                        ))}
                      </div>
                      {row.chosen === 'after' && !row.after ? (
                        <p className="text-[11px] text-text-muted">{t('sortCards.guide.orderedAfterUnavailable')}</p>
                      ) : null}
                    </div>
                  ))}
                </div>
              </article>
            )
          }
          if (question.type === 'spare') {
            return (
              <article key={question.id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
                <div className="flex gap-3">
                  <div className="w-20 flex-shrink-0">
                    <SortThumbnail
                      jobId={jobId}
                      item={itemsById.get(question.item_id)}
                      record={verdictsById.get(String(question.item_id))}
                    />
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <h2 className="text-sm font-semibold text-text-primary">{t('sortCards.guide.spareTitle')}</h2>
                    <p className="text-xs text-text-secondary">
                      {fill(t('sortCards.guide.spareBody'), {
                        section: sortSectionLabel(t, question.section) || '–',
                      })}
                    </p>
                  </div>
                </div>
                <div className="grid gap-2">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void submitChoices({
                      [String(question.item_id)]: { accept_spare: true },
                    })}
                    className="min-h-11 rounded-xl border border-border bg-bg-elevated px-3 py-2 text-left text-xs font-semibold text-text-primary hover:border-text-muted disabled:opacity-50"
                  >
                    {fill(t('sortCards.guide.useSpare'), {
                      binder: binderName(t, bindersById, question.spare?.binder_id),
                      page: question.spare?.page,
                    })}
                  </button>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void submitChoices({
                      [String(question.item_id)]: { accept_spare: false },
                    })}
                    className="min-h-11 rounded-xl border border-border bg-bg-elevated px-3 py-2 text-left text-xs font-semibold text-text-secondary hover:border-text-muted disabled:opacity-50"
                  >
                    {fill(t('sortCards.guide.keepInBox'), { box: boxName })}
                  </button>
                </div>
              </article>
            )
          }
          const isColour = question.type === 'colour'
          const offered = Array.isArray(view.sections) ? view.sections : SORT_SECTIONS
          const buttons = isColour
            ? (Array.isArray(question.sections) ? question.sections : offered)
            : offered
          const title = isColour
            ? fill(t('sortCards.guide.colourTitle'), {
              name: question.name || t('sortCards.guide.newCard'),
            })
            : fill(t('sortCards.guide.sectionQuestion'), {
              name: question.name || t('sortCards.guide.newCard'),
            })
          return (
            <article key={question.id} className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
              <div className="flex items-center gap-3">
                <SortThumbnail
                  jobId={jobId}
                  item={itemsById.get(question.item_id)}
                  record={verdictsById.get(String(question.item_id))}
                />
                <h2 className="min-w-0 flex-1 text-sm font-semibold text-text-primary">
                  {title}
                </h2>
              </div>
              {isColour ? (
                <p className="text-xs text-text-secondary">{t('sortCards.guide.colourBody')}</p>
              ) : null}
              <div
                className="grid grid-cols-2 min-[360px]:grid-cols-3 gap-1.5"
                role="group"
                aria-label={title}
              >
                {buttons.map(key => (
                  <button
                    key={key}
                    type="button"
                    disabled={saving}
                    onClick={() => void submitChoices({
                      [String(question.item_id)]: { section: key },
                    })}
                    className="flex min-h-11 min-w-0 items-center gap-1.5 rounded-xl border border-border bg-bg-elevated px-1.5 py-1.5 text-left text-xs font-semibold text-text-secondary hover:border-text-muted disabled:opacity-50"
                  >
                    <span
                      className="h-2.5 w-2.5 flex-shrink-0 rounded-sm"
                      style={{ background: SORT_SECTION_COLORS[key] }}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 break-words leading-tight">{sortSectionLabel(t, key)}</span>
                  </button>
                ))}
              </div>
            </article>
          )
        })}

        {orderedPlaceCards.length === 0 && orderedPlaceQuestions.length === 0 ? (
          <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
            {t('sortCards.guide.placeEmpty')}
          </p>
        ) : (
          <div className="space-y-2">
            {orderedPlaceCards.map(record => {
              const item = itemsById.get(record.item_id)
              const unitResult = placeResults[record.unit_key] || null
              return (
                <article key={record.item_id} className="flex gap-3 rounded-2xl border border-border bg-bg-card p-3">
                  <SortThumbnail jobId={jobId} item={item} record={record} />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-start justify-between gap-2">
                      <h2 className="min-w-0 break-words text-sm font-semibold text-text-primary">
                        {record.name}
                      </h2>
                      <span className="flex-shrink-0 rounded-full border border-border bg-bg-elevated px-2 py-0.5 text-[10px] font-bold uppercase tracking-[0.08em] text-text-secondary">
                        {verdictLabel(t, record.verdict, record)}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-text-secondary">
                      {placeText(t, bindersById, record, placeContext)}
                    </p>
                    {record.box_reason === 'blocked' || (unitResult?.blocked_by && !record.box_reason) ? (
                      <p className="mt-1 text-[11px] text-text-muted">
                        {t('sortCards.guide.blockedNote')}
                      </p>
                    ) : null}
                  </div>
                </article>
              )
            })}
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

  if (currentStage === 'check') {
    const blockers = checkBlockers(view)
    const checkCardCount = sortCheckCardCount(view)
    const newCards = sortVerdictsReverseScan(verdicts.filter(record => record.verdict === 'new' && record.place), itemsById)
    const keepBoth = sortVerdictsReverseScan(verdicts.filter(record => record.verdict === 'keep_both'), itemsById)
    const swaps = sortVerdictsReverseScan(verdicts.filter(record => record.verdict === 'swap'), itemsById)
    const unplaced = sortVerdictsReverseScan(verdicts.filter(record => (
      ['new', 'keep_both'].includes(record.verdict) && !record.place && !orderedHoldSortRecord(record)
    )), itemsById)
    const staying = sortVerdictsReverseScan(verdicts.filter(record => isStayingSortRecord(record)), itemsById)
    const summaryGroups = [
      { key: 'new', title: t('sortCards.guide.checkNew'), records: newCards },
      { key: 'keepBoth', title: t('sortCards.guide.checkKeepBoth'), records: keepBoth },
      { key: 'swap', title: t('sortCards.guide.checkSwap'), records: swaps },
      { key: 'unplaced', title: t('sortCards.guide.checkUnplaced'), records: unplaced },
    ]
    const stayingReason = record => {
      if (record.reason === 'duplicate_owned') return t('sortCards.guide.stayReasonDuplicateOwned')
      if (record.reason === 'duplicate') return t('sortCards.guide.stayReasonDuplicate')
      if (record.reason === 'duplicate_other') return t('sortCards.guide.stayReasonDuplicateOther')
      if (orderedHoldSortRecord(record)) return t('sortCards.guide.stayReasonOrderedHold')
      if (record.verdict === 'same') return t('sortCards.guide.stayReasonSame')
      return t('sortCards.guide.stayReasonKeep')
    }
    const progress = filingProgress
      ? fill(t('sortCards.guide.puttingAway'), {
        done: filingProgress.done,
        total: Math.max(filingProgress.total, 1),
      })
      : t('sortCards.guide.puttingAwaySimple')
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.check}
          title={t('sortCards.guide.checkTitle')}
          subtitle={fill(t(checkCardCount === 1 ? 'sortCards.guide.checkSubtitleOne' : 'sortCards.guide.checkSubtitle'), {
            count: checkCardCount,
            binder: holdName,
          })}
        />
        {blockers.length > 0 ? (
          <div data-check-blockers="true" className="space-y-2">
            {blockers.map(blocker => {
              const messageKey = {
                processing: 'sortCards.guide.checkBlockedProcessing',
                which_card: 'sortCards.guide.checkBlockedWhichCard',
                finish: 'sortCards.guide.checkBlockedFinish',
                choose: 'sortCards.guide.checkBlockedChoose',
                place: 'sortCards.guide.checkBlockedPlace',
              }[blocker.reason]
              const stageKey = {
                which_card: 'sortCards.guide.checkBlockedStageWhichCard',
                finish: 'sortCards.guide.checkBlockedStageFinish',
                choose: 'sortCards.guide.checkBlockedStageChoose',
                place: 'sortCards.guide.checkBlockedStagePlace',
              }[blocker.stage]
              return (
                <div
                  key={`${blocker.stage}:${blocker.reason}`}
                  data-check-blocker={blocker.reason}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-yellow/40 bg-yellow/10 px-3 py-2"
                >
                  <p className="min-w-0 flex-1 text-xs text-text-secondary">
                    {messageKey ? t(messageKey) : ''}
                  </p>
                  {blocker.reason !== 'processing' && stageKey ? (
                    <button
                      type="button"
                      disabled={saving || filing}
                      onClick={() => goStage(blocker.stage)}
                      className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
                    >
                      {fill(t('sortCards.guide.checkBlockedGo'), { stage: t(stageKey) })}
                    </button>
                  ) : null}
                </div>
              )
            })}
          </div>
        ) : null}
        {summaryGroups.map(group => group.records.length === 0 ? null : (
          <section key={group.key} className="space-y-2">
            <h2 className="flex items-baseline gap-2 text-sm font-black uppercase tracking-[0.12em] text-text-primary">
              {group.title}
              <span className="text-xs font-semibold text-text-muted">{group.records.length}</span>
            </h2>
            <div className="space-y-2">
              {group.records.map(record => (
                <div key={record.item_id} className="flex gap-3 rounded-2xl border border-border bg-bg-card p-3">
                  <SortThumbnail
                    jobId={jobId}
                    item={itemsById.get(record.item_id)}
                    record={record}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-text-primary">{record.name}</p>
                    <p className="text-xs text-text-secondary">
                      {placeText(t, bindersById, record, placeContext)}
                    </p>
                  </div>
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
                <div key={record.item_id} className="flex gap-3 rounded-2xl border border-border bg-bg-card p-3">
                  <SortThumbnail
                    jobId={jobId}
                    item={itemsById.get(record.item_id)}
                    record={record}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-text-primary">{record.name}</p>
                    <p className="text-xs text-text-secondary">{stayingReason(record)}</p>
                    <p className="text-[11px] text-text-muted">
                      {formatSortLocation(
                        t,
                        { kind: 'not_placed', binder_id: setup.holdBinderId },
                        { bindersById, fallbackBinder: holdName },
                      )}
                    </p>
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
        {filingError ? (
          <p role="alert" className="rounded-xl border border-brand-red/40 bg-brand-red/10 px-3 py-2 text-sm text-brand-red-light">
            {filingError}
          </p>
        ) : null}
        <GuideFooter
          back={{
            onClick: () => void goStage(previousSortStage('check')),
            disabled: saving || filing,
          }}
          next={() => void putCardsAway()}
          nextDisabled={filing || saving || stageBlocked(view, 'check')}
          nextLabel={filing
            ? progress
            : (view.plan && Array.isArray(view.plan.tasks)
              ? t('sortCards.guide.openTickList')
              : t('sortCards.guide.putAway'))}
          note={filingError || (view.plan ? null : t('sortCards.guide.putAwayNote'))}
        />
      </div>
    )
  }

  if (currentStage === 'piles') {
    const counts = pileEntryCounts(pileGroups)
    const totalPileCards = counts.cards
    const checkedCount = pileGroups.reduce((sum, group) => (
      sum + group.entries.filter(entry => checkedPiles.has(pileEntryCheckKey(group, entry))).length
    ), 0)
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.piles}
          title={t('sortCards.guide.pilesTitle')}
          subtitle={t('sortCards.guide.pilesSubtitle')}
        />
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-bg-card px-3 py-2">
          <p data-piles-summary="true" className="text-sm font-semibold text-text-primary">
            {fill(t('sortCards.guide.pilesSummary'), {
              cards: totalPileCards,
              groups: counts.groups,
              checked: checkedCount,
            })}
          </p>
          <button
            type="button"
            data-piles-skip="true"
            disabled={saving}
            onClick={() => void goStage('list')}
            className="btn-ghost min-h-11 px-3 text-xs disabled:opacity-50"
          >
            {t('sortCards.guide.pilesSkip')}
          </button>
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
                            </span>
                            <span className="block text-[11px] text-text-muted">
                              {fill(t('sortCards.guide.photoNumber'), { number: photoNumber })}
                              {entry.duplicate
                                ? (entry.cardMeta ? ` · ${entry.cardMeta}` : '')
                                : (entry.staying ? ` · ${t('sortCards.guide.pilesStaying')}` : '')}
                            </span>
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
        <GuideFooter
          back={{
            onClick: () => void goStage('check'),
            disabled: saving,
          }}
          next={() => void goStage('list')}
          nextDisabled={saving}
          nextLabel={t('sortCards.guide.pilesNext')}
        />
      </div>
    )
  }

  if (currentStage === 'list') {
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
    const normalisedTasks = adaptGuideTasks(tasks, {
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
      if (orderedHoldSortRecord(record)) return t('sortCards.guide.stayReasonOrderedHold')
      if (record.verdict === 'same') return t('sortCards.guide.stayReasonSame')
      return t('sortCards.guide.stayReasonKeep')
    }
    const staying = sortVerdictsReverseScan(
      verdicts.filter(record => isStayingSortRecord(record)),
      itemsById,
    ).map(record => ({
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
        {backToSort}
        <StepHeader
          step={SORT_STAGE_STEP.list}
          title={t('sortCards.plan.title')}
          subtitle={fill(t(taskCount === 1 ? 'sortCards.plan.subtitleOne' : 'sortCards.plan.subtitle'), { count: taskCount })}
        />
        {!closed ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs text-text-muted">{t('sortCards.plan.tickHint')}</p>
            <button
              type="button"
              data-change-answers="true"
              disabled={busy || Boolean(replanning)}
              onClick={() => setAnswersOpen(true)}
              className="btn-secondary min-h-11 px-3 text-xs disabled:opacity-50"
            >
              {t('sortCards.guide.yourAnswers')}
            </button>
          </div>
        ) : null}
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
          onBack={() => setStage('check')}
          backDisabled={closed || busy || Boolean(replanning)}
        />
      </div>
    )
  }
  return null
}

export default function SortGuide() {
  const { jobId } = useParams()
  return <SortGuideInner key={jobId} />
}
