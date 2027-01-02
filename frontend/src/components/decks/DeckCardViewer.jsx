import { useEffect, useState } from 'react'
import { ChevronLeft, ChevronRight, Check, Minus, Plus, Trash2 } from 'lucide-react'
import { CardDialog } from '../card-system'
import { CollectionCardDisplay } from '../CollectionCardImage'
import PrintingDetailBadges from '../PrintingDetailBadges'
import { FinishBadge } from '../CardStateIndicators'
import { resolveCardImageUrl } from '../../utils/imageUrl'

export default function DeckCardViewer({ entries, activeIndex, onSelectEntry, onClose, onPrevious, onNext, onQuantityChange, onRemove, pendingEntryIds, isRemoving, t, label, equivalentPrints = [], equivalentPrintsLoading = false, onSwitchPrint, isSwitchingPrint = false, isRealDeck = false }) {
  const entry = activeIndex === null ? null : entries[activeIndex]
  const [activeTab, setActiveTab] = useState('deck')
  const [proposedPrint, setProposedPrint] = useState(null)

  useEffect(() => {
    setActiveTab('deck')
  }, [entry?.card_id])

  useEffect(() => {
    setProposedPrint(null)
  }, [entry?.id, activeTab])

  useEffect(() => {
    if (!entry) return undefined
    const onKeyDown = event => {
      if (event.key === 'ArrowLeft') {
        event.preventDefault()
        onPrevious()
      } else if (event.key === 'ArrowRight') {
        event.preventDefault()
        onNext()
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [entry, onNext, onPrevious])

  if (!entry) return null

  const hasDetails = row => (!isRealDeck && row.requirement_mode === 'equivalent') || (isRealDeck && row.allocated_prints?.length > 0)

  return (
    <CardDialog
      card={entry.card}
      image={resolveCardImageUrl(entry.card, 'large')}
      variantEffectSource={entry.display_variant || entry.card}
      imageAccessory={(
        <div className="grid grid-cols-[auto_1fr_auto] items-center gap-2" role="group" aria-label={t('decks.cards')}>
          <button type="button" onClick={onPrevious} className="btn-ghost justify-center px-3" aria-label={t('decks.previousCard')}><ChevronLeft size={18} /></button>
          <span className="text-center text-xs font-semibold text-text-muted">{activeIndex + 1} / {entries.length}</span>
          <button type="button" onClick={onNext} className="btn-ghost justify-center px-3" aria-label={t('decks.nextCard')}><ChevronRight size={18} /></button>
        </div>
      )}
      tabs={[
        { id: 'deck', label: t('binderTypes.deck') },
        ...(!isRealDeck ? [{ id: 'equivalents', label: t('cardTabs.equivalents') }] : []),
      ]}
      activeTab={activeTab}
      onTabChange={setActiveTab}
      onClose={onClose}
    >
      {activeTab === 'deck' && (
        <div className="space-y-3">
          <section className="space-y-3">
            <div>
              <h3 className="text-sm font-semibold text-text-primary">{t('decks.finishQuantities')}</h3>
              <p className="mt-1 text-xs text-text-secondary">{t('decks.finishQuantitiesHelp')}</p>
            </div>
            {entries.filter(row => row.card_id === entry.card_id).map(row => {
              const modeLabel = t(row.requirement_mode === 'equivalent' ? 'decks.anyEquivalentPrint' : 'decks.exactPrint')
              const finish = row.variant || t('binderTypes.anyFinish')
              const selected = row.id === entry.id && hasDetails(row)
              return <div key={row.id} role="group" aria-label={`${modeLabel} · ${finish}`} data-finish-requirement={row.variant || 'any'} className={`space-y-3 rounded-xl border p-3 ${selected ? 'border-brand-red/50 bg-brand-red/5' : 'border-border bg-bg-card'}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 text-sm font-semibold">{row.variant && <FinishBadge variant={row.variant} showQuantity={false} />}<span>{finish}</span></div>
                    <p className="text-xs text-text-secondary">{modeLabel}</p>
                  </div>
                  <div className="inline-flex items-center rounded-full border border-border bg-bg-surface p-1">
                    <button type="button" className="grid h-10 w-10 place-items-center rounded-full text-text-primary hover:bg-bg-elevated disabled:opacity-30" disabled={row.required_quantity <= 1} onClick={() => onQuantityChange?.(row, -1)} aria-label={label('decks.decreaseQuantity', { name: row.card?.name || row.card_id })}><Minus size={16} /></button>
                    <span className="min-w-10 text-center text-lg font-bold text-text-primary" aria-live="polite">{row.required_quantity}</span>
                    <button type="button" className="grid h-10 w-10 place-items-center rounded-full text-text-primary hover:bg-bg-elevated disabled:opacity-30" disabled={row.required_quantity >= 99} onClick={() => onQuantityChange?.(row, 1)} aria-label={label('decks.increaseQuantity', { name: row.card?.name || row.card_id })}><Plus size={16} /></button>
                  </div>
                </div>
                <dl className="grid grid-cols-3 gap-2 text-xs">
                  {[['required', row.required_quantity], ['owned', row.available_quantity ?? row.owned_quantity], ['missing', row.shortage || 0]].map(([key, value]) => <div key={key}><dt className="text-text-muted">{t(`binderTypes.${key}`)}</dt><dd className="font-bold">{value}</dd></div>)}
                </dl>
                <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
                  {hasDetails(row) && <button type="button" className="btn-secondary" aria-pressed={selected} onClick={() => onSelectEntry?.(row)}>{t(selected ? 'decks.viewingRequirement' : 'decks.viewRequirement')}</button>}
                  <button type="button" className="btn-ghost ml-auto text-brand-red" disabled={isRemoving || pendingEntryIds?.has(row.id)} onClick={() => onRemove?.(row)} aria-label={label('decks.removeCard', { name: row.card?.name || row.card_id })}><Trash2 size={18} /><span>{t('common.delete')}</span></button>
                </div>
              </div>
            })}
          </section>
          {hasDetails(entry) && <p className="text-xs font-semibold text-text-secondary">{t('decks.requirementDetails')} · {t(entry.requirement_mode === 'equivalent' ? 'decks.anyEquivalentPrint' : 'decks.exactPrint')} · {entry.variant || t('binderTypes.anyFinish')}</p>}
          {!isRealDeck && entry.requirement_mode === 'equivalent' && <section className="space-y-3 rounded-xl border border-border bg-bg-card p-3">
            <h3 className="text-sm font-semibold text-purple-300">{t('decks.anyEquivalentPrint')}</h3>
            <p className="text-xs text-text-secondary">{t('decks.representativeArtworkHelp')}</p>
            <p className="text-xs font-medium text-blue">{t('decks.availableNotReserved')}</p>
            {(entry.available_prints || []).map(print => <div key={print.collection_item_id} className="flex items-center gap-3 border-t border-border pt-2">
              <CollectionCardDisplay variant="compact-artwork" item={{ card: print.card }} card={print.card} />
              <div className="min-w-0 flex-1 text-xs"><p className="font-semibold">{print.card?.name}</p><p className="text-text-secondary">{print.card?.set_ref?.name || print.card?.set_id} #{print.card?.number} · {print.lang?.toUpperCase()} · {print.condition}</p><FinishBadge variant={print.variant} showQuantity={false} /></div><strong>{print.quantity}×</strong>
            </div>)}
          </section>}

          {isRealDeck && entry.allocated_prints?.length > 0 && (
            <div className="rounded-xl border border-border bg-bg-card p-3">
              <p className="mb-2 text-xs font-medium text-text-muted">{t('printingDetails.label')}</p>
              <div className="space-y-2">
                {entry.allocated_prints.map(print => (
                  <div key={print.collection_item_id} className="flex flex-wrap items-center gap-2 text-xs text-text-muted">
                    <span className="font-semibold text-text-primary">{print.quantity}×</span>
                    <span>{print.variant}</span>
                    <span>{print.condition}</span>
                    <span>{print.lang}</span>
                    <PrintingDetailBadges details={print.printing_details} />
                  </div>
                ))}
              </div>
            </div>
          )}

        </div>
      )}

      {activeTab === 'equivalents' && (
        <div className="space-y-3">
          <section className="space-y-2" role="group" aria-label={t('decks.printRequirement')}>
            <h3 className="text-sm font-semibold">{t('decks.printRequirement')}</h3>
            {entries.filter(row => row.card_id === entry.card_id).map((row, _, requirements) => {
              const selected = row.id === entry.id
              const content = <>
                <span className="flex items-center justify-between gap-3">
                  <span className="font-semibold">{t(row.requirement_mode === 'equivalent' ? 'decks.anyEquivalentPrint' : 'decks.exactPrint')} · {row.variant || t('binderTypes.anyFinish')}</span>
                  {requirements.length > 1 && selected && <Check size={20} className="shrink-0 text-brand-red" aria-hidden="true" />}
                </span>
                <span className="block text-sm text-text-secondary">{row.required_quantity}× · {t(row.requirement_mode === 'equivalent' ? 'decks.changeArtwork' : 'decks.replaceRequiredPrint')}</span>
              </>
              return requirements.length === 1
                ? <div key={row.id} className="space-y-1 rounded-xl border border-border bg-bg-card p-4">{content}</div>
                : <button key={row.id} type="button" aria-pressed={selected} disabled={isSwitchingPrint} onClick={() => onSelectEntry?.(row)} className={`block w-full space-y-1 rounded-xl border p-4 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-red disabled:opacity-50 ${selected ? 'border-brand-red bg-brand-red/5' : 'border-border bg-bg-card hover:bg-bg-elevated'}`}>{content}</button>
            })}
          </section>
          {!proposedPrint && <section className="space-y-2 rounded-xl border border-border bg-bg-card p-4">
            <h3 className="font-semibold">{t(entry.requirement_mode === 'equivalent' ? 'decks.changeArtwork' : 'decks.replaceRequiredPrint')}</h3>
            <p className="text-sm text-text-secondary">{t(entry.requirement_mode === 'equivalent' ? 'decks.changeArtworkHelp' : 'decks.replaceRequiredPrintHelp')}</p>
            <p className="text-sm text-text-secondary">{t('decks.equivalentPrintsStockHelp')}</p>
          </section>}
          {proposedPrint ? <section className="space-y-4 rounded-xl border border-border bg-bg-card p-4">
            <h3 className="font-semibold">{t('decks.reviewPrintChange')}</h3>
            <div className="space-y-2 text-sm">
              <div className="flex items-center gap-3">
                <CollectionCardDisplay variant="compact-artwork" item={{ card: proposedPrint }} card={proposedPrint} />
                <p>{entry.card?.set_ref?.name || entry.card?.set_id} #{entry.card?.number} → <strong>{proposedPrint.set_name || proposedPrint.set_id} #{proposedPrint.number}</strong></p>
              </div>
              <p className="font-semibold">{entry.required_quantity} × {entry.variant || t('binderTypes.anyFinish')}</p>
              <p>{t(entry.requirement_mode === 'equivalent' ? 'decks.changeArtworkHelp' : 'decks.replaceRequiredPrintHelp')}</p>
              <p className="text-text-muted">{t('decks.printChangeMergeHelp')}</p>
            </div>
            <div className="flex flex-wrap justify-end gap-3">
              <button type="button" className="btn-secondary" disabled={isSwitchingPrint} onClick={() => setProposedPrint(null)}>{t('common.back')}</button>
              <button type="button" className="btn-primary" disabled={isSwitchingPrint} onClick={() => onSwitchPrint?.(proposedPrint.id)}>{t('decks.applyPrintChange')}</button>
            </div>
          </section> : <>
          {equivalentPrintsLoading && <p className="text-sm text-text-muted">{t('common.loading')}</p>}
          {!equivalentPrintsLoading && equivalentPrints.length === 0 && <p className="text-sm text-text-muted">{t('binderTypes.noEquivalentPrints')}</p>}
          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {equivalentPrints.map(print => (
              <div key={print.id} className={`flex flex-wrap items-center gap-3 rounded-xl border p-3 ${print.is_current ? 'border-yellow/40 bg-yellow/5' : 'border-border bg-bg-card'}`}>
                <CollectionCardDisplay variant="compact-artwork" item={{ card: print }} card={print} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-text-primary">{print.set_name || print.set_id} #{print.number}</p>
                  <p className="text-xs text-text-muted">{print.owned_quantity ? `${t('binderTypes.owned')} ${print.owned_quantity}x` : t('decks.notOwned')}</p>
                </div>
                <div className="w-full sm:w-auto sm:ml-auto">
                  {print.is_current ? <span className="text-sm font-semibold text-yellow">{t('binderTypes.currentPrint')}</span> : <button type="button" className="btn-secondary w-full sm:w-auto" disabled={isSwitchingPrint} onClick={() => setProposedPrint(print)}>{t(entry.requirement_mode === 'equivalent' ? 'decks.useArtwork' : 'decks.choosePrint')}</button>}
                </div>
              </div>
            ))}
          </div>
          </>}
        </div>
      )}
    </CardDialog>
  )
}
