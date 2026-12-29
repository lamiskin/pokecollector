import { RotateCcw } from 'lucide-react'

// Small 44px action for a resolved scan the server says can be reopened:
// "Restore" for a dismissal, "Undo add" for a scan add that has an undo
// record. The accessible name always names the card.
export default function ScanReopenButton({
  result,
  name,
  canReopen,
  onReopen,
  disabled = false,
  t,
  className = '',
}) {
  if (!canReopen || !onReopen) return null
  const added = result === 'added'
  const label = added ? t('scanner.undoAdd') : t('scanner.restoreScan')
  const accessibleName = name ? `${label}: ${name}` : label
  return (
    <button
      type="button"
      onClick={onReopen}
      disabled={disabled}
      aria-label={accessibleName}
      title={accessibleName}
      className={`btn-ghost min-h-[45px] min-w-[45px] justify-center px-3 py-2 text-xs disabled:cursor-default disabled:opacity-60 ${className}`}
    >
      <RotateCcw size={14} aria-hidden /> {label}
    </button>
  )
}
