import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Check, ChevronDown, Loader2 } from 'lucide-react'
import toast from 'react-hot-toast'

import {
  finishOrganise,
  getApiErrorMessage,
  getOrganise,
  getSortBinders,
  getSortSetup,
  previewOrganise,
  startOrganise,
  tickOrganise,
} from '../api/client'
import SortSpreadBoard from '../components/sort/SortSpreadBoard'
import AnsweredSummary from '../components/sort/AnsweredSummary'
import { CopyArtwork, SortThumbnail, ZoomableImage } from '../components/SortArtwork'
import { Toggle } from '../components/ui/SettingsControls'
import { useConfirmDialog } from '../contexts/ConfirmDialogContext'
import { useSettings } from '../contexts/SettingsContext'
import { invalidateBinderState, invalidateCardState } from '../utils/queryInvalidation'
import { SORT_SECTIONS, SORT_SECTION_COLORS, sortSectionLabel } from '../utils/sortSections'
import {
  colourAnswerKey,
  holoCopyId,
  movesOthersList,
  orderedOfferChoice,
  orderedOfferKey,
  orderedOfferOptions,
  orderedOfferRecommendedCopyId,
  orderedOfferSelectedCopyId,
  orderedOffersList,
  orderedSwapPayload,
  organiseProgress,
  previewTaskCount,
  taskIdOf,
  tickSet,
} from '../utils/sortOrganise'
import { adaptOrganiseTasks, runSpreadFill } from '../utils/sortSpreads'
import { formatSortLocation, formatSortPocket } from '../utils/sortLocation'

const COLOUR_SECTIONS = SORT_SECTIONS.slice(0, 10)

const REASON_KEYS = {
  full: 'sortCards.organise.preview.reasonFull',
  blocked: 'sortCards.organise.preview.reasonBlocked',
  better: 'sortCards.organise.preview.reasonBetter',
  unknown: 'sortCards.organise.preview.reasonUnknown',
  ordered: 'sortCards.organise.preview.reasonOrdered',
  colour: 'sortCards.organise.preview.reasonUnknown',
  no_pages: 'sortCards.organise.preview.reasonNoPages',
  not_chosen: 'sortCards.organise.preview.reasonNotChosen',
}

const REASON_ORDER = ['full', 'blocked', 'better', 'unknown', 'ordered', 'no_pages', 'not_chosen']

const SLOT_STYLES = {
  new: 'border-brand-red bg-brand-red/10',
  there: 'border-green bg-green/20',
  wanted: 'border-dashed border-yellow bg-yellow/10',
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

function groupingReasons(left) {
  const buckets = new Map(REASON_ORDER.map(key => [key, []]))
  for (const entry of Array.isArray(left) ? left : []) {
    if (!entry || typeof entry !== 'object') continue
    const raw = entry.reason
    const key = raw === 'colour' ? 'unknown' : (buckets.has(raw) ? raw : 'unknown')
    const cards = Array.isArray(entry.cards) ? entry.cards : []
    buckets.get(key).push(...cards)
  }
  return REASON_ORDER
    .map(key => ({ key, cards: buckets.get(key) }))
    .filter(item => item.cards.length > 0)
}

function useOnline() {
  const [online, setOnline] = useState(() => (
    typeof navigator === 'undefined' ? true : navigator.onLine !== false
  ))
  useEffect(() => {
    const update = () => setOnline(navigator.onLine !== false)
    update()
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])
  return online
}

function SlotCell({ slot, styleClass, zoomLabel, wantedLabel = 'Wanted' }) {
  const wanted = slot?.state === 'wanted'
  return (
    <div
      className={`relative flex aspect-[2.5/3.5] min-w-0 items-center justify-center overflow-hidden rounded-md border ${styleClass} ${wanted ? 'opacity-90' : ''}`}
      title={slot?.name || ''}
      data-preview-slot-state={slot?.state || undefined}
    >
      {slot?.images_small ? (
        <ZoomableImage
          src={slot.images_small}
          alt={slot.name || ''}
          zoomLabel={zoomLabel}
          className={`block h-full w-full ${wanted ? 'grayscale brightness-75 opacity-60' : ''}`}
          imgClassName="h-full w-full object-contain"
        />
      ) : null}
      {wanted ? (
        <>
          <span className="pointer-events-none absolute left-1 top-1 rounded-full border border-white/25 bg-black/70 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-white">
            {wantedLabel}
          </span>
          <span className="pointer-events-none absolute inset-x-1 bottom-1 truncate rounded bg-black/70 px-1 py-0.5 text-[9px] font-semibold text-white">
            {slot?.name || ''}
          </span>
        </>
      ) : null}
    </div>
  )
}

function SectionPreview({ section, open, onToggle, t, binderName }) {
  const sectionKey = typeof section === 'string' ? section : section?.section
  const cards = typeof section === 'object' ? (Number(section?.cards) || 0) : 0
  const pages = typeof section === 'object' && Array.isArray(section?.pages) ? section.pages : []
  return (
    <section className="rounded-2xl border border-border bg-bg-card">
      <button
        type="button"
        aria-expanded={open}
        onClick={onToggle}
        className="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left"
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
            style={{ background: SORT_SECTION_COLORS[sectionKey] || '#9e9e9e' }}
            aria-hidden="true"
          />
          <span className="min-w-0 break-words text-sm font-semibold text-text-primary">
            {sortSectionLabel(t, sectionKey) || sectionKey}
          </span>
        </span>
        <span className="flex flex-shrink-0 items-center gap-2 text-xs text-text-secondary">
          {fill(t('sortCards.organise.preview.sectionCards'), { count: cards })}
          <ChevronDown
            size={16}
            aria-hidden="true"
            className={`transition-transform ${open ? 'rotate-180' : ''}`}
          />
        </span>
      </button>
      {open ? (
        <div className="space-y-4 border-t border-white/10 p-4">
          {pages.map((page, pageIndex) => {
            const rows = Math.max(1, Number(page?.rows) || 0)
            const columns = Math.max(1, Number(page?.columns) || 0)
            const total = rows * columns
            const slotsByNumber = new Map()
            for (const slot of Array.isArray(page?.slots) ? page.slots : []) {
              if (slot && slot.slot != null) slotsByNumber.set(Number(slot.slot), slot)
            }
            return (
              <div key={`${sectionKey}:${page?.binder_id}:${page?.page}:${pageIndex}`} className="space-y-2">
                <p className="text-xs font-semibold text-text-secondary">
                  {fill(t('sortCards.organise.preview.pageLabel'), {
                    binder: page?.binder_name || binderName(page?.binder_id),
                    page: page?.page,
                  })}
                </p>
                <div
                  className="grid gap-1"
                  style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
                >
                  {Array.from({ length: total }, (_, index) => {
                    const slotNumber = index + 1
                    const slot = slotsByNumber.get(slotNumber)
                    if (!slot) {
                      return <SlotCell key={slotNumber} slot={null} styleClass="border-border/40 bg-bg-elevated/30" zoomLabel={t('card.zoomImage')} />
                    }
                    return (
                      <SlotCell
                        key={slotNumber}
                        slot={slot}
                        styleClass={SLOT_STYLES[slot.state] || 'border-border bg-bg-elevated/40'}
                        zoomLabel={t('card.zoomImage')}
                        wantedLabel={t('sortCards.spread.wanted')}
                      />
                    )
                  })}
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
    </section>
  )
}

export default function SortOrganise() {
  const { t } = useSettings()
  const tRef = useRef(t)
  tRef.current = t
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const confirmDialog = useConfirmDialog()
  const online = useOnline()

  const [phase, setPhase] = useState('loading')
  const [loadError, setLoadError] = useState('')
  const [chooseData, setChooseData] = useState({
    setup_ready: false, binders: [], sections: [],
  })
  const [selectedBinders, setSelectedBinders] = useState([])
  const [selectedSections, setSelectedSections] = useState([])
  const [addWishes, setAddWishes] = useState(true)
  const [chooseError, setChooseError] = useState('')
  const [chooseBusy, setChooseBusy] = useState(false)

  const [preview, setPreview] = useState(null)
  const [specialIds, setSpecialIds] = useState([])
  const [answers, setAnswers] = useState({})
  const [swapChoices, setSwapChoices] = useState({})
  const [offerPicks, setOfferPicks] = useState({})
  const [expandedOffers, setExpandedOffers] = useState({})
  const [planDirty, setPlanDirty] = useState(false)
  const [previewBusy, setPreviewBusy] = useState(false)
  const [starting, setStarting] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [openSections, setOpenSections] = useState({})
  const [holosOpen, setHolosOpen] = useState(false)

  const [list, setList] = useState(null)
  const [rev, setRev] = useState(0)
  const [ticks, setTicks] = useState(() => new Set())
  const [changed, setChanged] = useState({})
  const [tickingId, setTickingId] = useState(null)
  const [bulkTicking, setBulkTicking] = useState(false)
  const [rowErrors, setRowErrors] = useState({})
  const [tickNotice, setTickNotice] = useState('')
  const [finishing, setFinishing] = useState(false)
  const initialLoadRef = useRef(false)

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

  const allBinders = useMemo(() => (
    Array.isArray(bindersQuery.data?.binders) ? bindersQuery.data.binders : []
  ), [bindersQuery.data])
  const binderNameById = useMemo(
    () => new Map(allBinders.map(binder => [Number(binder.id), binder.name])),
    [allBinders],
  )
  const setup = setupQuery.data && typeof setupQuery.data === 'object' ? setupQuery.data : {}

  const binderName = (id, fallback = '') => {
    if (id == null) return fallback
    const known = binderNameById.get(Number(id))
    if (known) return known
    return fallback || tRef.current('sortCards.binder')
  }

  function enterList(view, { notice = '' } = {}) {
    const tasks = Array.isArray(view?.tasks) ? view.tasks : []
    const nextTicks = tickSet(view?.ticks)
    const initialChanged = {}
    for (const task of tasks) {
      if (task?.changed) {
        initialChanged[taskIdOf(task)] = typeof task.changed === 'string' ? task.changed : true
      }
    }
    setList({
      status: view?.status || 'open',
      source: view?.source || null,
      tasks,
      left: Array.isArray(view?.left) ? view.left : [],
    })
    setRev(Number(view?.rev) || 0)
    setTicks(nextTicks)
    setChanged(initialChanged)
    setRowErrors({})
    setTickingId(null)
    setTickNotice(notice)
    setPhase('ticks')
  }

  function applyOrganiseData(data) {
    const safe = data && typeof data === 'object' && !Array.isArray(data) ? data : {}
    const binders = Array.isArray(safe.binders) ? safe.binders : []
    const sections = Array.isArray(safe.sections) ? safe.sections : []
    setChooseData({
      setup_ready: safe.setup_ready === true,
      binders,
      sections,
    })
    setSelectedBinders([])
    setSelectedSections(sections
      .map(item => (typeof item === 'string' ? item : item?.section))
      .filter(Boolean))
    setAddWishes(true)
    setChooseError('')
    if (safe.open && typeof safe.open === 'object') {
      enterList(safe.open)
    } else {
      setList(null)
      setPhase('choose')
    }
  }

  async function loadOrganise() {
    setPhase('loading')
    setLoadError('')
    try {
      const data = await getOrganise()
      applyOrganiseData(data)
    } catch (error) {
      setLoadError(getApiErrorMessage(error, tRef.current('sortCards.organise.loadFailed')))
      setPhase('error')
    }
  }

  useEffect(() => {
    if (initialLoadRef.current) return
    initialLoadRef.current = true
    ;(async () => {
      try {
        const data = await getOrganise()
        applyOrganiseData(data)
      } catch (error) {
        setLoadError(getApiErrorMessage(error, tRef.current('sortCards.organise.loadFailed')))
        setPhase('error')
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const canChoose = chooseData.setup_ready
    && selectedBinders.length > 0
    && selectedSections.length > 0

  function baseBody({ special = [], answerMap = {}, swapMap = {} } = {}) {
    return {
      binder_ids: selectedBinders.map(Number),
      sections: selectedSections,
      special_copy_ids: special,
      answers: answerMap,
      ordered_swaps: orderedSwapPayload(swapMap),
      add_wishes: addWishes,
    }
  }

  function currentBody() {
    return baseBody({
      special: specialIds,
      answerMap: answers,
      swapMap: swapChoices,
    })
  }

  async function showPlan() {
    if (!canChoose || chooseBusy) return
    setChooseError('')
    setChooseBusy(true)
    try {
      const answer = await previewOrganise(baseBody({ swapMap: {} }))
      setSpecialIds([])
      setAnswers({})
      setSwapChoices({})
      setOfferPicks({})
      setExpandedOffers({})
      setPlanDirty(false)
      setPreviewError('')
      setPreview(answer && typeof answer === 'object' ? answer : {})
      setOpenSections({})
      setHolosOpen(false)
      setPhase('preview')
    } catch (error) {
      setChooseError(getApiErrorMessage(error, tRef.current('sortCards.organise.preview.planFailed')))
    } finally {
      setChooseBusy(false)
    }
  }

  async function updatePlan() {
    if (previewBusy) return
    setPreviewError('')
    setPreviewBusy(true)
    try {
      const answer = await previewOrganise(currentBody())
      setPreview(answer && typeof answer === 'object' ? answer : {})
      setPlanDirty(false)
    } catch (error) {
      setPreviewError(getApiErrorMessage(error, tRef.current('sortCards.organise.preview.updateFailed')))
    } finally {
      setPreviewBusy(false)
    }
  }

  async function startPlan() {
    if (!preview || planDirty || starting || previewBusy) return
    setPreviewError('')
    setStarting(true)
    try {
      const view = await startOrganise(currentBody())
      enterList(view)
    } catch (error) {
      const detail = error?.response?.data?.detail
      if (error?.response?.status === 409 && detail?.code === 'organise_open_exists') {
        try {
          const data = await getOrganise()
          if (data?.open) {
            enterList(data.open)
            return
          }
        } catch {
          // Fall through to the plain error message.
        }
      }
      setPreviewError(getApiErrorMessage(error, tRef.current('sortCards.organise.preview.startFailed')))
    } finally {
      setStarting(false)
    }
  }

  function toggleBinder(id) {
    setChooseError('')
    setSelectedBinders(previous => (
      previous.includes(id) ? previous.filter(value => value !== id) : [...previous, id]
    ))
  }

  function toggleSection(section) {
    setChooseError('')
    setSelectedSections(previous => (
      previous.includes(section) ? previous.filter(value => value !== section) : [...previous, section]
    ))
  }

  function toggleHolosSection(entry) {
    const id = holoCopyId(entry)
    if (!id) return
    setSpecialIds(previous => (
      previous.includes(id) ? previous.filter(value => value !== id) : [...previous, id]
    ))
    setPlanDirty(true)
  }

  function chooseColour(entry, section) {
    const key = colourAnswerKey(entry)
    if (!key) return
    if (answers[key] === section) return
    setAnswers(previous => ({ ...previous, [key]: section }))
    setPlanDirty(true)
  }

  function chooseOrderedSwap(offer, choice, selectedCopyId = null) {
    const key = orderedOfferKey(offer)
    const options = orderedOfferOptions(offer)
    const ids = options.map(option => String(option.copy_id)).filter(Boolean)
    if (!key || !ids.length || (choice !== 'swap' && choice !== 'keep')) return
    if (choice === 'swap') {
      const selected = selectedCopyId
        || orderedOfferSelectedCopyId(offer, swapChoices, offerPicks)
      if (!selected || !ids.includes(String(selected))) return
      setSwapChoices(previous => {
        const next = { ...previous }
        delete next[key]
        for (const id of ids) delete next[id]
        next[String(selected)] = 'swap'
        return next
      })
      setOfferPicks(previous => ({ ...previous, [key]: String(selected) }))
    } else {
      setSwapChoices(previous => {
        const next = { ...previous }
        delete next[key]
        for (const id of ids) delete next[id]
        for (const id of ids) next[id] = 'keep'
        return next
      })
    }
    setExpandedOffers(previous => ({ ...previous, [key]: false }))
    setPlanDirty(true)
  }

  function pickOrderedCopy(offer, copyId) {
    const key = orderedOfferKey(offer)
    if (!key || copyId == null) return
    setOfferPicks(previous => ({ ...previous, [key]: String(copyId) }))
  }

  function setOfferExpanded(offer, open) {
    const key = orderedOfferKey(offer)
    if (!key) return
    setExpandedOffers(previous => ({ ...previous, [key]: open }))
  }

  async function toggleTick(task) {
    if (tickingId || finishing || !online || !list) return
    const taskId = taskIdOf(task)
    if (!taskId) return
    const nextOn = !ticks.has(taskId)
    setTickingId(taskId)
    setTickNotice('')
    setRowErrors(previous => {
      if (!Object.prototype.hasOwnProperty.call(previous, taskId)) return previous
      const next = { ...previous }
      delete next[taskId]
      return next
    })
    try {
      const answer = await tickOrganise(taskId, nextOn, rev)
      setTicks(tickSet(answer?.ticks))
      if (answer?.rev != null) setRev(Number(answer.rev))
      setChanged(
        answer?.changed && typeof answer.changed === 'object' && !Array.isArray(answer.changed)
          ? { ...answer.changed }
          : {},
      )
      invalidateBinderState(queryClient)
      invalidateCardState(queryClient)
    } catch (error) {
      const status = error?.response?.status
      const detail = error?.response?.data?.detail
      if (status === 409 && detail && typeof detail === 'object' && detail.code === 'stale_rev') {
        const notice = tRef.current('sortCards.organise.ticks.staleReloaded')
        try {
          const data = await getOrganise()
          if (data?.open) {
            enterList(data.open, { notice })
          } else {
            applyOrganiseData(data)
            setChooseError(notice)
          }
        } catch {
          setTickNotice(notice)
        }
      } else if (status === 409) {
        const message = (detail && typeof detail === 'object' && detail.message)
          || getApiErrorMessage(error, tRef.current('sortCards.organise.ticks.tickFailed'))
        setRowErrors(previous => ({ ...previous, [taskId]: message }))
      } else {
        setRowErrors(previous => ({
          ...previous,
          [taskId]: getApiErrorMessage(error, tRef.current('sortCards.organise.ticks.tickFailed')),
        }))
      }
    } finally {
      setTickingId(null)
    }
  }

  async function fillSpread(spread) {
    if (bulkTicking || tickingId !== null || finishing || !online || !list) return { ok: false }
    setBulkTicking(true)
    setTickNotice('')
    setRowErrors(previous => {
      const next = { ...previous }
      for (const task of spread.tasks) delete next[String(task.id)]
      return next
    })
    let result
    try {
      result = await runSpreadFill({
        spread,
        ticks,
        tasksById: normalisedById,
        rev,
        sendTick: async (task, revValue) => {
          const answer = await tickOrganise(String(task.id), true, revValue)
          const nextTicks = tickSet(answer?.ticks)
          setTicks(nextTicks)
          if (answer?.rev != null) setRev(Number(answer.rev))
          setChanged(
            answer?.changed && typeof answer.changed === 'object' && !Array.isArray(answer.changed)
              ? { ...answer.changed }
              : {},
          )
          invalidateBinderState(queryClient)
          invalidateCardState(queryClient)
          return { rev: answer?.rev, ticks: nextTicks }
        },
      })
    } catch (error) {
      result = { ok: false, error, failed: null, ticks }
    } finally {
      setBulkTicking(false)
    }
    if (result.ok) return { ok: true, ticks: result.ticks }
    if (result.blocked) return { ok: false, ticks: result.ticks }
    if (result.error) {
      const error = result.error
      const status = error?.response?.status
      const detail = error?.response?.data?.detail
      const failedId = result.failed?.id != null ? String(result.failed.id) : ''
      if (status === 409 && detail && typeof detail === 'object' && detail.code === 'stale_rev') {
        const notice = tRef.current('sortCards.organise.ticks.staleReloaded')
        try {
          const data = await getOrganise()
          if (data?.open) {
            enterList(data.open, { notice })
          } else {
            applyOrganiseData(data)
            setChooseError(notice)
          }
        } catch {
          setTickNotice(notice)
        }
      } else {
        const message = (status === 409 && detail && typeof detail === 'object' && detail.message)
          || getApiErrorMessage(error, tRef.current('sortCards.organise.ticks.tickFailed'))
        if (failedId) {
          setRowErrors(previous => ({ ...previous, [failedId]: message }))
        }
        setTickNotice(message)
      }
    }
    return { ok: false, ticks: result.ticks }
  }

  async function finishList() {
    if (finishing || !list) return
    if (list.status === 'closed') {
      toast.success(tRef.current('sortCards.organise.ticks.finishToast'))
      navigate('/binders', { replace: true })
      return
    }
    const tasks = list.tasks
    const progress = organiseProgress(tasks, ticks)
    const unticked = progress.total - progress.done
    const stayMessage = unticked > 0
      ? fill(tRef.current(unticked === 1
        ? 'sortCards.organise.ticks.finishStayOne'
        : 'sortCards.organise.ticks.finishStay'), { count: unticked })
      : ''
    const confirmed = await confirmDialog({
      title: tRef.current('sortCards.organise.ticks.finishTitle'),
      message: stayMessage,
      notes: [tRef.current('sortCards.organise.ticks.finishLocked')],
      confirmLabel: tRef.current('sortCards.organise.ticks.finish'),
      cancelLabel: tRef.current('common.cancel'),
    })
    if (!confirmed) return
    setFinishing(true)
    setTickNotice('')
    try {
      await finishOrganise(rev)
      invalidateBinderState(queryClient)
      invalidateCardState(queryClient)
      toast.success(tRef.current('sortCards.organise.ticks.finishToast'))
      navigate('/binders', { replace: true })
    } catch (error) {
      const status = error?.response?.status
      const detail = error?.response?.data?.detail
      if (status === 409 && detail && typeof detail === 'object' && detail.code === 'organise_not_started') {
        invalidateBinderState(queryClient)
        invalidateCardState(queryClient)
        toast.success(tRef.current('sortCards.organise.ticks.finishToast'))
        navigate('/binders', { replace: true })
        return
      }
      const message = getApiErrorMessage(error, tRef.current('sortCards.organise.ticks.finishFailed'))
      setTickNotice(message)
      toast.error(message)
    } finally {
      setFinishing(false)
    }
  }

  const tasks = Array.isArray(list?.tasks) ? list.tasks : []
  const progress = useMemo(() => organiseProgress(tasks, ticks), [tasks, ticks])
  const allDone = progress.total > 0 && progress.done === progress.total
  const adaptedTasks = useMemo(
    () => adaptOrganiseTasks(tasks).map(task => ({
      ...task,
      changed: Object.prototype.hasOwnProperty.call(changed, task.id)
        ? Boolean(changed[task.id])
        : false,
      changedReason: changed[task.id] || null,
    })),
    [tasks, changed],
  )
  const normalisedById = useMemo(
    () => new Map(adaptedTasks.map(task => [String(task.id), task])),
    [adaptedTasks],
  )
  const stayingEntries = useMemo(() => {
    const entries = []
    for (const group of Array.isArray(list?.left) ? list.left : []) {
      if (!group || typeof group !== 'object') continue
      const reasonKey = REASON_KEYS[group.reason === 'colour' ? 'unknown' : group.reason]
        || REASON_KEYS.unknown
      const reason = t(reasonKey)
      for (const card of Array.isArray(group.cards) ? group.cards : []) {
        if (!card) continue
        const location = card.location && typeof card.location === 'object' ? card.location : {}
        const locationText = formatSortLocation(t, location, {
          bindersById: binderNameById,
          fallbackBinder: location.kind === 'box'
            ? binderName(setup.boxBinderId, t('sortCards.organise.preview.singlesBox'))
            : location.binder_name || '',
        })
        entries.push({
          key: `${group.reason}:${card.copy_id || card.card_id || entries.length}`,
          name: card.name || card.card_id || '',
          scanPosition: null,
          location,
          card: {
            card_id: card.card_id,
            name: card.name || '',
            images_small: card.images_small || null,
            images_large: card.images_large || null,
          },
          reason,
          locationText,
        })
      }
    }
    return entries
  }, [list?.left, t, binderNameById, setup.boxBinderId])

  if (phase === 'loading') {
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        <div role="status" aria-label={t('sortCards.organise.loading')} className="space-y-3">
          <div className="skeleton h-24 w-full rounded-2xl" />
          <div className="skeleton h-48 w-full rounded-2xl" />
        </div>
      </div>
    )
  }

  if (phase === 'error') {
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        <div role="alert" className="rounded-2xl border border-border bg-bg-card p-6 text-center space-y-3">
          <p className="text-sm text-text-secondary">{loadError || t('sortCards.organise.loadFailed')}</p>
          <button type="button" onClick={() => void loadOrganise()} className="btn-primary min-h-11">
            {t('sortCards.organise.retry')}
          </button>
        </div>
      </div>
    )
  }

  if (phase === 'choose') {
    const { setup_ready: setupReady, binders, sections } = chooseData
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        <header className="space-y-1">
          <h1 className="text-xl font-bold text-text-primary">{t('sortCards.organise.choose.title')}</h1>
          <p className="text-sm text-text-secondary">{t('sortCards.organise.choose.subtitle')}</p>
        </header>

        {!setupReady ? (
          <div role="alert" className="space-y-2 rounded-2xl border border-yellow/40 bg-yellow/10 p-4">
            <p className="text-sm text-text-secondary">{t('sortCards.organise.choose.setupNotReady')}</p>
            <Link to="/sort" className="btn-secondary min-h-11 inline-flex items-center px-3 text-xs">
              {t('sortCards.organise.choose.setupLink')}
            </Link>
          </div>
        ) : sections.length === 0 ? (
          <div role="alert" className="space-y-2 rounded-2xl border border-yellow/40 bg-yellow/10 p-4">
            <p className="text-sm text-text-secondary">{t('sortCards.organise.choose.noSections')}</p>
            <Link to="/sort/sections" className="btn-secondary min-h-11 inline-flex items-center px-3 text-xs">
              {t('sortCards.organise.choose.noSectionsLink')}
            </Link>
          </div>
        ) : null}

        <section className="space-y-2 rounded-2xl border border-border bg-bg-card p-4">
          <h2 className="text-[11px] font-black uppercase tracking-[0.16em] text-text-muted">
            {t('sortCards.organise.choose.bindersHeading')}
          </h2>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" role="group" aria-label={t('sortCards.organise.choose.bindersHeading')}>
            {binders.map(binder => {
              const selected = selectedBinders.includes(binder.id)
              return (
                <button
                  key={binder.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => toggleBinder(binder.id)}
                  className={`flex min-h-11 min-w-0 items-center gap-2 rounded-xl border px-3 py-2 text-left text-xs font-semibold transition-colors ${
                    selected
                      ? 'border-brand-red bg-brand-red/10 text-text-primary'
                      : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
                  }`}
                >
                  <span
                    className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                    style={{ background: binder.color || '#EE1515' }}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1 break-words">{binder.name}</span>
                  <span className="flex-shrink-0 text-[11px] font-normal text-text-muted">
                    {fill(t('sortCards.organise.choose.binderCards'), { count: Number(binder.cards) || 0 })}
                  </span>
                </button>
              )
            })}
          </div>
        </section>

        <section className="space-y-2 rounded-2xl border border-border bg-bg-card p-4">
          <h2 className="text-[11px] font-black uppercase tracking-[0.16em] text-text-muted">
            {t('sortCards.organise.choose.sectionsHeading')}
          </h2>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3" role="group" aria-label={t('sortCards.organise.choose.sectionsHeading')}>
            {sections.map(item => {
              const sectionKey = typeof item === 'string' ? item : item?.section
              const pages = typeof item === 'object' && item?.pages != null ? Number(item.pages) : null
              const selected = selectedSections.includes(sectionKey)
              return (
                <button
                  key={sectionKey}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => toggleSection(sectionKey)}
                  className={`flex min-h-11 min-w-0 flex-col items-start justify-center gap-0.5 rounded-xl border px-3 py-2 text-left text-xs font-semibold transition-colors ${
                    selected
                      ? 'border-brand-red bg-brand-red/10 text-text-primary'
                      : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <span
                      className="h-2.5 w-2.5 flex-shrink-0 rounded-full"
                      style={{ background: SORT_SECTION_COLORS[sectionKey] }}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 break-words">{sortSectionLabel(t, sectionKey) || sectionKey}</span>
                  </span>
                  {pages != null ? (
                    <span className="text-[11px] font-normal text-text-muted">
                      {fill(t('sortCards.organise.choose.sectionPages'), { count: pages })}
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>
        </section>

        <section className="flex items-start justify-between gap-3 rounded-2xl border border-border bg-bg-card p-4">
          <span className="min-w-0 flex-1 text-sm font-semibold text-text-primary">
            {t('sortCards.organise.choose.wishes')}
          </span>
          <Toggle
            value={addWishes}
            onChange={value => setAddWishes(value)}
            label={t('sortCards.organise.choose.wishes')}
          />
        </section>

        {chooseError ? (
          <p role="alert" className="rounded-xl border border-brand-red/40 bg-brand-red/10 px-3 py-2 text-sm text-brand-red-light">
            {chooseError}
          </p>
        ) : null}
        {setupReady && sections.length > 0 && !canChoose ? (
          <p className="text-center text-xs text-text-muted">
            {selectedBinders.length === 0
              ? t('sortCards.organise.choose.needBinder')
              : t('sortCards.organise.choose.needSection')}
          </p>
        ) : null}

        <button
          type="button"
          disabled={!canChoose || chooseBusy}
          onClick={() => void showPlan()}
          className="btn-primary min-h-12 w-full justify-center text-base"
        >
          {chooseBusy ? (
            <>
              <Loader2 size={18} className="animate-spin" aria-hidden />
              {t('sortCards.organise.choose.showing')}
            </>
          ) : t('sortCards.organise.choose.showPlan')}
        </button>
      </div>
    )
  }

  if (phase === 'preview' && preview) {
    const counts = preview.counts && typeof preview.counts === 'object' ? preview.counts : {}
    const holos = Array.isArray(preview.holos) ? preview.holos : []
    const colours = Array.isArray(preview.colours) ? preview.colours : []
    const sections = Array.isArray(preview.sections) ? preview.sections : []
    const leftGroups = groupingReasons(preview.left)
    const others = movesOthersList(preview.moves_others)
    const holdName = binderName(setup.holdBinderId, t('sortCards.organise.preview.startingBinder'))
    const startCount = previewTaskCount(counts)
    const offers = orderedOffersList(preview)
    const copyLocationText = (location, fallbackBinder = '') => (
      formatSortLocation(t, location, { bindersById: binderNameById, fallbackBinder })
    )
    const orderedPlaceText = offer => fill(t('sortCards.organise.preview.orderedPlace'), {
      label: offer?.ordered?.label || t('sortCards.sections.ordered'),
      location: formatSortPocket(
        t,
        offer?.binder_name || binderName(offer?.to?.binder_id),
        offer?.to?.page,
        offer?.to?.slot,
      ),
    })
    const offerFactsRow = value => (
      <div className="flex flex-wrap justify-center gap-1 text-[10px] text-text-secondary">
        <span className="rounded-full border border-border bg-bg-primary px-1.5 py-0.5">
          {value?.rarity || '—'}
        </span>
        <span className="rounded-full border border-border bg-bg-primary px-1.5 py-0.5">
          {finishLabel(t, value?.variant)}
        </span>
        <span className="rounded-full border border-border bg-bg-primary px-1.5 py-0.5">
          {value?.condition || '—'}
        </span>
      </div>
    )
    return (
      <div className="mx-auto max-w-xl space-y-4 pb-6">
        <header className="space-y-1">
          <h1 className="text-xl font-bold text-text-primary">{t('sortCards.organise.preview.title')}</h1>
          <p className="rounded-xl border border-border bg-bg-card px-3 py-2 text-sm font-semibold text-text-primary">
            {t('sortCards.organise.preview.nothingMoved')}
          </p>
        </header>

        <dl className="divide-y divide-border rounded-2xl border border-border bg-bg-card px-4">
          {[
            { key: 'place', label: t('sortCards.organise.preview.intoSections') },
            { key: 'box', label: t('sortCards.organise.preview.singlesBox') },
            { key: 'hold', label: holdName },
            { key: 'left', label: t('sortCards.organise.preview.stayingPut') },
          ].map(row => (
            <div key={row.key} className="flex items-baseline justify-between gap-4 py-2.5">
              <dt className="min-w-0 break-words text-sm text-text-secondary">{row.label}</dt>
              <dd className="flex-shrink-0 text-sm font-semibold tabular-nums text-text-primary">
                {Number(counts[row.key]) || 0}
              </dd>
            </div>
          ))}
        </dl>

        {offers.length > 0 ? (
          <section
            className="space-y-3 rounded-2xl border border-border bg-bg-card p-4"
            aria-labelledby="ordered-offers-title"
          >
            <div>
              <h2 id="ordered-offers-title" className="text-sm font-semibold text-text-primary">
                {t('sortCards.organise.preview.orderedTitle')}
              </h2>
              <p className="text-xs text-text-secondary">
                {t('sortCards.organise.preview.orderedBody')}
              </p>
            </div>
            {offers.map(offer => {
              const key = orderedOfferKey(offer)
              const choice = orderedOfferChoice(offer, swapChoices)
              const answered = choice === 'swap' || choice === 'keep'
              const open = expandedOffers[key] ?? !answered
              const offerName = offer?.name || offer?.card?.name || t('sortCards.guide.newCard')
              const options = orderedOfferOptions(offer)
              const selectedCopyId = orderedOfferSelectedCopyId(offer, swapChoices, offerPicks)
              const selectedOption = options.find(option => (
                String(option.copy_id) === String(selectedCopyId)
              )) || null
              const recommendedCopyId = orderedOfferRecommendedCopyId(offer)
              const optionPrinting = option => {
                const label = fill(t('sortCards.organise.preview.orderedOptionLabel'), {
                  set: option?.set_id || '—',
                  number: option?.number || '—',
                })
                return option?.set_id || option?.number
                  ? label
                  : copyLocationText(option?.from)
              }
              if (answered && !open) {
                const chosen = choice === 'swap'
                  ? (selectedOption?.card || offer.card)
                  : offer.copy
                const swapDetail = [
                  options.length > 1 && selectedOption ? optionPrinting(selectedOption) : '',
                  orderedPlaceText(offer),
                ].filter(Boolean).join(' · ')
                return (
                  <AnsweredSummary
                    key={key}
                    dataAttribute={{
                      'data-ordered-offer': key,
                      'data-ordered-offer-state': choice,
                    }}
                    thumbnail={(
                      <SortThumbnail jobId={null} item={null} record={chosen} />
                    )}
                    title={offerName}
                    subtitle={choice === 'swap'
                      ? t('sortCards.organise.preview.orderedSwapDone')
                      : t('sortCards.organise.preview.orderedKeepDone')}
                    detail={choice === 'swap'
                      ? swapDetail
                      : copyLocationText(offer?.from)}
                    onOpen={() => setOfferExpanded(offer, true)}
                    openLabel={t('sortCards.guide.changeAnswer')}
                  />
                )
              }
              const sourceBinder = offer?.from?.binder_name
                || binderNameById.get(Number(offer?.from?.binder_id))
                || t('sortCards.organise.preview.copyNoBinder')
              return (
                <article
                  key={key}
                  data-ordered-offer={key}
                  data-ordered-offer-state={choice || 'open'}
                  className="space-y-3 rounded-xl border border-border bg-bg-primary/50 p-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="min-w-0 break-words text-sm font-semibold text-text-primary">
                      {offerName}
                    </h3>
                    {answered ? (
                      <button
                        type="button"
                        onClick={() => setOfferExpanded(offer, false)}
                        className="btn-ghost min-h-9 flex-shrink-0 px-2 text-[11px]"
                      >
                        {t('sortCards.guide.collapse')}
                      </button>
                    ) : null}
                  </div>
                  {options.length > 1 ? (
                    <div className="space-y-2" data-ordered-options="true">
                      <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-text-muted">
                        {t('sortCards.organise.preview.orderedWhichCopy')}
                      </p>
                      <div className="grid grid-cols-2 gap-2">
                        {options.map(option => {
                          const recommended = recommendedCopyId != null
                            && String(recommendedCopyId) === String(option.copy_id)
                          const selected = String(selectedCopyId) === String(option.copy_id)
                          return (
                            <div
                              key={option.copy_id}
                              data-ordered-option={option.copy_id}
                              data-recommended={recommended ? 'true' : undefined}
                              data-selected={selected ? 'true' : undefined}
                              className={`space-y-1.5 rounded-xl border p-2 ${
                                selected
                                  ? 'border-2 border-green bg-green/10'
                                  : recommended
                                    ? 'border-2 border-brand-red bg-brand-red/10'
                                    : 'border-border bg-bg-primary/60'
                              }`}
                            >
                              <CopyArtwork copy={option.card} zoomLabel={t('card.zoomImage')} />
                              <p className="text-center text-[11px] font-semibold text-text-primary">
                                {optionPrinting(option)}
                              </p>
                              {offerFactsRow(option.card)}
                              <p className="text-center text-[11px] text-text-secondary">
                                {copyLocationText(option.from)}
                              </p>
                              <button
                                type="button"
                                disabled={previewBusy || starting}
                                aria-pressed={selected}
                                aria-label={recommended
                                  ? `${t('sortCards.organise.preview.orderedUseCopy')} — ${t('sortCards.guide.recommended')}`
                                  : undefined}
                                onClick={() => pickOrderedCopy(offer, option.copy_id)}
                                className={`flex min-h-11 w-full flex-col items-center justify-center gap-0.5 rounded-xl border px-2 py-1.5 text-xs font-semibold disabled:opacity-50 ${
                                  selected
                                    ? 'border-green bg-green/15 text-text-primary'
                                    : recommended
                                      ? 'border-brand-red bg-bg-card text-text-primary'
                                      : 'border-border bg-bg-card text-text-secondary'
                                }`}
                              >
                                <span>
                                  {selected
                                    ? t('sortCards.organise.preview.orderedSelectedCopy')
                                    : t('sortCards.organise.preview.orderedUseCopy')}
                                </span>
                                {recommended ? (
                                  <span className="text-[9px] font-black uppercase tracking-[0.08em] text-brand-red-light">
                                    {t('sortCards.guide.recommended')}
                                  </span>
                                ) : null}
                              </button>
                            </div>
                          )
                        })}
                      </div>
                      <div className="space-y-1.5 rounded-xl border border-border bg-bg-primary/60 p-2">
                        <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-text-muted">
                          {t('sortCards.organise.preview.orderedYours')}
                        </p>
                        <CopyArtwork copy={offer.copy} zoomLabel={t('card.zoomImage')} />
                        {offerFactsRow(offer.copy)}
                        <p className="text-center text-[11px] text-text-secondary">
                          {orderedPlaceText(offer)}
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 gap-2">
                      <div className="space-y-1.5 rounded-xl border border-border bg-bg-primary/60 p-2">
                        <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-text-muted">
                          {fill(t('sortCards.organise.preview.orderedFrom'), { binder: sourceBinder })}
                        </p>
                        <CopyArtwork copy={offer.card} zoomLabel={t('card.zoomImage')} />
                        {offerFactsRow(offer.card)}
                        <p className="text-center text-[11px] text-text-secondary">
                          {copyLocationText(offer?.from)}
                        </p>
                      </div>
                      <div className="space-y-1.5 rounded-xl border border-border bg-bg-primary/60 p-2">
                        <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-text-muted">
                          {t('sortCards.organise.preview.orderedYours')}
                        </p>
                        <CopyArtwork copy={offer.copy} zoomLabel={t('card.zoomImage')} />
                        {offerFactsRow(offer.copy)}
                        <p className="text-center text-[11px] text-text-secondary">
                          {orderedPlaceText(offer)}
                        </p>
                      </div>
                    </div>
                  )}
                  <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
                    <button
                      type="button"
                      data-ordered-offer-choice="swap"
                      aria-label={choice !== 'swap'
                        ? `${t('sortCards.organise.preview.orderedSwapIn')} — ${t('sortCards.guide.recommended')}`
                        : undefined}
                      data-recommended={choice !== 'swap' ? 'true' : undefined}
                      data-chosen={choice === 'swap' ? 'true' : undefined}
                      disabled={previewBusy || starting || (options.length > 1 && !selectedCopyId)}
                      aria-pressed={choice === 'swap'}
                      onClick={() => chooseOrderedSwap(offer, 'swap', selectedCopyId)}
                      className={`flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 break-words rounded-xl px-2 py-1.5 text-center text-xs font-semibold leading-tight transition-colors disabled:opacity-50 ${
                        choice === 'swap'
                          ? 'border-2 border-green bg-green/15 text-text-primary'
                          : 'border-2 border-brand-red bg-brand-red/10 text-text-primary hover:border-text-muted'
                      }`}
                    >
                      <span className="break-words">{t('sortCards.organise.preview.orderedSwapIn')}</span>
                      {choice !== 'swap' ? (
                        <span className="text-[9px] font-black uppercase tracking-[0.08em] text-brand-red-light">
                          {t('sortCards.guide.recommended')}
                        </span>
                      ) : null}
                    </button>
                    <button
                      type="button"
                      data-ordered-offer-choice="keep"
                      data-chosen={choice === 'keep' ? 'true' : undefined}
                      disabled={previewBusy || starting}
                      aria-pressed={choice === 'keep'}
                      onClick={() => chooseOrderedSwap(offer, 'keep')}
                      className={`flex min-h-11 min-w-0 flex-col items-center justify-center gap-0.5 break-words rounded-xl px-2 py-1.5 text-center text-xs font-semibold leading-tight transition-colors disabled:opacity-50 ${
                        choice === 'keep'
                          ? 'border-2 border-green bg-green/15 text-text-primary'
                          : 'border border-border bg-bg-elevated text-text-secondary hover:border-text-muted'
                      }`}
                    >
                      <span className="break-words">{t('sortCards.organise.preview.orderedKeepMine')}</span>
                    </button>
                  </div>
                  <p className="flex items-center gap-1 text-[11px] text-text-muted">
                    <Check size={12} aria-hidden />
                    {options.length > 1 && !selectedCopyId
                      ? t('sortCards.organise.preview.orderedPickCopyHint')
                      : fill(t('sortCards.guide.recommendedHint'), {
                        choice: t('sortCards.organise.preview.orderedSwapIn'),
                      })}
                  </p>
                </article>
              )
            })}
          </section>
        ) : null}

        {holos.length > 0 ? (
          <section className="rounded-2xl border border-border bg-bg-card">
            <button
              type="button"
              aria-expanded={holosOpen}
              onClick={() => setHolosOpen(open => !open)}
              className="flex min-h-12 w-full items-center justify-between gap-3 px-4 py-3 text-left"
            >
              <span className="min-w-0 text-sm font-semibold text-text-primary">
                {t('sortCards.organise.preview.holosTitle')}
              </span>
              <ChevronDown
                size={16}
                aria-hidden="true"
                className={`flex-shrink-0 transition-transform ${holosOpen ? 'rotate-180' : ''}`}
              />
            </button>
            {holosOpen ? (
              <div className="space-y-2 border-t border-white/10 p-3">
                <p className="text-xs text-text-secondary">{t('sortCards.organise.preview.holosBody')}</p>
                {holos.map(entry => {
                  const id = holoCopyId(entry)
                  const ticked = specialIds.includes(id)
                  const record = {
                    card_id: entry?.card_id || entry?.id || id,
                    images_small: entry?.images_small || entry?.images?.small || null,
                    images_large: entry?.images_large || entry?.images?.large || null,
                    name: entry?.name || '',
                  }
                  return (
                    <div
                      key={id}
                      className={`flex min-h-12 w-full items-center gap-2 rounded-xl border p-2 transition-colors ${
                        ticked
                          ? 'border-green bg-green/10'
                          : 'border-border bg-bg-card hover:border-text-muted'
                      }`}
                    >
                      <SortThumbnail jobId={null} item={null} record={record} />
                      <button
                        type="button"
                        aria-pressed={ticked}
                        onClick={() => toggleHolosSection(entry)}
                        className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-3 text-left"
                      >
                        <span className="min-w-0 flex-1 break-words text-sm font-semibold text-text-primary">
                          {entry?.name || t('sortCards.guide.newCard')}
                        </span>
                        <span
                          className={`grid h-7 w-7 flex-shrink-0 place-items-center rounded-md border-2 ${
                            ticked ? 'border-green bg-green text-white' : 'border-border'
                          }`}
                          aria-hidden="true"
                        >
                          {ticked ? <Check size={16} /> : null}
                        </span>
                      </button>
                    </div>
                  )
                })}
              </div>
            ) : null}
          </section>
        ) : null}

        {colours.length > 0 ? (
          <section className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
            <h2 className="text-sm font-semibold text-text-primary">
              {t('sortCards.organise.preview.coloursTitle')}
            </h2>
            {colours.map(entry => {
              const key = colourAnswerKey(entry)
              return (
                <div key={key} className="space-y-1.5 border-t border-white/10 pt-3 first:border-t-0 first:pt-0">
                  <p className="text-sm font-semibold text-text-primary">
                    {entry?.name || entry?.key || key}
                  </p>
                  <div className="flex flex-wrap gap-1.5" role="group" aria-label={fill(t('sortCards.organise.preview.colourFor'), { name: entry?.name || entry?.key || '' })}>
                    {COLOUR_SECTIONS.map(sectionKey => (
                      <button
                        key={sectionKey}
                        type="button"
                        aria-pressed={answers[key] === sectionKey}
                        onClick={() => chooseColour(entry, sectionKey)}
                        className={`inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-2 text-xs font-semibold transition-colors ${
                          answers[key] === sectionKey
                            ? 'border-brand-red bg-brand-red/10 text-text-primary'
                            : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
                        }`}
                      >
                        <span
                          className="h-2 w-2 flex-shrink-0 rounded-full"
                          style={{ background: SORT_SECTION_COLORS[sectionKey] }}
                          aria-hidden="true"
                        />
                        {sortSectionLabel(t, sectionKey)}
                      </button>
                    ))}
                  </div>
                </div>
              )
            })}
          </section>
        ) : null}

        {planDirty ? (
          <button
            type="button"
            disabled={previewBusy}
            onClick={() => void updatePlan()}
            className="btn-secondary min-h-12 w-full justify-center text-sm"
          >
            {previewBusy ? t('sortCards.organise.preview.updating') : t('sortCards.organise.preview.updatePlan')}
          </button>
        ) : null}

        {previewError ? (
          <p role="alert" className="rounded-xl border border-brand-red/40 bg-brand-red/10 px-3 py-2 text-sm text-brand-red-light">
            {previewError}
          </p>
        ) : null}

        <div className="flex flex-wrap gap-3 text-[11px] text-text-muted">
          {[
            ['new', 'sortCards.organise.preview.legendNew'],
            ['there', 'sortCards.organise.preview.legendThere'],
            ['wanted', 'sortCards.organise.preview.legendWanted'],
          ].map(([state, labelKey]) => (
            <span key={state} className="inline-flex items-center gap-1.5">
              <span className={`inline-block h-3 w-3 rounded border ${SLOT_STYLES[state]}`} aria-hidden="true" />
              {t(labelKey)}
            </span>
          ))}
        </div>

        <div className="space-y-2">
          {sections.map((section, index) => {
            const sectionKey = typeof section === 'string' ? section : section?.section
            const open = openSections[sectionKey] === true
            return (
              <SectionPreview
                key={`${sectionKey}:${index}`}
                section={section}
                open={open}
                onToggle={() => setOpenSections(previous => ({
                  ...previous,
                  [sectionKey]: !open,
                }))}
                t={t}
                binderName={id => binderName(id)}
              />
            )
          })}
        </div>

        {leftGroups.length > 0 ? (
          <section className="space-y-3 rounded-2xl border border-border bg-bg-card p-4">
            <h2 className="text-sm font-semibold text-text-primary">
              {t('sortCards.organise.preview.stayingHeading')}
            </h2>
            {leftGroups.map(group => (
              <div key={group.key} className="space-y-1 border-t border-white/10 pt-3 first:border-t-0 first:pt-0">
                <h3 className="text-xs font-semibold text-text-secondary">
                  {t(REASON_KEYS[group.key] || REASON_KEYS.unknown)}
                </h3>
                <ul className="space-y-0.5">
                  {group.cards.map((card, index) => (
                    <li key={`${group.key}:${card?.card_id || index}`} className="break-words text-xs text-text-muted">
                      {card?.name || card?.card_id || ''}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </section>
        ) : null}

        {others.length > 0 ? (
          <section className="space-y-2 rounded-2xl border border-border bg-bg-card p-4">
            <p className="text-sm font-semibold text-text-primary">
              {fill(t('sortCards.organise.preview.movesOthers'), { count: others.length })}
            </p>
            <ul className="space-y-0.5">
              {others.map((card, index) => (
                <li key={`${card?.card_id || card?.id || index}`} className="break-words text-xs text-text-muted">
                  {card?.name || card?.card?.name || card?.card_id || ''}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <footer className="flex gap-2">
          <button
            type="button"
            disabled={starting || previewBusy}
            onClick={() => {
              setPreviewError('')
              setPhase('choose')
            }}
            className="btn-secondary min-h-12 flex-1 justify-center"
          >
            {t('sortCards.organise.preview.back')}
          </button>
          <button
            type="button"
            disabled={planDirty || previewBusy || starting}
            onClick={() => void startPlan()}
            className="btn-primary min-h-12 flex-[2] justify-center"
          >
            {starting ? (
              <>
                <Loader2 size={18} className="animate-spin" aria-hidden />
                {t('sortCards.organise.preview.starting')}
              </>
            ) : fill(t('sortCards.organise.preview.start'), { count: startCount })}
          </button>
        </footer>
      </div>
    )
  }

  if (phase === 'ticks' && list) {
    return (
      <div className="mx-auto max-w-5xl space-y-4 pb-6">
        <header className="space-y-1">
          <h1 className="text-xl font-bold text-text-primary">{t('sortCards.organise.ticks.title')}</h1>
          <p className="text-sm text-text-secondary">{t('sortCards.organise.ticks.subtitle')}</p>
        </header>

        <SortSpreadBoard
          tasks={adaptedTasks}
          binders={allBinders}
          ticks={ticks}
          busyTaskId={tickingId}
          bulkBusy={bulkTicking}
          busy={finishing}
          errors={rowErrors}
          notice={tickNotice}
          offline={!online}
          offlineText={t('sortCards.organise.ticks.offline')}
          savedNote={t('sortCards.organise.ticks.saved')}
          progress={progress}
          staying={stayingEntries}
          holdName={binderName(setup.holdBinderId, t('sortCards.organise.preview.startingBinder'))}
          boxName={binderName(setup.boxBinderId, t('sortCards.organise.preview.singlesBox'))}
          onToggleTask={task => void toggleTick(task.raw || task)}
          onFillSpread={fillSpread}
          changedMessage={t('sortCards.organise.ticks.changed')}
          emptyText={t('sortCards.organise.ticks.empty')}
          finishLabel={t('sortCards.organise.ticks.finish')}
          onFinish={() => void finishList()}
          finishDisabled={finishing || tickingId !== null || bulkTicking}
          finishNote={allDone ? t('sortCards.organise.ticks.finishLocked') : ''}
          finishing={finishing}
        />
      </div>
    )
  }
  return null
}
