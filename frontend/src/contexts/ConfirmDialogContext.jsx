import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react'
import ConfirmDialog from '../components/ui/ConfirmDialog'
import { useSettings } from './SettingsContext'

const ConfirmDialogContext = createContext(null)

export function ConfirmDialogProvider({ children }) {
  const { t } = useSettings()
  const [request, setRequest] = useState(null)
  const [option, setOption] = useState(false)
  const resolveRef = useRef(null)

  // With `optionLabel` the dialog also shows a checkbox, and agreeing resolves
  // to `{ option }` with its state instead of `true`.
  const confirm = useCallback((options) => new Promise(resolve => {
    resolveRef.current?.(false)
    resolveRef.current = resolve
    setOption(options.optionChecked ?? true)
    setRequest(options)
  }), [])

  const close = useCallback((confirmed) => {
    const resolve = resolveRef.current
    resolveRef.current = null
    setRequest(null)
    resolve?.(confirmed || false)
  }, [])

  const value = useMemo(() => confirm, [confirm])

  return (
    <ConfirmDialogContext.Provider value={value}>
      {children}
      <ConfirmDialog
        isOpen={Boolean(request)}
        onClose={() => close(false)}
        onConfirm={() => close(request?.optionLabel ? { option } : true)}
        title={request?.title || request?.confirmLabel || t('common.delete')}
        message={request?.message || ''}
        details={request?.details}
        notes={request?.notes}
        confirmLabel={request?.confirmLabel || t('common.delete')}
        cancelLabel={request?.cancelLabel || t('common.cancel')}
        destructive={request?.destructive ?? true}
      >
        {request?.optionLabel && <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
          <input type="checkbox" className="h-4 w-4 shrink-0 accent-brand-red" checked={option} onChange={event => setOption(event.target.checked)} />
          {request.optionLabel}
        </label>}
      </ConfirmDialog>
    </ConfirmDialogContext.Provider>
  )
}

export function useConfirmDialog() {
  const confirm = useContext(ConfirmDialogContext)
  if (!confirm) throw new Error('useConfirmDialog must be used within ConfirmDialogProvider')
  return confirm
}
