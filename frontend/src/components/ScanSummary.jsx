import { Camera, Check, ChevronRight, Clock3, Copy, Flag, PackageCheck, ReceiptText, X } from 'lucide-react'
import { Link } from 'react-router-dom'
import CardImage from './CardImage'
import ScanReopenButton from './ScanReopenButton'
import { parseUtcTimestamp } from '../utils/localDate'
import { buildScanSummary } from '../utils/scanSummary'

// What a batch became, after it has been processed: the outcome ledger, the
// duplicate cards with each copy side by side, then every capture once under
// the reason it was handled that way. Pure rendering of utils/scanSummary,
// which reads the outcome frozen at review time.

const GROUP_LABELS = {
  autoApproved: 'scanner.summaryGroupLabelAutoApproved',
  owned: 'scanner.summaryGroupLabelOwned',
  setAside: 'scanner.summaryGroupLabelSetAside',
  needsReview: 'scanner.summaryGroupLabelNeedsReview',
  failed: 'scanner.summaryGroupLabelFailed',
  pending: 'scanner.summaryGroupLabelPending',
  reviewed: 'scanner.summaryGroupLabelReviewed',
}

const GROUP_HINTS = {
  autoApproved: 'scanner.summaryHintAutoApproved',
  owned: 'scanner.summaryHintOwned',
  setAside: 'scanner.summaryHintSetAside',
  needsReview: 'scanner.summaryHintNeedsReview',
  failed: 'scanner.summaryHintFailed',
  pending: 'scanner.summaryHintPending',
  reviewed: 'scanner.summaryHintReviewed',
}

const GROUP_TONES = {
  autoApproved: {
    dot: 'bg-green',
    group: 'border-green/30 bg-green/[0.055]',
  },
  setAside: {
    dot: 'bg-[#14b8a6]',
    group: 'border-[#14b8a6]/30 bg-[#14b8a6]/[0.055]',
  },
  owned: {
    dot: 'bg-[#8b5cf6]',
    group: 'border-[#8b5cf6]/[0.32] bg-[#8b5cf6]/[0.055]',
  },
  needsReview: {
    dot: 'bg-yellow',
    group: 'border-yellow/[0.28] bg-yellow/[0.045]',
  },
  failed: {
    dot: 'bg-brand-red-light',
    group: 'border-brand-red/[0.32] bg-brand-red/[0.055]',
  },
  pending: {
    dot: 'bg-text-secondary',
    group: 'border-border bg-white/[0.02]',
  },
  reviewed: {
    dot: 'bg-text-secondary',
    group: 'border-border bg-white/[0.02]',
  },
}

const NEUTRAL_TONE = GROUP_TONES.pending

// The ledger's order for the reason tally (zeroes stay visible).
const TALLY_GROUPS = ['autoApproved', 'needsReview', 'setAside', 'owned', 'failed']

// The detail list's order, matching the review page, then captures still
// waiting or from before summaries existed.
const DETAIL_GROUPS = ['autoApproved', 'setAside', 'owned', 'needsReview', 'failed', 'pending', 'reviewed']

export function scanSummaryCardLine(entry, t) {
  const name = entry.name || t('scanner.summaryUnknownCard')
  const number = entry.number ? `#${entry.number}` : null
  const card = [name, number].filter(Boolean).join(' ')
  const filed = Boolean(entry.filed)
  const filedText = filed
    ? [entry.variant, entry.condition, entry.quantity > 1 ? `×${entry.quantity}` : null].filter(Boolean).join(' · ')
    : null
  return { name, number, card, set: entry.set, filed, filedText }
}

// Small artwork tile for a capture or duplicate header. With no artwork (some
// promos, custom cards) a neutral bordered tile keeps the row aligned; the card
// name carries the meaning.
function CardThumb({ src, name }) {
  if (!src) {
    return (
      <span
        aria-hidden="true"
        className="block h-[34px] aspect-[2.5/3.5] flex-shrink-0 rounded border border-border bg-bg-card"
      />
    )
  }
  return (
    <span className="block h-[34px] aspect-[2.5/3.5] flex-shrink-0 overflow-hidden rounded bg-bg-surface">
      <CardImage src={src} alt={name || ''} className="h-full w-full object-cover" compactError />
    </span>
  )
}

function ReasonDot({ group }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-block h-[7px] w-[7px] flex-shrink-0 rounded-full ${(GROUP_TONES[group] || NEUTRAL_TONE).dot}`}
    />
  )
}

function OutcomeBadge({ result, t }) {
  if (result === 'added') {
    return (
      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-green/40 bg-green/[0.14] px-2 py-0.5 text-[10px] font-bold leading-[1.35] text-green">
        <Check size={10} strokeWidth={2.5} aria-hidden="true" />
        {t('scanner.summaryOutcomeAdded')}
      </span>
    )
  }
  if (result === 'pending') {
    return (
      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-yellow/[0.35] bg-yellow/[0.1] px-2 py-0.5 text-[10px] font-bold leading-[1.35] text-yellow">
        <Clock3 size={10} strokeWidth={2.5} aria-hidden="true" />
        {t('scanner.summaryOutcomePending')}
      </span>
    )
  }
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-white/10 bg-white/[0.045] px-2 py-0.5 text-[10px] font-bold leading-[1.35] text-text-secondary">
      <X size={10} strokeWidth={2.5} aria-hidden="true" />
      {t('scanner.summaryOutcomeNotAdded')}
    </span>
  )
}

function FiledPill({ entry, t }) {
  const { filed, filedText } = scanSummaryCardLine(entry, t)
  if (!filed) {
    return (
      <span
        title={t('scanner.summaryNotFiledTitle')}
        className="inline-flex items-center whitespace-nowrap rounded-full border border-dashed border-border bg-transparent px-2 py-0.5 text-[10px] font-semibold leading-[1.4] text-text-secondary"
      >
        {t('scanner.summaryNotFiled')}
      </span>
    )
  }
  return (
    <span
      title={t('scanner.summaryFiledTitle')}
      className="inline-flex items-center whitespace-nowrap rounded-full border border-white/10 bg-white/[0.06] px-2 py-0.5 text-[10px] font-semibold leading-[1.4] text-text-secondary"
    >
      {filedText || t('scanner.summaryFiled')}
    </span>
  )
}

function DuplicateFlag({ t }) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-brand-red/[0.38] bg-brand-red/[0.14] px-1.5 py-0.5 text-[10px] font-extrabold leading-[1.4] text-brand-red-light">
      <Copy size={10} aria-hidden="true" />
      {t('scanner.summaryDuplicateBadge')}
    </span>
  )
}

function MultipleCopiesFlag({ t }) {
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-brand-red/[0.38] bg-brand-red/[0.14] px-1.5 py-0.5 text-[10px] font-extrabold leading-[1.4] text-brand-red-light">
      <Copy size={10} aria-hidden="true" />
      {t('scanner.summaryMultipleCopiesBadge')}
    </span>
  )
}

function PossibleMatchFlag({ t }) {
  return (
    <span className="inline-flex items-center whitespace-nowrap rounded-full border border-yellow/[0.35] bg-yellow/[0.1] px-1.5 py-0.5 text-[10px] font-bold leading-[1.4] text-yellow">
      {t('scanner.summaryPossibleMatch')}
    </span>
  )
}

function MiniReason({ entry, t }) {
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-white/[0.04] px-2 py-0.5 text-[10px] font-semibold leading-[1.4] text-text-secondary">
      <ReasonDot group={entry.group} />
      {t(GROUP_LABELS[entry.group] || GROUP_LABELS.reviewed)}
    </span>
  )
}

function OutcomeCell({ labelKey, sub, value, dotClass, phone = false }) {
  if (phone) {
    return (
      <div className="h-full min-w-0 px-2.5 py-3">
        <div className="flex items-start gap-1 text-[9px] font-black uppercase leading-[1.35] tracking-[0.1em] text-text-secondary">
          <span aria-hidden="true" className={`mt-[3px] inline-block h-1.5 w-1.5 flex-shrink-0 rounded-full ${dotClass}`} />
          {labelKey}
        </div>
        <div className="mt-1.5 text-[27px] font-extrabold leading-none tracking-[-0.04em] tabular-nums text-text-primary">{value}</div>
        <div className="mt-1 text-[10px] leading-snug text-text-muted">{sub}</div>
      </div>
    )
  }
  return (
    <div className="min-w-0 px-4 py-3.5 max-[420px]:grid max-[420px]:grid-cols-[minmax(0,1fr)_auto] max-[420px]:items-center max-[420px]:gap-x-3 max-[420px]:gap-y-0.5 max-[420px]:px-3 max-[420px]:py-3">
      {/* The separating borders are drawn by the parent's grid children. */}
      <div className="flex items-center gap-1.5 text-[10px] font-black uppercase leading-[1.35] tracking-[0.16em] text-text-secondary max-[420px]:gap-1 max-[420px]:text-[9px] max-[420px]:tracking-[0.03em]">
        <span aria-hidden="true" className={`inline-block h-[7px] w-[7px] flex-shrink-0 rounded-full max-[420px]:h-1.5 max-[420px]:w-1.5 ${dotClass}`} />
        {labelKey}
      </div>
      <div className="mt-1.5 text-[1.9rem] font-extrabold leading-none tracking-[-0.04em] tabular-nums text-text-primary max-[420px]:col-start-2 max-[420px]:row-span-2 max-[420px]:row-start-1 max-[420px]:mt-0 max-[420px]:text-[1.65rem]">
        {value}
      </div>
      <div className="mt-1.5 text-[11px] leading-[1.4] text-text-secondary max-[420px]:col-start-1 max-[420px]:mt-px max-[420px]:text-[10px]">
        {sub}
      </div>
    </div>
  )
}

function TallyPill({ group, count, t }) {
  const tone = GROUP_TONES[group] || NEUTRAL_TONE
  const label = t(GROUP_LABELS[group] || GROUP_LABELS.reviewed)
  const zero = count === 0
  return (
    <span
      className={[
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-semibold leading-[1.35] text-text-secondary max-[420px]:text-[10px]',
        zero ? 'border-dashed border-border bg-transparent' : 'border-border bg-white/[0.03]',
      ].join(' ')}
    >
      <ReasonDot group={group} />
      {label}{' '}
      <b className={`font-extrabold tabular-nums ${zero ? 'text-text-secondary' : 'text-text-primary'}`}>{count}</b>
    </span>
  )
}

function DuplicateCard({ group, t, onReopen, reopening }) {
  const name = group.name || t('scanner.summaryUnknownCard')
  const firstCopy = group.copies[0]
  return (
    <article className="rounded-2xl border border-brand-red/[0.22] bg-gradient-to-b from-brand-red/[0.055] to-white/[0.018] p-3 sm:p-3.5">
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <CardThumb src={firstCopy?.image} name={name} />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
              <h4 className="text-base font-extrabold leading-[1.3] text-text-primary">
                {name}
              </h4>
              {group.number && (
                <span className="font-mono text-xs font-semibold leading-[1.3] tracking-[0.01em] text-brand-red-light">
                  #{group.number}
                </span>
              )}
              <MultipleCopiesFlag t={t} />
              {group.copies.every(copy => copy.possibleMatch) && <PossibleMatchFlag t={t} />}
            </div>
            {group.set && (
              <p className="mt-0.5 text-[11px] leading-[1.4] text-text-secondary">{group.set}</p>
            )}
          </div>
        </div>
        <div
          role="group"
          aria-label={t('scanner.summaryCopiesCapturedAria').replace('{count}', String(group.copies.length))}
          className="flex flex-shrink-0 items-baseline gap-1 text-text-primary"
        >
          <span aria-hidden="true" className="text-[13px] font-extrabold text-brand-red-light">×</span>
          <strong className="text-[1.35rem] font-extrabold leading-none tracking-[-0.03em]">
            {group.copies.length}
          </strong>
          <span className="text-[11px] text-text-secondary">{t('scanner.summaryCopies')}</span>
        </div>
      </div>

      <ol
        aria-label={t('scanner.summaryWhatHappenedToEachCopy')}
        className="grid grid-cols-1 gap-2 sm:grid-cols-2"
      >
        {group.copies.map(copy => {
          const copyTone = copy.result === 'added'
            ? 'border-green/25 bg-green/[0.055]'
            : copy.group === 'setAside'
              ? 'border-[#14b8a6]/[0.28] bg-[#14b8a6]/[0.055]'
              : 'border-border bg-white/[0.025]'
          return (
            <li
              key={copy.id ?? copy.copyNumber}
              className={`min-w-0 rounded-xl border px-3 py-2.5 ${copyTone}`}
            >
              <div className="mb-2 flex flex-wrap items-center justify-between gap-1.5">
                <span className="text-[10px] font-black uppercase leading-[1.35] tracking-[0.16em] text-text-secondary">
                  {t('scanner.summaryCopy').replace('{number}', String(copy.copyNumber))}
                </span>
                <OutcomeBadge result={copy.result} t={t} />
              </div>
              <div className="flex flex-wrap items-center gap-1.5 text-[11px] leading-[1.4] text-text-secondary">
                {copy.result === 'added' ? (
                  <>
                    <FiledPill entry={copy} t={t} />
                    <MiniReason entry={copy} t={t} />
                    {copy.possibleMatch && <PossibleMatchFlag t={t} />}
                    {copy.duplicateOf && <DuplicateFlag t={t} />}
                  </>
                ) : (
                  <>
                    <MiniReason entry={copy} t={t} />
                    {copy.possibleMatch && <PossibleMatchFlag t={t} />}
                    {copy.duplicateOf && <DuplicateFlag t={t} />}
                    <FiledPill entry={copy} t={t} />
                  </>
                )}
              </div>
              {onReopen && copy.canReopen && (
                <div className="mt-2 flex justify-end">
                  <ScanReopenButton
                    result={copy.result}
                    name={copy.name || name}
                    canReopen={copy.canReopen}
                    onReopen={() => onReopen(copy)}
                    disabled={reopening}
                    t={t}
                  />
                </div>
              )}
            </li>
          )
        })}
      </ol>
    </article>
  )
}

function CaptureRow({ entry, t, onReopen, reopening }) {
  const { name, number, set } = scanSummaryCardLine(entry, t)
  const meta = []
  if (set) meta.push(<span key="set">{set}</span>)
  if (entry.copyCount > 1) {
    meta.push(
      <span key="copy">
        {t('scanner.summaryCopyOf')
          .replace('{number}', String(entry.copyNumber))
          .replace('{total}', String(entry.copyCount))}
      </span>,
    )
  }
  meta.push(<FiledPill key="filed" entry={entry} t={t} />)
  const sequence = entry.sequence == null ? '' : String(entry.sequence).padStart(2, '0')

  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-2.5 rounded-xl border border-border bg-[#08080f]/[0.3] py-2.5 pl-3 pr-2.5 max-[420px]:grid-cols-[auto_minmax(0,1fr)] max-[420px]:gap-2">
      <div className="flex flex-shrink-0 items-center gap-2 max-[420px]:gap-1.5">
        <CardThumb src={entry.image} name={name} />
        <span
          aria-label={t('scanner.summaryCaptureAria').replace('{number}', String(entry.sequence ?? ''))}
          className="grid h-6 w-6 place-items-center rounded-lg border border-border bg-white/[0.045] font-mono text-[10px] font-bold leading-none tabular-nums text-text-secondary max-[420px]:h-[22px] max-[420px]:w-[22px] max-[420px]:rounded-[7px] max-[420px]:text-[9px]"
        >
          {sequence}
        </span>
      </div>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="text-sm font-bold leading-[1.35] text-text-primary max-[420px]:text-[13px]">{name}</span>
          {number && (
            <span className="font-mono text-[11px] font-semibold leading-[1.3] tracking-[0.01em] text-brand-red-light">
              {number}
            </span>
          )}
          {entry.possibleMatch && <PossibleMatchFlag t={t} />}
          {entry.duplicateOf && <DuplicateFlag t={t} />}
        </div>
        <div className="mt-1 flex flex-wrap items-center gap-x-[7px] gap-y-1 text-[11px] leading-[1.45] text-text-secondary max-[420px]:mt-[3px] max-[420px]:gap-x-1.5 max-[420px]:text-[10px]">
          {meta.flatMap((node, index) => (
            index === 0
              ? [node]
              : [<span key={`sep-${index}`} aria-hidden="true" className="text-text-muted">·</span>, node]
          ))}
        </div>
      </div>
      <div className="flex flex-col items-end gap-1 justify-self-end max-[420px]:col-start-2 max-[420px]:mt-0.5 max-[420px]:justify-self-start">
        <OutcomeBadge result={entry.result} t={t} />
        <ScanReopenButton
          result={entry.result}
          name={name}
          canReopen={entry.canReopen}
          onReopen={onReopen ? () => onReopen(entry) : null}
          disabled={reopening}
          t={t}
        />
      </div>
    </li>
  )
}

export default function ScanSummary({ items, t, reviewedAt = null, destination = null, onReopen = null, reopening = false, phone = false }) {
  const summary = buildScanSummary(items)
  const destinationPath = destination?.id == null
    ? '/collection'
    : destination.binder_type === 'physical_deck'
      ? `/decks/${destination.id}`
      : `/binders/${destination.id}`
  const destinationLink = destination?.id == null
    ? t('scanner.summaryOpenCollection')
    : t('scanner.summaryOpenDestination').replace('{name}', destination.name)
  const reviewedDate = reviewedAt ? parseUtcTimestamp(reviewedAt) : Number.NaN
  const reviewedLabel = Number.isFinite(reviewedDate)
    ? `${new Date(reviewedDate).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })} · ${new Date(reviewedDate).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`
    : (reviewedAt ? String(reviewedAt) : null)
  const pendingSub = summary.counts.pending > 0
    ? t('scanner.summaryOutcomePendingSub').replace('{count}', String(summary.counts.pending))
    : t('scanner.summaryOutcomePendingNone')
  const tallyGroups = summary.groups.reviewed.length
    ? [...TALLY_GROUPS, 'reviewed']
    : TALLY_GROUPS
  const listedCount = DETAIL_GROUPS.reduce((sum, key) => sum + summary.groups[key].length, 0)
  const extraLabel = summary.counts.duplicateExtra === 1
    ? t('scanner.summaryDuplicateExtraOne')
    : t('scanner.summaryDuplicateExtraMany').replace('{count}', String(summary.counts.duplicateExtra))

  return (
    <section
      aria-label={t('scanner.summaryTitle')}
      className="overflow-hidden rounded-2xl border border-border bg-bg-surface text-text-primary"
    >
      {phone ? (
        <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 border-b border-border px-3 py-2.5">
          <span aria-hidden="true" className="grid h-9 w-9 flex-shrink-0 place-items-center rounded-xl border border-brand-red/[0.28] bg-brand-red/[0.12] text-brand-red-light">
            <ReceiptText size={17} />
          </span>
          <div className="mr-auto min-w-0">
            <p className="text-[9px] font-black uppercase leading-[1.3] tracking-[0.16em] text-text-muted">{t('scanner.summaryEyebrow')}</p>
            <h2 className="text-[15px] font-extrabold leading-tight text-text-primary">{t('scanner.phoneSummaryWhatHappened')}</h2>
          </div>
          <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border border-border bg-white/[0.035] px-2 py-0.5 text-[10px] font-semibold text-text-secondary">
            <Camera size={11} aria-hidden="true" />
            {t('scanner.summaryCapturesScanned').replace('{count}', String(summary.total))}
          </span>
          {reviewedLabel && (
            <span className="inline-flex w-full items-center gap-1 text-[10px] font-semibold text-text-muted">
              <Clock3 size={11} aria-hidden="true" />
              {t('scanner.summaryReviewedAt').replace('{date}', reviewedLabel)}
            </span>
          )}
        </header>
      ) : (
      <header className="flex flex-wrap items-center gap-x-3.5 gap-y-2.5 border-b border-border px-4 py-4 sm:px-6 sm:py-[18px]">
        <div className="mr-auto flex min-w-0 items-center gap-3">
          <span
            aria-hidden="true"
            className="grid h-9 w-9 flex-shrink-0 place-items-center rounded-xl border border-brand-red/[0.28] bg-brand-red/[0.12] text-brand-red-light max-[420px]:h-[34px] max-[420px]:w-[34px] max-[420px]:rounded-[11px]"
          >
            <PackageCheck size={18} />
          </span>
          <div className="min-w-0">
            <p className="text-[9px] font-black uppercase leading-[1.3] tracking-[0.16em] text-text-secondary">
              {t('scanner.summaryEyebrow')}
            </p>
            <h2 className="mt-0.5 text-base font-bold leading-[1.3] text-text-primary">
              {t('scanner.summaryTitle')}
            </h2>
          </div>
        </div>

        <div className="flex w-full flex-wrap items-center gap-1.5 max-[420px]:order-3 sm:w-auto">
          <span className="inline-flex min-h-[26px] items-center gap-[5px] whitespace-nowrap rounded-full border border-border bg-white/[0.035] px-2 py-0.5 text-[11px] font-semibold leading-tight text-text-secondary">
            <Camera size={12} aria-hidden="true" className="opacity-80" />
            {t('scanner.summaryCapturesScanned').replace('{count}', String(summary.total))}
          </span>
          {reviewedLabel && (
            <span className="inline-flex min-h-[26px] items-center gap-[5px] whitespace-nowrap rounded-full border border-border bg-white/[0.035] px-2 py-0.5 text-[11px] font-semibold leading-tight text-text-secondary">
              <Clock3 size={12} aria-hidden="true" className="opacity-80" />
              {t('scanner.summaryReviewedAt').replace('{date}', reviewedLabel)}
            </span>
          )}
        </div>
      </header>
      )}

      <div className={phone ? 'flex flex-col gap-3 p-2.5' : 'flex flex-col gap-[18px] px-4 py-4 sm:gap-[22px] sm:px-6 sm:py-5'}>
        <section aria-label={t('scanner.summaryOutcomeRegion')} className="overflow-hidden rounded-2xl border border-border bg-[#08080f]/[0.34]">
          <div className={phone ? 'grid grid-cols-3' : 'grid grid-cols-3 max-[420px]:grid-cols-1'}>
            <OutcomeCell
              phone={phone}
              labelKey={t('scanner.summaryOutcomeAdded')}
              sub={t('scanner.summaryOutcomeAddedSub')}
              value={summary.counts.added}
              dotClass="bg-green"
            />
            <div className={phone ? 'border-l border-border' : 'border-l border-border max-[420px]:border-l-0 max-[420px]:border-t'}>
              <OutcomeCell
                phone={phone}
                labelKey={t('scanner.summaryOutcomeNotAdded')}
                sub={t('scanner.summaryOutcomeNotAddedSub')}
                value={summary.counts.dismissed}
                dotClass="bg-text-secondary"
              />
            </div>
            <div className={phone ? 'border-l border-border' : 'border-l border-border max-[420px]:border-l-0 max-[420px]:border-t'}>
              <OutcomeCell
                phone={phone}
                labelKey={t('scanner.summaryOutcomePending')}
                sub={pendingSub}
                value={summary.counts.pending}
                dotClass="bg-yellow"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-border bg-white/[0.018] px-3.5 py-2.5 max-[420px]:gap-x-2.5 max-[420px]:gap-y-[7px] max-[420px]:px-3 max-[420px]:py-2.5">
            <div className="flex min-w-[98px] flex-shrink-0 flex-col max-[420px]:basis-full max-[420px]:flex-row max-[420px]:items-baseline max-[420px]:gap-1.5">
              <strong className="text-[10px] font-black uppercase leading-[1.35] tracking-[0.16em] text-text-secondary">
                {t('scanner.summaryReasonGroup')}
              </strong>
              <span className="mt-0.5 text-[10px] leading-[1.35] text-text-secondary max-[420px]:mt-0">
                {t('scanner.summaryReasonGroupSub')}
              </span>
            </div>
            <div className="flex flex-1 flex-wrap gap-1.5 max-[420px]:basis-full max-[420px]:gap-[5px]">
              {tallyGroups.map(group => (
                <TallyPill key={group} group={group} count={summary.groups[group].length} t={t} />
              ))}
            </div>
          </div>

          <p className="border-t border-border bg-white/[0.012] px-3.5 py-2.5 text-[11px] leading-normal text-text-secondary max-[420px]:px-3 max-[420px]:py-2 max-[420px]:text-[10px]">
            {t('scanner.summaryOutcomeNote')}
          </p>

          {summary.counts.added > 0 && phone && (
            <div className="flex items-center gap-2 border-t border-border bg-white/[0.025] py-2 pl-3 pr-2.5">
              <p className="min-w-0 flex-1 text-[11px] leading-snug text-text-secondary">
                <b className="block text-xs text-text-primary">{destinationLink}</b>
                {destination?.id != null ? t('scanner.summaryDestinationNote') : null}
              </p>
              <Link to={destinationPath} aria-label={destinationLink} className="btn-secondary min-h-[44px] flex-shrink-0 justify-center px-3 text-xs">
                {t('scanner.phoneOpen')}
              </Link>
            </div>
          )}
          {summary.counts.added > 0 && !phone && (
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-border bg-white/[0.025] px-3.5 py-2.5 max-[420px]:px-3 max-[420px]:py-2">
              <Link
                to={destinationPath}
                className="inline-flex items-center gap-1 text-[11px] font-bold text-brand-red-light hover:text-text-primary max-[420px]:text-[10px]"
              >
                {destinationLink}
              </Link>
              {destination?.id != null && (
                <span className="text-[10px] leading-snug text-text-secondary">
                  {t('scanner.summaryDestinationNote')}
                </span>
              )}
            </div>
          )}
        </section>

        {summary.duplicates.length > 0 && (
          <section aria-label={t('scanner.summaryDuplicateRegion')}>
            <div className="mb-2.5 flex flex-wrap items-start justify-between gap-x-3.5 gap-y-1">
              <div className="flex min-w-0 items-center gap-2">
                <Copy size={14} aria-hidden="true" className="text-text-secondary" />
                <h3 className="text-sm font-bold leading-[1.35] text-text-primary">
                  {t('scanner.summaryDuplicateRegion')}
                </h3>
                <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-border bg-bg-elevated px-1.5 text-[10px] font-extrabold leading-none tabular-nums text-text-secondary">
                  {summary.counts.duplicateCards}
                </span>
              </div>
              <p className="pt-0.5 text-[11px] leading-[1.45] text-text-secondary">{extraLabel}</p>
            </div>
            <div className="space-y-2.5">
              {summary.duplicates.map(group => (
                <DuplicateCard key={group.key} group={group} t={t} onReopen={onReopen} reopening={reopening} />
              ))}
            </div>
          </section>
        )}

        <section aria-label={t('scanner.summaryCapturesByReasonRegion')}>
          <div className="mb-2.5 flex flex-wrap items-start justify-between gap-x-3.5 gap-y-1">
            <div className="flex min-w-0 items-center gap-2">
              <Flag size={14} aria-hidden="true" className="text-text-secondary" />
              <h3 className="text-sm font-bold leading-[1.35] text-text-primary">
                {t('scanner.summaryCapturesByReasonRegion')}
              </h3>
              <span className="inline-flex h-5 min-w-5 items-center justify-center rounded-full border border-border bg-bg-elevated px-1.5 text-[10px] font-extrabold leading-none tabular-nums text-text-secondary">
                {listedCount}
              </span>
            </div>
            <p className="pt-0.5 text-[11px] leading-[1.45] text-text-secondary">
              {t('scanner.summaryCapturesListedNote')}
            </p>
          </div>

          <div className="flex flex-col gap-2.5">
            {DETAIL_GROUPS.filter(group => summary.groups[group].length > 0).map(group => {
              const tone = GROUP_TONES[group] || NEUTRAL_TONE
              const label = t(GROUP_LABELS[group] || GROUP_LABELS.reviewed)
              const entries = summary.groups[group]
              const rows = (
                <ul className="flex flex-col gap-1.5">
                  {entries.map(entry => (
                    <CaptureRow key={entry.id} entry={entry} t={t} onReopen={onReopen} reopening={reopening} />
                  ))}
                </ul>
              )
              if (phone) {
                return (
                  <section
                    key={group}
                    aria-label={t('scanner.summaryGroupCapturesAria').replace('{group}', label)}
                    className={`overflow-hidden rounded-2xl border ${tone.group}`}
                  >
                    <details className="group">
                      <summary className="flex min-h-[48px] cursor-pointer list-none items-center gap-2 px-2.5 py-1.5">
                        <ReasonDot group={group} />
                        <h4 className="whitespace-nowrap text-xs font-extrabold text-text-primary">{label}</h4>
                        <span className="rounded-full bg-white/[0.08] px-1.5 text-[10px] font-extrabold leading-[1.6] tabular-nums text-text-secondary">
                          {entries.length}
                        </span>
                        <span className="ml-auto text-right text-[10px] leading-snug text-text-muted">
                          {t(GROUP_HINTS[group] || GROUP_HINTS.reviewed)}
                        </span>
                        <ChevronRight size={14} aria-hidden="true" className="flex-shrink-0 text-text-muted transition-transform group-open:rotate-90" />
                      </summary>
                      <div className="px-2 pb-2">{rows}</div>
                    </details>
                  </section>
                )
              }
              return (
                <section
                  key={group}
                  aria-label={t('scanner.summaryGroupCapturesAria').replace('{group}', label)}
                  className={`rounded-2xl border p-2.5 sm:p-3 ${tone.group}`}
                >
                  <header className="mb-2 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5 px-0.5">
                    <div className="inline-flex items-center gap-1.5">
                      <ReasonDot group={group} />
                      <h4 className="text-[13px] font-bold leading-[1.35] text-text-primary">{label}</h4>
                      <span className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-white/[0.07] px-1.5 text-[10px] font-extrabold leading-none tabular-nums text-text-secondary">
                        {entries.length}
                      </span>
                    </div>
                    <p className="text-[11px] leading-[1.45] text-text-secondary">
                      {t(GROUP_HINTS[group] || GROUP_HINTS.reviewed)}
                    </p>
                  </header>
                  {rows}
                </section>
              )
            })}
          </div>
        </section>
      </div>

      <p className="border-t border-border px-4 py-3 text-[11px] leading-normal text-text-muted sm:px-6">
        {t('scanner.summaryRetentionNote')}
      </p>
    </section>
  )
}
