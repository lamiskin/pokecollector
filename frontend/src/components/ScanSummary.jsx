import { Check, Copy, Flag, PackageCheck, X } from 'lucide-react'
import { buildScanSummary } from '../utils/scanSummary'

// What a batch became, after it has been processed: totals, the duplicates by
// card, and every flag grouped with its reason. Pure rendering of
// utils/scanSummary, which reads the outcome frozen at review time.

const GROUP_LABELS = {
  added: 'scanner.summaryGroupAdded',
  autoApproved: 'scanner.summaryGroupAutoApproved',
  owned: 'scanner.summaryGroupOwned',
  setAside: 'scanner.summaryGroupSetAside',
  needsReview: 'scanner.summaryGroupNeedsReview',
  failed: 'scanner.summaryGroupFailed',
  dismissed: 'scanner.summaryGroupDismissed',
  pending: 'scanner.summaryGroupPending',
  reviewed: 'scanner.summaryGroupReviewed',
}

export function scanSummaryCardLine(entry, t) {
  const card = [entry.name || t('scanner.summaryUnknownCard'), entry.number ? `#${entry.number}` : null]
    .filter(Boolean).join(' ')
  const filed = entry.result === 'added'
    ? [entry.variant, entry.condition, entry.quantity > 1 ? `×${entry.quantity}` : null].filter(Boolean).join(' · ')
    : null
  return { card, set: entry.set, filed }
}

function SummaryRows({ entries, t }) {
  return (
    <ul className="space-y-1.5">
      {entries.map(entry => {
        const { card, set, filed } = scanSummaryCardLine(entry, t)
        return (
          <li key={entry.id} className="flex flex-wrap items-baseline gap-x-2 text-xs">
            <span className={`flex-shrink-0 ${entry.result === 'added' ? 'text-emerald-400' : 'text-text-muted'}`}>
              {entry.result === 'added' ? <Check size={12} className="inline" /> : <X size={12} className="inline" />}
            </span>
            <span className="font-semibold text-text-primary">{card}</span>
            {set && <span className="text-text-muted">{set}</span>}
            {entry.duplicateOf && (
              <span className="rounded-full bg-brand-red/15 px-1.5 py-0.5 text-[10px] font-bold text-brand-red">
                {t('scanner.summaryDuplicateFlag')}
              </span>
            )}
            {filed && <span className="text-text-muted">{filed}</span>}
          </li>
        )
      })}
    </ul>
  )
}

export default function ScanSummary({ items, t, reviewedAt = null }) {
  const summary = buildScanSummary(items)
  const counts = [
    ['summaryAdded', summary.counts.added],
    ['summaryOwned', summary.counts.owned],
    ['summarySetAside', summary.counts.setAside],
    ['summaryNeedsReview', summary.counts.needsReview],
    ['summaryFailed', summary.counts.failed],
    ['summaryNotAdded', summary.counts.dismissed],
    ['summaryAwaitingReview', summary.counts.pending],
  ].filter(([, value]) => value > 0)
  return (
    <section aria-label={t('scanner.summaryTitle')} className="space-y-3 rounded-2xl border border-border bg-bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-bold text-text-primary">
          <PackageCheck size={16} className="text-brand-red" />
          {t('scanner.summaryTitle')}
        </h2>
        <span className="text-xs text-text-muted">
          {t('scanner.summaryTotal').replace('{count}', String(summary.total))}
          {reviewedAt ? ` · ${t('scanner.summaryReviewed')}` : ''}
        </span>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {counts.map(([key, value]) => (
          <span key={key} className="rounded-full bg-white/5 px-2.5 py-1 text-[11px] font-semibold text-text-secondary">
            {t(`scanner.${key}`).replace('{count}', String(value))}
          </span>
        ))}
      </div>

      {summary.duplicates.length > 0 && (
        <div className="space-y-2">
          <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-text-muted">
            <Copy size={12} /> {t('scanner.summaryDuplicates').replace('{count}', String(summary.counts.duplicateCards))}
          </h3>
          <ul className="space-y-1.5">
            {summary.duplicates.map(group => (
              <li key={group.key} className="text-xs">
                <span className="font-semibold text-text-primary">
                  {group.name || t('scanner.summaryUnknownCard')}
                  {group.number ? ` #${group.number}` : ''}
                </span>
                <span className="font-bold text-brand-red"> ×{group.copies.length}</span>
                {group.set && <span className="text-text-muted"> · {group.set}</span>}
                <span className="block text-[11px] text-text-muted">
                  {group.copies.map(entry => entry.result === 'added'
                    ? t('scanner.summaryCopyAdded')
                    : t('scanner.summaryCopyNotAdded')).join(' · ')}
                </span>
              </li>
            ))}
          </ul>
        </div>
      )}

      {Object.entries(summary.groups).filter(([, entries]) => entries.length > 0).map(([group, entries]) => (
        <div key={group} className="space-y-1.5">
          <h3 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-text-muted">
            <Flag size={12} /> {t(GROUP_LABELS[group] || GROUP_LABELS.reviewed).replace('{count}', String(entries.length))}
          </h3>
          <SummaryRows entries={entries} t={t} />
        </div>
      ))}
    </section>
  )
}
