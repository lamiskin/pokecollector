import { createContext, useCallback, useContext, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { fillBinderSlot, getApiErrorMessage, getBinderLayout, getBinderWishes, getWishlist, removeFromWishlist } from '../api/client'
import Modal from '../components/ui/Modal'
import { useSettings } from './SettingsContext'
import { binderMessage, wishDetails, wishTitle } from '../utils/binderLayout'
import { invalidateCardState, invalidateTcgdexFilterLanguages } from '../utils/queryInvalidation'

const GotCardContext = createContext(() => {})

/** The wanted slots a new copy can fill, those it fits first. */
export function slotsForCopy(wishes, item) {
  const fits = wish => wish.matches.some(match => match.collection_item_id === item.id && !match.binder_card_id)
  return wishes.filter(wish => fits(wish) || wish.card_id === item.card_id)
    .map(wish => ({ ...wish, fits: fits(wish) }))
    .sort((a, b) => b.fits - a.fits)
}

function GotCardDialog({ item, name, slots, wishlistItem, onClose }) {
  const { t } = useSettings()
  const client = useQueryClient()
  // A version other than the one asked for is offered, but never preselected.
  const [slotId, setSlotId] = useState(slots[0]?.fits ? slots[0].id : '')
  const [placed, setPlaced] = useState(false)
  // Keep the wish while more copies are wanted than this one.
  const [clearWish, setClearWish] = useState(Boolean(wishlistItem) && (wishlistItem.quantity || 1) <= 1
    && (!slots.length || slots.length === 1 && slots[0].fits))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const slot = slots.find(wish => wish.id === slotId)

  const save = async event => {
    event.preventDefault()
    setBusy(true); setError('')
    try {
      if (slot && !placed) {
        const layout = await getBinderLayout(slot.binder_id)
        // The slot may have been filled or changed while this was open.
        if (!layout.wishes?.some(wish => wish.id === slot.id)) throw new Error(t('gotCard.slotChanged'))
        await fillBinderSlot(slot.binder_id, { collection_item_id: item.id, page: slot.page, slot: slot.slot, expected_revision: layout.revision })
        setPlaced(true)
        toast.success(`${name} · ${slot.binder_name} · ${binderMessage(t, 'location', slot)}`)
        for (const key of ['binder-layout', 'binder-cards', 'binders', 'card-locations', 'binder-wishes']) client.invalidateQueries({ queryKey: [key] })
      }
      if (wishlistItem && clearWish) {
        await removeFromWishlist(wishlistItem.id)
        toast.success(t('wishlist.removed'))
      }
      invalidateCardState(client)
      invalidateTcgdexFilterLanguages(client)
      onClose()
    } catch (e) {
      setError(e.response ? getApiErrorMessage(e, t('gotCard.failed')) : e.message || t('gotCard.failed'))
    } finally { setBusy(false) }
  }

  const option = (id, title, detail) => <label key={id || 'none'} className={`flex min-h-11 cursor-pointer items-center gap-3 rounded-xl border p-3 text-sm ${slotId === id ? 'border-brand-red bg-brand-red/10' : 'border-border'}`}>
    <input type="radio" name="got-card-slot" className="h-4 w-4 shrink-0 accent-brand-red" checked={slotId === id} disabled={busy || placed} onChange={() => { setSlotId(id); setError('') }} />
    <span className="min-w-0"><span className="block font-semibold text-text-primary">{title}</span>{detail && <span className="block text-xs text-text-secondary">{detail}</span>}</span>
  </label>

  return <Modal isOpen onClose={busy ? undefined : onClose} title={t(slots.length ? 'gotCard.titleSlot' : 'gotCard.titleWish')} size="sm" mobileSheet={false} overlayClassName="z-[500]">
    <form className="space-y-4 p-5" onSubmit={save}>
      <p className="text-sm text-text-secondary">{name} {t('gotCard.added')}</p>
      {slots.length > 0 && <fieldset className="max-h-[45vh] space-y-2 overflow-y-auto">
        <legend className="sr-only">{t('gotCard.choose')}</legend>
        {slots.map(wish => option(wish.id, `${wish.binder_name} · ${binderMessage(t, 'location', wish)}`,
          wish.fits ? wish.dex_id && wishTitle(t, wish) : `${t('gotCard.different')} ${wishDetails(t, { ...wish, number: null })}`))}
        {option('', t('gotCard.noSlot'))}
      </fieldset>}
      {wishlistItem && <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
        <input type="checkbox" className="h-4 w-4 shrink-0 accent-brand-red" checked={clearWish} disabled={busy} onChange={event => setClearWish(event.target.checked)} />
        {t('gotCard.clearWish')}
      </label>}
      {error && <p role="alert" className="text-sm text-brand-red">{error}</p>}
      <div className="flex justify-end gap-2 border-t border-border pt-4">
        <button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={onClose}>{t('gotCard.notNow')}</button>
        <button type="submit" className="btn-primary min-h-11" disabled={busy || !slot && !clearWish}>{slot ? t('gotCard.place') : t('common.save')}</button>
      </div>
    </form>
  </Modal>
}

/**
 * After a copy joins the collection, offers to put it in the binder slot that
 * wants it and to take the card off the wishlist. Silent when nothing wants it.
 */
export function GotCardProvider({ children }) {
  const { t } = useSettings()
  const [offer, setOffer] = useState(null)
  const gotCard = useCallback(async (item, { name, wishlistItem } = {}) => {
    if (!item?.id) return
    try {
      const [wishes, wishlist] = await Promise.all([getBinderWishes(), getWishlist().then(r => r.data)])
      const slots = slotsForCopy(Array.isArray(wishes) ? wishes : [], item)
      const wanted = (Array.isArray(wishlist) ? wishlist : []).find(row => wishlistItem ? row.id === wishlistItem.id : row.card_id === item.card_id)
      if (slots.length || wanted) setOffer({ item, name, slots, wishlistItem: wanted })
    } catch { toast.error(t('gotCard.checkFailed')) }
  }, [t])
  return <GotCardContext.Provider value={gotCard}>
    {children}
    {offer && <GotCardDialog key={offer.item.id} {...offer} onClose={() => setOffer(null)} />}
  </GotCardContext.Provider>
}

export const useGotCard = () => useContext(GotCardContext)
