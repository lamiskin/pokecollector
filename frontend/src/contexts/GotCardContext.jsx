import { createContext, useCallback, useContext, useMemo, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import toast from 'react-hot-toast'
import { fillBinderSlot, getApiErrorMessage, getBinderLayout, getBinderWishes, getOpenWishes, getWishlist, moveBinderPlacement, removeFromWishlist, removeOpenWish } from '../api/client'
import Modal from '../components/ui/Modal'
import { useSettings } from './SettingsContext'
import { binderMessage, isOpenWish, wishDetails, wishNamesCard, wishTitle } from '../utils/binderLayout'
import { invalidateBinderState, invalidateCardState, invalidateTcgdexFilterLanguages } from '../utils/queryInvalidation'

const GotCardContext = createContext({ gotCard: () => {}, gotCards: () => {} })

// How much a wish would accept, roughly: the pickiest slots are served first.
const RULE_OPENNESS = { set: 100, name: 200, special: 300, normal: 400 }
const openness = wish => RULE_OPENNESS[wish.rule] || (wish.dex_id ? 1000 : wish.alternates?.length || 0)
const isFor = (wish, itemId) => wish.matches.some(match => match.collection_item_id === itemId)

// A wishlist row: one exact card, or a wider wish that any fitting copy settles.
const takeOff = row => row.openWish ? removeOpenWish(row.openWish.id) : removeFromWishlist(row.id)
const rowIsFor = (row, item) => row.openWish ? isFor(row.openWish, item.id) : row.card_id === item.card_id

/** The wanted slots a new copy can fill, those it fits first. */
export function slotsForCopy(wishes, item) {
  const fits = wish => isFor(wish, item.id)
  return wishes.filter(wish => fits(wish) || wishNamesCard(wish, item.card_id))
    .map(wish => ({ ...wish, fits: fits(wish) }))
    .sort((a, b) => b.fits - a.fits)
}

/**
 * Gives each slot its own copy, as far as the copies go. Slots are served in
 * order; a later slot may move an earlier one to another copy that also fits,
 * but never takes its place. Returns a Map of slot id to collection item id.
 */
export function assignCopies(slots, items) {
  const held = new Map(items.map(item => [item.id, []]))
  const room = new Map(items.map(item => [item.id, item.quantity]))
  const give = (slot, seen) => items.some(({ id }) => {
    if (seen.has(id) || !isFor(slot, id)) return false
    seen.add(id)
    const slotsHeld = held.get(id)
    if (slotsHeld.length < room.get(id)) { slotsHeld.push(slot); return true }
    return slotsHeld.some((other, index) => {
      if (!give(other, seen)) return false
      slotsHeld[index] = slot
      return true
    })
  })
  slots.forEach(slot => give(slot, new Set()))
  return new Map([...held].flatMap(([id, given]) => given.map(slot => [slot.id, id])))
}

/**
 * Puts one owned copy in a wanted slot and returns the binder's new layout. A
 * copy already waiting in that binder (a scan can be filed there) is moved
 * rather than added a second time.
 */
async function placeCopy(slot, itemId, known, changedMessage) {
  const layout = known || await getBinderLayout(slot.binder_id)
  // The slot may have been filled or changed while the dialog was open.
  if (!layout.wishes?.some(wish => wish.id === slot.id)) throw new Error(changedMessage)
  const at = { page: slot.page, slot: slot.slot, expected_revision: layout.revision }
  const waiting = layout.entries?.find(entry => entry.collection_item_id === itemId && entry.unplaced_quantity > 0)
  return waiting
    ? moveBinderPlacement(slot.binder_id, { ...at, binder_card_id: waiting.binder_card_id, placement_id: null, confirm_occupied: false })
    : fillBinderSlot(slot.binder_id, { ...at, collection_item_id: itemId })
}

function GotCardDialog({ item, name, slots, wishlistItem, onClose }) {
  const { t } = useSettings()
  const client = useQueryClient()
  // A version other than the one asked for is offered, but never preselected.
  const [slotId, setSlotId] = useState(slots[0]?.fits ? slots[0].id : '')
  const [placed, setPlaced] = useState(false)
  // Keep the wish while more copies are wanted than this one.
  const [clearWish, setClearWish] = useState(Boolean(wishlistItem) && (wishlistItem.quantity || 1) <= 1
    && (Boolean(wishlistItem.openWish) || !slots.length || slots.length === 1 && slots[0].fits))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const slot = slots.find(wish => wish.id === slotId)

  const save = async event => {
    event.preventDefault()
    setBusy(true); setError('')
    try {
      if (slot && !placed) {
        await placeCopy(slot, item.id, null, t('gotCard.slotChanged'))
        setPlaced(true)
        toast.success(`${name} · ${slot.binder_name} · ${binderMessage(t, 'location', slot)}`)
        invalidateBinderState(client)
      }
      if (wishlistItem && clearWish) {
        await takeOff(wishlistItem)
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
          wish.fits ? isOpenWish(wish) && wishTitle(t, wish) : `${t('gotCard.different')} ${wishDetails(t, { ...wish, number: null })}`))}
        {option('', t('gotCard.noSlot'))}
      </fieldset>}
      {wishlistItem && <label className="flex min-h-11 cursor-pointer items-center gap-3 text-sm">
        <input type="checkbox" className="h-4 w-4 shrink-0 accent-brand-red" checked={clearWish} disabled={busy} onChange={event => setClearWish(event.target.checked)} />
        <span>{t('gotCard.clearWish')}{wishlistItem.openWish && <span className="block text-xs text-text-secondary">{wishTitle(t, wishlistItem.openWish)}</span>}</span>
      </label>}
      {error && <p role="alert" className="text-sm text-brand-red">{error}</p>}
      <div className="flex justify-end gap-2 border-t border-border pt-4">
        <button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={onClose}>{t('gotCard.notNow')}</button>
        <button type="submit" className="btn-primary min-h-11" disabled={busy || !slot && !clearWish}>{slot ? t('gotCard.place') : t('common.save')}</button>
      </div>
    </form>
  </Modal>
}

/** One summary for several new copies: a tick per wanted slot and wishlist card. */
function GotCardsDialog({ items, slots, wishlistItems, onClose }) {
  const { t } = useSettings()
  const client = useQueryClient()
  const [first] = useState(() => assignCopies(slots, items))
  const [ticked, setTicked] = useState(() => new Set(first.keys()))
  // Slots already filled by an attempt that stopped later on.
  const [placed, setPlaced] = useState(() => new Map())
  const [cleared, setCleared] = useState(() => new Set(wishlistItems.filter(row => {
    if (row.openWish) return true
    const got = items.filter(item => item.card_id === row.card_id).reduce((sum, item) => sum + item.quantity, 0)
    // Keep the wish while more copies are wanted, here or by another slot.
    return got >= (row.quantity || 1) && slots.every(slot => !wishNamesCard(slot, row.card_id) || first.has(slot.id)) && !row.stillWanted
  }).map(row => row.id)))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const names = new Map(items.map(item => [item.id, item.name]))
  const left = items.map(item => ({ ...item, quantity: item.quantity - [...placed.values()].filter(id => id === item.id).length }))
  const open = slots.filter(slot => ticked.has(slot.id) && !placed.has(slot.id))
  const given = assignCopies(open, left)
  const toggle = (setter, id) => { setError(''); setter(previous => { const next = new Set(previous); if (!next.delete(id)) next.add(id); return next }) }
  const wantedCount = items.filter(item => slots.some(slot => isFor(slot, item.id)) || wishlistItems.some(row => rowIsFor(row, item))).length

  const save = async event => {
    event.preventDefault()
    setBusy(true); setError('')
    const layouts = new Map()
    const done = new Map(placed)
    try {
      for (const slot of open) {
        layouts.set(slot.binder_id, await placeCopy(slot, given.get(slot.id), layouts.get(slot.binder_id), `${slot.binder_name} · ${binderMessage(t, 'location', slot)}: ${t('gotCard.slotChangedOne')}`))
        done.set(slot.id, given.get(slot.id))
      }
      const removed = wishlistItems.filter(row => cleared.has(row.id))
      for (const row of removed) await takeOff(row)
      toast.success([done.size && t('gotCard.placedCount').replace('{count}', done.size), removed.length && t('gotCard.clearedCount').replace('{count}', removed.length)].filter(Boolean).join(' · '))
      onClose()
    } catch (e) {
      setPlaced(done)
      setError(e.response ? getApiErrorMessage(e, t('gotCard.failedMany')) : e.message || t('gotCard.failedMany'))
    } finally {
      setBusy(false)
      invalidateBinderState(client)
      invalidateCardState(client)
      invalidateTcgdexFilterLanguages(client)
    }
  }

  const row = (key, title, detail, checked, disabled, onChange) => <label key={key} className={`flex min-h-11 items-center gap-3 rounded-xl border p-3 text-sm ${checked ? 'border-brand-red bg-brand-red/10' : 'border-border'} ${disabled ? 'opacity-60' : 'cursor-pointer'}`}>
    <input type="checkbox" className="h-4 w-4 shrink-0 accent-brand-red" checked={checked} disabled={disabled} onChange={onChange} />
    <span className="min-w-0"><span className="block font-semibold text-text-primary">{title}</span>{detail && <span className="block text-xs text-text-secondary">{detail}</span>}</span>
  </label>

  return <Modal isOpen onClose={busy ? undefined : onClose} title={t('gotCard.titleMany')} size="sm" mobileSheet={false} overlayClassName="z-[500]">
    <form className="space-y-4 p-5" onSubmit={save}>
      <p className="text-sm text-text-secondary">{t(wantedCount === 1 ? 'gotCard.wantedOne' : 'gotCard.wantedMany').replace('{count}', wantedCount)}</p>
      <div className="max-h-[50vh] space-y-4 overflow-y-auto">
        {slots.length > 0 && <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-semibold">{t('gotCard.placeMany')}</legend>
          {slots.map(slot => {
            const isPlaced = placed.has(slot.id)
            const isTicked = isPlaced || ticked.has(slot.id)
            // Every fitting copy may already be going to another ticked slot.
            const spare = isTicked || assignCopies([...open, slot], left).has(slot.id)
            const copy = names.get(placed.get(slot.id) ?? given.get(slot.id) ?? items.find(item => isFor(slot, item.id))?.id)
            return row(slot.id, copy, `${slot.binder_name} · ${binderMessage(t, 'location', slot)}${isOpenWish(slot) ? ` · ${wishTitle(t, slot)}` : ''}${spare ? '' : ` · ${t('gotCard.noneLeft')}`}`, isTicked, busy || isPlaced || !spare, () => toggle(setTicked, slot.id))
          })}
        </fieldset>}
        {wishlistItems.length > 0 && <fieldset className="space-y-2">
          <legend className="mb-2 text-sm font-semibold">{t('gotCard.clearWish')}</legend>
          {wishlistItems.map(item => row(`wish-${item.id}`, item.openWish ? wishTitle(t, item.openWish) : item.card?.name || item.card_id, item.quantity > 1 && t('gotCard.wantedQuantity').replace('{count}', item.quantity), cleared.has(item.id), busy, () => toggle(setCleared, item.id)))}
        </fieldset>}
      </div>
      {error && <p role="alert" className="text-sm text-brand-red">{error}</p>}
      <div className="flex justify-end gap-2 border-t border-border pt-4">
        <button type="button" className="btn-ghost min-h-11" disabled={busy} onClick={onClose}>{t('gotCard.notNow')}</button>
        <button type="submit" className="btn-primary min-h-11" disabled={busy || !open.length && !cleared.size}>{t('common.save')}</button>
      </div>
    </form>
  </Modal>
}

const list = value => Array.isArray(value) ? value : []

/**
 * After copies join the collection, offers to put them in the binder slots
 * that want them and to take the cards off the wishlist. Silent when nothing
 * wants them. `gotCard` handles one copy, `gotCards` one summary for several.
 */
export function GotCardProvider({ children }) {
  const { t } = useSettings()
  const [offer, setOffer] = useState(null)
  const gotCards = useCallback(async (added, { wishlistItem } = {}) => {
    const byId = new Map()
    for (const item of added || []) {
      if (!item?.id) continue
      const quantity = Number(item.quantity) || 1
      byId.set(item.id, { ...item, quantity: quantity + (byId.get(item.id)?.quantity || 0) })
    }
    const items = [...byId.values()]
    if (!items.length) return
    const isListed = row => row.id === wishlistItem?.id || items.some(item => item.card_id === row.card_id)
    try {
      const [wishes, wishlist, open] = await Promise.all([getBinderWishes().then(list), getWishlist().then(r => list(r.data)), getOpenWishes().then(list)])
      const settled = open.filter(wish => items.some(item => isFor(wish, item.id))).map(wish => ({ id: `open-${wish.id}`, quantity: 1, openWish: wish }))
      const key = `${Date.now()}`
      if (items.length === 1 && items[0].quantity === 1) {
        const slots = slotsForCopy(wishes, items[0])
        const rows = [wishlist.find(row => wishlistItem ? row.id === wishlistItem.id : isListed(row)), ...settled].filter(Boolean)
        // One dialog line can only clear one wish; the summary clears several.
        if (rows.length < 2) {
          if (slots.length || rows.length) setOffer({ key, item: items[0], name: items[0].name, slots, wishlistItem: rows[0] })
          return
        }
      }
      // One card first, then a choice of cards, then rules, then any Charizard.
      const slots = wishes.filter(wish => items.some(item => isFor(wish, item.id))).sort((a, b) => openness(a) - openness(b))
      const wishlistItems = wishlist.filter(isListed)
        .map(row => ({ ...row, stillWanted: wishes.some(wish => wishNamesCard(wish, row.card_id) && !slots.includes(wish)) }))
        .concat(settled)
      if (slots.length || wishlistItems.length) setOffer({ key, items, slots, wishlistItems })
    } catch { toast.error(t(items.length === 1 ? 'gotCard.checkFailed' : 'gotCard.checkFailedMany')) }
  }, [t])
  const value = useMemo(() => ({
    gotCards,
    gotCard: (item, { name, quantity = 1, wishlistItem } = {}) => gotCards(item?.id ? [{ id: item.id, card_id: item.card_id, name, quantity }] : [], { wishlistItem }),
  }), [gotCards])
  const Dialog = offer?.items ? GotCardsDialog : GotCardDialog
  return <GotCardContext.Provider value={value}>
    {children}
    {offer && (({ key, ...props }) => <Dialog key={key} {...props} onClose={() => setOffer(null)} />)(offer)}
  </GotCardContext.Provider>
}

export const useGotCard = () => useContext(GotCardContext).gotCard
export const useGotCards = () => useContext(GotCardContext).gotCards
