import { Check, ChevronDown } from 'lucide-react'

// The compact row an answered SortGuide question folds into, mirroring the
// resolved ScanItemPanel row in the ordinary scan review. Reopening shows the
// full comparison or decision controls again.
export default function AnsweredSummary({
  thumbnail = null,
  title,
  subtitle = '',
  detail = '',
  onOpen,
  openLabel,
  dataAttribute = {},
  className = '',
}) {
  return (
    <div
      {...dataAttribute}
      className={`rounded-2xl border border-border bg-bg-card transition-colors hover:border-text-muted ${className}`}
    >
      <div className="flex min-h-14 w-full items-center gap-2 py-2 pl-3 pr-2">
        {thumbnail ? (
          <span className="flex-shrink-0">{thumbnail}</span>
        ) : null}
        <button
          type="button"
          onClick={onOpen}
          aria-label={openLabel}
          title={openLabel}
          aria-expanded="false"
          className="flex min-h-11 min-w-0 flex-1 items-center gap-3 text-left"
        >
          <span
            className="grid h-7 w-7 flex-shrink-0 place-items-center rounded-full border border-green/50 bg-green/15 text-green"
            aria-hidden="true"
          >
            <Check size={15} />
          </span>
          <span className="min-w-0 flex-1 space-y-0.5">
            <span className="block break-words text-sm font-semibold text-text-primary">
              {title}
            </span>
            {subtitle ? (
              <span className="block break-words text-xs text-text-secondary">{subtitle}</span>
            ) : null}
            {detail ? (
              <span className="block break-words text-[11px] text-text-muted">{detail}</span>
            ) : null}
          </span>
          <ChevronDown size={16} className="flex-shrink-0 text-text-muted" aria-hidden="true" />
        </button>
      </div>
    </div>
  )
}
