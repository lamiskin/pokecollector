import { Loader2, X } from 'lucide-react'
import { useSettings } from '../contexts/SettingsContext'

// Why a scan was dismissed; asked only with Debug Mode on, for the scan corpus.
export const DISMISS_REASONS = ['bad_photo', 'duplicate', 'not_wanted', 'other']

export default function ScanUndoBar({
  action,
  progress = null,
  busy = false,
  debugMode = false,
  onUndo,
  onClose,
  onReason,
  phone = false,
}) {
  const { t } = useSettings()
  if (!action) return null
  const count = action.items.length
  const actionLabel = action.kind === 'add'
    ? (count === 1 ? t('scanner.undoAddedOne') : t('scanner.undoAddedMany').replace('{count}', String(count)))
    : (count === 1 ? t('scanner.undoDismissedOne') : t('scanner.undoDismissedMany').replace('{count}', String(count)))
  const label = progress
    ? t('scanner.undoingProgress')
      .replace('{done}', String(progress.done))
      .replace('{count}', String(progress.count))
    : (action.failureText || actionLabel)
  return (
    <div
      role="status"
      aria-live="polite"
      className={`flex w-full min-w-0 flex-wrap items-center gap-2 rounded-2xl border border-border bg-bg-elevated text-text-primary shadow-lg ${
        phone ? 'py-1 pl-3.5 pr-1.5 text-xs font-semibold' : 'px-3 py-2 text-sm'
      }`}
    >
      <span className="min-w-0 flex-1 basis-32">{label}</span>
      {debugMode && action.kind === 'dismiss' && (
        <select
          value={action.reason || ''}
          onChange={event => onReason?.(event.target.value)}
          disabled={busy}
          aria-label={t('scanner.dismissWhy')}
          className="select h-11 min-w-36 text-xs"
        >
          <option value="">{t('scanner.dismissReasonOptional')}</option>
          {DISMISS_REASONS.map(reason => (
            <option key={reason} value={reason}>{t(`scanner.dismissReason_${reason}`)}</option>
          ))}
        </select>
      )}
      <button
        type="button"
        onClick={onUndo}
        disabled={busy}
        className={`${phone
          ? 'inline-flex items-center gap-1 rounded-xl border border-brand-red/40 bg-brand-red/15 font-extrabold text-brand-red-light'
          : 'btn-secondary'} min-h-[45px] min-w-[45px] justify-center px-3 py-2 text-xs disabled:cursor-default disabled:opacity-60`}
      >
        {progress && busy ? <Loader2 size={14} className="animate-spin" aria-hidden /> : null}
        {t('scanner.undoAction')}
      </button>
      <button
        type="button"
        onClick={onClose}
        disabled={busy}
        aria-label={t('scanner.undoDismiss')}
        title={t('scanner.undoDismiss')}
        className="btn-ghost min-h-[45px] min-w-[45px] justify-center p-0 disabled:cursor-default disabled:opacity-60"
      >
        <X size={16} aria-hidden />
      </button>
    </div>
  )
}
