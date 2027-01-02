import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { ArrowLeft, Loader2, Star } from 'lucide-react'
import { applyDeckRecommendation, getDeckRecommendations } from '../../api/client'
import Modal from '../ui/Modal'
import { CardDisplay } from '../card-system'
import { resolveCardImageUrl } from '../../utils/imageUrl'

export default function DeckRecommendations({ deck, collection, disabled, t, label }) {
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [review, setReview] = useState(null)
  const key = ['deck-recommendations', String(deck.id), deck.updated_at,
    deck.entries.map(entry => `${entry.id}:${entry.required_quantity}:${entry.variant}`).join(','),
    collection.map(item => `${item.id}:${item.quantity}:${item.available_quantity}`).join(',')]
  const query = useQuery({ queryKey: key, queryFn: () => getDeckRecommendations(deck.id).then(response => response.data), enabled: open && !disabled })
  const mutation = useMutation({
    mutationFn: proposal => applyDeckRecommendation(deck.id, proposal),
    onSuccess: response => {
      queryClient.setQueryData(['deck', String(deck.id)], response.data)
      for (const prefix of ['deck', 'decks', 'deck-recommendations', 'deck-allocation', 'binders']) queryClient.invalidateQueries({ queryKey: [prefix] })
      setReview(null)
      setOpen(false)
      toast.success(t('decks.recommendationAccepted'))
    },
    onError: error => {
      setReview(null)
      queryClient.invalidateQueries({ queryKey: ['deck-recommendations'] })
      toast.error(error.response?.status === 409 ? t('decks.recommendationChanged') : t('common.error'))
    },
  })
  const proposals = query.data?.recommendations || []
  const source = review && deck.entries.find(entry => entry.id === review.proposal.entry_id)
  const printLabel = card => [card?.name, card?.set_ref?.name || card?.set_id, card?.number, card?.lang?.toUpperCase()].filter(Boolean).join(' · ')
  const close = () => { if (!mutation.isPending) { setReview(null); setOpen(false) } }
  return <>
    <button className="btn-ghost flex-shrink-0 px-2" disabled={disabled || deck.entries.length === 0} title={t('binderTypes.optimizePrints')} aria-label={t('binderTypes.optimizePrints')} onClick={() => setOpen(true)}><Star size={16} /> {t('binderTypes.optimizeShort')}</button>
    <Modal isOpen={open} onClose={close} title={t(review ? 'decks.reviewOwnedAlternatives' : 'binderTypes.optimizePrints')} size="lg">
      {!review && <div className="space-y-4 p-4">
        <p className="text-sm text-text-secondary">{t('decks.ownedAlternativesHelp')}</p>
        {query.isPending && <div className="flex justify-center p-6" role="status" aria-label={t('common.loading')}><Loader2 size={24} className="animate-spin" /></div>}
        {query.isError && <p className="text-sm text-text-secondary">{t('decks.recommendationsFailed')} <button className="btn-ghost" onClick={() => query.refetch()}>{t('common.retry')}</button></p>}
        {query.isSuccess && proposals.length === 0 && <p className="rounded-lg bg-bg-elevated p-4 text-sm text-text-secondary">{t('decks.noOwnedAlternatives')}</p>}
        {!query.isError && proposals.map(proposal => <div key={proposal.entry_id} className="space-y-3 rounded-xl border border-border bg-bg-elevated p-4">
          <p className="text-sm text-text-primary">{printLabel(deck.entries.find(entry => entry.id === proposal.entry_id)?.card)} · {proposal.variant || t('variants.allVariants')} · {label('decks.copiesMissing', { count: proposal.missing_quantity })}</p>
          <button className="btn-secondary" disabled={disabled || mutation.isPending || query.isFetching} onClick={() => setReview({ proposal, cards: query.data.cards })}>{t('decks.reviewOwnedAlternatives')}</button>
        </div>)}
        <div className="flex justify-end"><button className="btn-ghost" onClick={close}>{t('common.close')}</button></div>
      </div>}
      {review && <div className="space-y-4 p-4">
        <button className="btn-ghost px-0 text-sm" disabled={mutation.isPending} onClick={() => setReview(null)}><ArrowLeft size={16} /> {t('common.back')}</button>
        <p className="text-sm text-text-secondary">{t('decks.recommendationReviewHelp')}</p>
        <div className="flex items-start gap-3 rounded-lg bg-bg-elevated p-3">
          <div className="w-20 shrink-0"><CardDisplay card={source?.card} image={resolveCardImageUrl(source?.card)} /></div>
          <div className="min-w-0 space-y-1 text-sm"><p className="font-semibold">{t('decks.originalPrint')}</p><p>{printLabel(source?.card)}</p><p>{review.proposal.variant || t('variants.allVariants')} ×{review.proposal.required_quantity}</p><p>{label('decks.originalPrintRemaining', { count: review.proposal.required_quantity - review.proposal.replacements.reduce((sum, item) => sum + item.quantity, 0) })}</p></div>
        </div>
        {review.proposal.replacements.map(item => <div key={`${item.card_id}:${item.variant}`} className="flex items-start gap-3 rounded-lg border border-green/30 p-3">
          <div className="w-20 shrink-0"><CardDisplay card={review.cards[item.card_id]} image={resolveCardImageUrl(review.cards[item.card_id])} /></div>
          <div className="min-w-0 space-y-1 text-sm"><p className="font-semibold">{t('decks.useOwnedPrint')}</p><p>{printLabel(review.cards[item.card_id])}</p><p className="inline-block rounded-full bg-green/20 px-2 py-1 text-green">{item.variant} ×{item.quantity}</p></div>
        </div>)}
        <p className="text-sm text-text-secondary">{t('decks.recommendationNoReservation')}</p>
        <div className="flex flex-wrap justify-end gap-2">
          <button className="btn-ghost" disabled={mutation.isPending} onClick={close}>{t('common.cancel')}</button>
          <button className="btn-primary" disabled={disabled || mutation.isPending} onClick={() => mutation.mutate(review.proposal)}>{t('decks.useTheseOwnedPrints')}</button>
        </div>
      </div>}
    </Modal>
  </>
}
