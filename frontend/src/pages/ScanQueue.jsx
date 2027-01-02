import { parseUtcTimestamp } from '../utils/localDate'
import { apiErrorDetail } from '../utils/apiErrorText'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowLeft, BookOpen, Check, Clock3, Download, Loader2, PackageCheck, Plus, RefreshCw, ScanLine, Search, Trash2, X } from 'lucide-react'
import toast from 'react-hot-toast'
import {
  deleteScanJob,
  getBinders,
  getCard,
  getScanJob,
  getScanJobs,
  getReviewedScanJobs,
  fetchCardFacts,
  reopenScanJobItem,
  resolveAndAddScanJobItem,
  resolveScanJobItem,
  retryScanJobItem,
  setScanJobItemDismissReason,
} from '../api/client'
import { ScanAddModal, uploadScanFallbackPhoto } from '../components/CardScanner'
import PrintingDetailSelector from '../components/PrintingDetailSelector'
import { CardZoomModal, ScanItemPanel, useScanItemPhoto } from '../components/ScanReview'
import { fetchScanPhotoToKeep } from '../hooks/useScanItemPhoto'
import { prefetchInOrder } from '../utils/prefetchInOrder'
import { createPhotoUploadQueue } from '../utils/photoUploadQueue'
import { ScanCustomCardModal } from '../components/ScanCustomCardModal'
import FindCardDialog from '../components/FindCardDialog'
import CardImage from '../components/CardImage'
import ConfirmDialog from '../components/ui/ConfirmDialog'
import { Toggle } from '../components/ui/SettingsControls'
import ScanSummary from '../components/ScanSummary'
import Modal from '../components/ui/Modal'
import { useModalFooterHost } from '../components/ui/modalFooterContext'
import ScanUndoBar from '../components/ScanUndoBar'
import ScanMissedCardAction from '../components/ScanMissedCardAction'
import ScanPhoneReview from '../components/ScanPhoneReview'
import ScanPhoneCompareSheet from '../components/ScanPhoneCompareSheet'
import ScanPhoneFixSheet from '../components/ScanPhoneFixSheet'
import useIsDesktop from '../hooks/useIsDesktop'
import { useSettings } from '../contexts/SettingsContext'
import { useGotCards } from '../contexts/GotCardContext'
import {
  SCAN_JOBS_QUERY_KEY,
  hasActiveScanJobs,
  isScanJobActive,
  scanJobPollInterval,
} from '../utils/scanJobs'
import { formatRetryCountdown } from '../utils/retryCountdown'
import { searchGoogleByPhoto } from '../utils/cardLookup'
import { allocationNotice } from '../utils/scanAllocationNotice'
import {
  invalidateBinderState,
  invalidateCardState,
  invalidateCollectionPhotoState,
  invalidateTcgdexFilterLanguages,
} from '../utils/queryInvalidation'
import { getScanCatalogueEvidence, getScanCatalogueId, useScanCatalogue } from '../hooks/useScanCatalogue'
import { CARD_VARIANTS, getDefaultVariant } from '../utils/cardVariants'
import { formatScanAddSummary, scanAddSummary } from '../utils/scanAddSummary'
import {
  DEFAULT_SCAN_CONDITION,
  SCAN_CONDITIONS,
  applyDefaultsToStagedItems,
  defaultsForScanItem,
  fetchCollectionDefaults,
  readScanDefaults,
  recordItemSnapshot,
  resolveScanItemAddValues,
  resolveScanItemDefaults,
  scanDefaultSummary,
  scanFieldProvenance,
  scanSuggestionDiffers,
  writeScanDefaults,
} from '../utils/scanDefaults'
import {
  applyScanBulkValues,
  pruneScanSelection,
  selectAllScanItems,
  selectNoScanItems,
  selectUnresolvedScanItems,
  toggleScanSelection,
  undoScanBulkValues,
} from '../utils/scanSelection'
import { normalizeTcgdexLanguage } from '../utils/tcgdexLanguages'
import { OWNED_VIOLET, ownedQuantityForItem } from '../utils/ownedCue'
import { SET_ASIDE_TEAL, cardFactsChunks, duplicateReasonKey, setAsideCueText, setAsideEnabled, setAsideMissingExchangeRate } from '../utils/setAside'
import { duplicateLevelIsLoose, normalizeDuplicateLevel, readLiveScanSetup } from '../utils/liveScanSetup'
import { useLiveScanSetup } from '../hooks/useLiveScanSetup'
import { formatSelectedCurrency } from '../utils/currencyFormatting'
import { useLiveScanStatus } from '../hooks/useLiveScanStatus'
import {
  DESTINATION_JOB,
  DESTINATION_NONE,
  applyScanDestinations,
  destinationPayload,
  displayOrder,
  groupScanItems,
  isAddableScanItem,
  scanGroupingReadiness,
  scanItemCardId,
  scanSetOptions,
  selectScanItemsBySet,
  selectScanRange,
} from '../utils/scanGroups'
import { SCAN_PHOTO_COLLECTORVISION, scanPhotoShownView } from '../utils/scanPhotoSource'
import {
  downloadReviewLog,
  isReviewStudyEnabled,
  REVIEW_DECISION,
  reviewLog,
} from '../utils/reviewEventLog'

function useRetryClock(enabled) {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (!enabled) return undefined
    setNow(Date.now())
    const interval = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(interval)
  }, [enabled])

  return now
}

function expiryLabel(job, t) {
  // A fully reviewed scan is kept as a record, not deleted at the photo expiry.
  if (job?.reviewed_at) return t('scanner.keptReviewed')
  if (!job?.expires_at) return ''
  return `${t('scanner.expiresOn')} ${new Date(parseUtcTimestamp(job.expires_at)).toLocaleDateString()}`
}

function destinationIcon(binder) {
  return binder?.binder_type === 'physical_deck' ? PackageCheck : BookOpen
}

function DestinationChip({ binder, t }) {
  const Icon = destinationIcon(binder)
  return (
    <span className="mt-1.5 inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-bg-card px-2 py-0.5 text-[11px] text-text-secondary">
      <Icon size={11} className="flex-shrink-0 text-brand-red" aria-hidden />
      <span className="truncate">{t('scanner.filingInto').replace('{name}', binder.name)}</span>
    </span>
  )
}

function scanCreatedLabel(job) {
  const created = parseUtcTimestamp(job?.created_at)
  if (!Number.isFinite(created)) return ''
  return new Date(created).toLocaleString(undefined, {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

// Auto-filing is best effort: see utils/scanAllocationNotice.js for the
// message rules. The chosen destination is copied onto the selection so it
// stays known while the add form is open, even if a poll clears job.binder.
function JobRow({ job, onOpen, retryNow, t }) {
  const waitingOnly = Number(job.retrying || 0) > 0 && Number(job.active || 0) === Number(job.retrying || 0)
  const DestinationIcon = destinationIcon(job.binder)
  const createdLabel = scanCreatedLabel(job)
  const cardCount = job.total === 1
    ? t('scanner.scanCardsOne')
    : t('scanner.scanCardsMany').replace('{count}', String(job.total))
  return (
    <button type="button" onClick={() => onOpen(job.id)}
      className="w-full rounded-2xl border border-border bg-bg-surface p-4 text-left transition-colors hover:border-brand-red/40">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          {createdLabel && (
            <p className="text-sm font-bold text-text-primary">{createdLabel}</p>
          )}
          <p className={`${createdLabel ? 'mt-0.5 ' : ''}text-xs font-semibold text-text-secondary`}>{cardCount}</p>
          <p className="mt-0.5 text-xs text-text-muted">
            {job.processed}/{job.total} {t('scanner.processed')}
          </p>
          <p className="mt-1 text-xs text-text-muted">
            {job.attention > 0 && `${job.attention} ${t('scanner.needReview')}`}
            {job.attention > 0 && job.failed_attention > 0 && ' · '}
            {job.failed_attention > 0 && `${job.failed_attention} ${t('scanner.failed')}`}
          </p>
          {job.binder && (
            <p className="mt-1 flex items-center gap-1 text-[11px] text-text-muted">
              <DestinationIcon size={11} className="flex-shrink-0" aria-hidden />
              <span className="truncate">{job.binder.name}</span>
            </p>
          )}
          <p className="mt-1 flex items-center gap-1 text-[11px] text-text-muted">
            <Clock3 size={11} /> {expiryLabel(job, t)}
          </p>
        </div>
        {waitingOnly ? (
          <span className="flex flex-shrink-0 items-center gap-1.5 text-xs text-text-muted">
            <Clock3 size={13} /> {formatRetryCountdown(job.next_retry_at, t, retryNow, job.retry_reason)}
          </span>
        ) : isScanJobActive(job) ? (
          <span className="flex flex-shrink-0 items-center gap-1.5 text-xs text-text-muted">
            <Loader2 size={13} className="animate-spin" /> {t('scanner.processing')}
          </span>
        ) : (
          <span className="rounded-full bg-brand-red/15 px-2 py-1 text-[10px] font-black uppercase tracking-wider text-brand-red">
            {job.attention} {t('scanner.ready')}
          </span>
        )}
      </div>
    </button>
  )
}

// Drag-to-select: how close to the list's edge the finger scrolls it, and by how much per tick.
const SELECT_DRAG_EDGE_PX = 56
const SELECT_DRAG_SCROLL_PX = 24

// Add all fetches this many cards' catalogue entries ahead of the add in
// progress, so the adds follow each other instead of each waiting for metadata.
const ADD_PREFETCH_AHEAD = 3

async function fetchSetAsideFacts(cardIds) {
  const chunks = cardFactsChunks(cardIds)
  const maps = await Promise.all(chunks.map(async chunk => {
    try {
      const response = await fetchCardFacts(chunk)
      return response?.facts && typeof response.facts === 'object' ? response.facts : {}
    } catch (error) {
      // Not offered on this server: no facts, no group, no error.
      if (error?.response?.status === 404) return {}
      throw error
    }
  }))
  return Object.assign({}, ...maps)
}

function JobDetail({ jobId, onObscuredChange, isDesktop = true }) {
  const { t, settings, language, pricePrimary, currency, exchangeRate, exchangeRateLoading, refreshExchangeRate } = useSettings()
  const debugMode = settings?.debug_mode === 'true'
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [addSelection, setAddSelection] = useState(null)
  const [confirmation, setConfirmation] = useState(null)
  // A finished batch opens on its summary; while reviewing it is a toggle.
  const [showSummary, setShowSummary] = useState(null)
  const [itemModalOpen, setItemModalOpen] = useState(false)
  // The phone bulk-edit / failed-card sheets sit above the review workspace;
  // the sheet behind them is marked obscured while one is open.
  const [phoneOverlayOpen, setPhoneOverlayOpen] = useState(false)
  // The quick add (no add form) in flight. Held here rather than in the modal
  // so the row it came from can stay disabled while the request is pending —
  // a second tap must not add the card twice.
  const [quickAddItemId, setQuickAddItemId] = useState(null)
  // Scan defaults: the condition/variant a newly staged item is filed with.
  // Persisted across jobs; each item keeps the snapshot it was staged with.
  const [scanDefaults, setScanDefaults] = useState(readScanDefaults)
  // The defaults an item was staged with, frozen at first observation.
  const [stagedSnapshots, setStagedSnapshots] = useState({})
  // Per-field decisions for one item: { [field]: { value, source } }, where
  // source is individual, bulk or suggestion. Never persisted; decisions only
  // matter for the current review.
  const [itemDecisions, setItemDecisions] = useState({})
  // What a resolved item was actually filed with, per field, so its collapsed
  // row can still show "NM · individual" without aggregating scopes.
  const [itemProvenance, setItemProvenance] = useState({})
  // Select mode keeps ordinary taps working until the collector opts in.
  // "Not one of these? Find the card": the scan whose card is being looked up.
  const [findCardItem, setFindCardItem] = useState(null)
  const [selectMode, setSelectMode] = useState(false)
  const [selectedIds, setSelectedIds] = useState(() => new Set())
  const [bulkCondition, setBulkCondition] = useState('')
  const [bulkVariant, setBulkVariant] = useState('')
  const [bulkPrintingDetails, setBulkPrintingDetails] = useState([])
  const [bulkClearPrintingDetails, setBulkClearPrintingDetails] = useState(false)
  // Only the last bulk apply is undoable, and only for this session.
  const [bulkUndo, setBulkUndo] = useState(null)
  // Auto-approved scans the collector took out of the group ("Not this one").
  const [autoExcluded, setAutoExcluded] = useState(() => new Set())
  // Cards already in the collection that this review lets through anyway: the
  // "Include cards I already own" switch (whole group) and per-card ids whose
  // extra copy is allowed. Never persisted; they last for this scan only.
  const [includeOwned, setIncludeOwned] = useState(false)
  const [ownedExtras, setOwnedExtras] = useState(() => new Set())
  useEffect(() => {
    setIncludeOwned(false)
    setOwnedExtras(new Set())
    setConfirmation(null)
  }, [jobId])
  // "Move to list": per-scan destinations overriding the job's list
  // (utils/scanGroups.js). Never persisted; they apply to this review's adds.
  const [itemDestinations, setItemDestinations] = useState({})
  const [bulkDestination, setBulkDestination] = useState(DESTINATION_JOB)
  // Several cards being added in a row (Add all, Add selected): { done, count }.
  const [adding, setAdding] = useState(null)
  const addingRef = useRef(false)
  // The last add or dismissal, kept until the next action, a dismissal of the
  // bar, or leaving the page. Undo reverses it; in Debug Mode a dismissal bar
  // also takes the optional corpus reason.
  const [undoAction, setUndoAction] = useState(null)
  const [undoProgress, setUndoProgress] = useState(null)
  // One synchronous guard covers every action that changes scan state, so an
  // add, dismiss, restore, retry, discard or undo can never overlap another and
  // replace or clear the other's undo bar. The ref stops a second tap in the
  // same tick; the state disables the controls while it runs.
  const actionBusyRef = useRef(false)
  const [actionBusy, setActionBusy] = useState(false)
  const beginAction = () => {
    if (actionBusyRef.current) return false
    actionBusyRef.current = true
    setActionBusy(true)
    return true
  }
  const endAction = () => {
    actionBusyRef.current = false
    setActionBusy(false)
  }
  const undoing = Boolean(undoProgress)
  const modalFooterHost = useModalFooterHost()
  // Own-photo uploads run behind the add flow, two at a time. The queue outlives
  // re-renders in a ref; its listener is dropped on unmount so late completions
  // only finish the upload and never touch a dead component.
  const uploadQueueRef = useRef(null)
  if (!uploadQueueRef.current) uploadQueueRef.current = createPhotoUploadQueue()
  const [photoUploads, setPhotoUploads] = useState(() => uploadQueueRef.current.snapshot())
  useEffect(() => uploadQueueRef.current.subscribe(setPhotoUploads), [jobId])
  // Discarding a scan deletes its stored photos, so it waits for uploads still
  // reading them. A failed one does not block it: it may never succeed.
  const photoUploadsBlocking = photoUploads.pending > 0
  const holdBackOwnedExtra = itemId => {
    setOwnedExtras(previous => {
      if (!previous.has(itemId)) return previous
      const next = new Set(previous)
      next.delete(itemId)
      return next
    })
  }
  const queuePhotoUpload = ({ created, getPhoto, itemId = null }) => {
    if (!getPhoto || !created?.card || created.has_scan_photo) return
    uploadQueueRef.current.enqueue(
      () => uploadScanFallbackPhoto({ created, getPhoto }),
      { key: itemId },
    )
  }
  // The last box ticked, for a shift-click range.
  const selectionAnchorRef = useRef(null)
  // The full-screen review session: which photo is open and which of its
  // candidates. Owned here rather than by a single ScanItemPanel because
  // accepting a match from the zoom view walks on to the *next* unresolved
  // photo in the job (see openNextReview below) — a per-item panel cannot
  // see past its own item, so the page has to be the thing that remembers
  // where the reviewer is in the batch.
  const [review, setReview] = useState(null) // { itemId, matchIndex }
  // A no-match item whose custom card the reviewer created in this session.
  // The item stays in the job until the server marks it resolved, so remember
  // which photos have already been turned into a card and stop offering the
  // same action for them.
  const [customCardItem, setCustomCardItem] = useState(null)
  const [manuallyAdded, setManuallyAdded] = useState(() => new Set())
  // The add modal only needs to know the add succeeded. The full response also
  // carries the best-effort filing result, kept here so this page can explain
  // a shortfall without making the modal aware of allocation at all.
  const allocationRef = useRef(null)
  // Payload the add form submitted, so the resolved row can record what it
  // was filed with (the form's values are the collector's explicit choice).
  const addPayloadRef = useRef(null)
  // Wanted cards are offered once, when the review is left, so filing a stack
  // is never interrupted. A ref, because adding a card must not re-render.
  const gotRef = useRef([])
  const gotCardsRef = useRef(null)
  gotCardsRef.current = useGotCards()
  const flushGotCards = () => {
    const got = gotRef.current
    gotRef.current = []
    if (got.length) gotCardsRef.current(got)
  }
  useEffect(() => () => flushGotCards(), [jobId])
  const noteAdded = (item, match, quantity, scanItemId = null) => {
    if (item?.id) {
      gotRef.current.push({
        id: item.id,
        card_id: item.card_id,
        name: match.name,
        quantity,
        scan_item_id: scanItemId,
      })
    }
  }
  const itemDisplayName = item => (
    item?.reviewOutcome?.name
    || item?.matches?.[0]?.name
    || item?.recognized?.name
    || item?.recognized?.name_en
    || `${t('scanner.photoNumber')} ${(item?.position ?? 0) + 1}`
  )
  const showAddUndo = entries => {
    if (!entries.length) return
    setUndoAction({ kind: 'add', items: entries, reason: null, failureText: '' })
  }
  const showDismissUndo = items => {
    if (!items.length) return
    setUndoAction({
      kind: 'dismiss',
      items: items.map(item => ({
        id: item.id,
        name: itemDisplayName(item),
        result: item.reviewOutcome?.result || (item.confirmedCardId ? 'added' : 'dismissed'),
      })),
      reason: '',
      failureText: '',
    })
  }
  const invalidateAfterReopen = () => {
    invalidateCardState(queryClient)
    invalidateTcgdexFilterLanguages(queryClient)
    invalidateBinderState(queryClient)
    invalidateCollectionPhotoState(queryClient)
    queryClient.invalidateQueries({ queryKey: ['decks'] })
    queryClient.invalidateQueries({ queryKey: ['deck'] })
    queryClient.invalidateQueries({ queryKey: ['deck-allocation'] })
    queryClient.invalidateQueries({ queryKey: ['analytics'] })
    invalidate()
  }
  // Only the finished add is forgotten: what the card was filed with and the
  // wanted-card note. The collector's own choices for this scan (condition,
  // finish, printing details, destination, staged snapshot, "Not this one",
  // "Allow extra copy", selection) are kept so a reopened card goes back exactly
  // as it was just before the add or dismissal.
  const clearReopenedLocalState = itemId => {
    const key = String(itemId)
    setItemProvenance(previous => {
      if (!Object.hasOwn(previous, key)) return previous
      const next = { ...previous }
      delete next[key]
      return next
    })
    gotRef.current = gotRef.current.filter(entry => entry.scan_item_id !== itemId)
  }
  const reopenSingle = async entry => {
    const itemId = entry?.id
    if (itemId == null || !beginAction()) return
    try {
      // Stop this item's background photo before the server reverses the add.
      await uploadQueueRef.current.cancel(itemId)
      await reopenScanJobItem(jobId, itemId)
      clearReopenedLocalState(itemId)
      setUndoAction(null)
      setShowSummary(false)
      invalidateAfterReopen()
      toast.success(t('scanner.scanRestored'))
    } catch (error) {
      toast.error(apiErrorDetail(error, t('scanner.actionFailed')))
    } finally {
      endAction()
    }
  }
  const undoLastAction = async () => {
    if (!undoAction || !beginAction()) return
    const action = undoAction
    // Newest first, one at a time, so two adds of the same card reverse cleanly.
    const ordered = [...action.items].reverse()
    let undone = 0
    const failures = []
    setUndoProgress({ done: 0, count: ordered.length })
    try {
      for (let index = 0; index < ordered.length; index += 1) {
        const entry = ordered[index]
        setUndoProgress({ done: index, count: ordered.length })
        try {
          await uploadQueueRef.current.cancel(entry.id)
          await reopenScanJobItem(jobId, entry.id)
          undone += 1
          clearReopenedLocalState(entry.id)
          setUndoProgress({ done: undone, count: ordered.length })
        } catch (error) {
          failures.push({
            entry,
            reason: apiErrorDetail(error, t('scanner.actionFailed')),
          })
        }
      }
    } finally {
      setUndoProgress(null)
      endAction()
    }
    if (undone > 0) {
      setShowSummary(false)
      invalidateAfterReopen()
    }
    const remaining = ordered.length - undone
    if (remaining > 0) {
      const reasons = [...new Set(failures.map(item => item.reason).filter(Boolean))]
        .join('; ') || t('scanner.actionFailed')
      const failureText = t('scanner.undoPartial')
        .replace('{undone}', String(undone))
        .replace('{count}', String(ordered.length))
        .replace('{remaining}', String(remaining))
        .replace('{reasons}', reasons)
      toast.error(failureText, { duration: 12000 })
      // Keep the bar for the items that were not undone, with the reason
      // visible, so the collector can retry or dismiss it.
      setUndoAction(previous => (previous === action
        ? { ...action, items: failures.map(item => item.entry), failureText }
        : previous))
    } else {
      toast.success(t('scanner.undoDoneAll').replace('{count}', String(undone)))
      setUndoAction(previous => (previous === action ? null : previous))
    }
  }
  const setUndoDismissReason = async value => {
    const action = undoAction
    if (!action || action.kind !== 'dismiss' || !beginAction()) return
    setUndoAction(previous => (previous ? { ...previous, reason: value } : previous))
    try {
      if (!value) return
      let failed = false
      for (const entry of action.items) {
        try {
          await setScanJobItemDismissReason(jobId, entry.id, value)
        } catch (error) {
          if (!failed) toast.error(apiErrorDetail(error, t('scanner.actionFailed')))
          failed = true
        }
      }
      invalidate()
    } finally {
      endAction()
    }
  }
  // The study switches are Dev-only; on an ordinary build nothing below is
  // shown, but the in-memory log still records what the review surface sends.
  const studyEnabled = isReviewStudyEnabled()

  // A finished scan stays open on its summary: close review surfaces, show the
  // summary, and release wanted-card offers that would otherwise wait for an
  // unmount. Background photo uploads keep running in the page's queue.
  const finishReview = () => {
    setReview(null)
    setAddSelection(null)
    setCustomCardItem(null)
    setFindCardItem(null)
    setConfirmation(null)
    setShowSummary(true)
    flushGotCards()
  }

  // One place for the study log's decisions, so every surface that can finish
  // an item reports the same event. `cardId` is the catalogue card the reviewer
  // selected; the confirmed printing is kept beside it when there is one.
  const recordDecision = (item, type, card = null) => {
    reviewLog.decide(jobId, item.id, type, {
      cardId: card?.id ?? null,
      tcgCardId: card?.tcg_card_id ?? null,
      position: item.position ?? null,
    })
  }

  useEffect(() => {
    onObscuredChange(Boolean(addSelection || confirmation || itemModalOpen || review || customCardItem || phoneOverlayOpen))
    return () => onObscuredChange(false)
  }, [addSelection, confirmation, itemModalOpen, review, customCardItem, phoneOverlayOpen, onObscuredChange])

  const { data: job, isLoading, isError } = useQuery({
    queryKey: ['scan-job', jobId],
    queryFn: () => getScanJob(jobId),
    refetchInterval: query => scanJobPollInterval(query.state.data),
  })
  const retryNow = useRetryClock(Number(job?.retrying || 0) > 0)
  // The lists a card can be moved into: binders and real decks hold copies.
  const { data: binderData } = useQuery({
    queryKey: ['binders'],
    queryFn: () => getBinders().then(r => r.data),
    staleTime: 60000,
  })
  const fileableLists = (Array.isArray(binderData) ? binderData : [])
    .filter(binder => ['collection', 'physical_deck'].includes(binder.binder_type || 'collection'))

  const invalidate = () => {
    queryClient.invalidateQueries({ queryKey: ['scan-job', jobId] })
    queryClient.invalidateQueries({ queryKey: SCAN_JOBS_QUERY_KEY })
    queryClient.invalidateQueries({ queryKey: ['scan-jobs-reviewed'] })
    queryClient.invalidateQueries({ queryKey: ['scan-collection-defaults', jobId] })
  }

  const resolveMutation = useMutation({
    mutationFn: ({ item, cardId = null, reason = null }) => resolveScanJobItem(jobId, item.id, cardId, { dismissReason: reason, reviewGroup: reviewGroupFor(item) }),
    onSuccess: (_data, { item, fromReview }) => {
      // Resolved items stay in job.items (collapsed, not removed — see
      // get_scan_job in backend/api/scan_jobs.py), so "nothing left to do"
      // means no *unresolved* item remains, not an empty list.
      const remaining = (job?.items || []).filter(
        candidate => candidate.id !== item.id && !candidate.resolved
      )
      showDismissUndo([item])
      invalidate()
      if (remaining.length === 0) finishReview()
      // A dismiss made from the full-screen walk advances to the next photo,
      // matching how accepting a match does — otherwise dismissing a no-match
      // photo strands the reviewer back at the list.
      else if (fromReview) openNextReview(item.id)
    },
    onError: error => toast.error(apiErrorDetail(error, t('scanner.actionFailed'))),
    onSettled: endAction,
  })

  const retryMutation = useMutation({
    mutationFn: item => retryScanJobItem(jobId, item.id),
    onSuccess: invalidate,
    onError: error => toast.error(apiErrorDetail(error, t('scanner.actionFailed'))),
  })
  const retryItem = item => {
    if (!beginAction()) return
    retryMutation.mutate(item, { onSettled: endAction })
  }

  const deleteMutation = useMutation({
    mutationFn: () => deleteScanJob(jobId),
    onSuccess: () => {
      setConfirmation(null)
      invalidate()
      navigate('/scans', { replace: true })
    },
    onError: error => toast.error(apiErrorDetail(error, t('scanner.actionFailed'))),
  })

  // Dismissing is instant and restorable: no dialog stands between the tap
  // and the decision; the undo bar carries the reason chooser in Debug Mode.
  // A second tap while the request is pending is ignored by the shared guard.
  const dismiss = (item, fromReview = false) => {
    if (!beginAction()) return
    recordDecision(item, REVIEW_DECISION.DISMISS)
    resolveMutation.mutate({ item, fromReview, reason: null })
  }

  // "Already own": dismiss every scan in the group, one request at a time, then
  // leave the page if nothing is left to review. A failure stops the run and
  // says so; the scans already skipped stay skipped and remain undoable.
  const [skippingOwned, setSkippingOwned] = useState(false)
  const [skippingNoSuggestions, setSkippingNoSuggestions] = useState(false)
  const skipNoSuggestions = async targets => {
    const list = Array.isArray(targets) ? targets : []
    if (skippingNoSuggestions || !list.length || !beginAction()) return
    setSkippingNoSuggestions(true)
    const skippedItems = []
    try {
      for (const item of list) {
        await resolveScanJobItem(jobId, item.id, null, { reviewGroup: 'failed' })
        recordDecision(item, REVIEW_DECISION.DISMISS)
        skippedItems.push(item)
      }
      if (skippedItems.length) {
        toast.success(t('scanner.skippedNoSuggestions').replace('{count}', String(skippedItems.length)))
      }
    } catch (error) {
      toast.error(apiErrorDetail(error, t('scanner.actionFailed')))
    } finally {
      setSkippingNoSuggestions(false)
      showDismissUndo(skippedItems)
      invalidate()
      const skippedIds = new Set(skippedItems.map(item => item.id))
      const remaining = (job?.items || []).filter(item => !item.resolved && !skippedIds.has(item.id))
      endAction()
      if (remaining.length === 0) finishReview()
    }
  }
  const skipOwned = async targets => {
    if (skippingOwned || !beginAction()) return
    setSkippingOwned(true)
    const skippedItems = []
    try {
      for (const item of targets) {
        await resolveScanJobItem(jobId, item.id, null, { dismissReason: debugMode ? 'already_own' : null, reviewGroup: 'owned' })
        recordDecision(item, REVIEW_DECISION.DISMISS)
        skippedItems.push(item)
      }
      if (skippedItems.length) toast.success(t('scanner.ownedSkipped').replace('{count}', String(skippedItems.length)))
    } catch (error) {
      toast.error(apiErrorDetail(error, t('scanner.actionFailed')))
    } finally {
      setSkippingOwned(false)
      showDismissUndo(skippedItems)
      invalidate()
      const skippedIds = new Set(skippedItems.map(item => item.id))
      const remaining = (job?.items || []).filter(item => !item.resolved && !skippedIds.has(item.id))
      endAction()
      if (remaining.length === 0) finishReview()
    }
  }

  const discardJob = () => {
    if (actionBusyRef.current) return
    setConfirmation({ type: 'discard' })
  }

  const confirmDestructiveAction = () => {
    if (confirmation?.type === 'discard') {
      if (photoUploadsBlocking || !beginAction()) return
      deleteMutation.mutate(undefined, { onSettled: endAction })
    } else if (confirmation?.type === 'bulk') applyBulk(confirmation.patch, confirmation.targetIds)
    else if (confirmation?.type === 'applyDefaults') applyDefaultsToSelected(confirmation.targetIds)
  }

  const items = job?.items || []
  const reviewItem = review ? items.find(candidate => candidate.id === review.itemId) : null
  const reviewMatches = reviewItem?.matches || []
  const reviewMatch = reviewMatches[review?.matchIndex] || null
  // Called unconditionally and above the early returns below: hooks cannot
  // sit behind a loading branch. It no-ops until a review is actually open.
  const reviewPhoto = useScanItemPhoto(jobId, reviewItem)
  const reviewLang = normalizeTcgdexLanguage(reviewMatch?.lang || reviewMatch?._lang || reviewItem?.recognized?.language)
  const reviewCatalogue = useScanCatalogue(reviewItem?.resolved ? null : reviewMatch?.id, reviewLang)
  const quickAddVariant = reviewCatalogue.loading ? null : getDefaultVariant(reviewCatalogue.card)

  // One batch per job: every candidate id the unresolved items could be filed
  // as, de-duplicated. The endpoint may not exist yet; fetchCollectionDefaults
  // treats that as "no suggestion".
  const suggestionCardIds = useMemo(() => {
    const ids = new Set()
    for (const item of job?.items || []) {
      if (item.resolved) continue
      for (const match of item.matches || []) {
        if (match?.id) ids.add(String(match.id))
      }
    }
    return [...ids]
  }, [job?.items])
  const suggestionKey = suggestionCardIds.join('|')
  const collectionDefaultsQuery = useQuery({
    queryKey: ['scan-collection-defaults', jobId, suggestionKey],
    queryFn: () => fetchCollectionDefaults(suggestionCardIds),
    enabled: suggestionCardIds.length > 0,
    staleTime: 60000,
    retry: false,
    // Keep the last grouping while the same scan refreshes; never carry one
    // scan's ownership into another.
    placeholderData: (previousData, previousQuery) => (
      previousQuery?.queryKey?.[1] === jobId ? previousData : undefined
    ),
  })
  const collectionDefaults = collectionDefaultsQuery.data || {}
  const ownershipLoading = suggestionCardIds.length > 0
    && (collectionDefaultsQuery.isFetching || collectionDefaultsQuery.isLoading)
  const ownershipFailed = Boolean(collectionDefaultsQuery.error) || collectionDefaultsQuery.isError

  // Set aside (utils/setAside.js): the rules are the collector's, kept on the
  // server (the phone that scanned and this page share them); this browser's
  // copy only without the server. The duplicate level rides the same setup:
  // the loose levels (reprint/species) also need card facts. Without Live scan
  // offered here there is no facts endpoint, so duplicates fall back to exact.
  const liveScan = useLiveScanStatus()
  const rememberedSetup = useLiveScanSetup(liveScan.available)
  const setAsideRules = useMemo(
    () => (rememberedSetup.setup || readLiveScanSetup()).setAside,
    [rememberedSetup.setup],
  )
  const setAsideOn = setAsideEnabled(setAsideRules)
  const duplicateLevel = useMemo(
    () => (liveScan.available
      ? normalizeDuplicateLevel((rememberedSetup.setup || readLiveScanSetup()).duplicates)
      : 'exact'),
    [rememberedSetup.setup, liveScan.available],
  )
  const looseDuplicates = duplicateLevelIsLoose(duplicateLevel)
  const factsNeeded = setAsideOn || looseDuplicates
  const setAsideCardIds = useMemo(() => {
    if (!factsNeeded) return []
    const ids = new Set()
    for (const item of job?.items || []) {
      if (!item?.resolved) {
        const top = Array.isArray(item?.matches) ? item.matches[0] : null
        if (top?.id != null) ids.add(String(top.id))
      } else if (looseDuplicates) {
        // A resolved, added card counts as already added for a repeat.
        const cardId = scanItemCardId(item)
        if (cardId != null) ids.add(String(cardId))
      }
    }
    return [...ids].sort()
  }, [job?.items, factsNeeded, looseDuplicates])
  const setAsideFactsQuery = useQuery({
    queryKey: ['live-scan-card-facts', jobId, setAsideCardIds.join('|')],
    queryFn: () => fetchSetAsideFacts(setAsideCardIds),
    enabled: setAsideCardIds.length > 0 && liveScan.available,
    staleTime: 60000,
    retry: false,
    // Keep the last facts while a changed item set loads: the group does not blink.
    placeholderData: (previousData, previousQuery) => (
      previousQuery?.queryKey?.[1] === jobId ? previousData : undefined
    ),
  })
  const setAsideFacts = setAsideFactsQuery.data || {}
  const setAsideFactsLoading = liveScan.available && factsNeeded && setAsideCardIds.length > 0
    && (setAsideFactsQuery.isFetching || setAsideFactsQuery.isLoading)
  const setAsideFactsFailed = liveScan.available && factsNeeded && setAsideCardIds.length > 0
    && (Boolean(setAsideFactsQuery.error) || setAsideFactsQuery.isError)
  const setAsideFormat = (amount, code) => formatSelectedCurrency(amount, code, 1, language)
  const setAsideRateMissing = setAsideMissingExchangeRate(setAsideRules, { currency, exchangeRate })
  const grouping = scanGroupingReadiness({
    ownershipLoading,
    ownershipFailed,
    setAsideLoading: liveScan.loading || rememberedSetup.loading || setAsideFactsLoading,
    setAsideFailed: setAsideFactsFailed,
    exchangeRateMissing: setAsideRateMissing,
    exchangeRateLoading,
  })
  const retryGrouping = () => {
    if (ownershipFailed) collectionDefaultsQuery.refetch()
    if (setAsideFactsFailed) setAsideFactsQuery.refetch()
    if (setAsideRateMissing && !exchangeRateLoading) refreshExchangeRate?.()
  }

  // Review groups (utils/scanGroups.js): Auto-approved, Set aside, Already own,
  // Needs review, Still recognising, Failed, Done; and the order they are shown
  // in, which a shift-click range follows.
  const groups = groupScanItems(items, collectionDefaults, {
    excluded: autoExcluded,
    factsById: setAsideFacts,
    setAside: setAsideRules,
    priceSettings: { pricePrimary, currency, exchangeRate },
    includeOwned,
    extraOwnedIds: ownedExtras,
    duplicateLevel,
  })
  const orderedItems = displayOrder(groups)
  const setOptionsForSelect = scanSetOptions(items)

  const summaryVisible = showSummary ?? Boolean(
    job?.reviewed_at || (items.length > 0 && items.every(item => item.resolved)),
  )

  // Which review group a capture is in when the reviewer acts on it. Sent with
  // the resolve so the summary keeps the reason the collector actually saw.
  function reviewGroupFor(item) {
    if (!item) return null
    return groups.itemGroups.get(item.id) || 'failed'
  }

  // The suggestion for one item: the chosen card first, then the other
  // candidates. Matches arrive with a numeric or string id depending on the
  // endpoint, so both sides are compared as strings.
  const suggestionFor = (item, preferredCardId = null) => {
    const matches = item?.matches || []
    const ordered = preferredCardId == null
      ? matches
      : [
          ...matches.filter(match => String(match.id) === String(preferredCardId)),
          ...matches.filter(match => String(match.id) !== String(preferredCardId)),
        ]
    for (const match of ordered) {
      const suggestion = collectionDefaults[String(match.id)]
      if (suggestion) return suggestion
    }
    return null
  }

  // Freeze the defaults each item was staged with. Existing snapshots are
  // never rewritten here; only the explicit "Apply to selected pending items"
  // action does that. A later change therefore affects only items staged
  // afterwards (and items the collector chooses to re-apply).
  useEffect(() => {
    setStagedSnapshots(previous => {
      let next = previous
      for (const item of job?.items || []) {
        if (item.resolved) continue
        next = recordItemSnapshot(next, item.id, defaultsForScanItem(scanDefaults, item.captureDefaults))
      }
      return next
    })
  }, [job?.items, scanDefaults])

  // The preview for an unresolved item. It uses the item's staged snapshot,
  // never the live session defaults, so editing a default cannot silently
  // rewrite an item that was already captured. apiDefault is empty here: the
  // list cannot know the catalogue's variant default without fetching each
  // card, and showing ownership beats inventing a variant.
  const previewFor = item => {
    const snapshot = stagedSnapshots[String(item.id)]
    const resolution = resolveScanItemDefaults({
      overrides: itemDecisions[item.id],
      snapshot,
      apiDefault: {},
    })
    return {
      ...resolution,
      suggestion: suggestionFor(item),
      ownedQuantity: ownedQuantityForItem(item, collectionDefaults),
      snapshot,
    }
  }

  const reviewValues = reviewItem ? previewFor(reviewItem).values : {}

  const recordItemProvenance = (itemId, resolution) => {
    setItemProvenance(previous => ({
      ...previous,
      [itemId]: { values: { ...resolution.values }, sources: { ...resolution.sources } },
    }))
  }

  // Adopting a suggestion is an explicit per-field action with source
  // `suggestion`; it is never inherited automatically, and quantity is not a
  // confidence signal.
  const useSuggestion = (item, suggestion) => {
    if (!suggestion) return
    const decisions = {}
    for (const field of ['condition', 'variant', 'printingDetails', 'lang']) {
      if (!Object.hasOwn(suggestion, field)) continue
      const value = suggestion[field]
      decisions[field] = { value: Array.isArray(value) ? [...value] : value, source: 'suggestion' }
    }
    if (!Object.keys(decisions).length) return
    setItemDecisions(previous => ({
      ...previous,
      [item.id]: { ...(previous[item.id] || {}), ...decisions },
    }))
  }

  const changeScanDefault = (field, value) => {
    const next = { ...scanDefaults }
    if (value) next[field] = value
    else delete next[field]
    setScanDefaults(writeScanDefaults(next))
  }

  const effectiveSelected = pruneScanSelection(selectedIds, items)
  const selectedCount = effectiveSelected.size

  // Drag-to-select: press a box and slide over other scans; every scan
  // between the first and the one under the finger takes the first box's new
  // state. A press that never reaches another scan is an ordinary tap.
  const selectDragRef = useRef(null)
  const startSelectDrag = (item, event) => {
    if (item.resolved) return
    const drag = {
      anchorId: item.id,
      selected: !effectiveSelected.has(item.id),
      base: new Set(effectiveSelected),
      moved: false,
    }
    selectDragRef.current = drag
    // The list scrolls inside the review sheet: near its top or bottom edge the
    // drag scrolls it, so a run longer than the screen can still be reached.
    let scroller = event.currentTarget?.parentElement || null
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement
    let lastPoint = null
    const extendTo = (x, y) => {
      const row = document.elementFromPoint(x, y)?.closest?.('[data-scan-item-id]')
      const overId = row ? Number(row.getAttribute('data-scan-item-id')) : null
      if (overId == null || (overId === drag.anchorId && !drag.moved)) return
      drag.moved = true
      setSelectedIds(selectScanRange(drag.base, orderedItems, drag.anchorId, overId, drag.selected))
    }
    const edgeStep = () => {
      if (!scroller || !lastPoint) return 0
      const rect = scroller.getBoundingClientRect()
      if (lastPoint.y > rect.bottom - SELECT_DRAG_EDGE_PX) return SELECT_DRAG_SCROLL_PX
      if (lastPoint.y < rect.top + SELECT_DRAG_EDGE_PX) return -SELECT_DRAG_SCROLL_PX
      return 0
    }
    const scrollTimer = window.setInterval(() => {
      const step = edgeStep()
      if (!step) return
      scroller.scrollBy(0, step)
      extendTo(lastPoint.x, lastPoint.y)
    }, 50)
    const move = moveEvent => {
      lastPoint = { x: moveEvent.clientX, y: moveEvent.clientY }
      extendTo(lastPoint.x, lastPoint.y)
    }
    const end = () => {
      window.clearInterval(scrollTimer)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      if (drag.moved) selectionAnchorRef.current = drag.anchorId
      // The checkbox's own change after a drag must not undo it.
      window.setTimeout(() => { if (selectDragRef.current === drag) selectDragRef.current = null }, 0)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
    event.currentTarget?.releasePointerCapture?.(event.pointerId)
  }

  const toggleSelectItem = (item, { range = false } = {}) => {
    if (selectDragRef.current?.moved) return
    const anchor = selectionAnchorRef.current
    selectionAnchorRef.current = item.id
    if (range && anchor != null && anchor !== item.id) {
      setSelectedIds(previous => selectScanRange(previous, orderedItems, anchor, item.id, !previous.has(item.id)))
      return
    }
    setSelectedIds(previous => toggleScanSelection(previous, item, items))
  }

  const requestBulkApply = () => {
    const patch = {}
    if (bulkCondition) patch.condition = bulkCondition
    if (bulkVariant) patch.variant = bulkVariant
    if (bulkClearPrintingDetails) patch.printingDetails = []
    else if (bulkPrintingDetails.length) patch.printingDetails = bulkPrintingDetails
    if (!Object.keys(patch).length) {
      toast(t('scanner.bulkApplyNoFields'))
      return
    }
    // Freeze the target list now: a poll that resolves an item before the
    // confirmation is accepted must not silently change who is affected.
    const targetIds = [...effectiveSelected]
    setConfirmation({ type: 'bulk', patch, targetIds, count: targetIds.length })
  }

  const describeBulkPatch = patch => [
    patch.condition ? `${t('scanner.bulkFieldCondition')} ${patch.condition}` : null,
    patch.variant ? `${t('scanner.bulkFieldVariant')} ${patch.variant}` : null,
    patch.printingDetails !== undefined
      ? `${t('scanner.bulkFieldPrintingDetails')} ${patch.printingDetails.length ? patch.printingDetails.join(', ') : t('scanner.fieldNone')}`
      : null,
  ].filter(Boolean).join(' · ')

  const applyBulk = (patch, targetIds = []) => {
    const ids = targetIds.filter(id => items.some(item => item.id === id && !item.resolved))
    const result = applyScanBulkValues({
      selectedIds: new Set(ids),
      items,
      decisions: itemDecisions,
      patch,
    })
    setItemDecisions(result.decisions)
    setBulkUndo(result.undo)
    setConfirmation(null)
    if (result.applied) {
      toast.success(t('scanner.bulkApplied').replace('{count}', String(result.applied)))
    }
  }

  const undoBulk = () => {
    setItemDecisions(previous => undoScanBulkValues({ decisions: previous, undo: bulkUndo }))
    setBulkUndo(null)
    toast.success(t('scanner.bulkUndone'))
  }

  // Explicit re-application of the current defaults to chosen pending items.
  // This is the only action that replaces an existing staged snapshot.
  const applyDefaultsToSelected = targetIds => {
    const pending = targetIds.filter(id => items.some(item => item.id === id && !item.resolved))
    setStagedSnapshots(previous => applyDefaultsToStagedItems(previous, pending, scanDefaults))
    setConfirmation(null)
    if (pending.length) {
      toast.success(t('scanner.applyDefaultsApplied').replace('{count}', String(pending.length)))
    }
  }

  // Walk to the next photo still worth looking at, so a batch can be cleared
  // without going back to the list between cards. Anything already resolved or
  // not yet finished is skipped; a `done` item with no matches is *not* skipped
  // — the reviewer needs to reach those too, to retry or dismiss them.
  const openNextReview = fromItemId => {
    const start = items.findIndex(candidate => candidate.id === fromItemId)
    const ordered = [...items.slice(start + 1), ...items.slice(0, Math.max(0, start))]
    const next = ordered.find(candidate =>
      !candidate.resolved && candidate.status === 'done')
    setReview(next ? { itemId: next.id, matchIndex: 0 } : null)
  }

  // Retry triggered from the full-screen no-match surface. Advancing on success
  // (rather than immediately) matches how accepting a match walks on: the item
  // only leaves the walk once the retry has actually been accepted by the server.
  const retryFromReview = item => {
    if (!beginAction()) return
    // A retry is not one of the recorded decisions: the presentation ended
    // without a decision about the card, so it is logged as an abstain before
    // the walk moves on. A later decision on the same item replaces it.
    reviewLog.abstain(jobId, item.id)
    retryMutation.mutateAsync(item)
      .then(() => openNextReview(item.id))
      .catch(() => {})
      .finally(endAction)
  }

  // Reverse image search on the photo behind the full-screen no-match surface.
  const searchReviewPhoto = async item => {
    if (!reviewPhoto.url) return
    reviewLog.search(jobId, item.id, scanPhotoShownView(reviewPhoto.source))
    const url = reviewPhoto.source === SCAN_PHOTO_COLLECTORVISION
      ? (await reviewPhoto.loadFull() || reviewPhoto.fullUrl || reviewPhoto.url)
      : reviewPhoto.url
    searchGoogleByPhoto(url, `photo-${item.position + 1}`)
    toast(t('scanner.searchByPhotoSaved'), { duration: 6000 })
  }

  // The displayed collection variant and the submitted variant share the same
  // catalogue result. NM and quantity one remain express defaults, not scanner
  // predictions.
  // The submitted values come from the item's staged snapshot and its own
  // per-field decisions; bulk-applied fields keep their bulk provenance even
  // after the card is accepted.
  // Add one scan as `card` without the add form: the atomic resolve-and-add
  // with the scan's staged defaults, its own per-field decisions and its list
  // ("move to list"). `variant` and `lang` are the catalogue's defaults for the
  // card. The card and scan are saved first; the photo stays with the scan
  // until it is deleted, so the background upload fetches and attaches it
  // afterwards (best effort, never undoing the add). Throws on failure. Quick
  // add, Add all and Add selected all go through here.
  const scanPhotoSource = item => ({
    id: item.id,
    has_image: item.has_image,
    imageStem: item.imageStem,
  })
  const addScanAs = async (item, card, { catalogueId, variant, lang }) => {
    const reviewGroup = reviewGroupFor(item)
    const photoSource = scanPhotoSource(item)
    const resolution = resolveScanItemAddValues({
      overrides: itemDecisions[item.id],
      snapshot: stagedSnapshots[String(item.id)],
      catalogueVariant: variant,
      lang,
    })
    const result = await resolveAndAddScanJobItem(jobId, item.id, {
      card_id: catalogueId,
      confirmed_card_id: card.tcg_card_id,
      quantity: 1,
      condition: resolution.values.condition ?? DEFAULT_SCAN_CONDITION,
      variant: resolution.values.variant ?? variant,
      printing_details: Array.isArray(resolution.values.printingDetails) ? resolution.values.printingDetails : [],
      lang: resolution.values.lang === undefined ? lang : resolution.values.lang,
      review_group: reviewGroup,
      ...destinationPayload(itemDestinations, item.id),
    })
    noteAdded(result.collection_item, card, 1, item.id)
    recordItemProvenance(item.id, resolution)
    // The card and scan are already saved; the own-photo upload drains in the
    // background so the next add (or the row leaving) never waits for it. The
    // photo is fetched from the item captured before the add.
    queuePhotoUpload({
      created: result.collection_item,
      getPhoto: () => fetchScanPhotoToKeep(jobId, photoSource, { throwOnError: true }),
      itemId: item.id,
    })
    return result
  }

  const quickAdd = async (item, card) => {
    if (quickAddItemId != null || reviewCatalogue.loading || !quickAddVariant || card.id !== reviewMatch?.id) return
    if (!beginAction()) return
    // One tap to file is an explicit decision, measured from the presentation.
    recordDecision(item, REVIEW_DECISION.ADD, card)
    setQuickAddItemId(item.id)
    try {
      const result = await addScanAs(item, card, { catalogueId: reviewCatalogue.id, variant: quickAddVariant, lang: reviewLang })
      showAddUndo([{
        id: item.id,
        name: card.name,
        collectionItemId: result.collection_item?.id,
      }])
      invalidateCardState(queryClient)
      invalidateTcgdexFilterLanguages(queryClient)
      toast.success(`${card.name} ${t('scanner.addedToCollection')}!`)
      const notice = allocationNotice(result.binder_allocation, t, job.binder?.name || null)
      if (notice) toast(notice, { duration: 6000 })
      invalidate()
      // Same walk-on as accepting a match from the form: the server has
      // already added the card and resolved the item, so advancing here cannot
      // duplicate anything.
      const remaining = items.filter(candidate => candidate.id !== item.id && !candidate.resolved)
      if (remaining.length === 0) finishReview()
      else openNextReview(item.id)
    } catch (error) {
      // Stay on this comparison: nothing was added, so advancing would skip a
      // card the reviewer still has to deal with.
      toast.error(apiErrorDetail(error, t('scanner.actionFailed')))
    } finally {
      setQuickAddItemId(null)
      endAction()
    }
  }

  // Add several scans in a row, each as its first candidate: Auto-approved's
  // "Add all" (one tap; the group is the scans both recognisers agree on) and
  // "Add selected" (also one tap). Each is the same atomic resolve-and-add a
  // quick add makes, with the scan's staged defaults, its own decisions and its
  // list. Added one at a time, in order; a failure stops the run and says how
  // far it got. The catalogue entry each add needs is fetched a few cards
  // ahead, so the adds follow each other instead of each waiting for metadata.
  const addItems = async (targets, { showAllocationNotices = false } = {}) => {
    if (addingRef.current) return
    const list = targets.filter(isAddableScanItem)
    if (!list.length) return
    if (!beginAction()) return
    addingRef.current = true
    setAdding({ done: 0, count: list.length })
    let added = 0
    let failure = null
    const addedEntries = []
    const notices = []
    const prepared = prefetchInOrder(list, async item => {
      const card = item.matches[0]
      const lang = normalizeTcgdexLanguage(card.lang || card._lang || item.recognized?.language)
      // The finish default comes from the catalogue, never the scanner's
      // match (same lookup as useScanCatalogue).
      const catalogueId = getScanCatalogueId(String(card.id), lang)
      const catalogue = await getCard(catalogueId)
        .then(({ data }) => (data?.id === catalogueId && normalizeTcgdexLanguage(data.lang, '') === lang
          ? getScanCatalogueEvidence(data, lang)
          : null))
        .catch(() => null)
      return { card, lang, catalogueId, catalogue }
    }, ADD_PREFETCH_AHEAD)
    try {
      for (const [index, item] of list.entries()) {
        try {
          const { card, lang, catalogueId, catalogue } = await prepared[index]
          const result = await addScanAs(item, card, { catalogueId, variant: getDefaultVariant(catalogue), lang })
          if (showAllocationNotices) {
            const notice = allocationNotice(result?.binder_allocation, t, job.binder?.name || null)
            if (notice && !notices.includes(notice)) notices.push(notice)
          }
          recordDecision(item, REVIEW_DECISION.ADD, card)
          addedEntries.push({
            id: item.id,
            name: card.name,
            collectionItemId: result.collection_item?.id,
          })
          added += 1
          setAdding({ done: added, count: list.length })
        } catch (error) {
          failure = apiErrorDetail(error, t('scanner.actionFailed'))
          break
        }
      }
    } finally {
      addingRef.current = false
      setAdding(null)
      endAction()
    }
    setConfirmation(null)
    if (added) {
      showAddUndo(addedEntries)
      invalidateCardState(queryClient)
      invalidateTcgdexFilterLanguages(queryClient)
      toast.success(t('scanner.addedCount').replace('{count}', String(added)))
    }
    if (failure) toast.error(t('scanner.addStopped').replace('{count}', String(added)).replace('{error}', failure))
    for (const notice of notices) toast(notice, { duration: 6000 })
    invalidate()
    const addedIds = new Set(list.slice(0, added).map(item => item.id))
    setSelectedIds(previous => new Set([...previous].filter(id => !addedIds.has(id))))
    const remaining = items.filter(candidate => !candidate.resolved && !addedIds.has(candidate.id))
    if (!failure && remaining.length === 0) finishReview()
  }

  // Shared add-form path (desktop add modal and the phone compare sheet):
  // merges the item's decided fields over the submitted form values, sends
  // the scan's review group and destination, and returns the created card.
  const addCardFromForm = async (item, match, payload) => {
    if (!beginAction()) throw new Error('Another action is still running.')
    try {
      const decided = itemDecisions[item.id] || {}
      const merged = { ...payload }
      const sources = {}
      const fields = [
        ['condition', 'condition'],
        ['variant', 'variant'],
        ['printingDetails', 'printing_details'],
        ['lang', 'lang'],
      ]
      for (const [field, key] of fields) {
        if (field === 'lang' && decided.lang) merged.lang = decided.lang.value
        if (decided[field] && JSON.stringify(merged[key]) === JSON.stringify(decided[field].value)) {
          sources[field] = decided[field].source
        } else {
          sources[field] = 'individual'
        }
      }
      addPayloadRef.current = { payload: merged, sources }
      const reviewGroup = reviewGroupFor(item)
      const result = await resolveAndAddScanJobItem(
        job.id,
        item.id,
        {
          ...merged,
          confirmed_card_id: match.tcg_card_id,
          review_group: reviewGroup,
          ...destinationPayload(itemDestinations, item.id),
        },
      )
      noteAdded(result.collection_item, match, merged.quantity, item.id)
      allocationRef.current = result.binder_allocation || null
      return result.collection_item
    } finally {
      endAction()
    }
  }

  // What happens after any add-form add: undo entry, decision + provenance,
  // allocation notice, invalidation, and whether the batch is now finished.
  const finishFormAdd = (item, match, created, { fromReview = false, binderName = null, queuePhoto = false } = {}) => {
    const finishedItemId = item?.id
    if (queuePhoto) {
      queuePhotoUpload({
        created,
        getPhoto: () => fetchScanPhotoToKeep(jobId, scanPhotoSource(item), { throwOnError: true }),
        itemId: item.id,
      })
    }
    showAddUndo([{
      id: finishedItemId,
      name: match?.name || itemDisplayName(item),
      collectionItemId: created?.id,
    }])
    recordDecision(item, REVIEW_DECISION.ADD, match)
    const submitted = addPayloadRef.current
    if (submitted) {
      recordItemProvenance(finishedItemId, {
        values: {
          condition: submitted.payload.condition,
          variant: submitted.payload.variant,
          printingDetails: submitted.payload.printing_details || [],
          lang: submitted.payload.lang,
        },
        sources: submitted.sources,
      })
    }
    addPayloadRef.current = null
    const remaining = items.filter(
      candidate => candidate.id !== finishedItemId && !candidate.resolved,
    )
    const notice = allocationNotice(
      allocationRef.current,
      t,
      binderName || job.binder?.name || null,
    )
    allocationRef.current = null
    if (notice) toast(notice, { duration: 6000 })
    setAddSelection(null)
    invalidate()
    if (remaining.length === 0) finishReview()
    else if (fromReview) openNextReview(finishedItemId)
  }

  const addFromPhoneCompare = async (item, match, payload) => {
    try {
      const created = await addCardFromForm(item, match, payload)
      toast.success(`${match.name} ${t('scanner.addedToCollection')}!`)
      finishFormAdd(item, match, created, { fromReview: false, binderName: job.binder?.name || null, queuePhoto: true })
      openNextReview(item.id)
      return true
    } catch (error) {
      toast.error(apiErrorDetail(error, t('scanner.actionFailed')))
      return false
    }
  }

  const moveSelected = () => {
    const ids = [...effectiveSelected]
    if (!ids.length) return
    setItemDestinations(previous => applyScanDestinations(previous, ids, bulkDestination))
    toast.success(t('scanner.moved').replace('{count}', String(ids.length)))
  }

  const destinationLabelFor = item => {
    if (!Object.hasOwn(itemDestinations, item.id)) return ''
    const id = itemDestinations[item.id]
    if (id == null) return t('scanner.fileIntoNone')
    const list = fileableLists.find(binder => binder.id === id)
    return t('scanner.fileInto').replace('{name}', list?.name || `#${id}`)
  }

  // The dialog has created a custom card for this photo and added it to the
  // collection. Remember the item so neither surface offers the same action
  // again, then walk on when it came from the full-screen no-match surface —
  // the same continuation a successful retry gets.
  const customCardCreated = item => {
    recordDecision(item, REVIEW_DECISION.CUSTOM)
    setManuallyAdded(current => {
      const next = new Set(current)
      next.add(item.id)
      return next
    })
    setCustomCardItem(null)
    invalidateCardState(queryClient)
    invalidateTcgdexFilterLanguages(queryClient)
    invalidate()
    const remaining = items.filter(candidate => candidate.id !== item.id && !candidate.resolved)
    if (remaining.length === 0) finishReview()
    else if (review?.itemId === item.id) openNextReview(item.id)
  }

  // Download the current job's review log. Local only: a Blob the browser
  // saves, never a request.
  const exportReviewLog = () => {
    const json = downloadReviewLog(jobId)
    if (json) toast.success(t('scanner.reviewLogDownloaded'))
  }

  if (isLoading) {
    return <div className="flex justify-center py-16"><Loader2 size={28} className="animate-spin text-brand-red" /></div>
  }
  if (isError || !job) {
    return (
      <div role="alert" className="rounded-xl border border-brand-red/20 bg-brand-red/10 p-4 text-center text-sm text-brand-red">
        {t('scanner.jobLoadFailed')}
      </div>
    )
  }

  const autoAddSummaryText = formatScanAddSummary(
    scanAddSummary({
      items: groups.autoApproved,
      itemDecisions,
      stagedSnapshots,
      itemDestinations,
      jobBinder: job.binder || null,
    }),
    {
      t,
      destinationName: id => {
        if (job.binder?.id === id) return job.binder.name
        return fileableLists.find(list => list.id === id)?.name || `#${id}`
      },
    },
  )

  // One scan in the list; the Already own group and the rest share it.
  const renderScanItem = item => {
    const preview = previewFor(item)
    const reopenItem = item.resolved && item.can_reopen ? () => reopenSingle(item) : null
    const provenance = item.resolved
      ? scanFieldProvenance(itemProvenance[item.id] || {})
      : scanFieldProvenance(preview)
    const suggestionSummary = scanDefaultSummary(preview.suggestion || {})
    const suggestionDiffers = !item.resolved
      && scanSuggestionDiffers(preview.suggestion, preview.values)
    return (
      <ScanItemPanel
        key={item.id}
        jobId={job.id}
        item={item}
        onAdd={(scanItem, match) => {
          if (actionBusyRef.current) return
          setAddSelection({
            item: scanItem,
            match,
            photoSource: scanPhotoSource(scanItem),
            binderName: job.binder?.name || null,
          })
        }}
        onRetry={retryItem}
        onDismiss={dismiss}
        onReview={(scanItem, matchIndex) => setReview({ itemId: scanItem.id, matchIndex })}
        onCustomCard={scanItem => { if (!actionBusyRef.current) setCustomCardItem(scanItem) }}
        onFindCard={scanItem => { if (!actionBusyRef.current) setFindCardItem(scanItem) }}
        customCardHandled={manuallyAdded.has(item.id)}
        onModalChange={setItemModalOpen}
        retryNow={retryNow}
        selectMode={selectMode}
        selected={effectiveSelected.has(item.id)}
        onToggleSelect={toggleSelectItem}
        provenance={provenance}
        ownedQuantity={preview.ownedQuantity}
        onHoldBackExtra={ownedExtras.has(item.id) ? () => holdBackOwnedExtra(item.id) : null}
        suggestion={preview.suggestion}
        suggestionSummary={suggestionSummary}
        suggestionDiffers={suggestionDiffers}
        onUseSuggestion={useSuggestion}
        destinationLabel={destinationLabelFor(item)}
        onSelectDragStart={startSelectDrag}
        onReopen={reopenItem}
        reopening={actionBusy}
        busy={actionBusy}
        t={t}
      />
    )
  }

  const fullScreenReviewOpen = Boolean(reviewItem && !addSelection && (reviewMatch || (!reviewMatch && reviewItem.status === 'done' && !reviewItem.resolved)))
  const undoBarNode = undoAction ? (
    <ScanUndoBar
      phone={!isDesktop}
      action={undoAction}
      progress={undoProgress}
      busy={actionBusy}
      debugMode={debugMode}
      onUndo={() => { void undoLastAction() }}
      onClose={() => { if (!actionBusyRef.current) setUndoAction(null) }}
      onReason={value => { void setUndoDismissReason(value) }}
    />
  ) : null

  const formOverlays = (
    <>
      {addSelection && (
        <ScanAddModal
          busy={actionBusy}
          match={addSelection.match}
          initialValues={previewFor(addSelection.item).values}
          defaultLang={addSelection.item.recognized?.language || addSelection.match.lang || 'en'}
          getPhoto={() => fetchScanPhotoToKeep(job.id, addSelection.photoSource, { throwOnError: true })}
          addCard={payload => addCardFromForm(addSelection.item, addSelection.match, payload)}
          deferPhotoAttach={options => queuePhotoUpload({ ...options, itemId: addSelection.item.id })}
          binderName={addSelection.binderName || job.binder?.name || null}
          // Cancelling returns to the comparison for the same photo rather
          // than skipping it: backing out of the add form is not a decision
          // about the card, and silently advancing would strand the user.
          onClose={() => setAddSelection(null)}
          onAdded={created => {
            finishFormAdd(addSelection.item, addSelection.match, created, {
              fromReview: addSelection.fromReview,
              binderName: addSelection.binderName || job.binder?.name || null,
            })
          }}
        />
      )}

      {customCardItem && (
        <ScanCustomCardModal
          jobId={jobId}
          item={customCardItem}
          reviewGroup={reviewGroupFor(customCardItem)}
          onClose={() => setCustomCardItem(null)}
          onCreated={() => customCardCreated(customCardItem)}
          beginAction={beginAction}
          endAction={endAction}
          blocked={actionBusy}
        />
      )}

      {findCardItem && (
        <FindCardDialog
          jobId={job.id}
          item={findCardItem}
          t={t}
          onClose={() => setFindCardItem(null)}
          onPicked={(updatedItem, match) => {
            setFindCardItem(null)
            setReview(null)
            invalidate()
            // Straight on to the ordinary add, with the picked card.
            setAddSelection({
              item: updatedItem,
              match,
              photoSource: scanPhotoSource(updatedItem),
              binderName: job.binder?.name || null,
            })
          }}
        />
      )}

      <ConfirmDialog
        isOpen={Boolean(confirmation)}
        onClose={() => setConfirmation(null)}
        onConfirm={confirmDestructiveAction}
        title={
          confirmation?.type === 'bulk' ? t('scanner.bulkApplyConfirmTitle')
            : confirmation?.type === 'applyDefaults' ? t('scanner.applyDefaultsConfirmTitle')
              : t('scanner.discardJob')
        }
        message={
          confirmation?.type === 'bulk'
            ? t('scanner.bulkApplyConfirmMessage')
              .replace('{count}', String(confirmation.count))
              .replace('{changes}', describeBulkPatch(confirmation.patch))
            : confirmation?.type === 'applyDefaults'
              ? t('scanner.applyDefaultsConfirmMessage')
                .replace('{count}', String(confirmation.count))
                .replace('{values}', [
                  scanDefaults.condition ? `${t('scanner.bulkFieldCondition')} ${scanDefaults.condition}` : null,
                  scanDefaults.variant ? `${t('scanner.bulkFieldVariant')} ${scanDefaults.variant}` : null,
                ].filter(Boolean).join(' · ') || t('scanner.scanDefaultsUnset'))
              : isDesktop ? t('scanner.discardJobConfirm') : [
                t('scanner.discardJobConfirm'),
                ...[
                  ['scanner.phoneDiscardAdded', '{added}', items.filter(item => (item.reviewOutcome?.result || (item.confirmedCardId ? 'added' : null)) === 'added').length],
                  ['scanner.phoneDiscardPending', '{pending}', items.filter(item => !item.resolved).length],
                ].filter(([, , count]) => count > 0).map(([key, token, count]) => t(key).replace(token, String(count))),
              ].join('\n')
        }
        confirmLabel={
          confirmation?.type === 'bulk' ? t('scanner.bulkApply').replace('{count}', String(confirmation.count))
            : confirmation?.type === 'applyDefaults'
              ? t('scanner.applyDefaultsSelected').replace('{count}', String(confirmation.count))
              : t('scanner.discardJob')
        }
        cancelLabel={t('common.cancel')}
        isPending={deleteMutation.isPending || resolveMutation.isPending || skippingOwned || Boolean(adding) || actionBusy}
        destructive={!['bulk', 'applyDefaults'].includes(confirmation?.type)}
      />
    </>
  )

  const destinationPath = job.binder?.id == null
    ? '/collection'
    : job.binder.binder_type === 'physical_deck'
      ? `/decks/${job.binder.id}`
      : `/binders/${job.binder.id}`
  const destinationLinkLabel = job.binder?.id == null
    ? t('scanner.summaryOpenCollection')
    : t('scanner.summaryOpenDestination').replace('{name}', job.binder.name)
  const phoneFinished = Boolean(
    job?.reviewed_at || (items.length > 0 && items.every(item => item.resolved)),
  )
  const setAsideCueFor = item => {
    const entry = groups.setAside.find(candidate => candidate.item.id === item.id)
    if (!entry) return ''
    return setAsideCueText(
      entry.reasons,
      setAsideFormat,
      text => t('liveScan.setAsideReasonValue').replace('{amount}', text),
      level => t(duplicateReasonKey(level)),
    )
  }
  const phoneReviewPreview = reviewItem ? previewFor(reviewItem) : null

  if (!isDesktop) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <ScanPhoneReview
          t={t}
          job={job}
          items={items}
          groups={groups}
          orderedItems={orderedItems}
          summaryVisible={summaryVisible}
          finished={phoneFinished}
          expiryText={expiryLabel(job, t)}
          destinationPath={destinationPath}
          destinationLabel={destinationLinkLabel}
          actionBusy={actionBusy}
          adding={adding}
          grouping={grouping}
          onRetryGrouping={retryGrouping}
          photoUploads={photoUploads}
          onRetryPhotoUploads={() => uploadQueueRef.current.retryFailed()}
          deletePending={deleteMutation.isPending}
          photoUploadsBlocking={photoUploadsBlocking}
          studyEnabled={studyEnabled}
          onExportLog={exportReviewLog}
          onDiscard={discardJob}
          onBack={() => navigate('/scans')}
          onOpenSummary={() => setShowSummary(true)}
          onCloseSummary={() => setShowSummary(false)}
          undoBar={reviewItem && !addSelection && !findCardItem ? null : undoBarNode}
          selectMode={selectMode}
          onToggleSelectMode={() => setSelectMode(current => !current)}
          selectedIds={effectiveSelected}
          selectedCount={selectedCount}
          onToggleSelectItem={toggleSelectItem}
          onSelectDragStart={startSelectDrag}
          selectOptionsForSelect={setOptionsForSelect}
          onSelectAll={() => setSelectedIds(selectAllScanItems(items))}
          onSelectNone={() => setSelectedIds(selectNoScanItems())}
          onSelectUnresolved={() => setSelectedIds(selectUnresolvedScanItems(items, itemDecisions))}
          onSelectAutoApproved={() => setSelectedIds(new Set(groups.autoApproved.map(item => item.id)))}
          onSelectSet={key => setSelectedIds(selectScanItemsBySet(items, key))}
          bulkUndo={bulkUndo}
          onUndoBulk={undoBulk}
          bulkCondition={bulkCondition}
          onBulkConditionChange={setBulkCondition}
          bulkVariant={bulkVariant}
          onBulkVariantChange={setBulkVariant}
          bulkPrintingDetails={bulkPrintingDetails}
          onBulkPrintingDetailsChange={setBulkPrintingDetails}
          bulkClearPrintingDetails={bulkClearPrintingDetails}
          onBulkClearPrintingDetailsChange={setBulkClearPrintingDetails}
          bulkDestination={bulkDestination}
          onBulkDestinationChange={setBulkDestination}
          onRequestBulkApply={requestBulkApply}
          onMoveSelected={moveSelected}
          scanDefaults={scanDefaults}
          onChangeScanDefault={changeScanDefault}
          onRequestApplyDefaults={() => setConfirmation({
            type: 'applyDefaults',
            targetIds: [...effectiveSelected],
            count: selectedCount,
          })}
          autoAddSummaryText={autoAddSummaryText}
          onAddAll={() => { void addItems(groups.autoApproved) }}
          fileableLists={fileableLists}
          addableSelectedCount={orderedItems.filter(item => effectiveSelected.has(item.id) && isAddableScanItem(item)).length}
          onAddSelected={() => {
            const targets = orderedItems.filter(item => effectiveSelected.has(item.id) && isAddableScanItem(item))
            void addItems(targets)
          }}
          previewFor={previewFor}
          destinationLabelFor={destinationLabelFor}
          setAsideCueFor={setAsideCueFor}
          includeOwned={includeOwned}
          onIncludeOwnedChange={setIncludeOwned}
          ownedExtras={ownedExtras}
          onAllowExtra={item => setOwnedExtras(previous => new Set([...previous, item.id]))}
          onHoldBackExtra={item => holdBackOwnedExtra(item.id)}
          onNotThisOne={item => setAutoExcluded(previous => new Set([...previous, item.id]))}
          onRowAdd={item => { void addItems([item], { showAllocationNotices: true }) }}
          onDismiss={item => dismiss(item)}
          onReview={(item, matchIndex) => setReview({ itemId: item.id, matchIndex })}
          onRetry={retryItem}
          onCustomCard={item => { if (!actionBusyRef.current) setCustomCardItem(item) }}
          onFindCard={item => { if (!actionBusyRef.current) setFindCardItem(item) }}
          findCardItem={findCardItem}
          customCardHandled={item => manuallyAdded.has(item.id)}
          retryNow={retryNow}
          onReopen={reopenSingle}
          jobId={jobId}
          onPhotosAdded={invalidate}
          onSkipOwned={() => { void skipOwned(groups.owned.map(entry => entry.item)) }}
          skippingOwned={skippingOwned}
          onSkipNoSuggestions={() => {
            void skipNoSuggestions(groups.failed.filter(item => !(item.matches?.length)))
          }}
          skippingNoSuggestions={skippingNoSuggestions}
          onPhoneOverlayChange={setPhoneOverlayOpen}
        />
        {reviewItem && reviewMatch && !addSelection && !findCardItem && phoneReviewPreview && (
          <ScanPhoneCompareSheet
            key={reviewItem.id}
            t={t}
            jobId={jobId}
            jobTotal={job.total ?? items.length}
            item={reviewItem}
            match={reviewMatch}
            matches={reviewMatches}
            matchIndex={review?.matchIndex ?? 0}
            onIndex={matchIndex => setReview(current => (current ? { ...current, matchIndex } : current))}
            photo={reviewPhoto}
            preview={phoneReviewPreview}
            groupKey={groups.itemGroups.get(reviewItem.id) || null}
            ownedQuantity={phoneReviewPreview.ownedQuantity}
            extraAllowed={ownedExtras.has(reviewItem.id)}
            onAllowExtra={item => setOwnedExtras(previous => new Set([...previous, item.id]))}
            onHoldBack={item => {
              holdBackOwnedExtra(item.id)
              setReview(null)
            }}
            suggestion={phoneReviewPreview.suggestion}
            suggestionSummary={scanDefaultSummary(phoneReviewPreview.suggestion || {})}
            suggestionDiffers={scanSuggestionDiffers(phoneReviewPreview.suggestion, phoneReviewPreview.values)}
            onUseSuggestion={useSuggestion}
            destinationValue={Object.hasOwn(itemDestinations, reviewItem.id)
              ? (itemDestinations[reviewItem.id] == null
                ? DESTINATION_NONE
                : String(itemDestinations[reviewItem.id]))
              : DESTINATION_JOB}
            destinationJobLabel={job.binder?.name || null}
            onDestinationChange={value => setItemDestinations(previous => applyScanDestinations(previous, [reviewItem.id], value))}
            fileableLists={fileableLists}
            onClose={() => { if (quickAddItemId == null) setReview(null) }}
            onAdd={(payload, { match } = {}) => addFromPhoneCompare(reviewItem, match || reviewMatch, payload)}
            onDismiss={item => {
              if (actionBusyRef.current) return
              dismiss(item)
              openNextReview(item.id)
            }}
            onFindCard={item => { if (!actionBusyRef.current) setFindCardItem(item) }}
            busy={actionBusy}
            undoBar={undoBarNode}
          />
        )}
        {reviewItem && !reviewMatch && !addSelection && !findCardItem && (
          <ScanPhoneFixSheet
            key={`no-match-${reviewItem.id}`}
            t={t}
            label={t('scanner.compareCandidate')}
            dismissLabel={t('scanner.phoneDontAdd')}
            jobId={jobId}
            item={reviewItem}
            jobTotal={job.total ?? items.length}
            onClose={() => { if (quickAddItemId == null) setReview(null) }}
            onRetry={retryItem}
            onDismiss={item => {
              if (actionBusyRef.current) return
              dismiss(item)
              openNextReview(item.id)
            }}
            onCustomCard={item => { if (!actionBusyRef.current) setCustomCardItem(item) }}
            onFindCard={item => { if (!actionBusyRef.current) setFindCardItem(item) }}
            customCardHandled={manuallyAdded.has(reviewItem.id)}
            busy={actionBusy}
            retryNow={retryNow}
            undoBar={undoBarNode}
          />
        )}
        {formOverlays}
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <button type="button" onClick={() => navigate('/scans')}
          className="btn-ghost px-3 py-1.5 text-sm">
          <ArrowLeft size={16} /> {t('scanner.backToScans')}
        </button>
        <div className="flex items-center gap-2">
          <ScanMissedCardAction
            jobId={jobId}
            busy={actionBusy || photoUploadsBlocking}
            onUploaded={invalidate}
            className="btn-secondary flex items-center gap-1.5 px-3 py-1.5 text-sm disabled:opacity-50"
          />
          <button type="button" onClick={() => setShowSummary(previous => !summaryVisible)}
            className="btn-ghost px-3 py-1.5 text-sm"
            aria-pressed={summaryVisible}>
            {summaryVisible ? t('scanner.summaryHide') : t('scanner.summaryShow')}
          </button>
          {studyEnabled && (
            <button type="button" onClick={exportReviewLog}
              className="btn-ghost px-3 py-1.5 text-sm"
              aria-label={t('scanner.downloadReviewLog')} title={t('scanner.downloadReviewLog')}>
              <Download size={16} />
              <span className="hidden sm:inline">{t('scanner.downloadReviewLog')}</span>
            </button>
          )}
          <button type="button" onClick={discardJob} disabled={deleteMutation.isPending || photoUploadsBlocking || actionBusy}
            className="btn-ghost h-9 w-9 border-brand-red/30 p-0 text-brand-red hover:bg-brand-red/10 disabled:cursor-default disabled:opacity-60"
            aria-label={t('scanner.discardJob')}
            title={photoUploadsBlocking ? t('scanner.discardBlockedPendingPhotos') : t('scanner.discardJob')}>
            <Trash2 size={17} />
          </button>
        </div>
      </div>

      <div className="rounded-2xl border border-border bg-bg-surface p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="font-bold text-text-primary">{job.processed}/{job.total} {t('scanner.processed')}</p>
            {job.binder && <DestinationChip binder={job.binder} t={t} />}
            <p className="mt-1 text-xs text-text-muted">{expiryLabel(job, t)}</p>
          </div>
          {Number(job.retrying || 0) > 0 && Number(job.active || 0) === Number(job.retrying || 0) ? (
            <span className="flex items-center gap-1.5 text-xs text-text-muted">
              <Clock3 size={13} /> {formatRetryCountdown(job.next_retry_at, t, retryNow, job.retry_reason)}
            </span>
          ) : isScanJobActive(job) && (
            <span className="flex items-center gap-1.5 text-xs text-text-muted">
              <Loader2 size={13} className="animate-spin" /> {t('scanner.processing')}
            </span>
          )}
        </div>
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-white/5">
          <div className="h-full rounded-full bg-brand-red transition-all"
            style={{ width: `${job.total ? Math.round((job.processed / job.total) * 100) : 0}%` }} />
        </div>
        <p className="mt-2 text-xs text-text-muted">
          {job.pending + job.processing + job.retrying} {t('scanner.remaining')}
          {job.failed > 0 && ` · ${job.failed} ${t('scanner.failed')}`}
        </p>

        {/* Job defaults. Each item keeps the snapshot it was staged with, so
            changing a default affects subsequent captures; the explicit
            button below re-applies the current defaults to chosen pending
            items and states the count. */}
        <div className="mt-4 border-t border-white/10 pt-3">
          <div className="flex flex-wrap items-end gap-3">
            <label className="block">
              <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
                {t('scanner.scanDefaultsCondition')}
              </span>
              <select
                value={scanDefaults.condition || ''}
                onChange={event => changeScanDefault('condition', event.target.value)}
                className="select min-w-28"
              >
                <option value="">{t('scanner.scanDefaultsUnset')}</option>
                {SCAN_CONDITIONS.map(condition => (
                  <option key={condition} value={condition}>{condition}</option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
                {t('scanner.scanDefaultsVariant')}
              </span>
              <select
                value={scanDefaults.variant || ''}
                onChange={event => changeScanDefault('variant', event.target.value)}
                className="select min-w-36"
              >
                <option value="">{t('scanner.scanDefaultsUnset')}</option>
                {CARD_VARIANTS.map(variant => (
                  <option key={variant} value={variant}>{variant}</option>
                ))}
              </select>
            </label>
            <p className="max-w-sm pb-1 text-xs leading-relaxed text-text-muted">
              {t('scanner.scanDefaultsApplyNote')}
            </p>
            <button
              type="button"
              onClick={() => setConfirmation({
                type: 'applyDefaults',
                targetIds: [...effectiveSelected],
                count: selectedCount,
              })}
              disabled={selectedCount === 0}
              className="btn-secondary justify-center disabled:cursor-default disabled:opacity-60"
            >
              {t('scanner.applyDefaultsSelected').replace('{count}', String(selectedCount))}
            </button>
          </div>
        </div>
      </div>

      {/* Select mode. Off by default so ordinary tapping a row or a candidate
          works exactly as before; on, every pending item gains a checkbox and
          the bulk controls below appear. */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => setSelectMode(current => !current)}
          aria-pressed={selectMode}
          className={`flex items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition-colors ${
            selectMode
              ? 'border-brand-red/50 bg-brand-red/15 text-brand-red'
              : 'border-border bg-bg-surface text-text-secondary hover:border-brand-red/40'
          }`}
        >
          <Check size={14} /> {selectMode ? t('scanner.selectModeOn') : t('scanner.selectMode')}
        </button>
        {selectMode && (
          <>
            <button type="button" onClick={() => setSelectedIds(selectAllScanItems(items))}
              className="btn-ghost px-2 py-1 text-xs">
              {t('scanner.selectAll')}
            </button>
            <button type="button" onClick={() => setSelectedIds(selectNoScanItems())}
              className="btn-ghost px-2 py-1 text-xs">
              {t('scanner.selectNone')}
            </button>
            <button type="button" onClick={() => setSelectedIds(selectUnresolvedScanItems(items, itemDecisions))}
              className="btn-ghost px-2 py-1 text-xs">
              {t('scanner.selectUnresolvedOnly')}
            </button>
            {groups.autoApproved.length > 0 && (
              <button type="button" onClick={() => setSelectedIds(new Set(groups.autoApproved.map(item => item.id)))}
                className="btn-ghost px-2 py-1 text-xs">
                {t('scanner.selectAutoApproved')}
              </button>
            )}
            {setOptionsForSelect.length > 1 && (
              <select
                value=""
                onChange={event => { if (event.target.value) setSelectedIds(selectScanItemsBySet(items, event.target.value)) }}
                className="select h-7 py-0 text-xs"
                aria-label={t('scanner.selectSet')}
              >
                <option value="">{t('scanner.selectSet')}</option>
                {setOptionsForSelect.map(option => (
                  <option key={option.key} value={option.key}>{option.label} ({option.count})</option>
                ))}
              </select>
            )}
            <span className="text-xs text-text-muted" title={t('scanner.selectRangeHint')}>
              {t('scanner.selectedCount').replace('{count}', String(selectedCount))}
            </span>
          </>
        )}
        {bulkUndo && (
          <button type="button" onClick={undoBulk}
            className="btn-ghost ml-auto px-2 py-1 text-xs">
            {t('scanner.bulkUndo')}
          </button>
        )}
      </div>

      {selectMode && selectedCount > 0 && (
        <div className="space-y-3 rounded-2xl border border-border bg-bg-surface p-3">
          <p className="text-xs font-semibold text-text-primary">
            {t('scanner.bulkApplyTitle')}
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block">
              <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
                {t('scanner.scanDefaultsCondition')}
              </span>
              <select value={bulkCondition} onChange={event => setBulkCondition(event.target.value)}
                className="select w-full">
                <option value="">{t('scanner.bulkNoChange')}</option>
                {SCAN_CONDITIONS.map(condition => (
                  <option key={condition} value={condition}>{condition}</option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
                {t('scanner.scanDefaultsVariant')}
              </span>
              <select value={bulkVariant} onChange={event => setBulkVariant(event.target.value)}
                className="select w-full">
                <option value="">{t('scanner.bulkNoChange')}</option>
                {CARD_VARIANTS.map(variant => (
                  <option key={variant} value={variant}>{variant}</option>
                ))}
              </select>
            </label>
          </div>
          <div>
            <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
              {t('printingDetails.label')}
            </span>
            <PrintingDetailSelector value={bulkPrintingDetails} onChange={setBulkPrintingDetails} />
            <label className="mt-2 flex cursor-pointer items-center gap-2 text-xs text-text-secondary">
              <input
                type="checkbox"
                checked={bulkClearPrintingDetails}
                onChange={event => setBulkClearPrintingDetails(event.target.checked)}
                className="h-4 w-4 cursor-pointer accent-brand-red"
              />
              {t('scanner.bulkClearPrintingDetails')}
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={requestBulkApply} className="btn-primary justify-center">
              {t('scanner.bulkApply').replace('{count}', String(selectedCount))}
            </button>
            <p className="text-xs text-text-muted">{t('scanner.bulkApplyHint')}</p>
          </div>
          {/* Where the selected cards are filed, then adding them. */}
          <div className="flex flex-wrap items-end gap-2 border-t border-white/10 pt-3">
            <label className="block">
              <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.16em] text-text-muted">
                {t('scanner.moveToList')}
              </span>
              <select value={bulkDestination} onChange={event => setBulkDestination(event.target.value)} className="select min-w-44">
                <option value={DESTINATION_JOB}>{t('scanner.moveToListJob')}</option>
                <option value={DESTINATION_NONE}>{t('scanner.moveToListNone')}</option>
                {fileableLists.map(binder => <option key={binder.id} value={String(binder.id)}>{binder.name}</option>)}
              </select>
            </label>
            <button type="button" onClick={moveSelected} className="btn-secondary justify-center">
              {t('scanner.moveApply').replace('{count}', String(selectedCount))}
            </button>
            <button
              type="button"
              disabled={Boolean(adding) || actionBusy || !orderedItems.some(item => effectiveSelected.has(item.id) && isAddableScanItem(item))}
              onClick={() => {
                const targets = orderedItems.filter(item => effectiveSelected.has(item.id) && isAddableScanItem(item))
                void addItems(targets)
              }}
              className="btn-primary justify-center disabled:cursor-default disabled:opacity-60"
            >
              <Plus size={14} aria-hidden /> {t('scanner.bulkAddSelected').replace('{count}', String(
                orderedItems.filter(item => effectiveSelected.has(item.id) && isAddableScanItem(item)).length,
              ))}
            </button>
          </div>
        </div>
      )}

      {adding ? (
        <p role="status" className="flex items-center gap-2 text-sm text-text-secondary">
          <Loader2 size={14} className="animate-spin" aria-hidden />
          {t('scanner.addingProgress').replace('{done}', String(adding.done)).replace('{count}', String(adding.count))}
        </p>
      ) : null}

      {photoUploads.pending > 0 ? (
        <p role="status" className="flex items-center gap-2 text-sm text-text-secondary">
          <Loader2 size={14} className="animate-spin" aria-hidden />
          {t('scanner.photoUploadsPending').replace('{count}', String(photoUploads.pending))}
        </p>
      ) : null}

      {photoUploads.failed > 0 ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-brand-red/20 bg-brand-red/10 px-3 py-2 text-sm text-brand-red">
          <span>{t('scanner.photoUploadsFailed').replace('{count}', String(photoUploads.failed))}</span>
          <button type="button" onClick={() => uploadQueueRef.current.retryFailed()}
            className="btn-ghost px-2 py-1 text-xs">
            <RefreshCw size={12} aria-hidden /> {t('common.retry')}
          </button>
        </div>
      ) : null}

      {grouping.failed ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-brand-red/20 bg-brand-red/10 px-3 py-2 text-sm text-brand-red">
          <span>{t('scanner.groupingChecksFailed')}</span>
          <button type="button" onClick={retryGrouping} className="btn-ghost px-2 py-1 text-xs">
            <RefreshCw size={12} aria-hidden /> {t('common.retry')}
          </button>
        </div>
      ) : null}

      {summaryVisible && (
        <ScanSummary
          items={items}
          t={t}
          reviewedAt={job?.reviewed_at || null}
          destination={job.binder || null}
          onReopen={reopenSingle}
          reopening={actionBusy}
        />
      )}

      {groups.owned.length > 0 || includeOwned ? (
        <div className="flex min-h-11 items-center justify-between gap-3 rounded-xl border border-border bg-bg-surface px-3 py-2 text-xs text-text-secondary">
          <span className="min-w-0">
            <span className="block font-semibold text-text-primary">{t('scanner.includeOwnedToggle')}</span>
            <span className="block text-text-muted">{t('scanner.includeOwnedHint')}</span>
          </span>
          <Toggle value={includeOwned} onChange={setIncludeOwned} label={t('scanner.includeOwnedToggle')} />
        </div>
      ) : null}

      {groups.autoApproved.length > 0 ? (
        <section className="space-y-3 rounded-2xl border border-green/40 bg-green/[0.06] p-3" aria-labelledby="scan-auto-heading">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="scan-auto-heading" className="mr-auto text-sm font-bold text-text-primary">
              {t('scanner.autoGroup').replace('{count}', String(groups.autoApproved.length))}
            </h2>
            <button
              type="button"
              className="btn-primary justify-center disabled:cursor-default disabled:opacity-60"
              disabled={Boolean(adding) || actionBusy || !grouping.ready}
              aria-describedby={autoAddSummaryText ? 'scan-auto-summary' : undefined}
              onClick={() => { void addItems(groups.autoApproved) }}
            >
              <Check size={14} aria-hidden /> {t('scanner.autoAddAll').replace('{count}', String(groups.autoApproved.length))}
            </button>
          </div>
          {autoAddSummaryText ? (
            <p id="scan-auto-summary" className="text-[11px] leading-snug text-text-secondary">{autoAddSummaryText}</p>
          ) : null}
          <p className="text-xs text-text-secondary">{t('scanner.autoGroupHint')}</p>
          <div className="flex gap-3 overflow-x-auto pb-1">
            {groups.autoApproved.map(item => {
              const top = item.matches[0]
              const destination = destinationLabelFor(item)
              const ownedQuantity = ownedQuantityForItem(item, collectionDefaults)
              return (
                <div key={item.id} className="relative w-24 flex-shrink-0">
                  <button
                    type="button"
                    onClick={() => setReview({ itemId: item.id, matchIndex: 0 })}
                    className="block w-full text-left"
                    title={`${top.name} · ${top.set || ''} ${top.number || ''}`}
                  >
                    <div className="aspect-[2.5/3.5] w-full overflow-hidden rounded-lg bg-bg-surface">
                      {top.image ? <CardImage src={top.image} alt={top.name} className="h-full w-full object-cover" /> : null}
                    </div>
                    <p className="mt-1 truncate text-[11px] font-bold text-white">{top.name}</p>
                    <p className="truncate text-[10px] text-text-muted">{top.set} · {top.number}</p>
                    {destination ? <p className="truncate text-[10px] text-text-secondary">{destination}</p> : null}
                  </button>
                  {ownedQuantity > 0 ? (
                    <span
                      className="pointer-events-none absolute left-1 top-1 rounded-full px-1.5 py-0.5 text-[9px] font-bold text-white"
                      style={{ backgroundColor: OWNED_VIOLET }}
                    >
                      {t('scanner.ownedCount').replace('{count}', String(ownedQuantity))}
                    </span>
                  ) : null}
                  {ownedExtras.has(item.id) ? (
                    <button
                      type="button"
                      onClick={() => holdBackOwnedExtra(item.id)}
                      aria-label={`${t('scanner.ownedHoldBackExtra')}: ${top.name}`}
                      title={t('scanner.ownedHoldBackExtra')}
                      className="mt-1 w-full rounded-lg border border-border px-1.5 py-0.5 text-[10px] font-semibold text-text-secondary hover:border-brand-red/40"
                    >
                      {t('scanner.ownedHoldBackExtra')}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    onClick={() => setAutoExcluded(previous => new Set([...previous, item.id]))}
                    className="absolute right-1 top-1 flex h-6 w-6 items-center justify-center rounded-full bg-black/70 text-white hover:bg-brand-red"
                    aria-label={`${t('scanner.autoNotThis')}: ${top.name}`}
                    title={t('scanner.autoNotThis')}
                  >
                    <X size={13} aria-hidden />
                  </button>
                </div>
              )
            })}
          </div>
        </section>
      ) : null}

      {groups.setAside.length > 0 ? (
        <section
          className="space-y-3 rounded-2xl border p-3"
          style={{ borderColor: `${SET_ASIDE_TEAL}66`, backgroundColor: `${SET_ASIDE_TEAL}12` }}
          aria-labelledby="scan-set-aside-heading"
        >
          <h2 id="scan-set-aside-heading" className="text-sm font-bold text-text-primary">
            {t('scanner.setAsideGroup').replace('{count}', String(groups.setAside.length))}
          </h2>
          {/* The rules hint for a rule match; a duplicate capture says why on its own. */}
          {groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind !== 'duplicate')) ? (
            <p className="text-xs text-text-secondary">{t('scanner.setAsideGroupHint')}</p>
          ) : null}
          {groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind === 'duplicate' && reason.where !== 'scan' && reason.level === 'exact')) ? (
            <p className="text-xs text-text-secondary">{t('scanner.setAsideGroupDuplicateHint')}</p>
          ) : null}
          {groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind === 'duplicate' && reason.where !== 'scan' && reason.level !== 'exact')) ? (
            <p className="text-xs text-text-secondary">{t('scanner.setAsideGroupDuplicateLooseHint')}</p>
          ) : null}
          {groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind === 'duplicate' && reason.where === 'scan' && reason.level === 'exact')) ? (
            <p className="text-xs text-text-secondary">{t('scanner.setAsideGroupRepeatHint')}</p>
          ) : null}
          {groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind === 'duplicate' && reason.where === 'scan' && reason.level !== 'exact')) ? (
            <p className="text-xs text-text-secondary">{t('scanner.setAsideGroupRepeatLooseHint')}</p>
          ) : null}
          {groups.setAside.map(({ item, reasons }) => (
            <div key={item.id} className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
                  style={{ backgroundColor: SET_ASIDE_TEAL }}
                >
                  {t('scanner.setAsideBadge')}
                </span>
                <span className="text-xs text-text-secondary">
                  {setAsideCueText(reasons, setAsideFormat, text => t('liveScan.setAsideReasonValue').replace('{amount}', text), level => t(duplicateReasonKey(level)))}
                </span>
              </div>
              {renderScanItem(item)}
            </div>
          ))}
        </section>
      ) : null}

      {groups.owned.length > 0 ? (
        <section
          className="space-y-3 rounded-2xl border p-3"
          style={{ borderColor: `${OWNED_VIOLET}66`, backgroundColor: `${OWNED_VIOLET}12` }}
          aria-labelledby="scan-owned-heading"
        >
          <div className="flex flex-wrap items-center gap-2">
            <h2 id="scan-owned-heading" className="mr-auto text-sm font-bold text-text-primary">
              {t('scanner.ownedGroup').replace('{count}', String(groups.owned.length))}
            </h2>
            <button
              type="button"
              className="btn-ghost-sm"
              disabled={skippingOwned || actionBusy || !grouping.ready}
              onClick={() => { void skipOwned(groups.owned.map(entry => entry.item)) }}
            >
              <Trash2 size={14} aria-hidden /> {t('scanner.ownedSkipAll')}
            </button>
          </div>
          <p className="text-xs text-text-secondary">{t('scanner.ownedGroupHint')}</p>
          {groups.owned.map(({ item, quantity }) => (
            <div key={item.id} className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className="inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-bold text-white"
                  style={{ backgroundColor: OWNED_VIOLET }}
                >
                  {t('scanner.ownedCount').replace('{count}', String(quantity))}
                </span>
                <button
                  type="button"
                  className="btn-ghost-sm"
                  onClick={() => setOwnedExtras(previous => new Set([...previous, item.id]))}
                >
                  <Plus size={13} aria-hidden /> {t('scanner.ownedAllowExtra')}
                </button>
              </div>
              {renderScanItem(item)}
            </div>
          ))}
        </section>
      ) : null}

      {/* The rest, a group at a time. A heading only when the page has more
          than one kind of scan, so a plain batch still reads as a plain list. */}
      {[
        ['needsReview', 'scanner.groupNeedsReview'],
        ['processing', 'scanner.groupProcessing'],
        ['failed', 'scanner.groupFailed'],
        ['done', 'scanner.groupDone'],
      ].map(([key, label]) => {
        const list = groups[key]
        if (!list.length) return null
        const several = [groups.autoApproved, groups.setAside, groups.owned, groups.needsReview, groups.processing, groups.failed, groups.done]
          .filter(group => group.length).length > 1
        const noSuggestionItems = key === 'failed'
          ? list.filter(item => !(item.matches?.length))
          : []
        return (
          <div key={key} className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              {several ? (
                <h2 className="mr-auto text-sm font-bold text-text-primary">{t(label).replace('{count}', String(list.length))}</h2>
              ) : <span className="mr-auto" />}
              {noSuggestionItems.length >= 2 ? (
                <button
                  type="button"
                  data-skip-no-suggestions="true"
                  className="btn-ghost-sm"
                  disabled={skippingNoSuggestions || actionBusy || !grouping.ready}
                  onClick={() => { void skipNoSuggestions(noSuggestionItems) }}
                >
                  {t('scanner.skipAllNoSuggestions')}
                </button>
              ) : null}
            </div>
            {list.map(item => renderScanItem(item))}
          </div>
        )
      })}


      {reviewItem && reviewMatch && !addSelection && (
        <CardZoomModal
          card={reviewMatch}
          photoUrl={reviewPhoto.url}
          photoSource={reviewPhoto.source}
          photoStatus={reviewPhoto.status}
          photoCutOff={reviewPhoto.cutOff}
          photoOriginalUrl={reviewPhoto.originalUrl}
          photoOriginalStatus={reviewPhoto.originalStatus}
          onLoadOriginal={reviewPhoto.loadOriginal}
          photoFullUrl={reviewPhoto.fullUrl}
          photoFullStatus={reviewPhoto.fullStatus}
          onLoadFull={reviewPhoto.loadFull}
          jobId={jobId}
          itemId={reviewItem.id}
          itemPosition={reviewItem.position}
          reviewLogging
          nameEn={reviewItem.recognized?.name_en}
          matches={reviewMatches}
          index={review.matchIndex}
          onIndex={matchIndex => setReview(current => ({ ...current, matchIndex }))}
          onAccept={reviewItem.resolved
            ? undefined
            : card => {
              recordDecision(reviewItem, REVIEW_DECISION.ACCEPT, card)
              setAddSelection({
                item: reviewItem,
                match: card,
                photoSource: scanPhotoSource(reviewItem),
                fromReview: true,
                binderName: job.binder?.name || null,
              })
            }}
          onQuickAdd={reviewItem.resolved
            ? undefined
            : card => quickAdd(reviewItem, card)}
          quickAddPending={quickAddItemId === reviewItem.id}
          // What the quick add will file: the scan's own values first.
          quickAddVariant={quickAddVariant && (reviewValues.variant ?? quickAddVariant)}
          quickAddCondition={reviewValues.condition ?? DEFAULT_SCAN_CONDITION}
          quickAddChosen={reviewValues.variant != null || reviewValues.condition != null}
          quickAddLoading={reviewCatalogue.loading}
          busy={actionBusy}
          undoBar={undoBarNode}
          // Dismissing mid-add would let the finished request walk the batch on
          // under a closed viewer, so the comparison stays put until it settles.
          onClose={() => { if (quickAddItemId == null) setReview(null) }}
          t={t}
        />
      )}

      {/* Full-screen surface for a `done` item that came back with no matches.
          The walk now lands here too (see openNextReview), so the reviewer gets
          a clear, actionable message instead of being silently skipped. The
          photo is the content — same frame and zoom as a matched item so the
          walk feels continuous — with Retry / Dismiss / search-by-photo beneath. */}
      {reviewItem && !reviewMatch && reviewItem.status === 'done' && !reviewItem.resolved && !addSelection && (
        <CardZoomModal
          card={null}
          photoUrl={reviewPhoto.url}
          photoSource={reviewPhoto.source}
          photoStatus={reviewPhoto.status}
          photoCutOff={reviewPhoto.cutOff}
          photoOriginalUrl={reviewPhoto.originalUrl}
          photoOriginalStatus={reviewPhoto.originalStatus}
          onLoadOriginal={reviewPhoto.loadOriginal}
          photoFullUrl={reviewPhoto.fullUrl}
          photoFullStatus={reviewPhoto.fullStatus}
          onLoadFull={reviewPhoto.loadFull}
          jobId={jobId}
          itemId={reviewItem.id}
          itemPosition={reviewItem.position}
          reviewLogging
          onClose={() => setReview(null)}
          busy={actionBusy}
          undoBar={undoBarNode}
          t={t}
          footer={(
            <div className="space-y-3">
              <p role="alert" className="rounded-xl border border-border bg-bg-card px-3 py-2 text-center text-sm text-text-muted">
                {reviewItem.recovery_hint === 'recapture_sharper'
                  ? t('scanner.tooBlurryRetake')
                  : reviewItem.error || t('scanner.noMatches')}
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {manuallyAdded.has(reviewItem.id) ? (
                  <p className="flex items-center gap-1.5 text-sm font-semibold text-green">
                    <Check size={14} aria-hidden /> {t('scanner.manualCardHandled')}
                  </p>
                ) : (
                  <>
                    <button type="button" onClick={() => setCustomCardItem(reviewItem)} disabled={actionBusy}
                      className="btn-primary justify-center disabled:cursor-default disabled:opacity-60">
                      <Plus size={14} aria-hidden /> {t('scanner.addCardManually')}
                    </button>
                    <button type="button" onClick={() => retryFromReview(reviewItem)} disabled={!reviewItem.has_image || actionBusy}
                      className="btn-secondary justify-center disabled:cursor-default disabled:opacity-60">
                      <RefreshCw size={14} /> {reviewItem.batch_mode ? t('scanner.retryIndividually') : t('common.retry')}
                    </button>
                    <button type="button" onClick={() => setFindCardItem(reviewItem)} disabled={actionBusy}
                      className="btn-secondary justify-center disabled:cursor-default disabled:opacity-60">
                      <Search size={14} aria-hidden /> {t('scanner.findCard')}
                    </button>
                  </>
                )}
                <button type="button" onClick={() => dismiss(reviewItem, true)} disabled={actionBusy}
                  className="btn-ghost border-brand-red/30 text-brand-red hover:bg-brand-red/10 disabled:cursor-default disabled:opacity-60">
                  <Trash2 size={14} /> {t('scanner.dismissScan')}
                </button>
                {reviewPhoto.url && (
                  <button type="button" onClick={() => searchReviewPhoto(reviewItem)}
                    className="btn-ghost">
                    <Search size={14} /> {t('scanner.searchByPhoto')}
                  </button>
                )}
              </div>
            </div>
          )}
        />
      )}

      {formOverlays}
      {isDesktop && undoBarNode && !fullScreenReviewOpen && modalFooterHost ? createPortal(undoBarNode, modalFooterHost) : null}
    </div>
  )
}

export default function ScanQueue() {
  const { t } = useSettings()
  const navigate = useNavigate()
  const { jobId } = useParams()
  const isDesktop = useIsDesktop()
  const [isNestedOpen, setIsNestedOpen] = useState(false)
  const phoneJobDetail = Boolean(jobId) && !isDesktop

  const { data: reviewedData, isError: reviewedError, refetch: refetchReviewed } = useQuery({
    queryKey: ['scan-jobs-reviewed'],
    queryFn: getReviewedScanJobs,
  })
  const reviewedJobs = reviewedData?.jobs || []

  const { data, isLoading, isError: jobsError, refetch: refetchJobs } = useQuery({
    queryKey: SCAN_JOBS_QUERY_KEY,
    queryFn: getScanJobs,
    refetchInterval: query => hasActiveScanJobs(query.state.data?.jobs || []) ? 3000 : false,
  })

  const closeScans = () => navigate('/search')
  const jobs = data?.jobs || []
  const jobsLoadFailed = jobsError && jobs.length === 0
  const reviewedLoadFailed = reviewedError && reviewedJobs.length === 0
  const retryNow = useRetryClock(jobs.some(job => Number(job.retrying || 0) > 0))
  return (
    <Modal
      isOpen
      onClose={closeScans}
      title={phoneJobDetail ? undefined : t('scanner.queueTitle')}
      size="xl"
      isObscured={isNestedOpen}
      fullHeight={phoneJobDetail}
    >
      <div className={phoneJobDetail ? 'flex min-h-0 flex-1 flex-col' : 'space-y-4 p-4 sm:p-5'}>
        {jobId ? (
          <JobDetail key={jobId} jobId={Number(jobId)} onObscuredChange={setIsNestedOpen} isDesktop={isDesktop} />
        ) : (
          <>
            <p className="text-sm text-text-secondary">{t('scanner.queueSubtitle')}</p>

            {isLoading ? (
              <div className="flex justify-center py-16"><Loader2 size={28} className="animate-spin text-brand-red" /></div>
            ) : jobsLoadFailed ? (
              <div role="alert" className="flex flex-wrap items-center justify-center gap-2 rounded-xl border border-brand-red/20 bg-brand-red/10 px-3 py-3 text-sm text-brand-red">
                <span>{t('scanner.queueLoadFailed')}</span>
                <button type="button" onClick={() => refetchJobs()} className="btn-ghost px-2 py-1 text-xs">
                  <RefreshCw size={12} aria-hidden /> {t('common.retry')}
                </button>
              </div>
            ) : jobs.length === 0 ? (
              <div className="card space-y-3 py-12 text-center">
                <ScanLine size={28} className="mx-auto text-text-muted opacity-50" />
                <p className="text-sm text-text-muted">{t('scanner.noScans')}</p>
                <button type="button" onClick={closeScans} className="btn-primary mx-auto justify-center">
                  {t('scanner.goScan')}
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                {jobs.map(job => <JobRow key={job.id} job={job} onOpen={id => navigate(`/scans/${id}`)} retryNow={retryNow} t={t} />)}
              </div>
            )}

            {reviewedLoadFailed ? (
              <div role="alert" className="flex flex-wrap items-center gap-2 rounded-xl border border-brand-red/20 bg-brand-red/10 px-3 py-2 text-sm text-brand-red">
                <span>{t('scanner.reviewedScansLoadFailed')}</span>
                <button type="button" onClick={() => refetchReviewed()} className="btn-ghost px-2 py-1 text-xs">
                  <RefreshCw size={12} aria-hidden /> {t('common.retry')}
                </button>
              </div>
            ) : reviewedJobs.length > 0 && (
              <section className="space-y-2 pt-2">
                <h2 className="text-sm font-bold text-text-primary">
                  {t('scanner.reviewedScans').replace('{count}', String(reviewedJobs.length))}
                </h2>
                <p className="text-xs text-text-muted">{t('scanner.reviewedScansHint')}</p>
                {reviewedJobs.map(job => (
                  <button key={job.id} type="button" onClick={() => navigate(`/scans/${job.id}`)}
                    className="w-full rounded-2xl border border-border bg-bg-surface p-4 text-left transition-colors hover:border-brand-red/40">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-sm font-bold text-text-primary">
                          {t('scanner.reviewedScanTotal').replace('{count}', String(job.total))}
                        </p>
                        <p className="mt-1 text-xs text-text-muted">
                          {job.reviewed_at ? new Date(parseUtcTimestamp(job.reviewed_at)).toLocaleString() : ''}
                        </p>
                      </div>
                      <Check size={16} className="flex-shrink-0 text-text-muted" aria-hidden />
                    </div>
                  </button>
                ))}
              </section>
            )}
          </>
        )}
      </div>
    </Modal>
  )
}
