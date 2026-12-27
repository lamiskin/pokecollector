import { parseUtcTimestamp } from '../utils/localDate'
import { parseEditedMoneyInputValue } from '../utils/moneyInput'
import { useState, useMemo, useEffect, useCallback } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Trash2, Edit2, Check, X, Heart, Filter, ChevronUp, ChevronDown, LayoutGrid, Library, List, BookOpen, Minus, Plus } from 'lucide-react'
import { addOpenWish, addToWishlist, removeFromWishlist, removeOpenWish, updateOpenWish, updateWishlistItem, clearBinderWish, getApiErrorMessage, getBinderLayout } from '../api/client'
import { useSettings } from '../contexts/SettingsContext'
import { useConfirmDialog } from '../contexts/ConfirmDialogContext'
import { CardDialog, CardPriceDetails } from '../components/card-system'
import TabNav from '../components/TabNav'
import toast from 'react-hot-toast'
import { resolveCardImageUrl } from '../utils/imageUrl'
import { getEffectiveCardPrice } from '../utils/prices'
import { invalidateBinderState, invalidateCardState, invalidateTcgdexFilterLanguages } from '../utils/queryInvalidation'
import { tcgdexLanguageLabel } from '../utils/tcgdexLanguages'
import { useDynamicFilterUrlState } from '../hooks/useDynamicFilterUrlState'
import { useWishlistEntries } from '../hooks/useWishlistEntries'
import { filterWishlist, sortWishlist } from '../utils/wishlistEntries'
import { CardModal } from '../components/CardItem'
import { Link } from 'react-router-dom'
import BinderWishArt from '../components/binders/BinderWishArt'
import BinderWishForm from '../components/binders/BinderWishForm'
import Modal from '../components/ui/Modal'
import { binderMessage, wishDetails, wishNamesCard, wishTitle } from '../utils/binderLayout'
import '../components/binders/binder-layout.css'

const WISHLIST_FILTER_DEFINITIONS = {
  where: { param: 'where', default: '' },
  search: { param: 'q', default: '' },
  filterSet: { param: 'set', default: '' },
  filterRarity: { param: 'rarity', default: '' },
  filterMinPrice: { param: 'min_price', default: '' },
  filterMaxPrice: { param: 'max_price', default: '' },
  filterHasAlert: { param: 'has_alert', default: false, type: 'boolean' },
}

export function shouldSyncWishlistAlertThresholds(initializedKey, nextKey, hasDirtyDraft) {
  return initializedKey !== nextKey || !hasDirtyDraft
}

export function WishlistItemEditor({ item, onDone }) {
  const { t, currency, currencySymbol, exchangeRate, exchangeRateReady, loaded: settingsLoaded, convertEurToDisplay } = useSettings()
  const queryClient = useQueryClient()
  const thresholdKey = `${item.id}:${currency}:${exchangeRate}`
  const canInitializeThresholds = settingsLoaded && exchangeRateReady
  const toInputValue = useCallback(value => (
    value == null ? '' : convertEurToDisplay(value).toFixed(2)
  ), [convertEurToDisplay])
  const [quantity, setQuantity] = useState(item.quantity || 1)
  const [above, setAbove] = useState(() => canInitializeThresholds ? toInputValue(item.price_alert_above) : '')
  const [below, setBelow] = useState(() => canInitializeThresholds ? toInputValue(item.price_alert_below) : '')
  const [initializedThresholdKey, setInitializedThresholdKey] = useState(() => (
    canInitializeThresholds ? thresholdKey : null
  ))
  const [thresholdsDirty, setThresholdsDirty] = useState(false)
  const thresholdValuesReady = canInitializeThresholds && initializedThresholdKey === thresholdKey

  const normalizedQuantity = Math.max(1, Math.min(99, parseInt(quantity, 10) || 1))

  useEffect(() => {
    if (!canInitializeThresholds) {
      setInitializedThresholdKey(null)
      return
    }
    if (!shouldSyncWishlistAlertThresholds(initializedThresholdKey, thresholdKey, thresholdsDirty)) return
    setAbove(toInputValue(item.price_alert_above))
    setBelow(toInputValue(item.price_alert_below))
    setInitializedThresholdKey(thresholdKey)
    setThresholdsDirty(false)
  }, [item.price_alert_above, item.price_alert_below, thresholdKey, canInitializeThresholds, toInputValue, initializedThresholdKey, thresholdsDirty])

  const updateMutation = useMutation({
    mutationFn: () => updateWishlistItem(item.id, {
      quantity: normalizedQuantity,
      price_alert_above: parseEditedMoneyInputValue(above, exchangeRate, item.price_alert_above, null),
      price_alert_below: parseEditedMoneyInputValue(below, exchangeRate, item.price_alert_below, null),
    }),
    onSuccess: () => {
      toast.success(t('wishlist.updated'))
      queryClient.invalidateQueries({ queryKey: ['wishlist'] })
      invalidateTcgdexFilterLanguages(queryClient)
      onDone()
    },
  })

  return (
    <div className="flex items-center gap-2 flex-wrap justify-center">
      <div className="flex items-center gap-1">
        <span className="text-xs text-text-muted">×</span>
        <input type="number" min="1" max="99" step="1" placeholder={t('common.quantity')}
          value={quantity}
          onChange={(e) => setQuantity(e.target.value)} className="input w-16 py-1 text-xs" />
      </div>
      <div className="flex items-center gap-1">
        <span className="text-xs text-text-muted">↑</span>
        <span className="text-xs text-text-muted">{currencySymbol}</span>
        <input type="number" step="0.01" placeholder={t('wishlist.aboveLabel')}
          value={above}
          onChange={(e) => { setAbove(e.target.value); setThresholdsDirty(true) }} disabled={!thresholdValuesReady} className="input w-20 py-1 text-xs" />
      </div>
      <div className="flex items-center gap-1">
        <span className="text-xs text-text-muted">↓</span>
        <span className="text-xs text-text-muted">{currencySymbol}</span>
        <input type="number" step="0.01" placeholder={t('wishlist.belowLabel')}
          value={below}
          onChange={(e) => { setBelow(e.target.value); setThresholdsDirty(true) }} disabled={!thresholdValuesReady} className="input w-20 py-1 text-xs" />
      </div>
      <button onClick={() => updateMutation.mutate()} disabled={!thresholdValuesReady} className="text-green hover:text-green/80 disabled:opacity-50">
        <Check size={14} />
      </button>
      <button onClick={onDone} className="text-text-muted hover:text-text-primary">
        <X size={14} />
      </button>
    </div>
  )
}

function WishlistCardModal({ item, onClose, onAddToCollection, onRemove }) {
  const { t, formatPrice, pricePrimaryField } = useSettings()
  const [activeTab, setActiveTab] = useState('wishlist')
  const card = item.card
  const price = getEffectiveCardPrice(card, null, pricePrimaryField)

  return (
    <CardDialog
      card={card}
      image={resolveCardImageUrl(card)}
      price={price > 0 ? formatPrice(price) : null}
      tabs={[
        { id: 'overview', label: t('cardTabs.overview') },
        { id: 'prices', label: t('cardTabs.prices') },
        { id: 'wishlist', label: t('cardTabs.wishlist') },
      ]}
      activeTab={activeTab}
      onTabChange={setActiveTab}
      onClose={onClose}
    >
      {activeTab === 'overview' && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {[
            [t('card.rarity'), card?.rarity],
            [t('card.type'), card?.supertype],
            [t('card.artist'), card?.artist],
            [t('common.quantity'), item.quantity || 1],
          ].filter(([, value]) => value).map(([label, value]) => (
            <div key={label} className="rounded-xl border border-border bg-bg-card p-3">
              <p className="text-xs text-text-muted">{label}</p>
              <p className="mt-1 text-sm font-bold text-text-primary">{value}</p>
            </div>
          ))}
        </div>
      )}
      {activeTab === 'prices' && (
        <CardPriceDetails card={card} />
      )}
      {activeTab === 'wishlist' && (
        <div className="space-y-4">
          <div className="rounded-xl border border-border bg-bg-card p-4">
            <WishlistItemEditor item={item} onDone={onClose} />
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <button type="button" className="btn-primary justify-center" onClick={() => onAddToCollection(item)}>
              <Check size={14} /> {t('wishlist.addToCollection')}
            </button>
            <button type="button" className="btn-ghost justify-center text-brand-red" onClick={() => onRemove(item)}>
              <Trash2 size={14} /> {t('common.remove')}
            </button>
          </div>
        </div>
      )}
    </CardDialog>
  )
}

const VIEW_KEY = 'pokecollector.wishlist.view'
const savedView = () => { try { return localStorage.getItem(VIEW_KEY) === 'rows' ? 'rows' : 'pictures' } catch { return 'pictures' } }
const slotHref = wish => `/binders/${wish.binder_id}?view=pages&page=${wish.page}&slot=${wish.slot}`
const slotPlace = (t, wish) => `${wish.binder_name} · ${binderMessage(t, 'location', wish)}`

/** One thing wanted, as a picture tile or a row. */
function WishlistEntry({ entry, view, title, t, formatPrice, priceField, editing, quantityBusy, onOpen, onEdit, onEditDone, onQuantity, onGot, onRemove }) {
  const { item, wish } = entry
  const card = item?.card
  const pictures = view === 'pictures'
  const price = card ? getEffectiveCardPrice(card, null, priceField) : null
  const alertAbove = price && item.price_alert_above && price >= item.price_alert_above
  const alertBelow = price && item.price_alert_below && price <= item.price_alert_below
  const detail = card
    ? [card.set_ref?.name, card.number && `#${card.number}`, card.lang && tcgdexLanguageLabel(card.lang), !pictures && card.rarity].filter(Boolean).join(' · ')
    : wishDetails(t, wish)
  const matches = wish?.match_count || 0
  const body = <>
    <span className={pictures ? 'block w-full' : 'block w-12 shrink-0'} aria-hidden="true"><BinderWishArt wish={card ? { ...card, card_id: card.id } : wish} /></span>
    <span className="block min-w-0 flex-1">
      <span className={`block text-sm font-semibold text-text-primary ${pictures ? 'line-clamp-2' : ''}`}>{title}</span>
      <span className="block text-xs text-text-secondary">{detail}</span>
      {matches > 0 && <span className="block text-xs font-semibold text-green">{binderMessage(t, 'wishMatches', { count: matches })}</span>}
    </span>
  </>
  const bodyClass = `flex min-w-0 rounded-lg text-left ${pictures ? 'flex-col gap-2' : 'flex-1 basis-48 items-center gap-3'}`
  const alerts = item && [
    item.price_alert_above && <span key="above" className="badge badge-yellow text-xs">↑ {formatPrice(item.price_alert_above)}</span>,
    item.price_alert_below && <span key="below" className="badge badge-blue text-xs">↓ {formatPrice(item.price_alert_below)}</span>,
  ].filter(Boolean)
  const quantity = item?.quantity || 1

  return (
    <li data-wishlist-entry={entry.kind} className={`rounded-xl border border-border bg-bg-card p-2 ${pictures ? 'flex flex-col gap-2' : 'flex flex-wrap items-center gap-x-3 gap-y-2'}`}>
      {entry.kind === 'slot'
        ? <Link to={slotHref(wish)} className={bodyClass}>{body}</Link>
        : <button type="button" className={bodyClass} onClick={onOpen}>{body}</button>}
      {entry.slots.length > 0 && <div className="flex min-w-0 flex-wrap gap-1">
        {entry.slots.map(slot => <Link key={slot.id} to={slotHref(slot)} className="inline-flex min-h-6 items-center rounded-lg bg-blue/20 px-2 py-0.5 text-xs text-text-primary hover:bg-blue/30">
          {[slotPlace(t, slot), card && slot.variant].filter(Boolean).join(' · ')}
        </Link>)}
      </div>}
      {item && (pictures ? (
        <div className="mt-auto flex flex-wrap items-center gap-1">
          {price > 0 && <span className={`text-sm font-bold ${alertAbove ? 'text-yellow' : alertBelow ? 'text-blue' : 'text-green'}`}>{formatPrice(price)}</span>}
          {quantity > 1 && <span className="badge badge-purple text-xs">×{quantity}</span>}
          {alerts}
        </div>
      ) : editing ? <WishlistItemEditor item={item} onDone={onEditDone} /> : (
        <div className="flex flex-wrap items-center gap-2">
          {alerts}
          {item.notified_at && <span className="text-xs text-text-muted">{t('wishlist.lastNotified')}: {new Date(parseUtcTimestamp(item.notified_at)).toLocaleDateString()}</span>}
          <div className="inline-flex items-center rounded-full border border-border bg-bg-surface">
            <button type="button" aria-label={`${t('common.quantity')} −1`} onClick={() => onQuantity(-1)} disabled={quantity <= 1 || quantityBusy} className="grid h-9 w-8 place-items-center text-text-muted hover:text-text-primary disabled:opacity-30"><Minus size={12} /></button>
            <span className="min-w-6 text-center text-xs font-semibold text-text-primary">×{quantity}</span>
            <button type="button" aria-label={`${t('common.quantity')} +1`} onClick={() => onQuantity(1)} disabled={quantity >= 99 || quantityBusy} className="grid h-9 w-8 place-items-center text-text-muted hover:text-text-primary disabled:opacity-30"><Plus size={12} /></button>
          </div>
          {price > 0 && <span className={`font-bold ${alertAbove ? 'text-yellow' : alertBelow ? 'text-blue' : 'text-green'}`}>{formatPrice(price)}</span>}
          <button type="button" aria-label={t('common.edit')} title={t('wishlist.priceAlerts')} onClick={onEdit} className="grid h-9 w-9 place-items-center text-text-muted hover:text-text-primary"><Edit2 size={16} /></button>
        </div>
      ))}
      <div className={`flex items-center justify-between gap-1 ${pictures ? item ? '' : 'mt-auto' : 'ml-auto'}`}>
        <button type="button" onClick={onGot} title={t('wishlist.addToCollection')} className="btn-ghost min-h-11 whitespace-nowrap px-2 text-xs text-green"><Check size={14} aria-hidden /> {t('wishlist.gotIt')}</button>
        <button type="button" aria-label={t('common.remove')} onClick={onRemove} className="grid h-11 w-9 place-items-center text-text-muted hover:text-brand-red"><Trash2 size={16} /></button>
      </div>
    </li>
  )
}

export default function Wishlist() {
  const { t, formatPrice, pricePrimaryField, convertDisplayToEur } = useSettings()
  const confirmDialog = useConfirmDialog()
  const [editingId, setEditingId] = useState(null)
  const [selectedItem, setSelectedItem] = useState(null)
  // What is being added to the collection: { card, item, variant }.
  const [got, setGot] = useState(null)
  // A wish several cards settle, while asking which one arrived.
  const [gotWish, setGotWish] = useState(null)
  // `true` for a new wish, or the wider wish being changed.
  const [wishForm, setWishForm] = useState(null)
  const [view, setView] = useState(savedView)
  const [sortBy, setSortBy] = useState('created_at')
  const [sortOrder, setSortOrder] = useState('desc')
  const [showFilters, setShowFilters] = useState(false)
  const { filters, updateFilter, clearFilters } = useDynamicFilterUrlState(WISHLIST_FILTER_DEFINITIONS)
  const { where, search, filterSet, filterRarity, filterMinPrice, filterMaxPrice, filterHasAlert } = filters
  const queryClient = useQueryClient()
  const { entries, items, slotWishes, isLoading, incomplete } = useWishlistEntries()

  const COLLECTION_TABS = [
    { to: '/collection', label: t('nav.collection'), icon: Library },
    { to: '/binders', label: t('nav.binders'), icon: BookOpen },
    { to: '/wishlist', label: t('nav.wishlist'), icon: Heart, badge: entries.length },
  ]
  const chooseView = value => {
    setView(value)
    try { localStorage.setItem(VIEW_KEY, value) } catch { /* Only a convenience. */ }
  }
  const titleOf = useCallback(entry => entry.item ? entry.item.card?.name || entry.item.card_id : wishTitle(t, entry.wish), [t])

  const removeMutation = useMutation({
    mutationFn: async ({ entry, slots }) => {
      const layouts = new Map()
      for (const slot of slots) {
        const layout = layouts.get(slot.binder_id) || await getBinderLayout(slot.binder_id)
        // Already filled or changed: there is no wish left to clear.
        if (!layout.wishes?.some(wish => wish.id === slot.id)) continue
        layouts.set(slot.binder_id, await clearBinderWish(slot.binder_id, { page: slot.page, slot: slot.slot, expected_revision: layout.revision }))
      }
      if (entry.kind === 'card') return removeFromWishlist(entry.item.id)
      if (entry.kind === 'open') return removeOpenWish(entry.wish.id)
    },
    onSuccess: () => toast.success(t('wishlist.removed')),
    onError: error => toast.error(getApiErrorMessage(error, t('wishlist.removeFailed'))),
    onSettled: (_data, _error, { slots }) => {
      invalidateCardState(queryClient)
      invalidateTcgdexFilterLanguages(queryClient)
      if (slots.length) invalidateBinderState(queryClient)
    },
  })
  // Asks once, and names the binder slots that would otherwise keep waiting. A
  // slot that would take other cards too is left alone.
  const removeEntry = async entry => {
    const isSlot = entry.kind === 'slot'
    const answer = await confirmDialog({
      title: t('common.remove'),
      message: isSlot
        ? `${titleOf(entry)} · ${slotPlace(t, entry.wish)}. ${t('wishlist.stopSlot')}`
        : `${titleOf(entry)} ${t('wishlist.removeConfirm')}`,
      confirmLabel: t('common.remove'),
      destructive: true,
      ...(!isSlot && entry.slots.length ? { optionLabel: `${t('wishlist.removeSlots')} ${entry.slots.map(wish => `${wish.binder_name} (${binderMessage(t, 'location', wish)})`).join(', ')}` } : {}),
    })
    if (!answer) return false
    removeMutation.mutate({ entry, slots: isSlot || answer.option ? entry.slots : [] })
    return true
  }

  const saveWishMutation = useMutation({
    mutationFn: async ({ body, wish }) => {
      if (body.card_id && !body.rule && !body.alternate_card_ids) {
        await addToWishlist({ card_id: body.card_id, quantity: 1 })
        if (wish) await removeOpenWish(wish.id)
      } else if (wish) await updateOpenWish(wish.id, body)
      else await addOpenWish(body)
    },
    onSuccess: () => {
      toast.success(t('wishlist.updated'))
      setWishForm(null)
    },
    onError: error => toast.error(getApiErrorMessage(error, t('wishlist.saveFailed'))),
    onSettled: () => {
      invalidateTcgdexFilterLanguages(queryClient)
      invalidateCardState(queryClient)
    },
  })
  const wishlisted = useMemo(() => new Set(items.map(item => item.card_id)), [items])

  // Start on the finish a binder slot asked for, so the copy fits it.
  const wantedVariant = card => slotWishes.find(wish => wish.variant && wishNamesCard(wish, card?.id))?.variant || null
  const gotEntry = entry => entry.item
    ? setGot({ card: entry.item.card, item: entry.item, variant: wantedVariant(entry.item.card) })
    : setGotWish(entry.wish)

  const quantityMutation = useMutation({
    mutationFn: ({ item, quantity }) => updateWishlistItem(item.id, { quantity }),
    onSuccess: () => {
      toast.success(t('wishlist.updated'))
      queryClient.invalidateQueries({ queryKey: ['wishlist'] })
      invalidateTcgdexFilterLanguages(queryClient)
    },
  })
  const changeQuantity = (item, delta) => {
    const quantity = Math.max(1, Math.min(99, (item.quantity || 1) + delta))
    if (quantity !== item.quantity) quantityMutation.mutate({ item, quantity })
  }

  const sets = useMemo(() => {
    const map = new Map()
    items.forEach(i => {
      const s = i.card?.set_ref
      if (s?.id) map.set(s.id, s.name)
    })
    return [...map.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [items])
  const rarities = useMemo(() => [...new Set(items.map(i => i.card?.rarity).filter(Boolean))].sort(), [items])
  const inBinders = entries.filter(entry => entry.slots.length).length
  const hasActiveFilters = Boolean(filterSet || filterRarity || filterMinPrice || filterMaxPrice || filterHasAlert)

  const shown = useMemo(() => sortWishlist(filterWishlist(entries, {
    where, search, set: filterSet, rarity: filterRarity, minPrice: filterMinPrice, maxPrice: filterMaxPrice, hasAlert: filterHasAlert, priceField: pricePrimaryField, titleOf, convertDisplayToEur,
  }), { by: sortBy, order: sortOrder, priceField: pricePrimaryField, titleOf }),
  [entries, where, search, filterSet, filterRarity, filterMinPrice, filterMaxPrice, filterHasAlert, sortBy, sortOrder, pricePrimaryField, titleOf, convertDisplayToEur])

  const scopes = [['', 'scopeAll', entries.length], ['binder', 'scopeBinder', inBinders], ['other', 'scopeOther', entries.length - inBinders]]
  const toggleClass = active => `min-h-11 rounded-lg border px-3 text-sm font-medium transition-colors ${active ? 'border-brand-red bg-brand-red/15 text-text-primary' : 'border-border text-text-secondary hover:text-text-primary'}`

  return (
    <div className="space-y-4 pb-2">
      <TabNav tabs={COLLECTION_TABS} />
      <div className="flex items-center justify-between gap-2 mb-4 flex-wrap">
        <div className="min-w-0">
          <h1 className="text-xl font-bold text-text-primary flex items-center gap-2">
            <Heart size={24} className="text-brand-red" />
            {t('wishlist.title')}
          </h1>
          <p className="text-sm text-text-secondary mt-1">{t('wishlist.subtitle')}</p>
        </div>
        <button type="button" className="btn-primary min-h-11" onClick={() => setWishForm(true)}><Plus size={16} aria-hidden /> {t('wishlist.addWish')}</button>
      </div>

      {incomplete && <p role="alert" className="card text-sm text-yellow">{t('wishlist.partFailed')}</p>}
      {isLoading ? (
        <div className="space-y-3">
          {[...Array(3)].map((_, i) => <div key={i} className="skeleton h-20 rounded-xl" />)}
        </div>
      ) : entries.length === 0 ? !incomplete && (
        <div className="card text-center py-20">
          <Heart size={48} className="mx-auto mb-4 text-text-muted" />
          <p className="text-text-muted">{t('wishlist.empty')}</p>
          <p className="text-xs text-text-muted mt-1">{t('wishlist.emptyHint')}</p>
        </div>
      ) : (
        <>
          <div className="card space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <div role="group" aria-label={t('wishlist.scope')} className="flex flex-wrap gap-2">
                {scopes.map(([value, label, count]) => <button key={value || 'all'} type="button" aria-pressed={where === value} className={toggleClass(where === value)} onClick={() => updateFilter('where', value)}>{t(`wishlist.${label}`).replace('{count}', count)}</button>)}
              </div>
              <input type="search" className="input min-h-11 min-w-0 flex-1 basis-48" aria-label={t('wishlist.find')} placeholder={t('wishlist.find')} value={search} onChange={event => updateFilter('search', event.target.value)} />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select aria-label={t('wishlist.sortBy')} className="select min-h-11 w-36 text-sm" value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
                <option value="created_at">{t('wishlist.sortAdded')}</option>
                <option value="price">{t('wishlist.sortPrice')}</option>
                <option value="name">{t('wishlist.sortName')}</option>
              </select>
              <button type="button" onClick={() => setSortOrder(o => o === 'asc' ? 'desc' : 'asc')} aria-label={sortOrder === 'asc' ? t('common.sortDescending') : t('common.sortAscending')} className="btn-ghost min-h-11 px-2">
                {sortOrder === 'asc' ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>
              {items.length > 0 && <button type="button" aria-expanded={showFilters} onClick={() => setShowFilters(current => !current)}
                className={`btn-ghost min-h-11 px-3 text-sm ${showFilters || hasActiveFilters ? 'border-brand-red/30 text-brand-red' : ''}`}>
                <Filter size={14} /> {t('common.filter')}
                {hasActiveFilters && <span className="ml-1 bg-brand-red text-white text-xs rounded-full w-4 h-4 flex items-center justify-center leading-none">!</span>}
              </button>}
              <span className="text-xs text-text-muted" aria-live="polite">{shown.length} / {entries.length}</span>
              <div role="group" aria-label={t('wishlist.view')} className="ml-auto flex gap-1">
                {[['pictures', LayoutGrid], ['rows', List]].map(([value, Icon]) => <button key={value} type="button" aria-label={t(`wishlist.${value}`)} title={t(`wishlist.${value}`)} aria-pressed={view === value} onClick={() => chooseView(value)}
                  className={`grid h-11 w-11 place-items-center rounded-lg ${view === value ? 'bg-brand-red text-white' : 'text-text-muted hover:text-text-primary'}`}><Icon size={18} aria-hidden /></button>)}
              </div>
            </div>

            {(showFilters && items.length > 0) && (
              <div className="pt-3 border-t border-border grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                <div>
                  <label htmlFor="wishlist-filter-set" className="text-xs text-text-muted mb-1 block">{t('wishlist.filterSet')}</label>
                  <select id="wishlist-filter-set" className="select text-sm py-1.5" value={filterSet} onChange={(e) => updateFilter('filterSet', e.target.value)}>
                    <option value="">{t('wishlist.allSets')}</option>
                    {sets.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
                  </select>
                </div>
                <div>
                  <label htmlFor="wishlist-filter-rarity" className="text-xs text-text-muted mb-1 block">{t('wishlist.filterRarity')}</label>
                  <select id="wishlist-filter-rarity" className="select text-sm py-1.5" value={filterRarity} onChange={(e) => updateFilter('filterRarity', e.target.value)}>
                    <option value="">{t('wishlist.allRarities')}</option>
                    {rarities.map(r => <option key={r} value={r}>{r}</option>)}
                  </select>
                </div>
                <div>
                  <label htmlFor="wishlist-filter-min-price" className="text-xs text-text-muted mb-1 block">{t('wishlist.filterMinPrice')}</label>
                  <input id="wishlist-filter-min-price" type="number" min="0" step="0.01" placeholder="0" value={filterMinPrice}
                    onChange={(e) => updateFilter('filterMinPrice', e.target.value)} className="input text-sm py-1.5" />
                </div>
                <div>
                  <label htmlFor="wishlist-filter-max-price" className="text-xs text-text-muted mb-1 block">{t('wishlist.filterMaxPrice')}</label>
                  <input id="wishlist-filter-max-price" type="number" min="0" step="0.01" placeholder="∞" value={filterMaxPrice}
                    onChange={(e) => updateFilter('filterMaxPrice', e.target.value)} className="input text-sm py-1.5" />
                </div>
                <label className="flex items-center gap-2 cursor-pointer mt-4">
                  <input type="checkbox" checked={filterHasAlert} onChange={(e) => updateFilter('filterHasAlert', e.target.checked)}
                    className="w-4 h-4 accent-brand-red" />
                  <span className="text-xs text-text-secondary">{t('wishlist.filterHasAlert')}</span>
                </label>
                <p className="col-span-full text-xs text-text-secondary">{t('wishlist.filterExactOnly')}</p>
                <div className="col-span-full flex justify-start border-t border-border pt-3">
                  <button type="button" className="btn-ghost" onClick={clearFilters}>
                    <X size={14} /> {t('common.clear')}
                  </button>
                </div>
              </div>
            )}
          </div>

          {shown.length === 0 ? (
            <div className="card text-center py-12">
              <p className="text-text-muted">{t('wishlist.noResults')}</p>
            </div>
          ) : (
            <ul aria-label={t('wishlist.title')} className={view === 'pictures' ? 'grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6' : 'space-y-2'}>
              {shown.map(entry => <WishlistEntry key={entry.key} entry={entry} view={view} title={titleOf(entry)} t={t} formatPrice={formatPrice} priceField={pricePrimaryField}
                editing={entry.item && editingId === entry.item.id} quantityBusy={quantityMutation.isPending}
                onOpen={() => entry.item ? setSelectedItem(entry.item) : setWishForm(entry.wish)}
                onEdit={() => setEditingId(entry.item.id)} onEditDone={() => setEditingId(null)}
                onQuantity={delta => changeQuantity(entry.item, delta)} onGot={() => gotEntry(entry)} onRemove={() => removeEntry(entry)} />)}
            </ul>
          )}
        </>
      )}
      {selectedItem && (
        <WishlistCardModal
          item={selectedItem}
          onClose={() => setSelectedItem(null)}
          onAddToCollection={(item) => {
            setSelectedItem(null)
            setGot({ card: item.card, item, variant: wantedVariant(item.card) })
          }}
          onRemove={async (item) => {
            const entry = entries.find(other => other.item?.id === item.id)
            if (!entry || await removeEntry(entry)) setSelectedItem(null)
          }}
        />
      )}
      {gotWish && (
        <Modal isOpen onClose={() => setGotWish(null)} title={`${t('wishlist.gotIt')}: ${wishTitle(t, gotWish)}`} size="lg">
          <div className="p-4 sm:p-5">
            <BinderWishForm t={t} initialSearch={gotWish.name} onPickCard={card => { setGot({ card, item: null, variant: gotWish.variant }); setGotWish(null) }} />
          </div>
        </Modal>
      )}
      {got && (
        <CardModal
          card={got.card}
          initialTab="add"
          onClose={() => setGot(null)}
          wishlistItem={got.item}
          initialVariant={got.variant}
        />
      )}
      {wishForm && (
        <Modal isOpen onClose={() => setWishForm(null)} title={t(wishForm === true ? 'wishlist.addWish' : 'binderLayout.wishCurrent')} size="lg">
          <div className="p-4 sm:p-5">
            <BinderWishForm t={t} forWishlist wish={wishForm === true ? undefined : wishForm} busy={saveWishMutation.isPending} wishlisted={wishlisted}
              onCancel={() => setWishForm(null)} onSave={body => saveWishMutation.mutate({ body, wish: wishForm === true ? null : wishForm })} />
          </div>
        </Modal>
      )}
    </div>
  )
}
