import { useState, useMemo, useEffect, useCallback } from 'react'
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query'
import { Trash2, Edit2, Check, X, Heart, Filter, SortAsc, ChevronUp, ChevronDown, Library, BookOpen, Minus, Plus } from 'lucide-react'
import { addToWishlist, getBinderWishes, getWishlist, removeFromWishlist, updateWishlistItem, clearBinderWish, getApiErrorMessage, getBinderLayout } from '../api/client'
import { useSettings } from '../contexts/SettingsContext'
import { useConfirmDialog } from '../contexts/ConfirmDialogContext'
import { CardDialog, CardIdentity, CardPriceDetails, CardRow, getCardSetNumber } from '../components/card-system'
import TabNav from '../components/TabNav'
import toast from 'react-hot-toast'
import { resolveCardImageUrl } from '../utils/imageUrl'
import { getEffectiveCardPrice } from '../utils/prices'
import { invalidateBinderState, invalidateCardState, invalidateTcgdexFilterLanguages } from '../utils/queryInvalidation'
import { tcgdexLanguageLabel } from '../utils/tcgdexLanguages'
import { useDynamicFilterUrlState } from '../hooks/useDynamicFilterUrlState'
import { CardModal } from '../components/CardItem'
import { Link } from 'react-router-dom'
import BinderWishArt from '../components/binders/BinderWishArt'
import BinderWishForm from '../components/binders/BinderWishForm'
import Modal from '../components/ui/Modal'
import { binderMessage, isOpenWish, wishDetails, wishNamesCard, wishTitle } from '../utils/binderLayout'
import '../components/binders/binder-layout.css'

const WISHLIST_FILTER_DEFINITIONS = {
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
  const { t, currency, currencySymbol, exchangeRate, exchangeRateReady, loaded: settingsLoaded, convertEurToDisplay, convertDisplayToEur } = useSettings()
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
      price_alert_above: above ? convertDisplayToEur(parseFloat(above)) : null,
      price_alert_below: below ? convertDisplayToEur(parseFloat(below)) : null,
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

function BinderWishes({ wishes, t }) {
  if (!wishes.length) return null
  return (
    <section className="card space-y-3" aria-labelledby="binder-wishes">
      <div>
        <h2 id="binder-wishes" className="font-semibold text-text-primary">{t('binderLayout.wishPage')} ({wishes.length})</h2>
        <p className="text-xs text-text-secondary">{t('binderLayout.wishPageHelp')}</p>
      </div>
      <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {wishes.map(wish => (
          <li key={wish.id}>
            <Link to={`/binders/${wish.binder_id}?view=pages&page=${wish.page}&slot=${wish.slot}`} className="flex h-full items-center gap-3 rounded-xl border border-border bg-bg-surface p-2 hover:border-text-muted">
              <span className="block w-12 shrink-0" aria-hidden="true"><BinderWishArt wish={wish} /></span>
              <span className="min-w-0 flex-1 text-xs text-text-secondary">
                <span className="block truncate text-sm font-semibold text-text-primary">{wishTitle(t, wish)}</span>
                <span className="block truncate">{wishDetails(t, wish)}</span>
                <span className="block truncate">{wish.binder_name} · {binderMessage(t, 'location', wish)}</span>
                {wish.match_count > 0 && <span className="block font-semibold text-green">{binderMessage(t, 'wishMatches', { count: wish.match_count })}</span>}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  )
}

export default function Wishlist() {
  const { t, formatPrice, pricePrimaryField } = useSettings()
  const confirmDialog = useConfirmDialog()
  const [editingId, setEditingId] = useState(null)
  const [selectedItem, setSelectedItem] = useState(null)
  // The wishlist item whose card is being added to the collection.
  const [gotItem, setGotItem] = useState(null)
  const [addingWish, setAddingWish] = useState(false)
  const [sortBy, setSortBy] = useState('created_at')
  const [sortOrder, setSortOrder] = useState('desc')
  const [showFilters, setShowFilters] = useState(false)
  const {
    filters,
    updateFilter,
    clearFilters,
  } = useDynamicFilterUrlState(WISHLIST_FILTER_DEFINITIONS)
  const { filterSet, filterRarity, filterMinPrice, filterMaxPrice, filterHasAlert } = filters
  const queryClient = useQueryClient()

  const { data: items = [], isLoading } = useQuery({
    queryKey: ['wishlist'],
    queryFn: () => getWishlist().then(r => r.data),
  })

  const { data: binderWishes } = useQuery({ queryKey: ['binder-wishes'], queryFn: getBinderWishes, staleTime: 0 })

  const COLLECTION_TABS = [
    { to: '/collection', label: t('nav.collection'), icon: Library },
    { to: '/binders', label: t('nav.binders'), icon: BookOpen },
    { to: '/wishlist', label: t('nav.wishlist'), icon: Heart, badge: items.length },
  ]

  const removeMutation = useMutation({
    mutationFn: async ({ id, slots }) => {
      const layouts = new Map()
      for (const slot of slots) {
        const layout = layouts.get(slot.binder_id) || await getBinderLayout(slot.binder_id)
        // Already filled or changed: there is no wish left to clear.
        if (!layout.wishes?.some(wish => wish.id === slot.id)) continue
        layouts.set(slot.binder_id, await clearBinderWish(slot.binder_id, { page: slot.page, slot: slot.slot, expected_revision: layout.revision }))
      }
      return removeFromWishlist(id)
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
  const removeWish = async item => {
    const slots = (Array.isArray(binderWishes) ? binderWishes : []).filter(wish => wish.card_id === item.card_id && !isOpenWish(wish))
    const answer = await confirmDialog({
      title: t('common.remove'),
      message: `${item.card?.name} ${t('wishlist.removeConfirm')}`,
      confirmLabel: t('common.remove'),
      destructive: true,
      ...(slots.length ? { optionLabel: `${t('wishlist.removeSlots')} ${slots.map(wish => `${wish.binder_name} (${binderMessage(t, 'location', wish)})`).join(', ')}` } : {}),
    })
    if (!answer) return false
    removeMutation.mutate({ id: item.id, slots: answer.option ? slots : [] })
    return true
  }

  const addWishMutation = useMutation({
    mutationFn: card => addToWishlist({ card_id: card.card_id, quantity: 1 }),
    onSuccess: (_response, card) => {
      toast.success(`${card.name} ${t('card.addedToWishlist')}`)
      invalidateTcgdexFilterLanguages(queryClient)
      // Awaited so the result stays disabled until it shows as added; a second
      // tap would otherwise raise the wanted quantity.
      invalidateCardState(queryClient)
      return queryClient.invalidateQueries({ queryKey: ['wishlist'] })
    },
    onError: () => toast.error(t('card.wishlistFailed')),
  })
  const wishlisted = useMemo(() => new Set(items.map(item => item.card_id)), [items])

  // Start on the finish a binder slot asked for, so the copy fits it.
  const wantedVariant = card => (Array.isArray(binderWishes) ? binderWishes : []).find(wish => wish.variant && wishNamesCard(wish, card?.id))?.variant || null

  const quantityMutation = useMutation({
    mutationFn: ({ item, quantity }) => updateWishlistItem(item.id, { quantity }),
    onSuccess: () => {
      toast.success(t('wishlist.updated'))
      queryClient.invalidateQueries({ queryKey: ['wishlist'] })
      invalidateTcgdexFilterLanguages(queryClient)
    },
  })

  const changeQuantity = (item, delta) => {
    const nextQuantity = Math.max(1, Math.min(99, (item.quantity || 1) + delta))
    if (nextQuantity !== item.quantity) {
      quantityMutation.mutate({ item, quantity: nextQuantity })
    }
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
  const totalCopies = useMemo(() => items.reduce((sum, item) => sum + (item.quantity || 1), 0), [items])

  const hasActiveFilters = filterSet || filterRarity || filterMinPrice || filterMaxPrice || filterHasAlert

  const filtered = useMemo(() => {
    let result = items.filter(item => {
      const price = getEffectiveCardPrice(item.card, null, pricePrimaryField)
      if (filterSet && item.card?.set_ref?.id !== filterSet) return false
      if (filterRarity && item.card?.rarity !== filterRarity) return false
      if (filterMinPrice && (price == null || price < parseFloat(filterMinPrice))) return false
      if (filterMaxPrice && (price == null || price > parseFloat(filterMaxPrice))) return false
      if (filterHasAlert && !item.price_alert_above && !item.price_alert_below) return false
      return true
    })

    result = [...result].sort((a, b) => {
      let valA, valB
      switch (sortBy) {
        case 'price': valA = getEffectiveCardPrice(a.card, null, pricePrimaryField) || -1; valB = getEffectiveCardPrice(b.card, null, pricePrimaryField) || -1; break
        case 'name': valA = (a.card?.name || '').toLowerCase(); valB = (b.card?.name || '').toLowerCase(); break
        case 'created_at': valA = a.created_at || ''; valB = b.created_at || ''; break
        default: return 0
      }
      if (valA < valB) return sortOrder === 'asc' ? -1 : 1
      if (valA > valB) return sortOrder === 'asc' ? 1 : -1
      return 0
    })

    return result
  }, [items, filterSet, filterRarity, filterMinPrice, filterMaxPrice, filterHasAlert, sortBy, sortOrder, pricePrimaryField])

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
        <button type="button" className="btn-primary min-h-11" onClick={() => setAddingWish(true)}><Plus size={16} aria-hidden /> {t('wishlist.addWish')}</button>
      </div>

      <BinderWishes wishes={Array.isArray(binderWishes) ? binderWishes : []} t={t} />

      {isLoading ? (
        <div className="space-y-3">
          {[...Array(3)].map((_, i) => <div key={i} className="skeleton h-20 rounded-xl" />)}
        </div>
      ) : items.length === 0 ? (
        <div className="card text-center py-20">
          <Heart size={48} className="mx-auto mb-4 text-text-muted" />
          <p className="text-text-muted">{t('wishlist.empty')}</p>
          <p className="text-xs text-text-muted mt-1">{t('wishlist.emptyHint')}</p>
        </div>
      ) : (
        <>
          {/* Sort & Filter Bar */}
          <div className="card space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex items-center gap-2">
                <SortAsc size={14} className="text-text-muted" />
                <select className="select text-sm py-1.5 w-40" value={sortBy} onChange={(e) => setSortBy(e.target.value)}>
                  <option value="created_at">{t('wishlist.sortAdded')}</option>
                  <option value="price">{t('wishlist.sortPrice')}</option>
                  <option value="name">{t('wishlist.sortName')}</option>
                </select>
                <button onClick={() => setSortOrder(o => o === 'asc' ? 'desc' : 'asc')} aria-label={sortOrder === 'asc' ? t('common.sortDescending') : t('common.sortAscending')} className="btn-ghost py-1.5 px-2">
                  {sortOrder === 'asc' ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                </button>
              </div>

              <button onClick={() => setShowFilters(current => !current)}
                className={`btn-ghost text-sm py-1.5 ${showFilters || hasActiveFilters ? 'border-brand-red/30 text-brand-red' : ''}`}>
                <Filter size={14} /> {t('common.filter')}
                {hasActiveFilters && <span className="ml-1 bg-brand-red text-white text-xs rounded-full w-4 h-4 flex items-center justify-center leading-none">!</span>}
              </button>

              <span className="text-xs text-text-muted ml-auto">{filtered.length} / {items.length} · {totalCopies} {t('wishlist.copies')}</span>
            </div>

            {showFilters && (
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
                <div className="flex items-center gap-2">
                  <label className="flex items-center gap-2 cursor-pointer mt-4">
                    <input type="checkbox" checked={filterHasAlert} onChange={(e) => updateFilter('filterHasAlert', e.target.checked)}
                      className="w-4 h-4 accent-brand-red" />
                    <span className="text-xs text-text-secondary">{t('wishlist.filterHasAlert')}</span>
                  </label>
                </div>
                <div className="col-span-2 sm:col-span-3 lg:col-span-5 flex justify-start border-t border-border pt-3">
                  <button type="button" className="btn-ghost" onClick={clearFilters}>
                    <X size={14} /> {t('common.clear')}
                  </button>
                </div>
              </div>
            )}
          </div>

          {filtered.length === 0 ? (
            <div className="card text-center py-12">
              <p className="text-text-muted">{t('wishlist.noResults')}</p>
            </div>
          ) : (
            <div className="card p-0 overflow-hidden">
              {/* Desktop Table */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-border bg-bg/50">
                      <th className="text-left px-4 py-3 text-text-muted font-medium">{t('wishlist.card')}</th>
                      <th className="text-left px-4 py-3 text-text-muted font-medium">{t('common.rarity')}</th>
                      <th className="text-center px-4 py-3 text-text-muted font-medium">{t('common.quantity')}</th>
                      <th className="text-right px-4 py-3 text-text-muted font-medium">{t('wishlist.marketPrice')}</th>
                      <th className="text-center px-4 py-3 text-text-muted font-medium">{t('wishlist.priceAlerts')}</th>
                      <th className="text-center px-4 py-3 text-text-muted font-medium">{t('wishlist.lastNotified')}</th>
                      <th className="px-4 py-3" />
                    </tr>
                  </thead>
                  <tbody>
                    {filtered.map((item) => {
                      const card = item.card
                      const price = getEffectiveCardPrice(card, null, pricePrimaryField)
                      const alertAbove = price && item.price_alert_above && price >= item.price_alert_above
                      const alertBelow = price && item.price_alert_below && price <= item.price_alert_below

                      return (
                        <tr key={item.id} className="border-b border-border/50 hover:bg-bg-elevated/50 transition-colors">
                          <td className="px-4 py-3">
                            <CardIdentity
                              card={card}
                              image={resolveCardImageUrl(card)}
                              name={card?.name}
                              setNumber={getCardSetNumber(card)}
                              languageLabel={card?.lang ? tcgdexLanguageLabel(card.lang) : null}
                              onClick={() => setSelectedItem(item)}
                            />
                          </td>
                          <td className="px-4 py-3 text-xs text-text-secondary">{card?.rarity || '—'}</td>
                          <td className="px-4 py-3 text-center">
                            <div className="inline-flex items-center gap-1 rounded-full bg-bg-surface border border-border px-1.5 py-1">
                              <button onClick={() => changeQuantity(item, -1)} disabled={(item.quantity || 1) <= 1 || quantityMutation.isPending}
                                className="text-text-muted hover:text-text-primary disabled:opacity-30 disabled:hover:text-text-muted transition-colors">
                                <Minus size={12} />
                              </button>
                              <span className="min-w-6 text-xs font-semibold text-text-primary">×{item.quantity || 1}</span>
                              <button onClick={() => changeQuantity(item, 1)} disabled={(item.quantity || 1) >= 99 || quantityMutation.isPending}
                                className="text-text-muted hover:text-text-primary disabled:opacity-30 disabled:hover:text-text-muted transition-colors">
                                <Plus size={12} />
                              </button>
                            </div>
                          </td>
                          <td className="px-4 py-3 text-right">
                            {price ? (
                              <span className={`font-bold ${alertAbove ? 'text-yellow' : alertBelow ? 'text-blue' : 'text-green'}`}>
                                {formatPrice(price)}
                              </span>
                            ) : (
                              <span className="text-text-muted">-</span>
                            )}
                          </td>
                          <td className="px-4 py-3 text-center">
                            {editingId === item.id ? (
                              <WishlistItemEditor item={item} onDone={() => setEditingId(null)} />
                            ) : (
                              <div className="flex items-center justify-center gap-3">
                                {item.price_alert_above && (
                                  <span className="badge badge-yellow text-xs">↑ {formatPrice(item.price_alert_above)}</span>
                                )}
                                {item.price_alert_below && (
                                  <span className="badge badge-blue text-xs">↓ {formatPrice(item.price_alert_below)}</span>
                                )}
                                {!item.price_alert_above && !item.price_alert_below && (
                                  <span className="text-text-muted text-xs">{t('wishlist.noAlerts')}</span>
                                )}
                                <button onClick={() => setEditingId(item.id)} className="text-text-muted hover:text-text-primary transition-colors">
                                  <Edit2 size={12} />
                                </button>
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-center text-xs text-text-muted">
                            {item.notified_at
                              ? new Date(item.notified_at).toLocaleDateString()
                              : <span className="text-text-muted">{t('wishlist.never')}</span>
                            }
                          </td>
                          <td className="px-4 py-3">
                            <div className="flex items-center gap-1 justify-end">
                              <button type="button" onClick={() => setGotItem(item)}
                                className="btn-ghost whitespace-nowrap px-2 py-1.5 text-xs text-green" title={t('wishlist.addToCollection')}>
                                <Check size={14} aria-hidden /> {t('wishlist.gotIt')}
                              </button>
                              <button type="button" aria-label={t('common.remove')} onClick={() => removeWish(item)} className="text-text-muted hover:text-brand-red transition-colors p-1">
                                <Trash2 size={14} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Card Layout */}
              <div className="md:hidden space-y-2 p-2">
                {filtered.map((item) => {
                  const card = item.card
                  const price = getEffectiveCardPrice(card, null, pricePrimaryField)

                  if (editingId === item.id) {
                    return (
                      <div key={item.id} className="bg-bg-card border border-border rounded-lg p-3 space-y-2">
                        <p className="text-sm font-medium text-text-primary truncate">{card?.name}</p>
                        <WishlistItemEditor item={item} onDone={() => setEditingId(null)} />
                      </div>
                    )
                  }

                  const badges = []
                  badges.push({ label: `×${item.quantity || 1}`, variant: 'purple' })
                  if (item.price_alert_above) badges.push({ label: `↑ ${formatPrice(item.price_alert_above)}`, variant: 'yellow' })
                  if (item.price_alert_below) badges.push({ label: `↓ ${formatPrice(item.price_alert_below)}`, variant: 'blue' })
                  if (card?.rarity) badges.push({ label: card.rarity, variant: 'gray' })

                  return (
                    <CardRow
                      key={item.id}
                      card={card}
                      image={resolveCardImageUrl(card)}
                      name={card?.name}
                      setNumber={getCardSetNumber(card)}
                      languageLabel={card?.lang ? tcgdexLanguageLabel(card.lang) : null}
                      badges={badges}
                      value={price ? formatPrice(price) : '-'}
                      valueSecondary={item.price_alert_below ? `${t('wishlist.belowLabel')} ${formatPrice(item.price_alert_below)}` : null}
                      onClick={() => setSelectedItem(item)}
                      rightAction={
                        <div className="flex flex-col items-stretch gap-1">
                          <button type="button" onClick={(e) => { e.stopPropagation(); setGotItem(item) }}
                            className="btn-ghost min-h-11 justify-center whitespace-nowrap px-2 text-xs text-green" title={t('wishlist.addToCollection')}>
                            <Check size={14} aria-hidden /> {t('wishlist.gotIt')}
                          </button>
                          <div className="flex justify-between">
                          <button type="button" aria-label={t('common.edit')} onClick={(e) => { e.stopPropagation(); setEditingId(item.id) }}
                            className="grid h-9 w-9 place-items-center text-text-muted hover:text-text-primary transition-colors">
                            <Edit2 size={16} />
                          </button>
                          <button type="button" aria-label={t('common.remove')} onClick={async (e) => {
                            e.stopPropagation()
                            await removeWish(item)
                          }} className="grid h-9 w-9 place-items-center text-text-muted hover:text-brand-red transition-colors">
                            <Trash2 size={16} />
                          </button>
                          </div>
                        </div>
                      }
                    />
                  )
                })}
              </div>
            </div>
          )}
        </>
      )}
      {selectedItem && (
        <WishlistCardModal
          item={selectedItem}
          onClose={() => setSelectedItem(null)}
          onAddToCollection={(item) => {
            setSelectedItem(null)
            setGotItem(item)
          }}
          onRemove={async (item) => {
            if (await removeWish(item)) setSelectedItem(null)
          }}
        />
      )}
      {gotItem && (
        <CardModal
          card={gotItem.card}
          initialTab="add"
          onClose={() => setGotItem(null)}
          wishlistItem={gotItem}
          initialVariant={wantedVariant(gotItem.card)}
        />
      )}
      {addingWish && (
        <Modal isOpen onClose={() => setAddingWish(false)} title={t('wishlist.addWish')} size="lg">
          <div className="p-4 sm:p-5">
            <BinderWishForm t={t} busy={addWishMutation.isPending} wishlisted={wishlisted} onPickCard={card => addWishMutation.mutate(card)} />
          </div>
        </Modal>
      )}
    </div>
  )
}
