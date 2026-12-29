import { useEffect, useId, useRef } from 'react'
import { Plus, X } from 'lucide-react'
import PrintingDetailSelector from './PrintingDetailSelector'
import ScanPhoneSheet from './ScanPhoneSheet'
import { CARD_VARIANTS } from '../utils/cardVariants'
import { SCAN_CONDITIONS } from '../utils/scanDefaults'
import { DESTINATION_JOB, DESTINATION_NONE } from '../utils/scanGroups'

function SectionTitle({ children }) {
  return <h3 className="text-xs font-bold text-text-primary">{children}</h3>
}

function FieldLabel({ htmlFor, children }) {
  return (
    <label htmlFor={htmlFor} className="mb-1 block text-[10px] font-black uppercase tracking-[0.14em] text-text-muted">
      {children}
    </label>
  )
}

export default function ScanPhoneBulkSheet({
  t, job, selectedCount, addableSelectedCount, focusSection,
  onClose, busy,
  bulkCondition, onBulkConditionChange, bulkVariant, onBulkVariantChange,
  bulkPrintingDetails, onBulkPrintingDetailsChange,
  bulkClearPrintingDetails, onBulkClearPrintingDetailsChange,
  bulkDestination, onBulkDestinationChange,
  onRequestBulkApply, moveSelected,
  scanDefaults, onChangeScanDefault, onRequestApplyDefaults,
  fileableLists, onAddSelected,
}) {
  const prefix = useId()
  const fieldsRef = useRef(null)
  const destRef = useRef(null)

  useEffect(() => {
    const node = focusSection === 'dest' ? destRef.current : fieldsRef.current
    node?.scrollIntoView({ block: 'start' })
  }, [focusSection])

  const moveHint = selectedCount === 1
    ? t('scanner.phoneMoveHintOne')
    : t('scanner.phoneMoveHintMany').replace('{count}', String(selectedCount))
  const scanListNote = bulkDestination === DESTINATION_JOB && job.binder?.name
    ? ` ${t('scanner.phoneMoveHintScanList').replace('{name}', job.binder.name)}`
    : ''

  return (
    <ScanPhoneSheet label={t('scanner.phoneBulkEdit')} onClose={onClose} busy={busy}>
      <header className="flex flex-shrink-0 items-start gap-2 border-b border-border px-4 pb-3 pt-[max(1rem,env(safe-area-inset-top))]">
        <div className="min-w-0 flex-1">
          <p className="text-[9px] font-black uppercase tracking-[0.16em] text-text-muted">{t('scanner.phoneSelectMode')}</p>
          <h2 className="mt-0.5 text-base font-bold text-text-primary">{t('scanner.phoneBulkEdit')}</h2>
          <p className="mt-0.5 text-[11px] leading-snug text-text-secondary">
            {t('scanner.phoneBulkSingle').replace('{count}', String(selectedCount))}
          </p>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          className="grid h-11 w-11 flex-shrink-0 place-items-center rounded-xl text-text-secondary hover:bg-white/5"
        >
          <X size={18} aria-hidden />
        </button>
      </header>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3">
        <section ref={fieldsRef} className="space-y-2.5 rounded-2xl border border-border bg-bg-card p-3">
          <SectionTitle>{t('scanner.phoneApplyFieldValues')}</SectionTitle>
          <div className="grid grid-cols-2 gap-2.5">
            <div className="min-w-0">
              <FieldLabel htmlFor={`${prefix}-cond`}>{t('card.condition')}</FieldLabel>
              <select
                id={`${prefix}-cond`}
                value={bulkCondition}
                onChange={event => onBulkConditionChange(event.target.value)}
                className="select min-h-[44px] w-full text-sm"
              >
                <option value="">{t('scanner.bulkNoChange')}</option>
                {SCAN_CONDITIONS.map(condition => (
                  <option key={condition} value={condition}>{condition}</option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <FieldLabel htmlFor={`${prefix}-var`}>{t('card.variant')}</FieldLabel>
              <select
                id={`${prefix}-var`}
                value={bulkVariant}
                onChange={event => onBulkVariantChange(event.target.value)}
                className="select min-h-[44px] w-full text-sm"
              >
                <option value="">{t('scanner.bulkNoChange')}</option>
                {CARD_VARIANTS.map(variant => (
                  <option key={variant} value={variant}>{variant}</option>
                ))}
              </select>
            </div>
          </div>
          <div>
            <span className="mb-1 block text-[10px] font-black uppercase tracking-[0.14em] text-text-muted">
              {t('printingDetails.label')}
            </span>
            <PrintingDetailSelector value={bulkPrintingDetails} onChange={onBulkPrintingDetailsChange} />
            <label className="mt-2 flex min-h-[44px] cursor-pointer items-center gap-2 text-xs text-text-secondary">
              <input
                type="checkbox"
                checked={bulkClearPrintingDetails}
                onChange={event => onBulkClearPrintingDetailsChange(event.target.checked)}
                className="h-5 w-5 cursor-pointer accent-brand-red"
              />
              {t('scanner.bulkClearPrintingDetails')}
            </label>
          </div>
          <button
            type="button"
            disabled={!selectedCount}
            onClick={onRequestBulkApply}
            className="btn-primary min-h-[44px] w-full justify-center text-sm disabled:cursor-default disabled:opacity-60"
          >
            {t('scanner.bulkApply').replace('{count}', String(selectedCount))}
          </button>
          <p className="text-[11px] leading-snug text-text-muted">{t('scanner.bulkApplyHint')}</p>
        </section>

        <section ref={destRef} className="space-y-2.5 rounded-2xl border border-border bg-bg-card p-3">
          <SectionTitle>{t('scanner.moveToList')}</SectionTitle>
          <div>
            <FieldLabel htmlFor={`${prefix}-dest`}>{t('scanner.moveToList')}</FieldLabel>
            <select
              id={`${prefix}-dest`}
              value={bulkDestination}
              onChange={event => onBulkDestinationChange(event.target.value)}
              className="select min-h-[44px] w-full text-sm"
            >
              <option value={DESTINATION_JOB}>{t('scanner.moveToListJob')}</option>
              <option value={DESTINATION_NONE}>{t('scanner.moveToListNone')}</option>
              {fileableLists.map(binder => (
                <option key={binder.id} value={String(binder.id)}>{binder.name}</option>
              ))}
            </select>
          </div>
          <button
            type="button"
            disabled={!selectedCount}
            onClick={moveSelected}
            className="btn-secondary min-h-[44px] w-full justify-center text-sm disabled:cursor-default disabled:opacity-60"
          >
            {t('scanner.moveApply').replace('{count}', String(selectedCount))}
          </button>
          <p className="text-[11px] leading-snug text-text-muted">{`${moveHint}${scanListNote}`}</p>
        </section>

        <section className="space-y-2.5 rounded-2xl border border-border bg-bg-card p-3">
          <SectionTitle>{t('scanner.phoneScanDefaults')}</SectionTitle>
          <div className="grid grid-cols-2 gap-2.5">
            <div className="min-w-0">
              <FieldLabel htmlFor={`${prefix}-dcond`}>{t('scanner.scanDefaultsCondition')}</FieldLabel>
              <select
                id={`${prefix}-dcond`}
                value={scanDefaults.condition || ''}
                onChange={event => onChangeScanDefault('condition', event.target.value)}
                className="select min-h-[44px] w-full text-sm"
              >
                <option value="">{t('scanner.scanDefaultsUnset')}</option>
                {SCAN_CONDITIONS.map(condition => (
                  <option key={condition} value={condition}>{condition}</option>
                ))}
              </select>
            </div>
            <div className="min-w-0">
              <FieldLabel htmlFor={`${prefix}-dvar`}>{t('scanner.scanDefaultsVariant')}</FieldLabel>
              <select
                id={`${prefix}-dvar`}
                value={scanDefaults.variant || ''}
                onChange={event => onChangeScanDefault('variant', event.target.value)}
                className="select min-h-[44px] w-full text-sm"
              >
                <option value="">{t('scanner.scanDefaultsUnset')}</option>
                {CARD_VARIANTS.map(variant => (
                  <option key={variant} value={variant}>{variant}</option>
                ))}
              </select>
            </div>
          </div>
          <p className="text-[11px] leading-snug text-text-muted">{t('scanner.scanDefaultsApplyNote')}</p>
          <button
            type="button"
            disabled={!selectedCount}
            onClick={onRequestApplyDefaults}
            className="btn-secondary min-h-[44px] w-full justify-center text-sm disabled:cursor-default disabled:opacity-60"
          >
            {t('scanner.applyDefaultsSelected').replace('{count}', String(selectedCount))}
          </button>
        </section>
      </div>

      <footer className="flex flex-shrink-0 items-center gap-2 border-t border-border px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3">
        <button
          type="button"
          onClick={onClose}
          className="btn-secondary min-h-[44px] justify-center px-4 text-sm"
        >
          {t('scanner.phoneDone')}
        </button>
        <button
          type="button"
          disabled={!addableSelectedCount || busy}
          onClick={onAddSelected}
          className="btn-primary min-h-[44px] flex-1 justify-center px-3 text-sm disabled:cursor-default disabled:opacity-60"
        >
          <Plus size={14} aria-hidden /> {t('scanner.bulkAddSelected').replace('{count}', String(addableSelectedCount))}
        </button>
      </footer>
    </ScanPhoneSheet>
  )
}
