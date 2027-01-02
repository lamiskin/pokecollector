import { useEffect, useMemo, useRef, useState } from 'react'
import { useQueries } from '@tanstack/react-query'
import { Check, Loader2, Maximize2 } from 'lucide-react'

import { getBinderLayout } from '../../api/client'
import { useSettings } from '../../contexts/SettingsContext'
import {
  SortThumbnail,
  useCopyArtSource,
  useCatalogueArt,
  useNewCardArtSource,
} from '../SortArtwork'
import { firstAfterBlocker, tickSet } from '../../utils/sortOrganise'
import { formatSortLocation, formatSortPocket } from '../../utils/sortLocation'
import {
  binderOrderIndexFor,
  sortCheckItems,
} from '../../utils/sortOrder'
import {
  sourceRuns,
  BOX_STEP,
  buildSortSpreads,
  classifyNonSpreadTask,
  firstIncompleteStep,
  leavingSlots,
  locationBinderName,
  neighbourSpreadPages,
  nextIncompleteStep,
  spreadComplete,
  spreadProgress,
} from '../../utils/sortSpreads'
import './sortSpreads.css'

function fill(template, values) {
  return String(template).replace(/\{(\w+)\}/g, (match, key) => (
    values[key] === undefined ? match : values[key]
  ))
}

function binderNameFor(id, bindersById, fallback = '') {
  if (id == null) return fallback
  const binder = bindersById.get(Number(id)) || bindersById.get(String(id))
  return binder?.name || fallback
}

function destinationText(t, location, bindersById, { holdName = '', boxName = '' } = {}) {
  const place = location && typeof location === 'object' ? location : {}
  const fallback = place.kind === 'box'
    ? boxName
    : place.kind === 'hold'
      ? holdName
      : place.kind === 'not_placed'
        ? holdName
        : ''
  return formatSortLocation(t, place, {
    bindersById,
    fallbackBinder: place.binder_id == null ? fallback : (place.binder_name || fallback),
    noneText: t('sortCards.spread.originLoose'),
  })
}

function originDetail(t, location, bindersById) {
  return formatSortLocation(t, location, {
    bindersById,
    noneText: t('sortCards.spread.originLoose'),
  })
}

function sourceBinderName(t, task, bindersById, holdName) {
  const from = task?.from && typeof task.from === 'object' ? task.from : {}
  const known = locationBinderName(from, bindersById, '')
  if (known) return known
  if (from.binder_id != null) {
    const resolved = binderNameFor(from.binder_id, bindersById, '')
    if (resolved) return resolved
  }
  if (task?.kind === 'put' || task?.kind === 'box' || task?.kind === 'swap') {
    return holdName || t('sortCards.spread.looseSource')
  }
  return t('sortCards.spread.looseSource')
}

function PocketArtDisplay({ src, alt, loading }) {
  return (
    <span className="sort-pocket-art">
      {src ? (
        <img src={src} alt={alt} className="h-full w-full object-contain" draggable={false} />
      ) : loading ? (
        <span className="unified-card-skeleton absolute inset-0 block" aria-hidden="true" />
      ) : null}
    </span>
  )
}

function ScanCardArt({ record, scanItem, jobId }) {
  const art = useNewCardArtSource(jobId, scanItem, record, 'large')
  return <PocketArtDisplay src={art.src} alt={art.alt} loading={art.loading} />
}

function CopyCardArt({ copy }) {
  const art = useCopyArtSource(copy, 'large')
  return <PocketArtDisplay src={art.src} alt={art.alt} loading={art.loading} />
}

function WantedCardArt({ wish, name }) {
  const catalogue = useCatalogueArt({
    card_id: wish?.card_id || null,
    name: name || wish?.name || '',
    images_small: wish?.images_small || null,
    images_large: wish?.images_large || null,
  }, 'large')
  return <PocketArtDisplay src={catalogue.src} alt={name} loading={catalogue.loading} />
}

function CardArt({ record, artKind, scanItem, jobId }) {
  if (artKind === 'scan') {
    return <ScanCardArt record={record} scanItem={scanItem} jobId={jobId} />
  }
  if (artKind === 'occupant') {
    const entry = record || {}
    return (
      <CopyCardArt
        copy={{
          card_id: entry.card_id,
          item_id: entry.collection_item_id ?? entry.item_id,
          has_scan_photo: Boolean(entry.has_scan_photo),
          name: entry.name,
          images_small: entry.images_small,
          images_large: entry.images_large,
        }}
      />
    )
  }
  return <CopyCardArt copy={record} />
}

function RowTick({ ticked, busy }) {
  return (
    <span
      className={`grid h-7 w-7 flex-shrink-0 place-items-center rounded-md border-2 transition-colors ${
        ticked ? 'border-green bg-green text-white' : 'border-border'
      }`}
      aria-hidden="true"
    >
      {ticked ? <Check size={15} /> : busy ? <Loader2 size={13} className="animate-spin" /> : null}
    </span>
  )
}

export default function SortSpreadBoard({
  tasks = [],
  binders = [],
  ticks,
  busyTaskId = null,
  bulkBusy = false,
  busy = false,
  errors = {},
  notice = '',
  noticeRole = 'status',
  offline = false,
  offlineText = '',
  closed = false,
  closedNote = '',
  savedNote = '',
  progress = null,
  staying = [],
  holdName = '',
  boxName = '',
  onToggleTask,
  onFillSpread,
  onUntickSpread = null,
  onReplan = null,
  replanning = null,
  changedMessage = '',
  emptyText = '',
  finishLabel = '',
  onFinish = null,
  finishDisabled = false,
  finishNote = '',
  finishing = false,
  backLabel = '',
  onBack = null,
  backDisabled = false,
}) {
  const { t } = useSettings()
  const tickSetValue = useMemo(() => tickSet(ticks), [ticks])
  const tasksById = useMemo(
    () => new Map(tasks.filter(Boolean).map(task => [String(task.id), task])),
    [tasks],
  )

  const bindersById = useMemo(() => {
    const map = new Map()
    for (const binder of Array.isArray(binders) ? binders : []) {
      if (binder && binder.id != null) map.set(Number(binder.id), binder)
    }
    return map
  }, [binders])

  const binderOrderIndex = useMemo(
    () => binderOrderIndexFor(Array.from(bindersById.values())),
    [bindersById],
  )

  const destinationBinderIds = useMemo(() => {
    const ids = new Set()
    for (const task of tasks) {
      const to = task?.to && typeof task.to === 'object' ? task.to : {}
      if (to.kind === 'pocket' && to.binder_id != null) {
        const id = Number(to.binder_id)
        if (Number.isFinite(id)) ids.add(id)
      }
    }
    return Array.from(ids).sort((a, b) => a - b)
  }, [tasks])

  const layoutQueries = useQueries({
    queries: destinationBinderIds.map(id => ({
      queryKey: ['binder-layout', String(id)],
      queryFn: () => getBinderLayout(id),
      staleTime: 0,
      refetchOnMount: 'always',
      retry: false,
    })),
  })

  const layoutsById = useMemo(() => {
    const map = new Map()
    destinationBinderIds.forEach((id, index) => {
      const snapshot = layoutQueries[index]?.data
      if (snapshot?.layout) map.set(id, snapshot.layout)
      else {
        const binder = bindersById.get(id)
        if (binder?.layout) map.set(id, binder.layout)
      }
    })
    return map
  }, [bindersById, destinationBinderIds, layoutQueries])

  const snapshotsById = useMemo(() => {
    const map = new Map()
    destinationBinderIds.forEach((id, index) => {
      const data = layoutQueries[index]?.data
      if (data) map.set(id, data)
    })
    return map
  }, [destinationBinderIds, layoutQueries])

  const plannedWishesBySlot = useMemo(() => {
    const map = new Map()
    for (const task of Array.isArray(tasks) ? tasks : []) {
      for (const wish of Array.isArray(task?.plannedWishes) ? task.plannedWishes : []) {
        try {
          const key = `${Number(wish.binder_id)}:${Number(wish.page)}:${Number(wish.slot)}`
          if (!map.has(key)) map.set(key, wish)
        } catch {
          // Ignore a malformed planned wish; the tasks still work without it.
        }
      }
    }
    return map
  }, [tasks])

  const board = useMemo(() => buildSortSpreads(tasks, {
    bindersById,
    layoutsById,
    binderOrder: Array.from(bindersById.keys()),
  }), [bindersById, layoutsById, tasks])
  const sortedStaying = useMemo(() => sortCheckItems(staying, {
    getScanPosition: entry => entry.scanPosition ?? entry.scanItem?.position ?? null,
    getOrigin: entry => entry.location || null,
    getId: entry => entry.key,
    binderOrderIndex,
  }), [binderOrderIndex, staying])
  const { spreads, nonSpread } = board
  const leaving = useMemo(() => leavingSlots(tasks), [tasks])

  const [step, setStep] = useState(() => firstIncompleteStep(spreads, tickSetValue))
  const [peek, setPeek] = useState(null)
  const headingRef = useRef(null)
  const pendingStepScroll = useRef(false)

  useEffect(() => {
    const keys = new Set([...spreads.map(spread => spread.key), BOX_STEP])
    if (!keys.has(step)) {
      setStep(firstIncompleteStep(spreads, tickSetValue))
    }
  }, [spreads, step, tickSetValue])

  useEffect(() => {
    if (!pendingStepScroll.current) return
    pendingStepScroll.current = false
    headingRef.current?.scrollIntoView({ block: 'start' })
  }, [step])

  useEffect(() => {
    if (!peek) return undefined
    const onKeyDown = event => {
      if (event.key === 'Escape') setPeek(null)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [peek])

  useEffect(() => {
    setPeek(null)
  }, [step])

  const interactionsDisabled = closed || offline || bulkBusy || busy || Boolean(busyTaskId)
  const counts = progress || {
    done: tasks.filter(task => tickSetValue.has(String(task.id))).length,
    total: tasks.length,
  }
  const allTicked = counts.total > 0 && counts.done === counts.total
  const selectedSpread = spreads.find(spread => spread.key === step) || null
  const showingBox = step === BOX_STEP || !selectedSpread

  function canToggle(task) {
    if (!task || interactionsDisabled) return false
    return !firstAfterBlocker(task, tasksById, tickSetValue)
  }

  function toggleTask(task) {
    if (!canToggle(task)) return
    onToggleTask?.(task)
  }

  function changeStep(nextStep) {
    if (nextStep !== step) pendingStepScroll.current = true
    setStep(nextStep)
  }

  async function handleFillSpread() {
    if (!selectedSpread || interactionsDisabled) return
    const spreadState = spreadProgress(selectedSpread, tickSetValue)
    if (spreadState.complete) {
      changeStep(nextIncompleteStep(spreads, tickSetValue, selectedSpread.key))
      return
    }
    const result = await onFillSpread?.(selectedSpread)
    if (result?.ok) {
      const nextTicks = tickSet(result.ticks ?? tickSetValue)
      changeStep(nextIncompleteStep(spreads, nextTicks, selectedSpread.key))
    }
  }

  function spreadHeading(spread) {
    if (spread.pages.length > 1) {
      return fill(t('sortCards.spread.binderPages'), {
        binder: spread.binderName,
        from: spread.pages[0],
        to: spread.pages[spread.pages.length - 1],
      })
    }
    return fill(t('sortCards.spread.binderPage'), {
      binder: spread.binderName,
      page: spread.pages[0],
    })
  }

  function afterBlockerText(blocker) {
    if (!blocker) return ''
    const to = blocker.to && typeof blocker.to === 'object' ? blocker.to : {}
    const location = to.kind === 'pocket' && to.binder_id != null && to.page != null
      ? formatSortPocket(
        t,
        binderNameFor(to.binder_id, bindersById, to.binder_name || ''),
        to.page,
        to.slot,
      )
      : destinationText(t, to, bindersById, { holdName, boxName })
    return fill(t('sortCards.spread.afterAt'), {
      name: blocker.name || blocker.card?.name || t('sortCards.guide.newCard'),
      location,
    })
  }

  function taskRow({
    task,
    number = null,
    detail = '',
    extraNote = '',
    showOrigin = false,
    oldCopyRow = false,
    keyPrefix = '',
  }) {
    const taskId = String(task.id)
    const ticked = tickSetValue.has(taskId)
    const isBusy = busyTaskId === taskId
    const blocker = ticked ? null : firstAfterBlocker(task, tasksById, tickSetValue)
    const disabled = interactionsDisabled || Boolean(blocker)
    const error = errors[taskId]
    const changed = Boolean(task.changed)
    const showReplan = Boolean(onReplan) && changed && !ticked && !closed && !oldCopyRow
    const rowDetail = showOrigin && !detail
      ? originDetail(t, task.from, bindersById)
      : detail
    const orderedNote = !oldCopyRow && task.ordered?.label && task.to?.kind === 'pocket'
      ? fill(t('sortCards.plan.taskOrdered'), {
        label: task.ordered.label,
        location: formatSortPocket(
          t,
          binderNameFor(task.to.binder_id, bindersById, task.to.binder_name || ''),
          task.to.page,
          task.to.slot,
        ),
      })
      : ''
    const note = [extraNote, orderedNote].filter(Boolean).join(' ')
    return (
      <li
        key={`${keyPrefix}${taskId}`}
        data-sort-task={taskId}
        data-sort-old-copy={oldCopyRow ? 'true' : undefined}
        data-sort-ticked={ticked ? 'true' : 'false'}
        className="space-y-1"
      >
        <div
          className={`flex min-h-14 w-full items-center gap-2 rounded-xl border p-2 transition-colors ${
            disabled ? 'opacity-60' : ''
          } ${
            ticked
              ? 'border-green bg-green/10'
              : 'border-border bg-bg-card hover:border-text-muted'
          }`}
        >
          <SortThumbnail
            jobId={task.jobId}
            item={task.scanItem}
            record={task.card}
          />
          <button
            type="button"
            aria-pressed={ticked}
            disabled={disabled}
            onClick={() => toggleTask(task)}
            className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
          >
            {number != null ? (
              <span
                className={`grid h-7 w-7 flex-shrink-0 place-items-center rounded-full border text-[11px] font-black ${
                  ticked
                    ? 'border-green bg-green text-white'
                    : 'border-yellow bg-yellow/15 text-yellow'
                }`}
                aria-hidden="true"
              >
                {number}
              </span>
            ) : null}
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="block break-words text-sm font-semibold text-text-primary">
                  {task.name || t('sortCards.guide.newCard')}
                </span>
                {task.wanted === true || task.raw?.wanted === true || task.card?.wanted === true ? (
                  <span data-wanted="true" className="rounded-full border border-yellow/50 bg-yellow/15 px-1.5 py-0.5 text-[10px] font-bold text-yellow">
                    {t('sortCards.review.wanted')}
                  </span>
                ) : null}
              </span>
              {(task.wishlisted === true || task.raw?.wishlisted === true || task.card?.wishlisted === true)
                && !(task.wanted === true || task.raw?.wanted === true || task.card?.wanted === true) ? (
                <span data-wishlisted="true" className="block text-[11px] text-text-muted">
                  {t('sortCards.review.wishlistNote')}
                </span>
              ) : null}
              {rowDetail ? (
                <span className="block break-words text-xs text-text-secondary">{rowDetail}</span>
              ) : null}
              {note ? (
                <span className="block break-words text-[11px] text-text-muted">{note}</span>
              ) : null}
              {changed && changedMessage ? (
                <span className="block break-words text-[11px] font-semibold text-yellow">
                  {changedMessage}
                </span>
              ) : null}
              {blocker ? (
                <span className="block break-words text-[11px] font-semibold text-yellow">
                  {afterBlockerText(blocker)}
                </span>
              ) : null}
            </span>
            <RowTick ticked={ticked} busy={isBusy} />
          </button>
        </div>
        {error ? (
          <p role="alert" className="break-words rounded-lg border border-brand-red/40 bg-brand-red/10 px-2 py-1 text-xs text-brand-red-light">
            {error}
          </p>
        ) : null}
        {showReplan ? (
          <div className="space-y-1.5 px-1">
            <button
              type="button"
              disabled={Boolean(replanning) || interactionsDisabled}
              onClick={() => onReplan?.(task)}
              className="btn-secondary min-h-11 w-full justify-center text-xs disabled:opacity-50"
            >
              {replanning === task.raw?.unit_key || replanning === task.id
                ? t('sortCards.plan.replanning')
                : t('sortCards.plan.findAnother')}
            </button>
          </div>
        ) : null}
      </li>
    )
  }

  function pocketCell(spread, page, slot, taskNumber) {
    const targetTask = spread.tasks.find(task => (
      Number(task.to?.page) === Number(page) && Number(task.to?.slot) === Number(slot)
    ))
    const snapshot = snapshotsById.get(spread.binderId)
    const placements = Array.isArray(snapshot?.placements) ? snapshot.placements : []
    const placement = placements.find(item => (
      Number(item.page) === Number(page) && Number(item.slot) === Number(slot)
    ))
    const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : []
    const occupant = placement
      ? entries.find(entry => String(entry.binder_card_id) === String(placement.binder_card_id))
        || { card_id: placement.card_id, name: placement.card_id }
      : null
    const rawLeaving = leaving.get(`${spread.binderId}:${page}:${slot}`) || null
    const slotLeaving = rawLeaving && !tickSetValue.has(String(rawLeaving.task.id))
      ? rawLeaving
      : null
    const pocketKey = `${spread.binderId}:${page}:${slot}`

    if (targetTask) {
      const taskId = String(targetTask.id)
      const ticked = tickSetValue.has(taskId)
      const isBusy = busyTaskId === taskId
      const blocker = ticked ? null : firstAfterBlocker(targetTask, tasksById, tickSetValue)
      const disabled = interactionsDisabled || Boolean(blocker)
      const number = taskNumber.get(taskId)
      const leavingHere = rawLeaving && !(ticked && String(rawLeaving.task.id) === taskId)
        ? rawLeaving
        : null
      const cardName = targetTask.name || t('sortCards.guide.newCard')
      const state = ticked ? 'ticked' : 'incoming'
      const pocketLocation = formatSortPocket(
        t,
        binderNameFor(spread.binderId, bindersById, spread.binderName || ''),
        page,
        slot,
      )
      const blockerLabel = blocker ? ` — ${afterBlockerText(blocker)}` : ''
      const label = ticked
        ? fill(t('sortCards.spread.pocketTargetDone'), { location: pocketLocation, name: cardName })
        : `${fill(t('sortCards.spread.pocketTarget'), { location: pocketLocation, name: cardName })}${blockerLabel}`
      return (
        <div
          key={pocketKey}
          data-pocket-state={state}
          data-task-id={taskId}
          data-page={page}
          data-slot={slot}
          className={`sort-pocket sort-pocket--interactive sort-pocket--${state} ${
            ticked ? 'sort-pocket--picked-out' : ''
          }`}
        >
          <CardArt
            record={targetTask.card}
            artKind={targetTask.artKind}
            scanItem={targetTask.scanItem}
            jobId={targetTask.jobId}
          />
          {targetTask.wanted === true || targetTask.raw?.wanted === true || targetTask.card?.wanted === true ? (
            <span
              data-pocket-wanted="true"
              className="sort-pocket-wanted-chip"
              aria-hidden="true"
            >
              {t('sortCards.review.wanted')}
            </span>
          ) : null}
          <span className="sort-pocket-number" aria-hidden="true">{number}</span>
          {ticked ? (
            <span className="sort-pocket-check" aria-hidden="true">
              <Check size={11} />
            </span>
          ) : isBusy ? (
            <span className="sort-pocket-check" aria-hidden="true">
              <Loader2 size={11} className="animate-spin" />
            </span>
          ) : null}
          {leavingHere ? (
            <span
              className="sort-pocket-leaving-chip"
              title={leavingHere.name}
              aria-hidden="true"
            >
              {t('sortCards.spread.leaves')}
            </span>
          ) : null}
          <button
            type="button"
            className="sort-pocket-hit"
            aria-pressed={ticked}
            aria-label={label}
            disabled={disabled}
            onClick={() => toggleTask(targetTask)}
          />
        </div>
      )
    }

    const occupantAlreadyLeft = Boolean(rawLeaving && tickSetValue.has(String(rawLeaving.task.id)))
    if ((occupant || slotLeaving) && !occupantAlreadyLeft) {
      const state = slotLeaving ? 'leaving' : 'there'
      const leavingArt = slotLeaving
        ? {
          card: slotLeaving.card,
          name: slotLeaving.name,
          scanItem: slotLeaving.scanItem,
          jobId: slotLeaving.jobId,
        }
        : null
      const occupantName = occupant?.name || occupant?.card_id || slotLeaving?.name || ''
      const cardName = slotLeaving?.name || occupantName
      const pocketLocation = formatSortPocket(
        t,
        binderNameFor(spread.binderId, bindersById, spread.binderName || ''),
        page,
        slot,
      )
      const label = slotLeaving
        ? fill(t('sortCards.spread.pocketLeaving'), { location: pocketLocation, name: cardName })
        : fill(t('sortCards.spread.pocketThere'), { location: pocketLocation, name: cardName })
      return (
        <div
          key={pocketKey}
          role="img"
          aria-label={label}
          data-pocket-state={state}
          data-page={page}
          data-slot={slot}
          className={`sort-pocket sort-pocket--${state}`}
        >
          {occupant ? (
            <CardArt record={occupant} artKind="occupant" />
          ) : leavingArt ? (
            <CardArt
              record={leavingArt.card}
              artKind={leavingArt.scanItem ? 'scan' : 'copy'}
              scanItem={leavingArt.scanItem}
              jobId={leavingArt.jobId}
            />
          ) : null}
          {slotLeaving ? (
            <span
              className="sort-pocket-leaving-chip"
              title={slotLeaving.name}
              aria-hidden="true"
            >
              {t('sortCards.spread.leaves')}
            </span>
          ) : null}
        </div>
      )
    }

    const existingWishes = Array.isArray(snapshot?.wishes) ? snapshot.wishes : []
    const existingWish = existingWishes.find(wish => (
      Number(wish?.page) === Number(page) && Number(wish?.slot) === Number(slot)
    ))
    const plannedWish = plannedWishesBySlot.get(pocketKey)
    const wanted = existingWish || plannedWish
    if (wanted) {
      const wantedName = wanted.name
        || t('sortCards.guide.newCard')
      const pocketLocation = formatSortPocket(
        t,
        binderNameFor(spread.binderId, bindersById, spread.binderName || ''),
        page,
        slot,
      )
      const wantedLabel = fill(t('sortCards.spread.pocketWanted'), {
        location: pocketLocation,
        name: wantedName,
      })
      return (
        <div
          key={pocketKey}
          role="img"
          aria-label={wantedLabel}
          data-pocket-state="wanted"
          data-wish-planned={plannedWish && !existingWish ? 'true' : 'false'}
          data-page={page}
          data-slot={slot}
          className="sort-pocket sort-pocket--wanted"
        >
          <WantedCardArt wish={wanted} name={wantedName} />
          <span className="sort-pocket-wanted-chip" aria-hidden="true">
            {t('sortCards.spread.wanted')}
          </span>
          <span className="sort-pocket-wanted-name" title={wantedName}>
            {wantedName}
          </span>
        </div>
      )
    }

    return (
      <div
        key={pocketKey}
        aria-hidden="true"
        data-pocket-state="empty"
        data-page={page}
        data-slot={slot}
        className="sort-pocket sort-pocket--empty"
      />
    )
  }

  function peekPocket(binderId, layout, page, slot) {
    const snapshot = snapshotsById.get(binderId)
    const placements = Array.isArray(snapshot?.placements) ? snapshot.placements : []
    const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : []
    const placement = placements.find(item => (
      Number(item.page) === Number(page) && Number(item.slot) === Number(slot)
    ))
    const occupant = placement
      ? entries.find(entry => String(entry.binder_card_id) === String(placement.binder_card_id))
        || { card_id: placement.card_id, name: placement.card_id }
      : null
    const wishes = Array.isArray(snapshot?.wishes) ? snapshot.wishes : []
    const wish = wishes.find(item => (
      Number(item?.page) === Number(page) && Number(item?.slot) === Number(slot)
    ))
    const pocketKey = `${binderId}:${page}:${slot}`
    const location = formatSortPocket(
      t,
      binderNameFor(binderId, bindersById, ''),
      page,
      slot,
    )
    if (occupant) {
      const name = occupant.name || occupant.card_id || ''
      return (
        <div
          key={pocketKey}
          role="img"
          aria-label={fill(t('sortCards.spread.pocketThere'), { location, name })}
          data-peek-pocket="there"
          data-peek-binder={binderId}
          data-peek-page={page}
          data-peek-slot={slot}
          className="sort-pocket sort-pocket--there sort-pocket--peek"
        >
          <CardArt record={occupant} artKind="occupant" />
        </div>
      )
    }
    if (wish) {
      const name = wish.name || t('sortCards.guide.newCard')
      return (
        <div
          key={pocketKey}
          role="img"
          aria-label={fill(t('sortCards.spread.pocketWanted'), { location, name })}
          data-peek-pocket="wanted"
          data-peek-binder={binderId}
          data-peek-page={page}
          data-peek-slot={slot}
          className="sort-pocket sort-pocket--wanted sort-pocket--peek"
        >
          <WantedCardArt wish={wish} name={name} />
        </div>
      )
    }
    return (
      <div
        key={pocketKey}
        aria-hidden="true"
        data-peek-pocket="empty"
        data-peek-page={page}
        data-peek-slot={slot}
        className="sort-pocket sort-pocket--empty sort-pocket--peek"
      />
    )
  }

  function peekSpreadPages(info, pages, large = false) {
    if (!info?.layout) return null
    return (
      <div className={`sort-pages sort-peek-pages ${pages.length > 1 ? 'sort-pages--two' : ''} ${large ? 'sort-peek-pages--large' : ''}`}>
        {pages.map(page => (
          <div key={page} className="sort-page sort-page--peek">
            <p className="text-[10px] font-bold uppercase tracking-[0.08em] text-text-muted">
              {fill(t('sortCards.spread.pageHeading'), { page })}
            </p>
            <div
              className="sort-pocket-grid"
              style={{ gridTemplateColumns: `repeat(${info.layout.columns}, minmax(0, 1fr))` }}
            >
              {Array.from({ length: info.layout.rows * info.layout.columns }, (_, index) => (
                <span key={index} className="contents">
                  {peekPocket(info.binderId, info.layout, page, index + 1)}
                </span>
              ))}
            </div>
          </div>
        ))}
      </div>
    )
  }

  function renderPeekStrip(spread) {
    const neighbour = neighbourSpreadPages(spread.pages, spread.layout)
    if (!neighbour.previous && !neighbour.next) return null
    const info = {
      binderId: spread.binderId,
      binderName: spread.binderName,
      layout: spread.layout,
      currentPages: spread.pages,
    }
    const openPeek = pages => setPeek({ ...info, pages })
    const labelFor = pages => (pages.length > 1
      ? fill(t('sortCards.spread.binderPages'), {
        binder: spread.binderName, from: pages[0], to: pages[pages.length - 1],
      })
      : fill(t('sortCards.spread.binderPage'), { binder: spread.binderName, page: pages[0] }))
    const previewButton = (pages, direction) => {
      if (!pages) return <span className="min-w-0 flex-1" aria-hidden="true" />
      const pageLabel = pages.length > 1
        ? fill(t('sortCards.spread.neighbourPages'), { from: pages[0], to: pages[pages.length - 1] })
        : fill(t('sortCards.spread.pageHeading'), { page: pages[0] })
      return (
        <button
          type="button"
          data-spread-peek={direction}
          data-peek-pages={pages.join(',')}
          aria-label={fill(t('sortCards.spread.peekNeighbour'), {
            direction: t(direction === 'prev' ? 'sortCards.spread.peekPrevious' : 'sortCards.spread.peekNext'),
            pages: pageLabel,
          })}
          onClick={() => openPeek(pages)}
          className="sort-peek-preview min-w-0 flex-1 rounded-xl border border-border bg-bg-card p-2 text-left transition-colors hover:border-text-muted"
        >
          <span className="sort-peek-preview-heading mb-1 flex items-center justify-between gap-1 text-[10px] font-black uppercase tracking-[0.08em] text-text-muted">
            <span className="truncate">{direction === 'prev' ? '‹ ' : ''}{pageLabel}</span>
            <span aria-hidden="true" className="sort-peek-preview-expand">
              <Maximize2 size={12} />
            </span>
          </span>
          <span aria-hidden="true" className="sort-peek-preview-pages pointer-events-none block">
            {peekSpreadPages(info, pages)}
          </span>
        </button>
      )
    }
    return (
      <div
        data-spread-peek-strip="true"
        aria-label={t('sortCards.spread.peekNeighboursLabel')}
        className="flex items-stretch gap-2"
      >
        {previewButton(neighbour.previous, 'prev')}
        {previewButton(neighbour.next, 'next')}
      </div>
    )
  }

  function renderPeekModal() {
    if (!peek) return null
    const neighbour = neighbourSpreadPages(peek.pages, peek.layout)
    const label = peek.pages.length > 1
      ? fill(t('sortCards.spread.binderPages'), {
        binder: peek.binderName, from: peek.pages[0], to: peek.pages[peek.pages.length - 1],
      })
      : fill(t('sortCards.spread.binderPage'), { binder: peek.binderName, page: peek.pages[0] })
    return (
      <div
        className="fixed inset-0 z-[70] flex items-center justify-center bg-black/80 p-3"
        onClick={() => setPeek(null)}
        role="presentation"
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-label={fill(t('sortCards.spread.peekDialogLabel'), { spread: label })}
          data-spread-peek-dialog="true"
          onClick={event => event.stopPropagation()}
          className="flex max-h-[92dvh] w-full max-w-3xl flex-col gap-3 overflow-y-auto rounded-2xl border border-border bg-bg-card p-3 shadow-2xl"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="min-w-0 text-base font-black text-text-primary">{label}</h3>
            <button
              type="button"
              data-peek-back="true"
              onClick={() => setPeek(null)}
              className="btn-secondary min-h-11 px-3 text-xs"
            >
              {t('sortCards.spread.peekBack')}
            </button>
          </div>
          <p className="text-xs text-text-secondary">{t('sortCards.spread.peekHint')}</p>
          {peekSpreadPages(peek, peek.pages, true)}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button
              type="button"
              data-peek-step="prev"
              disabled={!neighbour.previous}
              onClick={() => {
                if (neighbour.previous) setPeek(current => ({ ...current, pages: neighbour.previous }))
              }}
              className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-40"
            >
              {neighbour.previous
                ? fill(t('sortCards.spread.peekStepPrevious'), {
                  pages: neighbour.previous.length > 1
                    ? `${neighbour.previous[0]}–${neighbour.previous[neighbour.previous.length - 1]}`
                    : String(neighbour.previous[0]),
                })
                : t('sortCards.spread.peekPrevious')}
            </button>
            <button
              type="button"
              data-peek-step="next"
              disabled={!neighbour.next}
              onClick={() => {
                if (neighbour.next) setPeek(current => ({ ...current, pages: neighbour.next }))
              }}
              className="btn-secondary min-h-11 flex-1 justify-center text-xs disabled:opacity-40"
            >
              {neighbour.next
                ? fill(t('sortCards.spread.peekStepNext'), {
                  pages: neighbour.next.length > 1
                    ? `${neighbour.next[0]}–${neighbour.next[neighbour.next.length - 1]}`
                    : String(neighbour.next[0]),
                })
                : t('sortCards.spread.peekNext')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  function spreadView(spread) {
    const spreadState = spreadProgress(spread, tickSetValue)
    const numbers = new Map(spread.tasks.map((task, index) => [String(task.id), index + 1]))
    const groups = sourceRuns(spread.tasks, task => sourceBinderName(t, task, bindersById, holdName))
    const layout = spread.layout
    const snapshotForSpread = snapshotsById.get(spread.binderId)
    const existingWishesForSpread = Array.isArray(snapshotForSpread?.wishes)
      ? snapshotForSpread.wishes
      : []
    const plannedWishesForSpread = Array.from(plannedWishesBySlot.values())
    const hasWanted = spread.pages.some(page => (
      existingWishesForSpread.some(wish => Number(wish?.binder_id ?? spread.binderId) === Number(spread.binderId) && Number(wish?.page) === Number(page))
      || plannedWishesForSpread.some(wish => Number(wish?.binder_id) === Number(spread.binderId) && Number(wish?.page) === Number(page))
    ))
    return (
      <section className="space-y-4 pb-24" aria-label={spreadHeading(spread)}>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 ref={headingRef} data-spread-heading="true" className="text-base font-black tracking-[0.02em] text-text-primary">
            {spreadHeading(spread)}
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            {spreadState.done > 0 && onUntickSpread ? (
              <button
                type="button"
                data-untick-spread="true"
                disabled={interactionsDisabled}
                onClick={() => onUntickSpread(spread)}
                className="btn-ghost min-h-11 px-2 text-[11px] disabled:opacity-50"
              >
                {t('sortCards.spread.untickAll')}
              </button>
            ) : null}
            <span className="text-xs font-semibold text-text-muted">
              {fill(t('sortCards.spread.spreadProgress'), {
                done: spreadState.done,
                total: spreadState.total,
              })}
            </span>
          </div>
        </div>

        {renderPeekStrip(spread)}

        <div className={`sort-pages ${spread.pages.length > 1 ? 'sort-pages--two' : ''}`}>
          {spread.pages.map(page => (
            <div key={page} className="sort-page">
              <p className="text-xs font-semibold text-text-secondary">
                {fill(t('sortCards.spread.pageHeading'), { page })}
              </p>
              <div
                className="sort-pocket-grid"
                style={{ gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))` }}
              >
                {Array.from({ length: layout.rows * layout.columns }, (_, index) => (
                  <span key={index} className="contents">
                    {pocketCell(spread, page, index + 1, numbers)}
                  </span>
                ))}
              </div>
            </div>
          ))}
        </div>

        {hasWanted ? (
          <p className="flex items-center gap-1.5 text-[11px] text-text-muted">
            <span className="sort-pocket-wanted-chip sort-pocket-wanted-chip--legend" aria-hidden="true">
              {t('sortCards.spread.wanted')}
            </span>
            {t('sortCards.spread.wantedLegend')}
          </p>
        ) : null}

        {groups.length > 0 ? (
          <div className="space-y-3">
            {groups.map(group => (
              <section key={`${spread.key}:${group.tasks[0].id}`} className="space-y-2">
                <h3 className="text-sm font-black tracking-[0.03em] text-text-primary">
                  {fill(t('sortCards.spread.takeFrom'), { binder: group.binder })}
                </h3>
                <ol className="space-y-2">
                  {group.tasks.map(task => {
                    const number = numbers.get(String(task.id))
                    const oldCopy = task.oldCopy
                    const notes = []
                    if (oldCopy) {
                      notes.push(fill(t('sortCards.spread.oldCopyLeaves'), {
                        name: oldCopy.name || t('sortCards.guide.newCard'),
                        from: destinationText(t, oldCopy.from, bindersById, { holdName, boxName }),
                        to: destinationText(t, oldCopy.to, bindersById, { holdName, boxName }),
                      }))
                    }
                    return taskRow({
                      task,
                      number,
                      detail: `${originDetail(t, task.from, bindersById)}`,
                      extraNote: notes.join(' '),
                      showOrigin: false,
                      keyPrefix: `${spread.key}:`,
                    })
                  })}
                </ol>
              </section>
            ))}
          </div>
        ) : null}

        <div
          data-fill-spread-sticky="true"
          className="fixed inset-x-0 bottom-0 z-40 border-t border-border bg-bg-primary/95 px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2 shadow-[0_-8px_24px_rgba(0,0,0,0.18)] backdrop-blur"
        >
          <button
            type="button"
            data-fill-spread="true"
            disabled={
              interactionsDisabled && !spreadState.complete
            }
            onClick={() => void handleFillSpread()}
            className="btn-primary mx-auto min-h-12 w-full max-w-2xl justify-center text-base shadow-lg disabled:opacity-60"
          >
            {bulkBusy ? (
              <>
                <Loader2 size={17} className="animate-spin" aria-hidden="true" />
                {t('sortCards.spread.filling')}
              </>
            ) : spreadState.complete ? (
              t('sortCards.spread.next')
            ) : (
              fill(t('sortCards.spread.fillAll'), { count: spreadState.total })
            )}
          </button>
        </div>
      </section>
    )
  }

  function boxRow({ task, oldCopy = null, keyPrefix = '' }) {
    if (oldCopy) {
      const taskId = String(task.id)
      const ticked = tickSetValue.has(taskId)
      const isBusy = busyTaskId === taskId
      const disabled = interactionsDisabled
      return (
        <li
          key={`${keyPrefix}${taskId}:old`}
          data-sort-task={taskId}
          data-sort-old-copy="true"
          data-sort-ticked={ticked ? 'true' : 'false'}
          className="space-y-1"
        >
          <div
            className={`flex min-h-14 w-full items-center gap-2 rounded-xl border p-2 transition-colors ${
              disabled ? 'opacity-60' : ''
            } ${
              ticked
                ? 'border-green bg-green/10'
                : 'border-border bg-bg-card hover:border-text-muted'
            }`}
          >
            <SortThumbnail jobId={oldCopy.jobId} item={oldCopy.scanItem} record={oldCopy.card} />
            <button
              type="button"
              aria-pressed={ticked}
              disabled={disabled}
              onClick={() => toggleTask(task)}
              className="flex min-h-11 min-w-0 flex-1 items-center gap-2 text-left disabled:cursor-default"
            >
              <span className="min-w-0 flex-1 space-y-0.5">
                <span className="block break-words text-sm font-semibold text-text-primary">
                  {oldCopy.name || t('sortCards.guide.newCard')}
                </span>
                <span className="block break-words text-xs text-text-secondary">
                  {fill(t('sortCards.spread.moveFromTo'), {
                    from: destinationText(t, oldCopy.from, bindersById, { holdName, boxName }),
                    to: destinationText(t, oldCopy.to, bindersById, { holdName, boxName }),
                  })}
                </span>
              </span>
              <RowTick ticked={ticked} busy={isBusy} />
            </button>
          </div>
        </li>
      )
    }
    return taskRow({
      task,
      detail: destinationText(t, task.to, bindersById, { holdName, boxName }),
      keyPrefix,
    })
  }

  function boxView() {
    const holdingTasks = []
    const boxTasks = []
    const otherTasks = []
    for (const task of nonSpread) {
      const category = classifyNonSpreadTask(task)
      if (category === 'holding') holdingTasks.push(task)
      else if (category === 'box') boxTasks.push(task)
      else otherTasks.push(task)
    }
    const taskScanPosition = task => task.scanItem?.position ?? task.scanPosition ?? null
    const sortTasks = list => sortCheckItems(list, {
      getScanPosition: taskScanPosition,
      getOrigin: task => task.from,
      getId: task => task.id,
      binderOrderIndex,
    })
    const holdingEntries = [
      ...sortTasks(holdingTasks).map(task => ({
        key: `hold:${task.id}`,
        task,
        oldCopy: null,
      })),
      ...tasks
        .filter(task => task.oldCopy && task.oldCopy.to?.kind === 'hold')
        .map(task => ({
          key: `old:${task.id}`,
          task,
          oldCopy: task.oldCopy,
        })),
    ]
    const sortedHoldingEntries = sortCheckItems(holdingEntries, {
      getScanPosition: entry => (entry.oldCopy ? null : taskScanPosition(entry.task)),
      getOrigin: entry => (entry.oldCopy ? entry.oldCopy.from : entry.task.from),
      getId: entry => entry.key,
      binderOrderIndex,
    })
    const sortedBoxTasks = sortTasks(boxTasks)
    const sortedOtherTasks = sortTasks(otherTasks)
    const resolvedHoldName = holdName
      || binderNameFor(
        tasks.find(task => task.to?.kind === 'hold')?.to?.binder_id,
        bindersById,
        t('sortCards.organise.preview.startingBinder'),
      )
    const resolvedBoxName = boxName
      || binderNameFor(
        tasks.find(task => task.to?.kind === 'box')?.to?.binder_id,
        bindersById,
        t('sortCards.organise.preview.singlesBox'),
      )
    return (
      <section className="space-y-4" aria-label={t('sortCards.spread.boxCheckTitle')}>
        <div className="space-y-1">
          <h2 ref={headingRef} data-spread-heading="true" className="text-base font-black tracking-[0.02em] text-text-primary">
            {t('sortCards.spread.boxCheckTitle')}
          </h2>
          <p className="text-xs text-text-secondary">{t('sortCards.spread.boxCheckBody')}</p>
        </div>

        {tasks.length === 0 && emptyText ? (
          <p className="rounded-2xl border border-border bg-bg-card p-4 text-sm text-text-secondary">
            {emptyText}
          </p>
        ) : null}

        {sortedHoldingEntries.length === 0 ? null : (
          <section className="space-y-2">
            <h3 className="text-sm font-black tracking-[0.03em] text-text-primary">
              {fill(t('sortCards.spread.holdingTitle'), { binder: resolvedHoldName })}
            </h3>
            <ul className="space-y-2">
              {sortedHoldingEntries.map(entry => boxRow({
                task: entry.task,
                oldCopy: entry.oldCopy,
                keyPrefix: entry.oldCopy ? 'box:old:' : 'box:',
              }))}
            </ul>
          </section>
        )}

        {sortedBoxTasks.length > 0 ? (
          <section className="space-y-2">
            <h3 className="text-sm font-black tracking-[0.03em] text-text-primary">
              {fill(t('sortCards.spread.boxSinglesTitle'), { binder: resolvedBoxName })}
            </h3>
            <ul className="space-y-2">
              {sortedBoxTasks.map(task => boxRow({ task, keyPrefix: 'box:' }))}
            </ul>
          </section>
        ) : null}

        {sortedOtherTasks.length > 0 ? (
          <section className="space-y-2">
            <h3 className="text-sm font-black tracking-[0.03em] text-text-primary">
              {t('sortCards.spread.otherTitle')}
            </h3>
            <ul className="space-y-2">
              {sortedOtherTasks.map(task => boxRow({ task, keyPrefix: 'box:' }))}
            </ul>
          </section>
        ) : null}

        {sortedStaying.length > 0 ? (
          <section className="space-y-2">
            <h3 className="text-sm font-black tracking-[0.03em] text-text-primary">
              {t('sortCards.spread.stayingTitle')}
            </h3>
            <ul className="space-y-2">
              {sortedStaying.map(entry => (
                <li
                  key={entry.key}
                  data-sort-staying="true"
                  className="flex items-center gap-3 rounded-xl border border-border bg-bg-card p-2"
                >
                  <SortThumbnail
                    jobId={entry.jobId}
                    item={entry.scanItem}
                    record={entry.card}
                  />
                  <span className="min-w-0 flex-1 space-y-0.5">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className="block break-words text-sm font-semibold text-text-primary">
                        {entry.name || t('sortCards.guide.newCard')}
                      </span>
                      {entry.card?.wanted ? (
                        <span data-wanted="true" className="rounded-full border border-yellow/50 bg-yellow/15 px-1.5 py-0.5 text-[10px] font-bold text-yellow">
                          {t('sortCards.review.wanted')}
                        </span>
                      ) : null}
                    </span>
                    <span className="block break-words text-xs text-text-secondary">
                      {entry.reason}
                    </span>
                    {entry.card?.wishlisted && !entry.card?.wanted ? (
                      <span data-wishlisted="true" className="block text-[11px] text-text-muted">
                        {t('sortCards.review.wishlistNote')}
                      </span>
                    ) : null}
                    {(() => {
                      const stayingLocation = entry.locationText
                        || formatSortLocation(t, entry.location, { bindersById })
                      return stayingLocation ? (
                        <span className="block break-words text-[11px] text-text-muted">
                          {stayingLocation}
                        </span>
                      ) : null
                    })()}
                  </span>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        <div className="space-y-2 border-t border-border pt-3">
          {finishNote ? (
            <p className="text-center text-xs text-text-muted">{finishNote}</p>
          ) : null}
          <div className="flex gap-2">
            {onBack ? (
              <button
                type="button"
                disabled={backDisabled}
                onClick={onBack}
                className="btn-secondary min-h-12 flex-1 justify-center disabled:opacity-50"
              >
                {backLabel || t('sortCards.spread.back')}
              </button>
            ) : null}
            {onFinish ? (
              <button
                type="button"
                disabled={finishDisabled || finishing}
                onClick={onFinish}
                className="btn-primary min-h-12 flex-[2] justify-center text-base disabled:opacity-60"
              >
                {finishing ? (
                  <>
                    <Loader2 size={17} className="animate-spin" aria-hidden="true" />
                    {t('sortCards.spread.finishing')}
                  </>
                ) : finishLabel || t('sortCards.spread.finish')}
              </button>
            ) : null}
          </div>
        </div>
      </section>
    )
  }

  return (
    <div className="sort-board space-y-4">
      {renderPeekModal()}
      <div className="space-y-2 rounded-xl border border-border bg-bg-card px-3 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-semibold text-text-primary">
            {fill(t('sortCards.spread.moved'), { done: counts.done, total: counts.total })}
          </p>
          <div
            className="h-1.5 w-24 overflow-hidden rounded-full bg-border"
            aria-hidden="true"
          >
            <div
              className="h-full rounded-full bg-brand-red transition-all"
              style={{
                width: `${counts.total ? Math.round((counts.done / counts.total) * 100) : 0}%`,
              }}
            />
          </div>
        </div>
        {savedNote ? <p className="text-xs text-text-muted">{savedNote}</p> : null}
      </div>

      {offline && offlineText ? (
        <p role="alert" className="rounded-xl border border-yellow/40 bg-yellow/10 px-3 py-2 text-sm text-text-secondary">
          {offlineText}
        </p>
      ) : null}

      {closed && closedNote ? (
        <p role="status" className="rounded-xl border border-border bg-bg-card px-3 py-2 text-sm text-text-secondary">
          {closedNote}
        </p>
      ) : null}

      {notice ? (
        <p role={noticeRole} className="rounded-xl border border-yellow/40 bg-yellow/10 px-3 py-2 text-sm text-text-secondary">
          {notice}
        </p>
      ) : null}

      <nav className="flex flex-wrap gap-1.5" aria-label={t('sortCards.spread.stepsLabel')}>
        {spreads.map(spread => {
          const state = spreadProgress(spread, tickSetValue)
          const selected = step === spread.key
          const label = spreadHeading(spread)
          return (
            <button
              key={spread.key}
              type="button"
              aria-pressed={selected}
              onClick={() => changeStep(spread.key)}
              data-step-key={spread.key}
              data-step-complete={state.complete ? 'true' : 'false'}
              className={`inline-flex min-h-11 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                selected
                  ? 'border-brand-red bg-brand-red/10 text-text-primary'
                  : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
              }`}
            >
              <span className="min-w-0 break-words">{label}</span>
              {state.complete ? (
                <span
                  className="flex-shrink-0 font-black text-green"
                  aria-label={t('sortCards.spread.complete')}
                >
                  ✓
                </span>
              ) : (
                <span className="flex-shrink-0 text-[10px] text-text-muted">
                  {state.done}/{state.total}
                </span>
              )}
            </button>
          )
        })}
        <button
          type="button"
          aria-pressed={showingBox}
          onClick={() => changeStep(BOX_STEP)}
          data-step-key={BOX_STEP}
          data-step-complete={allTicked ? 'true' : 'false'}
          className={`inline-flex min-h-11 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition-colors ${
            showingBox
              ? 'border-brand-red bg-brand-red/10 text-text-primary'
              : 'border-border bg-bg-card text-text-secondary hover:border-text-muted'
          }`}
        >
          <span>{t('sortCards.spread.boxCheck')}</span>
          {allTicked ? (
            <span
              className="flex-shrink-0 font-black text-green"
              aria-label={t('sortCards.spread.complete')}
            >
              ✓
            </span>
          ) : null}
        </button>
      </nav>

      {showingBox ? boxView() : spreadView(selectedSpread)}

    </div>
  )
}
