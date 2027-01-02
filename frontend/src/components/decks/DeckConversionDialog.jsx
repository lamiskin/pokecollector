import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { convertDeckToReal, getDeckConversionOptions } from '../../api/client'
import Modal from '../ui/Modal'
import { CollectionCardDisplay } from '../CollectionCardImage'

export default function DeckConversionDialog({ deck, onClose, onConverted, t, label }) {
  const client = useQueryClient()
  const [quantities, setQuantities] = useState({})
  const [editing, setEditing] = useState({})
  const [error, setError] = useState('')
  const query = useQuery({ queryKey: ['deck-conversion', String(deck.id)], queryFn: () => getDeckConversionOptions(deck.id).then(r => r.data), staleTime: 0, refetchOnWindowFocus: false })
  const entries = query.data?.entries || []
  const key = (entry, print) => `${entry.entry_id}:${print.collection_item_id}`
  const quantity = (entry, print) => quantities[key(entry, print)] ?? entry.suggested.find(row => row.collection_item_id === print.collection_item_id)?.quantity ?? 0
  const used = {}
  for (const entry of entries) for (const print of entry.prints) used[print.collection_item_id] = (used[print.collection_item_id] || 0) + quantity(entry, print)
  const selected = entry => entry.prints.reduce((sum, print) => sum + quantity(entry, print), 0)
  const valid = entries.length > 0 && entries.every(entry => selected(entry) === entry.required_quantity && entry.prints.every(print => used[print.collection_item_id] <= print.available_quantity))
  const mutation = useMutation({
    mutationFn: () => convertDeckToReal(deck.id, { entries: entries.map(entry => ({ entry_id: entry.entry_id, prints: entry.prints.filter(print => quantity(entry, print) > 0).map(print => ({ collection_item_id: print.collection_item_id, quantity: quantity(entry, print) })) })) }),
    onSuccess: response => {
      client.setQueryData(['deck', String(deck.id)], response.data)
      for (const prefix of ['decks', 'binders', 'deck-allocation', 'deck-picker-collection']) client.invalidateQueries({ queryKey: [prefix] })
      onConverted(response)
      onClose()
    },
    onError: async reason => {
      setQuantities({})
      setEditing({})
      setError(reason.response?.status === 409 ? t('decks.conversionChanged') : reason.response?.data?.detail || t('common.error'))
      await query.refetch()
    },
  })
  return <Modal isOpen onClose={() => { if (!mutation.isPending) onClose() }} title={t('decks.chooseConversionPrints')} size="lg">
    <div className="space-y-4 p-4 pb-6">
      <p className="text-sm text-text-secondary">{t('decks.conversionChoiceHelp')}</p>
      {error && <p role="alert" className="rounded-lg bg-yellow/10 p-3 text-sm text-yellow">{error}</p>}
      {query.isPending && <p role="status">{t('common.loading')}</p>}
      {query.isError && <p role="alert">{t('common.error')} <button className="btn-secondary" onClick={() => query.refetch()}>{t('common.retry')}</button></p>}
      {entries.map(entry => <section key={entry.entry_id} className="space-y-3 rounded-xl border border-border p-3" aria-label={deck.entries.find(e => e.id === entry.entry_id)?.card?.name}>
        <h3 className="break-words font-semibold text-text-primary">{deck.entries.find(e => e.id === entry.entry_id)?.card?.name}</h3>
        <p className="break-words text-sm font-medium text-text-primary">{t(deck.entries.find(e => e.id === entry.entry_id)?.requirement_mode === 'equivalent' ? 'decks.anyEquivalentPrint' : 'decks.exactPrint')} · {deck.entries.find(e => e.id === entry.entry_id)?.variant || t('binderTypes.anyFinish')}</p>
        <p className="text-sm text-text-secondary">{label('decks.selectedOfRequired', { selected: selected(entry), required: entry.required_quantity })}</p>
        {entry.prints.filter(print => editing[entry.entry_id] || quantity(entry, print) > 0).map(print => <div key={print.collection_item_id} className="space-y-3 rounded-lg bg-bg-elevated p-3">
          <div className="flex items-start gap-3">
            <CollectionCardDisplay variant="compact-artwork" item={{ card: print.card }} card={print.card} />
            <div className="min-w-0 flex-1 space-y-1 break-words text-sm">
              <p className="font-semibold">{print.card?.name} · #{print.card?.number}</p>
              <p className="text-text-secondary">{print.card?.set_ref?.name || print.card?.set_id}</p>
              <p className="font-semibold">{quantity(entry, print)} × {print.variant}</p>
              <p className="text-text-secondary">{print.lang?.toUpperCase()} · {print.condition}</p>
            </div>
          </div>
          {editing[entry.entry_id] && <label className="flex flex-wrap items-center justify-between gap-3 text-sm">
            <span>{print.available_quantity} {t('decks.available')}</span>
            <input type="number" min="0" max={Math.min(entry.required_quantity, print.available_quantity)} step="1" aria-label={`${print.card?.name} ${print.variant} ${print.collection_item_id}`} className="input w-20 text-center" disabled={mutation.isPending || query.isFetching} value={quantity(entry, print)} onChange={event => setQuantities(previous => ({ ...previous, [key(entry, print)]: Math.max(0, Math.min(entry.required_quantity, print.available_quantity, Math.floor(Number(event.target.value) || 0))) }))} />
          </label>}
        </div>)}
        {entry.prints.length > 1 && <button className="btn-secondary" aria-expanded={!!editing[entry.entry_id]} disabled={mutation.isPending || query.isFetching} onClick={() => setEditing(previous => ({ ...previous, [entry.entry_id]: !previous[entry.entry_id] }))}>{t(editing[entry.entry_id] ? 'decks.reviewCopies' : 'decks.changeCopies')}</button>}
        {selected(entry) < entry.required_quantity && <p className="text-sm text-yellow">{t('decks.conversionMissingCopies')}</p>}
        {entry.prints.some(print => used[print.collection_item_id] > print.available_quantity) && <p className="text-sm text-yellow">{t('decks.conversionSharedCopies')}</p>}
      </section>)}
      {!valid && !query.isPending && !query.isError && <p role="status" className="text-sm text-yellow">{t('decks.conversionIncomplete')}</p>}
      <div className="sticky bottom-0 flex flex-wrap justify-end gap-3 border-t border-border bg-bg-card py-4">
        <button className="btn-secondary" disabled={mutation.isPending} onClick={onClose}>{t('common.cancel')}</button>
        <button className="btn-primary" disabled={!valid || query.isFetching || mutation.isPending || query.isError} onClick={() => mutation.mutate()}>{t('decks.convertToReal')}</button>
      </div>
    </div>
  </Modal>
}
