import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Camera,
  Check,
  ChevronRight,
  Download,
  Loader2,
  MoreHorizontal,
  PackageCheck,
  ReceiptText,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import CardImage from './CardImage'
import ScanSummary from './ScanSummary'
import ScanMissedCardAction from './ScanMissedCardAction'
import ScanReopenButton from './ScanReopenButton'
import ScanPhoneBulkSheet from './ScanPhoneBulkSheet'
import ScanPhoneFixSheet from './ScanPhoneFixSheet'
import { useScanItemPhoto } from '../hooks/useScanItemPhoto'
import { DEFAULT_SCAN_CONDITION } from '../utils/scanDefaults'
import { isAutoApproved } from '../utils/scanGroups'
import { parseUtcTimestamp } from '../utils/localDate'
import { buildScanSummary } from '../utils/scanSummary'
import { OWNED_VIOLET } from '../utils/ownedCue'
import { SET_ASIDE_TEAL } from '../utils/setAside'

export const PHONE_TABS = [
  {
    key: 'needsReview',
    labelKey: 'scanner.phoneTabNeedsReview',
    countKey: 'scanner.groupNeedsReview',
    headingId: 'scan-needs-review-heading',
    dot: 'bg-yellow',
    active: 'border-yellow/60 bg-yellow/[0.08]',
  },
  {
    key: 'autoApproved',
    labelKey: 'scanner.phoneTabAutoApproved',
    countKey: 'scanner.autoGroup',
    headingId: 'scan-auto-heading',
    dot: 'bg-green',
    active: 'border-green/60 bg-green/[0.08]',
  },
  {
    key: 'owned',
    labelKey: 'scanner.phoneTabOwned',
    countKey: 'scanner.ownedGroup',
    headingId: 'scan-owned-heading',
    dot: 'bg-[#8b5cf6]',
    active: 'border-[#8b5cf6]/60 bg-[#8b5cf6]/[0.08]',
  },
  {
    key: 'setAside',
    labelKey: 'scanner.phoneTabSetAside',
    countKey: 'scanner.setAsideGroup',
    headingId: 'scan-set-aside-heading',
    dot: 'bg-[#14b8a6]',
    active: 'border-[#14b8a6]/60 bg-[#14b8a6]/[0.08]',
  },
  {
    key: 'failed',
    labelKey: 'scanner.phoneTabFailed',
    countKey: 'scanner.groupFailed',
    headingId: 'scan-failed-heading',
    dot: 'bg-brand-red-light',
    active: 'border-brand-red/60 bg-brand-red/[0.08]',
  },
]

function tabCounts(groups) {
  return {
    needsReview: groups.needsReview.length,
    autoApproved: groups.autoApproved.length,
    owned: groups.owned.length,
    setAside: groups.setAside.length,
    failed: groups.failed.length + groups.processing.length,
  }
}

function defaultTab(counts) {
  return PHONE_TABS.find(tab => counts[tab.key] > 0)?.key || 'needsReview'
}

function PhonePair({ photo, item, t }) {
  const top = item.matches?.[0]
  return (
    <span className="relative block h-[64px] w-[72px] flex-shrink-0" aria-hidden="true">
      <span data-scan-photo-thumb className={`absolute block overflow-hidden rounded-md border border-white/15 bg-bg-primary/60 shadow-lg ${top ? 'left-0 top-[2px] h-[56px] w-[40px] -rotate-[4deg]' : 'left-[6px] top-0 h-[62px] w-[44px] -rotate-2'}`}>
        {photo.url && photo.status === 'ready' && (
          <img src={photo.url} alt="" className="h-full w-full object-contain" />
        )}
        {photo.status === 'loading' && (
          <span className="unified-card-skeleton absolute inset-0 block" />
        )}
        {photo.status === 'missing' && (
          <Camera size={14} className="absolute inset-0 m-auto text-text-muted" />
        )}
        {photo.status === 'failed' && (
          <AlertTriangle size={14} className="absolute inset-0 m-auto text-brand-red-light" />
        )}
        {photo.cutOff && (
          <span className="absolute inset-x-0 bottom-0 block h-1.5 bg-amber-500" />
        )}
      </span>
      {top ? (
        <span className="absolute left-[30px] top-0 block h-[59px] w-[42px] overflow-hidden rounded-md border border-white/25 bg-bg-surface shadow-lg">
          {top.image ? (
            <CardImage src={top.image} alt="" className="h-full w-full object-cover" compactError />
          ) : null}
        </span>
      ) : null}
      <span className="absolute bottom-0 left-0 grid h-4 w-4 place-items-center rounded-full border border-white/20 bg-black/85 text-white">
        <Camera size={9} />
      </span>
    </span>
  )
}

function ValuesChip({ preview, t }) {
  const condition = preview?.values?.condition ?? DEFAULT_SCAN_CONDITION
  const variant = preview?.values?.variant ?? t('scanner.phoneDefaultFinish')
  return (
    <span className="inline-flex max-w-full items-center rounded-full border border-border bg-bg-card px-1.5 py-0.5 text-[10px] font-semibold text-text-secondary">
      <span className="truncate">{`${condition} · ${variant}`}</span>
    </span>
  )
}

function PhoneRow({
  jobId, item, groupKey, t, busy, selectMode, selected, onToggleSelect, onSelectDragStart,
  preview, destinationLabel, setAsideCue, onOpen, onAdd, onDismiss, onFix,
  onAllowExtra, customCardHandled,
}) {
  const photo = useScanItemPhoto(jobId, item)
  const top = item.matches?.[0]
  const name = top?.name || item.recognized?.name || item.recognized?.name_en
    || `${t('scanner.photoNumber')} ${(item.position ?? 0) + 1}`
  const shownName = top || item.recognized?.name || item.recognized?.name_en
    ? name
    : t('scanner.summaryUnknownCard')
  const matchedNumber = top?.number ? `#${top.number}` : ''
  const meta = top
    ? [top.set, matchedNumber].filter(Boolean).join(' · ')
    : item.recognized?.number
      ? `Nr. ${item.recognized.number}`
      : ''
  const active = ['pending', 'processing', 'retrying'].includes(item.status)
  const noMatches = item.status === 'done' && !item.matches?.length
  const failed = groupKey === 'failed'
  const rowOpenLabel = failed
    ? t('scanner.phoneReviewName').replace('{name}', name)
    : t('scanner.phoneOpenCompare').replace('{name}', name)
  const matchCount = item.matches?.length || 0
  const matchLabel = matchCount === 1
    ? t('scanner.phoneMatchOne')
    : t('scanner.phoneMatchMany').replace('{count}', String(matchCount))
  const selectLabel = `${t('scanner.selectItem')} ${(item.position ?? 0) + 1}`

  return (
    <article
      data-scan-item-id={item.id}
      className={`flex min-w-0 items-center gap-1 rounded-2xl border p-2 ${
        selected ? 'border-brand-red/60 bg-brand-red/[0.08]'
          : groupKey === 'failed' ? 'border-brand-red/25 bg-bg-card' : 'border-border bg-bg-card'
      }`}
    >
      {selectMode && !item.resolved && (
        <label
          title={t('scanner.selectItem')}
          style={{ touchAction: 'none' }}
          onPointerDown={event => onSelectDragStart?.(item, event)}
          className="-mx-1.5 flex h-11 w-11 flex-shrink-0 cursor-pointer items-center justify-center"
        >
          <input
            type="checkbox"
            checked={selected}
            onChange={event => onToggleSelect?.(item, { range: Boolean(event.nativeEvent?.shiftKey) })}
            aria-label={selectLabel}
            className="h-5 w-5 cursor-pointer accent-brand-red"
          />
        </label>
      )}
      <button
        type="button"
        onClick={() => (selectMode ? onToggleSelect?.(item, {}) : onOpen?.(item))}
        aria-label={selectMode ? undefined : rowOpenLabel}
        aria-pressed={selectMode ? selected : undefined}
        className="flex min-h-[64px] min-w-0 flex-1 items-center gap-2 text-left"
      >
        <PhonePair photo={photo} item={item} t={t} />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="flex min-w-0 items-baseline gap-1.5">
            <span className="truncate text-sm font-extrabold leading-tight text-text-primary">{shownName}</span>
            {matchedNumber && (
              <span className="flex-shrink-0 font-mono text-[11px] font-semibold text-brand-red-light">{matchedNumber}</span>
            )}
          </span>
          {failed ? (
            <span className={`mt-0.5 line-clamp-2 text-[11.5px] leading-snug ${active ? 'text-text-secondary' : 'text-brand-red-light'}`}>
              {active
                ? (item.status === 'retrying' ? t('scanner.processing') : t('scanner.itemProcessing'))
                : (item.error || t(noMatches ? 'scanner.noMatches' : 'scanner.recognitionFailed'))}
            </span>
          ) : meta ? (
            <span className="mt-0.5 truncate text-[11.5px] leading-snug text-text-muted">{meta}</span>
          ) : null}
          <span className="mt-1 flex flex-wrap items-center gap-1">
            {failed && (
              <span className={`inline-flex items-center rounded-full border px-1.5 py-0.5 text-[10px] font-bold ${
                active
                  ? 'border-yellow/40 bg-yellow/10 text-yellow'
                  : 'border-brand-red/40 bg-brand-red/15 text-brand-red-light'
              }`}>
                {active ? t('scanner.phoneWorking') : t('scanner.phoneFailedChip')}
              </span>
            )}
            {groupKey === 'needsReview' && matchCount > 0 && (
              <span className="inline-flex items-center rounded-full border border-yellow/40 bg-yellow/10 px-1.5 py-0.5 text-[10px] font-bold text-yellow">
                {matchLabel}
              </span>
            )}
            {groupKey === 'setAside' && (
              <>
                <span
                  className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold text-white"
                  style={{ backgroundColor: SET_ASIDE_TEAL }}
                >
                  {t('scanner.setAsideBadge')}
                </span>
                {setAsideCue ? (
                  <span className="inline-flex max-w-full items-center rounded-full border border-[#14b8a6]/50 bg-[#14b8a6]/10 px-2 py-0.5 text-[10px] font-semibold text-[#5eead4]">
                    <span className="truncate">{setAsideCue}</span>
                  </span>
                ) : null}
              </>
            )}
            {groupKey === 'owned' && preview?.ownedQuantity > 0 && (
              <span
                className="inline-flex items-center rounded-full px-2 py-0.5 text-[10px] font-bold text-white"
                style={{ backgroundColor: OWNED_VIOLET }}
              >
                {t('scanner.ownedCount').replace('{count}', String(preview.ownedQuantity))}
              </span>
            )}
            {isAutoApproved(item) && (
              <span className="inline-flex items-center gap-1 rounded-full border border-green/40 bg-green/15 px-2 py-0.5 text-[10px] font-semibold text-green">
                <Check size={10} aria-hidden /> {t('scanner.agreesBadge')}
              </span>
            )}
            {(groupKey === 'needsReview' || groupKey === 'setAside') && !failed && (
              <ValuesChip preview={preview} t={t} />
            )}
            {destinationLabel && (
              <span className="inline-flex max-w-full items-center rounded-full border border-border bg-bg-card px-1.5 py-0.5 text-[10px] text-text-secondary">
                <span className="truncate">{destinationLabel}</span>
              </span>
            )}
            {photo.cutOff && (
              <span
                title={t('scanner.cardCutOffHint')}
                className="inline-flex items-center rounded-full border border-amber-400/40 bg-amber-500/20 px-2 py-0.5 text-[10px] font-bold text-amber-200"
              >
                {t('scanner.cardCutOff')}
              </span>
            )}
            {photo.status === 'failed' && (
              <span className="inline-flex items-center rounded-full border border-brand-red/30 bg-brand-red/10 px-2 py-0.5 text-[10px] font-semibold text-brand-red-light">
                {t('scanner.photoUnavailable')}
              </span>
            )}
            {item.recognized?._gemini_fallback_used && (
              <span className="inline-flex items-center rounded-full border border-blue/30 bg-blue-subtle px-2 py-0.5 text-[10px] font-semibold text-blue">
                {t('scanner.geminiFallbackUsed')}
              </span>
            )}
            {customCardHandled && (
              <span className="inline-flex items-center gap-1 rounded-full border border-green/40 bg-green/15 px-2 py-0.5 text-[10px] font-semibold text-green">
                <Check size={10} aria-hidden /> {t('scanner.manualCardHandled')}
              </span>
            )}
          </span>
        </span>
      </button>
      {failed ? (
        !active && (
          <span className="flex flex-shrink-0 items-center">
            <button
              type="button"
              onClick={() => onFix?.(item)}
              disabled={busy || selectMode}
              aria-label={t('scanner.phoneFixName').replace('{name}', name)}
              className="btn-secondary min-h-[44px] min-w-[52px] justify-center px-3 text-xs disabled:cursor-default disabled:opacity-60"
            >
              {t('scanner.phoneFix')}
            </button>
            <button
              type="button"
              onClick={() => onDismiss?.(item)}
              disabled={busy}
              aria-label={t('scanner.phoneDontAddName').replace('{name}', name)}
              title={t('scanner.phoneDontAdd')}
              className="-mr-1.5 grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl text-brand-red transition-colors hover:bg-brand-red/10 disabled:cursor-default disabled:opacity-60"
            >
              <X size={18} aria-hidden />
            </button>
          </span>
        )
      ) : groupKey === 'owned' ? (
        <span className="flex w-[92px] flex-shrink-0 flex-col items-stretch">
          <button
            type="button"
            onClick={() => onAllowExtra?.(item)}
            disabled={busy}
            className="min-h-[44px] rounded-xl border border-[#8b5cf6]/45 bg-[#8b5cf6]/10 px-2 text-[11px] font-semibold leading-tight text-text-primary disabled:cursor-default disabled:opacity-60"
          >
            {t('scanner.ownedAllowExtra')}
          </button>
          <button
            type="button"
            onClick={() => onDismiss?.(item)}
            disabled={busy}
            aria-label={t('scanner.phoneDontAddName').replace('{name}', name)}
            title={t('scanner.phoneDontAdd')}
            className="-mr-1.5 grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl text-brand-red transition-colors hover:bg-brand-red/10 disabled:cursor-default disabled:opacity-60"
          >
            <X size={18} aria-hidden />
          </button>
        </span>
      ) : (
        <span className="flex flex-shrink-0 items-center">
          {groupKey === 'needsReview' && (
            <button
              type="button"
              onClick={() => onAdd?.(item)}
              disabled={busy}
              aria-label={t('scanner.phoneAddName').replace('{name}', name)}
              className="min-h-[44px] min-w-[52px] rounded-xl px-2.5 text-sm font-bold text-white transition-colors disabled:cursor-default disabled:opacity-60"
              style={{ background: '#e3000b', boxShadow: '0 0 14px rgba(227,0,11,0.3)' }}
            >
              {t('scanner.phoneAdd')}
            </button>
          )}
          <button
            type="button"
            onClick={() => onDismiss?.(item)}
            disabled={busy}
            aria-label={t('scanner.phoneDontAddName').replace('{name}', name)}
            title={t('scanner.phoneDontAdd')}
            className="-mr-1.5 grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl text-brand-red transition-colors hover:bg-brand-red/10 disabled:cursor-default disabled:opacity-60"
          >
            <X size={18} aria-hidden />
          </button>
        </span>
      )}
    </article>
  )
}

function PhoneAutoTile({
  item, t, selectMode, selected, onToggleSelect, onSelectDragStart, onOpen, onNotThisOne, preview, busy,
  destinationLabel = '',
}) {
  const top = item.matches[0]
  const name = top.name
  const condition = preview?.values?.condition ?? DEFAULT_SCAN_CONDITION
  const variant = preview?.values?.variant
  const ownedQuantity = preview?.ownedQuantity || 0
  const selectLabel = `${t('scanner.selectItem')} ${(item.position ?? 0) + 1}`
  const content = (
    <>
      <span className="relative block aspect-[2.5/3.5] w-full overflow-hidden rounded-lg border border-white/10 bg-bg-surface">
        {top.image ? (
          <CardImage src={top.image} alt={name} className="h-full w-full object-cover" compactError />
        ) : null}
        {ownedQuantity > 0 && (
          <span
            className="absolute bottom-1 left-1 inline-flex items-center rounded-full px-1.5 py-0.5 text-[9px] font-bold leading-none text-white"
            style={{ backgroundColor: OWNED_VIOLET }}
          >
            {t('scanner.ownedCount').replace('{count}', String(ownedQuantity))}
          </span>
        )}
      </span>
      <span className="mt-1 block min-w-0">
        <span className="line-clamp-2 block min-h-[2.1em] text-[11px] font-bold leading-tight text-text-primary">
          {name}
        </span>
        <span className="mt-0.5 block truncate text-[10px] leading-tight text-text-secondary">
          {`#${top.number || ''} · ${condition}${variant ? ` · ${variant}` : ''}`}
        </span>
        {destinationLabel ? (
          <span className="mt-0.5 block truncate text-[9px] font-semibold leading-tight text-green">
            {destinationLabel}
          </span>
        ) : null}
      </span>
    </>
  )
  return (
    <article
      className={`relative min-w-0 rounded-[13px] border bg-bg-card p-1 ${selected ? 'border-brand-red/60' : 'border-border'}`}
      data-scan-item-id={item.id}
    >
      {selectMode ? (
        <div className={`block w-full min-w-0 rounded-xl text-left ${selected ? 'ring-2 ring-brand-red' : ''}`}>
          {content}
          <label
            title={t('scanner.selectItem')}
            style={{ touchAction: 'none' }}
            onPointerDown={event => onSelectDragStart?.(item, event)}
            className="absolute left-0 top-0 z-10 flex h-11 w-11 cursor-pointer items-center justify-center"
          >
            <input
              type="checkbox"
              checked={selected}
              onChange={() => onToggleSelect?.(item, {})}
              aria-label={selectLabel}
              className="h-5 w-5 cursor-pointer accent-brand-red"
            />
          </label>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => onOpen?.(item)}
          aria-label={t('scanner.phoneOpenCompare').replace('{name}', name)}
          className="block w-full min-w-0 text-left"
        >
          {content}
        </button>
      )}
      {!selectMode && (
        <button
          type="button"
          onClick={() => onNotThisOne?.(item)}
          disabled={busy}
          aria-label={`${t('scanner.autoNotThis')}: ${name}`}
          title={t('scanner.autoNotThis')}
          className="absolute right-0 top-0 grid h-11 w-11 place-items-center text-white disabled:cursor-default disabled:opacity-60"
        >
          <span className="grid h-7 w-7 place-items-center rounded-full bg-black/75 transition-colors hover:bg-brand-red">
            <X size={13} aria-hidden />
          </span>
        </button>
      )}
    </article>
  )
}

function NotAddedSection({ entries, groupKey, t, onReopen, reopening }) {
  if (!entries.length) return null
  const hasAdded = entries.some(item => (
    (item.reviewOutcome?.result || (item.confirmedCardId ? 'added' : 'dismissed')) === 'added'
  ))
  return (
    <details className="group mt-3 rounded-2xl border border-dashed border-border px-3 py-1">
      <summary className="flex min-h-[44px] cursor-pointer list-none items-center gap-1.5 text-[11px] font-semibold text-text-secondary">
        <ChevronRight size={14} aria-hidden className="flex-shrink-0 transition-transform group-open:rotate-90" />
        {t(hasAdded ? 'scanner.phoneDoneThisScan' : 'scanner.phoneNotAdded').replace('{count}', String(entries.length))}
      </summary>
      <div className="flex flex-col gap-2 pb-2">
        {entries.map(item => {
          const name = item.reviewOutcome?.name || item.recognized?.name || item.matches?.[0]?.name
            || `${t('scanner.photoNumber')} ${(item.position ?? 0) + 1}`
          const top = item.matches?.[0]
          const skipped = (item.reviewOutcome?.group || '') === 'owned'
          const added = (item.reviewOutcome?.result || (item.confirmedCardId ? 'added' : 'dismissed')) === 'added'
          return (
            <div
              key={item.id}
              data-scan-not-added-id={item.id}
              className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-bg-card px-2 py-1.5"
            >
              <span className="block h-[34px] w-[24px] flex-shrink-0 overflow-hidden rounded border border-border bg-bg-surface">
                {top?.image ? <CardImage src={top.image} alt="" className="h-full w-full object-cover" compactError /> : null}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-xs font-bold text-text-primary">{name}</span>
                <span className="truncate text-[10px] leading-snug text-text-muted">
                  {added
                    ? t('scanner.phoneAdded')
                    : `${t(skipped ? 'scanner.phoneSkippedOwned' : 'scanner.phoneDismissed')} · ${t('scanner.phonePhotoKept')}`}
                </span>
              </span>
              {item.can_reopen && onReopen && (
                <ScanReopenButton
                  result={item.reviewOutcome?.result || (item.confirmedCardId ? 'added' : 'dismissed')}
                  name={name}
                  canReopen={item.can_reopen}
                  onReopen={() => onReopen(item)}
                  disabled={reopening}
                  t={t}
                  className="flex-shrink-0"
                />
              )}
            </div>
          )
        })}
      </div>
    </details>
  )
}

export default function ScanPhoneReview({
  t, job, items, groups, orderedItems, summaryVisible, finished, expiryText,
  destinationPath, destinationLabel,
  actionBusy, adding, grouping, onRetryGrouping,
  photoUploads, onRetryPhotoUploads,
  deletePending, photoUploadsBlocking,
  studyEnabled, onExportLog, onDiscard, onBack, onOpenSummary, onCloseSummary,
  undoBar,
  selectMode, onToggleSelectMode, selectedIds, selectedCount,
  onToggleSelectItem, onSelectDragStart, selectOptionsForSelect,
  onSelectAll, onSelectNone, onSelectUnresolved, onSelectAutoApproved, onSelectSet,
  bulkUndo, onUndoBulk,
  bulkCondition, onBulkConditionChange, bulkVariant, onBulkVariantChange,
  bulkPrintingDetails, onBulkPrintingDetailsChange, bulkClearPrintingDetails, onBulkClearPrintingDetailsChange,
  bulkDestination, onBulkDestinationChange, onRequestBulkApply, onMoveSelected,
  scanDefaults, onChangeScanDefault, onRequestApplyDefaults,
  autoAddSummaryText, onAddAll,
  fileableLists, addableSelectedCount, onAddSelected,
  previewFor, destinationLabelFor, setAsideCueFor,
  includeOwned, onIncludeOwnedChange, ownedExtras, onAllowExtra, onHoldBackExtra,
  onNotThisOne, onRowAdd, onDismiss, onReview, onRetry, onCustomCard, onFindCard,
  findCardItem, customCardHandled, retryNow,
  onReopen, onSkipOwned, skippingOwned,
  jobId, onPhotosAdded, onSkipNoSuggestions, skippingNoSuggestions = false,
  phoneOverlayOpen, onPhoneOverlayChange,
}) {
  const counts = tabCounts(groups)
  const [activeTab, setActiveTab] = useState(() => defaultTab(counts))
  const [menuOpen, setMenuOpen] = useState(false)
  const [bulkSheet, setBulkSheet] = useState(null)
  const [fixItemId, setFixItemId] = useState(null)
  const tabRefs = useRef({})
  const menuButtonRef = useRef(null)
  const menuRef = useRef(null)
  const currentTab = activeTab
  const busy = actionBusy || Boolean(adding) || Boolean(deletePending)
  const fixItem = fixItemId == null ? null : items.find(entry => entry.id === fixItemId) || null
  const expiresAt = !job?.reviewed_at && job?.expires_at ? new Date(parseUtcTimestamp(job.expires_at)) : null
  const shortExpiry = expiresAt && !Number.isNaN(expiresAt.getTime())
    ? t('scanner.phoneDeletes').replace('{date}', expiresAt.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }))
    : expiryText

  useEffect(() => {
    if (!selectMode) setBulkSheet(null)
  }, [selectMode])
  useEffect(() => {
    if (findCardItem) setFixItemId(null)
  }, [findCardItem])
  useEffect(() => {
    onPhoneOverlayChange?.(Boolean(bulkSheet || fixItem))
  }, [bulkSheet, fixItem, onPhoneOverlayChange])
  useEffect(() => () => { onPhoneOverlayChange?.(false) }, [onPhoneOverlayChange])
  useEffect(() => {
    if (!menuOpen) return
    const first = menuRef.current?.querySelector('[role="menuitem"]:not([disabled])')
    first?.focus()
  }, [menuOpen])

  const handleTabKeyDown = event => {
    const index = PHONE_TABS.findIndex(tab => tab.key === currentTab)
    let nextIndex = index
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % PHONE_TABS.length
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + PHONE_TABS.length) % PHONE_TABS.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = PHONE_TABS.length - 1
    else return
    event.preventDefault()
    const nextKey = PHONE_TABS[nextIndex].key
    setActiveTab(nextKey)
    tabRefs.current[nextKey]?.focus()
  }

  const handleMenuKeyDown = event => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      setMenuOpen(false)
      menuButtonRef.current?.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    const entries = [...(menuRef.current?.querySelectorAll('[role="menuitem"]') || [])]
    const current = entries.indexOf(document.activeElement)
    const step = event.key === 'ArrowDown' ? 1 : -1
    entries[(current + step + entries.length) % entries.length]?.focus()
  }

  const closeMenu = () => {
    setMenuOpen(false)
    menuButtonRef.current?.focus()
  }

  const notAddedEntries = key => items.filter(item => {
    if (!item.resolved) return false
    const result = item.reviewOutcome?.result || (item.confirmedCardId ? 'added' : 'dismissed')
    if (result === 'added') return Boolean(item.can_reopen)
    const group = item.reviewOutcome?.group
    if (group === key) return true
    const known = PHONE_TABS.some(tab => tab.key === group)
    return !known && key === 'needsReview'
  })

  const renderRow = (item, groupKey) => {
    const preview = previewFor(item)
    return (
      <PhoneRow
        key={item.id}
        jobId={job.id}
        item={item}
        groupKey={groupKey}
        t={t}
        busy={busy}
        selectMode={selectMode}
        selected={selectedIds.has(item.id)}
        onToggleSelect={onToggleSelectItem}
        onSelectDragStart={onSelectDragStart}
        preview={preview}
        destinationLabel={destinationLabelFor(item)}
        setAsideCue={setAsideCueFor(item)}
        onOpen={entry => onReview(entry, 0)}
        onAdd={onRowAdd}
        onDismiss={onDismiss}
        onFix={entry => setFixItemId(entry.id)}
        onAllowExtra={onAllowExtra}
        customCardHandled={customCardHandled(item)}
      />
    )
  }

  const renderGroupHead = (tab, count) => {
    const hintKey = tab.key === 'needsReview' ? 'scanner.phoneNeedsReviewHint'
      : tab.key === 'autoApproved' ? 'scanner.autoGroupHint'
        : tab.key === 'owned' ? 'scanner.ownedGroupHint'
          : tab.key === 'setAside' ? 'scanner.setAsideGroupHint'
            : 'scanner.phoneFailedHint'
    const toneClass = tab.key === 'needsReview' ? 'border-yellow/[0.3] bg-yellow/[0.045]'
      : tab.key === 'autoApproved' ? 'border-green/40 bg-green/[0.055]'
        : tab.key === 'owned' ? 'border-[#8b5cf6]/[0.32] bg-[#8b5cf6]/[0.055]'
          : tab.key === 'setAside' ? 'border-[#14b8a6]/[0.3] bg-[#14b8a6]/[0.055]'
            : 'border-brand-red/[0.32] bg-brand-red/[0.055]'
    const headingLabel = tab.key === 'autoApproved'
      ? t('scanner.autoGroup').replace('{count}', String(count))
      : tab.key === 'owned'
        ? t('scanner.ownedGroup').replace('{count}', String(count))
        : tab.key === 'setAside'
          ? t('scanner.setAsideGroup').replace('{count}', String(count))
          : tab.key === 'needsReview'
            ? t('scanner.groupNeedsReview').replace('{count}', String(count))
            : t('scanner.groupFailed').replace('{count}', String(groups.failed.length))
    return (
      <div className={`rounded-2xl border p-3 ${toneClass}`}>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <h2 id={tab.headingId} aria-label={headingLabel} className="mr-auto flex items-center gap-1.5 text-sm font-extrabold text-text-primary">
            <span className={`inline-block h-[7px] w-[7px] rounded-full ${tab.dot}`} aria-hidden="true" />
            {headingLabel.replace(/\s*[(（]\d+[)）]$/, '')}
            <span aria-hidden="true" className="rounded-full bg-white/[0.08] px-1.5 text-[10px] font-extrabold leading-[1.6] tabular-nums text-text-secondary">
              {tab.key === 'failed' ? groups.failed.length : count}
            </span>
          </h2>
          {tab.key === 'owned' && count > 0 && (
            <button
              type="button"
              disabled={skippingOwned || busy || !grouping.ready}
              onClick={onSkipOwned}
              className="min-h-[44px] rounded-xl border border-border bg-bg-card px-3 text-xs font-semibold text-text-secondary disabled:cursor-default disabled:opacity-60"
            >
              {t('scanner.ownedSkipAll')}
            </button>
          )}
          {tab.key === 'failed' && noSuggestionCount >= 2 && (
            <button
              type="button"
              data-skip-no-suggestions="true"
              disabled={skippingNoSuggestions || busy || !grouping.ready}
              onClick={onSkipNoSuggestions}
              className="min-h-[44px] rounded-xl border border-border bg-bg-card px-3 text-xs font-semibold text-text-secondary disabled:cursor-default disabled:opacity-60"
            >
              {t('scanner.skipAllNoSuggestions')}
            </button>
          )}
          {tab.key === 'autoApproved' && (
            <span className="inline-flex items-center gap-1 rounded-full border border-green/40 bg-green/15 px-2 py-0.5 text-[10px] font-semibold text-green">
              <Check size={10} aria-hidden /> {t('scanner.phoneAutoAgree')}
            </span>
          )}
          {tab.key === 'setAside' && (
            <span className="inline-flex items-center rounded-full border border-[#14b8a6]/50 bg-[#14b8a6]/10 px-2 py-0.5 text-[10px] font-semibold text-[#5eead4]">
              {t('scanner.phoneSetAsideNever')}
            </span>
          )}
        </div>
        {tab.key !== 'setAside' && (
          <p className="mt-1.5 text-[11px] leading-snug text-text-secondary">{t(hintKey)}</p>
        )}
        {tab.key === 'setAside' && groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind !== 'duplicate')) && (
          <p className="mt-1.5 text-[11px] leading-snug text-text-secondary">{t('scanner.setAsideGroupHint')}</p>
        )}
        {tab.key === 'setAside' && groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind === 'duplicate' && reason.where !== 'scan' && reason.level === 'exact')) && (
          <p className="mt-1 text-[11px] leading-snug text-text-secondary">{t('scanner.setAsideGroupDuplicateHint')}</p>
        )}
        {tab.key === 'setAside' && groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind === 'duplicate' && reason.where !== 'scan' && reason.level !== 'exact')) && (
          <p className="mt-1 text-[11px] leading-snug text-text-secondary">{t('scanner.setAsideGroupDuplicateLooseHint')}</p>
        )}
        {tab.key === 'setAside' && groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind === 'duplicate' && reason.where === 'scan' && reason.level === 'exact')) && (
          <p className="mt-1 text-[11px] leading-snug text-text-secondary">{t('scanner.setAsideGroupRepeatHint')}</p>
        )}
        {tab.key === 'setAside' && groups.setAside.some(({ reasons }) => reasons.some(reason => reason.kind === 'duplicate' && reason.where === 'scan' && reason.level !== 'exact')) && (
          <p className="mt-1 text-[11px] leading-snug text-text-secondary">{t('scanner.setAsideGroupRepeatLooseHint')}</p>
        )}
      </div>
    )
  }

  const renderGroupContent = tab => {
    if (tab.key === 'needsReview') {
      const list = groups.needsReview
      return (
        <>
          {renderGroupHead(tab, list.length)}
          {list.length ? (
            <div className="mt-2.5 flex flex-col gap-2">{list.map(item => renderRow(item, 'needsReview'))}</div>
          ) : (
            <div className="mt-2.5 flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border px-4 py-8 text-center">
              <span className="grid h-12 w-12 place-items-center rounded-full border border-green/40 bg-green/15 text-green">
                <Check size={22} aria-hidden />
              </span>
              <p className="text-sm text-text-secondary">{t('scanner.phoneEmptyNeedsReview')}</p>
              {groups.autoApproved.length > 0 && (
                <button type="button" onClick={() => setActiveTab('autoApproved')}
                  className="btn-secondary min-h-[44px] justify-center px-3 text-xs">
                  {t('scanner.autoGroup').replace('{count}', String(groups.autoApproved.length))}
                </button>
              )}
            </div>
          )}
          <NotAddedSection entries={notAddedEntries('needsReview')} groupKey="needsReview" t={t} onReopen={onReopen} reopening={actionBusy} />
        </>
      )
    }
    if (tab.key === 'autoApproved') {
      const list = groups.autoApproved
      const showIncludeOwned = groups.owned.length > 0 || includeOwned
      return (
        <>
          {renderGroupHead(tab, list.length)}
          {showIncludeOwned && (
            <label className="mt-2.5 flex cursor-pointer items-start gap-3 rounded-2xl border border-border bg-bg-card p-3">
              <span className="min-w-0 flex-1">
                <span className="block text-xs font-semibold text-text-primary">{t('scanner.includeOwnedToggle')}</span>
                <span className="mt-0.5 block text-[11px] leading-snug text-text-muted">{t('scanner.includeOwnedHint')}</span>
              </span>
              <span className="relative mt-1 h-7 w-12 flex-shrink-0">
                <input
                  type="checkbox"
                  checked={includeOwned}
                  onChange={event => onIncludeOwnedChange(event.target.checked)}
                  className="peer absolute inset-0 z-10 m-0 h-full w-full cursor-pointer opacity-0"
                />
                <span
                  aria-hidden="true"
                  className="absolute inset-0 rounded-full border border-border bg-white/10 transition-colors after:absolute after:left-[3px] after:top-[3px] after:h-5 after:w-5 after:rounded-full after:bg-white/80 after:transition-transform peer-checked:border-brand-red peer-checked:bg-brand-red/80 peer-checked:after:translate-x-5 peer-focus-visible:outline peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-brand-red"
                />
              </span>
            </label>
          )}
          {list.length ? (
            <div className="mt-2.5 grid grid-cols-4 gap-2">
              {list.map(item => (
                <PhoneAutoTile
                  key={item.id}
                  item={item}
                  t={t}
                  selectMode={selectMode}
                  selected={selectedIds.has(item.id)}
                  onToggleSelect={onToggleSelectItem}
                  onSelectDragStart={onSelectDragStart}
                  onOpen={entry => onReview(entry, 0)}
                  onNotThisOne={onNotThisOne}
                  preview={previewFor(item)}
                  busy={busy}
                  destinationLabel={destinationLabelFor(item)}
                />
              ))}
            </div>
          ) : (
            <div className="mt-2.5 flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border px-4 py-8 text-center">
              <span className="grid h-12 w-12 place-items-center rounded-full border border-green/40 bg-green/15 text-green">
                <Check size={22} aria-hidden />
              </span>
              <p className="text-sm text-text-secondary">
                {includeOwned && groups.owned.length > 0 ? t('scanner.phoneEmptyAutoYet') : t('scanner.phoneEmptyAuto')}
              </p>
            </div>
          )}
          <NotAddedSection entries={notAddedEntries('autoApproved')} groupKey="autoApproved" t={t} onReopen={onReopen} reopening={actionBusy} />
        </>
      )
    }
    if (tab.key === 'owned') {
      const list = groups.owned
      return (
        <>
          {renderGroupHead(tab, list.length)}
          {list.length ? (
            <div className="mt-2.5 flex flex-col gap-2">
              {list.map(({ item }) => renderRow(item, 'owned'))}
            </div>
          ) : (
            <div className="mt-2.5 flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border px-4 py-8 text-center">
              <span className="grid h-12 w-12 place-items-center rounded-full border border-green/40 bg-green/15 text-green">
                <Check size={22} aria-hidden />
              </span>
              <p className="text-sm text-text-secondary">{t('scanner.phoneEmptyOwned')}</p>
              {groups.needsReview.length > 0 && (
                <button type="button" onClick={() => setActiveTab('needsReview')}
                  className="btn-secondary min-h-[44px] justify-center px-3 text-xs">
                  {t('scanner.groupNeedsReview').replace('{count}', String(groups.needsReview.length))}
                </button>
              )}
            </div>
          )}
          <NotAddedSection entries={notAddedEntries('owned')} groupKey="owned" t={t} onReopen={onReopen} reopening={actionBusy} />
        </>
      )
    }
    if (tab.key === 'setAside') {
      const list = groups.setAside
      return (
        <>
          {renderGroupHead(tab, list.length)}
          {list.length ? (
            <div className="mt-2.5 flex flex-col gap-2">
              {list.map(({ item }) => renderRow(item, 'setAside'))}
            </div>
          ) : (
            <div className="mt-2.5 flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border px-4 py-8 text-center">
              <span className="grid h-12 w-12 place-items-center rounded-full border border-green/40 bg-green/15 text-green">
                <Check size={22} aria-hidden />
              </span>
              <p className="text-sm text-text-secondary">{t('scanner.phoneEmptySetAside')}</p>
            </div>
          )}
          <NotAddedSection entries={notAddedEntries('setAside')} groupKey="setAside" t={t} onReopen={onReopen} reopening={actionBusy} />
        </>
      )
    }
    const processing = groups.processing
    const failed = groups.failed
    return (
      <>
        {failed.length > 0 || processing.length === 0 ? renderGroupHead(tab, failed.length + processing.length) : (
          <div className="rounded-2xl border border-brand-red/[0.32] bg-brand-red/[0.055] p-3">
            <h2 id={tab.headingId} className="flex items-center gap-1.5 text-sm font-bold text-text-primary">
              <span className={`inline-block h-[7px] w-[7px] rounded-full ${tab.dot}`} aria-hidden="true" />
              {t('scanner.groupFailed').replace('{count}', String(failed.length))}
            </h2>
          </div>
        )}
        {processing.length > 0 && (
          <>
            <h3 id="scan-processing-heading" className="mt-3 flex items-center gap-1.5 text-xs font-bold text-yellow">
              <Loader2 size={12} className="animate-spin" aria-hidden />
              {t('scanner.groupProcessing').replace('{count}', String(processing.length))}
            </h3>
            <div className="mt-2 flex flex-col gap-2" aria-labelledby="scan-processing-heading">
              {processing.map(item => renderRow(item, 'failed'))}
            </div>
          </>
        )}
        {failed.length > 0 && (
          <div className="mt-2.5 flex flex-col gap-2">
            {failed.map(item => renderRow(item, 'failed'))}
          </div>
        )}
        {processing.length === 0 && failed.length === 0 && (
          <div className="mt-2.5 flex flex-col items-center gap-3 rounded-2xl border border-dashed border-border px-4 py-8 text-center">
            <span className="grid h-12 w-12 place-items-center rounded-full border border-green/40 bg-green/15 text-green">
              <Check size={22} aria-hidden />
            </span>
            <p className="text-sm text-text-secondary">{t('scanner.phoneEmptyFailed')}</p>
          </div>
        )}
        <NotAddedSection entries={notAddedEntries('failed')} groupKey="failed" t={t} onReopen={onReopen} reopening={actionBusy} />
      </>
    )
  }

  const renderBottomBar = () => {
    if (selectMode) {
      return (
        <footer className="flex-shrink-0 border-t border-border bg-bg-surface px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2.5">
          {undoBar ? <div className="mb-2">{undoBar}</div> : null}
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={selectedCount === 0}
              onClick={() => setBulkSheet('fields')}
              className="btn-secondary min-h-[44px] justify-center px-3 text-xs disabled:cursor-default disabled:opacity-60"
            >
              {selectedCount > 0
                ? t('scanner.phoneEditCount').replace('{count}', String(selectedCount))
                : t('scanner.phoneEdit')}
            </button>
            <button
              type="button"
              disabled={selectedCount === 0}
              onClick={() => setBulkSheet('dest')}
              className="btn-secondary min-h-[44px] justify-center px-3 text-xs disabled:cursor-default disabled:opacity-60"
            >
              {t('scanner.moveToList')}
            </button>
            <button
              type="button"
              disabled={addableSelectedCount === 0 || busy}
              onClick={() => {
                setBulkSheet(null)
                onAddSelected()
              }}
              className="btn-primary min-h-[44px] flex-1 justify-center px-3 text-sm disabled:cursor-default disabled:opacity-60"
            >
              {t('scanner.bulkAddSelected').replace('{count}', String(addableSelectedCount))}
            </button>
          </div>
        </footer>
      )
    }
    const tab = PHONE_TABS.find(entry => entry.key === currentTab) || PHONE_TABS[0]
    let title = ''
    let sub = ''
    let button = null
    if (currentTab === 'autoApproved') {
      if (counts.autoApproved > 0) {
        title = autoAddSummaryText
        sub = ''
        button = (
          <button
            type="button"
            disabled={busy || !grouping.ready}
            onClick={() => { void onAddAll() }}
            className="btn-primary min-h-[44px] flex-shrink-0 justify-center px-4 text-sm disabled:cursor-default disabled:opacity-60"
          >
            <Check size={15} aria-hidden /> {t('scanner.autoAddAll').replace('{count}', String(counts.autoApproved))}
          </button>
        )
      } else {
        title = t('scanner.phoneDoneAuto')
        sub = counts.needsReview > 0
          ? t('scanner.phoneLeftInNeeds').replace('{count}', String(counts.needsReview))
          : t('scanner.phoneEverythingReviewed')
        button = counts.needsReview > 0
          ? (
            <button type="button" onClick={() => setActiveTab('needsReview')}
              className="btn-secondary min-h-[44px] flex-shrink-0 justify-center px-3 text-xs">
              {t('scanner.phoneNextNeedsReview')}
            </button>
          )
          : (
            <button type="button" onClick={onOpenSummary}
              className="btn-primary min-h-[44px] flex-shrink-0 justify-center px-3 text-sm">
              {t('scanner.phoneOpenSummary')}
            </button>
          )
      }
    } else if (currentTab === 'needsReview') {
      title = counts.needsReview > 0
        ? t('scanner.phoneNeedDecision').replace('{count}', String(counts.needsReview))
        : t('scanner.phoneNothingToReview')
      sub = counts.needsReview > 0 ? t('scanner.phoneReviewNextSub') : ''
      if (counts.needsReview > 0) {
        button = (
          <button type="button" onClick={() => onReview(groups.needsReview[0], 0)}
            className="btn-primary min-h-[44px] flex-shrink-0 justify-center px-4 text-sm">
            {t('scanner.phoneReviewNext')}
          </button>
        )
      }
    } else if (currentTab === 'owned') {
      title = counts.owned > 0
        ? t('scanner.phoneOwnedBarTitle').replace('{count}', String(counts.owned))
        : t('scanner.phoneDoneOwned')
      sub = counts.owned > 0 ? t('scanner.phoneOwnedBarSub') : ''
      if (counts.owned > 0) {
        button = (
          <button
            type="button"
            disabled={skippingOwned || busy || !grouping.ready}
            onClick={onSkipOwned}
            className="btn-secondary min-h-[44px] flex-shrink-0 justify-center px-3 text-sm disabled:cursor-default disabled:opacity-60"
          >
            {t('scanner.phoneSkipAllCount').replace('{count}', String(counts.owned))}
          </button>
        )
      }
    } else if (currentTab === 'setAside') {
      title = counts.setAside > 0
        ? t('scanner.phoneSetAsideBarTitle').replace('{count}', String(counts.setAside))
        : t('scanner.phoneDoneSetAside')
      sub = counts.setAside > 0 ? t('scanner.phoneSetAsideBarSub') : ''
      if (counts.setAside > 0) {
        button = (
          <button type="button" onClick={() => onReview(groups.setAside[0].item, 0)}
            className="btn-primary min-h-[44px] flex-shrink-0 justify-center px-4 text-sm">
            {t('scanner.phoneReviewNext')}
          </button>
        )
      }
    } else {
      title = counts.failed > 0
        ? t('scanner.phoneFailedBarTitle').replace('{count}', String(counts.failed))
        : t('scanner.phoneDoneFailed')
      sub = counts.failed > 0 ? t('scanner.phoneFailedBarSub') : ''
      if (counts.failed > 0) {
        const firstFixable = groups.failed[0] || groups.processing[0]
        button = (
          <button type="button" onClick={() => setFixItemId(firstFixable.id)}
            className="btn-primary min-h-[44px] flex-shrink-0 justify-center px-4 text-sm">
            {t('scanner.phoneFixFirst')}
          </button>
        )
      }
    }
    return (
      <footer className="flex-shrink-0 border-t border-border bg-bg-surface px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2.5">
        {undoBar ? <div className="mb-2">{undoBar}</div> : null}
        {adding ? (
          <p role="status" className="mb-2 flex items-center gap-2 text-xs text-text-secondary">
            <Loader2 size={13} className="animate-spin" aria-hidden />
            {t('scanner.addingProgress').replace('{done}', String(adding.done)).replace('{count}', String(adding.count))}
          </p>
        ) : null}
        <div className="flex items-center gap-2">
          <span className="flex min-w-0 flex-1 flex-col">
            <span
              id={currentTab === 'autoApproved' && counts.autoApproved > 0 ? 'scan-auto-summary' : undefined}
              className="line-clamp-2 text-xs font-extrabold leading-snug text-text-primary"
            >
              {title}
            </span>
            {sub ? <span className="truncate text-[10px] leading-snug text-text-muted">{sub}</span> : null}
          </span>
          {button}
        </div>
      </footer>
    )
  }

  const noSuggestionCount = (groups.failed || []).filter(item => !(item.matches?.length)).length
  const renderBanners = () => (
    <>
      <div className="mb-2 flex justify-end">
        <ScanMissedCardAction
          jobId={jobId}
          busy={busy}
          onUploaded={onPhotosAdded}
          className="min-h-[44px] rounded-xl border border-border bg-bg-surface px-3 text-xs font-semibold text-text-secondary"
        />
      </div>
      {photoUploads.pending > 0 && (
        <p role="status" className="mb-2 flex items-center gap-2 text-xs text-text-secondary">
          <Loader2 size={13} className="animate-spin" aria-hidden />
          {t('scanner.photoUploadsPending').replace('{count}', String(photoUploads.pending))}
        </p>
      )}
      {photoUploads.failed > 0 && (
        <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-brand-red/20 bg-brand-red/10 px-3 py-2 text-xs text-brand-red">
          <span>{t('scanner.photoUploadsFailed').replace('{count}', String(photoUploads.failed))}</span>
          <button type="button" onClick={onRetryPhotoUploads} className="btn-ghost min-h-[44px] px-2 text-xs">
            <RefreshCw size={12} aria-hidden /> {t('common.retry')}
          </button>
        </div>
      )}
      {grouping.failed && (
        <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-brand-red/20 bg-brand-red/10 px-3 py-2 text-xs text-brand-red">
          <span>{t('scanner.groupingChecksFailed')}</span>
          <button type="button" onClick={onRetryGrouping} className="btn-ghost min-h-[44px] px-2 text-xs">
            <RefreshCw size={12} aria-hidden /> {t('common.retry')}
          </button>
        </div>
      )}
    </>
  )

  const menuButtonNode = (
    <button
      ref={menuButtonRef}
      type="button"
      onClick={() => setMenuOpen(open => !open)}
      aria-label={t('scanner.phoneMoreOptions')}
      title={t('scanner.phoneMoreOptions')}
      aria-haspopup="menu"
      aria-expanded={menuOpen}
      className="grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl text-text-secondary hover:bg-white/5"
    >
      <MoreHorizontal size={20} aria-hidden />
    </button>
  )
  const menuPopoverNode = menuOpen ? (
    <>
      <div
        className="fixed inset-0 z-20"
        aria-hidden="true"
        onClick={() => { setMenuOpen(false) }}
      />
      <div
        ref={menuRef}
        role="menu"
        aria-label={t('scanner.phoneMenuLabel')}
        onKeyDown={handleMenuKeyDown}
        className="absolute right-2 top-[calc(env(safe-area-inset-top)+3.25rem)] z-30 w-60 overflow-hidden rounded-2xl border border-border bg-bg-elevated shadow-2xl"
      >
        {!summaryVisible && (
          <button
            type="button"
            role="menuitem"
            onClick={() => { setMenuOpen(false); onOpenSummary() }}
            className="flex min-h-[44px] w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-text-primary hover:bg-white/5"
          >
            <ReceiptText size={16} className="flex-shrink-0 text-text-secondary" aria-hidden />
            <span className="flex min-w-0 flex-col">
              <span className="font-semibold">{t('scanner.summaryShow')}</span>
              <span className="text-[10px] text-text-muted">{t('scanner.phoneSummarySub')}</span>
            </span>
          </button>
        )}
        {studyEnabled && (
          <button
            type="button"
            role="menuitem"
            onClick={() => { setMenuOpen(false); onExportLog() }}
            className="flex min-h-[44px] w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-text-primary hover:bg-white/5"
          >
            <Download size={16} className="flex-shrink-0 text-text-secondary" aria-hidden />
            <span className="flex min-w-0 flex-col">
              <span className="font-semibold">{t('scanner.downloadReviewLog')}</span>
              <span className="text-[10px] text-text-muted">{t('scanner.phoneDownloadLogSub')}</span>
            </span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          disabled={deletePending || photoUploadsBlocking || actionBusy}
          title={photoUploadsBlocking ? t('scanner.discardBlockedPendingPhotos') : t('scanner.discardJob')}
          onClick={() => { setMenuOpen(false); onDiscard() }}
          className="flex min-h-[44px] w-full items-center gap-2.5 px-3 py-2 text-left text-sm text-brand-red-light hover:bg-brand-red/10 disabled:cursor-default disabled:opacity-60"
        >
          <Trash2 size={16} className="flex-shrink-0" aria-hidden />
          <span className="flex min-w-0 flex-col">
            <span className="font-semibold">{t('scanner.discardJob')}</span>
            <span className="text-[10px] text-text-muted">
              {photoUploadsBlocking ? t('scanner.discardBlockedPendingPhotos') : t('scanner.phoneDiscardSub')}
            </span>
          </span>
        </button>
      </div>
    </>
  ) : null

  if (summaryVisible) {
    const totals = buildScanSummary(items).counts
    const headerSub = [
      t('scanner.phoneCaptures').replace('{count}', String(items.length)),
      job.binder?.name,
    ].filter(Boolean).join(' · ')
    return (
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-bg-primary text-text-primary">
        <header className="flex flex-shrink-0 items-center gap-2 px-3 pb-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
          {finished ? (
            <span aria-hidden="true" className="grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl bg-white/5 text-green">
              <ReceiptText size={18} />
            </span>
          ) : (
            <button
              type="button"
              onClick={onCloseSummary}
              aria-label={t('scanner.phoneBackToReview')}
              title={t('scanner.phoneBackToReview')}
              className="grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl text-text-secondary hover:bg-white/5"
            >
              <X size={20} aria-hidden />
            </button>
          )}
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-[17px] font-extrabold leading-tight text-text-primary">
              {finished ? t('scanner.phoneScanComplete') : t('scanner.summaryTitle')}
            </h1>
            <p className="truncate text-[10px] leading-snug text-text-muted">{headerSub}</p>
          </div>
          {menuButtonNode}
        </header>
        {menuPopoverNode}
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 pb-4">
          {renderBanners()}
          {finished && (
            <div className="mb-3 flex flex-col items-center rounded-2xl border border-green/30 bg-gradient-to-b from-green/[0.14] to-green/[0.02] px-4 py-4 text-center">
              <span aria-hidden="true" className="mb-2 grid h-12 w-12 place-items-center rounded-full border border-green/50 bg-green/15 text-green">
                <Check size={24} />
              </span>
              <h2 className="text-xl font-extrabold tracking-tight text-text-primary">{t('scanner.phoneScanComplete')}</h2>
              <p className="mt-1 text-xs leading-relaxed text-text-secondary">
                {(job.binder ? t('scanner.phoneFinishedTo') : t('scanner.phoneFinishedCollection'))
                  .replace('{added}', String(totals.added))
                  .replace('{name}', job.binder?.name || '')
                  .replace('{kept}', String(totals.dismissed))}
                {job.binder?.binder_type === 'collection' && totals.added > 0 ? ` ${t('scanner.phoneFinishedPlace')}` : null}
              </p>
            </div>
          )}
          <ScanSummary
            phone
            items={items}
            t={t}
            reviewedAt={job?.reviewed_at || null}
            destination={job.binder || null}
            onReopen={onReopen}
            reopening={actionBusy}
          />
        </div>
        <footer className="flex-shrink-0 border-t border-border bg-bg-surface px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2.5">
          {undoBar ? <div className="mb-2">{undoBar}</div> : null}
          <div className="flex items-center gap-2">
            {finished ? (
              <Link to="/scans" className="btn-secondary min-h-[44px] flex-1 justify-center px-3 text-sm">
                {t('scanner.backToScans')}
              </Link>
            ) : (
              <button type="button" onClick={onCloseSummary}
                className="btn-secondary min-h-[44px] flex-1 justify-center px-3 text-sm">
                {t('scanner.phoneBackToReview')}
              </button>
            )}
            <Link to={destinationPath} className="btn-primary min-h-[44px] flex-1 justify-center px-3 text-sm">
              {destinationLabel}
            </Link>
          </div>
        </footer>
      </div>
    )
  }

  const tab = PHONE_TABS.find(entry => entry.key === currentTab) || PHONE_TABS[0]
  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-bg-primary text-text-primary">
      <header className="flex flex-shrink-0 items-center gap-1 px-2 pb-1.5 pt-[max(0.5rem,env(safe-area-inset-top))]">
        {selectMode ? (
          <button
            type="button"
            onClick={onToggleSelectMode}
            className="min-h-[44px] flex-shrink-0 rounded-xl px-2 text-xs font-semibold text-text-secondary hover:bg-white/5"
          >
            {t('common.cancel')}
          </button>
        ) : (
          <button
            type="button"
            onClick={onBack}
            aria-label={t('scanner.backToScans')}
            title={t('scanner.backToScans')}
            className="grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl text-text-secondary hover:bg-white/5"
          >
            <ArrowLeft size={20} aria-hidden />
          </button>
        )}
        <div className="flex min-w-0 flex-1 flex-col px-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <h1 className="truncate text-[17px] font-extrabold leading-tight tracking-[-0.02em] text-text-primary">
              {selectMode
                ? t('scanner.selectedCount').replace('{count}', String(selectedCount))
                : t('scanner.scanCardsMany').replace('{count}', String(job.total ?? items.length))}
            </h1>
            {!selectMode && job.binder && (
              <span className="inline-flex min-w-0 max-w-[52%] items-center gap-1 rounded-full border border-brand-red/30 bg-brand-red/10 px-1.5 py-0.5 text-[10px] font-semibold text-brand-red-light">
                {job.binder.binder_type === 'physical_deck'
                  ? <PackageCheck size={10} className="flex-shrink-0" aria-hidden />
                  : <BookOpen size={10} className="flex-shrink-0" aria-hidden />}
                <span className="truncate">{job.binder.name}</span>
              </span>
            )}
          </div>
          <p className="truncate text-[10px] leading-snug text-text-muted">
            {selectMode
              ? (selectedCount > 0 ? t('scanner.phoneSelectPrompt') : t('scanner.phoneSelectHint'))
              : [t('scanner.phoneReady'), shortExpiry].filter(Boolean).join(' · ')}
          </p>
        </div>
        {!selectMode && (
          <button
            type="button"
            onClick={onToggleSelectMode}
            aria-pressed={selectMode}
            className="flex min-h-[44px] flex-shrink-0 items-center gap-1 rounded-xl border border-border bg-bg-surface px-2.5 text-xs font-semibold text-text-secondary hover:border-brand-red/40"
          >
            <Check size={14} aria-hidden /> {t('scanner.selectMode')}
          </button>
        )}
        {menuButtonNode}
      </header>

      {menuPopoverNode}

      <nav
        role="tablist"
        aria-label={t('scanner.phoneReviewGroups')}
        onKeyDown={handleTabKeyDown}
        className="grid flex-shrink-0 grid-cols-5 gap-1.5 px-2.5 pb-2"
      >
        {PHONE_TABS.map(entry => {
          const count = counts[entry.key]
          const isActive = currentTab === entry.key
          return (
            <button
              key={entry.key}
              ref={node => { if (node) tabRefs.current[entry.key] = node }}
              type="button"
              role="tab"
              id={`scan-phone-tab-${entry.key}`}
              aria-selected={isActive}
              aria-controls={`scan-phone-panel-${entry.key}`}
              tabIndex={isActive ? 0 : -1}
              onClick={() => setActiveTab(entry.key)}
              className={`relative flex min-h-[58px] min-w-0 flex-col items-center justify-center gap-0.5 rounded-xl border px-0.5 py-1 text-center transition-colors ${
                isActive ? entry.active : 'border-border bg-bg-card'
              }`}
            >
              <span className={`text-base font-extrabold leading-none tabular-nums ${count > 0 ? 'text-text-primary' : 'text-text-muted'}`}>
                {count}
              </span>
              <span className="flex items-center gap-1 text-[9.5px] font-semibold leading-[1.15] text-text-secondary">
                <span className={`inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${entry.dot}`} aria-hidden="true" />
                <span className="max-w-full break-words">{t(entry.labelKey)}</span>
              </span>
              {isActive && <span aria-hidden="true" className={`absolute inset-x-2 bottom-0 h-0.5 rounded-full ${entry.dot}`} />}
            </button>
          )
        })}
      </nav>

      <main
        id={`scan-phone-panel-${tab.key}`}
        role="tabpanel"
        aria-labelledby={`scan-phone-tab-${tab.key}`}
        className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-3 pb-4"
      >
        {selectMode && (
          <div
            role="group"
            aria-label={t('scanner.phoneSelectionShortcuts')}
            className="mb-2.5 flex flex-wrap items-center gap-1.5"
          >
            <button type="button" onClick={onSelectAll}
              className="min-h-[44px] rounded-xl border border-border bg-bg-card px-2.5 text-[11px] font-semibold text-text-secondary">
              {`${t('scanner.selectAll')} (${items.filter(item => !item.resolved).length})`}
            </button>
            <button type="button" onClick={onSelectNone}
              className="min-h-[44px] rounded-xl border border-border bg-bg-card px-2.5 text-[11px] font-semibold text-text-secondary">
              {t('scanner.selectNone')}
            </button>
            <button type="button" onClick={onSelectUnresolved}
              className="min-h-[44px] rounded-xl border border-border bg-bg-card px-2.5 text-[11px] font-semibold text-text-secondary">
              {t('scanner.phoneUnresolvedOnly')}
            </button>
            {groups.autoApproved.length > 0 && (
              <button
                type="button"
                onClick={onSelectAutoApproved}
                aria-label={t('scanner.selectAutoApproved')}
                className="min-h-[44px] rounded-xl border border-border bg-bg-card px-2.5 text-[11px] font-semibold text-text-secondary"
              >
                {`${t('scanner.selectAutoApproved')} (${groups.autoApproved.length})`}
              </button>
            )}
            {selectOptionsForSelect.length > 1 && (
              <select
                value=""
                onChange={event => { if (event.target.value) onSelectSet(event.target.value) }}
                className="select min-h-[44px] !w-auto min-w-0 max-w-full text-[11px]"
                aria-label={t('scanner.selectSet')}
              >
                <option value="">{t('scanner.selectSet')}</option>
                {selectOptionsForSelect.map(option => (
                  <option key={option.key} value={option.key}>{option.label} ({option.count})</option>
                ))}
              </select>
            )}
            {bulkUndo && (
              <button type="button" onClick={onUndoBulk}
                className="min-h-[44px] rounded-xl border border-brand-red/40 bg-brand-red/10 px-2.5 text-[11px] font-semibold text-brand-red-light">
                {t('scanner.bulkUndo')}
              </button>
            )}
          </div>
        )}

        {renderBanners()}

        <section aria-labelledby={tab.headingId} className="min-w-0">
          {renderGroupContent(tab)}
        </section>
      </main>

      {renderBottomBar()}

      {bulkSheet && (
        <ScanPhoneBulkSheet
          t={t}
          job={job}
          selectedCount={selectedCount}
          addableSelectedCount={addableSelectedCount}
          focusSection={bulkSheet}
          onClose={() => setBulkSheet(null)}
          busy={busy}
          bulkCondition={bulkCondition}
          onBulkConditionChange={onBulkConditionChange}
          bulkVariant={bulkVariant}
          onBulkVariantChange={onBulkVariantChange}
          bulkPrintingDetails={bulkPrintingDetails}
          onBulkPrintingDetailsChange={onBulkPrintingDetailsChange}
          bulkClearPrintingDetails={bulkClearPrintingDetails}
          onBulkClearPrintingDetailsChange={onBulkClearPrintingDetailsChange}
          bulkDestination={bulkDestination}
          onBulkDestinationChange={onBulkDestinationChange}
          onRequestBulkApply={onRequestBulkApply}
          moveSelected={onMoveSelected}
          scanDefaults={scanDefaults}
          onChangeScanDefault={onChangeScanDefault}
          onRequestApplyDefaults={onRequestApplyDefaults}
          fileableLists={fileableLists}
          onAddSelected={() => {
            setBulkSheet(null)
            onAddSelected()
          }}
        />
      )}

      {fixItem && (
        <ScanPhoneFixSheet
          t={t}
          jobId={job.id}
          item={fixItem}
          jobTotal={job.total ?? items.length}
          onClose={() => setFixItemId(null)}
          onRetry={entry => onRetry(entry)}
          onDismiss={entry => { setFixItemId(null); onDismiss(entry) }}
          onCustomCard={entry => { setFixItemId(null); onCustomCard(entry) }}
          onFindCard={entry => { setFixItemId(null); onFindCard(entry) }}
          customCardHandled={customCardHandled(fixItem)}
          busy={busy}
          retryNow={retryNow}
        />
      )}
    </div>
  )
}
