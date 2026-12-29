import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useDialogBehavior } from './ui/dialogBehavior'

// A bottom sheet for the phone review: one of the compare, bulk-edit or
// failed-card sheets. It owns the modal dialog semantics (focus trap, Escape,
// focus restore) and leaves the layout to its caller so the sheet header,
// scrolling body and pinned footer do not overlap.
export default function ScanPhoneSheet({
  label,
  onClose,
  children,
  busy = false,
  onKeyDown,
  className = '',
}) {
  const { dialogRef, onDialogKeyDown } = useDialogBehavior(true, () => {
    if (!busy) onClose?.()
  })

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previousOverflow }
  }, [])

  return createPortal(
    <div
      className="fixed inset-0 z-[350] flex items-end justify-center bg-black/70 sm:items-center sm:p-4"
      onClick={event => {
        if (event.target !== event.currentTarget || busy) return
        onClose?.()
      }}
    >
      <section
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={event => {
          onKeyDown?.(event)
          if (!event.defaultPrevented) onDialogKeyDown(event)
        }}
        onClick={event => event.stopPropagation()}
        className={`flex max-h-[94dvh] w-full max-w-lg flex-col overflow-hidden rounded-t-2xl border-t border-border bg-bg-surface shadow-2xl sm:rounded-2xl sm:border ${className}`}
      >
        <span aria-hidden="true" className="mx-auto mt-2 block h-1 w-10 flex-shrink-0 rounded-full bg-white/20" />
        {children}
      </section>
    </div>,
    document.body,
  )
}
