import { Minus, Plus } from 'lucide-react'
import Modal from '../ui/Modal'
import { getDefaultVariant, getSelectableVariants } from '../../utils/cardVariants'
import AuthenticatedCardImage from '../AuthenticatedCardImage'
import {
  binderPickerItemsWithQuantities,
  binderPickerQuantitiesAreValid,
  binderPickerQuantityMaximum,
  clampBinderPickerQuantity,
} from '../../utils/binderQuantity'

export default function CardSelectionQuantityModal({ t, items = [], quantities, onQuantityChange, onClose, onSubmit, isSubmitting = false, chooseFinish = false, variants = {}, onVariantChange, allowEquivalentRequirements = false, requirementModes = {}, onRequirementModeChange }) {
  const isValid = binderPickerQuantitiesAreValid(binderPickerItemsWithQuantities(items, quantities))

  return (
    <Modal
      isOpen={items.length > 0}
      onClose={isSubmitting ? undefined : onClose}
      title={`${t('common.add')} · ${t('common.quantity')}`}
      size="lg"
    >
      <div className="space-y-4 p-4 sm:p-5">
        <p className="text-sm text-text-secondary">{items.length} {t('cardSearch.selected')}</p>
        <div className="max-h-[55vh] space-y-2 overflow-y-auto pr-1">
          {items.map(item => {
            const quantity = quantities[item.id] ?? '1'
            const numericQuantity = Number(quantity)
            const maximum = binderPickerQuantityMaximum(item)
            return (
              <div key={item.id} className="flex flex-wrap items-center gap-3 rounded-xl border border-border bg-bg-elevated/40 p-3">
                {item.image ? <AuthenticatedCardImage src={item.image} alt="" className="h-16 w-12 flex-shrink-0 rounded object-cover" /> : <div className="h-16 w-12 flex-shrink-0 rounded bg-bg-elevated" />}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-text-primary">{item.name}</p>
                  {item.subtitle && <p className="truncate text-xs text-text-muted">{item.subtitle}</p>}
                  {chooseFinish && <select className="select mt-2 w-full" aria-label={`${t('setSelection.finish')}: ${item.name}`} value={requirementModes[item.id] === 'equivalent' ? variants[item.id] || '' : variants[item.id] || getDefaultVariant(item.card)} disabled={isSubmitting} onChange={event => onVariantChange(item.id, event.target.value)}>
                    {requirementModes[item.id] === 'equivalent' && <option value="">{t('binderTypes.anyFinish')}</option>}
                    {getSelectableVariants(item.card).map(finish => <option key={finish} value={finish}>{finish}</option>)}
                  </select>}
                  {item.maxQuantity !== undefined && <p className="mt-1 text-xs font-medium text-blue">{maximum} {t('cardListPicker.available')}</p>}
                </div>
                <div className="flex flex-shrink-0 items-center gap-1">
                  <button type="button" className="btn-ghost px-2" disabled={isSubmitting || !Number.isInteger(numericQuantity) || numericQuantity <= 1} onClick={() => onQuantityChange(item.id, Math.max(1, numericQuantity - 1))} aria-label={`${t('common.quantity')} -`}><Minus size={14} /></button>
                  <input type="number" min="1" max={maximum} inputMode="numeric" className="input w-16 px-2 text-center" value={quantity} disabled={isSubmitting} onChange={event => onQuantityChange(item.id, clampBinderPickerQuantity(event.target.value, item))} aria-label={`${t('common.quantity')}: ${item.name}`} />
                  <button type="button" className="btn-ghost px-2" disabled={isSubmitting || !Number.isInteger(numericQuantity) || numericQuantity >= maximum} onClick={() => onQuantityChange(item.id, Math.min(maximum, numericQuantity + 1))} aria-label={`${t('common.quantity')} +`}><Plus size={14} /></button>
                </div>
                {allowEquivalentRequirements && <fieldset className="w-full space-y-2 border-t border-border pt-3">
                  <legend className="sr-only">{t('decks.requirementChoice')}</legend>
                  {['exact', 'equivalent'].map(mode => <label key={mode} className={`flex cursor-pointer items-start gap-3 rounded-lg border p-3 ${ (requirementModes[item.id] || 'exact') === mode ? 'border-brand-red/50 bg-brand-red/5' : 'border-border' }`}>
                    <input type="radio" name={`requirement-${item.id}`} aria-label={t(mode === 'exact' ? 'decks.exactPrint' : 'decks.anyEquivalentPrint')} checked={(requirementModes[item.id] || 'exact') === mode} disabled={isSubmitting || (mode === 'equivalent' && (!item.card?.playable_fingerprint || item.card?.is_custom))} onChange={() => onRequirementModeChange(item.id, mode)} className="mt-1 accent-brand-red" />
                    <span><span className="text-sm font-semibold">{t(mode === 'exact' ? 'decks.exactPrint' : 'decks.anyEquivalentPrint')}</span><span className="mt-1 block text-xs text-text-secondary">{t(mode === 'exact' ? 'decks.exactPrintHelp' : 'decks.anyEquivalentPrintHelp')}</span></span>
                  </label>)}
                  {(!item.card?.playable_fingerprint || item.card?.is_custom) && <p className="text-xs text-text-muted">{t('decks.groupUnavailable')}</p>}
                </fieldset>}
              </div>
            )
          })}
        </div>
        <div className="flex justify-end gap-2 border-t border-border pt-4">
          <button type="button" className="btn-ghost" disabled={isSubmitting} onClick={onClose}>{t('common.cancel')}</button>
          <button type="button" className="btn-primary" disabled={!isValid || isSubmitting} onClick={onSubmit}><Plus size={16} /> {isSubmitting ? t('card.adding') : t('common.add')}</button>
        </div>
      </div>
    </Modal>
  )
}
