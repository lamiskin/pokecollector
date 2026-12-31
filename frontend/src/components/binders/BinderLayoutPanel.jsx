import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useSearchParams } from 'react-router-dom'
import { Layers, Settings2 } from 'lucide-react'
import toast from 'react-hot-toast'
import { clearBinderWish, fillBinderSlot, getApiErrorMessage, getBinderLayout, getBinderWishes, getSortBinders, getSortSetup, getWishlist, moveBinderPlacement, previewBinderLayout, removeBinderCopy, removeFromWishlist, saveBinderLayout, setBinderWish, undoBinderLayout } from '../../api/client'
import { useSettings } from '../../contexts/SettingsContext'
import { useConfirmDialog } from '../../contexts/ConfirmDialogContext'
import { invalidateCardState } from '../../utils/queryInvalidation'
import { pageSectionMap } from '../../utils/sortSections'
import BinderWorkspace from './BinderWorkspace'
import BinderLayoutSettings from './BinderLayoutSettings'
import BinderSectionsDialog from '../sort/BinderSectionsDialog'
import { acceptedCards, binderMessage, resolveBinderTarget, wishNamesCard, withPrintDetails } from '../../utils/binderLayout'

export default function BinderLayoutPanel({ binder, membershipSnapshot, onViewChange, onOpen, onEdit, fillItems, moveRequest, onMoveRequestDone }) {
  const { t, settings } = useSettings()
  const client = useQueryClient()
  const [params, setParams] = useSearchParams()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [sectionsOpen, setSectionsOpen] = useState(false)
  const [sectionsPage, setSectionsPage] = useState(1)
  const [controlsSlot, setControlsSlot] = useState(null)
  const key = ['binder-layout', String(binder.id)]
  const { data, error, isLoading, refetch } = useQuery({ queryKey: key, queryFn: () => getBinderLayout(binder.id), staleTime: 0, refetchOnMount: 'always' })
  const view = params.get('view') === 'cards' ? 'cards' : data?.layout ? 'pages' : 'cards'
  const viewReady = Boolean(data)
  const detailed = useMemo(() => withPrintDetails(data, membershipSnapshot?.cards, 'binder_card_id'), [data, membershipSnapshot])
  const target = data ? resolveBinderTarget(data, params) : null
  const sortEnabled = settings.sort_cards_enabled === 'true'
  const layoutReady = Boolean(data?.layout)
  const { data: sortBindersData } = useQuery({
    queryKey: ['sort-binders'],
    queryFn: getSortBinders,
    enabled: sortEnabled && layoutReady,
  })
  const { data: sortSetupData } = useQuery({
    queryKey: ['sort-setup'],
    queryFn: getSortSetup,
    enabled: sortEnabled && layoutReady,
  })
  const sortBinder = sortEnabled && layoutReady && Array.isArray(sortBindersData?.binders)
    ? sortBindersData.binders.find(item => String(item.id) === String(binder.id)) || null
    : null
  const sortSetup = sortSetupData || null
  const inUseBySort = Boolean(sortSetup) && [sortSetup.holdBinderId, sortSetup.boxBinderId]
    .some(id => id != null && String(id) === String(binder.id))
  const showSectionsButton = Boolean(
    sortEnabled && layoutReady && sortSetup && sortBinder
    && Array.isArray(sortBinder.pages) && sortBinder.pages.length > 0
    && !inUseBySort,
  )
  const pageSections = useMemo(() => pageSectionMap(sortBinder), [sortBinder])
  const openSections = pageNumber => {
    setSectionsPage(Number(pageNumber) || Number(params.get('page')) || 1)
    setSectionsOpen(true)
  }
  useEffect(() => onViewChange(view), [view, onViewChange])
  useEffect(() => { client.invalidateQueries({ queryKey: ['binder-layout', String(binder.id)] }) }, [membershipSnapshot, binder.id, client])
  const mutation = useMutation({
    mutationFn: async ({ operation, body }) => {
      try {
        if (operation === 'layout') return await saveBinderLayout(binder.id, body)
        if (operation === 'undo') return await undoBinderLayout(binder.id, data.revision)
        if (operation === 'fill') return await fillBinderSlot(binder.id, body)
        if (operation === 'wish') return await setBinderWish(binder.id, body)
        if (operation === 'clearWish') return await clearBinderWish(binder.id, body)
        if (operation === 'remove') return await removeBinderCopy(binder.id, { ...body, expected_revision: body.expected_revision || data.revision })
        return await moveBinderPlacement(binder.id, { ...body, expected_revision: body.expected_revision || data.revision })
      } catch (e) {
        // A conflict refreshes the layout so the next attempt starts from the
        // server's state; the status travels on so the dialog can explain it.
        if (e.response?.status === 409) await refetch()
        const failure = new Error(getApiErrorMessage(e, t('binderLayout.failed')))
        failure.status = e.response?.status
        throw failure
      }
    },
    onSuccess: (snapshot, variables) => {
      client.setQueryData(key, snapshot)
      client.invalidateQueries({ queryKey: ['card-locations'] })
      client.invalidateQueries({ queryKey: ['binder-wishes'] })
      // A wanted card joins the wishlist, and undo can take it off again.
      if (['wish', 'undo'].includes(variables.operation)) client.invalidateQueries({ queryKey: ['wishlist'] })
      if (['remove', 'fill', 'undo'].includes(variables.operation)) {
        // BinderDetail keys this list with the string route param, so only the
        // prefix is guaranteed to match. A numeric id here would no-op.
        client.invalidateQueries({ queryKey: ['binder-cards'] })
        client.invalidateQueries({ queryKey: ['binders'] })
        if (variables.body?.remove_owned_copy) client.invalidateQueries({ queryKey: ['collection'] })
      }
    },
  })
  const confirm = useConfirmDialog()
  const hasWishes = data?.wishes?.length > 0
  const { data: wishlist } = useQuery({ queryKey: ['wishlist'], queryFn: () => getWishlist().then(r => r.data), enabled: hasWishes })
  const { data: allWishes } = useQuery({ queryKey: ['binder-wishes'], queryFn: getBinderWishes, staleTime: 0, enabled: hasWishes })
  // The card's wishlist entry, unless another slot in any binder still wants it.
  const listedOnlyFor = (cardId, at) => {
    const elsewhere = (Array.isArray(allWishes) ? allWishes : []).some(wish => wishNamesCard(wish, cardId)
      && !(wish.binder_id === binder.id && wish.page === at.page && wish.slot === at.slot))
    return elsewhere ? null : (Array.isArray(wishlist) ? wishlist : []).find(row => row.card_id === cardId) || null
  }
  const takeOffWishlist = async row => {
    try {
      await removeFromWishlist(row.id)
      invalidateCardState(client)
      return true
    } catch (e) { toast.error(getApiErrorMessage(e, t('binderLayout.wishlistRemoveFailed'))); return false }
  }
  // After a wanted slot is filled. More copies wanted than one keeps the entry.
  const listedFor = wish => acceptedCards(wish).map(card => listedOnlyFor(card.card_id, wish)).find(Boolean) || null
  const wishlistOffer = (cardId, wish) => {
    // One of several acceptable cards settles the slot, whichever was listed.
    const row = listedOnlyFor(cardId, wish) || (wishNamesCard(wish, cardId) ? listedFor(wish) : null)
    return row && (row.quantity || 1) <= 1 ? () => takeOffWishlist(row) : null
  }
  const clearWish = async body => {
    const wish = data.wishes.find(w => w.page === body.page && w.slot === body.slot)
    const row = wish && listedFor(wish)
    const answer = row ? await confirm({
      title: t('binderLayout.wishClearTitle'),
      message: binderMessage(t, 'wishClearBody', { name: wish.name }),
      confirmLabel: t('binderLayout.wishClear'),
      optionLabel: t('binderLayout.wishClearBoth'),
      optionChecked: (row.quantity || 1) <= 1,
      destructive: false,
    }) : true
    if (!answer) return null
    await mutation.mutateAsync({ operation: 'clearWish', body })
    return { offWishlist: Boolean(answer.option) && await takeOffWishlist(row) }
  }
  const changeView = value => { const next = new URLSearchParams(params); next.set('view', value); setParams(next, { preventScrollReset: true }) }
  return <section className="space-y-4" aria-label={t('binderLayout.workspace')}>
    <div className="flex items-center justify-between gap-2 sm:flex-wrap">
      <div className="inline-flex shrink-0 gap-1 rounded-xl border border-border bg-bg-card p-1" role="group" aria-label={t('binderLayout.view')}>
        <button type="button" className={`${viewReady && view === 'pages' ? 'btn-primary' : 'btn-ghost'} min-h-11`} aria-pressed={viewReady && view === 'pages'} disabled={!data?.layout || mutation.isPending} onClick={() => changeView('pages')}>{t('binderLayout.pages')}</button>
        <button type="button" className={`${viewReady && view === 'cards' ? 'btn-primary' : 'btn-ghost'} min-h-11`} aria-pressed={viewReady && view === 'cards'} disabled={mutation.isPending} onClick={() => changeView('cards')}>{t('binderLayout.cards')}</button>
      </div>
      {view === 'pages' && data?.layout && <p className="min-w-0 flex-1 text-xs text-text-secondary sm:text-sm">{binderMessage(t, 'summary', { placed: data.placed_count, unplaced: data.unplaced_count, total: data.layout.page_count * data.layout.rows * data.layout.columns })}{data.wishes?.length > 0 && ` · ${binderMessage(t, 'wantedCount', { count: data.wishes.length })}`}</p>}
      {/* On wide screens the workspace puts its fit and arrange controls here. */}
      <div ref={setControlsSlot} className="contents" />
      {showSectionsButton && <button type="button" className="btn-secondary min-h-11 min-w-11 shrink-0 px-3 sm:px-4" title={t('sortCards.binderPages.button')} onClick={() => openSections()} disabled={!data || mutation.isPending}><Layers size={16} aria-hidden /><span className="sr-only sm:not-sr-only">{t('sortCards.binderPages.button')}</span></button>}
      <button type="button" className="btn-secondary min-h-11 min-w-11 shrink-0 px-3 sm:px-4" title={data?.layout ? t('binderLayout.settings') : undefined} onClick={() => setSettingsOpen(true)} disabled={!data || mutation.isPending}><Settings2 size={16} aria-hidden />{data?.layout ? <span className="sr-only sm:not-sr-only">{t('binderLayout.settings')}</span> : t('binderLayout.setup')}</button>
    </div>
    {isLoading && <p role="status" className="text-sm text-text-secondary">{t('common.loading')}</p>}
    {error && <p role="alert" className="text-sm text-brand-red">{t('binderLayout.loadFailed')} <button className="btn-ghost" onClick={() => refetch()}>{t('binderLayout.retry')}</button></p>}
    {data && !data.layout && target && <div role="status" className="rounded-xl border border-yellow/30 bg-yellow/5 p-3 text-sm space-y-2"><p>{t(target.kind === 'missing' ? 'binderLayout.targetMissing' : 'binderLayout.layoutDisabled')}</p>{target.entry && <button className="btn-secondary" onClick={() => onOpen(target.entry)}>{t('binderLayout.openAssociatedCard')}</button>}</div>}
    {view === 'pages' && data?.layout && <BinderWorkspace key={binder.id} controlsSlot={controlsSlot} snapshot={detailed} binderId={binder.id} onOpen={onOpen} onEdit={onEdit} onMove={body => mutation.mutateAsync({ operation: 'move', body })} onUndo={() => mutation.mutateAsync({ operation: 'undo' })} onRemove={body => mutation.mutateAsync({ operation: 'remove', body })} onFill={body => mutation.mutateAsync({ operation: 'fill', body })} onWish={body => mutation.mutateAsync({ operation: 'wish', body })} onClearWish={clearWish} wishlistOffer={wishlistOffer} fillItems={fillItems} moveRequest={moveRequest} onMoveRequestDone={onMoveRequestDone} t={t} accent={binder.color} pageSections={pageSections} onOpenSections={showSectionsButton ? page => openSections(page) : undefined} />}
    {settingsOpen && data && <BinderLayoutSettings snapshot={data} t={t} onClose={() => setSettingsOpen(false)} onPreview={async body => { try { return await previewBinderLayout(binder.id, body) } catch (e) { throw new Error(getApiErrorMessage(e, t('binderLayout.failed'))) } }} onSave={async body => { await mutation.mutateAsync({ operation: 'layout', body }); setSettingsOpen(false) }} />}
    {sectionsOpen && sortBinder && <BinderSectionsDialog t={t} binder={sortBinder} startPage={sectionsPage} onClose={() => setSectionsOpen(false)} />}
  </section>
}
